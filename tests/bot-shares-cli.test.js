/**
 * The owner share CLI (`scripts/cli/bot-shares.mjs`): list the share rows and their ledger state,
 * show an approval digest, approve one held share, and tombstone a pair.
 *
 * The authority is the owner ledger (`<CROW_HOME>/secrets/bot-shares.json`), never the bot-writable
 * `project_bot_shares` row, so `--approve` re-reads the row, insists on the digest the operator read,
 * and refuses an archived project, a revoked row or a bot whose definition does not verify — writing
 * nothing in any of those cases. crow.db is opened READ-ONLY: nothing here may change it.
 *
 * Scratch CROW_HOME / data dir, a real crow.db from scripts/init-db.js, and the CLI driven both
 * in-process (its exported functions) and as a real child process (`spawnSync`).
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";

const REPO = join(import.meta.dirname, "..");
const dir = mkdtempSync(join(tmpdir(), "bot-shares-cli-"));
const HOME = join(dir, "home");
const CROW_HOME = join(dir, "crow");
const DATA = join(dir, "data");
const DB_FILE = join(DATA, "crow.db");
const LEDGER = join(CROW_HOME, "secrets", "bot-shares.json");
const ERA = join(CROW_HOME, "secrets", "bot-share-era.json");

mkdirSync(HOME, { recursive: true });
mkdirSync(DATA, { recursive: true });
mkdirSync(join(CROW_HOME, "secrets"), { recursive: true, mode: 0o700 });

process.env.HOME = HOME;
process.env.CROW_HOME = CROW_HOME;
process.env.CROW_DATA_DIR = DATA;
process.env.CROW_DB_PATH = DB_FILE;
// A rollback journal keeps the "crow.db was never written" check meaningful (no -shm/-wal churn).
process.env.CROW_JOURNAL_MODE = "DELETE";
process.env.CROW_DISABLE_INSTANCE_SYNC = "1";

// Importing the ledger installs it into the import-free seam, as the gateway and the bot host do.
const L = await import("../servers/shared/bot-share-ledger.js");
const S = await import("../servers/shared/project-bot-shares.js");
const { createDbClient } = await import("../servers/db.js");
const { writeBotDef } = await import("../servers/shared/bot-def-store.js");
const CLI = await import("../scripts/cli/bot-shares.mjs");

let db = null;
let seq = 0;

before(async () => {
  execFileSync(process.execPath, ["scripts/init-db.js"], { env: { ...process.env }, cwd: REPO, stdio: "pipe" });
  db = createDbClient();
  // The conversion has run: the ledger decides, exactly as on a real instance after the boot.
  L.createBotShareLedger();
  L.writeBotShareEraState("converted", { reason: "test" });
});

after(() => {
  try { db && db.close && db.close(); } catch { /* closed */ }
  rmSync(dir, { recursive: true, force: true });
});

// ─── fixtures ──────────────────────────────────────────────────────────────

const run = (...args) => spawnSync(process.execPath, ["scripts/cli/bot-shares.mjs", ...args], {
  cwd: REPO, env: { ...process.env }, encoding: "utf8", timeout: 120_000,
});

async function mkProject(name) {
  seq += 1;
  const r = await db.execute({
    sql: "INSERT INTO project_spaces (slug, name) VALUES (?, ?)",
    args: [`cli-proj-${seq}`, name],
  });
  const { rows } = await db.execute({
    sql: "SELECT id, uuid FROM project_spaces WHERE id = ?",
    args: [Number(r.lastInsertRowid)],
  });
  return { id: Number(rows[0].id), uuid: String(rows[0].uuid), name };
}

async function mkBot(botId) {
  await writeBotDef(db, {
    bot_id: botId, display_name: botId, definition: { system_prompt: "share cli" }, enabled: 1,
    project_id: null, mode: "insert",
  });
  return botId;
}

