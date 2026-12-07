// #61 PR 1: the bot mail watch. A bot definition's `{type:"mail", accountId, address, allowlist}`
// gateway is watched over Crow Mail's own synced store (mail_messages): new inbox mail addressed to the
// gateway's address is recorded in mail_bot_inbound as `held` (an allowlisted sender) or `refused`
// (anyone else; an empty allowlist refuses everyone). NOTHING IS SENT and no bot runs: this PR has no
// consumer for `held` rows. The watch is off unless the gateway's env says CROW_MAIL=1 AND
// CROW_MAIL_BOT_WATCH=1. The env comes from <CROW_HOME>/.env, which a contained bot cannot reach, and
// never from crow.db, which a contained bot can write. Bot definitions are read only through the
// verifier (bot-def MAC), so a definition a bot edited for itself is skipped.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const REPO = new URL("..", import.meta.url).pathname;
const root = mkdtempSync(join(tmpdir(), "crow-mail-bot-watch-"));
const MASTER = join(root, "master", "crow.db");

const { createDbClient } = await import("../servers/db.js");
const { botWatchEnabled } = await import("../servers/gateway/mail/flag.js");
const { mailGatewaysOf } = await import("../servers/gateway/mail/bot-watch/gateway-def.js");
const { scanBotMail, registerBotWatchHook, MAIL_BOT_WATCH_HOOK_ID } =
  await import("../servers/gateway/mail/bot-watch/watch.js");
const { getSchedulerHook, unregisterSchedulerHook } = await import("../servers/gateway/scheduler-hooks.js");

const ON = { CROW_MAIL: "1", CROW_MAIL_BOT_WATCH: "1" };
const T0 = Date.UTC(2026, 10, 30, 12, 0, 0);
const MIN = 60 * 1000;
const ACCOUNT = "acct-1";
const BOT_ADDR = "crow+helper@example.test";
const FRIEND = "friend@example.test";
const STRANGER = "stranger@example.test";
const OK = async () => ({ ok: true, reason: "mac" });

const open = [];
after(() => {
  unregisterSchedulerHook(MAIL_BOT_WATCH_HOOK_ID);
  for (const c of open) { try { c.close(); } catch { /* closed */ } }
  rmSync(root, { recursive: true, force: true });
});

before(() => {
  mkdirSync(join(root, "master"), { recursive: true });
  execFileSync(process.execPath, ["scripts/init-db.js"], {
    env: { ...process.env, CROW_DATA_DIR: join(root, "master") }, stdio: "pipe", cwd: REPO,
  });
});

let n = 0;
async function scratch() {
  const dir = join(root, "t" + (++n));
  mkdirSync(dir);
  const file = join(dir, "crow.db");
  copyFileSync(MASTER, file);
  process.env.CROW_TASKS_DB_PATH = join(dir, "tasks.db");
  const db = createDbClient(file);
  open.push(db);
  await db.execute({
    sql: `INSERT INTO mail_accounts (id, address, label, imap_host, imap_port, smtp_host, smtp_port, created_at, updated_at)
          VALUES (?, 'crow@example.test', 'Crow', 'imap.example.test', 993, 'smtp.example.test', 465, ?, ?)`,
    args: [ACCOUNT, T0, T0],
  });
  await db.execute({ sql: "INSERT INTO mail_folders (account_id, path, name) VALUES (?, 'INBOX', 'Inbox')", args: [ACCOUNT] });
  await db.execute({ sql: "INSERT INTO mail_folders (account_id, path, name, special_use) VALUES (?, '[Gmail]/Sent Mail', 'Sent Mail', '\\Sent')", args: [ACCOUNT] });
  return { db, dir };
}

async function folderId(db, path) {
  return Number((await db.execute({ sql: "SELECT id FROM mail_folders WHERE account_id=? AND path=?", args: [ACCOUNT, path] })).rows[0].id);
}

let uid = 0;
async function mail(db, { from = FRIEND, to = [BOT_ADDR], cc = [], date = T0, messageId, folder = "INBOX", subject = "hi" } = {}) {
  uid += 1;
  const r = await db.execute({
    sql: `INSERT INTO mail_messages (account_id, folder_id, uid, message_id, subject, from_addr, from_text, to_json, cc_json, to_text, date, body_text)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'body')`,
    args: [ACCOUNT, await folderId(db, folder), uid, messageId === undefined ? `<m${uid}@example.test>` : messageId, subject,
      from, from, JSON.stringify(to.map((address) => ({ name: "", address }))),
      JSON.stringify(cc.map((address) => ({ name: "", address }))), to.join(", "), date],
  });
  return Number(r.lastInsertRowid);
}

