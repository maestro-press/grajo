/**
 * The OWNER SHARE LEDGER (`servers/shared/bot-share-ledger.js`): who decides a bot's project
 * shares, what a forged row gets, and what the pre-listen converter does.
 *
 * A share decides file roots at spawn, which MCP mounts a bot may call and the remote-proxy blocks,
 * so its authority lives in `<CROW_HOME>/secrets/bot-shares.json`, never in the bot-writable
 * `project_bot_shares` table. The rows are a mirror: a share exists only with a live ledger entry
 * for (project, bot) whose `project_uuid` is the project row's, and the LEVEL is the ledger's.
 *
 * The era (`secrets/bot-share-era.json`) decides: `pre-era` → the rows decide (as before),
 * `converted` → the ledger decides, anything else → no shares at all.
 *
 * Scratch CROW_HOME / data dir / HOME and a real crow.db from scripts/init-db.js: nothing here
 * touches ~/.crow or ~/.pi.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// Bot definitions are not what this file tests: their own era stays pre-era here.
import { markBotDefPreEra } from "./helpers/bot-def-pre-era.mjs";

const REPO = join(import.meta.dirname, "..");
const dir = mkdtempSync(join(tmpdir(), "bot-share-ledger-"));
const HOME = join(dir, "home");
const CROW_HOME = join(dir, "crow");
const DATA = join(dir, "data");
const DB_FILE = join(DATA, "crow.db");

mkdirSync(join(HOME, ".pi", "agent"), { recursive: true });
mkdirSync(DATA, { recursive: true });
mkdirSync(join(CROW_HOME, "secrets"), { recursive: true, mode: 0o700 });
writeFileSync(join(HOME, ".pi", "agent", "mcp.json"), JSON.stringify({ mcpServers: {} }) + "\n");

process.env.HOME = HOME;
process.env.CROW_HOME = CROW_HOME;
process.env.CROW_DATA_DIR = DATA;
process.env.CROW_DB_PATH = DB_FILE;
process.env.CROW_TASKS_DB_PATH = join(DATA, "tasks.db");
process.env.CROW_DISABLE_INSTANCE_SYNC = "1";
process.env.CROW_PI_SANDBOX = "off";
process.env.PIBOT_MCP_CONFIG_DELIVERY = "file";
process.env.CROW_GATEWAY_PORT = "1";
process.env.PI_MODELS_JSON = join(dir, "models.json");
writeFileSync(process.env.PI_MODELS_JSON, JSON.stringify({ providers: { stub: { models: [{ id: "m1" }] } } }));
markBotDefPreEra(CROW_HOME);

// Importing the ledger installs it into the import-free seam, exactly as the gateway's boot and the
// bot host do; the bridge is the host's own share read.
const L = await import("../servers/shared/bot-share-ledger.js");
const seam = await import("../servers/shared/bot-share-seam.js");
const S = await import("../servers/shared/project-bot-shares.js");
const lifecycle = await import("../servers/shared/project-lifecycle.js");
const boot = await import("../servers/gateway/boot/bot-share-ledger.js");
const { createProjectSpace } = await import("../servers/shared/project-spaces.js");

let db = null;
let B = null;

before(async () => {
  execFileSync(process.execPath, ["scripts/init-db.js"], { env: { ...process.env }, cwd: REPO, stdio: "pipe" });
  const { createDbClient } = await import("../servers/db.js");
  db = createDbClient();
  B = await import("../scripts/pi-bots/bridge.mjs");
});

after(() => {
  try { db && db.close && db.close(); } catch { /* closed */ }
  rmSync(dir, { recursive: true, force: true });
});

// ─── fixtures ──────────────────────────────────────────────────────────────

const LEDGER = join(CROW_HOME, "secrets", "bot-shares.json");
const ERA = join(CROW_HOME, "secrets", "bot-share-era.json");

function resetFiles() {
  for (const p of [LEDGER, ERA]) {
    try { rmSync(p, { force: true }); } catch { /* absent */ }
  }
}

function setEra(state) {
  writeFileSync(ERA, JSON.stringify({ v: 1, state, at: new Date().toISOString() }) + "\n", { mode: 0o600 });
}

const eraState = () => L.readBotShareEraState().state;
const readDoc = () => JSON.parse(readFileSync(LEDGER, "utf8"));

let seq = 0;
async function mkProject(name) {
  const created = await createProjectSpace(db, { name });
  const { rows } = await db.execute({ sql: "SELECT id, uuid FROM project_spaces WHERE id = ?", args: [Number(created.id)] });
  return { id: Number(rows[0].id), uuid: String(rows[0].uuid), name };
}

async function mkBot(botId, homeProjectId = null) {
  await db.execute({
    sql: "INSERT INTO pi_bot_defs (bot_id, display_name, definition, project_id, enabled) VALUES (?,?,?,?,1)",
    args: [botId, botId, "{}", homeProjectId],
  });
  return botId;
}

async function insertRow(projectId, botId, level = "read", revokedAt = null) {
  const r = await db.execute({
    sql: "INSERT INTO project_bot_shares (project_id, bot_id, level, revoked_at) VALUES (?,?,?,?)",
    args: [Number(projectId), String(botId), level, revokedAt],
  });
  return Number(r.lastInsertRowid);
}

const liveRowCount = async (projectId, botId) => Number((await db.execute({
  sql: "SELECT COUNT(*) AS n FROM project_bot_shares WHERE project_id = ? AND bot_id = ? AND revoked_at IS NULL",
  args: [Number(projectId), String(botId)],
})).rows[0].n);

const liveRowsTotal = async () => Number((await db.execute({
  sql: "SELECT COUNT(*) AS n FROM project_bot_shares WHERE revoked_at IS NULL",
  args: [],
})).rows[0].n);

/** Every reader that decides whether `botId` reaches `projectId`, in one shape. */
async function reads(botId, projectId) {
  const access = await S.resolveBotAccess(db, botId, projectId);
  return {
    access: access.kind === "share" ? `${access.kind}:${access.level}` : access.kind,
    bridge: B.loadBotShares(botId).filter((s) => s.project_id === Number(projectId)).map((s) => s.level),
    holdsSync: B.botHoldsLiveShareSync(botId),
    holds: await S.botHoldsLiveShare(db, botId),
    listed: (await S.listSharesForBot(db, botId)).filter((s) => s.project_id === Number(projectId)).map((s) => s.level),
  };
}

