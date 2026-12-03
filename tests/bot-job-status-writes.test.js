/**
 * S26 round 3: no `bot_jobs` status write may make a spent (or finishing) job claimable again.
 *
 * The host-side generations file owns a sealed job's lifecycle, but a status write that lands on
 * the wrong row can still undo it: a re-queue with no status guard turns a FINISHED row (whose
 * spend was lost) back into 'queued'; a cancel that SELECTs, spends and then UPDATEs by a predicate
 * fails a row it never spent. So:
 *  - every production `UPDATE bot_jobs SET status…` is listed here with its file, and a new one
 *    fails this test until it is reviewed;
 *  - a write that sets 'queued' is guarded `AND status='running'` (it can only move a running row);
 *  - the project-delete cancel targets exactly the job ids it spent;
 *  - finalizeJob refuses a non-terminal status;
 *  - recovery of a dead claim whose row is already terminal spends it, never re-queues it.
 */
import { markBotDefPreEra } from "./helpers/bot-def-pre-era.mjs";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, readFileSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import Database from "better-sqlite3";

const REPO = join(import.meta.dirname, "..");

// ── the static inventory ─────────────────────────────────────────────────────────────────────

/** Every reviewed production status write: file → how many it holds. */
const REVIEWED = {
  // force-unlock: spends first, then `failed` guarded on the observed status (queued|running).
  "servers/gateway/routes/bot-board-api.js": 1,
  // the boot converter: legacy owner rows → `cancelled` (terminal, never sealed, so never claimable).
  "servers/gateway/boot/bot-job-mac.js": 2,
  // project delete: spends the ids, then `failed` for exactly those ids, still queued.
  "servers/shared/project-lifecycle.js": 1,
  // the runner: the claim (queued → running after the file's claim), refusals, abandon, the two
  // guarded re-queues (sealed: after the file's recovery; legacy: pre-era only), and finalize.
  "scripts/pi-bots/job_runner.mjs": 9,
};

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "test" || name === "tests" || name.startsWith(".")) continue;
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walk(p, out);
    else if (/\.(m?js|ts)$/.test(name)) out.push(p);
  }
  return out;
}

/** The SQL string literal around each `UPDATE bot_jobs` (delimited by " or `). */
function statusWrites(src) {
  const out = [];
  const re = /UPDATE\s+bot_jobs\b/g;
  let m;
  while ((m = re.exec(src))) {
    let a = m.index;
    while (a > 0 && src[a] !== '"' && src[a] !== "`") a -= 1;
    const q = src[a];
    const b = src.indexOf(q, m.index);
    const sql = src.slice(a + 1, b === -1 ? m.index + 400 : b).replace(/\s+/g, " ");
    const set = sql.slice(sql.search(/\bSET\b/i), sql.search(/\bWHERE\b/i) === -1 ? undefined : sql.search(/\bWHERE\b/i));
    if (/\bstatus\s*=/.test(set)) out.push(sql);
  }
  return out;
}

const inventory = {};
for (const root of ["servers", "scripts", "bundles"]) {
  for (const f of walk(join(REPO, root))) {
    const src = readFileSync(f, "utf8");
    if (!/bot_jobs/.test(src)) continue;
    const w = statusWrites(src);
    if (w.length) inventory[relative(REPO, f)] = w;
  }
}

test("every production bot_jobs status write is a reviewed one", () => {
  const counts = Object.fromEntries(Object.entries(inventory).map(([f, w]) => [f, w.length]));
  assert.deepEqual(counts, REVIEWED, "a new or removed `UPDATE bot_jobs SET status` needs review here");
});

test("a write that sets 'queued' can only move a RUNNING row", () => {
  for (const [file, writes] of Object.entries(inventory)) {
    for (const sql of writes) {
      if (!/SET\s+status\s*=\s*'queued'/i.test(sql)) continue;
      assert.match(sql, /WHERE\s+job_id\s*=\s*\?\s+AND\s+status\s*=\s*'running'/i, `${file}: ${sql}`);
    }
  }
});

test("no write sets status from a value except finalizeJob, and none sets 'running' except the claim", () => {
  for (const [file, writes] of Object.entries(inventory)) {
    for (const sql of writes) {
      if (/SET\s+status\s*=\s*\?/i.test(sql)) assert.equal(file, "scripts/pi-bots/job_runner.mjs", `${file}: ${sql}`);
      if (/SET\s+status\s*=\s*'running'/i.test(sql)) {
        assert.equal(file, "scripts/pi-bots/job_runner.mjs");
        assert.match(sql, /status\s*=\s*'queued'\s+RETURNING/i, "the claim only moves a queued row");
      }
    }
  }
});

