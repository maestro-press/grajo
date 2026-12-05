/**
 * The owner's run requests (Run now, Preview from the dashboard): queued here by the owner's own route and
 * consumed here by the scheduler hook, each at most once.
 *
 * `report_run_requests` and `report_state` are bot-writable, so an owner request counts only when
 *   1. the owner's route made it (`queueOwnerRequest`): it inserts the row HELD (unclaimable; the id is the
 *      table's own, which plays no part in replay safety), signs a seal over the request, the ledger's
 *      random `epoch`, a fresh random 128-bit `nonce` and the issue time, and only then releases the row;
 *      a seal that fails deletes the row and answers an error, so nothing is left behind;
 *   2. its seal verifies (`verifyRunRequest`) under the CURRENT ledger's epoch (a lost or recreated
 *      `<CROW_HOME>/secrets/report-request-marks.json` invalidates every earlier seal: the owner presses
 *      Run again), it is no older than `REQUEST_REPLAY_HORIZON_MS`, and
 *   3. its nonce was never consumed (`consumeOwnerRequest`): the nonce is written to the ledger (atomic
 *      file write) BEFORE the run starts, and the seal is then removed.
 * A bot that resets `claimed_at`, re-inserts the row with the seal put back, or plants rows at any ids
 * gets nothing and blocks nothing.
 */
import { randomBytes } from "node:crypto";
import {
  MAX_CONSUMED, REPORT_REQUEST_MARKS_FILE, REQUEST_REPLAY_HORIZON_MS, newMarks, pruneConsumed, readMarks,
  withMarksLock, writeMarks,
} from "../../shared/report-request-marks.js";
import { RUN_REQUEST_PREFIX, sealRunRequest, verifyRunRequest } from "./mail-seal.js";
import { HELD_CLAIMED_AT, REQUEST_KINDS } from "./run-requests.js";
// The owner's notice for a dropped request, re-exported so the scheduler hook takes its words from here
// (the hook imports nothing from the mail side).
export { OWNER_REQUEST_DROPPED_BODY, OWNER_REQUEST_DROPPED_TITLE } from "./email/copy.js";

export { REPORT_REQUEST_MARKS_FILE, REQUEST_REPLAY_HORIZON_MS };

export { HELD_CLAIMED_AT };
const ID_RE = /^rpt-[0-9a-f]{16}$/;

function fail(code, detail) {
  const err = new Error(detail ? `${code}: ${detail}` : code);
  err.code = code;
  return err;
}

/** The ledger's epoch, creating the ledger with a fresh one when it does not exist. Throws. */
async function currentEpoch(opts) {
  return withMarksLock(async () => {
    // Re-read inside the cross-process lock: two processes creating the ledger at once agree on one epoch.
    const marks = readMarks(opts);
    if (marks) return marks.epoch;
    const fresh = newMarks();
    writeMarks(fresh, opts);
    return fresh.epoch;
  }, opts);
}

async function removeSeal(db, reportId, id) {
  await db.execute({
    sql: "DELETE FROM report_state WHERE report_id = ? AND key = ?",
    args: [reportId, RUN_REQUEST_PREFIX + id],
  }).catch(() => {});
}

/**
 * Queue one owner request. Answers `{id}`; throws `bad_input`, `request_marks_unusable` or the seal's own
 * error (with no row left behind).
 *
 * @param {object} db
 * @param {{reportId: string, kind: "preview"|"run_now", now?: number}} input
 */
export async function queueOwnerRequest(db, { reportId, kind, now, crowHome } = {}) {
  if (!REQUEST_KINDS.includes(kind)) throw fail("bad_input", "kind");
  if (typeof reportId !== "string" || !ID_RE.test(reportId)) throw fail("bad_input", "reportId");
  const at = Number.isFinite(now) ? Math.floor(Number(now)) : Date.now();
  const opts = crowHome ? { crowHome } : {};
  const epoch = await currentEpoch(opts);
  const inserted = await db.execute({
    sql: `INSERT INTO report_run_requests (report_id, kind, requested_by, created_at, claimed_at)
          VALUES (?, ?, 'owner', ?, ?)`,
    args: [reportId, kind, at, HELD_CLAIMED_AT],
  });
  const id = Number(inserted.lastInsertRowid);
  try {
    await sealRunRequest(db, { id, reportId, kind, requestedBy: "owner" }, {
      now: at, epoch, nonce: randomBytes(16).toString("hex"), issuedAt: at,
    });
  } catch (err) {
    await db.execute({ sql: "DELETE FROM report_run_requests WHERE id = ?", args: [id] }).catch(() => {});
    throw err;
  }
  const released = await db.execute({
    sql: `UPDATE report_run_requests SET claimed_at = NULL
           WHERE id = ? AND claimed_at = ? AND report_id = ? AND kind = ? AND requested_by = 'owner'`,
    args: [id, HELD_CLAIMED_AT, reportId, kind],
  });
  if (Number(released.rowsAffected) !== 1) {
    // Someone moved the held row: drop the seal so nothing can ever claim it under that id.
    await removeSeal(db, reportId, id);
    throw fail("request_moved");
  }
  return { id };
}