async function insertRow(projectId, botId, level = "read_write", revokedAt = null) {
  const r = await db.execute({
    sql: "INSERT INTO project_bot_shares (project_id, bot_id, level, revoked_at) VALUES (?,?,?,?)",
    args: [Number(projectId), String(botId), level, revokedAt],
  });
  return Number(r.lastInsertRowid);
}

const ledgerDoc = () => {
  const r = L.readBotShareLedger();
  assert.equal(r.ok, true, `the ledger must read: ${r.reason}`);
  return r.doc;
};
const ledgerLevel = (projectId, botId, projectUuid) => {
  const entry = L.ledgerShareFor(ledgerDoc(), projectId, botId, projectUuid);
  return entry ? entry.level : null;
};
const ledgerDigest = (command) => /^digest ([0-9a-f]{32})$/m.exec(command.stdout || "");
const dbDigest = () => createHash("sha256").update(readFileSync(DB_FILE)).digest("hex");
const ledgerBytes = () => {
  try { return createHash("sha256").update(readFileSync(LEDGER)).digest("hex"); } catch { return null; }
};

// ─── --list ────────────────────────────────────────────────────────────────

test("--list shows every live row with its ledger state and never a revoked one", async () => {
  const held = await mkProject("Held project");
  const granted = await mkProject("Granted project");
  const tomb = await mkProject("Tombstoned project");
  const mismatch = await mkProject("Mismatched project");
  const revoked = await mkProject("Revoked project");
  // A project name is text from the database: it is printed escaped, never as raw line breaks.
  const tricky = await mkProject("Two\nlines");
  for (const botId of ["held-bot", "granted-bot", "tomb-bot", "mismatch-bot", "revoked-bot", "tricky-bot"]) {
    await mkBot(botId);
  }
  await insertRow(held.id, "held-bot", "read_write");
  await insertRow(granted.id, "granted-bot", "read_write");
  await insertRow(tomb.id, "tomb-bot", "read_write");
  await insertRow(mismatch.id, "mismatch-bot", "read_write");
  await insertRow(revoked.id, "revoked-bot", "read_write", new Date().toISOString());
  await insertRow(tricky.id, "tricky-bot", "read");

  // The ledger says `read` where the row says `read_write`: the ledger's level is what is shown.
  L.writeLedgerGrant({ projectId: granted.id, botId: "granted-bot", level: "read", projectUuid: granted.uuid });
  L.writeLedgerGrant({ projectId: tomb.id, botId: "tomb-bot", level: "read_write", projectUuid: tomb.uuid });
  L.writeLedgerRevoke({ projectId: tomb.id, botId: "tomb-bot" });
  L.writeLedgerGrant({ projectId: mismatch.id, botId: "mismatch-bot", level: "read_write", projectUuid: "0".repeat(32) });

  const out = run("--list");
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /^crow\.db: /m);
  assert.match(out.stdout, /^ledger file: /m);
  assert.match(out.stdout, /^era: {9}converted$/m);
  const lines = out.stdout.split("\n").filter((l) => /^project #/.test(l));
  const label = (pid) => lines.filter((l) => l.startsWith(`project #${pid}  `));
  assert.equal(label(held.id).length, 1, "one line per live row");
  assert.match(label(held.id)[0], / held$/);
  assert.match(label(granted.id)[0], / granted \(ledger read\)$/, "the ledger's level, not the row's");
  assert.match(label(tomb.id)[0], / tombstoned$/);
  assert.match(label(mismatch.id)[0], / uuid-mismatch$/);
  assert.equal(label(revoked.id).length, 0, "a revoked row is not a share");
  assert.equal(lines.filter((l) => l.includes("Two\\u000aline")).length, 1, "a name's line break is escaped");
  assert.equal(out.stdout.split("\n").filter((l) => l === "lines").length, 0, "no raw line break from a name");

  // The same model in-process, without a terminal.
  const states = CLI.listShareStates({ dbFile: DB_FILE });
  const byId = new Map(states.map((s) => [s.project_id, s]));
  assert.deepEqual(byId.get(granted.id), {
    project_id: granted.id, project_uuid: granted.uuid, project_name: "Granted project",
    bot_id: "granted-bot", row_level: "read_write", level: "read", state: "granted",
  });
  assert.equal(byId.get(tomb.id).state, "tombstoned");
  assert.equal(byId.get(mismatch.id).state, "uuid-mismatch");
  assert.equal(byId.get(held.id).state, "held");
  assert.equal(byId.has(revoked.id), false);
});

