// The reports scheduler hook: due windows (with the R10 catch-up), the run request queue, the row
// guard and broken seal, the boot stale sweep, the primary-gateway lease, and the things it must never
// do (wait for a run, deliver a report row as a reminder, run a stray row).
//
// Harness: a real init-db'd scratch crow.db copied per test, real report/revision/run tables, a live
// report made by the approvals module's own `approveGoLive` (with an injected preview-run reader), the
// gateway run id from run-id.js, and the hook's clock, lease, notify and block-runner seams injected.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "reports-hook-"));
process.env.CROW_DATA_DIR = join(root, "master");
process.env.CROW_HOME = join(root, "home");
delete process.env.CROW_DB_PATH;
process.env.CROW_TASKS_DB_PATH = join(root, "master", "tasks.db");
mkdirSync(process.env.CROW_HOME, { recursive: true });
const REPO = new URL("..", import.meta.url).pathname;
const MASTER = join(root, "master", "crow.db");

const { createDbClient } = await import("../servers/db.js");
const { sealRunFromRows, tapPendingRows } = await import("./helpers/report-mail-seal.mjs");
const {
  SETTINGS_CHANGED_TEXT, deliverNotWired, kickReportsHook, registerReportsHook,
  startReportsAtBoot, _setReportsHookForTest,
} = await import("../servers/gateway/reports/schedule-hook.js");
const { approveGoLive, approveRecipient, pauseReport, proposeRecipient, updateSettings } =
  await import("../servers/gateway/reports/approvals.js");
const { NOT_LIVE_TEXT, RESTARTED_TEXT, startRun } = await import("../servers/gateway/reports/run.js");
const {
  createReport, getReport, saveRecipe, updateReportColumns,
} = await import("../servers/gateway/reports/store.js");
const { makeDeliver, makeDeliverPending } = await import("../servers/gateway/reports/delivery.js");
const { RESEND_UNVERIFIED_BODY, emailsSkippedNotice } = await import("../servers/gateway/reports/email/copy.js");
const { gatewayRunId } = await import("../servers/gateway/run-id.js");
const { LEASE_KEY } = await import("../servers/gateway/reports/lease.js");
const {
  registerSchedulerHook, runSchedulerHooks, unregisterSchedulerHook, getSchedulerHook,
} = await import("../servers/gateway/scheduler-hooks.js");
const {
  _resetForTest, _setNowForTest, _tickForTest,
} = await import("../servers/gateway/scheduler.js");

const OWNER = Object.freeze({ kind: "owner" });
const SEED = Buffer.alloc(32, 7);
const PROJECT = 7;
const SENDER = "ma-0011223344556677";
const BOOT = "boot-aaaa";
const RUN_ID = "run-mine";
const CRON = "0 7 * * 1"; // Mondays at 07:00 UTC
const NOW = Date.parse("2026-10-26T15:00:00.000Z"); // a Monday

const REGISTRY = Object.freeze({
  http_json: { sourceBearing: true },
  filter: { sourceBearing: false },
});

const RECIPE = {
  blocks: [
    { id: "b1", type: "http_json", settings: { url: "https://api.example.com/items?page=1" } },
    { id: "b2", type: "filter", settings: { field: "title", op: "exists" } },
  ],
};

const open = [];
let clock = NOW;
let notes = [];

after(async () => {
  await settle(200);
  for (const db of open) { try { db.close(); } catch { /* closed */ } }
  rmSync(root, { recursive: true, force: true });
});

before(() => {
  mkdirSync(join(root, "master"), { recursive: true });
  execFileSync(process.execPath, ["scripts/init-db.js"], {
    env: { ...process.env, CROW_DATA_DIR: join(root, "master") },
    stdio: "pipe",
    cwd: REPO,
  });
});

beforeEach(() => {
  clock = NOW;
  notes = [];
  unregisterSchedulerHook("reports");
  unregisterSchedulerHook("mail-send");
  _setReportsHookForTest(null);
  _resetForTest();
  _setNowForTest(() => clock);
});

const settle = (ms = 25) => new Promise((resolve) => setTimeout(resolve, ms));

let n = 0;

async function freshDb() {
  const dir = join(root, "t" + (++n));
  mkdirSync(dir);
  const crow = join(dir, "crow.db");
  copyFileSync(MASTER, crow);
  const db = createDbClient(crow);
  open.push(db);
  return db;
}

const rows = async (db, sql, args = []) => (await db.execute({ sql, args })).rows;

/* ------------------------------------------------------------------- the harness */

/** The approvals module's deps: the seal seed, the clock, the sender reader, the block registry. */
function approvalsDeps(report, over = {}) {
  return {
    loadSeed: () => ({ seed: SEED }),
    now: () => NOW,
    getRun: async (_db, runId) => (report && runId === "prv-1"
      ? { id: runId, reportId: report.id, kind: "preview", status: "ok", recipeRev: report.rev }
      : null),
    senderReady: async () => true,
    registry: REGISTRY,
    ...over,
  };
}

/** The hook's deps, with everything a test wants to change. */
function hookDeps(report, over = {}) {
  return {
    approvals: approvalsDeps(report),
    now: () => clock,
    concurrency: 1,
    notify: async (_db, note) => { notes.push(note); },
    instanceZone: async () => "UTC",
    graceMs: () => 5 * 60 * 1000,
    getSecrets: () => [],
    lease: { now: () => clock, pid: 4242, isPidAlive: () => true, kernelBootId: () => BOOT, runId: RUN_ID },
    deliver: async () => {},
    runBlocks: async () => ({ items: [{ subject: "a" }] }),
    ...over,
  };
}

/** One report at rev 1 with its own `report:<id>` schedule row, set up the way go-live needs it. */
async function seedReport(db, { nextRun = null, ai = 0, title = "Weekly listings" } = {}) {
  const { id } = await createReport(db, { projectId: PROJECT, owner: "owner", botId: "bot-1", title });
  await db.execute({
    sql: "INSERT INTO schedules (task, cron_expression, tz, next_run) VALUES (?, ?, 'UTC', ?)",
    args: [`report:${id}`, CRON, nextRun],
  });
  const { rows: made } = await db.execute({ sql: "SELECT last_insert_rowid() AS id", args: [] });
  const scheduleId = Number(made[0].id);
  const saved = await saveRecipe(db, { reportId: id, recipe: RECIPE, authorKind: "owner", registry: REGISTRY });
  await updateReportColumns(db, id, {
    schedule_id: scheduleId,
    sender_account_id: SENDER,
    delivery_mode: "email_link",
    comment_tier_default: "c",
    comment_visibility: "own",
    ai_commentary: ai,
  });
  await updateSettings(db, approvalsDeps({ id }), {
    reportId: id, settings: { sender_account_id: SENDER }, actor: OWNER,
  });
  return { id, scheduleId, rev: saved.rev };
}

/** A live report: the state most tests here start from. */
async function liveReport(db, { nextRun = null, ai = 0, resolver = null, title } = {}) {
  const report = await seedReport(db, { nextRun, ai, title });
  const deps = approvalsDeps(report, resolver ? { resolveModelRef: resolver } : {});
  await approveGoLive(db, deps, { reportId: report.id, previewRunId: "prv-1", actor: OWNER });
  return { ...report, approvals: deps };
}

async function scheduleRow(db, report) {
  return (await rows(db, "SELECT * FROM schedules WHERE id = ?", [report.scheduleId]))[0] ?? null;
}

/* ------------------------------------------------------------- due windows */

test("two missed windows give one late run, and next_run moves past now", async () => {
  const db = await freshDb();
  // Two Mondays were missed: 12 Oct and 19 Oct (this clock is Mon 26 Oct, 15:00 UTC).
  const report = await liveReport(db, { nextRun: "2026-10-12T07:00:00.000Z" });
  const hook = registerReportsHook(db, hookDeps(report));

  await hook.tick(db);

  const runs = await rows(db, "SELECT * FROM report_runs");
  assert.equal(runs.length, 1, "exactly one catch-up run, never one per missed window");
  assert.equal(runs[0].trigger, "schedule");
  assert.equal(runs[0].requested_by, "schedule");
  assert.equal(Number(runs[0].late), 1);
  assert.equal(Number(runs[0].scheduled_for), Date.parse("2026-10-26T07:00:00.000Z"),
    "the latest missed window");

  const row = await scheduleRow(db, report);
  assert.equal(row.next_run, "2026-11-02T07:00:00.000Z");
  assert.ok(Date.parse(row.next_run) > clock);
  assert.equal(row.last_run, new Date(clock).toISOString());

  const history = await rows(db, "SELECT * FROM schedule_runs WHERE schedule_id = ?", [report.scheduleId]);
  assert.equal(history.length, 1);
  assert.equal(history[0].source, "clock");
  assert.equal(history[0].status, "late");
  assert.equal(history[0].scheduled_for, "2026-10-26T07:00:00.000Z");
  const detail = JSON.parse(history[0].detail);
  assert.equal(typeof detail.late_ms, "number");
  assert.equal(detail.late_ms, clock - Date.parse("2026-10-26T07:00:00.000Z"));

  await settle();
});

test("a window inside the grace is not late", async () => {
  const db = await freshDb();
  clock = Date.parse("2026-10-26T07:01:00.000Z"); // one minute after the Monday 07:00 window
  const report = await liveReport(db, { nextRun: "2026-10-26T07:00:00.000Z" });
  const hook = registerReportsHook(db, hookDeps(report));

  await hook.tick(db);

  const runs = await rows(db, "SELECT * FROM report_runs");
  assert.equal(runs.length, 1);
  assert.equal(Number(runs[0].late), 0, "inside the grace, so on time");
  assert.equal(Number(runs[0].scheduled_for), Date.parse("2026-10-26T07:00:00.000Z"));
  const history = await rows(db, "SELECT * FROM schedule_runs");
  assert.equal(history[0].status, "ok");
  assert.equal(JSON.parse(history[0].detail).late_ms, 60_000);
  await settle();
});

test("a paused report advances next_run and makes no run", async () => {
  const db = await freshDb();
  const report = await liveReport(db, { nextRun: "2026-10-26T07:00:00.000Z" });
  await pauseReport(db, report.approvals, { reportId: report.id, actor: OWNER });

  const hook = registerReportsHook(db, hookDeps(report));
  await hook.tick(db);

  assert.equal((await rows(db, "SELECT * FROM report_runs")).length, 0, "nothing ran");
  assert.equal((await rows(db, "SELECT * FROM schedule_runs")).length, 0, "and no run was recorded");
  const row = await scheduleRow(db, report);
  assert.equal(row.next_run, "2026-11-02T07:00:00.000Z", "the window moved past now");
});

test("a claimed row is not run twice by two ticks", async () => {
  const db = await freshDb();
  const report = await liveReport(db, { nextRun: "2026-10-26T07:00:00.000Z" });
  const hook = registerReportsHook(db, hookDeps(report));

  await hook.tick(db);
  await hook.tick(db);

  assert.equal((await rows(db, "SELECT * FROM report_runs")).length, 1);
  assert.equal((await rows(db, "SELECT * FROM schedule_runs")).length, 1);
  await settle();
});

