/**
 * S26 round 4 (lane B review): recovery and the generations file, hardened.
 *
 *  I2  host recovery NEVER re-queues an OWNER-principal job: its run is interrupted, Crow does not
 *      re-run the owner's turns by itself. It is spent, its row set 'failed' ("interrupted;
 *      re-queue from the board") and the owner gets a bell (EN/ES). Non-owner jobs keep the
 *      re-queue. A spend that neither the file nor a tombstone could take waits in an in-memory
 *      queue that every tick retries, and this process never claims it meanwhile.
 *  m1  planning a generation for a job id that already has an entry is refused (no overwrite).
 *  m2  a MISSING generations file is a HOLD (nothing claimed, nothing refused or spent), and once
 *      the era is converted a writer will not start a new file (the counter is never reset).
 *  m3  the file is read like bot-def-mac.js reads its own: no symlink, this user's, mode 0600, a
 *      size cap; anything else is a hold. Tombstones are pruned (bounded) once their job is
 *      spent in the file, never while it still reads claimed.
 *  m4  a claim records its claimer's process START time, and a claim is alive only while BOTH the
 *      pid and the start time match (a recycled pid is not the claimer).
 *  m5  `token-hmac --reset` and CLAUDE.md say queued jobs are refused afterwards (re-queue them).
 */
import { markBotDefPreEra } from "./helpers/bot-def-pre-era.mjs";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync, chmodSync, renameSync, symlinkSync,
  existsSync, readdirSync, utimesSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import Database from "better-sqlite3";

const REPO = join(import.meta.dirname, "..");
const dir = mkdtempSync(join(tmpdir(), "bot-job-harden-"));
const home = join(dir, "home");
mkdirSync(home, { recursive: true });
const dbPath = join(dir, "crow.db");
process.env.CROW_HOME = home;
process.env.CROW_DATA_DIR = dir;
process.env.CROW_DB_PATH = dbPath;
markBotDefPreEra(home);

let seal, runner, crash;

before(async () => {
  execFileSync(process.execPath, ["scripts/init-db.js"], { env: { ...process.env }, cwd: REPO, stdio: "pipe" });
  seal = await import("../servers/shared/bot-job-seal.js");
  runner = await import("../scripts/pi-bots/job_runner.mjs");
  crash = await import("./helpers/bot-job-crash.mjs");
  // Converted, with the file in place (the converter's seed writes it even with no rows).
  seal.seedBotJobGenerations([]);
  seal.writeBotJobEraState("converted");
});
after(() => { rmSync(dir, { recursive: true, force: true }); });

const q = (sql, ...a) => { const c = new Database(dbPath); try { return c.prepare(sql).all(...a); } finally { c.close(); } };
const run = (sql, ...a) => { const c = new Database(dbPath); try { return c.prepare(sql).run(...a); } finally { c.close(); } };
const row = (id) => q("SELECT * FROM bot_jobs WHERE job_id=?", id)[0];
const entry = (id) => seal.readBotJobGenerations().live[id] || null;
const gensPath = () => seal.botJobGenerationsPath();
function quiet(fn) {
  const o = [console.warn, console.error, console.log];
  const lines = [];
  console.warn = console.error = console.log = (...a) => { lines.push(a.join(" ")); };
  try { return { value: fn(), lines }; } finally { [console.warn, console.error, console.log] = o; }
}
async function quietAsync(fn) {
  const o = [console.warn, console.error, console.log];
  const lines = [];
  console.warn = console.error = console.log = (...a) => { lines.push(a.join(" ")); };
  try { return { value: await fn(), lines }; } finally { [console.warn, console.error, console.log] = o; }
}
function sealedInsert(fields) {
  const c = new Database(dbPath);
  try { return seal.insertBotJobSync(c, fields); } finally { c.close(); }
}
function drain() {
  for (let i = 0; i < 30; i++) {
    const { value } = quiet(() => runner.claimNextJob(process.pid));
    if (!value) return;
    runner.finalizeJob(value.job_id, { status: "completed", result: "ok" });
  }
}