/** Capture what a synchronous block writes to one console method. */
function capture(method, fn) {
  const lines = [];
  const original = console[method];
  console[method] = (...args) => lines.push(args.join(" "));
  try { fn(); } finally { console[method] = original; }
  return lines;
}

/** The async form (the boot converter). */
async function captureAsync(method, fn) {
  const lines = [];
  const original = console[method];
  console[method] = (...args) => lines.push(args.join(" "));
  try { return { value: await fn(), lines }; } finally { console[method] = original; }
}

// ─── the era ──────────────────────────────────────────────────────────────

test("an absent era reads as held: no share at all, whatever the rows say, and one log line", async () => {
  resetFiles();
  const p = await mkProject("Era absent");
  await mkBot("era-absent-bot");
  await insertRow(p.id, "era-absent-bot", "read_write");

  assert.equal(eraState(), "absent");
  assert.equal(L.botShareDecision(), "none");
  assert.deepEqual(await reads("era-absent-bot", p.id), {
    access: "none", bridge: [], holdsSync: false, holds: false, listed: [],
  });

  L._resetShareLedgerLogForTest();
  const lines = capture("warn", () => {
    L.botShareDecision();
    L.botShareDecision();
    L.botShareDecision();
  });
  assert.deepEqual(lines, ["[bot-shares] share ledger unavailable (era-absent); no project shares apply"],
    "one line per process per hour");
});

test("a pre-era home lets the rows decide, exactly as before the ledger", async () => {
  resetFiles();
  setEra("pre-era");
  const p = await mkProject("Era pre");
  await mkBot("pre-era-bot");
  await insertRow(p.id, "pre-era-bot", "read_write");

  assert.equal(L.botShareDecision(), "rows");
  assert.deepEqual(await reads("pre-era-bot", p.id), {
    access: "share:read_write", bridge: ["read_write"], holdsSync: true, holds: true, listed: ["read_write"],
  });
});

test("after the conversion the ledger decides: a forged live row is no share at all", async () => {
  resetFiles();
  setEra("converted");
  L.createBotShareLedger();
  const p = await mkProject("Forged row");
  await mkBot("forged-bot");
  await insertRow(p.id, "forged-bot", "read_write");

  assert.equal(L.botShareDecision(), "ledger");
  assert.deepEqual(await reads("forged-bot", p.id), {
    access: "none", bridge: [], holdsSync: false, holds: false, listed: [],
  }, "a row nothing in the ledger names grants nothing");
});

test("a ledger entry grants the level it holds, never the level the row was edited to", async () => {
  resetFiles();
  setEra("converted");
  const p = await mkProject("Level from ledger");
  await mkBot("level-bot");
  await insertRow(p.id, "level-bot", "read_write");
  L.writeLedgerGrant({ projectId: p.id, botId: "level-bot", level: "read", projectUuid: p.uuid });

  assert.deepEqual(await reads("level-bot", p.id), {
    access: "share:read", bridge: ["read"], holdsSync: true, holds: true, listed: ["read"],
  }, "the row says read_write; the ledger says read, so read is what it gets");
  assert.deepEqual((await S.listSharesForProject(db, p.id)).map((s) => s.level), ["read"]);
});

test("a grant recorded on another uuid (a reused project id) grants nothing", async () => {
  resetFiles();
  setEra("converted");
  const p = await mkProject("Uuid mismatch");
  await mkBot("uuid-bot");
  await insertRow(p.id, "uuid-bot", "read_write");
  L.writeLedgerGrant({ projectId: p.id, botId: "uuid-bot", level: "read_write", projectUuid: "0".repeat(32) });

  assert.equal(L.ledgerShareFor(readDoc(), p.id, "uuid-bot", p.uuid), null);
  assert.deepEqual(await reads("uuid-bot", p.id), {
    access: "none", bridge: [], holdsSync: true, holds: true, listed: [],
  }, "no reach; the bot still counts as holding an entry, so the proxy blocks stay off");
});

test("a tombstoned pair is dead even with a fresh forged row", async () => {
  resetFiles();
  setEra("converted");
  const p = await mkProject("Tombstone");
  await mkBot("tomb-bot");
  L.writeLedgerGrant({ projectId: p.id, botId: "tomb-bot", level: "read_write", projectUuid: p.uuid });
  L.writeLedgerRevoke({ projectId: p.id, botId: "tomb-bot" });

  await insertRow(p.id, "tomb-bot", "read_write");
  const doc = readDoc();
  assert.deepEqual(doc.live, {}, "the entry left the live set");
  assert.ok(doc.tomb[`${p.id}:tomb-bot`] >= 1, "and is kept as a tombstone");
  assert.deepEqual(await reads("tomb-bot", p.id), {
    access: "none", bridge: [], holdsSync: false, holds: false, listed: [],
  });

  // An owner re-grant clears the tombstone and grants again.
  L.writeLedgerGrant({ projectId: p.id, botId: "tomb-bot", level: "read", projectUuid: p.uuid });
  assert.equal(readDoc().tomb[`${p.id}:tomb-bot`], undefined);
  assert.equal((await S.resolveBotAccess(db, "tomb-bot", p.id)).level, "read");
});

test("an unsafe or unreadable ledger is no shares and one line — never a fallback to the rows", async () => {
  resetFiles();
  setEra("converted");
  const p = await mkProject("Unsafe ledger");
  await mkBot("unsafe-bot");
  await insertRow(p.id, "unsafe-bot", "read_write");
  const doc = { v: 1, gen: 1, live: { [`${p.id}:unsafe-bot`]: { level: "read_write", project_uuid: p.uuid, granted_at: new Date().toISOString(), g: 1 } }, tomb: {} };

  // A group-readable file is not the file we wrote.
  writeFileSync(LEDGER, JSON.stringify(doc) + "\n", { mode: 0o644 });
  chmodSync(LEDGER, 0o644);
  assert.equal(L.botShareDecision(), "none");
  assert.deepEqual(await reads("unsafe-bot", p.id), { access: "none", bridge: [], holdsSync: false, holds: false, listed: [] });

  // A symlink where the ledger belongs is refused the same way.
  writeFileSync(join(dir, "elsewhere.json"), JSON.stringify(doc) + "\n", { mode: 0o600 });
  rmSync(LEDGER, { force: true });
  symlinkSync(join(dir, "elsewhere.json"), LEDGER);
  L._resetShareLedgerLogForTest();
  const lines = capture("warn", () => { L.botShareDecision(); });
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^\[bot-shares\] share ledger unavailable \([a-z-]+\); no project shares apply$/);
  assert.deepEqual(await reads("unsafe-bot", p.id), { access: "none", bridge: [], holdsSync: false, holds: false, listed: [] });
  rmSync(LEDGER, { force: true });

  // A missing ledger after the conversion is a refusal to restore, not an empty ledger.
  assert.deepEqual(L.readBotShareLedger(), { ok: false, doc: null, reason: "missing", path: LEDGER });
});