test("a run row the database refuses leaves the window to retry", async () => {
  const db = await freshDb();
  const report = await liveReport(db, { nextRun: "2026-10-26T07:00:00.000Z" });
  const hook = registerReportsHook(db, hookDeps(report));
  let refuse = true;
  const refusingDb = {
    async execute(arg) {
      const sql = typeof arg === "string" ? arg : arg.sql;
      if (refuse && /INSERT INTO report_runs/.test(sql)) throw new Error("report_runs is busy");
      return db.execute(arg);
    },
  };

  const warnings = [];
  const original = console.warn;
  console.warn = (...args) => { warnings.push(args.map(String).join(" ")); };
  try {
    await hook.tick(refusingDb);
  } finally {
    console.warn = original;
  }

  assert.equal((await rows(db, "SELECT * FROM report_runs")).length, 0);
  assert.equal((await scheduleRow(db, report)).next_run, "2026-10-26T07:00:00.000Z",
    "the window was not advanced: there is nothing to advance it for");
  assert.match(warnings.join("\n"), /schedule #\d+/, "the refusal is logged, not silent");

  refuse = false;
  await hook.tick(db);
  await settle(50);
  assert.equal((await rows(db, "SELECT * FROM report_runs")).length, 1, "the next tick runs the window");
  assert.equal((await scheduleRow(db, report)).next_run, "2026-11-02T07:00:00.000Z");
});

test("a claim that throws after the run row is written: the next tick runs that same run", async () => {
  const db = await freshDb();
  const report = await liveReport(db, { nextRun: "2026-10-26T07:00:00.000Z" });
  let blocks = 0;
  const hook = registerReportsHook(db, hookDeps(report, {
    runBlocks: async () => { blocks += 1; return { items: [{}] }; },
  }));
  let threw = false;
  const failingDb = {
    async execute(arg) {
      const sql = typeof arg === "string" ? arg : arg.sql;
      if (!threw && /UPDATE schedules SET next_run = \?, last_run = \?/.test(sql)) {
        threw = true;
        throw new Error("schedules is busy");
      }
      return db.execute(arg);
    },
  };

  await hook.tick(failingDb);
  await settle(50);

  const queued = await rows(db, "SELECT * FROM report_runs");
  assert.equal(queued.length, 1, "the run row was written before the claim threw");
  assert.equal(queued[0].status, "queued", "left queued for the next tick, not failed");
  assert.equal((await scheduleRow(db, report)).next_run, "2026-10-26T07:00:00.000Z",
    "the window is untouched");
  assert.equal(blocks, 0, "nothing ran");

  await hook.tick(db);
  await settle(50);

  const runs = await rows(db, "SELECT * FROM report_runs");
  assert.equal(runs.length, 1, "one run in total: the row the first tick wrote");
  assert.equal(runs[0].id, queued[0].id);
  assert.equal(runs[0].status, "ok", "the next tick found the queued row and ran it");
  assert.equal(typeof runs[0].ended_at, "number", "epoch ms, like every other time on the row");
  assert.equal(blocks, 1);
  assert.equal((await rows(db, "SELECT * FROM schedule_runs")).length, 1);
  assert.equal((await scheduleRow(db, report)).next_run, "2026-11-02T07:00:00.000Z");
  assert.deepEqual(notes, [], "no notice for a run that happened");
});

test("two passes on one window: one run, and no failed row", async () => {
  const db = await freshDb();
  const report = await liveReport(db, { nextRun: "2026-10-26T07:00:00.000Z" });
  let blocks = 0;
  const hook = registerReportsHook(db, hookDeps(report, {
    runBlocks: async () => { blocks += 1; return { items: [{}] }; },
  }));
  // The row as a second pass read it before the first pass claimed the window. That pass then finds
  // the window used by a run (its startRun answers `duplicate`) and the claim changing no row.
  const staleRow = (await rows(db,
    "SELECT id, task, cron_expression, next_run, tz FROM schedules WHERE id = ?", [report.scheduleId]))[0];
  assert.ok(staleRow, "the schedule row is there");
  const staleDb = {
    async execute(arg) {
      const sql = typeof arg === "string" ? arg : arg.sql;
      if (/FROM schedules\s+WHERE task GLOB/.test(sql)) return { rows: [staleRow] };
      return db.execute(arg);
    },
  };

  await hook.tick(db); // writes the window's run row, wins the claim, queues it
  await settle(50);
  await hook.tick(staleDb); // the same window again: duplicate, and the claim is lost
  await settle(50);

  const runs = await rows(db, "SELECT * FROM report_runs");
  assert.equal(runs.length, 1, "one run row for the window (the unique index)");
  assert.equal(runs[0].status, "ok", "the run the winning pass made");
  assert.equal(typeof runs[0].ended_at, "number", "epoch ms, like every other time on the row");
  assert.equal(blocks, 1, "it executed once");
  assert.equal((await rows(db, "SELECT * FROM schedule_runs")).length, 1);
  assert.deepEqual(notes, [], "and nothing is said about a run that was in hand");
});

test("a duplicate window whose run is still queued is queued by the pass that wins it", async () => {
  const db = await freshDb();
  const report = await liveReport(db, { nextRun: "2026-10-26T07:00:00.000Z" });
  let blocks = 0;
  const hook = registerReportsHook(db, hookDeps(report, {
    runBlocks: async () => { blocks += 1; return { items: [{}] }; },
  }));
  // An earlier pass wrote the window's run row and never queued it: it lost the window's claim.
  const earlier = await startRun(db, hookDeps(report), {
    reportId: report.id,
    trigger: "schedule",
    requestedBy: "schedule",
    scheduledFor: Date.parse("2026-10-26T07:00:00.000Z"),
  });
  assert.ok(earlier.runId, "the window's run row exists, still queued");

  await hook.tick(db);
  await settle(50);

  const runs = await rows(db, "SELECT * FROM report_runs");
  assert.equal(runs.length, 1);
  assert.equal(runs[0].id, earlier.runId, "the row the window already had, not a second one");
  assert.equal(runs[0].status, "ok", "and it ran");
  assert.equal(blocks, 1);
  assert.equal((await rows(db, "SELECT * FROM schedule_runs")).length, 1,
    "the window is recorded once");
  assert.equal((await scheduleRow(db, report)).next_run, "2026-11-02T07:00:00.000Z");
});

test("a run whose window another pass claimed stays queued and is not queued here", async () => {
  const db = await freshDb();
  const report = await liveReport(db, { nextRun: "2026-10-26T07:00:00.000Z" });
  let blocks = 0;
  const hook = registerReportsHook(db, hookDeps(report, {
    runBlocks: async () => { blocks += 1; return { items: [{}] }; },
  }));
  let stolen = false;
  const stealingDb = {
    async execute(arg) {
      const sql = typeof arg === "string" ? arg : arg.sql;
      const args = Array.isArray(arg?.args) ? arg.args : [];
      if (!stolen && /UPDATE schedules SET next_run = \?, last_run = \?/.test(sql)) {
        stolen = true;
        await db.execute({ sql, args }); // "another pass" wins the claim between our insert and ours
      }
      return db.execute(arg);
    },
  };

  await hook.tick(stealingDb);
  await settle(50);

  const runs = await rows(db, "SELECT * FROM report_runs");
  assert.equal(runs.length, 1, "the row was written before the claim");
  assert.equal(runs[0].status, "queued",
    "left for the pass that owns the window, never closed as failed");
  assert.equal(runs[0].ended_at, null, "a run that has not happened has no end time");
  assert.equal(blocks, 0, "and it is not queued here");
  assert.equal((await rows(db, "SELECT * FROM schedule_runs")).length, 0,
    "no run history row for a window this pass does not own");
  assert.deepEqual(notes, [], "and no notice either");
});

test("a run refused for not live sends no delivery and notifies the owner once", async () => {
  const db = await freshDb();
  const report = await liveReport(db, { nextRun: "2026-10-26T07:00:00.000Z" });
  let delivered = 0;
  const hook = registerReportsHook(db, hookDeps(report, {
    deliver: async () => { delivered += 1; },
  }));
  // The guard passes, and the report stops being live exactly as the run claims its row: the executor's
  // own live check is what refuses it.
  const racingDb = {
    async execute(arg) {
      const sql = typeof arg === "string" ? arg : arg.sql;
      const out = await db.execute(arg);
      if (/UPDATE report_runs SET status = 'running'/.test(sql)) {
        await db.execute({ sql: "UPDATE reports SET status = 'paused' WHERE id = ?", args: [report.id] });
      }
      return out;
    },
  };

  await hook.tick(racingDb);
  await settle(50);

  const run = (await rows(db, "SELECT * FROM report_runs"))[0];
  assert.equal(run.status, "failed");
  assert.equal(run.error_text, NOT_LIVE_TEXT);
  assert.equal(delivered, 0, "a run that never happened calls no delivery seam");
  assert.equal(notes.length, 1, "the owner hears about it once");
  assert.equal(notes[0].title, "Weekly listings did not run");
  assert.equal(notes[0].body, NOT_LIVE_TEXT);
  assert.equal(notes[0].type, "system");
  assert.equal(notes[0].source, "reports");
  assert.deepEqual(notes[0].metadata, { essential: true, reportId: report.id });
});

test("runNow refuses a report that is not live, and runs a live one", async () => {
  const db = await freshDb();
  const draft = await seedReport(db);
  const draftHook = registerReportsHook(db, hookDeps(draft));
  const draftRow = await scheduleRow(db, draft);
  assert.deepEqual(await draftHook.runNow(db, draftRow), { ok: false, error: "not live" });
  assert.equal((await rows(db, "SELECT * FROM report_runs")).length, 0, "a draft starts nothing");

  const live = await liveReport(db);
  const hook = registerReportsHook(db, hookDeps(live));
  const liveRow = await scheduleRow(db, live);
  assert.deepEqual(await hook.runNow(db, liveRow), { ok: true });
  assert.equal((await rows(db, "SELECT * FROM report_runs WHERE report_id = ?", [live.id])).length, 1);

  // Live in the column, but the seal no longer verifies: still not runnable.
  await db.execute({ sql: "UPDATE reports SET delivery_mode = 'both' WHERE id = ?", args: [live.id] });
  assert.deepEqual(await hook.runNow(db, liveRow), { ok: false, error: "not live" });
  assert.equal((await rows(db, "SELECT * FROM report_runs WHERE report_id = ?", [live.id])).length, 1);
});

test("stopping the hook releases the lease and unregisters it", async () => {
  const db = await freshDb();
  const report = await liveReport(db);
  const hook = registerReportsHook(db, hookDeps(report));

  await hook.tick(db);
  assert.equal((await rows(db, "SELECT value FROM dashboard_settings WHERE key = ?", [LEASE_KEY])).length, 1);
  assert.equal(typeof getSchedulerHook("reports")?.tick, "function");

  await hook.stop();
  assert.equal((await rows(db, "SELECT value FROM dashboard_settings WHERE key = ?", [LEASE_KEY])).length, 0,
    "a clean stop lets the lease go");
  assert.equal(getSchedulerHook("reports"), undefined, "and the tick hook is unregistered");
});

test("a tick and a kick never interleave their lease refreshes", async () => {
  const db = await freshDb();
  const report = await liveReport(db);
  let inside = 0;
  let overlap = 0;
  // Every lease statement is held for a moment, so a second pass that started at the same time would be
  // seen inside the first one. Nothing changes on the database itself: this only widens the window.
  const slowDb = {
    async execute(arg) {
      const sql = typeof arg === "string" ? arg : arg.sql;
      const args = Array.isArray(arg?.args) ? arg.args : [];
      const leaseStatement = /dashboard_settings/.test(sql) && args[0] === LEASE_KEY;
      if (!leaseStatement) return db.execute(arg);
      inside += 1;
      overlap = Math.max(overlap, inside);
      try {
        await new Promise((resolve) => setTimeout(resolve, 10));
        return await db.execute(arg);
      } finally {
        inside -= 1;
      }
    },
  };
  const hook = registerReportsHook(slowDb, hookDeps(report));

  const warnings = [];
  const original = console.warn;
  console.warn = (...args) => { warnings.push(args.map(String).join(" ")); };
  try {
    const ticked = hook.tick(slowDb);
    hook.kick();
    await ticked;
    await settle(150);
  } finally {
    console.warn = original;
  }

  assert.equal(overlap, 1, "one lease statement at a time, whoever started it");
  assert.deepEqual(warnings.filter((line) => /another gateway holds/.test(line)), [],
    "a pass of our own is never logged as another gateway");
});

test("two overlapping guard passes pause a broken report once, with one notice", async () => {
  const db = await freshDb();
  const report = await liveReport(db);
  await db.execute({ sql: "UPDATE reports SET sender_account_id = ? WHERE id = ?",
    args: ["ma-8899aabbccddeeff", report.id] });
  // Two hooks over the same database, each with its own pass chain: their guard passes really do
  // overlap, which is what the single guarded UPDATE has to survive.
  const first = registerReportsHook(db, hookDeps(report));
  const second = registerReportsHook(db, hookDeps(report));

  await Promise.all([first.tick(db), second.tick(db)]);

  assert.equal(notes.length, 1, "exactly one pass changed the row, so exactly one notice");
  const paused = await getReport(db, report.id);
  assert.equal(paused.status, "paused");
  assert.equal(paused.pause_reason, SETTINGS_CHANGED_TEXT);
  const refusals = await rows(db,
    "SELECT * FROM report_approvals_audit WHERE report_id = ? AND decided = 'refused'", [report.id]);
  assert.equal(refusals.length, 1, "the pause is recorded once");
  assert.equal(refusals[0].actor, "system");
});

test("settlePass never delivers a report: row as a reminder", async () => {
  const db = await freshDb();
  const report = await liveReport(db, { nextRun: "2026-10-26T07:00:00.000Z" });

  await _tickForTest(db); // the gateway scheduler's own tick: settlePass + the hooks + next_run pass

  const delivered = await rows(db, "SELECT * FROM notifications WHERE source LIKE 'scheduler%'");
  assert.deepEqual(delivered, [], "no reminder was delivered");
  assert.equal((await rows(db, "SELECT * FROM schedule_runs")).length, 0, "no reminder run was recorded");
  const row = await scheduleRow(db, report);
  assert.equal(row.next_run, "2026-10-26T07:00:00.000Z", "the reports hook's row was left alone");
  assert.equal(Number(row.enabled), 1);
});

test("a tick returns before a slow run finishes", async () => {
  const db = await freshDb();
  const report = await liveReport(db, { nextRun: "2026-10-26T07:00:00.000Z" });
  let abort = null;
  let runSettled = false;
  // The run never finishes on its own: it settles only when the test aborts it.
  const slowBlocks = () => {
    let fail = null;
    const pending = new Promise((resolve, reject) => { fail = reject; });
    pending.then(() => { runSettled = true; }, () => { runSettled = true; });
    abort = () => { fail(new Error("aborted by the test")); };
    return pending;
  };
  const hook = registerReportsHook(db, hookDeps(report, { runBlocks: slowBlocks }));

  let waited = null;
  const tooSlow = new Promise((_, reject) => {
    waited = setTimeout(() => reject(new Error("the tick waited for the run")), 4000);
    waited.unref?.();
  });
  try {
    await Promise.race([hook.tick(db), tooSlow]);
  } finally {
    clearTimeout(waited);
  }

  assert.equal(runSettled, false, "the tick returned while the run was still in progress");
  const runs = await rows(db, "SELECT * FROM report_runs");
  assert.equal(runs.length, 1, "the run was queued");
  for (let i = 0; i < 40 && !abort; i += 1) await new Promise((r) => setTimeout(r, 5));
  assert.ok(abort, "the slow run started");
  abort();
  await settle();
});

test("the mail-send hook still fires while a report run is in progress", async () => {
  const db = await freshDb();
  const report = await liveReport(db, { nextRun: "2026-10-26T07:00:00.000Z" });
  let abort = null;
  const slowBlocks = () => new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve({ items: [{ subject: "a" }] }), 5000);
    timer.unref?.();
    abort = () => { clearTimeout(timer); reject(new Error("aborted by the test")); };
  });
  const hook = registerReportsHook(db, hookDeps(report, { runBlocks: slowBlocks }));
  let fired = 0;
  registerSchedulerHook("mail-send", { tick: async () => { fired += 1; } });

  await hook.tick(db); // the report run is now in flight
  await runSchedulerHooks("tick", db);

  assert.equal(fired, 1, "the other hook ran while the report run was still working");
  for (let i = 0; i < 40 && !abort; i += 1) await new Promise((r) => setTimeout(r, 5));
  assert.ok(abort);
  abort();
  await settle();
  assert.equal(typeof getSchedulerHook("reports")?.runNow, "function");
});

