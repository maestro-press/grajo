import * as store from "./store.js";
import { checkNumberPolicy, OUTCOMES, approvalContext, sameApprovalContext } from "./plan.js";

/** The fixed reason a row whose owner approval does not verify carries (phone 0.2.12). */
export const APPROVAL_UNVERIFIED = "approval could not be verified";
/** The fixed reason when the owner name or the voice endpoint changed after approval (review round 2). */
export const SETTINGS_CHANGED = "the call settings changed after approval";
/** The fixed reason when the voice model address fails the gateway's self-target rules (round 3). */
export const VOICE_REFUSED = "Crow will not contact the voice model address";
import { deliverPhoneResult } from "./deliver.js";
import { pushCallCard } from "./card.js";

const MAX_FAILURES = 30;       // consecutive events() failures (~60s at 2s ticks)
const MAX_MINUTES = 25;
const LOST_GRACE_S = 15;       // start latency before "runner not running it" means lost
const cap = (v) => (v == null ? null : String(v).slice(0, 200));
// Spec 2026-10-01 §4.6 / C2: "the bot cannot take a turn right now" — perch-interactive.js
// engineError codes plus deliver.js's no_engine and db_busy (the session-owner lookup
// failed transiently). Deferred with backoff, never a failed attempt.
const BUSY_CODES = new Set(["turn_in_progress", "cycle_busy", "interactive_capacity", "pi_capacity", "no_engine", "db_busy"]);

function cleanBooking(b) {
  if (!b || typeof b !== "object") return null;
  const price = typeof b.price === "number" && Number.isFinite(b.price) ? b.price : null;
  return { date: cap(b.date), time: cap(b.time), location: cap(b.location), price, confirmation: cap(b.confirmation), notes: cap(b.notes) };
}

/** One tick: expire stale plans, advance the live call (pull events,
 *  finalize), or claim+start the next due call; push one card frame per
 *  changed call; then sweep undelivered results (at-least-once). Concurrency
 *  safety rests on the store's CAS. */