// ─── the writers ──────────────────────────────────────────────────────────

test("a grant writes the ledger FIRST, then the row, bound to the project row's uuid", async () => {
  resetFiles();
  setEra("converted");
  L.createBotShareLedger();
  const p = await mkProject("Grant path");
  await mkBot("grant-bot");

  const res = await S.grantShare(db, { projectId: p.id, botId: "grant-bot", level: "read" });
  assert.equal(res.changed, "created");

  const doc = readDoc();
  const entry = doc.live[`${p.id}:grant-bot`];
  assert.deepEqual({ level: entry.level, project_uuid: entry.project_uuid }, { level: "read", project_uuid: p.uuid });
  assert.equal(entry.g, doc.gen, "the entry carries the generation it was written at");
  assert.ok(doc.gen >= 1);
  assert.equal(await liveRowCount(p.id, "grant-bot"), 1, "and the row is the mirror");
  assert.equal((await S.resolveBotAccess(db, "grant-bot", p.id)).level, "read");

  // Raising the level through the store raises the ledger's too.
  await S.grantShare(db, { projectId: p.id, botId: "grant-bot", level: "read_write" });
  assert.equal(readDoc().live[`${p.id}:grant-bot`].level, "read_write");
  assert.deepEqual((await reads("grant-bot", p.id)).bridge, ["read_write"]);
});

test("a ledger write that fails writes NO row", async () => {
  resetFiles();
  setEra("converted");
  L.createBotShareLedger();
  const p = await mkProject("Refused grant");
  await mkBot("refused-grant-bot");
  // Another process holds the ledger's lock (a fresh lock is never taken over): the write cannot
  // happen, so nothing is mirrored.
  writeFileSync(`${LEDGER}.lock`, JSON.stringify({ pid: process.pid }) + "\n", { mode: 0o600 });

  try {
    await assert.rejects(
      () => S.grantShare(db, { projectId: p.id, botId: "refused-grant-bot", level: "read" }),
      (err) => err.code === "BOT_SHARE_LEDGER_LOCKED",
    );
    assert.equal(await liveRowCount(p.id, "refused-grant-bot"), 0, "nothing was mirrored");
  } finally {
    rmSync(`${LEDGER}.lock`, { force: true });
  }
});

test("a process with no ledger refuses a grant and a revoke (ledger_unavailable)", async () => {
  resetFiles();
  setEra("converted");
  L.createBotShareLedger();
  const p = await mkProject("No seam");
  await mkBot("no-seam-bot");
  const rowId = await insertRow(p.id, "no-seam-bot", "read");

  seam.clearBotShareLedger();
  try {
    assert.equal(seam.botShareLedgerInstalled(), false);
    assert.equal(seam.botShareDecisionSealed(), null, "no ledger: the readers keep the plain row read");
    await assert.rejects(
      () => S.grantShare(db, { projectId: p.id, botId: "no-seam-bot", level: "read" }),
      (err) => err.name === "ShareError" && err.code === "ledger_unavailable",
    );
    await assert.rejects(
      () => S.revokeShare(db, { projectId: p.id, botId: "no-seam-bot" }),
      (err) => err.name === "ShareError" && err.code === "ledger_unavailable",
    );
    const { rows } = await db.execute({ sql: "SELECT revoked_at FROM project_bot_shares WHERE id = ?", args: [rowId] });
    assert.equal(rows[0].revoked_at, null, "the refused revoke left the row alone");
  } finally {
    L.installBotShareLedgerImpl();
  }
  assert.equal(seam.botShareLedgerInstalled(), true);
});

test("a revoke tombstones the entry, then revokes the row", async () => {
  resetFiles();
  setEra("converted");
  L.createBotShareLedger();
  const p = await mkProject("Revoke path");
  await mkBot("revoke-bot");
  await S.grantShare(db, { projectId: p.id, botId: "revoke-bot", level: "read_write" });

  await S.revokeShare(db, { projectId: p.id, botId: "revoke-bot" });
  const doc = readDoc();
  assert.equal(doc.live[`${p.id}:revoke-bot`], undefined);
  assert.ok(Number.isInteger(doc.tomb[`${p.id}:revoke-bot`]));
  assert.equal(await liveRowCount(p.id, "revoke-bot"), 0);
  assert.deepEqual(await reads("revoke-bot", p.id), { access: "none", bridge: [], holdsSync: false, holds: false, listed: [] });
});

test("revoke-all-for-bot tombstones every entry the bot holds and revokes its rows", async () => {
  resetFiles();
  setEra("converted");
  L.createBotShareLedger();
  const p1 = await mkProject("Revoke all A");
  const p2 = await mkProject("Revoke all B");
  await mkBot("revoke-all-bot");
  await S.grantShare(db, { projectId: p1.id, botId: "revoke-all-bot", level: "read" });
  await S.grantShare(db, { projectId: p2.id, botId: "revoke-all-bot", level: "read_write" });

  await S.revokeAllSharesForBot(db, "revoke-all-bot", { reason: "bot_deleted" });
  const doc = readDoc();
  assert.deepEqual(doc.live, {});
  assert.deepEqual(Object.keys(doc.tomb).sort(), [`${p1.id}:revoke-all-bot`, `${p2.id}:revoke-all-bot`].sort());
  assert.equal(await liveRowCount(p1.id, "revoke-all-bot"), 0);
  assert.equal(await liveRowCount(p2.id, "revoke-all-bot"), 0);
  assert.equal(B.botHoldsLiveShareSync("revoke-all-bot"), false);
});