test("a stray report: row never runs, and it is said once", async () => {
  const db = await freshDb();
  const report = await liveReport(db); // a live report with its own row (not due)
  await db.execute({
    sql: "INSERT INTO schedules (task, cron_expression, tz, next_run) VALUES (?, ?, 'UTC', ?)",
    args: ["report:rpt-ffffffffffffffff", CRON, "2026-10-26T07:00:00.000Z"],
  });
  const hook = registerReportsHook(db, hookDeps(report));
  const warnings = [];
  const original = console.warn;
  console.warn = (...args) => { warnings.push(args.map(String).join(" ")); };
  try {
    await hook.tick(db);
    await hook.tick(db);
  } finally {
    console.warn = original;
  }

  assert.equal((await rows(db, "SELECT * FROM report_runs")).length, 0, "no run for a row that names no report");
  const strays = await rows(db, "SELECT * FROM schedules WHERE task LIKE 'report:%' AND task != ?",
    [`report:${report.id}`]);
  assert.equal(strays.length, 1);
  assert.equal(strays[0].next_run, "2026-10-26T07:00:00.000Z", "the stray row is left as it is");
  assert.equal(warnings.filter((line) => /names no report/.test(line)).length, 1, "said exactly once");
});

/* ------------------------------------------------------- the row guard and the seal */

test("a deleted schedule row pauses the live report and notifies once", async () => {
  const db = await freshDb();
  const report = await liveReport(db);
  await db.execute({ sql: "DELETE FROM schedules WHERE id = ?", args: [report.scheduleId] });
  const hook = registerReportsHook(db, hookDeps(report));

  await hook.tick(db);
  const first = await getReport(db, report.id);
  assert.equal(first.status, "paused");
  assert.match(first.pause_reason, /lost its schedule and is paused/);
  assert.equal(notes.length, 1);
  assert.equal(notes[0].type, "system");
  assert.equal(notes[0].source, "reports");
  assert.equal(notes[0].priority, "high");
  assert.equal(notes[0].action_url, "/dashboard/reports");
  assert.equal(notes[0].body, first.pause_reason);
  assert.deepEqual(notes[0].metadata, { essential: true, reportId: report.id });

  await hook.tick(db);
  assert.equal(notes.length, 1, "a second tick sends nothing");
  assert.equal((await getReport(db, report.id)).pause_reason, first.pause_reason);
});

test("a report row disabled by direct SQL pauses the report with one notice", async () => {
  const db = await freshDb();
  const report = await liveReport(db);
  await db.execute({ sql: "UPDATE schedules SET enabled = 0 WHERE id = ?", args: [report.scheduleId] });
  const hook = registerReportsHook(db, hookDeps(report));

  await hook.tick(db);
  const paused = await getReport(db, report.id);
  assert.equal(paused.status, "paused");
  assert.match(paused.pause_reason, /was paused outside the report page/);
  assert.equal(notes.length, 1);
  await hook.tick(db);
  assert.equal(notes.length, 1);
});

test("a live report whose task changed on its row is paused", async () => {
  const db = await freshDb();
  const report = await liveReport(db);
  await db.execute({ sql: "UPDATE schedules SET task = 'reminder:something else' WHERE id = ?", args: [report.scheduleId] });
  const hook = registerReportsHook(db, hookDeps(report));

  await hook.tick(db);
  const paused = await getReport(db, report.id);
  assert.equal(paused.status, "paused");
  assert.match(paused.pause_reason, /lost its schedule and is paused/);
  assert.equal(notes.length, 1);
});

test("a live report with a broken seal pauses with the settings sentence, once", async () => {
  const db = await freshDb();
  const report = await liveReport(db, { nextRun: "2026-10-26T07:00:00.000Z" });
  await db.execute({ sql: "UPDATE reports SET sender_account_id = ? WHERE id = ?",
    args: ["ma-8899aabbccddeeff", report.id] });
  const hook = registerReportsHook(db, hookDeps(report));

  await hook.tick(db);
  const paused = await getReport(db, report.id);
  assert.equal(paused.status, "paused");
  assert.equal(paused.pause_reason, SETTINGS_CHANGED_TEXT);
  assert.match(SETTINGS_CHANGED_TEXT, /Settings changed outside Crow\. Check and go live again\./);
  assert.equal(notes.length, 1);
  assert.equal((await rows(db, "SELECT * FROM report_runs")).length, 0, "it never ran");
  const row = await scheduleRow(db, report);
  assert.ok(Date.parse(row.next_run) > clock, "the window it had was only advanced");

  await hook.tick(db);
  assert.equal(notes.length, 1, "no second notice");
});

test("a model-only change pauses with the model sentence", async () => {
  const db = await freshDb();
  let current = { providerId: "local", model: "qwen3.5-4b", locality: "local", baseUrlHost: "localhost:8011" };
  const resolver = async () => current;
  const report = await liveReport(db, { ai: 1, resolver });
  const stored = await getReport(db, report.id);
  assert.ok(stored.model_ref, "going live sealed the resolved model");
  assert.equal(JSON.parse(stored.model_ref).model, "qwen3.5-4b");

  current = { providerId: "openrouter", model: "qwen3.6-35b", locality: "cloud", baseUrlHost: "openrouter.example" };
  const hook = registerReportsHook(db, hookDeps(report, { approvals: approvalsDeps(report, { resolveModelRef: resolver }) }));

  await hook.tick(db);
  const paused = await getReport(db, report.id);
  assert.equal(paused.status, "paused");
  assert.equal(paused.pause_reason,
    "The bot's model changed (qwen3.5-4b -> qwen3.6-35b). Check and go live again.");
  assert.equal(notes.length, 1);
  await hook.tick(db);
  assert.equal(notes.length, 1);
});

/**
 * Seal one report live over the live set its own row would seal, and record the approval that makes the
 * status audit pass. The seal seed is the one `approvalsDeps` injects, so the hook's real guard verifies the
 * row: this is how a test builds a row a bot could not seal itself but an older install could carry.
 */
async function sealLive(db, report, deps, over = {}) {
  const { approvalSeal, newApprovalNonce } = await import("../servers/gateway/reports/seal.js");
  const { liveSetFor } = await import("../servers/gateway/reports/approvals.js");
  await db.execute({
    sql: "UPDATE reports SET status = 'live', live_rev = ?, live_nonce = ? WHERE id = ?",
    args: [report.rev, newApprovalNonce(), report.id],
  });
  const row = await getReport(db, report.id);
  const fields = await liveSetFor(db, deps, row, { rev: report.rev, modelRef: "", ...over });
  await db.execute({ sql: "UPDATE reports SET live_seal = ? WHERE id = ?",
    args: [approvalSeal("live", fields, SEED), report.id] });
  await db.execute({
    sql: `INSERT INTO report_approvals_audit (report_id, kind, subject, actor, decided, at)
          VALUES (?, 'live', NULL, 'owner', 'approved', ?)`,
    args: [report.id, NOW],
  });
  return getReport(db, report.id);
}

test("a due row whose report is a dashboard is paused and advanced, never run and never warned about", async () => {
  const db = await freshDb();
  // A dashboard can never be given a schedule (`schedule-set.js`), so a row that carries one was moved
  // outside Crow: `delivery_mode` and `schedule_id` are plain columns in a bot-writable database, and an
  // install that went live before go-live refused the pair can hold exactly this row. It is sealed with the
  // harness's own seed here, so the row guard sees a report whose seal still verifies and the due-row path
  // is the one under test: a dashboard with a window must never reach `startRun`.
  const report = await seedReport(db, { nextRun: "2026-10-26T07:00:00.000Z" });
  const deps = approvalsDeps(report);
  await updateReportColumns(db, report.id, { delivery_mode: "dashboard" });
  const live = await sealLive(db, report, deps);
  assert.equal(live.delivery_mode, "dashboard");
  assert.ok(live.schedule_id, "the row carries the forged schedule pointer");

  const hook = registerReportsHook(db, hookDeps(report, { approvals: deps }));
  const warnings = [];
  const original = console.warn;
  console.warn = (...args) => { warnings.push(args.map(String).join(" ")); };
  try {
    await hook.tick(db);
    await hook.tick(db);
  } finally {
    console.warn = original;
  }

  const paused = await getReport(db, report.id);
  assert.equal(paused.status, "paused", "a dashboard is never left live for a window to run it");
  assert.equal(paused.pause_reason, SETTINGS_CHANGED_TEXT, "the hook's own sentence, no new one");
  assert.equal(notes.length, 1, "the owner hears about it once");
  assert.equal(notes[0].body, SETTINGS_CHANGED_TEXT);
  assert.equal((await rows(db, "SELECT * FROM report_runs")).length, 0, "no run row was ever written");
  assert.equal((await rows(db, "SELECT * FROM schedule_runs")).length, 0, "and no run was recorded");
  assert.equal((await rows(db, "SELECT * FROM report_sends")).length, 0, "nothing was sent");
  assert.equal(warnings.filter((line) => /dashboard_no_schedule/.test(line)).length, 0,
    `no tick warns about a dashboard window (${warnings.join(" | ")})`);
  const row = await scheduleRow(db, report);
  assert.ok(Date.parse(row.next_run) > clock, "the window moved past now, so it is not due every tick");
  assert.equal(notes.length, 1, "and a second tick says nothing more");
});

test("a role report whose role now resolves another model pauses with the same model sentence", async () => {
  const db = await freshDb();
  const seeded = await seedReport(db, { ai: 1, nextRun: "2026-10-26T07:00:00.000Z" });
  // The head names a role for its AI block, and the role resolves one model at go-live time.
  const roleRecipe = {
    blocks: [{ id: "ai1", type: "ai_commentary", settings: { modelRole: "role:everyday" } }],
  };
  const saved = await saveRecipe(db, { reportId: seeded.id, recipe: roleRecipe, authorKind: "owner", registry: REGISTRY });
  const report = { ...seeded, rev: saved.rev };
  let current = { providerId: "local-chat", model: "m1", locality: "local", baseUrlHost: "127.0.0.1:8013" };
  const resolver = async () => current;
  await approveGoLive(db, approvalsDeps(report, { resolveRoleModelRef: resolver }), {
    reportId: report.id, previewRunId: "prv-1", actor: OWNER,
  });
  const live = await getReport(db, report.id);
  assert.equal(JSON.parse(live.model_ref).model, "m1", "the role's model was sealed");

  // The role is rebound: the guard pauses on the model path, with the model sentence.
  current = { ...current, model: "m2" };
  const hook = registerReportsHook(db, hookDeps(report, {
    approvals: approvalsDeps(report, { resolveRoleModelRef: resolver }),
  }));
  await hook.tick(db);
  const paused = await getReport(db, report.id);
  assert.equal(paused.status, "paused");
  assert.equal(paused.pause_reason,
    "The bot's model changed (m1 -> m2). Check and go live again.");
  assert.equal(notes.length, 1);
});

test("a status flipped back to live after a pause is paused again and never runs", async () => {
  const db = await freshDb();
  const report = await liveReport(db, { nextRun: "2026-10-26T07:00:00.000Z" });
  await pauseReport(db, report.approvals, { reportId: report.id, actor: OWNER });
  await db.execute({ sql: "UPDATE reports SET status = 'live' WHERE id = ?", args: [report.id] });
  const hook = registerReportsHook(db, hookDeps(report));

  await hook.tick(db);
  const after = await getReport(db, report.id);
  assert.equal(after.status, "paused", "a status column is not an approval, so the report stops again");
  assert.equal(after.pause_reason, SETTINGS_CHANGED_TEXT);
  assert.equal(notes.length, 1);
  assert.equal((await rows(db, "SELECT * FROM report_runs")).length, 0, "nothing ran");
});

test("buildApprovalsDeps carries the real sender reader, run reader and model resolver", async () => {
  const { buildApprovalsDeps } = await import("../servers/gateway/reports/approvals-deps.js");
  const { defaultResolveModelRef } = await import("../servers/gateway/reports/approvals.js");
  const { senderReady } = await import("../servers/gateway/reports/sender-ready.js");
  const { getRunForApproval } = await import("../servers/gateway/reports/run.js");

  const deps = buildApprovalsDeps();
  assert.equal(deps.senderReady, senderReady);
  assert.equal(deps.getRun, getRunForApproval);
  assert.equal(deps.resolveModelRef, defaultResolveModelRef);

  // An override wins; a member that is absent or not a function falls back to the real reader (a
  // caller saying nothing is not a caller switching the seam off).
  const mine = async () => true;
  assert.equal(buildApprovalsDeps({ senderReady: mine }).senderReady, mine);
  assert.equal(buildApprovalsDeps({ senderReady: undefined }).senderReady, senderReady);
  assert.equal(buildApprovalsDeps({ registry: REGISTRY }).registry, REGISTRY, "other members pass through");
});

test("the model-only pause sentence names the new model through the factory's resolver", async () => {
  const { buildApprovalsDeps } = await import("../servers/gateway/reports/approvals-deps.js");
  const db = await freshDb();
  let current = { providerId: "local", model: "qwen3.5-4b", locality: "local", baseUrlHost: "localhost:8011" };
  const resolver = async () => current;
  const report = await liveReport(db, { ai: 1, resolver });

  current = { providerId: "openrouter", model: "qwen3.6-35b", locality: "cloud", baseUrlHost: "openrouter.example" };
  // The hook is built the way post-listen builds it: the factory, with this test's resolver stubbed in
  // through the override, so the sentence names a real model instead of "unavailable".
  const hook = registerReportsHook(db, hookDeps(report, {
    approvals: buildApprovalsDeps({
      loadSeed: () => ({ seed: SEED }),
      now: () => NOW,
      registry: REGISTRY,
      resolveModelRef: resolver,
      getRun: async (_db, runId) => (runId === "prv-1"
        ? { id: runId, reportId: report.id, kind: "preview", status: "ok", recipeRev: report.rev }
        : null),
    }),
  }));

  await hook.tick(db);
  const paused = await getReport(db, report.id);
  assert.equal(paused.status, "paused");
  assert.equal(paused.pause_reason,
    "The bot's model changed (qwen3.5-4b -> qwen3.6-35b). Check and go live again.");
  assert.equal(notes.length, 1);
});

/* ---------------------------------------------------------------- the boot sweep */

async function insertRun(db, report, { id, status, gateway = "another-process", endedAt = null }) {
  await db.execute({
    sql: `INSERT INTO report_runs (id, report_id, "trigger", requested_by, status, gateway_run_id, started_at, ended_at, created_at)
          VALUES (?, ?, 'schedule', 'schedule', ?, ?, ?, ?, ?)`,
    args: [id, report.id, status, gateway, NOW - 60_000, endedAt, NOW - 60_000],
  });
}