// ── I2 ───────────────────────────────────────────────────────────────────────────────────────

test("I2: an interrupted OWNER job is never re-queued: spent, failed 'interrupted', one bell", async () => {
  drain();
  const own = sealedInsert({ job_id: "job-h-owner", bot_id: "hank", goal: "owner work", source: "chat", principal: "owner" });
  crash.simulateDeadClaim(dbPath, own.job_id, { attempts: 1 });
  const bells = [];
  await quietAsync(() => runner.recoverStaleClaims(() => {}, { notifyInterrupted: async (n) => { bells.push(n); } }));
  const r = row(own.job_id);
  assert.equal(r.status, "failed");
  assert.match(String(r.error), /interrupted; re-queue from the board/);
  assert.ok(entry(own.job_id) == null || entry(own.job_id).state === "spent", "spent");
  assert.equal(bells.length, 1, "one bell");
  assert.deepEqual(bells[0].job_ids, [own.job_id]);
  // A bot then sets it 'running' or 'queued' again: nothing brings it back.
  run("UPDATE bot_jobs SET status='running', worker_pid=999999999 WHERE job_id=?", own.job_id);
  await quietAsync(() => runner.recoverStaleClaims(() => {}, { notifyInterrupted: async () => {} }));
  run("UPDATE bot_jobs SET status='queued' WHERE job_id=?", own.job_id);
  assert.equal(quiet(() => runner.claimNextJob(process.pid)).value, null);
});

test("I2: with the spend lost both ways, a bot resetting an owner job to 'running' still gets no re-run", async () => {
  drain();
  const own = sealedInsert({ job_id: "job-h-owner2", bot_id: "hank", goal: "owner work", source: "chat", principal: "owner" });
  crash.simulateDeadClaim(dbPath, own.job_id, { attempts: 1 });
  run("UPDATE bot_jobs SET status='running' WHERE job_id=?", own.job_id); // looks like a crash, not a finish
  const r = seal.recoverBotJobClaim(row(own.job_id), { alive: () => false, maxAttempts: 3 });
  assert.equal(r.action, "spent");
  assert.equal(r.reason, "owner-interrupted");
  assert.ok(entry(own.job_id) == null || entry(own.job_id).state === "spent");
});

test("I2: a non-owner job still re-queues after a crash", async () => {
  drain();
  const job = sealedInsert({ job_id: "job-h-plain", bot_id: "hank", goal: "cron work", source: "schedule" });
  crash.simulateDeadClaim(dbPath, job.job_id, { attempts: 1 });
  await quietAsync(() => runner.recoverStaleClaims(() => {}, { notifyInterrupted: async () => { throw new Error("no bell for this"); } }));
  assert.equal(row(job.job_id).status, "queued");
  assert.equal(entry(job.job_id)?.state, "queued");
  drain();
});

