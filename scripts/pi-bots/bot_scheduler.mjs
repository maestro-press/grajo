#!/usr/bin/env node
/**
 * Crow Bot Builder — bot cron scheduler (Plan B Part 1 Stage 4).
 *
 * The orchestrator's pipeline-runner, trimmed to the one piece pi lacks: a cron
 * that fires recurring bot work. It does NOT spawn pi — on a due schedule it
 * ENQUEUES a bot_jobs row, and the Stage 2 job runner (gateway_runner / bridge_tick)
 * claims + runs + delivers it. So scheduling and execution stay decoupled through
 * the same bot_jobs IPC table.
 *
 * It REPURPOSES the generic `schedules` table:
 *   task            = "pipeline:botcron:<bot_id>"   (C1 — see below)
 *   cron_expression = a standard 5/6-field cron
 *   description     = JSON { goal, deliver_to?, escalate?, label? }   (the job spec)
 *
 * C1 (CRITICAL — gateway-scheduler data-loss race): the gateway's notification
 * scheduler (servers/gateway/scheduler.js) is a SECOND reader of `schedules` and
 * advances next_run for everything that does NOT match `task LIKE 'pipeline:%'`. A
 * bare `bot:%` prefix would be bumped into the future by it and then SKIPPED here.
 * Namespacing UNDER the protected pipeline prefix (`pipeline:botcron:`) makes that
 * scheduler's `NOT LIKE 'pipeline:%'` skip our rows — no edit to the live scheduler.
 * (Distinct from the legacy `pipeline:bot:*` rows Phase D deletes; the Phase D
 * DELETE must exclude `pipeline:botcron:%`.)
 *
 * crow.db opened with busy_timeout only, NO journal_mode pragma (established
 * pattern). next_run is advanced BEFORE the enqueue (no-pile-up: a failed enqueue
 * is not retried every tick), and a per-schedule guard skips a row already mid-tick.
 */
import Database from "better-sqlite3";
import { CronExpressionParser } from "cron-parser";
import { generateJobId, ensureBotJobsSchema, ensureJobSeal } from "./job_runner.mjs";
import { botsDbPath } from "./instance-paths.mjs";
import { isVoiceBotId } from "../../servers/shared/voice-bot.js";
// S26: cron jobs are SEALED through the one writer (import-free seam; the host-only seal is
// installed by servers/shared/bot-job-seal.js, which bridge.mjs imports).
import {
  botJobSealInstalled, insertBotJobSealedSync, liveBotJobIdsSealed, liveJobForSchedule,
} from "../../servers/shared/bot-job-seam.js";
// S26 round 5 (F11): a schedule row is bot-writable, so it is SEALED (bot-schedule-seal.js, host-only,
// installed by bridge.mjs) and only a verified one is turned into a job.
import {
  botScheduleSealInstalled, claimBotScheduleFireSealed, pruneBotScheduleSealsSealed, runUnderScheduleLockSealed,
  verifyBotScheduleSealed,
} from "../../servers/shared/bot-schedule-seam.js";

export const BOTCRON_PREFIX = "pipeline:botcron:";

// Lazy self-heal of bot_jobs (a fired schedule INSERTs one) — once per process.
// Shares job_runner.mjs's PRAGMA table_info → ALTER-missing-columns → DDL ensure
// (no import cycle: job_runner.mjs never imports this module) so a legacy
// bot_jobs table (no card_id) is migrated in place instead of throwing
// "no such column: card_id" from BOT_JOBS_DDL's partial index.
let _botJobsEnsured = false;
function dbConn() {
  const d = new Database(botsDbPath());
  d.pragma("busy_timeout = 10000");
  if (!_botJobsEnsured) { try { ensureBotJobsSchema(d); _botJobsEnsured = true; } catch {} }
  return d;
}