test("deleting a project tombstones its entries (the lifecycle path)", async () => {
  resetFiles();
  setEra("converted");
  L.createBotShareLedger();
  const home = await mkProject("Lifecycle home");
  const p = await mkProject("Lifecycle target");
  await mkBot("lifecycle-bot", home.id);
  await mkBot("lifecycle-other-bot");
  await S.grantShare(db, { projectId: p.id, botId: "lifecycle-bot", level: "read" });
  await S.grantShare(db, { projectId: p.id, botId: "lifecycle-other-bot", level: "read_write" });

  const res = await lifecycle.deleteProject(db, p.id, { confirmName: "Lifecycle target", storageDelete: async () => {} });
  assert.equal(res.ok, true, JSON.stringify(res));

  const doc = readDoc();
  assert.deepEqual(doc.live, {});
  assert.deepEqual(Object.keys(doc.tomb).sort(), [`${p.id}:lifecycle-bot`, `${p.id}:lifecycle-other-bot`].sort());
  assert.equal(await liveRowCount(p.id, "lifecycle-bot"), 0);
});

test("the ledger helpers judge a document the way the readers do", () => {
  const doc = {
    v: 1,
    gen: 4,
    live: {
      "7:bot-a": { level: "read", project_uuid: "uuid-a", granted_at: new Date().toISOString(), g: 4 },
      "8:bot-b": { level: "read_write", project_uuid: "uuid-b", granted_at: new Date().toISOString(), g: 4 },
    },
    tomb: { "9:bot-a": 3 },
  };
  assert.deepEqual(L.ledgerShareFor(doc, 7, "bot-a", "uuid-a"), { level: "read" });
  assert.equal(L.ledgerShareFor(doc, 7, "bot-a", "uuid-z"), null, "uuid mismatch");
  assert.equal(L.ledgerShareFor(doc, 9, "bot-a", "uuid-a"), null, "tombstoned");
  assert.equal(L.ledgerShareFor(doc, 10, "bot-a", "uuid-a"), null, "absent");
  assert.equal(L.ledgerHoldsAnyShare(doc, "bot-a"), true);
  assert.equal(L.ledgerHoldsAnyShare(doc, "bot-b"), true);
  assert.equal(L.ledgerHoldsAnyShare(doc, "bot-c"), false);
  // A key that is not `<project>:<bot>` is not an entry, whatever it holds.
  assert.equal(L.ledgerShareFor({ v: 1, gen: 1, live: { "bot-a": { level: "read", project_uuid: "uuid-a", g: 1 } }, tomb: {} }, 7, "bot-a", "uuid-a"), null);
});

// ─── the boot converter ───────────────────────────────────────────────────

test("the converter never adopts a row: it creates an empty ledger, converts the era and says how many are held", async () => {
  resetFiles();
  const p = await mkProject("Held rows");
  await mkBot("held-bot");
  await insertRow(p.id, "held-bot", "read_write");
  const held = await liveRowsTotal();

  const { value: first, lines: logged } = await captureAsync("log", () => boot.runBotShareLedgerBoot({ db }));

  assert.deepEqual({ state: first.state, held: first.held }, { state: "converted", held });
  assert.equal(eraState(), "converted");
  assert.deepEqual(readDoc().live, {}, "the existing row is NOT adopted: the owner approves it later");
  assert.equal(statSync(LEDGER).mode & 0o777, 0o600, "created 0600 in the secrets dir");
  assert.deepEqual(logged, [`[bot-shares] ${held} project share(s) held until the owner approves them`]);
  assert.deepEqual(await reads("held-bot", p.id), { access: "none", bridge: [], holdsSync: false, holds: false, listed: [] });
});

test("the converter is idempotent and leaves an existing ledger alone", async () => {
  resetFiles();
  const p = await mkProject("Idempotent");
  await mkBot("idem-bot");
  L.createBotShareLedger();
  L.writeLedgerGrant({ projectId: p.id, botId: "idem-bot", level: "read", projectUuid: p.uuid });
  await insertRow(p.id, "idem-bot", "read");
  const before = readDoc();

  const openLog = console.log;
  const firstLogged = [];
  console.log = (...args) => firstLogged.push(args.join(" "));
  let first;
  try {
    first = await boot.runBotShareLedgerBoot({ db });
  } finally {
    console.log = openLog;
  }
  const held = await liveRowsTotal();
  assert.deepEqual({ state: first.state, held: first.held }, { state: "converted", held });
  assert.deepEqual(firstLogged, [`[bot-shares] ${held} project share(s) held until the owner approves them`]);

  const { value: second, lines: logged } = await captureAsync("log", () => boot.runBotShareLedgerBoot({ db }));

  assert.equal(second.state, "converted");
  assert.equal(second.held, 0, "a converted era is left alone (nothing is re-read)");
  assert.deepEqual(logged, [], "no line once the ledger is the authority");
  assert.deepEqual(readDoc(), before, "the existing ledger is untouched");
  assert.equal((await S.resolveBotAccess(db, "idem-bot", p.id)).level, "read");
});

test("a converter that cannot create the ledger leaves the era held, never converted", async () => {
  resetFiles();
  const p = await mkProject("Converter failure");
  await mkBot("conv-fail-bot");
  await insertRow(p.id, "conv-fail-bot", "read");
  // An unusable (group-readable) ledger: it must be restored by hand, never overwritten.
  writeFileSync(LEDGER, JSON.stringify({ v: 1, gen: 1, live: {}, tomb: {} }) + "\n", { mode: 0o644 });
  chmodSync(LEDGER, 0o644);

  const { value: out, lines: errors } = await captureAsync("error", () => boot.runBotShareLedgerBoot({ db }));

  assert.equal(out.state, "failed");
  assert.notEqual(eraState(), "converted");
  assert.equal(L.botShareDecision(), "none", "held: no share is read at all");
  assert.equal(errors.length, 1);
  assert.match(errors[0], /^\[bot-shares\] /);
  chmodSync(LEDGER, 0o600);
});

// ─── revokes always reach the ledger (and never block the row revoke) ─────
// ESM declarations are hoisted, so a specifier used only by the appended tests lives here.
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";

const REVOKE_FAILED = /^\[bot-shares\] could not record the revoke in the owner ledger \(([a-z0-9_.-]+)\)$/;

/** The ledger is the authority; a held era is any recorded state that is neither pre-era nor converted. */
const HOLD_STATE = "failed";

