/**
 * schedule-actions — what the Schedule panel's buttons do: create a reminder from plain words, edit
 * one, pause, resume, run now, delete, and dismiss a run. Each returns { ok, code?, ... } and never
 * throws for a refused request; the panel turns codes into words.
 *
 * Every write re-reads the row first and decides from its CURRENT task, so a stale page can never
 * act on a row whose type changed under it. The briefing row belongs to News (every control is a
 * link there), a report's row belongs to the report page (both refuse here with `owned` /
 * `report-owned`), and a `pipeline:` row that is not a bot routine never runs.
 */
import { ONCE, REMINDER_PREFIX, BOTCRON_PREFIX, scheduleKind, zoneFor, hostZone, cronNext, cadenceMinutes } from "../shared/schedule-core.js";
import { instanceZone, hasRunsTable, hasTzColumn } from "../shared/schedule-store.js";
import { parseWhen } from "../shared/schedule-words.js";
import { isVoiceBotId } from "../shared/voice-bot.js";
import { runNow } from "./scheduler.js";
import { botSpec } from "./schedule-catalog.js";

export const TEXT_MAX = 1000;
const MIN_REMINDER_EVERY = 60;
const iso = (ms) => new Date(ms).toISOString();

async function rowOf(db, id) {
  if (!Number.isInteger(id) || id <= 0) return null;
  const tz = (await hasTzColumn(db)) ? "tz" : "NULL AS tz";
  const { rows } = await db.execute({ sql: `SELECT id, task, cron_expression, description, enabled, next_run, last_run, ${tz} FROM schedules WHERE id = ?`, args: [id] });
  return rows[0] || null;
}

/** The zone a row's next run is computed in (the bot ticker has no zone yet: the host's). */
async function zoneOfRow(db, row) {
  return scheduleKind(row.task) === "bot_routine" ? hostZone() : zoneFor(row.tz, await instanceZone(db));
}

/**
 * Parse the create form's "when" (or its advanced cron field) for a reminder.
 * `tz` is the browser's zone when it sent one; the instance zone otherwise.
 * When BOTH are filled the cron field wins here — the create form's rule. The edit sheet's opposite
 * rule (a typed "when" wins) is applied by its caller through editWhenFields(), so the two forms
 * each keep one rule the client and the server agree on.
 */
export async function previewWhen(db, { when, cron, tz, lang, now = Date.now() }) {
  const zone = zoneFor(tz, await instanceZone(db));
  const text = typeof cron === "string" && cron.trim() ? cron : when;
  return { ...parseWhen(typeof text === "string" ? text : "", { lang, tz: zone, now, type: "reminder" }), zone };
}

/**
 * The EDIT sheet's rule, the opposite of the create form's: a non-empty "when" wins over the cron
 * field. The sheet prefills the cron field for a schedule describeCron cannot word (When starts
 * empty there), so words the owner then types must never be silently beaten by that stale
 * expression. ONE function decides for the edit sheet everywhere: the client clears the cron field
 * as the owner types, previewWhen's caller in the live preview route resolves with it (mode=edit),
 * the no-JS POST does too, and editReminder saves with it — so the read-back and the saved row can
 * never disagree. Create is untouched: there the advanced cron wins.
 * → the two fields to hand previewWhen.
 */
export function editWhenFields({ when, cron }) {
  return { when, cron: typeof when === "string" && when.trim() ? "" : cron };
}

/** Create a reminder. → { ok:true, id, words } | { ok:false, code, hint? } */
export async function createReminder(db, { text, when, cron, tz, lang, now = Date.now() }) {
  const body = typeof text === "string" ? text.replace(/\s+/g, " ").trim() : "";
  if (!body) return { ok: false, code: "empty-text" };
  if (body.length > TEXT_MAX) return { ok: false, code: "text-too-long" };
  // A reminder's words are never a type of their own ("pipeline:…", or News's own task).
  const task = body.toLowerCase().startsWith(REMINDER_PREFIX) ? body : REMINDER_PREFIX + body;
  if (scheduleKind(task) !== "reminder") return { ok: false, code: "bad-text" };
  const words = await previewWhen(db, { when, cron, tz, lang, now });
  if (!words.ok) return { ok: false, code: "bad-when", hint: words.hint, words };
  let nextRun;
  if (words.cron === ONCE) {
    const at = Date.parse(words.at);
    if (!Number.isFinite(at) || at <= now) return { ok: false, code: "bad-when", hint: words.hint, words };
    nextRun = iso(at);
  } else {
    const every = cadenceMinutes(words.cron, words.zone, now);
    if (every !== null && every < MIN_REMINDER_EVERY) return { ok: false, code: "too-frequent", words };
    const next = cronNext(words.cron, words.zone, now);
    if (next === null) return { ok: false, code: "bad-when", words };
    nextRun = iso(next);
  }
  // A zone is stored only when it differs from the instance's: NULL follows the instance.
  const withTz = await hasTzColumn(db);
  const storeTz = withTz && words.zone !== (await instanceZone(db)) ? words.zone : null;
  const r = await db.execute({
    sql: withTz
      ? "INSERT INTO schedules (task, cron_expression, next_run, enabled, tz) VALUES (?, ?, ?, 1, ?)"
      : "INSERT INTO schedules (task, cron_expression, next_run, enabled) VALUES (?, ?, ?, 1)",
    args: withTz ? [task, words.cron, nextRun, storeTz] : [task, words.cron, nextRun],
  });
  return { ok: true, id: Number(r.lastInsertRowid), words };
}

