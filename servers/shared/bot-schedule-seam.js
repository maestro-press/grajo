/**
 * The bot-SCHEDULE seal seam (S26 round 5, F11): the import-free way bot-loadable code reaches the
 * one bot-cron schedule sealer and verifier (`servers/shared/bot-schedule-seal.js`, host-only: it
 * holds the token-mac key).
 *
 * The cron scheduler (`scripts/pi-bots/bot_scheduler.mjs`) and the memory server's schedule tools
 * are code the seed guard treats as bot-reachable, so they never import the key module. The seal
 * module INSTALLS itself here when it is imported (the gateway does, and so does
 * `scripts/pi-bots/bridge.mjs`), exactly like `bot-job-seam.js`.
 *
 * THIS MODULE IMPORTS NOTHING AND HOLDS NO KEY.
 *
 * NOTHING INSTALLED → FAIL CLOSED: a verify answers `{ ok: false, hold: true }` (the schedule is
 * neither run nor advanced), a seal throws `BOT_SCHEDULE_SEAL_UNAVAILABLE`, and the upkeep calls do
 * nothing.
 */

/** Thrown by `sealBotScheduleSealed` in a process with no seal installed. */
export const BOT_SCHEDULE_SEAL_UNAVAILABLE = "BOT_SCHEDULE_SEAL_UNAVAILABLE";

const SLOT = Symbol.for("crow.bot-schedule-seal/1");
const IMPL_KEYS = ["verify", "seal", "unseal", "prune", "fire", "runLocked"];
const slot = globalThis[SLOT] || (globalThis[SLOT] = Object.fromEntries(IMPL_KEYS.map((k) => [k, null])));

/**
 * Install the seal module's implementation:
 *   verify(row)               → `{ ok, reason, hold?, creator? }`, synchronous
 *   seal(row, {creator})      → `{ generation, creator }` (throws on failure)
 *   unseal(id)                → true once the id is tombstoned (throws when it cannot be written)
 *   prune(existingIds)        → number[]: live seals tombstoned because their row no longer exists
 *   fire(id, {generation, nowIso, isDue}) → boolean: this process claimed one cron fire
 *   runLocked(fn)             → boolean: fn ran holding the cross-process run lock
 */
export function installBotScheduleSealImpl(impl = {}) {
  for (const k of IMPL_KEYS) slot[k] = typeof impl[k] === "function" ? impl[k] : null;
}

/** Forget the installed implementation (the test seam). */
export function clearBotScheduleSeal() {
  for (const k of IMPL_KEYS) slot[k] = null;
}

/** True when this process can seal and verify a bot-cron schedule. */
export function botScheduleSealInstalled() {
  return typeof slot.verify === "function" && typeof slot.seal === "function";
}

/** Verify one `schedules` row (`id, task, cron_expression, description`). */
export function verifyBotScheduleSealed(row) {
  if (typeof slot.verify !== "function") return { ok: false, hold: true, reason: "no-seal" };
  try {
    return slot.verify(row);
  } catch (err) {
    return { ok: false, hold: true, reason: (err && err.code) || "verify-failed" };
  }
}

/** Seal one row as it stands now (owner-side writers only). */
export function sealBotScheduleSealed(row, opts) {
  if (typeof slot.seal !== "function") {
    const err = new Error("Crow cannot seal a bot routine in this process (no schedule seal installed).");
    err.code = BOT_SCHEDULE_SEAL_UNAVAILABLE;
    throw err;
  }
  return slot.seal(row, opts);
}

/**
 * Tombstone a schedule's seal BEFORE its row is deleted. Throws when no seal is installed or the
 * tombstone cannot be written: the caller then does not delete the row.
 */
export function unsealBotScheduleSealed(id) {
  if (typeof slot.unseal !== "function") {
    const err = new Error("Crow cannot tombstone a bot routine in this process (no schedule seal installed).");
    err.code = BOT_SCHEDULE_SEAL_UNAVAILABLE;
    throw err;
  }
  return slot.unseal(id);
}

/** Drop the seals whose schedule row is gone. Best effort. */
export function pruneBotScheduleSealsSealed(existingIds) {
  if (typeof slot.prune !== "function") return [];
  try { return slot.prune(existingIds); } catch { return []; }
}

/** Claim one cron fire of a verified routine (host-side last fire, under the file lock). */
export function claimBotScheduleFireSealed(id, opts) {
  if (typeof slot.fire !== "function") return false;
  try { return slot.fire(id, opts) === true; } catch { return false; }
}

/**
 * Run `fn` (synchronous) under the cross-process routine run lock, so a coalescing check and its job
 * INSERT are never interleaved with another process's (the gateway's Run now takes the same lock).
 * @returns {boolean} false when no seal is installed or the lock could not be taken (fn did not run)
 */
export function runUnderScheduleLockSealed(fn) {
  if (typeof slot.runLocked !== "function") return false;
  return slot.runLocked(fn) === true;
}