test("a stale running run becomes failed with one notice; this process's runs are left alone", async () => {
  const db = await freshDb();
  const report = await liveReport(db);
  await insertRun(db, report, { id: "rrn-0000000000000001", status: "running" });
  await insertRun(db, report, { id: "rrn-0000000000000002", status: "queued" });
  await insertRun(db, report, { id: "rrn-0000000000000003", status: "running", gateway: gatewayRunId() });
  const hook = registerReportsHook(db, hookDeps(report));

  const first = await hook.sweep(db);
  assert.deepEqual(first, { marked: 2 });

  const swept = await rows(db, "SELECT id, status, error_text, ended_at FROM report_runs ORDER BY id");
  assert.equal(swept[0].status, "failed");
  assert.equal(swept[0].error_text, RESTARTED_TEXT);
  assert.equal(Number(swept[0].ended_at), clock);
  assert.equal(swept[1].status, "failed", "a queued row is swept too");
  assert.equal(swept[2].status, "running", "a run this process owns is still in hand");
  assert.equal(notes.length, 2, "one notice per swept run");
  assert.match(notes[0].title, /^Weekly listings: Crow restarted during this run$/);
  assert.equal(notes[0].metadata.reportId, report.id);

  const second = await hook.sweep(db);
  assert.deepEqual(second, { marked: 0 }, "idempotent");
  assert.equal(notes.length, 2, "and a second sweep notifies nothing");
});

test("a run sweep that throws does not skip the send sweep", async () => {
  const db = await freshDb();
  const report = await liveReport(db);
  await insertRun(db, report, { id: "rrn-0000000000000041", status: "running" });
  await db.execute({
    sql: `INSERT INTO report_sends
            (id, run_id, report_id, recipient_id, attempt, status, claim_token, gateway_run_id,
             created_at, updated_at)
          VALUES (?, ?, ?, ?, 1, 'sending', ?, 'another-process', ?, ?)`,
    args: [
      "rsd-0000000000000041", "rrn-0000000000000041", report.id, "rrc-0000000000000041",
      "c".repeat(32), NOW, NOW,
    ],
  });
  // A database whose run-sweep statement fails: the send sweep must not be behind it.
  const refusing = {
    async execute(arg) {
      if (/UPDATE report_runs/.test(String(arg?.sql ?? ""))) throw new Error("report_runs is busy");
      return db.execute(arg);
    },
  };
  const hook = registerReportsHook(db, hookDeps(report));

  const out = await hook.sweep(refusing);

  assert.deepEqual(out, { marked: 0 }, "the run sweep marked nothing");
  assert.equal((await rows(db, "SELECT status FROM report_runs"))[0].status, "running",
    "the run row was left for the next try");
  assert.equal((await rows(db, "SELECT status FROM report_sends"))[0].status, "unknown",
    "the send sweep ran anyway");
  assert.equal(notes.length, 1, "one notice: the send sweep's");
  await hook.stop();
});

test("a send sweep that throws is retried by the next tick, and marks the row then", async () => {
  const db = await freshDb();
  const report = await liveReport(db);
  await db.execute({
    sql: `INSERT INTO report_sends
            (id, run_id, report_id, recipient_id, attempt, status, claim_token, gateway_run_id,
             created_at, updated_at)
          VALUES (?, ?, ?, ?, 1, 'sending', ?, 'another-process', ?, ?)`,
    args: [
      "rsd-0000000000000042", "rrn-0000000000000042", report.id, "rrc-0000000000000042",
      "d".repeat(32), NOW, NOW,
    ],
  });
  let failures = 1;
  const flaky = {
    async execute(arg) {
      if (failures > 0 && /UPDATE report_sends/.test(String(arg?.sql ?? ""))) {
        failures -= 1;
        throw new Error("report_sends is busy");
      }
      return db.execute(arg);
    },
  };
  const hook = registerReportsHook(db, hookDeps(report));

  await hook.tick(flaky);
  assert.equal((await rows(db, "SELECT status FROM report_sends"))[0].status, "sending",
    "the first sweep threw before marking anything");
  assert.equal(notes.length, 0);

  await hook.tick(flaky);
  assert.equal((await rows(db, "SELECT status FROM report_sends"))[0].status, "unknown",
    "the next tick retried it and marked the row");
  assert.equal(notes.length, 1, "and the owner heard once");

  await hook.tick(flaky);
  assert.equal(notes.length, 1, "a successful sweep is not repeated");
  await hook.stop();
});

test("two gateway starts on the same kernel boot id: the old pid is gone, so the sweep fires", async () => {
  const db = await freshDb();
  const report = await liveReport(db);
  // The previous gateway's lease: same box (same boot id), its own run id, a pid that is gone now.
  await db.execute({
    sql: "INSERT INTO dashboard_settings (key, value) VALUES (?, ?)",
    args: [LEASE_KEY, JSON.stringify({ runId: "run-previous", pid: 999, kernelBootId: BOOT, at: clock - 20_000 })],
  });
  await insertRun(db, report, { id: "rrn-0000000000000011", status: "running", gateway: "run-previous" });

  const result = await startReportsAtBoot({
    db,
    deps: hookDeps(report, { lease: { now: () => clock, pid: 4242, isPidAlive: () => false, kernelBootId: () => BOOT, runId: RUN_ID } }),
  });

  assert.equal(result.started, true);
  assert.deepEqual(result.swept, { marked: 1 });
  assert.equal((await rows(db, "SELECT status FROM report_runs"))[0].status, "failed");
  const lease = JSON.parse((await rows(db, "SELECT value FROM dashboard_settings WHERE key = ?", [LEASE_KEY]))[0].value);
  assert.equal(lease.runId, RUN_ID, "this process took the lease");
  assert.equal(getSchedulerHook("reports") !== undefined, true, "the hook is registered");
  await result.hook.stop();
});

test("a fresh lease held by another live gateway skips the sweep, and the first tick that gets it sweeps", async () => {
  const db = await freshDb();
  const report = await liveReport(db);
  await db.execute({
    sql: "INSERT INTO dashboard_settings (key, value) VALUES (?, ?)",
    args: [LEASE_KEY, JSON.stringify({ runId: "run-other", pid: 777, kernelBootId: BOOT, at: clock })],
  });
  await insertRun(db, report, { id: "rrn-0000000000000021", status: "running", gateway: "run-other" });
  const hook = registerReportsHook(db, hookDeps(report, {
    lease: { now: () => clock, pid: 4242, isPidAlive: () => true, kernelBootId: () => BOOT, runId: RUN_ID },
  }));

  const skipped = await hook.sweep(db);
  assert.deepEqual(skipped, { marked: 0, skipped: true });
  assert.equal((await rows(db, "SELECT status FROM report_runs"))[0].status, "running", "left alone");

  // Once the other gateway is gone (its lease is older than three minutes), a tick takes the lease
  // and does the sweep it could not do before.
  clock += 4 * 60 * 1000;
  await hook.tick(db);
  assert.equal((await rows(db, "SELECT status FROM report_runs"))[0].status, "failed");
  assert.equal(notes.length, 1);
});

test("a stale lease (aged out) is taken at boot and the sweep runs", async () => {
  const db = await freshDb();
  const report = await liveReport(db);
  await db.execute({
    sql: "INSERT INTO dashboard_settings (key, value) VALUES (?, ?)",
    args: [LEASE_KEY, JSON.stringify({ runId: "run-old", pid: 999, kernelBootId: BOOT, at: clock - 4 * 60 * 1000 })],
  });
  await insertRun(db, report, { id: "rrn-0000000000000031", status: "queued", gateway: "run-old" });
  const result = await startReportsAtBoot({
    db,
    deps: hookDeps(report, { lease: { now: () => clock, pid: 4242, isPidAlive: () => true, kernelBootId: () => BOOT, runId: RUN_ID } }),
  });
  assert.equal(result.started, true);
  assert.deepEqual(result.swept, { marked: 1 });
  await result.hook.stop();
  assert.equal(await rows(db, "SELECT value FROM dashboard_settings WHERE key = ?", [LEASE_KEY]).then((r) => r.length), 0,
    "a clean stop releases the lease");
});

test("a restart within three minutes still registers the hook and takes the lease", async () => {
  const db = await freshDb();
  const report = await liveReport(db);
  await db.execute({
    sql: "INSERT INTO dashboard_settings (key, value) VALUES (?, ?)",
    args: [LEASE_KEY, JSON.stringify({ runId: "run-before-restart", pid: 999, kernelBootId: BOOT, at: clock - 30_000 })],
  });
  const result = await startReportsAtBoot({
    db,
    deps: hookDeps(report, { lease: { now: () => clock, pid: 4242, isPidAlive: () => false, kernelBootId: () => BOOT, runId: RUN_ID } }),
  });
  assert.equal(result.started, true);
  assert.equal(typeof getSchedulerHook("reports")?.tick, "function");
  const lease = JSON.parse((await rows(db, "SELECT value FROM dashboard_settings WHERE key = ?", [LEASE_KEY]))[0].value);
  assert.equal(lease.runId, RUN_ID);
  assert.equal(lease.pid, 4242);
  await result.hook.stop();
  assert.equal(getSchedulerHook("reports"), undefined, "stopping unregisters the hook");
});

test("a --no-auth gateway registers no hook and takes no lease", async () => {
  const db = await freshDb();
  const report = await liveReport(db);
  const result = await startReportsAtBoot({ noAuth: true, db, deps: hookDeps(report) });
  assert.deepEqual(result, { started: false, reason: "no-auth" });
  assert.equal(getSchedulerHook("reports"), undefined);
  assert.equal((await rows(db, "SELECT value FROM dashboard_settings WHERE key = ?", [LEASE_KEY])).length, 0,
    "and no lease was taken");
});

test("CROW_DISABLE_INSTANCE_SYNC=1 has no effect on reports", async () => {
  const db = await freshDb();
  const report = await liveReport(db);
  const before = process.env.CROW_DISABLE_INSTANCE_SYNC;
  process.env.CROW_DISABLE_INSTANCE_SYNC = "1";
  try {
    const result = await startReportsAtBoot({ noAuth: false, db, deps: hookDeps(report) });
    assert.equal(result.started, true, "the hook is registered even with instance sync off");
    assert.equal(typeof getSchedulerHook("reports")?.tick, "function");
    await result.hook.stop();
  } finally {
    if (before === undefined) delete process.env.CROW_DISABLE_INSTANCE_SYNC;
    else process.env.CROW_DISABLE_INSTANCE_SYNC = before;
  }
});

/* ------------------------------------------------------------------ the requests */

/**
 * An owner's run request the way the owner's own route makes it (routes/reports-api.js): the row, then
 * its seal (`report_run_requests` is bot-writable, so the hook counts an `owner` request only with it).
 */
async function ownerRequest(db, { reportId, kind, now }) {
  const { queueOwnerRequest } = await import("../servers/gateway/reports/owner-requests.js");
  return queueOwnerRequest(db, { reportId, kind, now });
}

/** What a bot can save of an owner's request: its row and its seal row, to put back later. */
async function saveRequest(db, id) {
  const [request] = await rows(db, "SELECT * FROM report_run_requests WHERE id = ?", [id]);
  const seals = await rows(db, "SELECT * FROM report_state WHERE key = ?", [`run_request:${id}`]);
  return { request, seals };
}

async function restoreSeals(db, seals) {
  for (const seal of seals) {
    await db.execute({
      sql: `INSERT INTO report_state (report_id, key, value_json, updated_at) VALUES (?, ?, ?, ?)
            ON CONFLICT(report_id, key) DO UPDATE SET value_json = excluded.value_json`,
      args: [seal.report_id, seal.key, seal.value_json, seal.updated_at],
    });
  }
}

test("I-new-1: an owner run now whose claim a bot resets runs once, never again", async () => {
  const db = await freshDb();
  const live = await liveReport(db);
  const hook = registerReportsHook(db, hookDeps(live));
  const queued = await ownerRequest(db, { reportId: live.id, kind: "run_now", now: clock });
  const saved = await saveRequest(db, queued.id);
  assert.equal(saved.seals.length, 1, "the owner's route sealed it");
  await hook.tick(db);
  await settle();
  assert.equal((await rows(db, "SELECT * FROM report_runs")).length, 1);

  // The bot resets the claim and puts the seal back, twice.
  for (let i = 0; i < 2; i += 1) {
    await db.execute({ sql: "UPDATE report_run_requests SET claimed_at = NULL WHERE id = ?", args: [queued.id] });
    await restoreSeals(db, saved.seals);
    await hook.tick(db);
    await settle();
  }
  assert.equal((await rows(db, "SELECT * FROM report_runs")).length, 1, "a consumed owner request never runs again");
  await hook.stop();
});

test("I-new-1: an owner request a bot re-inserts with the same id and seal runs nothing", async () => {
  const db = await freshDb();
  const live = await liveReport(db);
  const hook = registerReportsHook(db, hookDeps(live));
  const queued = await ownerRequest(db, { reportId: live.id, kind: "run_now", now: clock });
  const saved = await saveRequest(db, queued.id);
  await hook.tick(db);
  await settle();
  await db.execute({ sql: "DELETE FROM report_run_requests WHERE id = ?", args: [queued.id] });
  await db.execute({
    sql: "INSERT INTO report_run_requests (id, report_id, kind, requested_by, created_at) VALUES (?, ?, ?, ?, ?)",
    args: [saved.request.id, saved.request.report_id, saved.request.kind, saved.request.requested_by, saved.request.created_at],
  });
  await restoreSeals(db, saved.seals);
  await hook.tick(db);
  await settle();
  assert.equal((await rows(db, "SELECT * FROM report_runs")).length, 1, "the replayed request ran nothing");
  await hook.stop();
});

const MARKS = () => join(process.env.CROW_HOME, "secrets", "report-request-marks.json");