test("the project-delete cancel fails exactly the job ids it spent, in one transaction", () => {
  const [sql] = inventory["servers/shared/project-lifecycle.js"];
  assert.match(sql, /WHERE\s+job_id\s+IN\s*\(\s*SELECT\s+value\s+FROM\s+json_each\(\?\)\s*\)\s+AND\s+status\s*=\s*'queued'/i, sql);
  const src = readFileSync(join(REPO, "servers/shared/project-lifecycle.js"), "utf8");
  const body = src.slice(src.indexOf("async function cancelCardJobs"), src.indexOf("async function cancelCardJobs") + 2500);
  assert.match(body, /runTransaction\(/, "the read, the spend and the UPDATE share one write transaction");
});

// ── behaviour ────────────────────────────────────────────────────────────────────────────────

const dir = mkdtempSync(join(tmpdir(), "bot-job-status-"));
const home = join(dir, "home");
mkdirSync(home, { recursive: true });
const dbPath = join(dir, "crow.db");
let seal, runner, crash;

before(async () => {
  process.env.CROW_HOME = home;
  process.env.CROW_DATA_DIR = dir;
  process.env.CROW_DB_PATH = dbPath;
  markBotDefPreEra(home);
  execFileSync(process.execPath, ["scripts/init-db.js"], { env: { ...process.env, CROW_DATA_DIR: dir, CROW_DB_PATH: dbPath }, cwd: REPO, stdio: "pipe" });
  seal = await import("../servers/shared/bot-job-seal.js");
  runner = await import("../scripts/pi-bots/job_runner.mjs");
  crash = await import("./helpers/bot-job-crash.mjs");
  // The converter seeds the generations file before it records the era (a converted era never starts one).
  seal.seedBotJobGenerations([]);
  seal.writeBotJobEraState("converted");
});
after(() => { rmSync(dir, { recursive: true, force: true }); });

const q = (sql, ...a) => { const c = new Database(dbPath); try { return c.prepare(sql).all(...a); } finally { c.close(); } };
const run = (sql, ...a) => { const c = new Database(dbPath); try { return c.prepare(sql).run(...a); } finally { c.close(); } };
const row = (id) => q("SELECT * FROM bot_jobs WHERE job_id=?", id)[0];
const entry = (id) => seal.readBotJobGenerations().live[id] || null;
const quiet = (fn) => { const o = [console.warn, console.error, console.log]; console.warn = console.error = console.log = () => {}; try { return fn(); } finally { [console.warn, console.error, console.log] = o; } };

test("recovery of a dead claim whose row already FINISHED spends it; the job is never re-queued", async () => {
  const id = runner.enqueueJob({ bot_id: "hank", goal: "work", source: "manual" });
  crash.simulateDeadClaim(dbPath, id, { attempts: 1 });
  // The run finished, but its spend never reached the file (the claim is still 'claimed').
  run("UPDATE bot_jobs SET status='completed', result='done', ended_at=datetime('now') WHERE job_id=?", id);
  await runner.recoverStaleClaims(() => {});
  assert.equal(row(id).status, "completed", "a finished row stays finished");
  assert.ok(entry(id) == null || entry(id).state === "spent", "and its entry is spent");
  run("UPDATE bot_jobs SET status='queued' WHERE job_id=?", id);
  assert.equal(quiet(() => runner.claimNextJob(process.pid)), null, "never claimable again");
});

test("finalizeJob refuses a non-terminal status (it can never re-queue or re-run a job)", () => {
  const id = runner.enqueueJob({ bot_id: "hank", goal: "x", source: "manual" });
  const claimed = runner.claimNextJob(process.pid);
  assert.equal(claimed.job_id, id);
  for (const status of ["queued", "running", "", null]) {
    assert.throws(() => runner.finalizeJob(id, { status }), /terminal/, String(status));
  }
  assert.equal(row(id).status, "running");
  assert.equal(entry(id)?.state, "claimed", "nothing spent by a refused finalize");
  runner.finalizeJob(id, { status: "completed", result: "ok" });
  assert.equal(row(id).status, "completed");
});