test("revoke-all with a held era still tombstones the entry (a revoke never grants)", async () => {
  resetFiles();
  setEra("converted");
  L.createBotShareLedger();
  const p = await mkProject("Held era revoke-all");
  await mkBot("held-era-bot");
  await S.grantShare(db, { projectId: p.id, botId: "held-era-bot", level: "read" });
  assert.ok(readDoc().live[`${p.id}:held-era-bot`], "granted while the ledger decided");

  // The era turns held: no share applies any more. The revoke must still reach a ledger this process
  // HAS (a revoke can only remove reach), so the entry is tombstoned and the row revoked.
  setEra(HOLD_STATE);
  assert.equal(L.botShareDecision(), "none");
  L._resetShareLedgerLogForTest();
  await S.revokeAllSharesForBot(db, "held-era-bot", { reason: "bot_deleted" });

  const doc = readDoc();
  assert.equal(doc.live[`${p.id}:held-era-bot`], undefined, "the live entry left the ledger");
  assert.ok(Number.isInteger(doc.tomb[`${p.id}:held-era-bot`]), "and is kept as a tombstone");
  assert.equal(await liveRowCount(p.id, "held-era-bot"), 0, "the row is revoked too");
  assert.equal(B.botHoldsLiveShareSync("held-era-bot"), false);
});

test("revoke-all with an unsafe ledger refuses (ledger_unavailable) and revokes no row", async () => {
  resetFiles();
  setEra("converted");
  L.createBotShareLedger();
  const p = await mkProject("Unsafe revoke-all");
  await mkBot("unsafe-revoke-bot");
  await S.grantShare(db, { projectId: p.id, botId: "unsafe-revoke-bot", level: "read_write" });
  const before = readFileSync(LEDGER, "utf8");
  // A group-readable file is not the file we wrote: no ledger write may touch it.
  chmodSync(LEDGER, 0o644);

  L._resetShareLedgerLogForTest();
  const { err, lines } = await captureRejection("warn", () =>
    S.revokeAllSharesForBot(db, "unsafe-revoke-bot", { reason: "bot_deleted" }));
  chmodSync(LEDGER, 0o600);

  assert.ok(err, "the revoke refuses instead of half-revoking");
  assert.equal(err.name, "ShareError");
  assert.equal(err.code, "ledger_unavailable");
  assert.equal(await liveRowCount(p.id, "unsafe-revoke-bot"), 1, "no row changed");
  assert.equal(readFileSync(LEDGER, "utf8"), before, "the unusable ledger is left exactly as it was");
  assert.deepEqual(lines.filter((l) => REVOKE_FAILED.test(l)), [], "the old log-and-continue line is gone");
});

test("revokeShare in a held era revokes the row instead of refusing", async () => {
  resetFiles();
  setEra("converted");
  L.createBotShareLedger();
  const p = await mkProject("Held era revoke");
  await mkBot("held-revoke-bot");
  await S.grantShare(db, { projectId: p.id, botId: "held-revoke-bot", level: "read" });

  setEra(HOLD_STATE);
  L._resetShareLedgerLogForTest();
  const res = await S.revokeShare(db, { projectId: p.id, botId: "held-revoke-bot" });

  assert.deepEqual(res, { ledgerOnly: false, rowRevoked: true }, "the row was revoked, not refused");
  assert.equal(await liveRowCount(p.id, "held-revoke-bot"), 0);
  assert.ok(Number.isInteger(readDoc().tomb[`${p.id}:held-revoke-bot`]), "the ledger was still tombstoned");
});

// ─── a share can't hide from the owner ───────────────────────────────────

test("a share whose row a bot revoked is listed as a ledger-only share, and revoking it tombstones the pair", async () => {
  resetFiles();
  setEra("converted");
  L.createBotShareLedger();
  const p = await mkProject("Hidden share");
  await mkBot("hiding-bot");
  await S.grantShare(db, { projectId: p.id, botId: "hiding-bot", level: "read_write" });
  const rowId = Number((await db.execute({
    sql: "SELECT id FROM project_bot_shares WHERE project_id = ? AND bot_id = ? AND revoked_at IS NULL",
    args: [p.id, "hiding-bot"],
  })).rows[0].id);

  // The bot revokes its own row (crow.db is bot-writable); the ledger still holds the grant, so the
  // bot still counts as holding a share and the listing must still show it.
  await db.execute({ sql: "UPDATE project_bot_shares SET revoked_at = datetime('now') WHERE id = ?", args: [rowId] });
  assert.equal(await liveRowCount(p.id, "hiding-bot"), 0);
  assert.equal(await S.botHoldsLiveShare(db, "hiding-bot"), true);

  const forBot = (await S.listSharesForBot(db, "hiding-bot")).filter((s) => s.project_id === p.id);
  assert.equal(forBot.length, 1, "the hidden share is listed");
  assert.deepEqual(
    { id: forBot[0].id, level: forBot[0].level, ledger_only: forBot[0].ledger_only, name: forBot[0].project_name },
    { id: null, level: "read_write", ledger_only: true, name: "Hidden share" },
  );
  const forProject = await S.listSharesForProject(db, p.id);
  assert.deepEqual(forProject.map((s) => [s.bot_id, s.level, s.ledger_only]), [["hiding-bot", "read_write", true]]);

  // revokeShare with no live row still tombstones it (no `no_such_share`): the pair really is revoked.
  const res = await S.revokeShare(db, { projectId: p.id, botId: "hiding-bot" });
  assert.deepEqual(res, { ledgerOnly: true, rowRevoked: false });
  assert.ok(Number.isInteger(readDoc().tomb[`${p.id}:hiding-bot`]));
  assert.deepEqual(await S.listSharesForBot(db, "hiding-bot"), []);

  // Clearing `revoked_at` afterwards grants nothing: a tombstone is never reused.
  await db.execute({ sql: "UPDATE project_bot_shares SET revoked_at = NULL WHERE id = ?", args: [rowId] });
  assert.equal(await liveRowCount(p.id, "hiding-bot"), 1);
  assert.deepEqual(await reads("hiding-bot", p.id), {
    access: "none", bridge: [], holdsSync: false, holds: false, listed: [],
  });
  // The row being live again makes it revocable (never granted): the ledger entry stays a tombstone.
  const again = await S.revokeShare(db, { projectId: p.id, botId: "hiding-bot" });
  assert.deepEqual(again, { ledgerOnly: false, rowRevoked: true });
  assert.ok(Number.isInteger(readDoc().tomb[`${p.id}:hiding-bot`]), "no live entry came back");
  assert.equal(readDoc().live[`${p.id}:hiding-bot`], undefined);
});

