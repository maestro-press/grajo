// scripts/recover-crow-db.mjs (`npm run recover-db`): every recovery path, against scratch databases only.
// The tool is what we reach for in a disaster, so each gate is proven here: the liveness gate, the backup, the
// salvage (shared columns, skipped tables, sync_outbox), the FTS rebuild, the token re-inject, both swap gates
// (an unreadable table vs a table whose rows are countable but not readable) and the swap itself.
// Every run passes an explicit HOME and CROW_HOME under a temp dir, so nothing can reach a real instance.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync, spawn } from "node:child_process";
import { copyFileSync, writeFileSync, mkdtempSync, rmSync, existsSync, readdirSync, readFileSync, openSync, writeSync, closeSync, mkdirSync, accessSync, constants as fsConstants } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, delimiter } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = join(ROOT, "scripts", "recover-crow-db.mjs");

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), "recover-db-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, "home");
  const crowHome = join(dir, "crow-home");
  mkdirSync(join(crowHome, "data"), { recursive: true });
  mkdirSync(home, { recursive: true });
  return { dir, home, crowHome };
}

function envFor(s, extra = {}) {
  const env = { ...process.env, HOME: s.home, CROW_HOME: s.crowHome, CROW_DATA_DIR: join(s.crowHome, "data"), TMPDIR: s.dir, ...extra };
  delete env.CROW_DB_PATH;
  if (!("CROW_LOCAL_MCP_TOKEN" in extra)) delete env.CROW_LOCAL_MCP_TOKEN;
  return env;
}

function buildDb(s, path) {
  // A non-default CROW_HOME keeps its database in its own data dir, so point CROW_DATA_DIR at the target's dir too.
  const r = spawnSync(process.execPath, ["scripts/init-db.js"], { cwd: ROOT, env: envFor(s, { CROW_DB_PATH: path, CROW_DATA_DIR: dirname(path) }), encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(existsSync(path), `init-db did not create ${path}`);
  return path;
}

function run(s, args, extra = {}) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { cwd: ROOT, env: envFor(s, extra), encoding: "utf8", timeout: 120_000 });
  return { status: r.status, out: (r.stdout || "") + (r.stderr || "") };
}

function seed(path, { memories = 3, instances = 1, audit = 2, sessions = 1 } = {}) {
  const db = new Database(path);
  const ins = db.prepare("INSERT INTO memories (content) VALUES (?)");
  for (let i = 0; i < memories; i++) ins.run(`recover probe memory ${i} kestrel`);
  for (let i = 0; i < instances; i++) db.prepare("INSERT INTO crow_instances (id, name, crow_id) VALUES (?, ?, ?)").run(`inst${i}`, `peer ${i}`, `crow:${i}`);
  for (let i = 0; i < audit; i++) db.prepare("INSERT INTO cross_host_calls (direction, action) VALUES ('inbound', ?)").run(`a${i}`);
  for (let i = 0; i < sessions; i++) db.prepare("INSERT INTO mcp_sessions (session_id, transport, server_name) VALUES (?, 'http', 'memory')").run(`s${i}`);
  db.close();
}

const count = (path, table) => { const db = new Database(path, { readonly: true }); try { return db.prepare(`SELECT count(*) c FROM "${table}"`).get().c; } finally { db.close(); } };
const backups = (dir) => readdirSync(dir).filter((n) => n.includes(".CORRUPT-") && !/-(wal|shm)$/.test(n));