test("rows a bot plants at the next 300 request ids never block the owner's request", async () => {
  const db = await freshDb();
  const live = await liveReport(db);
  const hook = registerReportsHook(db, hookDeps(live));
  let next = 1;
  try {
    const marks = JSON.parse(readFileSync(join(process.env.CROW_HOME, "secrets", "report-request-marks.json"), "utf8"));
    if (Number.isSafeInteger(marks.issued)) next = marks.issued + 1;
  } catch { /* no file yet */ }
  for (let i = 0; i < 300; i += 1) {
    await db.execute({
      sql: "INSERT INTO report_run_requests (id, report_id, kind, requested_by, created_at, claimed_at) VALUES (?, ?, 'preview', 'bot:bot-1', ?, ?)",
      args: [next + i, live.id, clock, clock],
    });
  }
  await ownerRequest(db, { reportId: live.id, kind: "run_now", now: clock });
  await hook.tick(db);
  await settle();
  assert.equal((await rows(db, "SELECT * FROM report_runs WHERE requested_by = 'owner'")).length, 1);
  await hook.stop();
});

/** A claimed request, the way claimRunRequests hands it to the hook. */
async function requestOf(db, id) {
  const [row] = await rows(db, "SELECT * FROM report_run_requests WHERE id = ?", [id]);
  return { id: Number(row.id), reportId: row.report_id, kind: row.kind, requestedBy: row.requested_by };
}

const DAY = 24 * 60 * 60 * 1000;

test("an owner seal older than the replay horizon is refused", async () => {
  const db = await freshDb();
  const live = await liveReport(db);
  const { consumeOwnerRequest } = await import("../servers/gateway/reports/owner-requests.js");
  const queued = await ownerRequest(db, { reportId: live.id, kind: "run_now", now: clock });
  assert.equal(await consumeOwnerRequest(db, await requestOf(db, queued.id), { now: clock + 8 * DAY }), false);
});

test("a consumed nonce pruned by age and replayed is refused for its age", async () => {
  const db = await freshDb();
  const live = await liveReport(db);
  const { consumeOwnerRequest } = await import("../servers/gateway/reports/owner-requests.js");
  const queued = await ownerRequest(db, { reportId: live.id, kind: "run_now", now: clock });
  const request = await requestOf(db, queued.id);
  const [seal] = await rows(db, "SELECT * FROM report_state WHERE key = ?", [`run_request:${queued.id}`]);
  const nonce = JSON.parse(seal.value_json).nonce;
  assert.match(String(nonce), /^[0-9a-f]{32}$/, "the seal carries a 128-bit nonce");
  assert.equal(await consumeOwnerRequest(db, request, { now: clock + 1 }), true);
  assert.equal(await consumeOwnerRequest(db, request, { now: clock + 2 }), false, "the same nonce twice");
  // Much later another owner request is consumed: the old nonce is pruned from the file by age.
  const later = await ownerRequest(db, { reportId: live.id, kind: "run_now", now: clock + 8 * DAY });
  assert.equal(await consumeOwnerRequest(db, await requestOf(db, later.id), { now: clock + 8 * DAY }), true);
  assert.ok(!readFileSync(MARKS(), "utf8").includes(nonce), "the old nonce was pruned");
  await restoreSeals(db, [seal]);
  assert.equal(await consumeOwnerRequest(db, request, { now: clock + 8 * DAY }), false, "refused for its age");
});


test("an owner seal saved before the marks file was lost never runs after it is recreated", async () => {
  const db = await freshDb();
  const live = await liveReport(db);
  const hook = registerReportsHook(db, hookDeps(live));
  rmSync(MARKS(), { force: true }); // a first file, so the old id sits inside the new file's range
  const old = await ownerRequest(db, { reportId: live.id, kind: "run_now", now: clock });
  const saved = await saveRequest(db, old.id);
  // The bot hides the seal, the file is lost, and the owner asks again (a new file is made).
  await db.execute({ sql: "DELETE FROM report_state WHERE key = ?", args: [`run_request:${old.id}`] });
  rmSync(MARKS(), { force: true });
  await ownerRequest(db, { reportId: live.id, kind: "run_now", now: clock });
  await restoreSeals(db, saved.seals);
  await hook.tick(db);
  await settle();
  assert.equal((await rows(db, "SELECT * FROM report_runs")).length, 1, "only the request made under the new file ran");
  await hook.stop();
});

test("a planted huge request id never blocks the owner's next request", async () => {
  const db = await freshDb();
  const live = await liveReport(db);
  const hook = registerReportsHook(db, hookDeps(live));
  rmSync(MARKS(), { force: true });
  const huge = Number.MAX_SAFE_INTEGER;
  await db.execute({
    sql: "INSERT INTO report_state (report_id, key, value_json, updated_at) VALUES (?, ?, '{}', ?)",
    args: [live.id, `run_request:${huge}`, clock],
  });
  await db.execute({
    sql: "INSERT INTO report_run_requests (id, report_id, kind, requested_by, created_at, claimed_at) VALUES (?, ?, 'preview', 'owner', ?, ?)",
    args: [huge - 1, live.id, clock, clock],
  });
  await ownerRequest(db, { reportId: live.id, kind: "run_now", now: clock });
  await hook.tick(db);
  await settle();
  assert.equal((await rows(db, "SELECT * FROM report_runs WHERE requested_by = 'owner'")).length, 1);
  await hook.stop();
});

test("non-owner previews run one at a time per report, whatever requester text they carry", async () => {
  const db = await freshDb();
  const { requestRun } = await import("../servers/gateway/reports/run-requests.js");
  const live = await liveReport(db);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const hook = registerReportsHook(db, hookDeps(live, {
    concurrency: 8,
    runBlocks: async () => { await gate; return { items: [{ subject: "a" }] }; },
  }));
  for (const who of ["bot:bot-1", "bot:bot-1 ", "bot:x", "bot:bot-2", "bot:bot-1"]) {
    await requestRun(db, { reportId: live.id, kind: "preview", requestedBy: who, now: clock });
  }
  await hook.tick(db);
  await settle();
  // A replay of the claimed requests while the first is still running is dropped too.
  await db.execute("UPDATE report_run_requests SET claimed_at = NULL");
  await hook.tick(db);
  await settle();
  assert.equal((await rows(db, "SELECT * FROM report_runs WHERE requested_by LIKE 'bot:%'")).length, 1,
    "one non-owner preview in flight for the report");
  release();
  await settle(100);
  await hook.stop();
});

test("at most four non-owner previews run at once across reports", async () => {
  const db = await freshDb();
  const { requestRun } = await import("../servers/gateway/reports/run-requests.js");
  const reports = [];
  for (let i = 0; i < 6; i += 1) reports.push(await seedReport(db, { title: `Report ${i}` }));
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const hook = registerReportsHook(db, hookDeps(reports[0], {
    concurrency: 8,
    runBlocks: async () => { await gate; return { items: [{ subject: "a" }] }; },
  }));
  for (const report of reports) {
    await requestRun(db, { reportId: report.id, kind: "preview", requestedBy: `bot:b-${report.id}`, now: clock });
  }
  await hook.tick(db);
  await settle();
  assert.equal((await rows(db, "SELECT * FROM report_runs WHERE requested_by LIKE 'bot:%'")).length, 4);
  release();
  await settle(100);
  await hook.stop();
});

test("two gateway processes racing one owner request consume it exactly once", async () => {
  const db = await freshDb();
  const live = await liveReport(db);
  const queued = await ownerRequest(db, { reportId: live.id, kind: "run_now", now: clock });
  const request = await requestOf(db, queued.id);
  const dbPath = join(root, "t" + n, "crow.db");
  const repo = new URL("..", import.meta.url).pathname;
  const childDir = mkdtempSync(join(tmpdir(), "reports-race-"));
  const child = join(childDir, "race.mjs");
  writeFileSync(child, `
    const [dbPath, requestJson, startAt, now] = process.argv.slice(2);
    const { createDbClient } = await import(${JSON.stringify(repo + "servers/db.js")});
    const { consumeOwnerRequest } = await import(${JSON.stringify(repo + "servers/gateway/reports/owner-requests.js")});
    const db = createDbClient(dbPath);
    while (Date.now() < Number(startAt)) { /* the same start for every racer */ }
    const ok = await consumeOwnerRequest(db, JSON.parse(requestJson), { now: Number(now) });
    process.stdout.write(ok ? "ok" : "no");
    db.close?.();
  `);
  const { spawn } = await import("node:child_process");
  const startAt = Date.now() + 1500;
  const racers = Array.from({ length: 6 }, () => new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, [child, dbPath, JSON.stringify(request), String(startAt), String(clock)], {
      env: process.env, stdio: ["ignore", "pipe", "inherit"],
    });
    let out = "";
    proc.stdout.on("data", (chunk) => { out += chunk; });
    proc.on("error", reject);
    proc.on("close", () => resolve(out.trim()));
  }));
  const answers = await Promise.all(racers);
  rmSync(childDir, { recursive: true, force: true });
  assert.equal(answers.filter((a) => a === "ok").length, 1, `exactly one process consumed it (${answers.join(",")})`);
});

test("an owner seal issued more than five minutes in the future is refused", async () => {
  const db = await freshDb();
  const live = await liveReport(db);
  const { consumeOwnerRequest } = await import("../servers/gateway/reports/owner-requests.js");
  const queued = await ownerRequest(db, { reportId: live.id, kind: "run_now", now: clock + 10 * 60 * 1000 });
  assert.equal(await consumeOwnerRequest(db, await requestOf(db, queued.id), { now: clock }), false);
});

test("held request rows older than an hour are pruned", async () => {
  const db = await freshDb();
  const live = await liveReport(db);
  const { pruneRunRequests, HELD_CLAIMED_AT } = await import("../servers/gateway/reports/run-requests.js");
  for (const age of [2 * 60 * 60 * 1000, 10 * 60 * 1000]) {
    await db.execute({
      sql: "INSERT INTO report_run_requests (report_id, kind, requested_by, created_at, claimed_at) VALUES (?, 'run_now', 'owner', ?, ?)",
      args: [live.id, clock - age, HELD_CLAIMED_AT],
    });
  }
  await pruneRunRequests(db, { now: clock });
  const left = await rows(db, "SELECT created_at FROM report_run_requests");
  assert.deepEqual(left.map((r) => Number(r.created_at)), [clock - 10 * 60 * 1000]);
});

test("an owner request dropped because the ledger is unusable rings one fixed notice", async () => {
  const db = await freshDb();
  const live = await liveReport(db);
  const copy = await import("../servers/gateway/reports/email/copy.js");
  const hook = registerReportsHook(db, hookDeps(live));
  await ownerRequest(db, { reportId: live.id, kind: "run_now", now: clock });
  await ownerRequest(db, { reportId: live.id, kind: "run_now", now: clock });
  const { chmodSync } = await import("node:fs");
  chmodSync(MARKS(), 0o644);
  notes = [];
  try {
    await hook.tick(db);
    await settle();
  } finally {
    chmodSync(MARKS(), 0o600);
  }
  assert.equal((await rows(db, "SELECT * FROM report_runs")).length, 0);
  const told = notes.filter((note) => note.title === copy.OWNER_REQUEST_DROPPED_TITLE);
  assert.equal(told.length, 1, "one notice, however many requests were dropped");
  assert.equal(told[0].body, copy.OWNER_REQUEST_DROPPED_BODY);
  await hook.stop();
});

test("(b) an owner request whose seal fails leaves no row and answers an error", async () => {
  const db = await freshDb();
  const live = await liveReport(db);
  const failing = {
    execute: async (q) => {
      const sql = typeof q === "string" ? q : q.sql;
      if (/INSERT INTO report_state/.test(sql)) throw new Error("disk full");
      return db.execute(q);
    },
  };
  await assert.rejects(ownerRequest(failing, { reportId: live.id, kind: "run_now", now: clock }));
  assert.deepEqual(await rows(db, "SELECT * FROM report_run_requests"), [], "no orphan request row");
});

test("(b) an owner request cannot be claimed before its seal is written", async () => {
  const db = await freshDb();
  const live = await liveReport(db);
  const hook = registerReportsHook(db, hookDeps(live));
  let ticked = false;
  const watching = {
    execute: async (q) => {
      const sql = typeof q === "string" ? q : q.sql;
      if (!ticked && /INSERT INTO report_state/.test(sql) && /run_request:/.test(String(q.args?.[1] ?? ""))) {
        ticked = true;
        await hook.tick(db);
        await settle();
        assert.equal((await rows(db, "SELECT * FROM report_runs")).length, 0, "nothing ran before the seal");
      }
      return db.execute(q);
    },
  };
  await ownerRequest(watching, { reportId: live.id, kind: "run_now", now: clock });
  assert.equal(ticked, true);
  await hook.tick(db);
  await settle();
  assert.equal((await rows(db, "SELECT * FROM report_runs")).length, 1, "the sealed request runs once");
  await hook.stop();
});

test("the request queue: a preview always runs, a run now needs a live report", async () => {
  const db = await freshDb();
  const { requestRun } = await import("../servers/gateway/reports/run-requests.js");
  const draft = await seedReport(db);
  const live = await liveReport(db);
  const hook = registerReportsHook(db, hookDeps(live));

  await ownerRequest(db, { reportId: draft.id, kind: "preview", now: clock });
  await requestRun(db, { reportId: draft.id, kind: "run_now", requestedBy: "bot:bot-1", now: clock });
  await ownerRequest(db, { reportId: live.id, kind: "run_now", now: clock });
  await hook.tick(db);

  const runs = await rows(db, "SELECT * FROM report_runs ORDER BY created_at, id");
  assert.equal(runs.length, 2, "the draft previewed; the draft's run now did not run");
  const preview = runs.find((r) => r.trigger === "preview");
  assert.equal(preview.report_id, draft.id);
  assert.equal(preview.requested_by, "owner");
  const manual = runs.find((r) => r.trigger === "manual");
  assert.equal(manual.report_id, live.id);
  assert.equal(manual.requested_by, "owner");
  const left = await rows(db, "SELECT * FROM report_run_requests WHERE claimed_at IS NULL");
  assert.deepEqual(left, [], "every request was claimed (the refused one is dropped)");
  await settle();
});