test("a ledger-only entry is listed only when the ledger decides", async () => {
  resetFiles();
  setEra("converted");
  L.createBotShareLedger();
  const p = await mkProject("Ledger only, pre-era");
  await mkBot("pre-era-only-bot");
  await S.grantShare(db, { projectId: p.id, botId: "pre-era-only-bot", level: "read" });
  await db.execute({ sql: "DELETE FROM project_bot_shares WHERE bot_id = ?", args: ["pre-era-only-bot"] });
  assert.equal((await S.listSharesForBot(db, "pre-era-only-bot")).length, 1, "the ledger decides: shown");

  setEra("pre-era");
  assert.deepEqual(await S.listSharesForBot(db, "pre-era-only-bot"), [],
    "with the rows deciding there is no row, so there is no share");
  assert.deepEqual(await S.listSharesForProject(db, p.id), []);
});

// ─── the mcp_writer CLI, its own process ──────────────────────────────────

test("the mcp_writer CLI counts a bot whose row was deleted as holding a share (no ledger in its process)", async () => {
  resetFiles();
  setEra("converted");
  L.createBotShareLedger();
  const p = await mkProject("CLI share");
  await mkBot("cli-share-bot");
  // The CLI has no bridge to hand it a session dir, so the def itself carries one.
  const sessionDir = join(dir, "cli-session");
  mkdirSync(sessionDir, { recursive: true });
  await db.execute({
    sql: "UPDATE pi_bot_defs SET definition = ? WHERE bot_id = ?",
    args: [JSON.stringify({ session_dir: sessionDir }), "cli-share-bot"],
  });
  await S.grantShare(db, { projectId: p.id, botId: "cli-share-bot", level: "read" });
  // The bot deletes the row: in a process with no ledger that table would be all a reader sees.
  await db.execute({ sql: "DELETE FROM project_bot_shares WHERE bot_id = ?", args: ["cli-share-bot"] });

  const out = spawnSync(process.execPath, ["scripts/pi-bots/mcp_writer.mjs", "write", "cli-share-bot"], {
    cwd: REPO, env: { ...process.env }, encoding: "utf8", timeout: 120_000,
  });
  assert.equal(out.status, 0, out.stderr);
  const printed = JSON.parse(out.stdout);
  assert.deepEqual(printed.remoteWarnings, ["remote tools are off while this bot holds a project share"],
    "a process with no owner share ledger must not hand the proxy blocks back");
});

// ─── a ledger lost after the conversion ─────────────────────────────────

test("a missing ledger after the conversion refuses a grant and is never re-created by a revoke", async () => {
  resetFiles();
  setEra("converted");
  L.createBotShareLedger();
  const p = await mkProject("Lost ledger");
  const other = await mkProject("Lost ledger target");
  await mkBot("lost-ledger-bot");
  await S.grantShare(db, { projectId: p.id, botId: "lost-ledger-bot", level: "read" });
  rmSync(LEDGER, { force: true }); // lost: restore it from backups, never start over

  assert.deepEqual(L.readBotShareLedger(), { ok: false, doc: null, reason: "missing", path: LEDGER });
  assert.equal(L.botShareDecision(), "none");
  L._resetShareLedgerLogForTest();

  // A grant refuses (the store's own refusal) and writes no row.
  await assert.rejects(
    () => S.grantShare(db, { projectId: other.id, botId: "lost-ledger-bot", level: "read" }),
    (err) => err.name === "ShareError" && err.code === "ledger_unavailable",
  );
  assert.equal(await liveRowCount(other.id, "lost-ledger-bot"), 0, "nothing was granted");

  // A revoke cannot record itself either, so it refuses and leaves the row live.
  const { err, lines } = await captureRejection("warn", () =>
    S.revokeShare(db, { projectId: p.id, botId: "lost-ledger-bot" }));
  assert.ok(err, "the revoke refuses instead of half-revoking");
  assert.equal(err.name, "ShareError");
  assert.equal(err.code, "ledger_unavailable");
  assert.equal(await liveRowCount(p.id, "lost-ledger-bot"), 1, "the row is untouched");
  assert.equal(existsSync(LEDGER), false, "a revoke never re-creates a missing ledger");
  assert.deepEqual(lines.filter((l) => REVOKE_FAILED.test(l)), [], "no log-and-continue line");
  assert.equal(L.botShareDecision(), "none", "the era keeps holding");
});

// ─── a revoke that cannot be recorded changes NOTHING ─────────────────────
// The ledger, not the row, is the authority: a share whose revoke the ledger never recorded is
// still a share, so a failed revoke must not make it look gone. Every revoke path refuses with the
// store's one `ledger_unavailable` and leaves the rows exactly as they were — the owner retries
// once the ledger answers.

const isLedgerUnavailable = (err) => !!err && err.name === "ShareError" && err.code === "ledger_unavailable";

/** The async form for a block that may REFUSE: the lines are kept and the rejection is returned. */
async function captureRejection(method, fn) {
  const lines = [];
  const original = console[method];
  console[method] = (...args) => lines.push(args.join(" "));
  let err = null;
  try { await fn(); } catch (e) { err = e; } finally { console[method] = original; }
  return { err, lines };
}

const { handleDeleteConfirm } = await import("../servers/gateway/dashboard/panels/bot-builder/delete-bot.js");

const rowById = async (id) => (await db.execute({ sql: "SELECT revoked_at FROM project_bot_shares WHERE id = ?", args: [Number(id)] })).rows[0];
const defRows = async (botId) => Number((await db.execute({
  sql: "SELECT COUNT(*) AS n FROM pi_bot_defs WHERE bot_id = ?", args: [String(botId)],
})).rows[0].n);