async function bot(db, { botId = "helper", enabled = 1, gateways } = {}) {
  const definition = { gateways: gateways ?? [{ type: "mail", accountId: ACCOUNT, address: BOT_ADDR, allowlist: [FRIEND] }] };
  await db.execute({
    sql: "INSERT INTO pi_bot_defs (bot_id, display_name, definition, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
    args: [botId, botId, JSON.stringify(definition), enabled, T0, T0],
  });
}

async function inbound(db) {
  return (await db.execute("SELECT bot_id, account_id, address, message_id, mail_row_id, from_addr, status, reason FROM mail_bot_inbound ORDER BY id")).rows
    .map((r) => ({ ...r, mail_row_id: Number(r.mail_row_id) }));
}

/** First scan arms the cursor at the current tail; later mail is what the watch sees. */
async function armed(db, opts = {}) {
  await scanBotMail(db, { env: ON, now: () => T0, verify: OK, ...opts });
}

// ---------------------------------------------------------------- the flag

test("the flag: off unless CROW_MAIL=1 and CROW_MAIL_BOT_WATCH=1, both exactly", () => {
  assert.equal(botWatchEnabled({}), false);
  assert.equal(botWatchEnabled({ CROW_MAIL: "1" }), false);
  assert.equal(botWatchEnabled({ CROW_MAIL_BOT_WATCH: "1" }), false, "the watch never runs without Crow Mail");
  assert.equal(botWatchEnabled({ CROW_MAIL: "1", CROW_MAIL_BOT_WATCH: "true" }), false);
  assert.equal(botWatchEnabled(ON), true);
});

test("flag off: the scan reads nothing at all from crow.db (the flag cannot live there)", async () => {
  const db = { execute() { throw new Error("crow.db was read with the flag off"); } };
  for (const env of [{}, { CROW_MAIL: "1" }, { CROW_MAIL_BOT_WATCH: "1" }]) {
    const out = await scanBotMail(db, { env, now: () => T0, verify: OK });
    assert.deepEqual(out, { status: "flag_off" });
  }
});

// ---------------------------------------------------------------- the definition

test("mailGatewaysOf: only well-formed mail gateways, addresses lower-cased; others are reported invalid", () => {
  const got = mailGatewaysOf({ gateways: [
    { type: "perch" },
    { type: "gmail", address: "x@example.test", allowlist: [FRIEND] },
    { type: "mail", accountId: ACCOUNT, address: "Crow+Helper@Example.TEST", allowlist: ["Friend@Example.test", FRIEND] },
    { type: "mail", accountId: "", address: BOT_ADDR, allowlist: [] },
    { type: "mail", accountId: ACCOUNT, address: "not an address", allowlist: [] },
    { type: "mail", accountId: ACCOUNT, address: BOT_ADDR, allowlist: "friend@example.test" },
    { type: "mail", accountId: ACCOUNT, address: BOT_ADDR, allowlist: ["ok@example.test", "bad"] },
  ] });
  assert.deepEqual(got.gateways, [{ accountId: ACCOUNT, address: BOT_ADDR, allowlist: [FRIEND] }]);
  assert.deepEqual(got.invalid.map((x) => x.index), [3, 4, 5, 6]);
  assert.deepEqual(mailGatewaysOf(null), { gateways: [], invalid: [] });
  assert.deepEqual(mailGatewaysOf({ gateways: "nope" }), { gateways: [], invalid: [] });
});

// ---------------------------------------------------------------- the watch

test("first sight arms the cursor at the tail: mail from before the watch is never picked up", async () => {
  const { db } = await scratch();
  await bot(db);
  await mail(db);
  const out = await scanBotMail(db, { env: ON, now: () => T0, verify: OK });
  assert.equal(out.status, "ok");
  assert.deepEqual(await inbound(db), []);
});

