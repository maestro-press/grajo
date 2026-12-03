/**
 * The bot-JOB seal seam (S26): the import-free way bot-loadable code reaches the one `bot_jobs`
 * writer and verifier.
 *
 * A `bot_jobs` row carries a keyed MAC (`servers/shared/bot-job-seal.js`) under the token-mac key,
 * which is host-only: `servers/shared/token-mac.js` is on `tests/bot-seed-import-guard.test.js`'s
 * guarded list. But some legitimate writers and readers live in code the seed guard treats as
 * bot-reachable — the runner and the cron scheduler (`scripts/pi-bots/**`), the phone add-on's
 * gateway delivery and the PM workspace dispatch rail (a bundle's `server/`). They never run inside
 * a bot's process, but a static import of the key module from them would be a hole in the guard.
 *
 * So, exactly like `servers/shared/bot-def-seal.js`: `servers/shared/bot-job-seal.js` INSTALLS its
 * implementation into this module when it is imported (the gateway's pre-listen converter imports
 * it, and so does `scripts/pi-bots/bridge.mjs`, the host side every runner process loads), and
 * everybody else calls through here.
 *
 * THIS MODULE IMPORTS NOTHING AND HOLDS NO KEY.
 *
 * ONE SLOT PER PROCESS: the slot lives on `globalThis` under a registered symbol, so an installed
 * bundle copy that resolved its own copy of this file still finds the installation.
 *
 * NOTHING INSTALLED → FAIL CLOSED: a write throws `BOT_JOB_SEAL_UNAVAILABLE` (no unsealed row is
 * ever written), a verify answers `{ ok: false, hold: true }` (the row is neither run nor
 * destroyed), and a spend does nothing.
 */

/** Thrown by the writers in a process with no seal installed. */
export const BOT_JOB_SEAL_UNAVAILABLE = "BOT_JOB_SEAL_UNAVAILABLE";

const SLOT = Symbol.for("crow.bot-job-seal/1");
const IMPL_KEYS = ["insertSync", "insert", "verify", "spend", "claim", "release", "staleClaims", "recover", "prune", "pruneTombstones", "retrySpends", "liveIds"];
const slot = globalThis[SLOT] || (globalThis[SLOT] = Object.fromEntries(IMPL_KEYS.map((k) => [k, null])));

/**
 * Install the seal module's implementation:
 *   insertSync(conn, fields) → the inserted job's fields (better-sqlite3 connection)
 *   insert(db, fields)       → Promise of the same (an `execute`-shaped async client)
 *   verify(row, opts)        → `{ ok, reason, hold? }`, synchronous
 *   spend(jobId)             → boolean: the job can never be claimed again
 *   claim(row, {pid})        → `{ ok, reason, hold?, attempt? }`: the file records the claim first
 *   release(jobId, pid)      → boolean: undo this process's claim (its row UPDATE did not land)
 *   staleClaims(opts)        → `[{ jobId, pid, attempt }]` claims whose claimer is dead
 *   recover(row, opts)       → `{ action: "requeued"|"spent"|"none"|"hold" }` (host recovery)
 *   prune(statusOf, opts)    → string[]: bounded upkeep of the file (spent entries only)
 *   pruneTombstones(opts)    → string[]: bounded removal of tombstones the file already holds spent
 *   retrySpends()            → string[]: retry the spends that are waiting in memory
 *   liveIds()                → string[]|null: job ids the host file holds queued/claimed (null: unreadable)
 */
export function installBotJobSealImpl(impl = {}) {
  for (const k of IMPL_KEYS) slot[k] = typeof impl[k] === "function" ? impl[k] : null;
}

/** Forget the installed implementation (the test seam). */
export function clearBotJobSeal() {
  for (const k of IMPL_KEYS) slot[k] = null;
}

/** True when this process can write and verify a sealed job. */
export function botJobSealInstalled() {
  return typeof slot.insertSync === "function" && typeof slot.verify === "function";
}

function unavailable() {
  const err = new Error("Crow cannot queue a bot job in this process (no job seal installed).");
  err.code = BOT_JOB_SEAL_UNAVAILABLE;
  return err;
}

/**
 * INSERT one queued, sealed `bot_jobs` row through a better-sqlite3 connection. `fields`:
 * `{ job_id?, bot_id, goal, deliver_to?, source?, schedule_id?, card_id?, card_action?, escalate?,
 * principal? }` (`deliver_to` a string or null; an object is JSON-stringified).
 * @returns {{job_id: string}} and the rest of the sealed fields
 */
export function insertBotJobSealedSync(conn, fields) {
  if (typeof slot.insertSync !== "function") throw unavailable();
  return slot.insertSync(conn, fields);
}