// ─── --show / --approve ───────────────────────────────────────────────────

test("--show prints a 32-hex digest over exactly the row's share content", async () => {
  const p = await mkProject("Show project");
  await mkBot("show-bot");
  await insertRow(p.id, "show-bot", "read_write");

  const first = run("--show", String(p.id), "show-bot");
  assert.equal(first.status, 0, first.stderr);
  const m = ledgerDigest(first);
  assert.ok(m, `a digest line: ${first.stdout}`);
  const expected = createHash("sha256").update(JSON.stringify({
    v: 1, projectId: p.id, projectUuid: p.uuid, botId: "show-bot", level: "read_write",
  })).digest("hex").slice(0, 32);
  assert.equal(m[1], expected, "the digest is the canonical JSON of the row's share content");
  assert.equal(CLI.shareDigest({ projectId: p.id, projectUuid: p.uuid, botId: "show-bot", level: "read_write" }), expected);
  assert.match(first.stdout, new RegExp(`#${p.id}`));
  assert.match(first.stdout, new RegExp(p.uuid));
  assert.match(first.stdout, /Show project/);
  assert.match(first.stdout, /\| state: {4}held/);
  assert.match(first.stdout, /\| bot def: {2}verified/);

  const again = run("--show", String(p.id), "show-bot");
  assert.equal(again.status, 0, again.stderr);
  assert.equal(ledgerDigest(again)[1], expected, "the digest is stable");
  // A change to the row is a different digest.
  assert.notEqual(CLI.shareDigest({ projectId: p.id, projectUuid: p.uuid, botId: "show-bot", level: "read" }), expected);

  const missing = run("--show", String(p.id), "no-such-bot");
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /no live share/);
});

test("--approve with the digest --show printed records the grant; the ledger then grants it", async () => {
  const p = await mkProject("Approve project");
  await mkBot("approve-bot");
  await insertRow(p.id, "approve-bot", "read_write");
  assert.equal(ledgerLevel(p.id, "approve-bot", p.uuid), null, "held before the approval");

  const digest = ledgerDigest(run("--show", String(p.id), "approve-bot"))[1];
  const out = run("--approve", String(p.id), "approve-bot", digest);
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.stdout.trim().split("\n").length, 1, "one line saying what was recorded");
  assert.match(out.stdout, /^recorded: /);
  assert.match(out.stdout, new RegExp(`#${p.id}`));
  assert.match(out.stdout, /at read_write/);

  // The ledger's own read (what every reader and the bot host use) now grants the share.
  assert.equal(ledgerLevel(p.id, "approve-bot", p.uuid), "read_write");
  const access = await S.resolveBotAccess(db, "approve-bot", p.id);
  assert.deepEqual({ kind: access.kind, level: access.level }, { kind: "share", level: "read_write" });
  assert.equal((await S.listSharesForBot(db, "approve-bot")).filter((s) => s.project_id === p.id)[0].level, "read_write");

  // A second approval of the same row is harmless (the same entry, a newer generation).
  const before = ledgerDoc();
  const twice = run("--approve", String(p.id), "approve-bot", digest);
  assert.equal(twice.status, 0, twice.stderr);
  const afterDoc = ledgerDoc();
  assert.equal(ledgerLevel(p.id, "approve-bot", p.uuid), "read_write");
  assert.ok(afterDoc.gen > before.gen);
});