test("an unsafe ledger refuses revokeShare and leaves the row live; the same revoke succeeds once it is readable", async () => {
  resetFiles();
  setEra("converted");
  L.createBotShareLedger();
  const p = await mkProject("Unsafe single revoke");
  await mkBot("unsafe-single-bot");
  await S.grantShare(db, { projectId: p.id, botId: "unsafe-single-bot", level: "read_write" });
  const before = readFileSync(LEDGER, "utf8");
  // A group-readable file is not the file this process writes: it can record nothing.
  chmodSync(LEDGER, 0o644);

  L._resetShareLedgerLogForTest();
  const { err } = await captureRejection("warn", () =>
    S.revokeShare(db, { projectId: p.id, botId: "unsafe-single-bot" }));
  chmodSync(LEDGER, 0o600);

  assert.ok(isLedgerUnavailable(err), `a ShareError ledger_unavailable, got ${err && (err.code || err.message)}`);
  assert.equal(await liveRowCount(p.id, "unsafe-single-bot"), 1, "the row stays live");
  assert.equal(readFileSync(LEDGER, "utf8"), before, "and the unusable ledger is left exactly as it was");

  // Safe again: the very same revoke records the tombstone, then revokes the row.
  const res = await S.revokeShare(db, { projectId: p.id, botId: "unsafe-single-bot" });
  assert.deepEqual(res, { ledgerOnly: false, rowRevoked: true });
  assert.equal(await liveRowCount(p.id, "unsafe-single-bot"), 0);
  const doc = readDoc();
  assert.equal(doc.live[`${p.id}:unsafe-single-bot`], undefined, "the live entry left the ledger");
  assert.ok(Number.isInteger(doc.tomb[`${p.id}:unsafe-single-bot`]), "and is kept as a tombstone");
});

test("an unsafe ledger refuses the bot delete: no share row is revoked and the def row stays", async () => {
  resetFiles();
  setEra("converted");
  L.createBotShareLedger();
  const home = await mkProject("Unsafe bot home");
  const x = await mkProject("Unsafe bot target");
  const botId = "unsafe-bot-delete";
  await mkBot(botId, home.id);
  await S.grantShare(db, { projectId: x.id, botId, level: "read" });
  const shareId = Number((await db.execute({
    sql: "SELECT id FROM project_bot_shares WHERE project_id = ? AND bot_id = ? AND revoked_at IS NULL",
    args: [x.id, botId],
  })).rows[0].id);
  chmodSync(LEDGER, 0o644);

  try {
    // The store's own revoke-all refuses and revokes nothing.
    let refusal = null;
    await assert.rejects(
      () => S.revokeAllSharesForBot(db, botId, { reason: "bot_deleted" }),
      (err) => { refusal = err; return isLedgerUnavailable(err); },
    );
    assert.equal(await liveRowCount(x.id, botId), 1, "no share row was revoked");

    // …and the Bot Builder delete stops before the definition row goes, as for any store failure.
    const res = { redirected: null, redirectAfterPost(u) { this.redirected = u; } };
    await handleDeleteConfirm({ body: { action: "delete_confirm", bot_id: botId } }, res, { db });

    const url = String(res.redirected);
    assert.match(url, /error=/, "the refusal is reported back to the owner");
    assert.ok(url.includes(`error=${encodeURIComponent(String(refusal && refusal.message))}`),
      "with the share store's own refusal, so the delete stopped at the revoke");
    assert.ok(!url.includes("deleted="), "nothing claims the bot was deleted");
  } finally { chmodSync(LEDGER, 0o600); }

  assert.equal(await defRows(botId), 1, "a bot that still reaches its project keeps its def");
  assert.equal(await liveRowCount(x.id, botId), 1, "and its share is still live");
  assert.equal((await rowById(shareId)).revoked_at, null, "never half-revoked");
  assert.ok(readDoc().live[`${x.id}:${botId}`], "the ledger still holds the grant");
});

test("an unsafe ledger refuses the project delete: the project and its share rows are unchanged", async () => {
  resetFiles();
  setEra("converted");
  L.createBotShareLedger();
  const home = await mkProject("Unsafe delete home");
  const p = await mkProject("Unsafe delete target");
  const botId = "unsafe-delete-bot";
  await mkBot(botId, home.id);
  await S.grantShare(db, { projectId: p.id, botId, level: "read" });
  const shareId = Number((await db.execute({
    sql: "SELECT id FROM project_bot_shares WHERE project_id = ? AND bot_id = ? AND revoked_at IS NULL",
    args: [p.id, botId],
  })).rows[0].id);
  chmodSync(LEDGER, 0o644);

  let res;
  try {
    res = await lifecycle.deleteProject(db, p.id, { confirmName: "Unsafe delete target", storageDelete: async () => {} });
  } finally { chmodSync(LEDGER, 0o600); }

  assert.deepEqual({ ok: res.ok, code: res.code }, { ok: false, code: "failed" },
    "the delete refuses the way it does for any other failed purge step");
  const project = (await db.execute({
    sql: "SELECT archived_at, status FROM project_spaces WHERE id = ?", args: [p.id],
  })).rows[0];
  assert.equal(project.archived_at, null, "the project was not tombstoned");
  assert.notEqual(String(project.status), "archived");
  assert.equal(await liveRowCount(p.id, botId), 1, "and its share rows are untouched");
  assert.equal((await rowById(shareId)).revoked_at, null);

  // Safe again: the same delete goes through and tombstones the entry first.
  const ok = await lifecycle.deleteProject(db, p.id, { confirmName: "Unsafe delete target", storageDelete: async () => {} });
  assert.equal(ok.ok, true, JSON.stringify(ok));
  const doc = readDoc();
  assert.equal(doc.live[`${p.id}:${botId}`], undefined, "the live entry left the ledger");
  assert.ok(Number.isInteger(doc.tomb[`${p.id}:${botId}`]), "and is kept as a tombstone");
  assert.equal(await liveRowCount(p.id, botId), 0);
});
// ─── a ledger that reads but cannot be written: the row is revoked anyway ─────

