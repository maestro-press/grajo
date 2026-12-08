import { createHash, randomBytes, randomUUID } from "node:crypto";
import { validatePlan, planHash, approvalViewHash, RUN_AFTER_MAX_DAYS } from "./plan.js";

const sha = (s) => createHash("sha256").update(String(s)).digest("hex");

/**
 * The operator's own actor, POSITIVELY (#95 R3): `owner` (the positive form) or `session` (the legacy
 * spelling this bundle and its panel still construct). Every other kind — a bot, a contact, a
 * connected session's `grant` actor, or one this code has never heard of — is not the owner.
 *
 * A local copy on purpose: this bundle's files also run in the Phone runner's own container, where
 * `appImport` has no Crow app root to resolve, so the rule is stated once here and imported by the
 * bundle's MCP door (mcp.js). Keep it identical to `isOwner` in servers/research/actor.js.
 */
export const isOwner = (actor) => !!actor && typeof actor === "object" && (actor.kind === "owner" || actor.kind === "session");
const J = (v) => (v == null ? null : JSON.stringify(v));
const P = (s, d = null) => { if (s == null) return d; try { return JSON.parse(s); } catch { return d; } };
function fail(code, msg) { const e = new Error(msg); e.code = code; return e; }

function hydrate(r) {
  if (!r) return null;
  return { ...r, created_by: P(r.created_by, {}), deliver_to: P(r.deliver_to), limits: P(r.limits_json, {}),
    shareable: P(r.shareable_json, {}), booking: P(r.booking_json), transcript: P(r.transcript_json, []), allow_cloud: !!r.allow_cloud,
    approval_context: P(r.approval_context_json) };
}

export async function audit(db, callId, actor, event, detail = null) {
  await db.execute({ sql: "INSERT INTO phone_audit (call_id, actor, event, detail_json) VALUES (?,?,?,?)",
    args: [callId, typeof actor === "string" ? actor : J(actor), event, J(detail)] });
}

export const UNATTRIBUTED_GLOBAL_PENDING = 15;
export const UNATTRIBUTED_GLOBAL_DAY = 30;