export function createDispatcher({ db, runner, deps, settings }) {
  let busy = false;
  const failures = new Map();
  const deliver = deps.deliver || deliverPhoneResult;
  // Spec 2026-10-01 §4.2: calls whose state or transcript changed this tick.
  // Flushed BEFORE deliveries (§4.6: the owner sees the outcome before the bot hears about it).
  const touched = new Set();

  async function flushCards() {
    const ids = [...touched]; touched.clear();
    if (!deps.notifyCard) return;
    for (const id of ids) {
      try { await pushCallCard(db, await store.getCall(db, id), deps.notifyCard); }
      catch (e) { console.warn(`[phone] card push failed for ${id}: ${e.message}`); }
    }
  }

  async function fail(call, outcome, error) {
    touched.add(call.id);
    await store.finalizeCall(db, call.id, { outcome, booking: null, summary: null, error });
  }

  async function stopAndFail(id, error) {
    await Promise.resolve().then(() => runner.stop(id)).catch(() => {});
    await fail({ id }, "failed", error);
  }

  async function sweepDeliveries() {
    for (const c of await store.listUndelivered(db, 5)) {
      try {
        await deliver(db, c, deps);
        await store.markDelivered(db, c.id);
      } catch (e) {
        if (e && BUSY_CODES.has(e.code)) {
          // No card push here: the terminal card went out when the call finalized
          // (flushCards on that tick); a deferral changes nothing the card shows.
          const r = await store.deferDelivery(db, c.id, 10, e.code);
          if (r.gaveUp) console.warn(`[phone] gave up delivering ${c.id} after 10 minutes (${store.deferReason(e.code)}; code ${e.code})`);
          continue;
        }
        await store.bumpDeliveryAttempt(db, c.id);
        console.warn(`[phone] delivery failed for ${c.id}: ${e.message}`);
      }
    }
  }

  // Phone 0.2.12: a row whose owner approval does not verify is never dialled. It is failed ONCE
  // with a fixed reason, marked delivered (the bot it names hears nothing: its deliver_to is as
  // forgeable as the rest of the row) and gets no card frame; the owner is rung at most once per
  // window however many such rows a bot plants.
  const REFUSAL_NOTE_WINDOW_MS = 10 * 60 * 1000;
  let lastRefusalNote = -Infinity;
  async function refuseUnverified(call, reason) {
    await store.finalizeCall(db, call.id, { outcome: "failed", booking: null, summary: null, error: APPROVAL_UNVERIFIED });
    await store.markDelivered(db, call.id);
    try { await store.audit(db, call.id, "service", "approval_unverified", { reason: String(reason || "unknown").slice(0, 60) }); } catch { /* best effort */ }
    console.warn(`[phone] refused ${call.id}: ${APPROVAL_UNVERIFIED} (${reason}); it was not dialled`);
    if (Date.now() - lastRefusalNote < REFUSAL_NOTE_WINDOW_MS || !deps.notify) return;
    lastRefusalNote = Date.now();
    try {
      await deps.notify(db, { title: "Phone: a call was not placed because its approval could not be verified", body: null,
        type: "system", source: "phone", priority: "high", action_url: `/dashboard/phone?call=${call.id}` });
    } catch (e) { console.warn(`[phone] owner notification failed for ${call.id}: ${e.message}`); }
  }

  // A full do-not-call list refuses every dial; the owner is told once per process.
  let listFullNoted = false;
  async function noteListFull(id) {
    if (listFullNoted || !deps.notify) return;
    listFullNoted = true;
    try {
      await deps.notify(db, { title: "Phone: the do-not-call list is full, so calls are paused until it is cleared", body: null,
        type: "system", source: "phone", priority: "high", action_url: `/dashboard/phone?call=${id}` });
    } catch (e) { console.warn(`[phone] owner notification failed for ${id}: ${e.message}`); }
  }

  // Review rounds 2 and 3: the owner name or the voice endpoint resolved and JUDGED now differs from
  // what the owner approved (or the voice address is now refused). The approval is SPENT in the same
  // locked ledger step the dial would use (never a swallowed revoke): a busy lock hands the call
  // back for the next tick, which judges it again. The owner is told once per call.
  async function refuseChanged(call, reason) {
    const r = deps.approvals.consumeAndRecord(call, { blocked: reason });
    if (!r.ok && r.code === "busy") { touched.delete(call.id); return store.unclaim(db, call.id); }
    if (!r.ok && r.code === "spent") return refuseUnverified(call, "spent");
    await fail(call, "failed", reason);
    try { await store.audit(db, call.id, "service", "approval_settings_changed", { reason }); } catch { /* best effort */ }
    console.warn(`[phone] refused ${call.id}: ${reason}; it was not dialled`);
    if (!deps.notify) return;
    try {
      await deps.notify(db, { title: reason === VOICE_REFUSED ? "Phone: a call was not placed because Crow will not contact its voice model address"
        : "Phone: a call was not placed because the call settings changed after approval", body: null,
        type: "system", source: "phone", priority: "high", action_url: `/dashboard/phone?call=${call.id}` });
    } catch (e) { console.warn(`[phone] owner notification failed for ${call.id}: ${e.message}`); }
  }

  async function startNext() {
    const call = await store.claimNextDue(db);
    if (!call) return;
    // The seal is checked on the object the call is BUILT from (runner.start gets this same object),
    // so nothing written to crow.db after this read reaches the runner.
    const approvals = deps.approvals;
    const v = approvals ? approvals.verify(call) : { ok: false, reason: "no-verifier" };
    if (!v.ok) return refuseUnverified(call, v.reason);
    touched.add(call.id);
    const s = settings();
    // I2 + round 3 (d): re-resolve the owner name and the voice endpoint, JUDGE the endpoint against
    // the gateway's self-target rules again (deps.judgeVoice, injected by the gateway; none means no
    // dial), and refuse on anything that differs from the sealed context: the pinned address
    // included, and the key, through the ledger's fingerprint.
    const resolved = s.model(call);
    let live = null;
    if (resolved) {
      const j = typeof deps.judgeVoice === "function" ? await deps.judgeVoice(resolved) : { ok: false };
      if (!j || !j.ok) return refuseChanged(call, VOICE_REFUSED);
      live = j.endpoint;
    }
    const liveCtx = approvalContext({ ownerName: s.ownerName, endpoint: live });
    const liveKey = live && live.credential !== false ? live.api_key : undefined;
    if (!sameApprovalContext(liveCtx, call.approval_context) || !approvals.voiceKeyMatches(call, liveKey)) return refuseChanged(call, SETTINGS_CHANGED);
    // Everything crow.db can say only ever ADDS a refusal: the number policy (with its suppression
    // rows), its cap (it can only lower the owner's), its call count and its repeat rule.
    let blocked = null;
    try {
      const dbSuppressed = await store.suppressedSet(db);
      checkNumberPolicy(call.number_e164, { ownerNumber: s.ownerNumber, suppressed: dbSuppressed });
    } catch (e) { blocked = e.message || "number blocked"; }
    const dbCap = Math.max(1, Math.min(50, Math.floor(Number(s.dailyCap ?? 10)) || 10));
    const dbToday = await store.callsTodayCount(db);
    const dbRecent = !!(await store.recentCallToNumber(db, call.number_e164, 10));
    // I4: one locked step spends the approval, applies the do-not-call list, the cap and the
    // 10-minute rule, and records the dial, so two dispatchers on one ledger never both pass.
    const r = approvals.consumeAndRecord(call, { blocked, dbCap, dbToday, dbRecent, noModel: !live });
    if (!r.ok) {
      if (r.code === "busy") { touched.delete(call.id); return store.unclaim(db, call.id); } // M6: next tick
      if (r.code === "spent") return refuseUnverified(call, "spent");
      if (r.code === "list_full") await noteListFull(call.id);
      return fail(call, r.code === "no_model" ? "not_admissible" : "failed", r.code === "ledger" ? "phone approval ledger unavailable" : r.message);
    }
    // No voice endpoint, or no sealed one: refused BEFORE any start token exists (round 4).
    const sealed = call.approval_context;
    if (!live || !sealed || !sealed.voice) return fail(call, "not_admissible", "no model allowed for this call (enable a local model, or allow cloud on approval)");
    // Fresh single-use start token bound to the plan hash; the approval token never leaves the gateway.
    const token = await store.issueStartToken(db, call.id);
    if (!token) return fail(call, "failed", "could not issue start token");
    // The runner gets the SEALED owner name and endpoint (equal to the judged live ones, checked
    // above), the key only when it may ride, and the address to open its socket to: for the own
    // class the sealed literal (equal to this dial's, by the context check); for the remote class
    // one of the answers judged at THIS dial. The runner reconnects only to that literal and never
    // re-resolves during the call.
    const model = { label: live.label, base_url: sealed.voice.base_url, model: sealed.voice.model,
      dial_address: sealed.voice.class === "own" ? sealed.voice.address : (live.dial_address ?? null) };
    if (liveKey) model.api_key = liveKey;
    // Runner down (connection refused, timeout, a 5xx): the call fails ONCE here ("runner start
    // failed: …"), the delivery sweep tells the owner once, and the row is done — never retried.
    try {
      await runner.start(call, token, model, sealed.owner_name, s.line);
    } catch (e) { return stopAndFail(call.id, "runner start failed: " + e.message); }
    if (!(await store.markLive(db, call.id, model.label || model.model))) {
      await Promise.resolve().then(() => runner.stop(call.id)).catch(() => {});
      await fail(call, "failed", "call state changed during start");
    }
  }

  async function advanceLive() {
    const live = (await db.execute({
      sql: `SELECT id, event_seq, status, (julianday('now') - julianday(CASE WHEN status='live' THEN started_at ELSE updated_at END)) * 1440 AS age_min
            FROM phone_calls WHERE status IN ('live','starting') ORDER BY started_at LIMIT 1`, args: [] })).rows[0];
    if (!live) return false;
    if (live.age_min != null && live.age_min > MAX_MINUTES) {
      failures.delete(live.id);
      await stopAndFail(live.id, "call exceeded maximum duration");
      return true;
    }
    let r;
    try { r = await runner.events(live.id, live.event_seq); }
    catch {
      const n = (failures.get(live.id) || 0) + 1;
      failures.set(live.id, n);
      if (n >= MAX_FAILURES) { failures.delete(live.id); await stopAndFail(live.id, "runner unreachable"); }
      return true;
    }
    failures.delete(live.id);
    const events = r.events || [];
    if (events.length) touched.add(live.id);
    const result = events.find((e) => e.type === "result");
    if (result) {
      // Finalize BEFORE advancing event_seq so a crash can never lose the result.
      const d = result.data || {};
      if (!OUTCOMES.includes(d.outcome)) {
        await fail(live, "failed", "invalid outcome from runner");
      } else {
        if (d.do_not_call) {
          const c = await store.getCall(db, live.id);
          await store.addSuppression(db, c.number_e164, "business asked not to be called");
          // The list that counts lives outside crow.db (a bot can delete the table's rows), and it
          // takes the number that was DIALLED (recorded in the ledger at the claim), never the
          // row's number_e164, which a bot can rewrite while the call is live.
          try {
            if (!deps.approvals?.suppressDialled(live.id)) console.warn(`[phone] could not record the do-not-call for ${live.id} (no dialled number, or the list is full)`);
          } catch (e) { console.warn(`[phone] could not record the do-not-call for ${live.id}: ${e.message}`); }
        }
        await store.finalizeCall(db, live.id, { outcome: d.outcome, booking: cleanBooking(d.booking), summary: cap(d.summary), error: cap(d.error) });
      }
    }
    if (events.length) await store.appendEvents(db, live.id, events);
    if (!result && r.done) await fail(live, "failed", "runner ended without a result");
    // The runner answers but is not running this call and has no result for it
    // (e.g. it restarted before this build closed orphans): free the slot now
    // instead of holding it for MAX_MINUTES.
    else if (!result && r.done === false && r.active === false && live.age_min != null && live.age_min * 60 > LOST_GRACE_S) {
      await stopAndFail(live.id, "runner lost the call");
    }
    return true;
  }

  return {
    async tick() {
      if (busy) return; busy = true;
      try {
        for (const id of await store.expirePlanIds(db)) touched.add(id);
        const hadLive = await advanceLive();
        if (!hadLive) await startNext();
        await flushCards();
        await sweepDeliveries();
      } finally { busy = false; }
    },
  };
}
