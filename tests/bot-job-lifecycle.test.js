/**
 * S26 round 2: the host-side generations file is the AUTHORITY on each sealed job's lifecycle.
 *
 * `status`, `attempts`, `worker_pid` and the time columns are outside the MAC (the runner rewrites
 * them on every claim and finish), and crow.db is bot-writable. So a bot could set a finished — or
 * running — sealed OWNER job back to `queued` and have it claimed again: a replay of a real owner
 * turn with its real goal. The file entry now moves `queued` → `claimed{pid, attempt}` → `spent`,
 * and only the file decides:
 *  - a claim takes a row only when its entry is `queued`, and records `claimed` BEFORE the job runs;
 *  - the terminal path spends BEFORE the terminal UPDATE, and a spend that cannot be written to the
 *    file fails closed (a tombstone): the job is never claimable again;
 *  - only host recovery moves `claimed` back to `queued`, and only for a claimer whose pid is dead;
 *  - an owner turn (turnScopeFor, the relay, the mounts) needs the entry `claimed` by THAT pid;
 *  - pruning (now also run by the runner) only ever removes SPENT entries.
 *
 * Own CROW_HOME, converted era.
 */
import { markBotDefPreEra } from "./helpers/bot-def-pre-era.mjs";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";

const dir = mkdtempSync(join(tmpdir(), "bot-job-life-"));
const home = join(dir, "home");
mkdirSync(home, { recursive: true });
const dbPath = join(dir, "crow.db");
process.env.CROW_HOME = home;
process.env.CROW_DATA_DIR = dir;
process.env.CROW_DB_PATH = dbPath;
markBotDefPreEra(home);

let seal, runner, blocks, signed, createDbClient;

before(async () => {
  execFileSync(process.execPath, ["scripts/init-db.js"], {
    env: { ...process.env, CROW_DATA_DIR: dir, CROW_DB_PATH: dbPath }, cwd: join(import.meta.dirname, ".."), stdio: "pipe",
  });
  const d = new Database(dbPath);
  d.prepare("INSERT INTO pi_bot_defs (bot_id, display_name, definition, enabled) VALUES ('hank', 'Hank', '{}', 1)").run();
  d.close();
  seal = await import("../servers/shared/bot-job-seal.js");
  runner = await import("../scripts/pi-bots/job_runner.mjs");
  blocks = await import("../scripts/pi-bots/service-blocks.mjs");
  signed = await import("../servers/shared/signed-session.js");
  ({ createDbClient } = await import("../servers/db.js"));
  // The converter seeds the generations file before it records the era (a converted era never starts one).
  seal.seedBotJobGenerations([]);
  seal.writeBotJobEraState("converted");
});

after(() => { rmSync(dir, { recursive: true, force: true }); });

function q(sql, ...args) { const c = new Database(dbPath); try { return c.prepare(sql).all(...args); } finally { c.close(); } }
function run(sql, ...args) { const c = new Database(dbPath); try { return c.prepare(sql).run(...args); } finally { c.close(); } }
const row = (id) => q("SELECT * FROM bot_jobs WHERE job_id = ?", id)[0] || null;
function sealedInsert(fields) {
  const c = new Database(dbPath);
  try { return seal.insertBotJobSync(c, fields); } finally { c.close(); }
}
function quiet(fn) {
  const orig = { w: console.warn, e: console.error, l: console.log };
  const lines = [];
  console.warn = console.error = console.log = (...a) => { lines.push(a.join(" ")); };
  try { return { value: fn(), lines }; } finally { console.warn = orig.w; console.error = orig.e; console.log = orig.l; }
}
const entry = (id) => seal.readBotJobGenerations().live[id] || null;
/** Finish every job still claimable so each test starts from an empty queue. */
function drain() {
  for (let i = 0; i < 20; i++) {
    const { value } = quiet(() => runner.claimNextJob(process.pid));
    if (!value) return;
    runner.finalizeJob(value.job_id, { status: "completed", result: "ok" });
  }
}
/** A pid that is certainly dead: a child that already exited. */
function deadPid() {
  const r = spawnSync(process.execPath, ["-e", ""]);
  return r.pid;
}

test("a completed OWNER job flipped back to 'queued' is never claimed again", () => {
  drain();
  const own = sealedInsert({ job_id: "job-life-done", bot_id: "hank", goal: "owner work", source: "chat", principal: "owner" });
  const claimed = runner.claimNextJob(process.pid);
  assert.equal(claimed.job_id, own.job_id);
  assert.equal(entry(own.job_id)?.state, "claimed");
  assert.equal(entry(own.job_id)?.pid, process.pid);
  runner.finalizeJob(own.job_id, { status: "completed", result: "done" });
  assert.ok(entry(own.job_id) == null || entry(own.job_id).state === "spent", "spent");
  // The bot resets every bookkeeping column a claim looks at.
  run("UPDATE bot_jobs SET status='queued', attempts=0, worker_pid=NULL, started_at=NULL, claimed_at=NULL, ended_at=NULL, result=NULL WHERE job_id=?", own.job_id);
  const { value } = quiet(() => runner.claimNextJob(process.pid));
  assert.equal(value, null, "a replayed finished owner job is not claimed");
  assert.notEqual(row(own.job_id).status, "running");
});