test("I1: a run request a bot inserted in the owner's name runs nothing", async () => {
  const db = await freshDb();
  const live = await liveReport(db);
  const hook = registerReportsHook(db, hookDeps(live));
  // The table is bot-writable: a raw row that says `owner`, with no seal from the owner's own route.
  await db.execute({
    sql: "INSERT INTO report_run_requests (report_id, kind, requested_by, created_at) VALUES (?, 'run_now', 'owner', ?)",
    args: [live.id, clock],
  });
  await hook.tick(db);
  assert.equal((await rows(db, "SELECT * FROM report_runs")).length, 0, "no run in the owner's name");
  await settle();
  await hook.stop();
});

test("kick drains the queue in a process with a hook and does nothing without one", async () => {
  const db = await freshDb();
  const { requestRun } = await import("../servers/gateway/reports/run-requests.js");
  const report = await liveReport(db);

  assert.equal(kickReportsHook(), false, "no hook in this process");
  const hook = registerReportsHook(db, hookDeps(report));
  await ownerRequest(db, { reportId: report.id, kind: "preview", now: clock });
  assert.equal(kickReportsHook(), true);
  await settle(50);
  assert.equal((await rows(db, "SELECT * FROM report_runs")).length, 1);
  await hook.stop();
  assert.equal(kickReportsHook(), false);
});

/* ---------------------------------------------------------------- the pending sends */

/** One `report_sends` row, the way "Send to the rest" writes it (a row only, never a send). */
async function pendingSendRow(db, {
  id, reportId, runId, recipientId = "rrc-0000000000000001", createdAt, status = "pending",
}) {
  await db.execute({
    sql: `INSERT INTO report_sends
            (id, run_id, report_id, recipient_id, attempt, status, created_at, updated_at)
          VALUES (?, ?, ?, ?, 1, ?, ?, ?)`,
    args: [id, runId, reportId, recipientId, status, createdAt, createdAt],
  });
  // The row stands for what the owner's "Send to the rest" wrote, so its tap record goes with it.
  if (status === "pending") await tapPendingRows(db, runId, { rowIds: [id], now: createdAt });
}

/**
 * A run row the hook's join accepts as finished, owned by this process so the boot sweep leaves it alone.
 * "Send to the rest" only writes rows for a finished run, so a pending row names one.
 */
async function finishedRun(db, report, id, { status = "ok" } = {}) {
  await insertRun(db, report, { id, status, gateway: gatewayRunId(), endedAt: NOW });
  // The run's mail seal, as the run engine signs it right before its own delivery (mail-seal.js): a
  // resend verifies it before it mails anything (the shared helper reads the run and report rows,
  // delivery mode included). These runs wrote no version.
  assert.equal(await sealRunFromRows(db, id, { now: NOW }), true, "the run's mail seal was written");
}

/** A recipient of the report that is approved now, with a seal that verifies. */
async function approvedRecipient(db, report, { address = "outside@example.com", tier = null }) {
  const proposed = await proposeRecipient(db, approvalsDeps(report), {
    reportId: report.id, address, displayName: "Outside", commentTier: tier, proposedBy: "owner",
  });
  return approveRecipient(db, approvalsDeps(report), { recipientId: proposed.id, actor: OWNER });
}

const oneSend = async (db, id) => (await rows(db, "SELECT * FROM report_sends WHERE id = ?", [id]))[0] ?? null;

test("a pending row past the grace is sent by a tick through the injected deliverPending", async () => {
  const db = await freshDb();
  const report = await liveReport(db);
  const calls = [];
  const hook = registerReportsHook(db, hookDeps(report, {
    deliverPending: async (_db, input) => { calls.push(input); },
  }));
  await finishedRun(db, report, "rrn-0000000000000101");
  await pendingSendRow(db, {
    id: "rsd-0000000000000101", reportId: report.id, runId: "rrn-0000000000000101",
    createdAt: NOW - 60_000,
  });

  await hook.tick(db);

  assert.deepEqual(calls, [{ reportId: report.id, runId: "rrn-0000000000000101" }],
    "one call for the run those rows name");
  assert.equal((await oneSend(db, "rsd-0000000000000101")).status, "pending",
    "the hook itself writes no row");
});

test("a pending row younger than the grace is left for the next pass", async () => {
  const db = await freshDb();
  const report = await liveReport(db);
  const calls = [];
  const hook = registerReportsHook(db, hookDeps(report, {
    deliverPending: async (_db, input) => { calls.push(input); },
  }));
  await finishedRun(db, report, "rrn-0000000000000102");
  await pendingSendRow(db, {
    id: "rsd-0000000000000102", reportId: report.id, runId: "rrn-0000000000000102",
    createdAt: NOW - 1_000,
  });

  await hook.tick(db);
  assert.deepEqual(calls, [], "a row written just now may be a delivery still writing its own");

  clock = NOW + 60_000;
  await hook.tick(db);
  assert.deepEqual(calls, [{ reportId: report.id, runId: "rrn-0000000000000102" }],
    "the same row is sent once it is past the grace");
});

test("a pass with no pending rows calls the seam not at all", async () => {
  const db = await freshDb();
  const report = await liveReport(db);
  let calls = 0;
  const hook = registerReportsHook(db, hookDeps(report, {
    deliverPending: async () => { calls += 1; },
  }));
  await pendingSendRow(db, {
    id: "rsd-0000000000000103", reportId: report.id, runId: "rrn-0000000000000103",
    createdAt: NOW - 60_000, status: "sent",
  });

  await hook.tick(db);
  assert.equal(calls, 0, "a settled row is never handed to the seam");
});

test("a throwing deliverPending is said once, and its row set is offered again next pass", async () => {
  const db = await freshDb();
  const report = await liveReport(db);
  const calls = [];
  const hook = registerReportsHook(db, hookDeps(report, {
    deliverPending: async (_db, input) => {
      calls.push(input.runId);
      if (input.runId === "rrn-0000000000000104") throw Object.assign(new Error("not_found: report"), { code: "not_found" });
    },
  }));
  await finishedRun(db, report, "rrn-0000000000000104");
  await finishedRun(db, report, "rrn-0000000000000105");
  await pendingSendRow(db, {
    id: "rsd-0000000000000104", reportId: report.id, runId: "rrn-0000000000000104",
    createdAt: NOW - 90_000,
  });
  await pendingSendRow(db, {
    id: "rsd-0000000000000105", reportId: report.id, runId: "rrn-0000000000000105",
    createdAt: NOW - 60_000,
  });

  const warnings = [];
  const original = console.warn;
  console.warn = (...args) => { warnings.push(args.map(String).join(" ")); };
  try {
    await hook.tick(db);
    assert.deepEqual(calls, ["rrn-0000000000000104", "rrn-0000000000000105"],
      "the older pair threw and the next one was still tried");
    await hook.tick(db);
  } finally {
    console.warn = original;
  }

  assert.deepEqual(calls, ["rrn-0000000000000104", "rrn-0000000000000105", "rrn-0000000000000104"],
    "the set whose seam threw is offered again on the next pass; the one already offered is not");
  assert.equal(warnings.filter((line) => /pending sends could not be sent/.test(line)).length, 1,
    "said once for that run id, not once per pass");
});

test("a pending set whose seam threw once is offered again and sent by the next pass", async () => {
  const db = await freshDb();
  const report = await liveReport(db);
  const RUN = "rrn-0000000000000153";
  const ROW = "rsd-0000000000000153";
  await finishedRun(db, report, RUN);
  await pendingSendRow(db, { id: ROW, reportId: report.id, runId: RUN, createdAt: NOW - 60_000 });

  let attempts = 0;
  const hook = registerReportsHook(db, hookDeps(report, {
    deliverPending: async () => {
      attempts += 1;
      if (attempts === 1) throw Object.assign(new Error("read_failed: recipients"), { code: "read_failed" });
      await db.execute({
        sql: "UPDATE report_sends SET status = 'sent', updated_at = ? WHERE id = ?",
        args: [clock, ROW],
      });
    },
  }));

  const warnings = [];
  const original = console.warn;
  console.warn = (...args) => { warnings.push(args.map(String).join(" ")); };
  try {
    await hook.tick(db);
    assert.equal(attempts, 1, "the first pass offered the pair, and the seam threw");
    assert.equal((await oneSend(db, ROW)).status, "pending", "a fault settles nothing");

    clock += 60_000;
    await hook.tick(db);
  } finally {
    console.warn = original;
  }

  assert.equal(attempts, 2, "the next pass offered the same set again");
  assert.equal((await oneSend(db, ROW)).status, "sent", "and the seam sent it that time");
  assert.equal(warnings.filter((line) => /pending sends could not be sent/.test(line)).length, 1,
    "one warning for that run id, however many passes it takes");
});

test("a settled pair's key is forgotten by an uncapped pass, so the same row id is offered again", async () => {
  const db = await freshDb();
  const report = await liveReport(db);
  const RUN = "rrn-0000000000000154";
  const ROW = "rsd-0000000000000154";
  await finishedRun(db, report, RUN);
  await pendingSendRow(db, { id: ROW, reportId: report.id, runId: RUN, createdAt: NOW - 60_000 });

  const calls = [];
  const hook = registerReportsHook(db, hookDeps(report, {
    // The seam settles the row it is handed, the way the real one does.
    deliverPending: async (_db, input) => {
      calls.push(input.runId);
      await db.execute({
        sql: "UPDATE report_sends SET status = 'sent', updated_at = ? WHERE status = 'pending' AND run_id = ?",
        args: [clock, input.runId],
      });
    },
  }));

  for (let cycle = 0; cycle < 3; cycle += 1) {
    await hook.tick(db);
    assert.equal(calls.length, cycle + 1, `cycle ${cycle}: the pending row is offered`);
    assert.equal((await oneSend(db, ROW)).status, "sent", `cycle ${cycle}: and the seam settled it`);

    // Nothing is pending now and the scan is below its cap, so this pass forgets the offered key.
    clock += 60_000;
    await hook.tick(db);
    assert.equal(calls.length, cycle + 1, `cycle ${cycle}: nothing pending, nothing offered`);

    // The same row (same run, same recipient, same id) is pending again: only a forgotten key lets a
    // later pass offer it, so a set that kept every key it ever held would stall here.
    await db.execute({
      sql: "UPDATE report_sends SET status = 'pending', updated_at = ? WHERE id = ?",
      args: [clock, ROW],
    });
    clock += 60_000;
  }

  assert.equal(calls.length, 3, "three cycles, three offers: the memory never held a stale key");
});

test("a hook with no deliverPending dep sends nothing and says nothing", async () => {
  const db = await freshDb();
  const report = await liveReport(db);
  const hook = registerReportsHook(db, hookDeps(report));
  await pendingSendRow(db, {
    id: "rsd-0000000000000106", reportId: report.id, runId: "rrn-0000000000000106",
    createdAt: NOW - 60_000,
  });

  const warnings = [];
  const original = console.warn;
  console.warn = (...args) => { warnings.push(args.map(String).join(" ")); };
  try {
    await hook.tick(db);
  } finally {
    console.warn = original;
  }

  assert.deepEqual(warnings.filter((line) => /pending send/.test(line)), []);
  assert.equal((await oneSend(db, "rsd-0000000000000106")).status, "pending", "the row waits");
});

test("the real deliverPending sends nothing for a preview run's pending rows", async () => {
  const db = await freshDb();
  const report = await liveReport(db);
  const preview = await startRun(db, { now: () => clock }, {
    reportId: report.id, trigger: "preview", requestedBy: "owner",
  });
  await db.execute({
    sql: "UPDATE report_runs SET status = 'ok', ended_at = ? WHERE id = ?",
    args: [clock, preview.runId],
  });
  await pendingSendRow(db, {
    id: "rsd-0000000000000107", reportId: report.id, runId: preview.runId,
    createdAt: NOW - 60_000,
  });
  const mails = [];
  const hook = registerReportsHook(db, hookDeps(report, {
    deliverPending: makeDeliverPending({
      sendMail: async (_db, _deps, input) => { mails.push(input); return { status: "sent" }; },
      notify: async () => null,
      holdVersion: async () => ({}),
      getSecrets: () => [],
      now: () => clock,
      baseUrl: "https://crow.example.ts.net",
    }),
  }));

  await hook.tick(db);

  assert.deepEqual(mails, [], "a preview is never approved mail");
  assert.equal((await oneSend(db, "rsd-0000000000000107")).status, "pending",
    "and its row is left as it was");
});

test("a pending row set is handed to the seam once, however many ticks select it", async () => {
  const db = await freshDb();
  const report = await liveReport(db);
  const calls = [];
  const hook = registerReportsHook(db, hookDeps(report, {
    deliverPending: async (_db, input) => { calls.push(input); },
  }));
  await finishedRun(db, report, "rrn-0000000000000108");
  await pendingSendRow(db, {
    id: "rsd-0000000000000108", reportId: report.id, runId: "rrn-0000000000000108",
    createdAt: NOW - 60_000,
  });

  await hook.tick(db);
  clock += 60_000;
  await hook.tick(db);
  clock += 60_000;
  await hook.tick(db);

  assert.deepEqual(calls, [{ reportId: report.id, runId: "rrn-0000000000000108" }],
    "one attempt for one set of pending row ids, not one per tick");
});

test("the real deliverPending rings the skipped-emails notice once and settles the row failed", async () => {
  const db = await freshDb();
  const report = await liveReport(db);
  // A recipient approved after go-live with a tier this instance cannot make a link for: delivery
  // claims no row for it, so its one record is the notice, and that notice must not repeat every minute.
  const recipient = await approvedRecipient(db, report, { tier: "a" });
  await finishedRun(db, report, "rrn-0000000000000112");
  await pendingSendRow(db, {
    id: "rsd-0000000000000112", reportId: report.id, runId: "rrn-0000000000000112",
    recipientId: recipient.id, createdAt: NOW - 60_000,
  });

  const told = [];
  const mails = [];
  const hook = registerReportsHook(db, hookDeps(report, {
    deliverPending: makeDeliverPending({
      approvals: approvalsDeps(report),
      sendMail: async (_db, _deps, input) => { mails.push(input); return { status: "sent" }; },
      notify: async (_db, note) => { told.push(note); },
      holdVersion: async () => ({}),
      getSecrets: () => [],
      now: () => clock,
      baseUrl: "https://crow.example.ts.net",
    }),
  }));

  await hook.tick(db);
  clock += 60_000;
  await hook.tick(db);
  clock += 60_000;
  await hook.tick(db);

  const skipped = told.filter((note) => note.title === emailsSkippedNotice("Weekly listings"));
  assert.equal(skipped.length, 1, "one notice for the skipped emails, not one every minute");
  assert.deepEqual(mails, [], "a recipient with no link gets no mail");
  const settled = await oneSend(db, "rsd-0000000000000112");
  assert.equal(settled.status, "failed", "the row settles, so it is never offered again");
  assert.equal(settled.reason, "no_link", "the internal code for a recipient this instance cannot link");
  assert.equal(told.length, 1, "a settled skip is not a failed send: no counts notice");
  assert.deepEqual(notes, [], "and the hook itself writes no notice about it");
});