/** Next cron occurrence as ISO, or null on an unparseable expression. */
export function computeNextRun(cronExpression, fromDate = new Date()) {
  try {
    return CronExpressionParser.parse(cronExpression, { currentDate: fromDate }).next().toISOString();
  } catch { return null; }
}

/** In-flight guard so a slow tick never double-fires the same schedule. */
const inflight = new Set();

const DAY_MS = 24 * 60 * 60 * 1000;
const PRUNE_EVERY_MS = 10 * 60 * 1000;
/** One owner bell a day for skipped (unverified) schedules, per process. */
let skipBellAt = 0;
/** One "held" log line per schedule per day (a hold repeats every tick until it settles). */
const heldLoggedAt = new Map();
let prunedAt = 0;
let sealsFileBellAt = 0;
let suppressedBellAt = 0;
/** One "coalesced" log line per routine per hour (a long job is re-checked every tick). */
const coalescedLoggedAt = new Map();

/** Test seam: forget the once-a-day bell and log guards. */
export function _resetScheduleSkipBellForTest() {
  skipBellAt = 0;
  heldLoggedAt.clear();
  prunedAt = 0;
  sealsFileBellAt = 0;
  suppressedBellAt = 0;
  coalescedLoggedAt.clear();
}

/** The coalesced-routine bell (EN/ES), at most daily: a routine is waiting on its previous run. */
async function defaultNotifySuppressed({ ids }) {
  const { createDbClient } = await import("../../servers/db.js");
  const { createNotification } = await import("../../servers/shared/notifications.js");
  let db;
  try {
    db = createDbClient();
    let es = false;
    try {
      const { rows } = await db.execute({ sql: "SELECT value FROM dashboard_settings WHERE key = 'language'", args: [] });
      es = rows?.[0]?.value === "es";
    } catch { es = false; }
    const list = (Array.isArray(ids) ? ids : []).filter((v) => Number.isSafeInteger(v)).slice(0, 50).map((v) => "#" + v).join(", ");
    await createNotification(db, {
      type: "attention",
      source: "pi-bots",
      priority: "normal",
      title: es ? "Una rutina de bot está esperando" : "A bot routine is waiting",
      body: (es
        ? "Una rutina de bot no empezó una nueva ejecución porque la anterior aún está en cola o en curso. Empezará cuando esa termine."
        : "A bot routine did not start a new run because its previous run is still queued or running. It starts once that one finishes.")
        + (list ? (es ? " Programaciones: " : " Schedules: ") + list : ""),
      action_url: "/dashboard/schedule",
      metadata: { kind: "bot-schedule-coalesced", schedule_ids: (Array.isArray(ids) ? ids : []).slice(0, 50) },
    });
  } finally {
    try { db?.close(); } catch { /* closed */ }
  }
}

/** The seals-file bell (EN/ES): no sealed routine can run until the file is fixed (M2). */
async function defaultNotifySealsFile() {
  const { createDbClient } = await import("../../servers/db.js");
  const { createNotification } = await import("../../servers/shared/notifications.js");
  let db;
  try {
    db = createDbClient();
    let es = false;
    try {
      const { rows } = await db.execute({ sql: "SELECT value FROM dashboard_settings WHERE key = 'language'", args: [] });
      es = rows?.[0]?.value === "es";
    } catch { es = false; }
    await createNotification(db, {
      type: "attention",
      source: "pi-bots",
      priority: "high",
      title: es ? "Las rutinas de bots están detenidas" : "Bot routines are stopped",
      body: es
        ? "Crow no puede leer su archivo de sellos de rutinas (secrets/bot-schedule-seals.json en el directorio de Crow): está dañado o no es un archivo privado de su usuario. Ninguna rutina de bot se ejecutará hasta que se restaure."
        : "Crow cannot read its bot routine seals file (secrets/bot-schedule-seals.json in Crow's home): it is damaged or not a private file of Crow's user. No bot routine runs until it is restored.",
      action_url: "/dashboard/schedule",
      metadata: { kind: "bot-schedule-seals-file" },
    });
  } finally {
    try { db?.close(); } catch { /* closed */ }
  }
}

