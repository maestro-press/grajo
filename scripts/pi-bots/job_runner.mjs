#!/usr/bin/env node
/**
 * Crow Bot Builder — async background-job runner (Plan B Part 1).
 *
 * The replacement for the retired orchestrator's crow_orchestrate: a way to run
 * a pi bot DETACHED on a goal, returning a job id immediately and delivering the
 * result later. The gateway (crow_delegate) or the bot cron scheduler INSERTs a
 * 'queued' bot_jobs row; this runner — hosted in the long-lived pi-bots process
 * (gateway_runner.mjs), and also drained by bridge_tick.mjs — polls, atomically
 * claims one job, drives a real bot pi turn on the goal, captures the assistant
 * result, and delivers it (Crow memory / channel reply / poll-only).
 *
 * Design (review-hardened):
 *  - The bot_jobs TABLE is the cross-process IPC channel: the gateway and
 *    scripts/pi-bots/ open the SAME crow.db. journal_mode is RAM-dependent
 *    (resolveJournalMode: WAL on >2 GiB hosts — crow/mpa/server-b — DELETE only on
 *    ≤2 GiB like the cloud VM); a single UPDATE...RETURNING claim is atomic in BOTH
 *    modes (SQLite serializes writers). We NEVER hold a transaction across the
 *    (minutes-long) pi spawn — claim is one brief sync UPDATE, run is
 *    connection-free, finalize is one brief UPDATE.
 *  - CONCURRENCY (C3): jobs ride the same countLivePi()/maxPi budget as live
 *    turns + skill reviews, but with a RESERVED slot — a job is claimed only when
 *    countLivePi() < maxPi-1 (on a 2-slot node: only when idle), so a background
 *    job can never starve an interactive user turn.
 *  - REAPER (C3): a job pi is a normal `--mode rpc` child, so reapStalePi() culls
 *    it if it wedges past the 30-min hard age cap. JOB_TIMEOUT_MS is kept well
 *    under that cap so a healthy job closes itself first. A job whose host died
 *    mid-run is recovered (re-queued) up to MAX_JOB_ATTEMPTS, then failed — no
 *    infinite re-run loop.
 *  - PiRpc is imported LAZILY (avoids the static import cycle with bridge.mjs),
 *    exactly as skill_review.mjs does.
 */