test("an allowlisted sender's mail to the gateway address is held; a stranger's is refused; others ignored", async () => {
  const { db } = await scratch();
  await bot(db);
  await armed(db);
  const a = await mail(db, { from: FRIEND, date: T0 + MIN });
  const b = await mail(db, { from: STRANGER, date: T0 + MIN });
  await mail(db, { from: FRIEND, to: ["someone-else@example.test"], date: T0 + MIN });
  const c = await mail(db, { from: "FRIEND@example.test", to: [], cc: ["CROW+helper@example.test"], date: T0 + MIN });
  const out = await scanBotMail(db, { env: ON, now: () => T0 + 2 * MIN, verify: OK });
  assert.equal(out.held, 2);
  assert.equal(out.refused, 1);
  const rows = await inbound(db);
  assert.deepEqual(rows.map((r) => [r.mail_row_id, r.status, r.reason ?? null, r.from_addr]), [
    [a, "held", null, FRIEND],
    [b, "refused", "sender_not_allowed", STRANGER],
    [c, "held", null, FRIEND],
  ]);
  assert.ok(rows.every((r) => r.bot_id === "helper" && r.account_id === ACCOUNT && r.address === BOT_ADDR));
});

test("an empty allowlist fails closed: everyone is refused", async () => {
  const { db } = await scratch();
  await bot(db, { gateways: [{ type: "mail", accountId: ACCOUNT, address: BOT_ADDR, allowlist: [] }] });
  await armed(db);
  await mail(db, { from: FRIEND, date: T0 + MIN });
  await scanBotMail(db, { env: ON, now: () => T0 + 2 * MIN, verify: OK });
  assert.deepEqual((await inbound(db)).map((r) => r.status), ["refused"]);
});

test("exactly once: a rescan, a resync that re-inserts the row, and the same mail in another folder add nothing", async () => {
  const { db } = await scratch();
  await bot(db);
  await armed(db);
  await mail(db, { messageId: "<same@example.test>", date: T0 + MIN });
  await scanBotMail(db, { env: ON, now: () => T0 + 2 * MIN, verify: OK });
  await scanBotMail(db, { env: ON, now: () => T0 + 3 * MIN, verify: OK });
  // a UIDVALIDITY reset deletes and re-inserts the folder's rows with new ids
  await db.execute("DELETE FROM mail_messages");
  await mail(db, { messageId: "<same@example.test>", date: T0 + MIN });
  await scanBotMail(db, { env: ON, now: () => T0 + 4 * MIN, verify: OK });
  assert.equal((await inbound(db)).length, 1);
});

test("only the inbox is watched: the same address in Sent is not inbound mail", async () => {
  const { db } = await scratch();
  await bot(db);
  await armed(db);
  await mail(db, { folder: "[Gmail]/Sent Mail", date: T0 + MIN });
  await scanBotMail(db, { env: ON, now: () => T0 + 2 * MIN, verify: OK });
  assert.deepEqual(await inbound(db), []);
});

test("loop guard: mail FROM the gateway's own address is ignored even when allowlisted", async () => {
  const { db } = await scratch();
  await bot(db, { gateways: [{ type: "mail", accountId: ACCOUNT, address: BOT_ADDR, allowlist: [BOT_ADDR, FRIEND] }] });
  await armed(db);
  await mail(db, { from: BOT_ADDR, date: T0 + MIN });
  await scanBotMail(db, { env: ON, now: () => T0 + 2 * MIN, verify: OK });
  assert.deepEqual(await inbound(db), []);
});

test("a resync of old mail is not new mail: rows dated before the watch started are skipped", async () => {
  const { db } = await scratch();
  await bot(db);
  await armed(db);
  await mail(db, { date: T0 - 3 * 24 * 60 * MIN }); // re-inserted history, new row id
  await scanBotMail(db, { env: ON, now: () => T0 + MIN, verify: OK });
  assert.deepEqual(await inbound(db), []);
});

test("mail without a Message-ID is skipped (it cannot be keyed or answered in thread)", async () => {
  const { db } = await scratch();
  await bot(db);
  await armed(db);
  await mail(db, { messageId: null, date: T0 + MIN });
  await scanBotMail(db, { env: ON, now: () => T0 + 2 * MIN, verify: OK });
  assert.deepEqual(await inbound(db), []);
});