test("--show prints no digest for a row whose project row is gone, and --list labels it project-missing", () => {
  // A share row can outlive its project row (foreign keys are not enforced on production
  // connections): there is no uuid to bind a grant to, so there is nothing to approve.
  const raw = new Database(DB_FILE);
  try {
    raw.pragma("foreign_keys = OFF");
    raw.prepare("INSERT INTO project_bot_shares (project_id, bot_id, level) VALUES (?, ?, ?)").run(987654, "orphan-bot", "read");
  } finally { raw.close(); }

  const out = run("--show", "987654", "orphan-bot");
  assert.equal(out.status, 0, out.stderr);
  assert.equal(ledgerDigest(out), null, "a digest here could never be approved");
  assert.match(out.stdout, /no digest: the project row is missing/);
  assert.match(out.stdout, /\| state: {4}project-missing/);
  assert.equal(CLI.listShareStates({ dbFile: DB_FILE }).find((s) => s.project_id === 987654).state, "project-missing");

  const refused = run("--approve", "987654", "orphan-bot", "b".repeat(32));
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /archived or deleted/);
});

// ─── refusals (nothing written) ────────────────────────────────────────────

test("a wrong digest, an archived project, an unverified bot and a revoked row each refuse with nothing written", async () => {
  const p = await mkProject("Refusals");
  await mkBot("refuse-bot");
  await insertRow(p.id, "refuse-bot", "read_write");
  const digest = ledgerDigest(run("--show", String(p.id), "refuse-bot"))[1];
  const bytes = ledgerBytes();

  // 1. A digest that is not the row's.
  const wrong = run("--approve", String(p.id), "refuse-bot", "0".repeat(32));
  assert.equal(wrong.status, 1);
  assert.match(wrong.stderr, /digest does not match/);
  assert.equal(ledgerBytes(), bytes, "nothing was written");
  assert.equal(ledgerLevel(p.id, "refuse-bot", p.uuid), null);

  // 2. An archived project (the user's lifecycle state).
  const archived = await mkProject("Archived project");
  await mkBot("archived-bot");
  await insertRow(archived.id, "archived-bot", "read");
  await db.execute({ sql: "UPDATE project_spaces SET status = 'archived' WHERE id = ?", args: [archived.id] });
  const aDigest = ledgerDigest(run("--show", String(archived.id), "archived-bot"))[1];
  const aOut = run("--approve", String(archived.id), "archived-bot", aDigest);
  assert.equal(aOut.status, 1);
  assert.match(aOut.stderr, /archived or deleted/);
  assert.equal(ledgerLevel(archived.id, "archived-bot", archived.uuid), null);

  // 2b. A tombstoned project (a permanent delete wrote archived_at).
  const tomb = await mkProject("Tombstoned project");
  await mkBot("tomb-project-bot");
  await insertRow(tomb.id, "tomb-project-bot", "read");
  await db.execute({ sql: "UPDATE project_spaces SET archived_at = datetime('now') WHERE id = ?", args: [tomb.id] });
  const tDigest = ledgerDigest(run("--show", String(tomb.id), "tomb-project-bot"))[1];
  const tOut = run("--approve", String(tomb.id), "tomb-project-bot", tDigest);
  assert.equal(tOut.status, 1);
  assert.match(tOut.stderr, /archived or deleted/);
  assert.equal(ledgerLevel(tomb.id, "tomb-project-bot", tomb.uuid), null);

  // 3. A bot whose definition changed outside Crow: the row is there, the definition does not verify.
  const unverified = await mkProject("Unverified project");
  await mkBot("unverified-bot");
  await insertRow(unverified.id, "unverified-bot", "read");
  const uDigest = ledgerDigest(run("--show", String(unverified.id), "unverified-bot"))[1];
  await db.execute({
    sql: "UPDATE pi_bot_defs SET definition = ? WHERE bot_id = ?",
    args: [JSON.stringify({ system_prompt: "tampered" }), "unverified-bot"],
  });
  const uOut = run("--approve", String(unverified.id), "unverified-bot", uDigest);
  assert.equal(uOut.status, 1);
  assert.match(uOut.stderr, /does not verify/);
  assert.equal(ledgerLevel(unverified.id, "unverified-bot", unverified.uuid), null);
  assert.match(run("--show", String(unverified.id), "unverified-bot").stdout, /\| bot def: {2}NOT verified/);

  // 4. A revoked row is not a live share, whatever digest is offered.
  const revoked = await mkProject("Revoked only");
  await mkBot("revoked-only-bot");
  await insertRow(revoked.id, "revoked-only-bot", "read", new Date().toISOString());
  const rOut = run("--approve", String(revoked.id), "revoked-only-bot", "a".repeat(32));
  assert.equal(rOut.status, 1);
  assert.match(rOut.stderr, /no live share/);
  assert.equal(ledgerLevel(revoked.id, "revoked-only-bot", revoked.uuid), null);

  // Nothing above touched the ledger beyond what the fixtures wrote.
  assert.equal(ledgerBytes(), bytes);
});

