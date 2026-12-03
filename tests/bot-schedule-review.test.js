/**
 * S26 round 5, lane B review of the bot-cron schedule seal (F11):
 *   I1 — only the owner's own dashboard chat seals creator "owner"; the memory tools seal
 *        "owner-approved" (any session of the in-process memory server can be steered by bot text);
 *   I2 — next_run / last_run / enabled in crow.db are display only: the seal entry's enabled and its
 *        host-side last fire decide, and a routine never has two jobs queued or running;
 *   M1 — a deleted routine leaves a tombstone, so a re-insert at the same id never verifies; a
 *        delete where no seal is installed is refused;
 *   M2 — an unreadable seals file rings a bell (at most daily);
 *   M3 — the CLI refuses a crow.db that is not this CROW_HOME's;
 *   M4 — a bot id is shown bracketed with whitespace escaped, and Run now uses the untrimmed id;
 *   M5 — the seal file lock wait is bounded (the gateway sets 200 ms).
 */
import { markBotDefPreEra } from "./helpers/bot-def-pre-era.mjs";
import { markBotJobPreEra } from "./helpers/bot-job-pre-era.mjs";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";

const REPO = join(import.meta.dirname, "..");
const dir = mkdtempSync(join(tmpdir(), "bot-schedule-review-"));
const home = join(dir, "home");
mkdirSync(home, { recursive: true });
const dbPath = join(dir, "crow.db");
process.env.CROW_HOME = home;
process.env.CROW_DATA_DIR = dir;
process.env.CROW_DB_PATH = dbPath;
markBotDefPreEra(home);
markBotJobPreEra(home);
unlinkSync(join(home, "secrets", "bot-schedule-era.json"));

let seal, seam, scheduler, cli, actions, createToolExecutor, createDbClient, memClient;
const q = (sql, ...a) => { const c = new Database(dbPath); try { return c.prepare(sql).all(...a); } finally { c.close(); } };
const run = (sql, ...a) => { const c = new Database(dbPath); try { return c.prepare(sql).run(...a); } finally { c.close(); } };
const sched = (id) => q("SELECT * FROM schedules WHERE id=?", id)[0];
const jobsFor = (id) => q("SELECT * FROM bot_jobs WHERE schedule_id=? ORDER BY rowid", id);
const PAST = "2020-01-01T00:00:00.000Z";
const ago = (ms) => new Date(Date.now() - ms).toISOString();
const DAY = 24 * 60 * 60 * 1000;
const tick = (o = {}) => scheduler.tickBotSchedules({ log: () => {}, notifySkipped: async () => {}, notifySealsFile: async () => {}, ...o });
// A job finishes the way the runner finishes one: its host lifecycle is spent, then its row says so
// (coalescing reads the host lifecycle, never the status column; round 7).
let spendJob = null;
const finishJobs = (id) => {
  for (const j of jobsFor(id)) spendJob?.(j.job_id);
  run("UPDATE bot_jobs SET status='completed' WHERE schedule_id=?", id);
};

async function ownerRoutine(goal, cron = "0 9 * * *") {
  const ex = createToolExecutor({ ownerSession: true });
  try {
    const r = await ex.executeTool("crow_schedule_bot", { goal, cron, bot: "hank" });
    assert.equal(r.isError, false, r.result);
    return JSON.parse(r.result).scheduleId;
  } finally { await ex.close?.(); }
}
const memCall = async (name, args) => {
  const r = await memClient.callTool({ name, arguments: args });
  return { text: r.content.map((c) => c.text).join("\n"), isError: !!r.isError };
};