import Database from "better-sqlite3";
import { mkdirSync, writeFileSync, appendFileSync, rmSync, existsSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { countLivePi, LIFECYCLE_DEFAULTS } from "./pi_lifecycle.mjs";
import { resolveModel } from "./model_resolver.mjs";
import { checkPiModel, PiModelUnavailableError } from "./pi-model-catalog.mjs";
import { piProviderIdHere } from "./pi_provider_id.mjs";
import { resolveSkills } from "./skill_resolver.mjs";
import { resolveCrowHome } from "./ext_registry.mjs";
import { writeBotMcp } from "./mcp_writer.mjs";
import { hasActorKey, presignActors } from "./actor-sig.mjs";
import { withSkillTools, botGrantsServer, withServiceBlocks, withSatelliteBlocks, shareWorkspaceRoots } from "./bot-world.mjs";
import { crowDefaultsBlock, readWritingRules } from "./crow-defaults.mjs";
import { turnScopeFor, WARN_UNSEALED_JOB } from "./service-blocks.mjs";
import { primeBareServerTools } from "./bare-server-tools.mjs";
import { mcpConfigDelivery } from "./mcp-delivery.mjs";
import { botsDbPath, botsProjectsRoot } from "./instance-paths.mjs";
// The project workspace pins kept OUTSIDE crow.db (#95 PR 0, F1): a share's workspace
// (`project_spaces.workspace_dir`, bot-writable) is judged against them, exactly as the
// channel turn's world builder does.
import { readWorkspacePins } from "../../servers/shared/project-workspace-pins.js";
import { BOT_JOBS_DDL, missingBotJobsColumns } from "./bot-jobs-schema.mjs";
// S26: the sealed-job writer/verifier, through the import-free seam (this module is bot-loadable;
// the host-only seal is installed by servers/shared/bot-job-seal.js, which bridge.mjs and the
// gateway import). With nothing installed a write throws and a claim holds every row.
import {
  botJobSealInstalled, claimBotJobSealed, insertBotJobSealedSync, listStaleBotJobClaimsSealed,
  pruneBotJobTombstonesSealed, pruneBotJobsSealed, recoverBotJobClaimSealed, releaseBotJobClaimSealed,
  retryPendingBotJobSpendsSealed, spendBotJobSealed, verifyBotJobSealed,
} from "../../servers/shared/bot-job-seam.js";
import { warmModel } from "./warm.mjs";
import { meterBotTurn } from "./metering.mjs";
import { isVoiceBotId, isVoiceBotDef } from "../../servers/shared/voice-bot.js";
import { betterSqliteDb, credConfigFromOperatorConfig, isDraftTool, recordDrafts, redactMcpConfig } from "../../servers/gateway/staged/recorder.js";

const JOB_TIMEOUT_MS = Number(process.env.PIBOT_JOB_TIMEOUT_MS || 600000); // 10 min, < 30-min reaper cap
const MAX_JOB_ATTEMPTS = Number(process.env.PIBOT_MAX_JOB_ATTEMPTS || 3);  // caps re-enqueue of abandoned jobs

// crow.db opened with busy_timeout only, NEVER a journal_mode pragma (a stray
// WAL flip is the documented SQLITE_BUSY trap — memory crowdb-wal-flip-new-consumers).
// Path resolved per call so CROW_DB_PATH (tests / MPA pinning) is always honored.
// Lazy self-heal: create bot_jobs on first connection in this process so installs
// that predate the table (init-db only re-runs on the 3-table completeness miss)
// work after a runner restart — mirrors pipeline-runner's ensurePipelineRunsTable.
// Idempotent (CREATE … IF NOT EXISTS); guarded so it runs at most once per process.
let _botJobsEnsured = false;

/**
 * Create the table if absent, then add any columns introduced after it
 * shipped. Both halves are idempotent, and an existing install has no other
 * path to a new column (the gateway re-runs init-db only when its 3-table
 * completeness check fails).
 * @param {import('better-sqlite3').Database} conn
 */
export function ensureBotJobsSchema(conn) {
  // Missing columns MUST be added before the DDL exec below: BOT_JOBS_DDL's
  // newest index is on card_id, and creating that index (before the ALTER
  // adds the column) throws "no such column: card_id" on a legacy table.
  // names.length === 0 means the table doesn't exist yet (a real table
  // always has >=1 column), so a fresh install skips straight to the DDL,
  // which creates it with card_id already present.
  const names = conn.prepare("PRAGMA table_info(bot_jobs)").all().map((r) => r.name);
  if (names.length) {
    for (const stmt of missingBotJobsColumns(names)) conn.exec(stmt);
  }
  conn.exec(BOT_JOBS_DDL);
}

function dbConn() {
  const d = new Database(botsDbPath());
  d.pragma("busy_timeout = 10000");
  if (!_botJobsEnsured) { try { ensureBotJobsSchema(d); _botJobsEnsured = true; } catch {} }
  return d;
}

function isAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

export function generateJobId() {
  return "job-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8);
}

/**
 * Make sure this process can seal and verify jobs (S26). The seal is installed by any host module
 * that imports servers/shared/bot-job-seal.js; on a runner process that has not loaded the bridge
 * yet (pibot-gateways@, the CLI) the bridge — the allow-listed host side — is what installs it.
 * @returns {Promise<boolean>}
 */
export async function ensureJobSeal() {
  if (botJobSealInstalled()) return true;
  try { await import("./bridge.mjs"); } catch { /* the claim then holds every row */ }
  return botJobSealInstalled();
}

/** The error an interrupted OWNER job carries (fixed): Crow never re-runs it on its own. */
export const JOB_INTERRUPTED_ERROR = "interrupted; re-queue from the board";

/** The error text a refused job carries (fixed; never anything from the row). */
export const JOB_REFUSED_ERROR = "refused: this job could not be verified, so it was not run";

/** A job id for a log line: the row is bot-writable, so only the safe id shape is printed. */
const safeJobId = (v) => (typeof v === "string" && /^[A-Za-z0-9._:-]{1,128}$/.test(v) ? v : "(unprintable id)");

/**
 * Enqueue a background job. Returns the job id. Callable from any process that
 * shares crow.db (the gateway's crow_delegate does its own libsql INSERT; this
 * is for the pi-bots side, the cron scheduler, and the CLI).
 * @param {{bot_id, goal, deliver_to?, source?, schedule_id?, escalate?, job_id?}} opts
 */
export function enqueueJob(opts) {
  const c = dbConn();
  try {
    // principal stays NULL (not the owner's turn): plan decision 1 ("only my own turns"). Nothing that
    // reaches this enqueue (the cron scheduler, the CLI, the pi-bots side) records who asked, so its jobs
    // never use the owner's connected accounts (Known bound: schedules record no creator). Stale-claim
    // recovery re-queues the SAME row, so an owner job keeps its own principal.
    // S26: the row is SEALED (job_mac + generation) through the one writer, or not written at all.
    const job = insertBotJobSealedSync(c, {
      job_id: opts.job_id || generateJobId(),
      bot_id: opts.bot_id, goal: opts.goal, deliver_to: opts.deliver_to ?? null,
      source: opts.source || "manual", schedule_id: opts.schedule_id ?? null, escalate: !!opts.escalate,
    });
    return job.job_id;
  } finally { c.close(); }
}

/** Read a job's status (the crow_job_status path). */
export function jobStatus(job_id) {
  const c = dbConn();
  try {
    return c.prepare(
      "SELECT job_id, bot_id, status, result, error, tool_calls, attempts, created_at, started_at, ended_at " +
      "FROM bot_jobs WHERE job_id=?"
    ).get(job_id) || null;
  } finally { c.close(); }
}

/**
 * Claim the oldest queued job THAT VERIFIES (S26), atomically.
 *
 * The queued rows are read and the chosen one is claimed inside ONE immediate write transaction
 * (better-sqlite3 `.immediate()`: BEGIN IMMEDIATE), so no other claimer — and not the boot
 * converter — can change a row between its verification and its claim. The row's `status` is only
 * bookkeeping (a bot can rewrite it); the HOST-SIDE generations file decides
 * (`claimBotJobSealed`): the row's MAC must verify and its entry must be `queued`, and the entry
 * becomes `claimed{pid, attempt}` — written and fsynced — BEFORE the row is claimed and anything
 * runs. So:
 *  - claimed: the row goes queued → running and is returned;
 *  - refused (no MAC on a converted box, a MAC that does not verify, a spent or missing entry —
 *    a finished job set back to 'queued'): spent, set 'refused' with a fixed error, ONE fixed log
 *    line — never claimed, and since it leaves 'queued' a later claim never looks at it again;
 *  - held (`hold`: the era not known yet, the key unusable, the file not writable, or the entry
 *    already `claimed` — a live run, or a dead one host recovery has not re-queued yet): left
 *    exactly as it is, and the next row is tried.
 * Returns the claimed row, or null.
 *
 * @param {number} [workerPid]
 * @param {{log?: (line: string) => void, onRefused?: (refused: Array<{job_id: string, reason: string}>) => void}} [o]
 */
export function claimNextJob(workerPid = process.pid, { log = (m) => console.warn("[job-runner] " + m), onRefused = null } = {}) {
  const c = dbConn();
  const refused = [];
  let held = 0;
  let claimed = null;
  let fileClaim = null; // a file claim not yet matched by the row's claim (released on a throw)
  try {
    const claimTx = c.transaction(() => {
      const rows = c.prepare("SELECT * FROM bot_jobs WHERE status='queued' ORDER BY created_at, rowid LIMIT 200").all();
      for (const row of rows) {
        const v = claimBotJobSealed(row, { pid: workerPid });
        if (v.ok) {
          fileClaim = v.reason === "pre-era" ? null : String(row.job_id);
          const got = c.prepare(`
            UPDATE bot_jobs
               SET status='running', worker_pid=?, started_at=datetime('now'),
                   claimed_at=datetime('now'), attempts=attempts+1
             WHERE job_id=? AND status='queued'
            RETURNING *
          `).get(workerPid, row.job_id) || null;
          if (got) { fileClaim = null; return got; }
          if (fileClaim) { releaseBotJobClaimSealed(fileClaim, workerPid); fileClaim = null; }
          continue;
        }
        if (v.hold) { held += 1; continue; }
        // Spent FIRST (the file is the authority), then the row's terminal status.
        spendBotJobSealed(String(row.job_id));
        c.prepare("UPDATE bot_jobs SET status='refused', error=?, ended_at=datetime('now') WHERE job_id=? AND status='queued'")
          .run(JOB_REFUSED_ERROR, row.job_id);
        refused.push({ job_id: String(row.job_id), reason: String(v.reason || "unverified") });
      }
      return null;
    });
    try {
      claimed = claimTx.immediate();
    } catch (err) {
      if (fileClaim) releaseBotJobClaimSealed(fileClaim, workerPid);
      throw err;
    }
  } finally { c.close(); }
  for (const r of refused) {
    try { log(`refused job ${safeJobId(r.job_id)}: it could not be verified (${r.reason}); it was not run`); } catch { /* a logger must not matter */ }
  }
  if (held) noteHeld(held, log);
  if (refused.length && typeof onRefused === "function") {
    try { onRefused(refused); } catch { /* never the claim's failure */ }
  }
  return claimed;
}

let heldNotedAt = 0;
/** One line per 24 h: queued jobs are waiting because they cannot be judged yet. */
function noteHeld(n, log) {
  const t = Date.now();
  if (t - heldNotedAt < 24 * 60 * 60 * 1000) return;
  heldNotedAt = t;
  try { log(`${n} queued job(s) are waiting: they cannot be verified yet (the gateway has not converted its jobs, or its key is unusable)`); } catch { /* ignore */ }
}

/**
 * Recover jobs left 'running' by a host that died mid-run: re-queue up to MAX_JOB_ATTEMPTS, then
 * fail. A still-alive worker's job is left untouched (it's legitimately running). This is what
 * prevents the reaper-kill → re-run infinite loop: a wedged/reaped job's host is usually still
 * alive, so it is NOT re-queued here; only genuinely abandoned jobs are, and only up to the cap.
 *
 * S26: for a SEALED job the host-side generations file decides, never the row (whose status,
 * worker_pid and attempts a bot can rewrite): `recoverBotJobClaimSealed` moves an entry
 * `claimed` → `queued` only when its claimer's pid is dead, counting attempts from the FILE, and
 * spends it at the cap. The row's status follows the file. A legacy (pre-era, unsealed) row keeps
 * the old row-based rule. A sealed 'running' row with a dead worker that the file does not hold as
 * that worker's claim is set 'refused' (bookkeeping only: nothing is re-queued for it).
 *
 * Track 0: a job going terminal is the whole release — the dispatcher never
 * wrote the card, so an abandoned job needs no card rescue; the lock predicate
 * stops reporting the card held the moment the row is terminal.
 */
export async function recoverStaleClaims(log = () => {}, { bridge = null, notifyFailure = defaultNotifyJobFailure, notifyInterrupted = defaultNotifyJobInterrupted, now = Date.now } = {}) {
  const c = dbConn();
  const abandoned = []; // no-card jobs that just went terminal; belled after the connection closes
  const interrupted = []; // OWNER jobs whose run was cut off: never re-queued, one bell for all
  const fail = (r, error) => c.prepare("UPDATE bot_jobs SET status='failed', error=?, ended_at=datetime('now') WHERE job_id=? AND status IN ('running','queued')")
    .run(error, r.job_id);
  const abandon = (r, attempts) => {
    fail(r, "abandoned: worker died, max attempts reached");
    log(`job ${safeJobId(r.job_id)} failed — abandoned, ${attempts} attempts` +
      (r.card_id != null ? `; card ${r.card_id} is unlocked — if it reads in_progress, nothing is working it` : ""));
    if (r.card_id == null) abandoned.push(r);
  };
  // Crow never re-runs the owner's own turn by itself (lane B I2): an interrupted owner job is
  // spent (by the file's recovery, or below for a legacy row), failed, and the owner told.
  const interrupt = (r) => {
    fail(r, JOB_INTERRUPTED_ERROR);
    log(`job ${safeJobId(r.job_id)} was the owner's turn and its worker died; it was not re-queued (re-queue it from the board)`);
    interrupted.push(String(r.job_id));
  };
  try {
    // 1. Sealed jobs: the file's dead claims. Each one is read, judged and written under ONE
    //    immediate write transaction, so its row cannot change between the file's verdict and the
    //    row's UPDATE. A dead claim whose row already reads terminal (the run finished; its spend
    //    was lost) is spent, never re-queued, and the re-queue itself only moves a RUNNING row.
    for (const stale of listStaleBotJobClaimsSealed()) {
      c.transaction(() => {
        const row = c.prepare("SELECT * FROM bot_jobs WHERE job_id=?").get(stale.jobId) || null;
        const res = recoverBotJobClaimSealed(row, { jobId: stale.jobId, maxAttempts: MAX_JOB_ATTEMPTS });
        if (res.action === "requeued" && row) {
          const moved = c.prepare("UPDATE bot_jobs SET status='queued', worker_pid=NULL, started_at=NULL, claimed_at=NULL WHERE job_id=? AND status='running'").run(row.job_id).changes;
          log(`recovered abandoned job ${safeJobId(row.job_id)} (worker pid ${stale.pid} dead) → re-queued (attempt ${res.attempt}/${MAX_JOB_ATTEMPTS})` + (moved ? "" : " (its row already read queued)"));
        } else if (res.action === "spent" && row) {
          if (res.reason === "max-attempts") abandon(row, res.attempt);
          else if (res.reason === "owner-interrupted") interrupt(row);
          else if (res.reason === "row-finished") log(`job ${safeJobId(row.job_id)}: its worker died after it finished; spent, not re-queued`);
          else {
            c.prepare("UPDATE bot_jobs SET status='refused', error=?, ended_at=datetime('now') WHERE job_id=? AND status IN ('running','queued')")
              .run(JOB_REFUSED_ERROR, row.job_id);
            log(`refused job ${safeJobId(row.job_id)}: its worker died and its row could not be verified; it was not re-queued`);
          }
        }
      }).immediate();
    }
    // 2. Rows still 'running' under a dead worker.
    const rows = c.prepare("SELECT * FROM bot_jobs WHERE status='running'").all();
    for (const r of rows) {
      if (isAlive(r.worker_pid)) continue; // host still running it — leave alone
      const sealedRow = typeof r.job_mac === "string" && r.job_mac !== "";
      if (sealedRow) {
        const v = verifyBotJobSealed(r, { live: true, claimedBy: Number(r.worker_pid) });
        if (v.ok || v.hold) continue; // the file's own claim: step 1 handles it (or cannot judge now)
        c.prepare("UPDATE bot_jobs SET status='refused', error=?, ended_at=datetime('now') WHERE job_id=? AND status='running'")
          .run(JOB_REFUSED_ERROR, r.job_id);
        log(`refused job ${safeJobId(r.job_id)}: it read 'running' under a dead worker that never claimed it (${v.reason})`);
        continue;
      }
      // A legacy, unsealed row: only before the era (the claim refuses it after).
      const v = verifyBotJobSealed(r, { live: true });
      if (v.hold) continue;
      if (!v.ok) {
        c.prepare("UPDATE bot_jobs SET status='refused', error=?, ended_at=datetime('now') WHERE job_id=? AND status='running'")
          .run(JOB_REFUSED_ERROR, r.job_id);
        log(`refused job ${safeJobId(r.job_id)}: it could not be verified (${v.reason}); it was not re-queued`);
        continue;
      }
      if (r.principal === "owner") {
        spendBotJobSealed(String(r.job_id));
        interrupt(r);
      } else if (r.attempts < MAX_JOB_ATTEMPTS) {
        c.prepare("UPDATE bot_jobs SET status='queued', worker_pid=NULL, started_at=NULL, claimed_at=NULL WHERE job_id=? AND status='running'").run(r.job_id);
        log(`recovered abandoned job ${safeJobId(r.job_id)} (worker pid ${r.worker_pid} dead) → re-queued (attempt ${r.attempts}/${MAX_JOB_ATTEMPTS})`);
      } else {
        abandon(r, r.attempts);
      }
    }
  } finally { c.close(); }
  for (const r of abandoned) await ringJobFailureBell(r, { log, notifyFailure, now });
  if (interrupted.length) {
    try { await notifyInterrupted({ job_ids: interrupted }); }
    catch (e) { try { log(`job-interrupted bell failed (non-fatal): ${(e && (e.code || e.name)) || "error"}`); } catch { /* ignore */ } }
  }
}

/** The statuses finalizeJob writes: terminal only (S26: it can never re-queue or re-run a job). */
const FINAL_STATUSES = Object.freeze(["completed", "failed"]);

export function finalizeJob(job_id, { status, result, error, tool_calls, pi_session_id } = {}) {
  if (!FINAL_STATUSES.includes(status)) throw new TypeError(`finalizeJob needs a terminal status (${FINAL_STATUSES.join(" or ")})`);
  // S26: SPENT FIRST — the host file is the authority, so a finished job is unclaimable before its
  // row says it is finished. A spend the file cannot take leaves a tombstone (fail closed); if not
  // even that can be written, spendBotJob logs one line and keeps it in memory: every tick retries
  // it, and this process never claims it meanwhile.
  spendBotJobSealed(job_id);
  const c = dbConn();
  try {
    c.prepare(
      "UPDATE bot_jobs SET status=?, result=?, error=?, tool_calls=?, pi_session_id=?, ended_at=datetime('now') WHERE job_id=?"
    ).run(status, result == null ? null : result, error == null ? null : error,
      tool_calls == null ? null : tool_calls, pi_session_id == null ? null : pi_session_id, job_id);
  } finally { c.close(); }
}

const PRUNE_INTERVAL_MS = 10 * 60 * 1000;
const PRUNE_MAX_PER_PASS = 500;
let lastPruneAt = 0;
/**
 * Bounded upkeep of the generations file, at most once per PRUNE_INTERVAL_MS per process: spent
 * entries past their retention are removed, plans whose INSERT never landed are marked spent;
 * a queued or claimed entry is never touched (`pruneBotJobLive`). Never throws.
 * @returns {{skipped: true} | {pruned: number}}
 */
export function maybePruneJobEntries({ now = Date.now() } = {}) {
  if (lastPruneAt && now - lastPruneAt < PRUNE_INTERVAL_MS) return { skipped: true };
  lastPruneAt = now;
  let c;
  try {
    c = dbConn();
    const stmt = c.prepare("SELECT status FROM bot_jobs WHERE job_id=?");
    const changed = pruneBotJobsSealed((id) => stmt.get(id)?.status ?? null, { now, max: PRUNE_MAX_PER_PASS });
    const tombs = pruneBotJobTombstonesSealed({ now, max: PRUNE_MAX_PER_PASS });
    return { pruned: changed.length, tombstones: tombs.length };
  } catch {
    return { pruned: 0 };
  } finally {
    try { c?.close(); } catch { /* closed */ }
  }
}

/**
 * Staged sends (spec §12.1): record this job turn's Gmail drafts. A job has no chat to push into, so
 * each row notifies (`Draft ready to review`) and links to its card. Job turns have no taint record
 * to consult — a job's goal can carry outside text — so they fail closed and are always tainted.
 * Never throws: the recorder logs one line (tool name + code) and the job carries on.
 */
async function recordJobDrafts({ calls, credConfig, log, job }) {
  if (!Array.isArray(calls) || !calls.some((c) => c && isDraftTool(c.tool))) return [];
  let conn = null;
  try {
    conn = dbConn();
    return await recordDrafts(betterSqliteDb(conn), calls, {
      channel: "gmail",
      jobId: job.job_id,
      cardId: job.card_id == null ? null : job.card_id,
      botId: job.bot_id,
      credConfig,
      tainted: true,
      notify: true,
      log,
    });
  } catch (e) {
    log("staged draft not recorded: " + ((e && typeof e.code === "string" && e.code) || "error"));
    return [];
  } finally {
    if (conn) { try { conn.close(); } catch { /* already closed */ } }
  }
}

function buildJobPrompt(goal) {
  return [
    "You are running a BACKGROUND job for the user — no one is waiting on this exact",
    "reply in real time, so do the work thoroughly before answering. Use your tools",
    "as needed to accomplish the goal.",
    "",
    "GOAL:",
    String(goal || "").slice(0, 8000),
    "",
    "When finished, reply with a concise summary of the outcome (what you did and the",
    "result). If a result is meant to be read back to the user, make the summary",
    "self-contained.",
  ].join("\n");
}

/**
 * Execute a card job by delegating to the bridge entry point that already owns
 * the behaviour, and map the bridge's action union onto runJob's
 * {result, toolCalls, sessionId} contract.
 *
 * WHY THIS EXISTS (safety property, not style): the generic runJob body below
 * spawns the bot under the bot's OWN permission policy, with a bare goal string
 * and an empty temp session dir. A card job run that way would silently lose
 * the card prompt (project context block + card number + current board status
 * + the current board_plans record) and the board_report_result terminal-state
 * contract (D-T1.5). Routing here is what keeps those.
 *
 * Planning (D-T1.7): `card_action==='plan'` retired with plan_ref/planCard —
 * plans are board_plans records now, edited via board_save_plan/
 * board_approve_plan (the drawer, or a chat turn), never a dispatched job. A
 * card job is execution, full stop.
 */
async function runCardJob(job, { log, bridge }) {
  const cardId = Number(job.card_id);
  if (!Number.isInteger(cardId) || cardId <= 0) throw new Error("card job has no usable card_id");
  return await runCardExecute(job, { log, bridge });
}

/**
 * Card EXECUTION: call handleInbound in-process with the exact payload
 * `servers/gateway/routes/bot-board-api.js` POST /card/:id/execute enqueues
 * onto the job rail (before this branch, that route spawned a detached
 * `bridge.mjs --inject` child that sent this same payload; the job rail now
 * carries it here instead). We do not compose a prompt here — handleInbound
 * builds it, and a second copy is exactly how the dispatcher drifts from the
 * bridge.
 *
 * Escalation rides the same inbound-only `!escalate` token an operator types:
 * handleInbound detects it on the RAW message and strips it before the prompt is
 * built, so the model text is identical either way (model_resolver.ESCALATE_RE /
 * stripEscalateToken). No second escalation mechanism is introduced.
 *
 * `job_id` (D-T1.5, Task 7 — the missing link): threaded into handleInbound so
 * it reaches buildBotWorld -> writeBotMcp -> the board entry's X-Crow-Job-Id
 * header. Without it, a job-dispatched turn's board_report_result auto-move
 * can never match this job's OWN bot_jobs row in the lock-exemption check
 * (card-service.js's lockExemptMatches, job rail) — the report would still
 * record, but a gated->auto move (or any lock-respecting write) would 409
 * against the job's own still-live lock.
 */
async function runCardExecute(job, { log, bridge }) {
  const cardId = Number(job.card_id);
  const replies = [];
  const r = await bridge.handleInbound({
    bot_id: job.bot_id,
    gateway_type: "board",
    gateway_thread_id: "board-card-" + cardId,
    user_message: (job.escalate ? "!escalate " : "") + "execute #" + cardId,
    job_id: job.job_id,
    log,
    sendReply: async (t) => { replies.push(String(t == null ? "" : t)); },
  });
  const action = r && r.action;
  // Staged sends: the bridge skipped this turn (it carries a job_id), so the job records it here with
  // its own job_id + card_id — on a FAILED turn too, which is why the bridge reports `toolCalls` on
  // its error result. handleInbound built its own world, so the credential is named from the
  // operator's config (the files that world's MCP blocks are minted from).
  const calls = Array.isArray(r && r.toolCalls) ? r.toolCalls : [];
  if (action === "error") {
    await recordJobDrafts({ calls, credConfig: credConfigFromOperatorConfig(), log, job });
    throw new Error("card execute failed: " + ((r && r.error) || "unknown bridge error"));
  }
  if (action === "deferred") {
    return { result: "deferred: " + ((r && r.reason) || "unknown"), toolCalls: 0, sessionId: null };
  }
  // 'executed' | 'asked' | 'noop-done' | 'stopped' — all non-failures. Each one
  // sends its own text through sendReply, so the captured reply IS the result.
  await recordJobDrafts({ calls, credConfig: credConfigFromOperatorConfig(), log, job });
  return {
    result: replies.join("\n\n").trim() || (r && r.replyPreview) || "(" + (action || "no action") + ")",
    toolCalls: calls.length,
    sessionId: (r && r.piSessionId) || null,
  };
}

/**
 * Drive one bot pi turn on the job's goal, detached, and capture the result.
 * Runs the bot with its REAL persona/skills/tools (writeBotMcp + def tools) in a
 * throwaway session dir (clean, isolated — like skill_review). Never holds a DB
 * connection. Returns { result, toolCalls, sessionId, model }.
 *
 * A CARD job (source='card') never reaches that generic body — it delegates to
 * the bridge; see runCardJob. `bridge` is injectable so tests can prove the
 * routing without spawning a real engine.
 */
/** S2 (M1): the actor a generic job's phone block is signed as. The bot is
 *  attributed (it can follow up on its own calls); the "job" gateway has no
 *  delivery target, so results stay notify-only. jobId also reaches the board
 *  block (X-Crow-Job-Id, signed over bot + job) so board_mutations.job_id
 *  records which job made a call. Signed in-gateway with the actor key; a
 *  key-less host presigns through POST /internal/actor-sign (presignActors). */
export function jobActor(job) {
  return { botId: job.bot_id, threadId: "job-" + job.job_id, gatewayType: "job", jobId: job.job_id };
}

export async function runJob(job, { log = () => {}, bridge: injectedBridge = null, repoSkillsDir = undefined, probe = undefined } = {}) {
  // loadBot is exported from bridge.mjs (S1). Lazy-import the whole module so we
  // also get PiRpc without a static cycle.
  // The Crow voice bot takes no background jobs, from any producer. Refused
  // before any bot load or pi spawn; the throw fails the job (runAndFinalize).
  if (isVoiceBotId(job.bot_id)) throw new Error(`'${job.bot_id}' cannot take background jobs`);
  const bridge = injectedBridge || await import("./bridge.mjs");

  // Card jobs delegate to the bridge, which owns the prompt, stranding
  // recovery and the audit entry. Branch BEFORE any generic setup — running a
  // card through the body below silently drops all of it.
  //
  // The gate is DELIBERATELY redundant — declarative (source) OR structural
  // (card_id). Nothing validates source on the way in: enqueueJob passes
  // opts.source straight through and the DDL carries no CHECK, so a row with
  // card_id set but source NULL / 'Card' / 'board' would fall through to the
  // generic body and run board work under the bot's OWN permission policy with
  // a bare goal string — exactly the regression this routing exists to
  // prevent. A safety floor must not rest on one caller typing one string
  // literal correctly, so belt-and-braces beats minimal here. Widening is safe:
  // the only other card-aware dispatcher (bundles/pm-workspace/server/dispatch.js)
  // writes source='chat' and keeps its card id in pm_bot_dispatches, never in
  // bot_jobs.card_id, so no existing producer is caught by the card_id arm.
  if (job.source === "card" || job.card_id != null) return await runCardJob(job, { log, bridge });

  const bot = bridge.loadBot(job.bot_id); // throws on unknown/disabled
  if (isVoiceBotDef(bot.def)) throw new Error(`'${job.bot_id}' cannot take background jobs`);
  const crowHome = resolveCrowHome();
  // The same repo-skill tool union as a channel turn (bot-world.mjs), on a
  // copy, before the skills are inlined and writeBotMcp runs, so the job's
  // MCP config and tool csv use it.
  const def = await withSkillTools(bot.def, { crowHome, log, repoSkillsDir });
  // Phase 1 bot↔project shares. A job builds its OWN MCP config and its OWN PiRpc below, so it is
  // the same read a channel turn does (bot-world.mjs): the live shares are read once here for the
  // file roots, and holdsShare (below) keeps the remote-proxy blocks out of the job's config.
  // The projects area (botsProjectsRoot, the anchor project creation writes under) is the allowlist
  // a share's workspace_dir and each of its entries must really sit in; outside it, nothing. AND
  // the workspace must be the one PINNED for that share's project outside crow.db (#95 PR 0, F1) —
  // the same judgement bot-world.mjs makes, through the same function, so a repointed share row
  // grants no root on a job turn either. A store that cannot be read drops every share.
  // Never throws: no shares (or an older DB) is an empty list.
  let jobShares = [];
  try {
    if (typeof bridge.loadBotShares === "function") jobShares = bridge.loadBotShares(job.bot_id) || [];
  } catch { jobShares = []; }
  const jobShareRoots = shareWorkspaceRoots(jobShares, {
    crowHome, projectsRoot: botsProjectsRoot(), log, botId: job.bot_id,
    workspacePins: readWorkspacePins({ crowHome }),
  });
  // holdsShare is NOT jobShares.length > 0: that list drives the file roots and leaves out
  // archived/tombstoned projects, while the remote-proxy rule is "does the bot hold any live
  // project_bot_shares row" — the same rule the channel world, the regen panel and the server-side
  // share checks apply (bridge.mjs botHoldsLiveShareSync, fail closed on a read error). A bridge
  // injected by a test without the mirror keeps the list's answer.
  let holdsShare = jobShares.length > 0;
  try {
    if (typeof bridge.botHoldsLiveShareSync === "function") holdsShare = bridge.botHoldsLiveShareSync(job.bot_id) === true;
  } catch { holdsShare = true; }
  const sessionDir = mkdtempSync(join(tmpdir(), "pibot-job-"));
  mkdirSync(join(sessionDir, "sessions"), { recursive: true });
  try {
    const sysFile = join(sessionDir, "job-sys.md");
    writeFileSync(sysFile, def.system_prompt || "You are a Crow bot.", { mode: 0o600 });
    // Crow defaults, as on a channel turn (bot-world.mjs prepareSpawn).
    appendFileSync(sysFile, "\n\n" + crowDefaultsBlock({ writingRules: readWritingRules(), boardOn: botGrantsServer(def, "board"), browserOn: botGrantsServer(def, "browser") }));
    const { sections } = resolveSkills(def.skills || [], { crowHome });
    for (const s of sections) appendFileSync(sysFile, "\n\n" + s.text);

    // Per-job MCP config so the bot has its configured tools. Remote disabled for
    // background jobs (no peer fan-out without an explicit live operator turn).
    // S6-CROW: in fd mode (mcp-delivery.mjs) nothing is written to the
    // /tmp/pibot-job-* dir — PiRpc pipes the built JSON to pi instead.
    const mcpDelivery = mcpConfigDelivery();
    let mcpConfig = null;
    let coreInertBlocks = null;
    let noDb = false; // core doors all-or-nothing decision (writeBotMcp), handed to the contain plan
    // Item 46 PR-B: a key-less host (the pibot-bridge@ tick drains jobs) asks
    // its gateway's loopback signing relay for this job's phone signature; the
    // key never reaches it. The gateway signs only for a running job of this
    // bot, and only its own (bot, "job-<id>", "job") tuple. Never throws.
    if (!hasActorKey()) {
      // "sync" (F1 §3.6, T14): the bot sync door's actor, which this job's crow-memory / ramble
      // stdio blocks carry in their env, presigned like the phone signature above.
      await presignActors({ gatewayUrl: "http://127.0.0.1:" + (process.env.CROW_GATEWAY_PORT || 3001), ...jobActor(job), jobId: job.job_id, kinds: ["bot", "sync"] });
    }
    try {
      const w = writeBotMcp(def, { sessionDir, crowHome, remoteEnabled: false, peerGatewayUrls: {}, ...jobActor(job), displayName: bot.display_name,
        holdsShare,
        write: mcpDelivery === "file",
        // Task 2.3: a sealed add-on's values may only reach a child on the config fd
        // (mcp-delivery.mjs) — hydrate there, never for a file.
        addonKeys: mcpDelivery === "fd" ? "hydrate" : "omit" });
      mcpConfig = (w && w.json) || null;
      noDb = !!(w && w.noDb === true);
      coreInertBlocks = (w && w.coreDoorsDecision && w.coreDoorsDecision.inertBlocks) || null;
      if (w && w.coreDoorsDecision && w.coreDoorsDecision.warning) log(w.coreDoorsDecision.warning);
      // The shared-storage line a channel turn logs too (mcp_writer.mjs): a background job on a
      // file-delivery host must show its degraded storage, not bury it in a silent fallback.
      if (w && w.sharedStorage && w.sharedStorage.note) log(w.sharedStorage.note);
    } catch (e) { log("job mcp.json write skipped (non-fatal): " + ((e && e.message) || e)); }
    // Project services (Task 18): the owner's connected accounts as labelled blocks, only for a
    // job whose principal is 'owner' and which THIS process claimed (`job` is claimNextJob's
    // RETURNING row): the scope is j:<job_id>@<this pid>, the tuple jobActor's. A cron, schedule
    // or bot-made job (principal NULL) gets none. The seam asks a key-less host's relay for the
    // service signature in its own request (never in the "bot" presign above).
    const svcPrep = { piRpcOpts: { def, mcpConfig, mcpDelivery } };
    {
      // S26: the claimed row itself (RETURNING *), re-verified: only a sealed, live owner job is the owner's.
      const turn = turnScopeFor({ gatewayType: "job", jobId: job.job_id, job });
      if (turn.unsealed) log(WARN_UNSEALED_JOB);
      const jobWorld = { def, crowHome, projectId: bot.project_id == null ? null : Number(bot.project_id), bot, gatewayType: "job", mcpDelivery, mcpConfig };
      await withServiceBlocks(
        jobWorld,
        svcPrep,
        { scopeRef: turn.scopeRef, ownerTurn: turn.ownerTurn, notClaimer: !!turn.notClaimer, log, actor: { ...jobActor(job), jobId: job.job_id } },
      );
      // Satellite tools (SAT-7 part B): a granted satellite bundle's block, for an owner job
      // (or for any job of a bot the owner opted in, Q2). The relay signs this kind only for an
      // owner job this process claimed (helper spec §4.4), so a cron job gets no block at all and
      // the seam logs why.
      await withSatelliteBlocks(jobWorld, svcPrep,
        { scopeRef: turn.scopeRef, ownerTurn: turn.ownerTurn, notClaimer: !!turn.notClaimer, log, actor: { ...jobActor(job), jobId: job.job_id } });
      mcpConfig = svcPrep.piRpcOpts.mcpConfig;
    }
    // S6-CROW: a project bot's background job reads its project workspace,
    // exactly like its channel turns (bot-read-paths.mjs). No project => none.
    let projectWorkspaceDir = null;
    if (bot.project_id != null && typeof bridge.loadProjectSpace === "function") {
      try {
        const space = bridge.loadProjectSpace(Number(bot.project_id));
        projectWorkspaceDir = (space && space.workspace_dir) || null;
      } catch (e) { log("job project lookup failed (non-fatal): " + ((e && e.message) || e)); }
    }

    const resolved = await resolveModel(def, { escalate: !!job.escalate });
    // M2: fail the job before spawning when pi cannot use the resolved model.
    const piCheck = await checkPiModel(resolved);
    if (!piCheck.ok) throw new PiModelUnavailableError(piCheck.message);
    const piProvider = piProviderIdHere(resolved.provider);
    if (piProvider == null) throw new PiModelUnavailableError(`model "${resolved.provider}/${resolved.model}" is not available to the bot engine`);
    log(`job ${job.job_id} bot=${job.bot_id} model=${resolved.key}`);

    // Warm the bundle (no-op for cloud/already-resident) before the turn.
    // (No tool-budget preflight on this goal-job path yet — card jobs go
    // through handleInbound, which has one; an over-cap goal job still fails
    // as the provider's 400.)
    await warmModel(resolved.provider, log);

    // A BARE crow_mcp entry (e.g. "studio") expands to that server's real tool names only
    // from the listing taken BEFORE PiRpc pins `--tools` (toolAllowlist reads the snapshot it
    // is handed, synchronously). The returned map is passed to PiRpc below, so this job's
    // --tools csv is built from exactly the listing taken here. Never throws: an unlistable
    // server keeps today's spelling. `probe` is the test seam.
    const bareServerTools = await primeBareServerTools(def, { crowHome, log, probe });
    // A contained job decides its provider doors synchronously inside PiRpc, from the vouch
    // cache, which starts empty in this process: a scheduled job that is the first spawn
    // after a restart lost its door to a Docker-run model. Fill it first, bounded.
    const pi = await bridge.spawnPiRpc({
      def, sessionDir, resolved, piProvider, selfAuthoringDir: null,
      piSessionId: null, appendSystemPromptFile: sysFile,
      projectWorkspaceDir, projectId: bot.project_id != null ? Number(bot.project_id) : null, mcpDelivery, mcpConfig, noDb, coreInertBlocks, botId: job.bot_id,
      // Share-derived file roots, fixed at this spawn (see the jobShares read above).
      // extraWritePaths only when a `read_write` share contributed one: a present-but-empty list
      // would rewrite write_paths and add the key to a def whose policy never carried it.
      extraReadPaths: jobShareRoots.read,
      ...(jobShareRoots.write.length ? { extraWritePaths: jobShareRoots.write } : {}),
      // The listing above is a snapshot of every bare entry's real tool names ({} when the
      // def has none): PiRpc's --tools assembly reads it, never the module cache.
      bareServerTools,
      serviceBlocks: svcPrep.piRpcOpts.serviceBlocks || null,
      serviceSkippedTools: svcPrep.piRpcOpts.serviceSkippedTools || [],
      satelliteBlocks: svcPrep.piRpcOpts.satelliteBlocks || null,
    });
    try {
      const st0 = await pi.getState().catch(() => null);
      const stats0 = await pi.getSessionStats().catch(() => null);
      await pi.prompt(buildJobPrompt(job.goal), JOB_TIMEOUT_MS);
      const st1 = await pi.getState().catch(() => null);
      const stats1 = await pi.getSessionStats().catch(() => null);
      const sessionId = (st1 && st1.data && st1.data.sessionId)
        || (st0 && st0.data && st0.data.sessionId) || null;
      // Phase 1.4: meter the scheduled job turn (surface=bot). Best-effort —
      // never fails the job. dbConn() is busy_timeout-only (no WAL flip).
      try {
        const mconn = dbConn();
        try {
          await meterBotTurn({
            conn: mconn, statsBefore: stats0 && stats0.data, statsAfter: stats1 && stats1.data,
            resolved, surface: "bot", requestId: sessionId, log,
          });
        } finally { mconn.close(); }
      } catch (e) {
        log("[metering] job usage record failed (non-fatal): " + ((e && e.message) || e));
      }
      const text = pi.assistantText() || "(no reply)";
      const calls = pi.toolCalls();
      // Staged sends (spec §12.1): a goal job's drafts become rows too, with the
      // job id (and a card id, when the row carries one) for the Board.
      await recordJobDrafts({ calls, credConfig: redactMcpConfig(mcpConfig), log, job });
      return { result: text, toolCalls: calls.length, sessionId, model: resolved.key };
    } catch (e) {
      // Staged sends: a goal job whose turn failed after a draft tool ran (a prompt
      // timeout, a metering throw) still owns that draft. The calls are read here,
      // before the finally's close(); the recorder never throws.
      let failedCalls = [];
      try { failedCalls = pi.toolCalls(); } catch { failedCalls = []; }
      await recordJobDrafts({ calls: failedCalls, credConfig: redactMcpConfig(mcpConfig), log, job });
      throw e;
    } finally {
      await pi.close();
    }
  } finally {
    if (existsSync(sessionDir)) { try { rmSync(sessionDir, { recursive: true, force: true }); } catch {} }
  }
}

/**
 * Deliver a completed job's result per deliver_to JSON:
 *   { kind: "memory", memory_category? }                 → store as a Crow memory (inline)
 *   { kind: "poll" } | null                              → no push; caller reads bot_jobs.result
 *   { kind: "gmail",   to, reply_to?, subject?, thread } → reply on the Gmail thread
 *   { kind: "gateway", gateway_type, gateway_thread_id } → post to the socket channel
 *
 * memory/poll are transport-free and handled here. The CHANNEL kinds (gmail +
 * the socket gateways) are delegated to `deliverChannel` — the host-provided
 * callback (see gateways/deliver.makeChannelDeliverer) that owns the actual
 * Gmail CLI / SDK-REST send. When no deliverChannel is injected (e.g. a bare
 * detached worker), the result simply stays in bot_jobs.result for poll
 * retrieval rather than being lost.
 */
export async function deliverResult(job, text, { log = () => {}, deliverChannel = null } = {}) {
  let spec = null;
  try { spec = job.deliver_to ? JSON.parse(job.deliver_to) : null; } catch { spec = null; }
  const kind = (spec && spec.kind) || "poll";
  if (kind === "poll") return { delivered: "poll" };
  if (kind === "memory") {
    const c = dbConn();
    try {
      c.prepare("INSERT INTO memories (content, category, importance, tags, source) VALUES (?,?,?,?,?)")
        .run(text, (spec && spec.memory_category) || "bot-job", 6, "bot-job,automated", "bot-job:" + job.bot_id);
      log(`job ${job.job_id} → delivered to Crow memory`);
    } finally { c.close(); }
    return { delivered: "memory" };
  }
  if (kind === "gmail" || kind === "gateway") {
    if (!deliverChannel) {
      log(`job ${job.job_id} → ${kind} delivery deferred (no channel deliverer in this process); result kept for poll`);
      return { delivered: "deferred" };
    }
    return await deliverChannel(job, spec, text);
  }
  return { delivered: "none" };
}

/**
 * Record a job's effect on its bot's project workspace, at the two moments it
 * matters: `phase === "start"` commits whatever was already lying in the folder
 * (an outside edit, attributed `unattributed` / `outside-crow`) BEFORE the job
 * runs, so the job's own commit holds exactly its change; `phase === "end"`
 * commits the job's result with the bot's context and its job id (`card:<id>`
 * when the job carries a card, else `turn:job-<id>`), so the version is grouped
 * with everything else that job did.
 *
 * Lazy-imports the file-history module, so every other test of this module runs
 * without loading it. Wrapped whole: a bot with no project, a host without the
 * file history, a slow disk — none of it may fail or hold up the job. The only
 * cost a caller can see is the git timeouts.
 *
 * The commit is a TRY, not a wait: a 30-second lock budget, and a busy lock is
 * noted and skipped (`onNote` → `log`) so an in-flight erase can never park a bot
 * job behind it. The project is passed with its portable uuid so the history is
 * the CURRENT project's, and `isLive` re-reads the project row, so a job whose
 * project was purged mid-turn never re-creates its history.
 *
 * `commit` is the test seam: a caller (a test) may inject the commit function so
 * attribution and the busy path are provable without a git binary. It defaults to
 * the real `commitWorkspace`.
 *
 * @param {object} job        the claimed bot_jobs row
 * @param {"start"|"end"} phase
 * @param {{bridge?: object|null, log?: Function, commit?: Function}} [opts]
 * @returns {Promise<string|null>} the new version id, or null when nothing was recorded
 */
export async function commitJobWorkspace(job, phase, { bridge = null, log = () => {}, commit = null } = {}) {
  try {
    if (!job || !job.bot_id) return null;
    if (phase !== "start" && phase !== "end") return null;
    const b = bridge || (await import("./bridge.mjs"));
    if (typeof b.loadBot !== "function" || typeof b.loadProjectSpace !== "function") return null;
    const bot = b.loadBot(job.bot_id); // throws on unknown/disabled
    if (!bot || bot.project_id == null) return null;
    const space = b.loadProjectSpace(Number(bot.project_id));
    if (!space || !space.workspace_dir) return null;

    const project = {
      id: Number(space.id == null ? bot.project_id : space.id),
      uuid: space.uuid == null ? null : space.uuid,
      workspace_dir: space.workspace_dir,
    };
    // Never record into a project that was purged while this job ran.
    const isLive = async (candidate) => {
      const row = b.loadProjectSpace(Number(candidate.id));
      return Boolean(row) && String(row.uuid) === String(candidate.uuid);
    };
    const ctx = phase === "start"
      ? { authorKind: "unattributed", authorId: "outside-crow" }
      : {
          authorKind: "bot",
          authorId: job.bot_id,
          jobId: job.card_id != null ? `card:${job.card_id}` : `turn:job-${job.job_id}`,
        };
    const message = phase === "start"
      ? "Update"
      : `${bot.display_name || job.bot_id} finished a job`;
    const doCommit = commit || (await import("../../servers/shared/history/workspace-history.js")).commitWorkspace;
    const sha = await doCommit(project, ctx, message, {
      isLive,
      lockWaitMs: 30_000,
      onNote: (note) => {
        try { log(`job ${job.job_id} workspace history skipped (${note})`); } catch { /* log is best effort */ }
      },
    });
    return sha || null;
  } catch (e) {
    try { log("job workspace history skipped (non-fatal): " + ((e && e.message) || e)); } catch { /* log is best effort */ }
    return null;
  }
}

/**
 * Run one claimed job to completion and finalize it — the body shared by
 * tickJobs and the --run-once CLI branch, so the terminal-path handling
 * exists exactly once. A failed card job needs no card rescue (Track 0: the
 * dispatcher never wrote the card; going terminal releases the lock).
 *
 * A project bot's workspace is committed on both sides of the turn: before it
 * runs (the outside edits belong to nobody in Crow) and after it ends, success
 * or failure, before the job is finalized.
 * @returns {Promise<{status:string, result:string|null, error:string|null}>}
 */
async function runAndFinalize(job, { log = () => {}, bridge = null, notifyFailure = defaultNotifyJobFailure, now = Date.now } = {}) {
  await commitJobWorkspace(job, "start", { bridge, log });
  let outcome;
  try {
    const r = await runJob(job, { log, bridge });
    outcome = { status: "completed", result: r.result, error: null, tool_calls: r.toolCalls, pi_session_id: r.sessionId };
  } catch (e) {
    outcome = { status: "failed", result: null, error: String((e && e.message) || e), tool_calls: null, pi_session_id: null };
  }
  await commitJobWorkspace(job, "end", { bridge, log });
  finalizeJob(job.job_id, outcome);
  if (outcome.status === "failed" && job.card_id != null) {
    // Track 0: no card rescue (dispatch never wrote the card) — but the BOT
    // may have written in_progress before dying, and an unlocked in-progress
    // card looks exactly like live work. Say so, loudly, so the operator
    // re-dispatches or moves it instead of waiting on nothing.
    log(`job ${job.job_id} failed — card ${job.card_id} is unlocked; if it reads in_progress, nothing is working it (re-dispatch or move it)`);
  }
  if (outcome.status === "failed" && job.card_id == null) {
    await ringJobFailureBell(job, { log, notifyFailure, now });
  }
  return outcome;
}

const DAY_MS = 86400000;

// One bell per bot per UTC day for a failed no-card job. In-memory: the gateway
// runtime and the supervised runner are each one long-lived process, so a
// restart may ring once more, which is acceptable. Entries older than 2 days are
// dropped on insert.
const notifiedJobFailures = new Map();

/**
 * The dashboard language, read straight from dashboard_settings; "en" when unreadable.
 * Copied from readLanguage in servers/gateway/bundle-first-admin.js: this runner lives
 * outside the gateway and bot-reachable scripts do not import gateway code.
 */
async function readNoticeLanguage(db) {
  try {
    const { rows } = await db.execute({ sql: "SELECT value FROM dashboard_settings WHERE key = 'language'", args: [] });
    const v = rows?.[0]?.value;
    return v === "es" || v === "en" ? v : "en";
  } catch {
    return "en";
  }
}

/**
 * Default owner notifier: one in-app bell. Fixed title and a fixed body sentence (EN/ES by the
 * dashboard language) — never the error text, never job details.
 */
async function defaultNotifyJobFailure({ bot_id, job_id }) {
  const { createDbClient } = await import("../../servers/db.js");
  const { createNotification } = await import("../../servers/shared/notifications.js");
  let db;
  try {
    db = createDbClient();
    const es = (await readNoticeLanguage(db)) === "es";
    await createNotification(db, {
      type: "attention",
      source: "pi-bots",
      priority: "normal",
      title: es ? `El turno de ${bot_id} falló` : `${bot_id}'s turn failed`,
      body: es
        ? "Una tarea programada de este bot no terminó. Se ejecutará de nuevo en su próxima hora programada."
        : "A scheduled job for this bot did not finish. It will run again at its next scheduled time.",
      action_url: `/dashboard/bot-builder?bot=${encodeURIComponent(bot_id)}`,
      metadata: { bot_id, kind: "job-failed", job_id },
    });
  } finally {
    if (db) { try { db.close(); } catch { /* already closed */ } }
  }
}

/** Never throws and never touches the job's recorded outcome. */
async function ringJobFailureBell(job, { log, notifyFailure, now }) {
  try {
    const t = now();
    const day = new Date(t).toISOString().slice(0, 10);
    const key = String(job.bot_id);
    if (notifiedJobFailures.get(key)?.day === day) return;
    for (const [k, v] of notifiedJobFailures) if (t - v.at > 2 * DAY_MS) notifiedJobFailures.delete(k);
    notifiedJobFailures.set(key, { day, at: t });
    await notifyFailure({ bot_id: job.bot_id, job_id: job.job_id });
  } catch (e) {
    try { log(`job-failure bell failed (non-fatal): ${(e && (e.code || e.name)) || "error"}`); } catch { /* logger must not matter */ }
  }
}

/** When this process last rang the refused-job bell (one per 24 h; in memory, like the failure bell). */
let refusedBellAt = 0;

/**
 * Default owner notifier for refused jobs: one in-app bell, fixed EN/ES text. It names nothing from
 * the refused rows (a refused row is bot-writable: its bot id, job id and goal are all untrusted).
 */
async function defaultNotifyJobRefused() {
  const { createDbClient } = await import("../../servers/db.js");
  const { createNotification } = await import("../../servers/shared/notifications.js");
  let db;
  try {
    db = createDbClient();
    const es = (await readNoticeLanguage(db)) === "es";
    await createNotification(db, {
      type: "attention",
      source: "pi-bots",
      priority: "high",
      title: es ? "Crow rechazó una tarea de bot" : "Crow refused a bot job",
      body: es
        ? "Una tarea de bot en cola no pasó la comprobación de integridad de Crow, así que no se ejecutó. Si la pusiste tú, vuelve a ponerla en cola desde el tablero."
        : "A queued bot job did not pass Crow's integrity check, so it was not run. If you queued it, queue it again from the board.",
      action_url: "/dashboard/board",
      metadata: { kind: "job-refused" },
    });
  } finally {
    if (db) { try { db.close(); } catch { /* already closed */ } }
  }
}

/** ONE bell for the owner jobs one recovery pass stopped (their ids only; never a goal). */
async function defaultNotifyJobInterrupted({ job_ids }) {
  const { createDbClient } = await import("../../servers/db.js");
  const { createNotification } = await import("../../servers/shared/notifications.js");
  let db;
  try {
    db = createDbClient();
    const es = (await readNoticeLanguage(db)) === "es";
    const ids = (Array.isArray(job_ids) ? job_ids : []).map(safeJobId);
    await createNotification(db, {
      type: "attention",
      source: "pi-bots",
      priority: "high",
      title: es ? "Crow detuvo una tarea tuya interrumpida" : "Crow stopped an interrupted job of yours",
      body: (es
        ? "Una tarea de bot que se ejecutaba como un turno tuyo se interrumpió (su proceso se detuvo). Crow no vuelve a ejecutar tus turnos por su cuenta, así que no se reintentó. Si todavía la quieres, vuelve a ponerla en cola desde el tablero."
        : "A bot job running as your own turn was interrupted (its worker stopped). Crow does not re-run your turns on its own, so it was not retried. If you still want it, queue it again from the board.")
        + "\n" + ids.map((id) => `• ${id}`).join("\n"),
      action_url: "/dashboard/board",
      metadata: { kind: "job-interrupted", job_ids: ids },
    });
  } finally {
    if (db) { try { db.close(); } catch { /* already closed */ } }
  }
}

/** Never throws; one bell per process per 24 h however many rows were refused. */
async function ringJobRefusedBell({ log, notifyRefused, now }) {
  try {
    const t = now();
    if (refusedBellAt && t - refusedBellAt < DAY_MS) return;
    refusedBellAt = t;
    await notifyRefused();
  } catch (e) {
    try { log(`job-refused bell failed (non-fatal): ${(e && (e.code || e.name)) || "error"}`); } catch { /* ignore */ }
  }
}

/** Test seam: forget the refused-job bell's 24 h window. */
export function _resetJobRefusedBellForTest() { refusedBellAt = 0; }

/**
 * One poll tick: recover stale claims, then — only if interactive capacity is
 * spare (reserved-slot gate) — claim and run ONE job to completion, finalize,
 * and deliver. Async; holds no DB connection across the pi run.
 *
 * `bridge` is injectable for the same reason runJob's is: the terminal paths
 * are provable without spawning a real engine.
 */
export async function tickJobs({ log = () => {}, deliverChannel = null, bridge = null, notifyFailure, notifyRefused = defaultNotifyJobRefused, now } = {}) {
  await ensureJobSeal();
  retryPendingBotJobSpendsSealed(); // spends that could not be written yet (S26: never re-run meanwhile)
  await recoverStaleClaims(log, { bridge, ...(notifyFailure && { notifyFailure }), ...(now && { now }) });
  maybePruneJobEntries();

  const maxPi = LIFECYCLE_DEFAULTS.maxPi;
  const reserve = Math.max(1, maxPi - 1); // leave >=1 slot for an interactive turn
  const live = countLivePi();
  if (live >= reserve) return { skipped: "busy", live, reserve };

  let refused = [];
  const job = claimNextJob(process.pid, { log, onRefused: (r) => { refused = r; } });
  if (refused.length) await ringJobRefusedBell({ log, notifyRefused, now: now || Date.now });
  if (!job) return { idle: true, ...(refused.length ? { refused: refused.length } : {}) };
  log(`claimed job ${job.job_id} (bot=${job.bot_id}, attempt ${job.attempts})`);

  const outcome = await runAndFinalize(job, { log, bridge, ...(notifyFailure && { notifyFailure }), ...(now && { now }) });
  log(`job ${job.job_id} → ${outcome.status}${outcome.error ? " (" + outcome.error + ")" : ""}`);

  if (outcome.status === "completed") {
    try { await deliverResult(job, outcome.result, { log, deliverChannel }); }
    catch (e) { log(`delivery failed for ${job.job_id}: ${(e && e.message) || e}`); }
  }
  return { ran: job.job_id, status: outcome.status };
}

/**
 * Claim + run one job IGNORING the reserved-slot gate (manual ops / testing) —
 * the --run-once CLI branch's body, extracted so its terminal path rides the
 * SAME finalize-and-un-strand helper as tickJobs and can be tested without
 * spawning a real engine.
 */
export async function runOnce({ log = () => {}, deliverChannel = null, bridge = null, notifyFailure, notifyRefused = defaultNotifyJobRefused, now } = {}) {
  await ensureJobSeal();
  retryPendingBotJobSpendsSealed();
  await recoverStaleClaims(log, { bridge, ...(notifyFailure && { notifyFailure }), ...(now && { now }) });
  let refused = [];
  const job = claimNextJob(process.pid, { log, onRefused: (r) => { refused = r; } });
  if (refused.length) await ringJobRefusedBell({ log, notifyRefused, now: now || Date.now });
  if (!job) return { idle: true };
  const outcome = await runAndFinalize(job, { log, bridge, ...(notifyFailure && { notifyFailure }), ...(now && { now }) });
  if (outcome.status === "completed") {
    await deliverResult(job, outcome.result, { log, deliverChannel }).catch(() => {});
  }
  return { ran: job.job_id, status: outcome.status };
}

// CLI: enqueue / inspect / drain. Used for manual ops + the §verification spike.
if (import.meta.url === "file://" + process.argv[1]) {
  const a = process.argv.slice(2);
  const flag = (n) => { const i = a.indexOf(n); return i >= 0 ? a[i + 1] : undefined; };
  const log = (m) => console.error("[job-runner] " + m);
  (async () => {
    if (a.includes("--enqueue")) {
      await ensureJobSeal();
      const payload = JSON.parse(flag("--enqueue"));
      const id = enqueueJob(payload);
      console.log(JSON.stringify({ job_id: id }));
      process.exit(0);
    }
    if (a.includes("--status")) {
      console.log(JSON.stringify(jobStatus(flag("--status")), null, 2));
      process.exit(0);
    }
    // Manual ops deliver for real too (so a CLI --tick can post to a channel).
    const mkDeliver = async () =>
      (await import("./gateways/deliver.mjs")).makeChannelDeliverer({ log });
    if (a.includes("--tick")) {
      console.log(JSON.stringify(await tickJobs({ log, deliverChannel: await mkDeliver() })));
      process.exit(0);
    }
    if (a.includes("--run-once")) {
      console.log(JSON.stringify(await runOnce({ log, deliverChannel: await mkDeliver() })));
      process.exit(0);
    }
    console.error("usage: job_runner.mjs --enqueue '<json>' | --status <job_id> | --tick | --run-once");
    process.exit(2);
  })().catch((e) => { console.error("[job-runner] CRASH " + (e && e.stack || e)); process.exit(2); });
}