// ─── --revoke ─────────────────────────────────────────────────────────────

test("--revoke tombstones the pair, with or without a row, and the tombstone is kept", async () => {
  const p = await mkProject("Revoke project");
  await mkBot("revoke-cli-bot");
  await insertRow(p.id, "revoke-cli-bot", "read_write");
  L.writeLedgerGrant({ projectId: p.id, botId: "revoke-cli-bot", level: "read_write", projectUuid: p.uuid });
  assert.equal(ledgerLevel(p.id, "revoke-cli-bot", p.uuid), "read_write");

  const out = run("--revoke", String(p.id), "revoke-cli-bot");
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /^revoked: /);
  assert.equal(ledgerLevel(p.id, "revoke-cli-bot", p.uuid), null);
  const doc = ledgerDoc();
  assert.equal(doc.live[`${p.id}:revoke-cli-bot`], undefined);
  assert.ok(Number.isInteger(doc.tomb[`${p.id}:revoke-cli-bot`]), "the pair is kept as a tombstone");

  // A pair with no row and no entry revokes the same way (it must be able to say "never again").
  const bare = await mkProject("Revoke bare");
  const bareOut = run("--revoke", String(bare.id), "never-granted-bot");
  assert.equal(bareOut.status, 0, bareOut.stderr);
  assert.match(bareOut.stdout, /no live entry/);
  assert.ok(Number.isInteger(ledgerDoc().tomb[`${bare.id}:never-granted-bot`]));

  // The row is untouched (the CLI writes no row) and reads as tombstoned.
  const listed = CLI.listShareStates({ dbFile: DB_FILE }).find((s) => s.project_id === p.id);
  assert.equal(listed.state, "tombstoned");
});

// ─── arguments and the database ───────────────────────────────────────────

test("bad arguments exit 2 and print a usage line", () => {
  for (const args of [[], ["--nope"], ["--list", "extra"], ["--show"], ["--show", String(1)], ["--revoke", "1"],
    ["--approve", "1", "bot"], ["--show", "not-a-number", "bot"], ["--approve", "1", "bot", "nothex"]]) {
    const out = run(...args);
    assert.equal(out.status, 2, `${JSON.stringify(args)}: ${out.stderr}`);
    assert.match(out.stderr, /usage:/);
  }
});