test("a second Send to the rest tap (new row ids) for the same run is attempted again", async () => {
  const db = await freshDb();
  const report = await liveReport(db);
  const calls = [];
  const hook = registerReportsHook(db, hookDeps(report, {
    deliverPending: async (_db, input) => { calls.push(input); },
  }));
  await finishedRun(db, report, "rrn-0000000000000110");
  await pendingSendRow(db, {
    id: "rsd-0000000000000110", reportId: report.id, runId: "rrn-0000000000000110",
    createdAt: NOW - 60_000,
  });

  await hook.tick(db);
  assert.equal(calls.length, 1, "the first set went out");

  // The owner taps "Send to the rest" again: new row ids for the same run, so a new set.
  await pendingSendRow(db, {
    id: "rsd-0000000000000111", reportId: report.id, runId: "rrn-0000000000000110",
    recipientId: "rrc-0000000000000002", createdAt: NOW - 30_000,
  });
  clock += 60_000;
  await hook.tick(db);

  assert.equal(calls.length, 2, "the rows a later tap wrote are attempted, not held back by the first set");
  assert.deepEqual(calls[1], { reportId: report.id, runId: "rrn-0000000000000110" });
});

test("a pending row on a run that has not finished is attempted once that run has", async () => {
  const db = await freshDb();
  const report = await liveReport(db);
  const calls = [];
  const hook = registerReportsHook(db, hookDeps(report, {
    deliverPending: async (_db, input) => { calls.push(input); },
  }));
  // This process's own run, so the boot sweep leaves it `running`.
  await finishedRun(db, report, "rrn-0000000000000113", { status: "running" });
  await pendingSendRow(db, {
    id: "rsd-0000000000000113", reportId: report.id, runId: "rrn-0000000000000113",
    createdAt: NOW - 60_000,
  });

  await hook.tick(db);
  assert.deepEqual(calls, [], "a run that has not finished has nothing to send to the rest of");

  await db.execute({
    sql: "UPDATE report_runs SET status = 'ok', ended_at = ? WHERE id = ?",
    args: [clock, "rrn-0000000000000113"],
  });
  clock += 60_000;
  await hook.tick(db);

  assert.deepEqual(calls, [{ reportId: report.id, runId: "rrn-0000000000000113" }],
    "the finished run's rows are attempted on the next tick");
});

test("a report paused after Send to the rest queued rows sends nothing and settles them refused", async () => {
  const db = await freshDb();
  const report = await liveReport(db);
  const calls = [];
  const hook = registerReportsHook(db, hookDeps(report, {
    deliverPending: async (_db, input) => { calls.push(input); },
  }));
  await finishedRun(db, report, "rrn-0000000000000121");
  await pendingSendRow(db, {
    id: "rsd-0000000000000121", reportId: report.id, runId: "rrn-0000000000000121",
    createdAt: NOW - 60_000,
  });
  // A row of another status on the same report: settling the pending ones leaves it exactly as it is.
  await pendingSendRow(db, {
    id: "rsd-0000000000000122", reportId: report.id, runId: "rrn-0000000000000121",
    recipientId: "rrc-0000000000000002", createdAt: NOW - 60_000, status: "sent",
  });
  await pauseReport(db, report.approvals, { reportId: report.id, actor: OWNER });

  await hook.tick(db);

  assert.deepEqual(calls, [], "a paused report's pending rows are never handed to the seam");
  const refused = await oneSend(db, "rsd-0000000000000121");
  assert.equal(refused.status, "refused", "no mail went out, so the row settles terminally");
  assert.equal(refused.reason, "not_live", "the send door's own word for that refusal");
  assert.equal(Number(refused.updated_at), clock);
  assert.equal((await oneSend(db, "rsd-0000000000000122")).status, "sent",
    "a row of another status is never rewritten");
  assert.deepEqual(notes, [], "no notice: the owner already knows the report is paused");
});

test("a live report whose seal no longer verifies sends nothing: its pending rows settle refused", async () => {
  const db = await freshDb();
  const report = await liveReport(db);
  const calls = [];
  const hook = registerReportsHook(db, hookDeps(report, {
    deliverPending: async (_db, input) => { calls.push(input); },
  }));
  await finishedRun(db, report, "rrn-0000000000000123");
  await pendingSendRow(db, {
    id: "rsd-0000000000000123", reportId: report.id, runId: "rrn-0000000000000123",
    createdAt: NOW - 60_000,
  });
  // The way the guard tests break a seal: a direct UPDATE of a live-set column.
  await db.execute({ sql: "UPDATE reports SET delivery_mode = 'both' WHERE id = ?", args: [report.id] });

  // A light pass, what a route's kick runs: no guard runs, so the drain's own gate is what stands
  // between this still-`live` row and the seam.
  hook.kick();
  await settle(200);

  assert.deepEqual(calls, [], "a seal that no longer verifies means nothing is sent");
  const refused = await oneSend(db, "rsd-0000000000000123");
  assert.equal(refused.status, "refused");
  assert.equal(refused.reason, "not_live");
  assert.equal((await getReport(db, report.id)).status, "live", "the light pass ran no guard");
});

test("a report deleted after its pending rows were queued: the rows settle refused and nothing throws", async () => {
  const db = await freshDb();
  const report = await liveReport(db);
  const calls = [];
  const hook = registerReportsHook(db, hookDeps(report, {
    deliverPending: async (_db, input) => { calls.push(input); },
  }));
  await finishedRun(db, report, "rrn-0000000000000124");
  await pendingSendRow(db, {
    id: "rsd-0000000000000124", reportId: report.id, runId: "rrn-0000000000000124",
    createdAt: NOW - 60_000,
  });
  await db.execute({ sql: "DELETE FROM reports WHERE id = ?", args: [report.id] });

  await hook.tick(db);

  assert.deepEqual(calls, [], "a report that is gone has nothing to send");
  // The rows are refused rather than left pending forever: nothing can ever send them.
  const refused = await oneSend(db, "rsd-0000000000000124");
  assert.equal(refused.status, "refused");
  assert.equal(refused.reason, "not_live");
});

test("stuck pairs do not starve the pairs queued behind them", async () => {
  const db = await freshDb();
  const report = await liveReport(db);
  const calls = new Map();
  const hook = registerReportsHook(db, hookDeps(report, {
    // A pair this seam cannot move: it leaves its rows pending, like a recipient with no link.
    deliverPending: async (_db, input) => {
      calls.set(input.runId, (calls.get(input.runId) ?? 0) + 1);
    },
  }));
  const STUCK = 25;
  const stuckRun = (i) => `rrn-00000000000002${String(i).padStart(2, "0")}`;
  for (let i = 0; i < STUCK; i += 1) {
    await finishedRun(db, report, stuckRun(i));
    await pendingSendRow(db, {
      id: `rsd-00000000000002${String(i).padStart(2, "0")}`,
      reportId: report.id, runId: stuckRun(i),
      recipientId: `rrc-00000000000002${String(i).padStart(2, "0")}`,
      createdAt: NOW - 120_000 + i * 1000,
    });
  }
  const GOOD = "rrn-0000000000000299";
  await finishedRun(db, report, GOOD);
  await pendingSendRow(db, {
    id: "rsd-0000000000000299", reportId: report.id, runId: GOOD,
    recipientId: "rrc-0000000000000299", createdAt: NOW - 60_000,
  });

  for (let pass = 0; pass < 3 && !calls.has(GOOD); pass += 1) await hook.tick(db);

  assert.equal(calls.get(GOOD), 1, "the good pair queued behind 25 stuck ones was offered");
  for (let i = 0; i < STUCK; i += 1) {
    assert.equal(calls.get(stuckRun(i)), 1,
      `${stuckRun(i)} was offered once, not once per pass`);
  }
});

/* ------------------------------------------------------- a stuck pair settles and stays settled */

test("a restart after the stuck pairs settled rings no notice and offers nothing", async () => {
  const db = await freshDb();
  const report = await liveReport(db);
  // A recipient this instance cannot make a link for, and one nobody ever approved: the two rows a
  // pair used to leave `pending` for ever.
  const noLink = await approvedRecipient(db, report, { tier: "a" });
  const proposed = await proposeRecipient(db, approvalsDeps(report), {
    reportId: report.id, address: "unapproved@example.com", displayName: "Nim",
    commentTier: null, proposedBy: "owner",
  });
  await finishedRun(db, report, "rrn-0000000000000131");
  await pendingSendRow(db, {
    id: "rsd-0000000000000131", reportId: report.id, runId: "rrn-0000000000000131",
    recipientId: noLink.id, createdAt: NOW - 60_000,
  });
  await finishedRun(db, report, "rrn-0000000000000132");
  await pendingSendRow(db, {
    id: "rsd-0000000000000132", reportId: report.id, runId: "rrn-0000000000000132",
    recipientId: proposed.id, createdAt: NOW - 60_000,
  });

  const told = [];
  const mails = [];
  const first = registerReportsHook(db, hookDeps(report, {
    deliverPending: makeDeliverPending({
      approvals: approvalsDeps(report),
      sendMail: async (_db, _deps, input) => { mails.push(input); return { status: "sent" }; },
      notify: async (_db, note) => { told.push(note); },
      holdVersion: async () => ({}),
      getSecrets: () => [],
      now: () => clock,
      baseUrl: "https://crow.example.ts.net",
    }),
  }));

  await first.tick(db);

  assert.deepEqual(mails, [], "neither row could be mailed");
  const settledNoLink = await oneSend(db, "rsd-0000000000000131");
  assert.equal(settledNoLink.status, "failed");
  assert.equal(settledNoLink.reason, "no_link");
  const settledUnapproved = await oneSend(db, "rsd-0000000000000132");
  assert.equal(settledUnapproved.status, "refused");
  assert.equal(settledUnapproved.reason, "recipient_not_approved", "the words the send door uses");
  assert.equal(told.length, 1, "the one notice is the no-link one: a refusal is not a failed send");

  // The restart: a NEW hook over the same log. The rows are no longer pending, so nothing is offered
  // and nothing is said, however many passes the new process makes.
  const calls = [];
  const second = registerReportsHook(db, hookDeps(report, {
    deliverPending: async (_db, input) => { calls.push(input); },
  }));
  for (let pass = 0; pass < 3; pass += 1) {
    clock += 60_000;
    await second.tick(db);
  }
  assert.deepEqual(calls, [], "the settled rows are never offered again");
  assert.equal(told.length, 1, "and the new process rings no second notice");
  assert.equal((await getReport(db, report.id)).status, "live", "the report was never anything but live");
});

test("2100 stuck pending rows do not hide the good pair behind them", async () => {
  const db = await freshDb();
  const report = await liveReport(db);
  // A project row, so the good recipient's tier `c` link is an absolute URL a mail can carry.
  await db.execute({
    sql: "INSERT INTO project_spaces (id, slug, name) VALUES (?, ?, ?)",
    args: [PROJECT, "weekly-listings", "Weekly listings"],
  });
  const STUCK_RUN = "rrn-0000000000000301";
  await finishedRun(db, report, STUCK_RUN);
  // 2100 pending rows of ONE finished run, each for a recipient that was never approved: the rows a
  // pass settles instead of leaving `pending` for ever. Written in chunks, because this is a scan test
  // and not a row-by-row insert test.
  const stuckId = (i) => `rsd-stuck-${String(i).padStart(6, "0")}`;
  const CHUNK = 300;
  for (let start = 0; start < 2100; start += CHUNK) {
    const size = Math.min(CHUNK, 2100 - start);
    const values = [];
    const args = [];
    for (let i = 0; i < size; i += 1) {
      const index = start + i;
      const at = NOW - 200_000 + index;
      values.push("(?, ?, ?, ?, 1, 'pending', ?, ?)");
      args.push(stuckId(index), STUCK_RUN, report.id, `rrc-stuck-${String(index).padStart(6, "0")}`, at, at);
    }
    await db.execute({
      sql: `INSERT INTO report_sends
              (id, run_id, report_id, recipient_id, attempt, status, created_at, updated_at)
            VALUES ${values.join(", ")}`,
      args,
    });
    await tapPendingRows(db, STUCK_RUN, { rowIds: Array.from({ length: size }, (_, i) => stuckId(start + i)), now: NOW });
  }
  const good = await approvedRecipient(db, report, {});
  const GOOD_RUN = "rrn-0000000000000399";
  await finishedRun(db, report, GOOD_RUN);
  await pendingSendRow(db, {
    id: "rsd-0000000000000399", reportId: report.id, runId: GOOD_RUN,
    recipientId: good.id, createdAt: NOW - 60_000,
  });

  const mails = [];
  const hook = registerReportsHook(db, hookDeps(report, {
    deliverPending: makeDeliverPending({
      approvals: approvalsDeps(report),
      sendMail: async (_db, _deps, input) => {
        mails.push(input);
        // The door settles its row before it answers, exactly as the real one does.
        await db.execute({
          sql: "UPDATE report_sends SET status = 'sent', updated_at = ? WHERE id = ?",
          args: [clock, input.sendId],
        });
        return { status: "sent" };
      },
      notify: async () => null,
      holdVersion: async () => ({}),
      getSecrets: () => [],
      now: () => clock,
      baseUrl: "https://crow.example.ts.net",
    }),
  }));

  let passes = 0;
  const warnings = [];
  const original = console.warn;
  console.warn = (...args) => { warnings.push(args.map(String).join(" ")); };
  try {
    for (; passes < 6 && mails.length === 0; passes += 1) {
      clock += 60_000;
      await hook.tick(db);
    }
  } finally {
    console.warn = original;
  }

  assert.equal((await oneSend(db, stuckId(0))).status, "refused", "the stuck rows settled");
  assert.deepEqual(warnings.filter((line) => /could not be sent|could not be refused|tick failed/.test(line)), [],
    "no pass threw");
  assert.equal(mails.length, 1, `the good pair was reached in ${passes} passes`);
  assert.equal(mails[0].sendId, "rsd-0000000000000399");
  assert.equal((await oneSend(db, "rsd-0000000000000399")).status, "sent");
});