/**
 * Edit a reminder: the words, the time, or one-off ↔ recurring. The same fields and the same rules
 * as createReminder (parseWhen, the hourly floor, the text checks), so anything the create form
 * refuses an edit refuses too.
 *
 * Only a reminder row is editable here: a bot routine is made in Bot Builder, the briefing in News
 * and a report's row on its page, so every other row is refused with `bad-request` before anything
 * is parsed (the panel shows Edit on reminders only, so this is the stale-page guard). `description`
 * is left alone: createReminder never sets one on a reminder.
 *
 * Pause rule: a reminder the OWNER paused stays paused (enabled stays 0, the R7b toast), while a
 * one-off that has already FIRED counts as finished, not paused — it is moved to the new time and
 * turned back on (R7). next_run is always the new schedule's next occurrence, the value
 * resumeSchedule would compute, so a paused row's stored next run matches its schedule and a resume
 * keeps it; nothing fires while enabled is 0 (the ticker reads enabled = 1 rows only).
 *
 * → { ok:true, id, paused, words } | { ok:false, code, hint?, words? };
 *   `paused` says which toast applies: true = the row stayed paused (R7b), false = R7.
 */
export async function editReminder(db, id, { text, when, cron, tz, lang, now = Date.now() }) {
  const row = await rowOf(db, id);
  if (!row) return { ok: false, code: "not-found" };
  if (scheduleKind(row.task) !== "reminder") return { ok: false, code: "bad-request" };
  const body = typeof text === "string" ? text.replace(/\s+/g, " ").trim() : "";
  if (!body) return { ok: false, code: "empty-text" };
  if (body.length > TEXT_MAX) return { ok: false, code: "text-too-long" };
  // A reminder's words are never a type of their own ("pipeline:…", or News's own task).
  const task = body.toLowerCase().startsWith(REMINDER_PREFIX) ? body : REMINDER_PREFIX + body;
  if (scheduleKind(task) !== "reminder") return { ok: false, code: "bad-text" };
  // The edit sheet's rule (see editWhenFields): the words the owner typed win over the cron field.
  const words = await previewWhen(db, { ...editWhenFields({ when, cron }), tz, lang, now });
  if (!words.ok) return { ok: false, code: "bad-when", hint: words.hint, words };
  let nextRun;
  if (words.cron === ONCE) {
    const at = Date.parse(words.at);
    if (!Number.isFinite(at) || at <= now) return { ok: false, code: "bad-when", hint: words.hint, words };
    nextRun = iso(at);
  } else {
    const every = cadenceMinutes(words.cron, words.zone, now);
    if (every !== null && every < MIN_REMINDER_EVERY) return { ok: false, code: "too-frequent", words };
    const next = cronNext(words.cron, words.zone, now);
    if (next === null) return { ok: false, code: "bad-when", words };
    nextRun = iso(next);
  }
  // A one-off left disabled once it fired (last_run set, its time now past or gone) is finished.
  const firedOnce = row.cron_expression === ONCE && !Number(row.enabled) && row.last_run != null
    && !(Date.parse(row.next_run ?? "") > now);
  const paused = !Number(row.enabled) && !firedOnce;
  // A zone is stored only when it differs from the instance's: NULL follows the instance.
  const withTz = await hasTzColumn(db);
  const storeTz = withTz && words.zone !== (await instanceZone(db)) ? words.zone : null;
  // Guarded by the row's own task, as every write here is: a row whose type changed under a stale
  // page is left alone rather than turned into something else.
  const r = await db.execute({
    sql: withTz
      ? "UPDATE schedules SET task = ?, cron_expression = ?, next_run = ?, enabled = ?, tz = ?, updated_at = datetime('now') WHERE id = ? AND task = ?"
      : "UPDATE schedules SET task = ?, cron_expression = ?, next_run = ?, enabled = ?, updated_at = datetime('now') WHERE id = ? AND task = ?",
    args: withTz ? [task, words.cron, nextRun, paused ? 0 : 1, storeTz, id, row.task] : [task, words.cron, nextRun, paused ? 0 : 1, id, row.task],
  });
  if (!Number(r.rowsAffected || 0)) return { ok: false, code: "not-found" };
  return { ok: true, id, paused, words };
}