test("I2: a spend neither the file nor a tombstone takes waits in memory, is never claimable here, and the next tick lands it", () => {
  drain();
  const job = sealedInsert({ job_id: "job-h-pending", bot_id: "hank", goal: "g", source: "manual" });
  assert.equal(runner.claimNextJob(process.pid)?.job_id, job.job_id);
  const lock = gensPath() + ".lock";
  const tombDir = join(dirname(gensPath()), "bot-job-spent");
  rmSync(tombDir, { recursive: true, force: true });
  writeFileSync(tombDir, "not a directory", { mode: 0o600 }); // the tombstone cannot be written either
  writeFileSync(lock, JSON.stringify({ pid: 1 }), { mode: 0o600 });
  try {
    quiet(() => runner.finalizeJob(job.job_id, { status: "completed", result: "ok" }));
  } finally {
    rmSync(lock, { force: true });
    rmSync(tombDir, { force: true });
  }
  assert.equal(entry(job.job_id)?.state, "claimed", "nothing reached the file");
  assert.ok(seal.pendingBotJobSpends().includes(job.job_id), "queued in memory");
  run("UPDATE bot_jobs SET status='queued', worker_pid=NULL WHERE job_id=?", job.job_id);
  assert.equal(seal.verifyBotJob(row(job.job_id), { live: true }).ok, false, "not live while its spend is pending");
  assert.equal(quiet(() => runner.claimNextJob(process.pid)).value, null);
  seal.retryPendingBotJobSpends();
  assert.equal(entry(job.job_id)?.state, "spent", "the retry landed it");
  assert.deepEqual(seal.pendingBotJobSpends(), []);
  const src = readFileSync(join(REPO, "scripts/pi-bots/job_runner.mjs"), "utf8");
  const tick = src.slice(src.indexOf("export async function tickJobs"), src.indexOf("export async function runOnce"));
  assert.match(tick, /retryPendingBotJobSpendsSealed\(/, "every tick retries");
});

// ── m1 ───────────────────────────────────────────────────────────────────────────────────────

test("m1: a plan for a job id that already has an entry is refused; the entry is unchanged", () => {
  const job = sealedInsert({ job_id: "job-h-dup", bot_id: "hank", goal: "g", source: "manual" });
  const before = entry(job.job_id);
  assert.throws(() => seal.planBotJobGeneration(job.job_id), /already/);
  assert.deepEqual(entry(job.job_id), before);
  drain();
});

// ── m2 ───────────────────────────────────────────────────────────────────────────────────────

test("m2: a missing generations file is a HOLD; a converted era never starts a new file", () => {
  drain();
  const job = sealedInsert({ job_id: "job-h-missing", bot_id: "hank", goal: "g", source: "manual" });
  const aside = gensPath() + ".aside";
  renameSync(gensPath(), aside);
  try {
    const { value, lines } = quiet(() => runner.claimNextJob(process.pid));
    assert.equal(value, null, "nothing claimed");
    assert.equal(row(job.job_id).status, "queued", "and nothing refused");
    assert.equal(existsSync(gensPath()), false, "nothing wrote a new file");
    assert.throws(() => runner.enqueueJob({ bot_id: "hank", goal: "new", source: "manual" }), (e) => e.code === "BOT_JOB_GENERATIONS_MISSING");
    assert.equal(existsSync(gensPath()), false, "a writer does not start the era over");
    // A spend asked for meanwhile (another job finishing) writes nothing; it waits in memory.
    assert.equal(seal.spendBotJob("job-h-finishing"), false, "nothing to spend into");
    assert.equal(existsSync(gensPath()), false);
    assert.ok(seal.pendingBotJobSpends().includes("job-h-finishing"));
    assert.ok(lines.length >= 1);
  } finally {
    renameSync(aside, gensPath());
  }
  seal.retryPendingBotJobSpends();
  assert.deepEqual(seal.pendingBotJobSpends(), [], "the waiting spend lands once the file is back");
  assert.equal(quiet(() => runner.claimNextJob(process.pid)).value?.job_id, job.job_id, "restored: it runs");
  runner.finalizeJob(job.job_id, { status: "completed", result: "ok" });
});

// ── m3 ───────────────────────────────────────────────────────────────────────────────────────

test("m3: an unsafe generations file (group/world bits, a symlink) is a hold, never trusted", () => {
  drain();
  const job = sealedInsert({ job_id: "job-h-unsafe", bot_id: "hank", goal: "g", source: "manual" });
  chmodSync(gensPath(), 0o644);
  try {
    const v = seal.verifyBotJob(row(job.job_id), { live: true });
    assert.equal(v.ok, false);
    assert.equal(v.hold, true, v.reason);
    assert.equal(quiet(() => runner.claimNextJob(process.pid)).value, null);
    assert.equal(row(job.job_id).status, "queued");
  } finally { chmodSync(gensPath(), 0o600); }
  const real = gensPath() + ".real";
  renameSync(gensPath(), real);
  symlinkSync(real, gensPath());
  try {
    const v = seal.verifyBotJob(row(job.job_id), { live: true });
    assert.equal(v.hold, true, v.reason);
  } finally {
    rmSync(gensPath());
    renameSync(real, gensPath());
  }
  drain();
});

test("m3: tombstones are pruned once their job is spent in the file (bounded), never while it reads claimed", () => {
  drain();
  const tombDir = join(dirname(gensPath()), "bot-job-spent");
  mkdirSync(tombDir, { recursive: true, mode: 0o700 });
  const claimed = sealedInsert({ job_id: "job-h-tomb-claimed", bot_id: "hank", goal: "g", source: "manual" });
  assert.equal(runner.claimNextJob(process.pid)?.job_id, claimed.job_id);
  const old = new Date(Date.now() - 3 * 24 * 3600 * 1000);
  for (const id of ["job-h-t1", "job-h-t2", "job-h-t3", claimed.job_id]) {
    writeFileSync(join(tombDir, id), "", { mode: 0o600 });
    utimesSync(join(tombDir, id), old, old);
  }
  const removed = seal.pruneBotJobTombstones({ max: 2 });
  assert.equal(removed.length, 2, "bounded");
  seal.pruneBotJobTombstones({ max: 10 });
  const left = readdirSync(tombDir);
  assert.ok(left.includes(claimed.job_id), "a claimed job's tombstone stays until the file says spent");
  assert.ok(!left.includes("job-h-t1") && !left.includes("job-h-t2") && !left.includes("job-h-t3"));
  rmSync(join(tombDir, claimed.job_id));
  runner.finalizeJob(claimed.job_id, { status: "completed", result: "ok" });
});

// ── m4 ───────────────────────────────────────────────────────────────────────────────────────

test("m4: a claim records its claimer's start time; a recycled pid (start differs) is not the claimer", () => {
  drain();
  const job = sealedInsert({ job_id: "job-h-reuse", bot_id: "hank", goal: "g", source: "manual" });
  assert.equal(runner.claimNextJob(process.pid)?.job_id, job.job_id);
  const e = entry(job.job_id);
  assert.equal(e.pid, process.pid);
  assert.ok(typeof e.start === "string" && /^\d+$/.test(e.start), "the /proc start time is recorded");
  assert.equal(seal.listStaleBotJobClaims().some((s) => s.jobId === job.job_id), false, "alive: same pid, same start");
  // The same pid, another start time: a different process wearing a recycled pid.
  const j = JSON.parse(readFileSync(gensPath(), "utf8"));
  j.live[job.job_id].start = "1";
  writeFileSync(gensPath(), JSON.stringify(j), { mode: 0o600 });
  assert.equal(seal.listStaleBotJobClaims().some((s) => s.jobId === job.job_id), true, "the claimer is gone");
  assert.equal(seal.verifyBotJob(row(job.job_id), { live: true, claimedBy: process.pid }).ok, false, "and no owner turn for this pid");
  const r = seal.recoverBotJobClaim(row(job.job_id), { maxAttempts: 3 });
  assert.equal(r.action, "requeued");
  drain();
});

// ── m5 ───────────────────────────────────────────────────────────────────────────────────────

test("m5: the token-key reset and CLAUDE.md say queued bot jobs are refused afterwards", () => {
  const cli = readFileSync(join(REPO, "scripts/token-hmac.mjs"), "utf8");
  assert.match(cli, /queued bot jobs[^\n]*refused/i);
  assert.match(cli, /re-queue/i);
  const doc = readFileSync(join(REPO, "CLAUDE.md"), "utf8");
  assert.match(doc, /token-hmac\.mjs --reset[^\n]*queued[^\n]*refused/i);
});