/** The async form, for an `execute`-shaped client (libsql / the gateway's db client). */
export async function insertBotJobSealed(db, fields) {
  if (typeof slot.insert !== "function") throw unavailable();
  return slot.insert(db, fields);
}

/**
 * Verify one row (synchronous). `{ live: true }` (the claim, and any "whose turn is this" check)
 * also requires the job to be live: sealed by a writer, not yet spent. `hold: true` on a refusal
 * means "cannot judge now" (no seal installed, the era not known yet, the key unusable): leave the
 * row alone, never mark it refused.
 * @returns {{ok: boolean, reason: string, hold?: boolean}}
 */
export function verifyBotJobSealed(row, opts = {}) {
  if (typeof slot.verify !== "function") return { ok: false, reason: "unverified", hold: true };
  return slot.verify(row, opts);
}

/** The job reached a terminal state: it can never be claimed again. Never throws. */
export function spendBotJobSealed(jobId) {
  if (typeof slot.spend !== "function") return false;
  try { return slot.spend(jobId) === true; } catch { return false; }
}

/**
 * CLAIM one row: verified, and its file entry moved `queued` → `claimed{pid}` BEFORE anything runs.
 * Nothing installed → a hold (the row is left alone).
 * @returns {{ok: boolean, reason: string, hold?: boolean, attempt?: number}}
 */
export function claimBotJobSealed(row, opts = {}) {
  if (typeof slot.claim !== "function") return { ok: false, reason: "unverified", hold: true };
  try { return slot.claim(row, opts); } catch { return { ok: false, reason: "unverified", hold: true }; }
}

/** Undo this process's claim. Never throws. */
export function releaseBotJobClaimSealed(jobId, pid) {
  if (typeof slot.release !== "function") return false;
  try { return slot.release(jobId, pid) === true; } catch { return false; }
}

/** Claims whose claimer is dead. Never throws; nothing installed → none. */
export function listStaleBotJobClaimsSealed(opts = {}) {
  if (typeof slot.staleClaims !== "function") return [];
  try { return slot.staleClaims(opts) || []; } catch { return []; }
}

/** Host recovery of one dead claim. Never throws; nothing installed → a hold. */
export function recoverBotJobClaimSealed(row, opts = {}) {
  if (typeof slot.recover !== "function") return { action: "hold", reason: "unverified" };
  try { return slot.recover(row, opts); } catch { return { action: "hold", reason: "unverified" }; }
}

/** Bounded upkeep of the generations file. Never throws. */
export function pruneBotJobsSealed(statusOf, opts = {}) {
  if (typeof slot.prune !== "function") return [];
  try { return slot.prune(statusOf, opts) || []; } catch { return []; }
}

/** Bounded tombstone upkeep. Never throws. */
export function pruneBotJobTombstonesSealed(opts = {}) {
  if (typeof slot.pruneTombstones !== "function") return [];
  try { return slot.pruneTombstones(opts) || []; } catch { return []; }
}

/** Retry the spends waiting in this process's memory (every runner tick). Never throws. */
export function retryPendingBotJobSpendsSealed() {
  if (typeof slot.retrySpends !== "function") return [];
  try { return slot.retrySpends() || []; } catch { return []; }
}

/** The job ids the host file holds live (queued/claimed); null when it cannot be read or no seal. */
export function liveBotJobIdsSealed() {
  if (typeof slot.liveIds !== "function") return null;
  try { return slot.liveIds(); } catch { return null; }
}

/**
 * The coalescing check shared by the cron and Run now (S26 rounds 7-8): is a job of schedule
 * `scheduleId` LIVE — its MAC verifies and the host file holds it queued or claimed? Candidates come
 * from the host file's live ids (`liveIds()`), fetched by id (`rowsByIds(ids)`), never by a rowid
 * window or the status column; `legacyRows()` supplies unsealed rows, which count only in a pre-era
 * home (tests). Anything that cannot be checked counts as busy (with no job id to show).
 * @returns {{busy: boolean, jobId: string|null}}
 */
export function liveJobForSchedule(scheduleId, { liveIds, rowsByIds, legacyRows }) {
  const sid = Number(scheduleId);
  const ids = liveIds();
  if (!Array.isArray(ids)) return { busy: true, jobId: null };
  const check = (rows, legacy) => {
    for (const row of rows || []) {
      if (Number(row?.schedule_id) !== sid) continue;
      const v = verifyBotJobSealed(row, { live: true });
      if (v.hold) return { busy: true, jobId: null };
      if (!v.ok) continue;
      if (v.reason === "pre-era") {
        if (!legacy || (row.status !== "queued" && row.status !== "running")) continue;
      }
      return { busy: true, jobId: String(row.job_id) };
    }
    return null;
  };
  return (ids.length ? check(rowsByIds(ids), false) : null) || check(legacyRows(), true) || { busy: false, jobId: null };
}