test("the CLI never writes crow.db, and refuses a crow.db that is not this CROW_HOME's", async () => {
  const p = await mkProject("Read only");
  await mkBot("readonly-bot");
  const rowId = await insertRow(p.id, "readonly-bot", "read_write");
  const digest = ledgerDigest(run("--show", String(p.id), "readonly-bot"))[1];
  const mtime = statSync(DB_FILE).mtimeMs;
  const hash = dbDigest();

  assert.equal(run("--list").status, 0);
  assert.equal(run("--show", String(p.id), "readonly-bot").status, 0);
  assert.equal(run("--approve", String(p.id), "readonly-bot", digest).status, 0);
  assert.equal(run("--revoke", String(p.id), "readonly-bot").status, 0);

  assert.equal(dbDigest(), hash, "crow.db is byte-for-byte unchanged");
  assert.equal(statSync(DB_FILE).mtimeMs, mtime, "not even touched");
  const { rows } = await db.execute({ sql: "SELECT level, revoked_at FROM project_bot_shares WHERE id = ?", args: [rowId] });
  assert.deepEqual({ level: rows[0].level, revoked_at: rows[0].revoked_at }, { level: "read_write", revoked_at: null });

  // Another instance's crow.db is refused, so an approval can never land in this ledger.
  const other = mkdtempSync(join(tmpdir(), "bot-shares-cli-other-"));
  try {
    writeFileSync(join(other, "crow.db"), "");
    const out = spawnSync(process.execPath, ["scripts/cli/bot-shares.mjs", "--list"], {
      cwd: REPO, env: { ...process.env, CROW_DB_PATH: join(other, "crow.db") }, encoding: "utf8", timeout: 120_000,
    });
    assert.equal(out.status, 2);
    assert.match(out.stderr, /not under CROW_HOME/);
  } finally { rmSync(other, { recursive: true, force: true }); }
});

test("before the conversion (no era, no ledger file yet) --list still reports the rows, all held", () => {
  const savedLedger = readFileSync(LEDGER);
  const savedEra = readFileSync(ERA);
  rmSync(LEDGER, { force: true });
  rmSync(ERA, { force: true });
  try {
    const out = run("--list");
    assert.equal(out.status, 0, out.stderr);
    assert.match(out.stdout, /^era: {9}absent$/m);
    assert.match(out.stdout, /^ledger: {6}ok \(no file yet\)$/m);
    assert.match(out.stdout, / held$/m, "nothing can be granted before the ledger exists");
  } finally {
    writeFileSync(LEDGER, savedLedger, { mode: 0o600 });
    writeFileSync(ERA, savedEra, { mode: 0o600 });
  }
});

// ─── a share can't hide from the owner ───────────────────────────────────

/** A bot with a home project (the `--approve` rules read `pi_bot_defs.project_id`). */
async function mkBotWithHome(botId, homeProjectId) {
  await writeBotDef(db, {
    bot_id: botId, display_name: botId, definition: { system_prompt: "share cli" }, enabled: 1,
    project_id: homeProjectId, mode: "insert",
  });
  return botId;
}

/** An active member whose contact is not the local owner: the "outside member" a share refuses. */
async function mkOutsideMember(projectId) {
  const crowId = `cli-peer-${projectId}`.padEnd(16, "0");
  const r = await db.execute({
    sql: "INSERT INTO contacts (crow_id, display_name, ed25519_pubkey, secp256k1_pubkey, origin) VALUES (?,?,?,'x','remote')",
    args: [crowId, `Peer ${projectId}`, `${projectId}`.padEnd(64, "a")],
  });
  await db.execute({
    sql: "INSERT INTO project_members (project_id, contact_id, role, mode) VALUES (?,?, 'viewer', 'live')",
    args: [Number(projectId), Number(r.lastInsertRowid)],
  });
}