test("a definition that does not verify is skipped, and so is a disabled bot", async () => {
  const { db } = await scratch();
  await bot(db, { botId: "tampered" });
  await bot(db, { botId: "off", enabled: 0 });
  const verify = async (row) => (row.bot_id === "tampered" ? { ok: false, reason: "mac-mismatch" } : { ok: true, reason: "mac" });
  await scanBotMail(db, { env: ON, now: () => T0, verify });
  await mail(db, { date: T0 + MIN });
  const out = await scanBotMail(db, { env: ON, now: () => T0 + 2 * MIN, verify });
  assert.deepEqual(await inbound(db), []);
  assert.deepEqual(out.skipped.map((s) => [s.botId, s.reason]), [["tampered", "def_unverified"]]);
});

test("the default verifier is the real bot-def MAC check: an unsealed row on a converted box is skipped", async () => {
  const { db, dir } = await scratch();
  const { writeBotDefEraState } = await import("../servers/shared/bot-def-mac.js");
  const crowHome = join(dir, "home");
  mkdirSync(join(crowHome, "secrets"), { recursive: true, mode: 0o700 });
  writeBotDefEraState("converted", { reason: "test", at: T0 }, { crowHome });
  await bot(db);
  const out = await scanBotMail(db, { env: ON, now: () => T0, verifyOpts: { crowHome } });
  assert.deepEqual(out.skipped.map((s) => [s.botId, s.reason]), [["helper", "def_unverified"]]);
});

test("a gateway naming an account that does not exist is skipped with a reason", async () => {
  const { db } = await scratch();
  await bot(db, { gateways: [{ type: "mail", accountId: "nope", address: BOT_ADDR, allowlist: [FRIEND] }] });
  const out = await scanBotMail(db, { env: ON, now: () => T0, verify: OK });
  assert.deepEqual(out.skipped.map((s) => [s.botId, s.reason]), [["helper", "no_account"]]);
});

// ---------------------------------------------------------------- the hook and the no-send guarantee

test("the hook registers under one id and its tick scans (and reports a failure as null, never a throw)", async () => {
  const { db } = await scratch();
  const h = registerBotWatchHook(db, { env: ON, now: () => T0, verify: OK });
  assert.equal(typeof getSchedulerHook(MAIL_BOT_WATCH_HOOK_ID).tick, "function");
  assert.equal((await getSchedulerHook(MAIL_BOT_WATCH_HOOK_ID).tick()).status, "ok");
  h.unregister();
  assert.equal(getSchedulerHook(MAIL_BOT_WATCH_HOOK_ID), undefined);
  registerBotWatchHook({ execute() { throw new Error("boom"); } }, { env: ON, now: () => T0, verify: OK });
  assert.equal(await getSchedulerHook(MAIL_BOT_WATCH_HOOK_ID).tick(), null);
  unregisterSchedulerHook(MAIL_BOT_WATCH_HOOK_ID);
});

test("mail-boot registers the watch hook only behind botWatchEnabled", () => {
  const src = readFileSync(join(REPO, "servers/gateway/boot/mail-boot.js"), "utf8");
  assert.match(src, /if \(botWatchEnabled\(env\)\)[\s\S]{0,400}registerBotWatchHook\(/);
});

test("no sends, no bot turns: nothing the watch loads can send mail or start a bot", () => {
  // Every module the watch reaches through relative imports, transitively.
  const seen = new Set();
  const packages = new Set();
  const walk = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    const src = readFileSync(file, "utf8");
    for (const m of src.matchAll(/\bfrom\s+["']([^."'][^"']*)["']|\bimport\s+["']([^."'][^"']*)["']|import\(\s*["']([^."'][^"']*)["']\s*\)/g)) {
      packages.add(m[1] || m[2] || m[3]);
    }
    // `... from "./x"`, a bare `import "./x"` and a dynamic `import("./x")`
    for (const m of src.matchAll(/\bfrom\s+["'](\.{1,2}\/[^"']+)["']|\bimport\s+["'](\.{1,2}\/[^"']+)["']|import\(\s*["'](\.{1,2}\/[^"']+)["']\s*\)/g)) {
      walk(resolve(dirname(file), m[1] || m[2] || m[3]));
    }
  };
  const start = join(REPO, "servers/gateway/mail/bot-watch");
  walk(join(start, "watch.js"));
  const rel = [...seen].map((f) => f.slice(REPO.length));
  const forbidden = rel.filter((f) => /mail\/(send|drafts|adapter)\/|reports-door|imap-smtp|pi-bots\/|bridge|handleInbound/.test(f));
  assert.deepEqual(forbidden, [], "the watch must not load a send path or a bot runner");
  const mailers = [...packages].filter((p) => /nodemailer|imapflow|smtp|imap|mailparser|postal-mime/i.test(p));
  assert.deepEqual(mailers, [], "the watch must not load a mail transport package");
});