/**
 * Is this claimed request the owner's, current and unused? Under the ledger lock: verifies the seal under
 * the current epoch, refuses one older than the replay horizon or whose nonce is already consumed, and
 * writes the nonce to the ledger. Answers true only when that write landed; never throws.
 *
 * @param {object} db
 * @param {{id: number, reportId: string, kind: string, requestedBy: string}} request
 * @param {{now?: number, crowHome?: string}} [opts]
 */
export async function consumeOwnerRequest(db, request, opts = {}) {
  return (await consumeOwnerRequestDetailed(db, request, opts)).ok;
}

/** Why a request was not consumed: the owner hears about the ones that are not a bot's doing. */
export const OWNER_DROP_REASONS = Object.freeze({
  unverified: "unverified", // no seal, a wrong epoch, a used nonce, too old or in the future: silent
  ledger: "ledger", // the ledger is missing, unusable, locked too long or could not be written
  full: "full", // the ledger holds MAX_CONSUMED nonces
});

/** How far in the future a seal's issue time may be (a clock that jumped back) before it is refused. */
export const REQUEST_FUTURE_SKEW_MS = 5 * 60 * 1000;

/**
 * The same, saying why not: `{ok: true}` or `{ok: false, reason}` (`OWNER_DROP_REASONS`). Never throws.
 * Under the cross-process ledger lock: re-reads the ledger, verifies the seal under the current epoch,
 * refuses one older than the replay horizon or issued more than five minutes ahead, refuses a consumed
 * nonce, and writes the nonce (atomically) before answering ok. A crash AFTER this write and before the
 * run starts loses the request: the owner presses Run again.
 */
export async function consumeOwnerRequestDetailed(db, request, { now, crowHome } = {}) {
  const opts = crowHome ? { crowHome } : {};
  const at = Number.isFinite(now) ? Number(now) : Date.now();
  const id = Number(request?.id);
  const reportId = String(request?.reportId ?? "");
  if (!Number.isSafeInteger(id) || id < 1 || !ID_RE.test(reportId)) return { ok: false, reason: OWNER_DROP_REASONS.unverified };
  let answer;
  try {
    answer = await withMarksLock(async () => {
      const marks = readMarks(opts);
      if (!marks) return { ok: false, reason: OWNER_DROP_REASONS.ledger };
      const sealed = await verifyRunRequest(db, request, { epoch: marks.epoch });
      if (!sealed) return { ok: false, reason: OWNER_DROP_REASONS.unverified };
      if (at - sealed.issuedAt > REQUEST_REPLAY_HORIZON_MS) return { ok: false, reason: OWNER_DROP_REASONS.unverified };
      if (sealed.issuedAt - at > REQUEST_FUTURE_SKEW_MS) return { ok: false, reason: OWNER_DROP_REASONS.unverified };
      pruneConsumed(marks, at);
      if (Object.prototype.hasOwnProperty.call(marks.consumed, sealed.nonce)) {
        return { ok: false, reason: OWNER_DROP_REASONS.unverified };
      }
      if (Object.keys(marks.consumed).length >= MAX_CONSUMED) return { ok: false, reason: OWNER_DROP_REASONS.full };
      marks.consumed[sealed.nonce] = sealed.issuedAt;
      writeMarks(marks, opts);
      return { ok: true };
    }, opts);
  } catch {
    return { ok: false, reason: OWNER_DROP_REASONS.ledger };
  }
  if (answer.ok) await removeSeal(db, reportId, id);
  return answer;
}