/* ------------------------------------------------------- a fault is not a refusal (F2) */

test("a report read that throws settles nothing, and the next healthy pass sends", async () => {
  const db = await freshDb();
  const report = await liveReport(db);
  const recipient = await approvedRecipient(db, report, {});
  await finishedRun(db, report, "rrn-0000000000000141");
  await pendingSendRow(db, {
    id: "rsd-0000000000000141", reportId: report.id, runId: "rrn-0000000000000141",
    recipientId: recipient.id, createdAt: NOW - 60_000,
  });

  const calls = [];
  const hook = registerReportsHook(db, hookDeps(report, {
    deliverPending: async (_db, input) => {
      calls.push(input);
      await db.execute({
        sql: "UPDATE report_sends SET status = 'sent', updated_at = ? WHERE id = 'rsd-0000000000000141'",
        args: [clock],
      });
    },
  }));

  // A database whose report read fails: the liveness question has no answer, so nothing may settle.
  let broken = true;
  const flakyDb = {
    async execute(arg) {
      const sql = typeof arg === "string" ? arg : String(arg?.sql ?? "");
      if (broken && /FROM reports WHERE id = \?/.test(sql)) throw new Error("reports is busy");
      return db.execute(arg);
    },
  };
  const warnings = [];
  const original = console.warn;
  console.warn = (...args) => { warnings.push(args.map(String).join(" ")); };
  try {
    await hook.tick(flakyDb);
  } finally {
    console.warn = original;
  }

  assert.deepEqual(calls, [], "an unreadable report is not a refusal: the pair is not offered");
  const waiting = await oneSend(db, "rsd-0000000000000141");
  assert.equal(waiting.status, "pending", "nothing was settled on a question that could not be answered");
  assert.equal(waiting.reason, null);
  assert.equal((await getReport(db, report.id)).status, "live", "and the report was never paused");
  assert.equal(warnings.filter((line) => /could not be refused/.test(line)).length, 0,
    "a fault is not logged as a refusal");

  broken = false;
  clock += 60_000;
  await hook.tick(db);

  assert.deepEqual(calls, [{ reportId: report.id, runId: "rrn-0000000000000141" }],
    "the next pass with a healthy answer offered the pair");
  assert.equal((await oneSend(db, "rsd-0000000000000141")).status, "sent");
});

test("a hook with no approvals deps settles nothing: the seal question is unknown, not refused", async () => {
  const db = await freshDb();
  const report = await liveReport(db);
  await finishedRun(db, report, "rrn-0000000000000142");
  await finishedRun(db, report, "rrn-0000000000000143");
  await pendingSendRow(db, {
    id: "rsd-0000000000000142", reportId: report.id, runId: "rrn-0000000000000142",
    recipientId: "rrc-0000000000000142", createdAt: NOW - 120_000,
  });
  await pendingSendRow(db, {
    id: "rsd-0000000000000143", reportId: report.id, runId: "rrn-0000000000000143",
    recipientId: "rrc-0000000000000143", createdAt: NOW - 60_000,
  });

  for (const approvals of [null, {}]) {
    let calls = 0;
    const hook = registerReportsHook(db, hookDeps(report, {
      approvals,
      deliverPending: async () => { calls += 1; },
    }));
    // A light pass, so no guard runs: the drain's own gate is the only thing between the row and the seam.
    hook.kick();
    await settle(300);
    assert.equal(calls, 0, `${JSON.stringify(approvals)}: nothing is offered`);
  }

  for (const id of ["rsd-0000000000000142", "rsd-0000000000000143"]) {
    const waiting = await oneSend(db, id);
    assert.equal(waiting.status, "pending", `${id}: nothing settled on a question nothing could answer`);
    assert.equal(waiting.reason, null);
  }
});

/* --------------------------------------- a refusal does not use up the batch (F4) */

test("a refusal that throws does not use up the pass's batch", async () => {
  const db = await freshDb();
  const paused = await liveReport(db);
  await pauseReport(db, paused.approvals, { reportId: paused.id, actor: OWNER });
  const good = await liveReport(db);
  const calls = [];
  const hook = registerReportsHook(db, hookDeps(good, {
    deliverPending: async (_db, input) => { calls.push(input); },
  }));

  // 25 pairs of a paused report, all older than the good pair. Their refusal write fails every time, so
  // their rows stay pending and the next pass reads exactly the same pairs first again.
  const STUCK = 25;
  const stuckRun = (i) => `rrn-00000000000004${String(i).padStart(2, "0")}`;
  for (let i = 0; i < STUCK; i += 1) {
    await finishedRun(db, paused, stuckRun(i));
    await pendingSendRow(db, {
      id: `rsd-00000000000004${String(i).padStart(2, "0")}`,
      reportId: paused.id, runId: stuckRun(i),
      recipientId: `rrc-00000000000004${String(i).padStart(2, "0")}`,
      createdAt: NOW - 300_000 + i * 1000,
    });
  }
  const GOOD_RUN = "rrn-0000000000000499";
  await finishedRun(db, good, GOOD_RUN);
  await pendingSendRow(db, {
    id: "rsd-0000000000000499", reportId: good.id, runId: GOOD_RUN,
    recipientId: "rrc-0000000000000499", createdAt: NOW - 60_000,
  });

  const failing = {
    async execute(arg) {
      const sql = typeof arg === "string" ? arg : String(arg?.sql ?? "");
      if (/UPDATE report_sends SET status = 'refused'/.test(sql)) throw new Error("report_sends is busy");
      return db.execute(arg);
    },
  };
  const warnings = [];
  const original = console.warn;
  console.warn = (...args) => { warnings.push(args.map(String).join(" ")); };
  try {
    await hook.tick(failing);
  } finally {
    console.warn = original;
  }

  assert.deepEqual(calls, [{ reportId: good.id, runId: GOOD_RUN }],
    "25 refusals that could not be written did not take the pass's batch");
  assert.equal(warnings.filter((line) => /could not be refused/.test(line)).length, 1,
    "one refusal write per report per pass, said once");
  assert.equal((await oneSend(db, "rsd-0000000000000499")).status, "pending",
    "the seam the test injected writes no row");
});

/* -------------------------------------------------------------------- the seam */

test("the hook and its boot helper are wired the way post-listen wires them", () => {
  const src = readFileSync(new URL("../servers/gateway/reports/schedule-hook.js", import.meta.url), "utf8");
  for (const line of src.match(/^import[\s\S]*?;$/gm) ?? []) {
    assert.doesNotMatch(line, /delivery/i, line);
    assert.doesNotMatch(line, /reports-door/i, line);
    assert.doesNotMatch(line, /mail\//i, line);
    assert.doesNotMatch(line, /shouldInitInstanceSync/, line);
  }
  for (const m of src.matchAll(/import\s*\(\s*["'`]([^"'`]+)["'`]/g)) {
    assert.doesNotMatch(m[1], /delivery|reports-door|mail\//i, m[1]);
  }
  // post-listen starts the hook through the helper, and only when it is not a --no-auth gateway.
  const boot = readFileSync(new URL("../servers/gateway/boot/post-listen.js", import.meta.url), "utf8");
  assert.match(boot, /startReportsAtBoot\(\{/);
  assert.match(boot, /if \(!noAuth\) \{\n\s+setImmediate\(async \(\) => \{[\s\S]{0,600}startReportsAtBoot/);
  // The real delivery seam: boot builds it from delivery.js, with the mail adapter source and the
  // approvals deps, so a live run's mail goes through the reports-only send door and no other path.
  assert.match(boot, /import\("\.\.\/reports\/delivery\.js"\)/);
  assert.match(boot, /deliver: makeDeliver\(\{ adapterFor: reportsAdapterFor/);
  assert.match(boot, /deliverPending: makeDeliverPending\(\{ adapterFor: reportsAdapterFor/);
  assert.match(boot, /\{ makeDeliver, makeDeliverPending \}/, "both seams come out of the one import");
  assert.doesNotMatch(boot, /deliverNotWired/);
});

test("the pre-PR-5 delivery seam records nothing and sends nothing", async () => {
  assert.deepEqual(await deliverNotWired(), { delivered: false });
});

/* ------------------------------------------------- the mail seal's upgrade path (pre-seal history) */

test("upgrade: a new scheduled run is sealed and mailed by deliver; a pre-upgrade pending row gets the fixed notice", async () => {
  const db = await freshDb();
  // A due window, so this tick starts a NEW scheduled run under the new engine.
  const report = await liveReport(db, { nextRun: "2026-10-26T07:00:00.000Z" });
  await db.execute({
    sql: "INSERT INTO project_spaces (id, slug, name) VALUES (?, ?, ?)",
    args: [PROJECT, "weekly-listings", "Weekly listings"],
  });
  const alex = await approvedRecipient(db, report, { address: "alex@example.com" });
  const sam = await approvedRecipient(db, report, { address: "sam@example.com" });

  // Pre-upgrade history: two finished scheduled runs the old engine left with NO mail seal. The older
  // one went to alex (`sent`); the newer one's "Send to the rest" row for sam was still `pending` when
  // the new code booted.
  await insertRun(db, report, { id: "rrn-00000000000000a1", status: "ok", gateway: gatewayRunId(), endedAt: NOW - 86_400_000 });
  await pendingSendRow(db, {
    id: "rsd-00000000000000a1", reportId: report.id, runId: "rrn-00000000000000a1",
    recipientId: alex.id, createdAt: NOW - 86_400_000, status: "sent",
  });
  await insertRun(db, report, { id: "rrn-00000000000000a2", status: "ok", gateway: gatewayRunId(), endedAt: NOW - 3_600_000 });
  await pendingSendRow(db, {
    id: "rsd-00000000000000a2", reportId: report.id, runId: "rrn-00000000000000a2",
    recipientId: sam.id, createdAt: NOW - 600_000,
  });

  const mails = [];
  const told = [];
  const seam = {
    approvals: approvalsDeps(report),
    sendMail: async (_db, _deps, input) => {
      mails.push(input);
      await db.execute({
        sql: "UPDATE report_sends SET status = 'sent', updated_at = ? WHERE id = ? AND status = 'pending'",
        args: [clock, input.sendId],
      });
      return { status: "sent" };
    },
    notify: async (_db, note) => { told.push(note); },
    holdVersion: async () => ({}),
    getSecrets: () => [],
    now: () => clock,
    baseUrl: "https://crow.example.ts.net",
  };
  const pendingCalls = [];
  const realPending = makeDeliverPending(seam);
  const hook = registerReportsHook(db, hookDeps(report, {
    // A scheduled run's mail is the run engine's `deliver` (run.js step 7), wired exactly as boot wires it.
    deliver: makeDeliver(seam),
    deliverPending: async (pdb, input) => { pendingCalls.push(input); return realPending(pdb, input); },
  }));

  await hook.tick(db);
  clock += 60_000;
  await hook.tick(db);

  const fresh = (await rows(db,
    `SELECT * FROM report_runs WHERE report_id = ? AND id NOT IN ('rrn-00000000000000a1', 'rrn-00000000000000a2')`,
    [report.id]));
  assert.equal(fresh.length, 1, "the tick started exactly one new scheduled run");
  const [run] = fresh;
  assert.equal(run.trigger, "schedule");
  assert.equal(run.status, "ok");

  const [seal] = await rows(db, "SELECT value_json FROM report_state WHERE report_id = ? AND key = ?",
    [report.id, `mail_seal:${run.id}`]);
  assert.ok(seal, "the new engine sealed the new run");
  assert.match(JSON.parse(seal.value_json).mac, /^h1\./, "a keyed MAC, not a plain digest");

  // Its FIRST delivery is `deliver`, and it mails every approved recipient.
  const newRows = await rows(db, "SELECT * FROM report_sends WHERE run_id = ? ORDER BY recipient_id", [run.id]);
  assert.deepEqual(newRows.map((row) => row.recipient_id).sort(), [alex.id, sam.id].sort(),
    "one row per approved recipient");
  for (const row of newRows) {
    assert.equal(row.status, "sent", `${row.recipient_id} was mailed`);
    assert.notEqual(row.reason, "content_unverified", "a scheduled run never meets the resend refusal");
  }
  const newSendIds = new Set(newRows.map((row) => row.id));
  assert.equal(mails.filter((mail) => newSendIds.has(mail.sendId)).length, 2, "both mails were the new run's");
  assert.equal(pendingCalls.some((call) => call.runId === run.id), false,
    "the new run's mail never went through deliverPending");
  assert.equal(told.some((note) => note.metadata?.runId === run.id && note.metadata?.reason === "content_unverified"),
    false, "and no seal refusal was rung for it");

  // The pre-upgrade pending row: refused with the fixed reason, never mailed, and the owner is told once.
  const old = await oneSend(db, "rsd-00000000000000a2");
  assert.equal(old.status, "refused");
  assert.equal(old.reason, "content_unverified");
  assert.equal(mails.some((mail) => mail.sendId === "rsd-00000000000000a2"), false, "the unsealed run mailed nothing");
  const refusalNotes = told.filter((note) => note.body === RESEND_UNVERIFIED_BODY);
  assert.equal(refusalNotes.length, 1, "exactly one fixed notice, not silence and not one per tick");
  assert.equal(refusalNotes[0].essential, true);
  assert.equal(refusalNotes[0].metadata.runId, "rrn-00000000000000a2");
  assert.equal((await oneSend(db, "rsd-00000000000000a1")).status, "sent", "history that went is left as it was");
});