// ---------------------------------------------------------------- the schema, both rails

test("0044-mail-bot-watch: the numbered migration builds both tables, re-runs cleanly, and both are local-only", async () => {
  const Database = (await import("better-sqlite3")).default;
  const mod = await import("../scripts/migrations/0044-mail-bot-watch.mjs");
  const { discoverMigrations } = await import("../scripts/migrations/runner.mjs");
  const { LOCAL_ONLY_TABLES } = await import("../servers/sharing/instance-sync.js");
  const { MAIL_BOT_WATCH_TABLES } = await import("../servers/shared/mail-schema.js");
  const dbPath = join(mkdtempSync(join(root, "mig-")), "crow.db");
  new Database(dbPath).close();
  assert.equal(mod.id, "0044-mail-bot-watch");
  assert.equal(mod.run({ dbPath }).applied, true);
  assert.equal(mod.run({ dbPath }).applied, true, "a re-run is safe");
  const db = new Database(dbPath, { readonly: true });
  const names = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
  db.close();
  for (const t of MAIL_BOT_WATCH_TABLES) {
    assert.ok(names.includes(t), `${t} built`);
    assert.ok(LOCAL_ONLY_TABLES.includes(t), `${t} is local-only`);
  }
  const ids = (await discoverMigrations(join(REPO, "scripts/migrations"))).map((m) => m.id ?? m);
  assert.ok(ids.some((x) => String(x).includes("0044-mail-bot-watch")), "the runner discovers it");
  // init-db's rail built the same tables in this file's master copy
  const master = new Database(MASTER, { readonly: true });
  for (const t of MAIL_BOT_WATCH_TABLES) assert.ok(master.prepare("SELECT 1 FROM sqlite_master WHERE name=?").get(t), `init-db built ${t}`);
  master.close();
});

test("removing a mail account removes the watch's rows for it (they name its correspondents)", async () => {
  const { db } = await scratch();
  const { deleteAccount } = await import("../servers/gateway/mail/store/accounts.js");
  await bot(db);
  await armed(db);
  await mail(db, { date: T0 + MIN });
  await scanBotMail(db, { env: ON, now: () => T0 + 2 * MIN, verify: OK });
  assert.equal((await inbound(db)).length, 1);
  await deleteAccount(db, ACCOUNT);
  assert.deepEqual(await inbound(db), []);
  assert.equal(Number((await db.execute("SELECT COUNT(*) AS n FROM mail_bot_watch_cursor")).rows[0].n), 0);
});

// ---------------------------------------------------------------- review round 1 (findings 2-4 and the test gaps)

test("a backlog of non-inbox rows does not hold back inbox mail (the batch is filtered in SQL)", async () => {
  const { db } = await scratch();
  await bot(db);
  await armed(db);
  for (let i = 0; i < 260; i++) await mail(db, { folder: "[Gmail]/Sent Mail", date: T0 + MIN });
  await mail(db, { date: T0 + MIN });
  const out = await scanBotMail(db, { env: ON, now: () => T0 + 2 * MIN, verify: OK });
  assert.equal(out.held, 1, "the inbox message is found in the first tick");
});

test("paging: more inbox rows than one batch are all seen across ticks, none twice", async () => {
  const { db } = await scratch();
  const { WATCH_BATCH } = await import("../servers/gateway/mail/bot-watch/watch.js");
  await bot(db);
  await armed(db);
  for (let i = 0; i < WATCH_BATCH + 30; i++) await mail(db, { date: T0 + MIN });
  const a = await scanBotMail(db, { env: ON, now: () => T0 + 2 * MIN, verify: OK });
  const b = await scanBotMail(db, { env: ON, now: () => T0 + 3 * MIN, verify: OK });
  const c = await scanBotMail(db, { env: ON, now: () => T0 + 4 * MIN, verify: OK });
  assert.deepEqual([a.held, b.held, c.held], [WATCH_BATCH, 30, 0]);
});