/** The skipped-schedule bell (EN/ES; names no goal, no row text). */
async function defaultNotifySkipped({ ids }) {
  const { createDbClient } = await import("../../servers/db.js");
  const { createNotification } = await import("../../servers/shared/notifications.js");
  let db;
  try {
    db = createDbClient();
    let es = false;
    try {
      const { rows } = await db.execute({ sql: "SELECT value FROM dashboard_settings WHERE key = 'language'", args: [] });
      es = rows?.[0]?.value === "es";
    } catch { es = false; }
    const list = (Array.isArray(ids) ? ids : []).filter((v) => Number.isSafeInteger(v)).slice(0, 50).map((v) => "#" + v).join(", ");
    await createNotification(db, {
      type: "attention",
      source: "pi-bots",
      priority: "high",
      title: es ? "Crow omitió una tarea programada de un bot" : "Crow skipped a scheduled bot task",
      body: (es
        ? "Una tarea programada de un bot no se pudo verificar y se omitió. Para aprobarla, ejecuta node scripts/cli/bot-schedules.mjs --show en el equipo de Crow."
        : "A scheduled bot task could not be verified and was skipped. To approve it, run node scripts/cli/bot-schedules.mjs --show on the Crow host.")
        + (list ? (es ? " Programaciones: " : " Schedules: ") + list : ""),
      action_url: "/dashboard/schedule",
      metadata: { kind: "bot-schedule-unverified", schedule_ids: (Array.isArray(ids) ? ids : []).slice(0, 50) },
    });
  } finally {
    try { db?.close(); } catch { /* closed */ }
  }
}

/**
 * One poll tick: enqueue a bot_jobs row for every due bot-cron schedule. Pure DB
 * (no pi). Returns { fired } — how many schedules enqueued a job this tick.
 */