/**
 * A bot routine's on/off lives in its SEAL (S26 round 5 review, I2): the row's enabled column is
 * display only. Only the owner's Schedule page (owner session + CSRF; it passes `owner: true`) may
 * change it, and only for a routine that verifies now; the reminder push routes never can.
 */
async function setRoutineEnabled(row, enabled, owner) {
  if (owner !== true) return { ok: false, code: "owned" };
  let r;
  try {
    r = (await import("../shared/bot-schedule-seal.js")).setBotScheduleEnabled(row, enabled);
  } catch {
    return { ok: false, code: "busy" };
  }
  return r.ok ? { ok: true } : { ok: false, code: "unverified" };
}

/** Pause. Not for the briefing (News owns it) and not for a report's row (the report page owns it). */
export async function pauseSchedule(db, id, { owner = false } = {}) {
  const row = await rowOf(db, id);
  if (!row) return { ok: false, code: "not-found" };
  const kind = scheduleKind(row.task);
  if (kind === "briefing") return { ok: false, code: "owned" };
  if (kind === "report") return { ok: false, code: "report-owned" };
  if (kind === "bot_routine") {
    const sealed = await setRoutineEnabled(row, false, owner);
    if (!sealed.ok) return sealed;
  }
  await db.execute({ sql: "UPDATE schedules SET enabled = 0, updated_at = datetime('now') WHERE id = ? AND task = ?", args: [id, row.task] });
  return { ok: true, row };
}

/**
 * Resume: next_run is recomputed from now in the row's zone (an old next_run would otherwise
 * be recorded as missed on the next tick). A one-shot keeps its time; one whose time has passed
 * cannot resume ("pick a new time"). A system row never runs, so it never resumes.
 */
export async function resumeSchedule(db, id, { now = Date.now(), owner = false } = {}) {
  const row = await rowOf(db, id);
  if (!row) return { ok: false, code: "not-found" };
  const kind = scheduleKind(row.task);
  if (kind === "briefing") return { ok: false, code: "owned" };
  if (kind === "report") return { ok: false, code: "report-owned" };
  if (kind === "system") return { ok: false, code: "not-runnable" };
  if (kind === "bot_routine") {
    const sealed = await setRoutineEnabled(row, true, owner);
    if (!sealed.ok) return sealed;
  }
  let next;
  if (row.cron_expression === ONCE) {
    const at = Date.parse(row.next_run ?? "");
    if (!Number.isFinite(at) || at <= now) return { ok: false, code: "once-passed" };
    next = row.next_run;
  } else {
    const t = cronNext(row.cron_expression, await zoneOfRow(db, row), now);
    if (t === null) return { ok: false, code: "bad-cron" };
    next = iso(t);
  }
  await db.execute({ sql: "UPDATE schedules SET enabled = 1, next_run = ?, updated_at = datetime('now') WHERE id = ? AND task = ?", args: [next, id, row.task] });
  return { ok: true, row };
}

/**
 * Run now. A reminder is delivered now (scheduler.runNow records a run-now run). A bot routine
 * enqueues one bot_jobs row (source 'schedule'), unless one is still queued for it, and records a
 * run-now run carrying the job id; the job's own status is read at render time. Neither changes
 * next_run. `botReady()` says whether bots run here at all (engine installed, runtime on): a job
 * nobody will ever run is refused as cant-run, never reported as queued.
 */