const indexesOf = (path, table) => {
  const db = new Database(path, { readonly: true });
  try { return db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND rootpage > 0").all(table).map((r) => r.name); } finally { db.close(); }
};

// Overwrite one page of `table` (its b-tree root, or its first overflow page) with junk, in place.
function corruptPage(path, table, kind) {
  const db = new Database(path);
  db.pragma("journal_mode = DELETE");
  const pageSize = db.pragma("page_size", { simple: true });
  const pageno = kind === "overflow"
    ? db.prepare("SELECT pageno FROM dbstat WHERE name = ? AND pagetype = 'overflow' ORDER BY pageno LIMIT 1").get(table)?.pageno
    : db.prepare("SELECT rootpage FROM sqlite_master WHERE name = ?").get(table)?.rootpage;
  db.close();
  assert.ok(pageno, `no ${kind} page for ${table}`);
  const fd = openSync(path, "r+");
  writeSync(fd, Buffer.alloc(pageSize, 0xa5), 0, pageSize, (pageno - 1) * pageSize);
  closeSync(fd);
}

test("usage: --help exits 0, an unknown flag exits 2, a missing DB aborts with 1", (t) => {
  const s = scratch(t);
  assert.equal(run(s, ["--help"]).status, 0);
  assert.equal(run(s, ["--bogus"]).status, 2);
  const r = run(s, ["--db", join(s.dir, "nope.db")]);
  assert.equal(r.status, 1);
  assert.match(r.out, /DB not found/);
});

test("with no --db it recovers THIS instance's database (CROW_HOME), never ~/.crow of the user", (t) => {
  const s = scratch(t);
  // A database exists at the user's default ~/.crow/data/crow.db AND at this instance's CROW_HOME.
  const mine = buildDb(s, join(s.crowHome, "data", "crow.db"));
  seed(mine);
  mkdirSync(join(s.home, ".crow", "data"), { recursive: true });
  const other = join(s.home, ".crow", "data", "crow.db");
  copyFileSync(mine, other);
  const r = run(s, ["--dry-run"]);
  assert.equal(r.status, 0, r.out);
  assert.ok(r.out.includes(mine), `the run names this instance's DB:\n${r.out}`);
  assert.equal(backups(dirname(other)).length, 0, "the other instance's DB was not touched (no backup made of it)");
  assert.equal(backups(dirname(mine)).length, 1);
});

test("dry run: builds, verifies and stops — the original is untouched, the backup and the rebuilt file are left", (t) => {
  const s = scratch(t);
  const db = buildDb(s, join(s.dir, "crow.db"));
  seed(db, { memories: 5 });
  const before = readFileSync(db);
  const r = run(s, ["--db", db, "--dry-run"]);
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /DRY-RUN PASSED/);
  assert.deepEqual(readFileSync(db), before, "original byte-identical");
  assert.equal(backups(s.dir).length, 1);
  const rebuilt = /Rebuilt DB \(NOT installed\): +(\S+)/.exec(r.out)?.[1];
  assert.ok(rebuilt && existsSync(rebuilt), r.out);
  assert.equal(count(rebuilt, "memories"), 5);
});

test("live recovery: rows survive, audit/ephemeral tables are dropped, FTS works, sidecars are gone", (t) => {
  const s = scratch(t);
  const db = buildDb(s, join(s.dir, "crow.db"));
  seed(db, { memories: 4, instances: 2, audit: 3, sessions: 2 });
  const r = run(s, ["--db", db]);
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /RECOVERY COMPLETE/);
  assert.match(r.out, /crow_instances\) was preserved/);
  // Checked BEFORE anything opens the file: the installed DB is one self-contained file in rollback-journal mode.
  assert.equal(existsSync(`${db}-wal`), false, "no -wal right after the swap");
  assert.equal(existsSync(`${db}-shm`), false, "no -shm right after the swap");
  // (The file may still say WAL in its header — the script's switch to DELETE is best-effort — which is fine:
  // after the TRUNCATE checkpoint a WAL-mode file with no -wal beside it holds every row.)
  assert.equal(count(db, "memories"), 4);
  assert.equal(count(db, "crow_instances"), 2);
  assert.equal(count(db, "cross_host_calls"), 0, "expendable audit is not copied");
  assert.equal(count(db, "mcp_sessions"), 0, "ephemeral sessions are not copied");
  const ro = new Database(db, { readonly: true });
  assert.equal(ro.prepare("SELECT count(*) c FROM memories_fts WHERE memories_fts MATCH 'kestrel'").get().c, 4, "FTS rebuilt");
  assert.equal(ro.pragma("integrity_check", { simple: true }), "ok");
  ro.close();
  assert.equal(backups(s.dir).length, 1, "the corrupt original is kept");
});

test("queued sync_outbox rows survive a recovery (the module-owned table init-db alone never creates)", (t) => {
  const s = scratch(t);
  const db = buildDb(s, join(s.dir, "crow.db"));
  // In a child process, so this test process holds no handle on the DB (the liveness gate would see it).
  const mk = spawnSync(process.execPath, ["--input-type=module", "-e", `
    const { createDbClient } = await import(${JSON.stringify(join(ROOT, "servers", "db.js"))});
    const { ensureSyncTables } = await import(${JSON.stringify(join(ROOT, "servers", "shared", "sync-stamp.js"))});
    const c = createDbClient(${JSON.stringify(db)}); await ensureSyncTables(c); c.close(); process.exit(0);`],
    { cwd: ROOT, env: envFor(s, { CROW_DATA_DIR: s.dir }), encoding: "utf8" });
  assert.equal(mk.status, 0, mk.stderr);
  const raw = new Database(db);
  const cols = raw.prepare("SELECT name, \"notnull\", dflt_value, pk FROM pragma_table_info('sync_outbox')").all();
  const need = cols.filter((x) => x.notnull && x.dflt_value == null && !x.pk).map((x) => x.name);
  const ins = raw.prepare(`INSERT INTO sync_outbox (${need.join(",")}) VALUES (${need.map(() => "?").join(",")})`);
  for (let i = 0; i < 3; i++) ins.run(...need.map((n) => `${n}-${i}`));
  raw.close();
  const r = run(s, ["--db", db]);
  assert.equal(r.status, 0, r.out);
  assert.equal(count(db, "sync_outbox"), 3);
});