export async function createPlan(db, plan, actor, deliverTo) {
  // Per-bot buckets. Unattributed callers (S2: unsigned or forged actor
  // headers) are bucketed by the id they CLAIM (or "none"), so one forger
  // cannot exhaust everyone's limit, AND share a global cap so rotating
  // claimed ids does not lift it.
  const U = "json_extract(created_by,'$.kind')='unattributed'";
  const buckets = actor?.kind === "bot" ? [{ where: "json_extract(created_by,'$.id')=?", args: [actor.id], pend: 5, day: 10 }]
    : actor?.kind === "unattributed" ? [
      { where: `${U} AND COALESCE(json_extract(created_by,'$.claimed_id'),'none')=?`, args: [actor.claimed_id || "none"], pend: 5, day: 10 },
      { where: U, args: [], pend: UNATTRIBUTED_GLOBAL_PENDING, day: UNATTRIBUTED_GLOBAL_DAY },
    ] : [];
  for (const b of buckets) {
    const pend = (await db.execute({ sql: `SELECT COUNT(*) n FROM phone_calls WHERE status='awaiting_approval' AND ${b.where}`, args: b.args })).rows[0].n;
    const day = (await db.execute({ sql: `SELECT COUNT(*) n FROM phone_calls WHERE ${b.where} AND created_at > datetime('now','-1 day')`, args: b.args })).rows[0].n;
    if (pend >= b.pend || day >= b.day) throw fail("rate_limited", "too many call plans from this bot; ask the owner to review pending ones");
  }
  const id = "call_" + randomUUID();
  await db.execute({
    sql: `INSERT INTO phone_calls (id, created_by, deliver_to, business_name, number_e164, goal, limits_json, shareable_json, language, notes, run_after, plan_hash)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    args: [id, J(actor || { kind: "session" }), J(deliverTo), plan.business_name, plan.number_e164, plan.goal, J(plan.limits), J(plan.shareable), plan.language, plan.notes, plan.run_after, planHash(plan)],
  });
  await audit(db, id, actor || "session", "plan_created", { business: plan.business_name });
  return { call_id: id };
}

export async function getCall(db, id) {
  return hydrate((await db.execute({ sql: "SELECT * FROM phone_calls WHERE id = ?", args: [id] })).rows[0]);
}

export async function listCalls(db, { status, limit = 50 } = {}) {
  const r = status
    ? await db.execute({ sql: "SELECT * FROM phone_calls WHERE status = ? ORDER BY created_at DESC LIMIT ?", args: [status, limit] })
    : await db.execute({ sql: "SELECT * FROM phone_calls ORDER BY created_at DESC LIMIT ?", args: [limit] });
  return r.rows.map(hydrate);
}

/** I5 (spec 2026-10-01): the calls a Perch chat may show. BOTH the target
 *  session AND the creating bot must match. That stops a forged THREAD header
 *  (the call names its real bot, which is not this session's) and accidental
 *  mismatches. Since S2 (phone 0.2.2), unsigned or mis-signed actor headers
 *  resolve to an unattributed actor with no deliver_to, so those never get
 *  here. A child REPLAYING another bot's signed headers (read from that bot's
 *  .mcp.json; the S6 gap) DOES get here, and this per-session check then
 *  matches the impersonated bot, so it does not stop that case. */
export async function listPerchCalls(db, sessionId, botId, limit = 20) {
  const n = Math.max(1, Math.min(20, Number(limit) || 20));
  const r = await db.execute({
    sql: `SELECT * FROM phone_calls
          WHERE json_extract(deliver_to,'$.kind')='perch' AND json_extract(deliver_to,'$.session_id')=?
            AND json_extract(created_by,'$.kind')='bot' AND json_extract(created_by,'$.id')=?
          ORDER BY created_at DESC, rowid DESC LIMIT ?`,
    args: [String(sessionId), String(botId), n],
  });
  return r.rows.map(hydrate);
}

/** The bot that owns Perch session `sid`: the row perch-interactive.js adoptRow
 *  reads. A direct read on purpose (never adopts or wakes a session). Returns
 *  the bot id, or null when there is no row or no bot_sessions table (this
 *  instance has no Perch). Any other error (SQLITE_BUSY, IOERR, a closed
 *  client) is RETHROWN: callers must not mistake a transient failure for
 *  "no owner". Shared by deliver.js and panel/routes.js. */
export async function perchSessionBot(db, sid) {
  try {
    const r = await db.execute({ sql: "SELECT bot_id FROM bot_sessions WHERE gateway_thread_id=? AND kind='perch-live' ORDER BY id DESC LIMIT 1", args: [String(sid)] });
    return r.rows[0] ? String(r.rows[0].bot_id) : null;
  } catch (e) {
    if (/no such table/i.test(String(e && e.message))) return null;
    throw e;
  }
}

function planFromRow(row, edits = {}) {
  return validatePlan({
    business_name: edits.business_name ?? row.business_name, number: edits.number ?? row.number_e164,
    goal: edits.goal ?? row.goal, limits: edits.limits ?? row.limits, shareable: edits.shareable ?? row.shareable,
    language: edits.language ?? row.language, notes: edits.notes ?? row.notes, run_after: edits.run_after ?? row.run_after,
  });
}

async function applyEdits(db, id, plan) {
  await db.execute({
    sql: `UPDATE phone_calls SET business_name=?, number_e164=?, goal=?, limits_json=?, shareable_json=?, language=?, notes=?, plan_hash=?, updated_at=datetime('now') WHERE id=?`,
    args: [plan.business_name, plan.number_e164, plan.goal, J(plan.limits), J(plan.shareable), plan.language, plan.notes, planHash(plan), id],
  });
}

/** The approval time as SQLite's datetime('now') writes it ("YYYY-MM-DD HH:MM:SS", UTC), computed
 *  here so the owner's seal can cover the exact value the row stores. */
const sqlNow = () => new Date().toISOString().slice(0, 19).replace("T", " ");

/**
 * The owner's approval. `seal` (phone 0.2.12) is the gateway's sealApproval
 * (servers/shared/phone-approval-seal.js, host-only, injected by panel/routes.js — this file is
 * bot-reachable and never imports it): it gets the HYDRATED values this UPDATE writes and returns
 * the keyed MAC plus commit/abandon. The dispatcher dials only a row whose MAC verifies, so a call
 * approved without a seal (a caller that passed none) is stored but never dialled.
 */
export async function approveCall(db, id, { session, allowCloud, edits, runAfter, expectedHash, seal, preview = null, context = null, voiceKey } = {}) {
  // I4 (spec 2026-10-01): approve exactly what was shown. The caller names the
  // plan_hash it rendered; the pre-check gives a clean error and the CAS below
  // re-checks it in the same UPDATE, so an edit landing in between still loses.
  if (typeof expectedHash !== "string" || !expectedHash) throw fail("plan_hash_required", "approval must name the plan_hash that was shown");
  // ONE raw read: the hydrated row the checks and the seal use, and the raw column values the
  // UPDATE's compare-and-swap pins (so a write landing in between makes it match no row).
  const raw = (await db.execute({ sql: "SELECT * FROM phone_calls WHERE id = ?", args: [id] })).rows[0];
  const row = hydrate(raw);
  if (!row) throw fail("not_found", "no such call");
  if (row.status !== "awaiting_approval") throw fail("not_pending", "call is not awaiting approval");
  // Review round 1: bind to what was SHOWN, never to a hash column. The posted hash must equal the
  // view hash recomputed from the row's own fields (what the routes served), and the stored
  // plan_hash must equal planHash of those same fields (a row whose column disagrees with its
  // content is refused rather than trusted either way).
  if (approvalViewHash(row, preview) !== expectedHash || planHash(row) !== row.plan_hash) throw fail("plan_changed", "the plan changed since it was shown; review it again");
  // Review round 2 (C1): the row's plan must BE its validated form. The pages show only the
  // validated fields (whitelisted limits and shareable keys, bounded strings, en/es), so a row
  // carrying anything else (an extra or nested limits key, `__proto__`, an over-long goal, another
  // language) would seal content the owner never saw: it is refused, never stripped silently.
  let valid;
  try { valid = planFromRow(row, {}); } catch (e) { throw fail("invalid_plan", "this plan is not valid (" + e.message + "); reject it"); }
  if (planHash(valid) !== planHash(row)) throw fail("invalid_plan", "this plan carries content the approval page cannot show; reject it");
  // The sealed plan is always a validated object: the row's own (proven equal above) or the edited one.
  const plan = edits ? planFromRow(row, edits) : valid;
  // "Approve now" means now: runAfter undefined keeps the stored time (a bot's
  // proposal, which the card and the Phone panel show and prefill), null clears it,
  // a string sets it.
  const runAt = runAfter === undefined ? (row.run_after ?? null) : (runAfter || null);
  // Round 3: an approval is not open-ended. A time further out than RUN_AFTER_MAX_DAYS (the owner's
  // or the bot's proposal kept) is refused; the ledger expires approvals a day after that.
  if (runAt && !Number.isFinite(Date.parse(runAt))) throw fail("invalid_run_after", "run_after is not a valid date and time");
  if (runAt && Date.parse(runAt) > Date.now() + RUN_AFTER_MAX_DAYS * 86400e3) throw fail("run_after_too_far", `a call can be scheduled at most ${RUN_AFTER_MAX_DAYS} days ahead`);
  const token = randomBytes(24).toString("hex");
  const newHash = planHash(plan);
  const approvedAt = sqlNow();
  const approvedBy = sha(session || "");
  // The values as getCall will read them back (JSON round-tripped exactly as stored).
  const sealed = typeof seal === "function" ? seal({
    id, created_by: row.created_by, deliver_to: row.deliver_to ?? null, business_name: plan.business_name, number_e164: plan.number_e164,
    goal: plan.goal, limits: P(J(plan.limits), {}), shareable: P(J(plan.shareable), {}), language: plan.language, notes: plan.notes ?? null,
    allow_cloud: !!allowCloud, run_after: runAt, plan_hash: newHash, approved_at: approvedAt, approved_by_session: approvedBy,
    approval_context: P(J(context)),
  }, { voiceKey }) : null;
  let r;
  try {
    r = await db.execute({
      sql: `UPDATE phone_calls SET status='approved', business_name=?, number_e164=?, goal=?, limits_json=?, shareable_json=?, language=?, notes=?, plan_hash=?, token_hash=?, approved_by_session=?, approved_at=?, allow_cloud=?, run_after=?, approval_mac=?, approval_generation=?, approval_context_json=?, updated_at=datetime('now')
            WHERE id=? AND status='awaiting_approval' AND plan_hash IS ? AND created_by IS ? AND deliver_to IS ? AND business_name IS ? AND number_e164 IS ?
              AND goal IS ? AND limits_json IS ? AND shareable_json IS ? AND language IS ? AND notes IS ? AND run_after IS ? AND allow_cloud IS ?`,
      args: [plan.business_name, plan.number_e164, plan.goal, J(plan.limits), J(plan.shareable), plan.language, plan.notes ?? null, newHash, sha(token + ":" + id + ":" + newHash), approvedBy, approvedAt, allowCloud ? 1 : 0, runAt,
        sealed ? sealed.approval_mac : null, sealed ? sealed.approval_generation : null, J(context), id,
        raw.plan_hash, raw.created_by, raw.deliver_to, raw.business_name, raw.number_e164, raw.goal, raw.limits_json, raw.shareable_json, raw.language, raw.notes, raw.run_after, raw.allow_cloud],
    });
  } catch (e) { if (sealed) sealed.abandon(); throw e; }
  if (!r.rowsAffected) {
    if (sealed) sealed.abandon();
    const now = await getCall(db, id);
    if (now && now.status === "awaiting_approval") throw fail("plan_changed", "the plan changed since it was shown; review it again");
    throw fail("not_pending", "call is not awaiting approval");
  }
  if (sealed) {
    // M7: the row says approved; if the ledger cannot record it, the row goes back to pending
    // (nothing could verify it anyway) and the owner gets the error, never a silent half-approval.
    try { sealed.commit(); }
    catch (e) {
      try {
        await db.execute({ sql: "UPDATE phone_calls SET status='awaiting_approval', token_hash=NULL, approved_at=NULL, approved_by_session=NULL, approval_mac=NULL, approval_generation=NULL, approval_context_json=NULL, updated_at=datetime('now') WHERE id=? AND status='approved' AND approval_mac=?",
          args: [id, sealed.approval_mac] });
      } catch (e2) { console.warn(`[phone] could not roll back ${id} after a failed approval: ${e2.message}`); }
      try { sealed.abandon(); } catch { /* the ledger is the problem */ }
      throw e;
    }
  }
  await audit(db, id, "owner", "approved", { allowCloud: !!allowCloud, runAfter: runAt, sealed: !!sealed });
  return { token };
}

/** `revoke` (the gateway's approvals.revoke) runs after the edit validated and before the row changes. */
export async function editCall(db, id, edits, { revoke } = {}) {
  const row = await getCall(db, id);
  if (!row) throw fail("not_found", "no such call");
  if (!["awaiting_approval", "approved"].includes(row.status)) throw fail("not_editable", "call can no longer be edited");
  const plan = planFromRow(row, edits);
  const newHash = planHash(plan);
  if (typeof revoke === "function") revoke(id);
  const r = await db.execute({
    sql: `UPDATE phone_calls SET business_name=?, number_e164=?, goal=?, limits_json=?, shareable_json=?, language=?, notes=?, plan_hash=?, status='awaiting_approval', token_hash=NULL, approved_at=NULL, approved_by_session=NULL, approval_mac=NULL, approval_generation=NULL, approval_context_json=NULL, updated_at=datetime('now')
          WHERE id=? AND status IN ('awaiting_approval','approved')`,
    args: [plan.business_name, plan.number_e164, plan.goal, J(plan.limits), J(plan.shareable), plan.language, plan.notes, newHash, id],
  });
  if (!r.rowsAffected) throw fail("not_editable", "call can no longer be edited");
  await audit(db, id, "owner", "edited", Object.keys(edits));
}

/** `revoke` (the gateway's approvals.revoke) runs BEFORE the row changes (review round 2, I3). */
export async function rejectCall(db, id, { revoke } = {}) {
  if (typeof revoke === "function") revoke(id);
  await db.execute({ sql: "UPDATE phone_calls SET status='rejected', token_hash=NULL, approval_mac=NULL, updated_at=datetime('now') WHERE id=? AND status IN ('awaiting_approval','approved')", args: [id] });
  await audit(db, id, "owner", "rejected");
}

export async function cancelCall(db, id, actor, { revoke } = {}) {
  const row = await getCall(db, id);
  if (!row) throw fail("not_found", "no such call");
  if (actor && typeof actor === "object" && !isOwner(actor) && (actor.kind !== "bot" || !actor.id || row.created_by?.id !== actor.id)) throw fail("forbidden", "not your call plan");
  if (!["awaiting_approval", "approved"].includes(row.status)) throw fail("not_cancellable", "call is already running or finished");
  // I3: void the approval in the ledger first; if that cannot be written the cancel does not happen.
  if (typeof revoke === "function") revoke(id);
  const r = await db.execute({ sql: "UPDATE phone_calls SET status='cancelled', token_hash=NULL, approval_mac=NULL, updated_at=datetime('now') WHERE id=? AND status IN ('awaiting_approval','approved')", args: [id] });
  if (!r.rowsAffected) throw fail("not_cancellable", "call is already running or finished");
  await audit(db, id, actor || "owner", "cancelled");
}

export async function consumeToken(db, id, token) {
  if (!token) return false;
  const row = await getCall(db, id);
  if (!row) return false;
  const r = await db.execute({ sql: "UPDATE phone_calls SET token_hash=NULL WHERE id=? AND token_hash=? AND plan_hash=? AND status IN ('approved','starting','live')", args: [id, sha(token + ":" + id + ":" + row.plan_hash), row.plan_hash] });
  return r.rowsAffected === 1;
}

/** Expire unapproved plans older than 24 h and return the ids this call
 *  expired (spec 2026-10-01 S6: each gets a card frame). Per-id CAS, so two
 *  dispatchers never both claim one expiry. */
export async function expirePlanIds(db) {
  const ids = (await db.execute({ sql: "SELECT id FROM phone_calls WHERE status='awaiting_approval' AND created_at < datetime('now','-24 hours')", args: [] })).rows.map((r) => r.id);
  const out = [];
  for (const id of ids) {
    const r = await db.execute({ sql: "UPDATE phone_calls SET status='expired', updated_at=datetime('now') WHERE id=? AND status='awaiting_approval'", args: [id] });
    if (r.rowsAffected) out.push(id);
  }
  return out;
}

export async function expirePlans(db) {
  return (await expirePlanIds(db)).length;
}

export async function claimNextDue(db) {
  // M10: the claimed id comes back from the claiming statement itself.
  const r = await db.execute({
    sql: `UPDATE phone_calls SET status='starting', updated_at=datetime('now')
          WHERE id = (SELECT id FROM phone_calls WHERE status='approved' AND (run_after IS NULL OR run_after <= strftime('%Y-%m-%dT%H:%M:%fZ','now')) ORDER BY approved_at ASC, rowid ASC LIMIT 1)
          AND NOT EXISTS (SELECT 1 FROM phone_calls WHERE status IN ('starting','live'))
          RETURNING id`,
    args: [] });
  const id = r.rows?.[0]?.id;
  return id ? getCall(db, id) : null;
}

/** Hand a claimed call back (the approval ledger was busy, nothing was spent): the next tick retries. */
export async function unclaim(db, id) {
  await db.execute({ sql: "UPDATE phone_calls SET status='approved', updated_at=datetime('now') WHERE id=? AND status='starting'", args: [id] });
}

export async function markLive(db, id, modelUsed) {
  const r = await db.execute({ sql: "UPDATE phone_calls SET status='live', started_at=datetime('now'), model_used=? WHERE id=? AND status='starting'", args: [modelUsed || null, id] });
  return r.rowsAffected === 1;
}

export async function issueStartToken(db, id) {
  const row = await getCall(db, id);
  if (!row || row.status !== "starting") return null;
  const token = randomBytes(24).toString("hex");
  const r = await db.execute({
    sql: "UPDATE phone_calls SET token_hash=? WHERE id=? AND status='starting'",
    args: [sha(token + ":" + id + ":" + row.plan_hash), id],
  });
  return r.rowsAffected ? token : null;
}

export async function appendEvents(db, id, events) {
  const row = await getCall(db, id);
  let seq = row.event_seq; const t = row.transcript;
  for (const ev of events) {
    if (ev.seq <= seq) continue;
    if (["farend", "agent", "dtmf", "state"].includes(ev.type)) t.push({ seq: ev.seq, type: ev.type, ...ev.data, at: ev.at || null });
    seq = ev.seq;
  }
  await db.execute({ sql: "UPDATE phone_calls SET event_seq=?, transcript_json=?, updated_at=datetime('now') WHERE id=?", args: [seq, J(t), id] });
  return { lastSeq: seq };
}

export async function finalizeCall(db, id, { outcome, booking, summary, error }) {
  const r = await db.execute({
    sql: "UPDATE phone_calls SET status='done', outcome=?, booking_json=?, summary=?, error=?, ended_at=datetime('now'), token_hash=NULL WHERE id=? AND status IN ('starting','live')",
    args: [outcome, J(booking), summary || null, error || null, id] });
  if (r.rowsAffected) await audit(db, id, "service", "finalized", { outcome });
  return r.rowsAffected === 1;
}

export async function markDelivered(db, id) {
  const r = await db.execute({ sql: "UPDATE phone_calls SET delivered=1 WHERE id=? AND delivered=0", args: [id] });
  return r.rowsAffected === 1;
}

export async function addSuppression(db, e164, reason) {
  await db.execute({ sql: "INSERT OR IGNORE INTO phone_suppression (number_e164, reason) VALUES (?,?)", args: [e164, reason || null] });
}

export async function suppressedSet(db) {
  return new Set((await db.execute({ sql: "SELECT number_e164 FROM phone_suppression", args: [] })).rows.map((r) => r.number_e164));
}

export async function callsTodayCount(db) {
  return (await db.execute({ sql: "SELECT COUNT(*) n FROM phone_calls WHERE started_at > datetime('now','start of day')", args: [] })).rows[0].n;
}

export async function recentCallToNumber(db, e164, minutes = 10) {
  return (await db.execute({ sql: "SELECT COUNT(*) n FROM phone_calls WHERE number_e164=? AND started_at > datetime('now', ?)", args: [e164, `-${minutes} minutes`] })).rows[0].n > 0;
}

export async function listUndelivered(db, limit = 5) {
  const rows = (await db.execute({ sql: "SELECT id FROM phone_calls WHERE status='done' AND delivered=0 AND delivery_attempts < 5 AND (delivery_retry_at IS NULL OR delivery_retry_at <= datetime('now')) ORDER BY ended_at LIMIT ?", args: [limit] })).rows;
  const out = [];
  for (const r of rows) out.push(await getCall(db, r.id));
  return out;
}

export async function bumpDeliveryAttempt(db, id) {
  await db.execute({ sql: "UPDATE phone_calls SET delivery_attempts = delivery_attempts + 1 WHERE id=?", args: [id] });
}

/** Spec 2026-10-01 §4.6: the bot cannot take a turn RIGHT NOW (mid-turn, box
 *  full, or no engine yet after a restart). Not a failure — keep the delivery
 *  pending and back off 5,10,20,40,60,60… s, for up to `windowMinutes` after
 *  the call ended. Then give up (the result is still in Phone and on the chat
 *  card) and audit it. */
// Backlog P11: the give-up audit names what blocked delivery LAST (only the
// final tick's code is known; earlier ticks may have hit other codes). Only
// the engine codes mean "the bot could not take a turn".
const DEFER_REASONS = {
  turn_in_progress: "the bot was mid-turn",
  cycle_busy: "the bot's session was restarting",
  interactive_capacity: "no room for another live Perch session",
  pi_capacity: "no room for another bot process",
  no_engine: "the Perch engine was not running in this gateway",
  db_busy: "the database was busy, so the chat's owner could not be looked up",
};
export function deferReason(code) {
  return "last seen: " + (Object.prototype.hasOwnProperty.call(DEFER_REASONS, code) ? DEFER_REASONS[code] : "delivery was deferred");
}

export async function deferDelivery(db, id, windowMinutes = 10, code = null) {
  const row = (await db.execute({ sql: "SELECT delivery_busy, (julianday('now') - julianday(ended_at)) * 1440 AS age_min FROM phone_calls WHERE id=?", args: [id] })).rows[0];
  if (!row) return { gaveUp: true };
  if (row.age_min != null && row.age_min >= windowMinutes) {
    await db.execute({ sql: "UPDATE phone_calls SET delivery_attempts=5, delivery_retry_at=NULL WHERE id=?", args: [id] });
    await audit(db, id, "service", "delivery_gave_up", { reason: deferReason(code), code: code || null, minutes: windowMinutes });
    return { gaveUp: true };
  }
  const n = Number(row.delivery_busy || 0);
  const delaySeconds = Math.min(60, 5 * 2 ** Math.min(n, 4));
  await db.execute({ sql: "UPDATE phone_calls SET delivery_busy=delivery_busy+1, delivery_retry_at=datetime('now', ?) WHERE id=?", args: [`+${delaySeconds} seconds`, id] });
  return { gaveUp: false, delaySeconds };
}