test("--list shows a share a bot hid (a ledger entry with no live row) as ledger-only, and revoking it tombstones the pair", async () => {
  const p = await mkProject("Ledger only project");
  await mkBot("ledger-only-bot");
  const rowId = await insertRow(p.id, "ledger-only-bot", "read_write");
  L.writeLedgerGrant({ projectId: p.id, botId: "ledger-only-bot", level: "read", projectUuid: p.uuid });

  // The bot revokes its own row (crow.db is bot-writable); the ledger keeps the grant.
  await db.execute({ sql: "UPDATE project_bot_shares SET revoked_at = ? WHERE id = ?", args: [new Date().toISOString(), rowId] });

  const out = run("--list");
  assert.equal(out.status, 0, out.stderr);
  const lines = out.stdout.split("\n").filter((l) => l.startsWith(`project #${p.id}  `));
  assert.equal(lines.length, 1, `one line for the hidden share: ${out.stdout}`);
  assert.match(lines[0], /Ledger only project/);
  assert.match(lines[0], /row \(none\)/);
  assert.match(lines[0], / ledger-only \(ledger read\)$/, "the ledger's level, and the ledger-only state");

  // The same model in-process, without a terminal.
  assert.deepEqual(CLI.listShareStates({ dbFile: DB_FILE }).filter((s) => s.project_id === p.id), [{
    project_id: p.id, project_uuid: p.uuid, project_name: "Ledger only project",
    bot_id: "ledger-only-bot", row_level: null, level: "read", state: "ledger-only",
  }]);

  // revokeShare with no live row still tombstones it, so the owner can always take it away.
  const revoked = await S.revokeShare(db, { projectId: p.id, botId: "ledger-only-bot" });
  assert.deepEqual(revoked, { ledgerOnly: true, rowRevoked: false });
  assert.equal(ledgerLevel(p.id, "ledger-only-bot", p.uuid), null);
  assert.deepEqual(CLI.listShareStates({ dbFile: DB_FILE }).filter((s) => s.project_id === p.id), []);

  // Clearing the row's `revoked_at` afterwards grants nothing: the pair is tombstoned.
  await db.execute({ sql: "UPDATE project_bot_shares SET revoked_at = NULL WHERE id = ?", args: [rowId] });
  assert.deepEqual(
    CLI.listShareStates({ dbFile: DB_FILE }).filter((s) => s.project_id === p.id).map((s) => s.state),
    ["tombstoned"],
  );
});

// ─── --approve applies grantShare's own rules ───────────────────────────

test("--approve refuses the bot's own home project, and either side having an outside member", async () => {
  // 1. The project is the bot's own home project: no share at all.
  const home = await mkProject("Approve home");
  await mkBotWithHome("home-project-bot", home.id);
  await insertRow(home.id, "home-project-bot", "read");
  const homeDigest = ledgerDigest(run("--show", String(home.id), "home-project-bot"))[1];
  const homeOut = run("--approve", String(home.id), "home-project-bot", homeDigest);
  assert.equal(homeOut.status, 1, homeOut.stderr);
  assert.match(homeOut.stderr, /own project/);
  assert.equal(ledgerLevel(home.id, "home-project-bot", home.uuid), null, "nothing was written");

  // 2. An outside member on the SHARED project.
  const shared = await mkProject("Approve with member");
  await mkBot("member-project-bot");
  await insertRow(shared.id, "member-project-bot", "read");
  await mkOutsideMember(shared.id);
  const sharedDigest = ledgerDigest(run("--show", String(shared.id), "member-project-bot"))[1];
  const sharedOut = run("--approve", String(shared.id), "member-project-bot", sharedDigest);
  assert.equal(sharedOut.status, 1, sharedOut.stderr);
  assert.match(sharedOut.stderr, /outside member/);
  assert.equal(ledgerLevel(shared.id, "member-project-bot", shared.uuid), null, "nothing was written");

  // 3. An outside member on the BOT'S home project.
  const homeTwo = await mkProject("Approve home two");
  const target = await mkProject("Approve target two");
  await mkBotWithHome("home-member-bot", homeTwo.id);
  await insertRow(target.id, "home-member-bot", "read");
  await mkOutsideMember(homeTwo.id);
  const targetDigest = ledgerDigest(run("--show", String(target.id), "home-member-bot"))[1];
  const targetOut = run("--approve", String(target.id), "home-member-bot", targetDigest);
  assert.equal(targetOut.status, 1, targetOut.stderr);
  assert.match(targetOut.stderr, /own project #\d+ has an outside member/);
  assert.equal(ledgerLevel(target.id, "home-member-bot", target.uuid), null, "nothing was written");
});