before(async () => {
  execFileSync(process.execPath, ["scripts/init-db.js"], { env: { ...process.env }, cwd: REPO, stdio: "pipe" });
  run("INSERT INTO pi_bot_defs (bot_id, display_name, definition, enabled) VALUES ('hank', 'Hank', '{}', 1)");
  await import("../servers/shared/bot-job-seal.js");
  (await import("../servers/shared/bot-def-mac.js")).ensureSigningKeyFor();
  ({ spendBotJobSealed: spendJob } = await import("../servers/shared/bot-job-seam.js"));
  seal = await import("../servers/shared/bot-schedule-seal.js");
  seam = await import("../servers/shared/bot-schedule-seam.js");
  scheduler = await import("../scripts/pi-bots/bot_scheduler.mjs");
  cli = await import("../scripts/cli/bot-schedules.mjs");
  actions = await import("../servers/gateway/schedule-actions.js");
  ({ createToolExecutor } = await import("../servers/gateway/ai/tool-executor.js"));
  ({ createDbClient } = await import("../servers/db.js"));
  const { createMemoryServer } = await import("../servers/memory/server.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const server = createMemoryServer(dbPath);
  const [ct, st] = InMemoryTransport.createLinkedPair();
  memClient = new Client({ name: "t", version: "1" });
  await Promise.all([server.connect(st), memClient.connect(ct)]);
});
after(async () => { try { await memClient?.close(); } catch {} rmSync(dir, { recursive: true, force: true }); });

// ── I1 ───────────────────────────────────────────────────────────────────────────────────────

test("I1: the memory tools seal owner-approved (never owner), and Run now is then not the owner's turn", async () => {
  const c = await memCall("crow_create_schedule", { task: "pipeline:botcron:hank", cron_expression: "0 6 * * *", description: JSON.stringify({ goal: "memory-made" }) });
  assert.equal(c.isError, false, c.text);
  const id = Number(/id: (\d+)/.exec(c.text)[1]);
  assert.equal(seal.verifyBotSchedule(sched(id)).creator, "owner-approved");
  const db = createDbClient(dbPath);
  try {
    const r = await actions.runScheduleNow(db, id);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(jobsFor(id)[0].principal, null);
  } finally { db.close(); }
  finishJobs(id);
});

test("I1: the owner's own chat seals owner; an edit through the memory tools makes it owner-approved", async () => {
  const id = await ownerRoutine("chat-made");
  assert.equal(seal.verifyBotSchedule(sched(id)).creator, "owner");
  const u = await memCall("crow_update_schedule", { id, cron_expression: "0 5 * * *" });
  assert.equal(u.isError, false, u.text);
  const v = seal.verifyBotSchedule(sched(id));
  assert.equal(v.ok, true);
  assert.equal(v.creator, "owner-approved", "a steerable session's edit never keeps the owner's turn");
});

// ── I2 ───────────────────────────────────────────────────────────────────────────────────────

test("I2: resetting next_run to the past adds no runs; only a sealed-cron occurrence since the last host fire fires", async () => {
  const id = await ownerRoutine("daily once");
  assert.equal(tick().fired, 0, "a new routine has no occurrence since it was sealed");
  for (let i = 0; i < 3; i += 1) { run("UPDATE schedules SET next_run=?, last_run=NULL WHERE id=?", PAST, id); tick(); }
  assert.equal(jobsFor(id).length, 0, "next_run in the past changes nothing");
  seal.setBotScheduleLastFire(id, ago(2 * DAY));
  tick();
  assert.equal(jobsFor(id).length, 1, "the missed occurrences make ONE run");
  finishJobs(id);
  for (let i = 0; i < 3; i += 1) { run("UPDATE schedules SET next_run=?, last_run=NULL WHERE id=?", PAST, id); tick(); }
  assert.equal(jobsFor(id).length, 1, "no extra runs from next_run resets");
});

test("I2: a paused routine stays paused when a bot flips enabled; only the owner's page resumes it", async () => {
  const id = await ownerRoutine("pausable");
  const db = createDbClient(dbPath);
  try {
    assert.equal((await actions.pauseSchedule(db, id)).ok, false, "a caller that is not the owner's page cannot pause a routine");
    assert.equal((await actions.pauseSchedule(db, id, { owner: true })).ok, true);
    assert.equal(seal.verifyBotSchedule(sched(id)).enabled, false);
    run("UPDATE schedules SET enabled=1, next_run=? WHERE id=?", PAST, id);
    seal.setBotScheduleLastFire(id, ago(2 * DAY));
    tick();
    assert.equal(jobsFor(id).length, 0, "the sealed pause wins over the row's enabled");
    assert.equal(seal.verifyBotSchedule(sched(id)).ok, true, "the flip does not even unseal it");
    assert.equal((await memCall("crow_update_schedule", { id, enabled: true })).isError, true, "the memory tools cannot resume a routine");
    assert.equal((await actions.resumeSchedule(db, id)).ok, false);
    assert.equal((await actions.resumeSchedule(db, id, { owner: true })).ok, true);
    assert.equal(seal.verifyBotSchedule(sched(id)).enabled, true);
    tick();
    assert.equal(jobsFor(id).length, 0, "a resume never runs a missed occurrence");
  } finally { db.close(); }
});

test("I2: a second fire while the routine's job is queued or running is coalesced", async () => {
  const id = await ownerRoutine("every minute", "* * * * *");
  seal.setBotScheduleLastFire(id, ago(5 * 60 * 1000));
  tick();
  assert.equal(jobsFor(id).length, 1);
  const lines = [];
  for (const status of ["queued", "running"]) {
    run("UPDATE bot_jobs SET status=? WHERE schedule_id=?", status, id);
    seal.setBotScheduleLastFire(id, ago(5 * 60 * 1000));
    tick({ log: (m) => lines.push(m) });
    assert.equal(jobsFor(id).length, 1, `no second job while one is ${status}`);
  }
  assert.ok(lines.some((l) => l.includes(`#${id}`) && /coalesced/.test(l)));
  finishJobs(id);
  seal.setBotScheduleLastFire(id, ago(5 * 60 * 1000));
  tick();
  assert.equal(jobsFor(id).length, 2, "after it finishes the next occurrence runs");
  finishJobs(id);
});

// ── M1 ───────────────────────────────────────────────────────────────────────────────────────

test("M1: a deleted routine leaves a tombstone: a re-insert at the same id never verifies", async () => {
  const id = await ownerRoutine("deleted later");
  const before = sched(id);
  const db = createDbClient(dbPath);
  try { assert.equal((await actions.deleteScheduleRow(db, id)).ok, true); } finally { db.close(); }
  run("INSERT INTO schedules (id, task, cron_expression, description, enabled, next_run) VALUES (?, ?, ?, ?, 1, ?)",
    id, before.task, before.cron_expression, before.description, PAST);
  const v = seal.verifyBotSchedule(sched(id));
  assert.equal(v.ok, false);
  assert.equal(v.reason, "deleted");
  // A raw delete (a bot's, or one where no seal was installed) is tombstoned by the cron's prune.
  const id2 = await ownerRoutine("raw deleted");
  const row2 = sched(id2);
  run("DELETE FROM schedules WHERE id=?", id2);
  scheduler._resetScheduleSkipBellForTest();
  tick();
  run("INSERT INTO schedules (id, task, cron_expression, description, enabled) VALUES (?, ?, ?, ?, 1)", id2, row2.task, row2.cron_expression, row2.description);
  assert.equal(seal.verifyBotSchedule(sched(id2)).reason, "deleted");
});

test("M1: where no seal is installed, the memory tool refuses to delete a bot routine", async () => {
  const id = await ownerRoutine("kept");
  seam.clearBotScheduleSeal();
  try {
    const r = await memCall("crow_update_schedule", { id, delete: true });
    assert.equal(r.isError, true);
    assert.ok(sched(id), "not deleted");
  } finally { seal.installBotScheduleSeal(); }
  const ok = await memCall("crow_update_schedule", { id, delete: true });
  assert.equal(ok.isError, false, ok.text);
  assert.equal(sched(id), undefined);
});

// ── M2 ───────────────────────────────────────────────────────────────────────────────────────

test("M2: an unreadable seals file rings a bell, at most once a day", async () => {
  const id = await ownerRoutine("seals file");
  const path = seal.botScheduleSealsPath();
  const saved = readFileSync(path);
  const bells = [];
  scheduler._resetScheduleSkipBellForTest();
  try {
    writeFileSync(path, "{ not json", { mode: 0o600 });
    const now = Date.now();
    tick({ notifySealsFile: async () => { bells.push(1); }, nowMs: now });
    tick({ notifySealsFile: async () => { bells.push(1); }, nowMs: now + 60_000 });
    assert.equal(bells.length, 1);
    assert.equal(jobsFor(id).length, 0);
  } finally {
    writeFileSync(path, saved, { mode: 0o600 });
  }
});

// ── M3 / M4 ──────────────────────────────────────────────────────────────────────────────────

test("M3: the CLI refuses a crow.db that is not this CROW_HOME's", () => {
  assert.equal(cli.dbBelongsToHome(dbPath, home), null, "the instance data dir's crow.db belongs");
  const other = mkdtempSync(join(tmpdir(), "bot-schedule-other-"));
  try {
    writeFileSync(join(other, "crow.db"), "");
    assert.match(cli.dbBelongsToHome(join(other, "crow.db"), home), /not under CROW_HOME/);
  } finally { rmSync(other, { recursive: true, force: true }); }
});

test("M4: a bot id is shown bracketed with whitespace escaped; Run now uses the untrimmed id", async () => {
  assert.equal(cli.shownBotId(" hank"), "[\\u0020hank]");
  assert.equal(cli.shownBotId("hank\t"), "[hank\\u0009]");
  const id = Number(run("INSERT INTO schedules (task, cron_expression, description, enabled, next_run) VALUES (?, '0 9 * * *', ?, 1, '2099-01-01T00:00:00.000Z')",
    "pipeline:botcron: hank", JSON.stringify({ goal: "padded" })).lastInsertRowid);
  seal.sealBotSchedule(sched(id), { creator: "owner" });
  const db = createDbClient(dbPath);
  try {
    const r = await actions.runScheduleNow(db, id);
    assert.equal(r.ok, false, "' hank' is not the bot 'hank'");
  } finally { db.close(); }
  assert.equal(jobsFor(id).length, 0);
});

// ── M5 ───────────────────────────────────────────────────────────────────────────────────────

test("M5: a contended seal write gives up within the lock budget", async () => {
  const id = await ownerRoutine("lock budget");
  const lock = `${seal.botScheduleSealsPath()}.lock`;
  writeFileSync(lock, "held", { mode: 0o600 });
  const prev = seal.setBotScheduleLockBudget(200);
  try {
    const t0 = Date.now();
    assert.throws(() => seal.sealBotSchedule(sched(id), { creator: "owner" }), (e) => e.code === "BOT_SCHEDULE_SEALS_LOCKED");
    assert.ok(Date.now() - t0 < 1000, `gave up in ${Date.now() - t0} ms`);
  } finally {
    seal.setBotScheduleLockBudget(2000);
    unlinkSync(lock);
  }
  assert.ok(prev >= 5);
});

// ── tombstone before delete (round 6 review) ─────────────────────────────────────────────────

test("a delete writes the tombstone FIRST: when it cannot (lock held), the row is not deleted and the error is reported", async () => {
  const lock = `${seal.botScheduleSealsPath()}.lock`;
  const ids = { page: await ownerRoutine("page delete"), memory: await ownerRoutine("memory delete"), chat: await ownerRoutine("chat delete") };
  writeFileSync(lock, "held", { mode: 0o600 });
  seal.setBotScheduleLockBudget(200);
  try {
    const db = createDbClient(dbPath);
    try {
      const r = await actions.deleteScheduleRow(db, ids.page);
      assert.equal(r.ok, false);
      assert.equal(r.code, "busy");
    } finally { db.close(); }
    const m = await memCall("crow_update_schedule", { id: ids.memory, delete: true });
    assert.equal(m.isError, true, m.text);
    const ex = createToolExecutor({ ownerSession: true });
    try {
      const c = await ex.executeTool("crow_delete_bot_schedule", { scheduleId: ids.chat });
      assert.equal(c.isError, true, c.result);
    } finally { await ex.close?.(); }
    for (const [k, id] of Object.entries(ids)) {
      assert.ok(sched(id), `${k}: the row is still there`);
      assert.equal(seal.verifyBotSchedule(sched(id)).ok, true, `${k}: nothing half-done`);
    }
  } finally {
    seal.setBotScheduleLockBudget(2000);
    unlinkSync(lock);
  }
  // With the lock free, each delete leaves a tombstone, and a re-insert at that id never verifies.
  const db = createDbClient(dbPath);
  try { assert.equal((await actions.deleteScheduleRow(db, ids.page)).ok, true); } finally { db.close(); }
  assert.equal((await memCall("crow_update_schedule", { id: ids.memory, delete: true })).isError, false);
  const ex = createToolExecutor({ ownerSession: true });
  try { assert.equal((await ex.executeTool("crow_delete_bot_schedule", { scheduleId: ids.chat })).isError, false); } finally { await ex.close?.(); }
  for (const id of Object.values(ids)) {
    run("INSERT INTO schedules (id, task, cron_expression, description, enabled) VALUES (?, 'pipeline:botcron:hank', '0 9 * * *', ?, 1)", id, JSON.stringify({ goal: "back" }));
    assert.equal(seal.verifyBotSchedule(sched(id)).reason, "deleted");
  }
});

// ── round 7: the displayed state is the SEALED one; coalescing counts only verified live jobs ──

test("round 7 (1): the Schedule page and the list tools show a bot routine's SEALED on/off; an unsealed one is labelled held", async () => {
  const { buildScheduleModel } = await import("../servers/gateway/schedule-catalog.js");
  const paused = await ownerRoutine("shown paused");
  const on = await ownerRoutine("shown on");
  const db = createDbClient(dbPath);
  try {
    assert.equal((await actions.pauseSchedule(db, paused, { owner: true })).ok, true);
    run("UPDATE schedules SET enabled=1, next_run=? WHERE id=?", PAST, paused); // a bot fakes "on"
    run("UPDATE schedules SET enabled=0 WHERE id=?", on); // a bot fakes "paused"
    const planted = Number(run("INSERT INTO schedules (task, cron_expression, description, enabled, next_run) VALUES ('pipeline:botcron:hank', '0 9 * * *', ?, 1, ?)",
      JSON.stringify({ goal: "planted" }), PAST).lastInsertRowid);
    const m = await buildScheduleModel(db, { now: Date.now(), lang: "en" });
    const item = (id) => m.items.find((x) => x.id === id);
    assert.equal(item(paused).enabled, false, "the sealed pause is shown");
    assert.equal(item(on).enabled, true, "the sealed on is shown");
    assert.equal(item(paused).held, false);
    assert.equal(item(planted).held, true, "an unsealed routine is labelled held");
    const html = (await import("../servers/gateway/dashboard/panels/schedule/html.js"));
    assert.ok(html, "the page module loads");

    const ex = createToolExecutor({ ownerSession: true });
    try {
      const list = JSON.parse((await ex.executeTool("crow_list_bot_schedules", { bot: "hank" })).result);
      const byId = new Map(list.map((x) => [x.scheduleId, x]));
      assert.equal(byId.get(paused).enabled, false);
      assert.equal(byId.get(on).enabled, true);
      assert.equal(byId.get(planted).held, true);
      assert.equal(byId.get(on).held, false);
    } finally { await ex.close?.(); }
    const ml = await memCall("crow_list_schedules", { type: "bot_routine" });
    const block = (id) => ml.text.split(/\n(?=\[#)/).find((b) => b.startsWith(`[#${id}]`)) || "";
    assert.match(block(paused), /\| disabled \|/, "the memory list shows the sealed pause");
    assert.match(block(on), /\| enabled \|/);
    assert.match(block(planted), /held/i);
    run("DELETE FROM schedules WHERE id=?", planted);
  } finally { db.close(); }
});

test("round 7 (2): a planted (unsealed) queued job does not suppress a routine's run; a real queued one does", async () => {
  const eraPath = join(home, "secrets", "bot-job-era.json");
  const savedEra = readFileSync(eraPath);
  writeFileSync(eraPath, JSON.stringify({ v: 1, state: "converted", at: new Date().toISOString() }) + "\n", { mode: 0o600 });
  try {
    const id = await ownerRoutine("not suppressed", "* * * * *");
    run("INSERT INTO bot_jobs (job_id, bot_id, goal, status, source, schedule_id) VALUES ('job-fake-1', 'hank', 'fake', 'queued', 'schedule', ?)", id);
    run("INSERT INTO bot_jobs (job_id, bot_id, goal, status, source, schedule_id) VALUES ('job-fake-2', 'hank', 'fake', 'running', 'schedule', ?)", id);
    seal.setBotScheduleLastFire(id, ago(5 * 60 * 1000));
    tick();
    const real = jobsFor(id).filter((j) => j.job_mac);
    assert.equal(real.length, 1, "the routine ran despite the planted rows");
    // A real sealed job that is still queued coalesces, even when a bot rewrites its status column.
    run("UPDATE bot_jobs SET status='completed' WHERE job_id=?", real[0].job_id);
    seal.setBotScheduleLastFire(id, ago(5 * 60 * 1000));
    tick();
    assert.equal(jobsFor(id).filter((j) => j.job_mac).length, 1, "its host lifecycle is still queued: coalesced");
  } finally {
    writeFileSync(eraPath, savedEra, { mode: 0o600 });
  }
});

test("round 7 (2b): the busy check comes BEFORE the claim (a coalesced occurrence is not used up), with one bell a day", async () => {
  const eraPath = join(home, "secrets", "bot-job-era.json");
  const savedEra = readFileSync(eraPath);
  writeFileSync(eraPath, JSON.stringify({ v: 1, state: "converted", at: new Date().toISOString() }) + "\n", { mode: 0o600 });
  const { spendBotJobSealed } = await import("../servers/shared/bot-job-seam.js");
  try {
    const id = await ownerRoutine("daily, coalesced", "0 9 * * *");
    seal.setBotScheduleLastFire(id, ago(2 * DAY));
    tick();
    const first = jobsFor(id);
    assert.equal(first.length, 1);
    seal.setBotScheduleLastFire(id, ago(2 * DAY));
    const bells = [];
    scheduler._resetScheduleSkipBellForTest();
    tick({ notifySuppressed: async (n) => { bells.push(n); } });
    tick({ notifySuppressed: async (n) => { bells.push(n); } });
    assert.equal(jobsFor(id).length, 1, "coalesced while the first job is live");
    assert.equal(bells.length, 1, "one suppression bell a day");
    // The first job finishes (its host lifecycle is spent): the waiting occurrence runs now.
    spendBotJobSealed(first[0].job_id);
    run("UPDATE bot_jobs SET status='completed' WHERE job_id=?", first[0].job_id);
    tick();
    assert.equal(jobsFor(id).length, 2, "the coalesced occurrence was not used up by the claim");
    spendBotJobSealed(jobsFor(id)[1].job_id);
    finishJobs(id);
  } finally {
    writeFileSync(eraPath, savedEra, { mode: 0o600 });
  }
});

// ── round 8: Run now and the cron share one verified-live check ──────────────────────────────

async function withConvertedJobs(fn) {
  const eraPath = join(home, "secrets", "bot-job-era.json");
  const savedEra = readFileSync(eraPath);
  writeFileSync(eraPath, JSON.stringify({ v: 1, state: "converted", at: new Date().toISOString() }) + "\n", { mode: 0o600 });
  try { return await fn(); } finally { writeFileSync(eraPath, savedEra, { mode: 0o600 }); }
}

test("round 8: a planted fake queued row never makes Run now say 'already queued' or show its id; a real live job does", async () => {
  await withConvertedJobs(async () => {
    const id = await ownerRoutine("run now vs fake", "0 9 * * *");
    run("INSERT INTO bot_jobs (job_id, bot_id, goal, status, source, schedule_id) VALUES ('job-fake-runnow', 'hank', 'fake', 'queued', 'schedule', ?)", id);
    const db = createDbClient(dbPath);
    try {
      const r = await actions.runScheduleNow(db, id);
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.notEqual(r.already, true, "the fake row is not a live job");
      assert.notEqual(r.jobId, "job-fake-runnow");
      const real = jobsFor(id).filter((j) => j.job_mac);
      assert.equal(real.length, 1, "a real, sealed job was queued");
      assert.equal(real[0].job_id, r.jobId);
      // Now a REAL live job exists: a second click coalesces into it and names it, even if a bot
      // rewrote its status column.
      run("UPDATE bot_jobs SET status='completed' WHERE job_id=?", r.jobId);
      const again = await actions.runScheduleNow(db, id);
      assert.equal(again.ok, true);
      assert.equal(again.already, true);
      assert.equal(again.jobId, r.jobId);
      assert.equal(jobsFor(id).filter((j) => j.job_mac).length, 1);
    } finally { db.close(); }
    finishJobs(id);
  });
});

test("round 8: junk rows with newer rowids cannot push a real live job out of the cron's coalescing check", async () => {
  await withConvertedJobs(async () => {
    const id = await ownerRoutine("junk flood", "0 9 * * *");
    seal.setBotScheduleLastFire(id, ago(2 * DAY));
    tick();
    assert.equal(jobsFor(id).filter((j) => j.job_mac).length, 1);
    for (let i = 0; i < 60; i += 1) {
      run("INSERT INTO bot_jobs (job_id, bot_id, goal, status, source, schedule_id) VALUES (?, 'hank', 'junk', 'completed', 'schedule', ?)", `job-junk-${i}`, id);
    }
    seal.setBotScheduleLastFire(id, ago(2 * DAY));
    tick();
    assert.equal(jobsFor(id).filter((j) => j.job_mac).length, 1, "still coalesced into the real live job");
    finishJobs(id);
  });
});