export function tickBotSchedules({
  log = () => {}, notifySkipped = defaultNotifySkipped, notifySealsFile = defaultNotifySealsFile,
  notifySuppressed = defaultNotifySuppressed, nowMs = Date.now(),
} = {}) {
  // No seal in this process: leave every schedule exactly as it is (nothing advanced, nothing
  // enqueued) rather than advance a schedule whose job could not be written.
  if (!botJobSealInstalled()) { log("job seal not installed in this process; schedules left for the next tick"); return { fired: 0 }; }
  if (!botScheduleSealInstalled()) { log("schedule seal not installed in this process; schedules left for the next tick"); return { fired: 0 }; }
  const d = dbConn();
  const skipped = [];
  const suppressed = [];
  let sealsFileBad = false;
  try {
    const now = new Date(nowMs).toISOString();
    // Upkeep: a seal whose schedule row is gone becomes a tombstone (that id never verifies again).
    if (nowMs - prunedAt >= PRUNE_EVERY_MS) {
      prunedAt = nowMs;
      try {
        const ids = d.prepare("SELECT id FROM schedules WHERE task LIKE ?").all(BOTCRON_PREFIX + "%").map((r) => r.id);
        pruneBotScheduleSealsSealed(ids);
      } catch { /* the next prune */ }
    }
    // EVERY bot-cron row is read: for a sealed routine the row's enabled / next_run / last_run are
    // display only (a bot can rewrite them); the seal entry's enabled and host-side last fire decide.
    let rows = [];
    try {
      rows = d.prepare(
        "SELECT id, task, cron_expression, description, enabled, next_run FROM schedules WHERE task LIKE ? ORDER BY id",
      ).all(BOTCRON_PREFIX + "%");
    } catch { return { fired: 0 }; } // schedules table absent — nothing to do
    const rowSaysDue = (s) => Number(s.enabled) === 1 && s.next_run != null && s.next_run <= now;
    const display = (s) => d.prepare("UPDATE schedules SET last_run=?, next_run=?, updated_at=datetime('now') WHERE id=?")
      .run(now, computeNextRun(s.cron_expression, new Date(nowMs)), s.id);
    // Coalescing counts only a job whose SEAL verifies and whose host lifecycle is queued or
    // claimed (round 7): a bot can write a fake "queued" row, or mark a live job "completed", but
    // neither changes the answer. A job that cannot be checked right now (held) counts as live.
    // Pre-era rows (tests only) fall back to the status column.
    // Coalescing counts only a job whose SEAL verifies and whose host lifecycle is queued or
    // claimed (round 7). The candidates come from the host generations file's LIVE entries, never a
    // rowid window (round 8: junk rows cannot push a live job out of view); a pre-era row (tests
    // only) falls back to its status column. A check that cannot be made counts as busy.
    const busy = (id) => liveJobForSchedule(id, {
      liveIds: () => liveBotJobIdsSealed(),
      rowsByIds: (ids) => d.prepare("SELECT * FROM bot_jobs WHERE schedule_id=? AND job_id IN (SELECT value FROM json_each(?))").all(id, JSON.stringify(ids)),
      legacyRows: () => d.prepare("SELECT * FROM bot_jobs WHERE schedule_id=? AND (job_mac IS NULL OR job_mac='') AND status IN ('queued','running') LIMIT 50").all(id),
    }).busy;
    const coalesce = (id) => {
      suppressed.push(id);
      const last = coalescedLoggedAt.get(id) || 0;
      if (nowMs - last >= 60 * 60 * 1000) {
        coalescedLoggedAt.set(id, nowMs);
        log(`schedule #${id} still has a queued or running job — this run is coalesced into it (it waits; nothing is used up)`);
      }
    };

    let fired = 0;
    for (const s of rows) {
      if (inflight.has(s.id)) { log(`schedule #${s.id} still in-flight — skip`); continue; }
      inflight.add(s.id);
      try {
        // F11: only a VERIFIED schedule becomes a job. A hold (the era is not settled, the seals
        // file or key cannot be read) leaves the row exactly as it is; a refusal (only looked at when
        // the row itself says it is due, so it is logged once per period) advances it, logs one line
        // and rings at most one bell a day. Nothing from the row is printed: it is bot-writable.
        const v = verifyBotScheduleSealed(s);
        if (!v.ok) {
          if (v.hold) {
            if (v.reason === "seals-file") sealsFileBad = true;
            const last = heldLoggedAt.get(s.id) || 0;
            if (nowMs - last >= DAY_MS) { heldLoggedAt.set(s.id, nowMs); log(`schedule #${s.id} held (${v.reason}); not run`); }
            continue;
          }
          if (!rowSaysDue(s)) continue;
          display(s);
          log(`schedule #${s.id} could not be verified (${v.reason}) and was skipped; approve it with scripts/cli/bot-schedules.mjs`);
          skipped.push(s.id);
          continue;
        }
        // The busy check, the claim and the INSERT run under ONE cross-process lock (the run lock in
        // servers/shared/bot-schedule-seal.js), which the Schedule page's Run now takes too: the two
        // can never both see "not busy" and both queue a job (round 8).
        const fireOne = () => {
          const isDue = (baseline) => {
            const next = computeNextRun(s.cron_expression, new Date(baseline));
            return next !== null && next <= now;
          };
          let claimedOccurrence = false;
          if (v.legacy) {
            // Pre-era (tests only): the row's own fields, as before sealing.
            if (!rowSaysDue(s)) return;
            if (busy(s.id)) { coalesce(s.id); return; }
            display(s); // advance FIRST (no pile-up): even a bad spec must not retry every tick
          } else {
            // Sealed: fire only when the SEALED cron has an occurrence after the host-side last fire
            // (or the seal time) and not after now. Resetting next_run, or flipping enabled in
            // crow.db, changes nothing.
            if (!v.enabled) return;
            const baseline = v.lastFire || v.sealedAt;
            if (!baseline || !isDue(baseline)) return;
            // Coalesce BEFORE the claim, so a coalesced occurrence is not used up: it runs once the
            // live job finishes.
            if (busy(s.id)) { coalesce(s.id); return; }
            // The claim re-checks under the seals file lock (two schedulers never both win it). A
            // crash between this claim and the INSERT below LOSES this occurrence (never a double
            // run); a failure that is caught is logged below.
            if (!claimBotScheduleFireSealed(s.id, { generation: v.generation, nowIso: now, isDue })) return;
            claimedOccurrence = true;
            display(s);
          }

          const botId = s.task.slice(BOTCRON_PREFIX.length);
          let spec = {};
          try { spec = JSON.parse(s.description || "{}"); } catch { spec = {}; }
          if (!botId || !spec.goal) { log(`schedule #${s.id} missing bot/goal — advanced, not enqueued`); return; }
          if (isVoiceBotId(botId)) { log(`schedule #${s.id} targets the voice bot, which cannot take background jobs — advanced, not enqueued`); return; }

          const jobId = generateJobId();
          const deliver = spec.deliver_to == null ? null
            : (typeof spec.deliver_to === "string" ? spec.deliver_to : JSON.stringify(spec.deliver_to));
          // principal stays NULL (not the owner's turn): plan decision 1. A cron job never uses the
          // owner's connected accounts.
          try {
            insertBotJobSealedSync(d, {
              job_id: jobId, bot_id: botId, goal: spec.goal, deliver_to: deliver,
              source: "schedule", schedule_id: s.id, escalate: !!spec.escalate,
            });
          } catch (e) {
            if (claimedOccurrence) log(`schedule #${s.id}: this occurrence was claimed but its job could not be queued, so it is lost (the next occurrence runs as usual): ${(e && e.code) || (e && e.message) || e}`);
            throw e;
          }
          fired++;
          log(`schedule #${s.id} (bot=${botId}) → enqueued job ${jobId}`);
        };
        if (!runUnderScheduleLockSealed(fireOne)) {
          log(`schedule #${s.id}: another run of a bot routine is being queued; tried again next tick`);
        }
      } catch (e) {
        log(`schedule #${s.id} error: ${(e && e.message) || e}`);
      } finally {
        inflight.delete(s.id);
      }
    }
    return { fired, skipped: skipped.length };
  } finally {
    d.close();
    if (skipped.length && nowMs - skipBellAt >= DAY_MS) {
      skipBellAt = nowMs;
      const fail = (e) => log(`the skipped-schedule bell could not be sent (${(e && e.message) || e})`);
      try { Promise.resolve(notifySkipped({ ids: skipped })).catch(fail); } catch (e) { fail(e); }
    }
    if (suppressed.length && nowMs - suppressedBellAt >= DAY_MS) {
      suppressedBellAt = nowMs;
      const fail = (e) => log(`the coalesced-routine bell could not be sent (${(e && e.message) || e})`);
      try { Promise.resolve(notifySuppressed({ ids: suppressed })).catch(fail); } catch (e) { fail(e); }
    }
    // M2: a seals file Crow cannot read stops every sealed routine: the owner hears it (daily).
    if (sealsFileBad && nowMs - sealsFileBellAt >= DAY_MS) {
      sealsFileBellAt = nowMs;
      log("the bot routine seals file cannot be read (corrupt, or not a private file of this user): no sealed routine runs");
      const fail = (e) => log(`the seals-file bell could not be sent (${(e && e.message) || e})`);
      try { Promise.resolve(notifySealsFile()).catch(fail); } catch (e) { fail(e); }
    }
  }
}

// CLI: one-shot tick for ops / verification.
if (import.meta.url === "file://" + process.argv[1]) {
  const log = (m) => console.error("[bot-scheduler] " + m);
  (async () => {
    await ensureJobSeal();
    const r = tickBotSchedules({ log });
    console.log(JSON.stringify(r));
    process.exit(0);
  })();
}