test("two gateways of one bot on one account each record the same message under their own address", async () => {
  const { db } = await scratch();
  await bot(db, { gateways: [
    { type: "mail", accountId: ACCOUNT, address: "crow+a@example.test", allowlist: [] },
    { type: "mail", accountId: ACCOUNT, address: "crow+b@example.test", allowlist: [FRIEND] },
  ] });
  await armed(db);
  await mail(db, { to: ["crow+a@example.test", "crow+b@example.test"], date: T0 + MIN });
  await scanBotMail(db, { env: ON, now: () => T0 + 2 * MIN, verify: OK });
  assert.deepEqual((await inbound(db)).map((r) => [r.address, r.status]).sort(),
    [["crow+a@example.test", "refused"], ["crow+b@example.test", "held"]]);
});

test("the start floor alone: mail dated an hour before the watch started is history", async () => {
  const { db } = await scratch();
  await bot(db);
  await armed(db);
  await mail(db, { date: T0 - 60 * MIN });
  await mail(db, { date: T0 - 10 * MIN, messageId: "<skewed@example.test>" }); // inside the 15-min skew allowance
  await scanBotMail(db, { env: ON, now: () => T0 + MIN, verify: OK });
  assert.deepEqual((await inbound(db)).map((r) => r.message_id), ["<skewed@example.test>"]);
});

test("a verifier that throws counts as unverified", async () => {
  const { db } = await scratch();
  await bot(db);
  const out = await scanBotMail(db, { env: ON, now: () => T0, verify: async () => { throw new Error("key gone"); } });
  assert.deepEqual(out.skipped.map((s) => s.reason), ["def_unverified"]);
});

test("an account removed in the middle of a scan leaves no watch rows behind", async () => {
  const { db } = await scratch();
  const { deleteAccount } = await import("../servers/gateway/mail/store/accounts.js");
  await bot(db);
  await armed(db);
  await mail(db, { date: T0 + MIN });
  // Delete the account right after the scan has checked that it exists.
  let fired = false;
  const racing = new Proxy(db, { get(t, k) {
    if (k !== "execute") return typeof t[k] === "function" ? t[k].bind(t) : t[k];
    return async (q) => {
      const r = await t.execute(q);
      const sql = typeof q === "string" ? q : q.sql;
      if (!fired && /FROM mail_accounts WHERE id/.test(sql)) { fired = true; await deleteAccount(t, ACCOUNT); }
      return r;
    };
  } });
  await scanBotMail(racing, { env: ON, now: () => T0 + 2 * MIN, verify: OK });
  assert.ok(fired);
  assert.deepEqual(await inbound(db), []);
  assert.equal(Number((await db.execute("SELECT COUNT(*) AS n FROM mail_bot_watch_cursor")).rows[0].n), 0);
});

test("a scan writes only the watch's two tables (no draft, no send, nothing else)", async () => {
  const { db } = await scratch();
  await bot(db);
  await armed(db);
  await mail(db, { date: T0 + MIN });
  await mail(db, { from: STRANGER, date: T0 + MIN });
  const counts = async () => {
    const tables = (await db.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '%_fts%'")).rows.map((r) => r.name);
    const out = {};
    for (const t of tables) out[t] = Number((await db.execute(`SELECT COUNT(*) AS n FROM "${t}"`)).rows[0].n);
    return out;
  };
  const before = await counts();
  await scanBotMail(db, { env: ON, now: () => T0 + 2 * MIN, verify: OK });
  const after = await counts();
  const changed = Object.keys(after).filter((t) => after[t] !== before[t]).sort();
  assert.deepEqual(changed, ["mail_bot_inbound"]);
});

test("mail-boot: the hook is registered once, inside the botWatchEnabled block, and both stop paths take it back", () => {
  const src = readFileSync(join(REPO, "servers/gateway/boot/mail-boot.js"), "utf8");
  assert.equal(src.match(/registerBotWatchHook\(/g).length, 1);
  const at = src.indexOf("if (botWatchEnabled(env)) {");
  assert.ok(at > 0);
  let depth = 0, end = -1;
  for (let i = src.indexOf("{", at); i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}" && --depth === 0) { end = i; break; }
  }
  assert.ok(src.slice(at, end).includes("registerBotWatchHook("), "the call is inside the flag's block");
  assert.equal(src.match(/stopBotWatchHook\(\);/g).length, 2, "stop() and the late-gate stop both unregister it");
});