test("a RUNNING owner job whose status is reset is not re-claimed while its claimer lives", () => {
  drain();
  const own = sealedInsert({ job_id: "job-life-running", bot_id: "hank", goal: "long owner work", source: "chat", principal: "owner" });
  const claimed = runner.claimNextJob(process.pid);
  assert.equal(claimed.job_id, own.job_id);
  run("UPDATE bot_jobs SET status='queued', worker_pid=NULL WHERE job_id=?", own.job_id);
  const { value } = quiet(() => runner.claimNextJob(process.pid));
  assert.equal(value, null, "the live claim is the file's, whatever the row says");
  assert.equal(entry(own.job_id)?.state, "claimed");
  assert.equal(entry(own.job_id)?.pid, process.pid);
  // Recovery never touches a claim whose claimer is alive.
  quiet(() => runner.recoverStaleClaims(() => {}));
  assert.equal(entry(own.job_id)?.state, "claimed");
  // The real run still finishes, and then it is spent.
  runner.finalizeJob(own.job_id, { status: "completed", result: "ok" });
  run("UPDATE bot_jobs SET status='queued' WHERE job_id=?", own.job_id);
  assert.equal(quiet(() => runner.claimNextJob(process.pid)).value, null);
});

test("a crashed claimer's job is re-queued by host recovery and is claimable exactly once", async () => {
  drain();
  const job = sealedInsert({ job_id: "job-life-crash", bot_id: "hank", goal: "work", source: "manual" });
  const dead = deadPid();
  const claimed = runner.claimNextJob(dead);
  assert.equal(claimed.job_id, job.job_id);
  assert.equal(entry(job.job_id)?.pid, dead);
  // A bot pre-empts recovery by setting the row back to 'queued' itself: still the file's claim.
  run("UPDATE bot_jobs SET status='queued' WHERE job_id=?", job.job_id);
  assert.equal(quiet(() => runner.claimNextJob(process.pid)).value, null, "not claimable before host recovery");
  await runner.recoverStaleClaims(() => {});
  assert.equal(entry(job.job_id)?.state, "queued", "host recovery moved the dead claim back");
  assert.equal(row(job.job_id).status, "queued");
  const again = runner.claimNextJob(process.pid);
  assert.equal(again?.job_id, job.job_id, "claimable once");
  assert.equal(entry(job.job_id)?.pid, process.pid);
  assert.equal(quiet(() => runner.claimNextJob(process.pid)).value, null, "and only once");
  runner.finalizeJob(job.job_id, { status: "completed", result: "ok" });
});

test("recovery counts attempts from the FILE: at the cap the job is spent, whatever the row says", async () => {
  drain();
  const job = sealedInsert({ job_id: "job-life-cap", bot_id: "hank", goal: "work", source: "manual" });
  for (let i = 0; i < 3; i++) {
    const c = runner.claimNextJob(deadPid());
    assert.equal(c?.job_id, job.job_id, `attempt ${i + 1}`);
    run("UPDATE bot_jobs SET attempts=0 WHERE job_id=?", job.job_id); // the bot resets the row's count
    await quiet(() => runner.recoverStaleClaims(() => {})).value;
  }
  assert.ok(entry(job.job_id) == null || entry(job.job_id).state === "spent", "spent at the cap");
  assert.equal(row(job.job_id).status, "failed");
  run("UPDATE bot_jobs SET status='queued' WHERE job_id=?", job.job_id);
  assert.equal(quiet(() => runner.claimNextJob(process.pid)).value, null);
});

test("a spend that cannot be written to the file fails closed: the job is never claimable again", () => {
  drain();
  const job = sealedInsert({ job_id: "job-life-spendfail", bot_id: "hank", goal: "owner work", source: "chat", principal: "owner" });
  assert.equal(runner.claimNextJob(process.pid)?.job_id, job.job_id);
  // Another process holds the generations file's lock for the whole terminal path.
  const lock = seal.botJobGenerationsPath() + ".lock";
  writeFileSync(lock, JSON.stringify({ pid: 1 }), { mode: 0o600 });
  let lines;
  try {
    ({ lines } = quiet(() => runner.finalizeJob(job.job_id, { status: "completed", result: "ok" })));
  } finally {
    rmSync(lock, { force: true });
  }
  assert.ok(lines.some((l) => /spend/i.test(l) && l.includes(job.job_id)), "one line names the job");
  assert.equal(seal.verifyBotJob(row(job.job_id), { live: true }).ok, false, "not live");
  run("UPDATE bot_jobs SET status='queued', worker_pid=NULL WHERE job_id=?", job.job_id);
  assert.equal(quiet(() => runner.claimNextJob(process.pid)).value, null, "not claimable");
  // Even if its claimer were dead, recovery would never re-queue it.
  const r = seal.recoverBotJobClaim(row(job.job_id), { alive: () => false, maxAttempts: 99 });
  assert.notEqual(r.action, "requeued");
  assert.equal(quiet(() => runner.claimNextJob(process.pid)).value, null);
});