test("a held ledger lock refuses a revoke but still revokes the row: no reach, listed as ledger-only", async () => {
  resetFiles();
  setEra("converted");
  L.createBotShareLedger();
  const p = await mkProject("Locked revoke");
  await mkBot("locked-revoke-bot");
  await S.grantShare(db, { projectId: p.id, botId: "locked-revoke-bot", level: "read_write" });
  assert.equal((await S.resolveBotAccess(db, "locked-revoke-bot", p.id)).level, "read_write");

  writeFileSync(`${LEDGER}.lock`, JSON.stringify({ pid: process.pid }) + "\n", { mode: 0o600 });
  try {
    await assert.rejects(
      () => S.revokeShare(db, { projectId: p.id, botId: "locked-revoke-bot" }),
      (err) => err.code === "ledger_unavailable",
    );
    assert.equal(await liveRowCount(p.id, "locked-revoke-bot"), 0, "the row is revoked anyway");
    assert.ok(readDoc().live[`${p.id}:locked-revoke-bot`], "the ledger entry could not be tombstoned");
    assert.equal((await S.resolveBotAccess(db, "locked-revoke-bot", p.id)).kind, "none", "no reach");
    assert.deepEqual((await reads("locked-revoke-bot", p.id)).bridge, [], "no bind at spawn");
    const listed = (await S.listSharesForBot(db, "locked-revoke-bot")).filter((r) => r.project_id === p.id);
    assert.equal(listed.length, 1, "the unfinished revoke stays visible");
    assert.equal(listed[0].ledger_only, true);
  } finally {
    rmSync(`${LEDGER}.lock`, { force: true });
  }

  // Once the lock is gone, the owner's retry finishes it.
  await S.revokeShare(db, { projectId: p.id, botId: "locked-revoke-bot" });
  assert.equal(readDoc().live[`${p.id}:locked-revoke-bot`], undefined);
  assert.equal((await S.listSharesForBot(db, "locked-revoke-bot")).filter((r) => r.project_id === p.id).length, 0);
});

test("a held ledger lock refuses revoke-all (the bot delete stops) but still revokes every row", async () => {
  resetFiles();
  setEra("converted");
  L.createBotShareLedger();
  const p1 = await mkProject("Locked all one");
  const p2 = await mkProject("Locked all two");
  await mkBot("locked-all-bot");
  await S.grantShare(db, { projectId: p1.id, botId: "locked-all-bot", level: "read" });
  await S.grantShare(db, { projectId: p2.id, botId: "locked-all-bot", level: "read_write" });

  writeFileSync(`${LEDGER}.lock`, JSON.stringify({ pid: process.pid }) + "\n", { mode: 0o600 });
  try {
    await assert.rejects(
      () => S.revokeAllSharesForBot(db, "locked-all-bot"),
      (err) => err.code === "ledger_unavailable",
    );
    assert.equal(await liveRowCount(p1.id, "locked-all-bot"), 0);
    assert.equal(await liveRowCount(p2.id, "locked-all-bot"), 0);
    assert.equal((await S.resolveBotAccess(db, "locked-all-bot", p1.id)).kind, "none");
    assert.equal((await S.resolveBotAccess(db, "locked-all-bot", p2.id)).kind, "none");
  } finally {
    rmSync(`${LEDGER}.lock`, { force: true });
  }
  await S.revokeAllSharesForBot(db, "locked-all-bot");
  assert.equal(readDoc().live[`${p1.id}:locked-all-bot`], undefined);
  assert.equal(readDoc().live[`${p2.id}:locked-all-bot`], undefined);
});

// ─── the owner-facing refusal text, and the audit a half-recorded revoke still writes ─────

// The one owner-facing message of a `ledger_unavailable` refusal.
const LEDGER_UNAVAILABLE_TEXT =
  "Crow couldn't save this sharing change because its sharing records can't be read right now. "
  + "Try again, or check the gateway log.";

const auditRows = async (projectId, action) => (await db.execute({
  sql: "SELECT action, actor_type, target, payload FROM project_audit_log WHERE project_id = ? AND action = ? ORDER BY id",
  args: [Number(projectId), action],
})).rows;

test("the ledger_unavailable refusal carries the owner-approved text exactly", async () => {
  resetFiles();
  setEra("converted");
  L.createBotShareLedger();
  const p = await mkProject("Refusal text");
  await mkBot("text-bot");

  assert.equal(S.shareLedgerUnavailable().message, LEDGER_UNAVAILABLE_TEXT);
  assert.equal(S.shareLedgerUnavailable().code, "ledger_unavailable");

  // The same text reaches the owner through a real refusal, not just the factory.
  seam.clearBotShareLedger();
  try {
    await assert.rejects(
      () => S.grantShare(db, { projectId: p.id, botId: "text-bot", level: "read" }),
      (err) => err.code === "ledger_unavailable" && err.message === LEDGER_UNAVAILABLE_TEXT,
    );
    await assert.rejects(
      () => S.revokeShare(db, { projectId: p.id, botId: "text-bot" }),
      (err) => err.code === "ledger_unavailable" && err.message === LEDGER_UNAVAILABLE_TEXT,
    );
  } finally {
    L.installBotShareLedgerImpl();
  }
});

test("a held-lock revokeShare audits the revoked row before it refuses", async () => {
  resetFiles();
  setEra("converted");
  L.createBotShareLedger();
  const p = await mkProject("Audited locked revoke");
  const botId = "audited-lock-bot";
  await mkBot(botId);
  await S.grantShare(db, { projectId: p.id, botId, level: "read_write" });
  assert.deepEqual((await auditRows(p.id, "share.revoke")).map((r) => r.target), []);

  writeFileSync(`${LEDGER}.lock`, JSON.stringify({ pid: process.pid }) + "\n", { mode: 0o600 });
  try {
    await assert.rejects(
      () => S.revokeShare(db, { projectId: p.id, botId }),
      (err) => err.code === "ledger_unavailable",
    );
    assert.equal(await liveRowCount(p.id, botId), 0, "the row is revoked anyway");
    // The audit is written for the revoked row even though the call refused: the owner's timeline
    // shows the revoke that really happened.
    const rows = await auditRows(p.id, "share.revoke");
    assert.equal(rows.length, 1, "exactly one share.revoke audit row");
    assert.deepEqual(
      { actor: rows[0].actor_type, target: rows[0].target, payload: JSON.parse(rows[0].payload) },
      { actor: "local", target: `bot:${botId}`, payload: { level: "read_write" } },
    );
    assert.ok(readDoc().live[`${p.id}:${botId}`], "the ledger entry could not be tombstoned");
  } finally {
    rmSync(`${LEDGER}.lock`, { force: true });
  }

  // The retry finishes the ledger entry, and audits once more (the revoke it now completes).
  await S.revokeShare(db, { projectId: p.id, botId });
  assert.equal((await auditRows(p.id, "share.revoke")).length, 2);
  assert.equal(readDoc().live[`${p.id}:${botId}`], undefined);
});