test("schema drift: a column only the old DB has is dropped, the shared columns are copied", (t) => {
  const s = scratch(t);
  const db = buildDb(s, join(s.dir, "crow.db"));
  seed(db, { memories: 2 });
  const raw = new Database(db);
  raw.exec("ALTER TABLE memories ADD COLUMN legacy_only TEXT DEFAULT 'x'");
  raw.close();
  const r = run(s, ["--db", db]);
  assert.equal(r.status, 0, r.out);
  assert.equal(count(db, "memories"), 2);
  const ro = new Database(db, { readonly: true });
  assert.equal(ro.prepare("SELECT count(*) c FROM pragma_table_info('memories') WHERE name = 'legacy_only'").get().c, 0);
  ro.close();
});

// The script's liveness gate shells out to lsof or fuser; a box with neither cannot see a holder at all.
function hasOpenHandleChecker() {
  const dirs = (process.env.PATH || "").split(delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const name of ["lsof", "fuser"]) {
      try {
        accessSync(join(dir, name), fsConstants.X_OK);
        return true;
      } catch { /* not here (or not executable): keep looking */ }
    }
  }
  return false;
}

test("liveness gate: an open handle refuses a live run, --force proceeds, --dry-run continues", async (t) => {
  if (!hasOpenHandleChecker()) {
    t.skip("neither lsof nor fuser is installed: the open-handle check cannot see a holder here");
    return;
  }
  const s = scratch(t);
  const db = buildDb(s, join(s.dir, "crow.db"));
  seed(db);
  const holder = spawn(process.execPath, ["-e", `const D=require(${JSON.stringify(join(ROOT, "node_modules", "better-sqlite3"))});const d=new D(${JSON.stringify(db)});d.prepare("select 1").get();console.log("open");setInterval(()=>{},1000)`], { stdio: ["ignore", "pipe", "ignore"] });
  t.after(() => holder.kill("SIGKILL"));
  await new Promise((res) => holder.stdout.once("data", res));
  const refused = run(s, ["--db", db]);
  assert.equal(refused.status, 1, refused.out);
  assert.match(refused.out, /Open handles detected/);
  assert.match(refused.out, /The DB is in use/);
  assert.equal(backups(s.dir).length, 0, "a refused run makes no backup");
  const dry = run(s, ["--db", db, "--dry-run"]);
  assert.equal(dry.status, 0, dry.out);
  assert.match(dry.out, /dry-run: continuing anyway/);
  const forced = run(s, ["--db", db, "--force"]);
  assert.equal(forced.status, 0, forced.out);
  assert.match(forced.out, /--force: proceeding/);
});

test("an UNREADABLE crow_instances is skipped with the loud re-enroll warning; everything else is recovered", (t) => {
  const s = scratch(t);
  const db = buildDb(s, join(s.dir, "crow.db"));
  seed(db, { memories: 3, instances: 2 });
  // count(*) is answered from the smallest index, so the table AND every index on it the table and its index must be unreadable.
  corruptPage(db, "crow_instances", "root");
  for (const ix of indexesOf(db, "crow_instances")) corruptPage(db, ix, "root");
  const r = run(s, ["--db", db]);
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /crow_instances +UNREADABLE/);
  assert.match(r.out, /FEDERATION: crow_instances was corrupt and could NOT be salvaged/);
  assert.equal(count(db, "memories"), 3);
  assert.equal(count(db, "crow_instances"), 0);
});

test("rows countable but not readable (a corrupt overflow page) abort the swap and leave the original untouched", (t) => {
  const s = scratch(t);
  const db = buildDb(s, join(s.dir, "crow.db"));
  seed(db, { memories: 2 });
  const raw = new Database(db);
  raw.prepare("INSERT INTO memories (content) VALUES (?)").run("x".repeat(20_000)); // spills onto overflow pages
  raw.close();
  corruptPage(db, "memories", "overflow");
  const before = readFileSync(db);
  const r = run(s, ["--db", db]);
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /READABLE source table failed to copy/);
  assert.match(r.out, /What to do next/);
  assert.match(r.out, /When it refuses to swap/);
  assert.match(r.out, /swap gates failed — NOT swapping/);
  assert.deepEqual(readFileSync(db), before, "original byte-identical after the refused swap");
});