test("an owner turn needs the entry CLAIMED by that pid (turnScopeFor and the signed scope)", async () => {
  drain();
  const own = sealedInsert({ job_id: "job-life-unclaimed", bot_id: "hank", goal: "g", source: "chat", principal: "owner" });
  // The row is set running for this pid by hand: the file never recorded a claim.
  run("UPDATE bot_jobs SET status='running', worker_pid=? WHERE job_id=?", process.pid, own.job_id);
  const r = row(own.job_id);
  assert.equal(blocks.turnScopeFor({ gatewayType: "job", jobId: own.job_id, job: r }).ownerTurn, false);
  const db = createDbClient(dbPath);
  try {
    assert.equal(await signed.resolveRunningJob(db, { botId: "hank", jobId: own.job_id, workerPid: process.pid }), null);
    // Claimed by ANOTHER pid in the file, the row naming this one: still not.
    const other = sealedInsert({ job_id: "job-life-otherpid", bot_id: "hank", goal: "g", source: "chat", principal: "owner" });
    const c = runner.claimNextJob(deadPid());
    assert.equal(c?.job_id, other.job_id);
    run("UPDATE bot_jobs SET worker_pid=? WHERE job_id=?", process.pid, other.job_id);
    const r2 = row(other.job_id);
    assert.equal(blocks.turnScopeFor({ gatewayType: "job", jobId: other.job_id, job: r2 }).ownerTurn, false);
    assert.equal(await signed.resolveRunningJob(db, { botId: "hank", jobId: other.job_id, workerPid: process.pid }), null);
    assert.equal(await signed.resolveSignedScope(db, { botId: "hank", scopeRef: `j:${other.job_id}@${process.pid}`, threadId: `job-${other.job_id}`, gatewayType: "job" }), null);
  } finally { db.close(); }
  seal.spendBotJob("job-life-unclaimed");
  seal.spendBotJob("job-life-otherpid");
});

test("pruning removes only SPENT entries (bounded); queued and claimed entries are kept whatever the row says", () => {
  const now = Date.now();
  const kept = sealedInsert({ job_id: "job-life-prune-q", bot_id: "hank", goal: "g", source: "manual" });
  run("UPDATE bot_jobs SET status='completed' WHERE job_id=?", kept.job_id); // a bot's lie
  const before = Object.keys(seal.readBotJobGenerations().live).length;
  const dropped = seal.pruneBotJobLive((id) => (row(id) ? row(id).status : null), { now: now + 48 * 3600 * 1000, retentionMs: 1000, max: 2 });
  assert.ok(dropped.length <= 2, "bounded");
  assert.equal(entry(kept.job_id)?.state, "queued", "a queued entry is never pruned");
  for (const id of dropped) assert.notEqual(id, kept.job_id);
  const after = Object.keys(seal.readBotJobGenerations().live).length;
  assert.equal(after, before - dropped.length);
  // Repeated passes drain the spent ones and nothing else.
  for (let i = 0; i < 20; i++) seal.pruneBotJobLive((id) => (row(id) ? row(id).status : null), { now: now + 48 * 3600 * 1000, retentionMs: 1000, max: 2 });
  const left = seal.readBotJobGenerations().live;
  assert.ok(Object.values(left).every((e) => e.state !== "spent"), "no spent entry left");
  assert.ok(left[kept.job_id], "the queued one is still there");
  run("UPDATE bot_jobs SET status='queued' WHERE job_id=?", kept.job_id);
  drain();
});

test("the runner prunes on its own, at most once per interval", () => {
  assert.equal(typeof runner.maybePruneJobEntries, "function");
  const t0 = Date.now() + 365 * 24 * 3600 * 1000;
  const first = runner.maybePruneJobEntries({ now: t0 });
  assert.notEqual(first.skipped, true, "the first pass runs");
  assert.equal(runner.maybePruneJobEntries({ now: t0 + 1000 }).skipped, true, "a second pass inside the interval does not");
  const src = readFileSync(new URL("../scripts/pi-bots/job_runner.mjs", import.meta.url), "utf8");
  const tick = src.slice(src.indexOf("export async function tickJobs"), src.indexOf("export async function runOnce"));
  assert.match(tick, /maybePruneJobEntries\(/, "tickJobs calls it");
  assert.ok(existsSync(seal.botJobGenerationsPath()));
});