export async function runScheduleNow(db, id, { now = Date.now(), botReady = async () => true } = {}) {
  const row = await rowOf(db, id);
  if (!row) return { ok: false, code: "not-found" };
  const kind = scheduleKind(row.task);
  if (kind === "briefing") return { ok: false, code: "owned" };
  if (kind === "report") return { ok: false, code: "report-owned" };
  if (kind === "system") return { ok: false, code: "not-runnable" };
  if (kind === "reminder") {
    const r = await runNow(db, row);
    return r.ok ? { ok: true, kind } : { ok: false, code: "delivery-failed", error: r.error };
  }
  // F11 (S26 round 5): the row is bot-writable, so it runs only when its seal verifies, and it is
  // the owner's own turn only when the sealed creator is the owner (made in the owner's own chat or
  // memory tools). Content the owner approved with the CLI (creator "owner-approved") runs as a
  // plain job (principal NULL), like the cron itself.
  const { verifyBotSchedule } = await import("../shared/bot-schedule-seal.js");
  const seal = verifyBotSchedule(row);
  if (!seal.ok) return { ok: false, code: "unverified" };
  // The same UNTRIMMED value the cron scheduler and the seal use (review M4).
  const botId = String(row.task).slice(BOTCRON_PREFIX.length);
  const spec = botSpec(row);
  if (!botId || isVoiceBotId(botId)) return { ok: false, code: "cant-run" };
  if (!spec.goal) return { ok: false, code: "cant-run" };
  let def = null;
  try { def = (await db.execute({ sql: "SELECT enabled FROM pi_bot_defs WHERE bot_id = ?", args: [botId] })).rows[0] || null; } catch { def = null; }
  if (!def || !Number(def.enabled)) return { ok: false, code: "cant-run" };
  if (!(await botReady())) return { ok: false, code: "cant-run", why: "no-runtime" };
  // The coalesce (S26 round 8): "already queued" only for a VERIFIED live job of this routine (its
  // MAC verifies and the host file holds it queued or claimed), whose id is then shown; a row a bot
  // planted, or a status a bot rewrote, never answers it. The check and the INSERT run under the
  // routine run lock the cron takes too, so neither can queue a second job between them.
  const { liveBotJobIdsSealed, liveJobForSchedule } = await import("../shared/bot-job-seam.js");
  const { withScheduleRunLock } = await import("../shared/bot-schedule-seal.js");
  const { botJobInsertStatement } = await import("../shared/bot-job-seal.js");
  const jobId = "job-" + now.toString(36) + "-" + Math.random().toString(36).slice(2, 8);
  const deliver = spec.deliver_to == null ? null : typeof spec.deliver_to === "string" ? spec.deliver_to : JSON.stringify(spec.deliver_to);
  const locked = await withScheduleRunLock(async () => {
    const ids = liveBotJobIdsSealed();
    let byIds = [];
    let legacy = [];
    try {
      if (Array.isArray(ids) && ids.length) {
        byIds = (await db.execute({ sql: "SELECT * FROM bot_jobs WHERE schedule_id = ? AND job_id IN (SELECT value FROM json_each(?))", args: [id, JSON.stringify(ids)] })).rows;
      }
      legacy = (await db.execute({ sql: "SELECT * FROM bot_jobs WHERE schedule_id = ? AND (job_mac IS NULL OR job_mac = '') AND status IN ('queued','running') LIMIT 50", args: [id] })).rows;
    } catch { return { ok: false, code: "cant-run" }; }
    const live = liveJobForSchedule(id, { liveIds: () => ids, rowsByIds: () => byIds, legacyRows: () => legacy });
    if (live.busy) return live.jobId ? { ok: true, kind, already: true, jobId: live.jobId } : { ok: false, code: "busy" };
    // principal 'owner' only for a routine the OWNER created in their own chat (sealed creator
    // "owner"); its one caller (dashboard/panels/schedule.js) refuses every POST unless
    // isOwnerRequest (the owner's LOCAL password session). S26: the statement comes SEALED from the
    // one writer (servers/shared/bot-job-seal.js); a failed batch abandons its planned generation.
    const sealed = botJobInsertStatement({
      job_id: jobId, bot_id: botId, goal: String(spec.goal), deliver_to: deliver, source: "schedule",
      schedule_id: id, escalate: !!spec.escalate, principal: seal.creator === "owner" ? "owner" : null,
    });
    const stmts = [sealed.statement];
    if (await hasRunsTable(db)) {
      stmts.push({
        sql: `INSERT INTO schedule_runs (schedule_id, scheduled_for, ran_at, status, source, job_id)
              SELECT ?, NULL, ?, 'ok', 'run-now', ? WHERE EXISTS (SELECT 1 FROM bot_jobs WHERE job_id = ?)`,
        args: [id, iso(now), jobId, jobId],
      });
    }
    let res;
    try {
      res = await db.batch(stmts, "write");
    } catch (err) {
      sealed.abandon();
      throw err;
    }
    if (!Number(res[0]?.rowsAffected || 0)) { sealed.abandon(); return { ok: false, code: "cant-run" }; }
    return { ok: true, kind, jobId };
  });
  if (!locked.locked) return { ok: false, code: "busy" };
  return locked.value;
}