test("the local MCP token is re-injected as a keyed verifier and validated", async (t) => {
  const s = scratch(t);
  const db = buildDb(s, join(s.dir, "crow.db"));
  seed(db);
  const token = "recover-db-test-token-0123456789abcdef";
  const r = run(s, ["--db", db], { CROW_LOCAL_MCP_TOKEN: token });
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /token: +re-injected \+ validated/);
  const ro = new Database(db, { readonly: true });
  // scope "local" lands in dashboard_settings_overrides (per instance), else dashboard_settings.
  const rows = [
    ...ro.prepare("SELECT key, value FROM dashboard_settings WHERE key LIKE 'mcp_local_token%'").all(),
    ...ro.prepare("SELECT key, value FROM dashboard_settings_overrides WHERE key LIKE 'mcp_local_token%'").all(),
  ];
  ro.close();
  assert.ok(rows.length >= 1, "a verifier row was written");
  assert.ok(rows.every((x) => !String(x.value).includes(token)), "the token itself is never stored");
});

test("crow_instances rows that are countable but not readable abort the recovery (no silent federation loss)", (t) => {
  // The table's pages are corrupt but its primary-key index is not: count(*) (answered from the index) works, the
  // copy throws. The script treats that like any readable table that fails to copy: no swap. Pinned so a change to
  // "skip crow_instances and warn" is a deliberate decision, not an accident.
  const s = scratch(t);
  const db = buildDb(s, join(s.dir, "crow.db"));
  seed(db, { memories: 2, instances: 2 });
  corruptPage(db, "crow_instances", "root");
  const before = readFileSync(db);
  const r = run(s, ["--db", db]);
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /crow_instances +COPY-FAIL/);
  assert.match(r.out, /swap gates failed — NOT swapping/);
  assert.deepEqual(readFileSync(db), before);
});

// --- token source: crow-main's token can never be written into a co-hosted instance's database -------------
// The checkout's .env belongs to the instance that runs from the checkout with the DEFAULT CROW_HOME. Tests point
// the tool at a fake checkout .env through CROW_RECOVER_CHECKOUT_ENV (a test seam; production reads <repo>/.env).
function checkoutEnv(s, token) {
  const p = join(s.dir, "checkout.env");
  writeFileSync(p, `OTHER=1\nCROW_LOCAL_MCP_TOKEN=${token}\n`);
  return p;
}
const verifierRows = (path) => {
  const ro = new Database(path, { readonly: true });
  try {
    return [
      ...ro.prepare("SELECT value FROM dashboard_settings WHERE key = 'mcp_local_token_hash'").all(),
      ...ro.prepare("SELECT value FROM dashboard_settings_overrides WHERE key = 'mcp_local_token_hash'").all(),
    ];
  } finally { ro.close(); }
};

test("a non-default CROW_HOME whose only token is the shared checkout .env is REFUSED before anything is touched", (t) => {
  const s = scratch(t);
  const db = buildDb(s, join(s.dir, "crow.db"));
  seed(db);
  const before = readFileSync(db);
  const r = run(s, ["--db", db], { CROW_RECOVER_CHECKOUT_ENV: checkoutEnv(s, "main-instance-token-aaaaaaaaaaaaaaaa") });
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /CROW_LOCAL_MCP_TOKEN/);
  assert.match(r.out, /checkout/);
  assert.ok(!r.out.includes("main-instance-token"), "the token value is never printed");
  assert.deepEqual(readFileSync(db), before);
  assert.equal(backups(s.dir).length, 0, "refused before the backup");
});

test("a non-default CROW_HOME takes the token from its own <CROW_HOME>/.env, never the checkout's", (t) => {
  const s = scratch(t);
  const db = buildDb(s, join(s.dir, "crow.db"));
  seed(db);
  writeFileSync(join(s.crowHome, ".env"), "CROW_LOCAL_MCP_TOKEN=own-instance-token-bbbbbbbbbbbbbbbb\n");
  const r = run(s, ["--db", db], { CROW_RECOVER_CHECKOUT_ENV: checkoutEnv(s, "main-instance-token-aaaaaaaaaaaaaaaa") });
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /token: +re-injected \+ validated .*CROW_HOME/);
  assert.equal(verifierRows(db).length, 1);
});

test("the default instance still takes the token from the checkout .env", (t) => {
  const s = scratch(t);
  const db = buildDb(s, join(s.dir, "crow.db"));
  seed(db);
  const env = { CROW_RECOVER_CHECKOUT_ENV: checkoutEnv(s, "main-instance-token-aaaaaaaaaaaaaaaa"), CROW_HOME: join(s.home, ".crow") };
  mkdirSync(join(s.home, ".crow", "data"), { recursive: true });
  const r = run(s, ["--db", db], { ...env, CROW_DATA_DIR: join(s.home, ".crow", "data") });
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /token: +re-injected \+ validated .*checkout/);
  assert.equal(verifierRows(db).length, 1);
});