/**
 * Delete a schedule and its run history in one transaction. Only the exact row the page showed
 * (id AND task), so a row whose type changed meanwhile is left alone; a bot routine only through
 * the pipeline:botcron: guard.
 */
export async function deleteScheduleRow(db, id) {
  const row = await rowOf(db, id);
  if (!row) return { ok: false, code: "not-found" };
  const kind = scheduleKind(row.task);
  if (kind === "briefing") return { ok: false, code: "owned" };
  if (kind === "report") return { ok: false, code: "report-owned" };
  const guard = kind === "bot_routine" ? " AND task LIKE 'pipeline:botcron:%'" : "";
  if (kind === "bot_routine") {
    // The tombstone goes FIRST (S26 round 6 review): if it cannot be written the row stays, so the
    // seal can never be left live for a bot to re-insert a row under.
    try {
      (await import("../shared/bot-schedule-seal.js")).unsealBotSchedule(id);
    } catch (err) {
      console.warn(`[bot-schedule] schedule #${id} was not deleted: its tombstone could not be written (${err?.code || err?.message || err})`);
      return { ok: false, code: "busy" };
    }
  }
  const ours = `EXISTS (SELECT 1 FROM schedules WHERE id = ? AND task = ?${guard})`;
  const stmts = [];
  if (await hasRunsTable(db)) stmts.push({ sql: `DELETE FROM schedule_runs WHERE schedule_id = ? AND ${ours}`, args: [id, id, row.task] });
  // A routine's jobs still waiting in the queue go with it (running and finished ones stay as history).
  if (kind === "bot_routine" && (await hasBotJobs(db))) stmts.push({ sql: `DELETE FROM bot_jobs WHERE schedule_id = ? AND status = 'queued' AND ${ours}`, args: [id, id, row.task] });
  stmts.push({ sql: `DELETE FROM schedules WHERE id = ? AND task = ?${guard}`, args: [id, row.task] });
  const res = await db.batch(stmts, "write");
  const deleted = Number(res.at(-1)?.rowsAffected || 0) > 0;
  return deleted ? { ok: true, row } : { ok: false, code: "not-found" };
}

async function hasBotJobs(db) {
  try { return (await db.execute({ sql: "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'bot_jobs'", args: [] })).rows.length > 0; } catch { return false; }
}

/**
 * A strip fix that settles a run (Run now on a missed or failed run, Turn back on after an
 * upgrade pause) claims that run first: acknowledged_at is set only if it was still open and the
 * run belongs to this schedule. → true when this request claimed it. A second click (or a
 * second tab) finds it claimed and does nothing, so a reminder is never sent twice.
 */
export async function claimRun(db, runId, scheduleId, { now = Date.now() } = {}) {
  if (!Number.isInteger(runId) || runId <= 0 || !(await hasRunsTable(db))) return false;
  const r = await db.execute({ sql: "UPDATE schedule_runs SET acknowledged_at = ? WHERE id = ? AND schedule_id = ? AND acknowledged_at IS NULL", args: [iso(now), runId, scheduleId] });
  return Number(r.rowsAffected || 0) === 1;
}

/** Undo a claim when the fix itself failed, so the problem stays in the strip. */
export async function releaseRun(db, runId) {
  await db.execute({ sql: "UPDATE schedule_runs SET acknowledged_at = NULL WHERE id = ?", args: [runId] });
}

/** Dismiss a run (a missed window, a failure, an upgrade pause): it leaves the strip. */
export async function ackRun(db, runId, { now = Date.now() } = {}) {
  if (!Number.isInteger(runId) || runId <= 0 || !(await hasRunsTable(db))) return { ok: false, code: "not-found" };
  const r = await db.execute({ sql: "UPDATE schedule_runs SET acknowledged_at = COALESCE(acknowledged_at, ?) WHERE id = ?", args: [iso(now), runId] });
  if (!Number(r.rowsAffected || 0)) return { ok: false, code: "not-found" };
  const s = (await db.execute({ sql: "SELECT schedule_id FROM schedule_runs WHERE id = ?", args: [runId] })).rows[0];
  return { ok: true, scheduleId: s ? Number(s.schedule_id) : null };
}
