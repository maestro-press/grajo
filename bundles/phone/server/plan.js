// Pure plan + number policy for the Phone bundle. No I/O: used by the gateway
// (plan time and dispatch time) and mirrored in the runner (policy.py).
import { createHash } from "node:crypto";

export const OUTCOMES = ["booked","info_gathered","needs_callback","no_answer","voicemail","busy","not_in_service","refused","phone_busy","phone_unreachable","line_lost","taken_over","not_admissible","stopped","failed"];
const NANP = /^\+1[2-9]\d{2}[2-9]\d{6}$/;
const SHAREABLE_FIELDS = ["name","callback_number","date_of_birth","insurance_member_id","address","email"];
const DAYS = ["mon","tue","wed","thu","fri","sat","sun"];
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

// Backlog P7: run_after (the owner's AND the bot's proposal) is a strict ISO-8601 instant with an explicit zone
// (what Date#toISOString sends). Date.parse alone accepts "Tue, 6 Oct 2026",
// a zone-less time read in the gateway's own clock, and rolls 2026-02-30 over.
const ISO_INSTANT = /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d)(?:\.\d{1,9})?)?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;
export function parseIsoInstant(v) {
  if (typeof v !== "string") return null;
  const m = ISO_INSTANT.exec(v);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const cal = new Date(Date.UTC(y, mo - 1, d));
  if (mo < 1 || mo > 12 || cal.getUTCFullYear() !== y || cal.getUTCMonth() !== mo - 1 || cal.getUTCDate() !== d) return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}
function fail(code, message, extra = {}) { const e = new Error(message); e.code = code; Object.assign(e, extra); return e; }

export function normalizeNumber(raw) {
  const s = String(raw ?? "").trim();
  // Anything that could be an MMI / supplementary-service code or a pause/wait is refused outright.
  if (/[*#,;wWpP]/.test(s)) throw fail("invalid_number", "number contains dial codes");
  let d = s.replace(/[\s().\-]/g, "");
  if (d.startsWith("+")) d = d.slice(1);
  if (!/^\d+$/.test(d)) throw fail("invalid_number", "number has non-digits");
  if (d.length === 10) d = "1" + d;
  const e164 = "+" + d;
  if (!NANP.test(e164)) throw fail("invalid_number", "only US/Canada (NANP) numbers are supported");
  return e164;
}

export function checkNumberPolicy(e164, { ownerNumber, suppressed } = {}) {
  const block = (reason) => { throw fail("number_blocked", `number blocked: ${reason}`, { reason }); };

  // Validate input is E.164 formatted
  if (!NANP.test(e164)) block("not_e164");

  const area = e164.slice(2, 5), exch = e164.slice(5, 8);
  if (/^[2-9]11$/.test(area) || /^[2-9]11$/.test(exch)) block("n11");
  if (area === "900" || exch === "900" || exch === "976") block("premium");

  // Normalize ownerNumber for comparison; if invalid, ignore it
  if (ownerNumber) {
    let normalizedOwner;
    try {
      normalizedOwner = normalizeNumber(ownerNumber);
    } catch (_e) {
      // Invalid ownerNumber is ignored, not thrown
      normalizedOwner = null;
    }
    if (normalizedOwner && e164 === normalizedOwner) block("owner_number");
  }

  if (suppressed && suppressed.has(e164)) block("suppressed");
}

function str(v, max, field) {
  const s = String(v ?? "").trim();
  if (!s || s.length > max) throw fail("invalid_plan", `${field} must be 1-${max} characters`);
  return s;
}

function limits(l = {}) {
  if (l === null || (l != null && typeof l !== "object")) throw fail("invalid_plan", "limits must be an object");
  const out = {};
  if (l?.date_range) {
    const { from, to } = l.date_range;
    if (!DATE.test(from) || !DATE.test(to) || from > to) throw fail("invalid_plan", "date_range invalid");
    out.date_range = { from, to };
  }
  if (l?.days_of_week) {
    if (!Array.isArray(l.days_of_week) || !l.days_of_week.every((d) => DAYS.includes(d))) throw fail("invalid_plan", "days_of_week invalid");
    out.days_of_week = [...new Set(l.days_of_week)];
  }
  if (l?.time_window) {
    const { start, end, tz } = l.time_window;
    if (!TIME.test(start) || !TIME.test(end) || start >= end || !tz || String(tz).length > 64) throw fail("invalid_plan", "time_window invalid");
    out.time_window = { start, end, tz: String(tz) };
  }
  if (l?.max_price) {
    const amount = Number(l.max_price.amount);
    if (!Number.isFinite(amount) || amount < 0 || String(l.max_price.currency || "USD").length > 8) throw fail("invalid_plan", "max_price invalid");
    out.max_price = { amount, currency: String(l.max_price.currency || "USD") };
  }
  if (l?.duration_minutes != null) {
    const m = Number(l.duration_minutes);
    if (!Number.isInteger(m) || m <= 0 || m > 600) throw fail("invalid_plan", "duration_minutes invalid");
    out.duration_minutes = m;
  }
  if (l?.notes) out.notes = str(l.notes, 500, "limits.notes");
  return out;
}

export function validatePlan(input) {
  const i = input || {};
  const language = i.language || "en";
  if (!["en", "es"].includes(language)) throw fail("invalid_plan", "language must be en or es");
  const shareable = {};
  for (const k of SHAREABLE_FIELDS) if (i.shareable?.[k] != null && String(i.shareable[k]).trim()) shareable[k] = String(i.shareable[k]).trim().slice(0, 200);
  let run_after = null;
  if (i.run_after) { run_after = parseIsoInstant(i.run_after); if (!run_after) throw fail("invalid_plan", "run_after must be an ISO-8601 date and time with a time zone, e.g. 2026-10-06T15:30:00-05:00"); }
  let number_e164;
  try { number_e164 = normalizeNumber(i.number); } catch (e) { throw fail("invalid_plan", e.message); }
  return {
    business_name: str(i.business_name, 200, "business_name"),
    number_e164,
    goal: str(i.goal, 1000, "goal"),
    limits: limits(i.limits),
    shareable,
    language,
    notes: i.notes ? str(i.notes, 1000, "notes") : null,
    run_after,
  };
}

function canonical(v) {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === "object") return Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical(v[k])]));
  return v;
}

/**
 * What the approval page shows about WHO the call is for and WHICH voice model places it (review
 * round 2, I2): the owner name the assistant says, and the local and cloud voice endpoints
 * (provider id, base URL, model) as they resolve now. Never a key. All of it is bot-writable in
 * crow.db (dashboard_settings, providers, role bindings, local marks), so the page shows it, the
 * view hash covers it, and the approval seals the one endpoint the call will use (`approvalContext`).
 */
export function endpointView(ep) {
  if (!ep || typeof ep !== "object") return null;
  const v = { provider: ep.provider == null ? null : String(ep.provider), base_url: ep.base_url == null ? null : String(ep.base_url), model: ep.model == null ? null : String(ep.model),
    // Review round 3 (d): the address the gateway judged and pins the call to, and whether the
    // provider key rides the call (never for a target on this host). Set by the gateway's judge.
    address: ep.address == null ? null : String(ep.address), credential: ep.credential == null ? null : !!ep.credential,
    // Round 4: "own" (this host: the literal is sealed) or "remote" (the canonical endpoint is
    // sealed; the address is judged again at each dial).
    class: ep.class == null ? null : String(ep.class), endpoint: ep.endpoint == null ? null : String(ep.endpoint) };
  if (ep.refused === true) v.refused = true;
  return v;
}
/** The longest owner name a call may carry (review round 3). */
export const OWNER_NAME_MAX = 64;
/** How far ahead an approval may schedule a call (review round 3); the ledger's max age is a day more. */
export const RUN_AFTER_MAX_DAYS = 30;
export function approvalPreview({ ownerName, local, cloud } = {}) {
  return { owner_name: String(ownerName ?? ""), local: endpointView(local), cloud: endpointView(cloud) };
}
/** The sealed call context: the owner name and the ONE endpoint this call dials (cloud only when
 *  the owner allowed it and one is set, the dispatcher's own rule). */
export function approvalContext({ ownerName, endpoint } = {}) {
  return { owner_name: String(ownerName ?? ""), voice: endpointView(endpoint) };
}
export function sameApprovalContext(a, b) {
  return JSON.stringify(canonical(a ?? null)) === JSON.stringify(canonical(b ?? null));
}

/**
 * Bot-written text as a page shows it (review round 2, M9): every C0/C1 control character
 * (a newline and a tab excepted), bidi override/isolate/mark, zero-width and BOM character is
 * replaced by a visible "[U+XXXX]", so a business name cannot hide or reorder what the owner reads.
 * The two pages carry a copy of this rule in their client code (VISIBLE_RE below is its source).
 */
export const VISIBLE_RE_SOURCE = "[\\u0000-\\u0008\\u000B-\\u001F\\u007F-\\u009F\\u061C\\u200B-\\u200F\\u202A-\\u202E\\u2060-\\u2069\\uFEFF]";
const VISIBLE_RE = new RegExp(VISIBLE_RE_SOURCE, "g");
export function visibleText(s) {
  return String(s ?? "").replace(VISIBLE_RE, (c) => "[U+" + c.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0") + "]");
}

/**
 * The plan the runner gets (review round 2, C1): exactly the validated form's keys (the limits
 * and shareable whitelists included), never a key the approval page does not show.
 */
export function runnerPlan(call) {
  const c = call || {};
  const l = limits(c.limits && typeof c.limits === "object" ? c.limits : {});
  const shareable = {};
  for (const k of SHAREABLE_FIELDS) if (c.shareable?.[k] != null && String(c.shareable[k]).trim()) shareable[k] = String(c.shareable[k]).trim().slice(0, 200);
  return { business_name: String(c.business_name ?? ""), number_e164: String(c.number_e164 ?? ""), goal: String(c.goal ?? ""), limits: l, shareable,
    language: c.language === "es" ? "es" : "en", notes: c.notes == null ? null : String(c.notes) };
}

/**
 * The hash of what an approval page is SHOWN (phone 0.2.12, review rounds 1 and 2). The routes
 * serve it as `plan_hash` and the approve route compares the posted value with this hash
 * RECOMPUTED from the row's own fields and the preview resolved at that moment, never with the
 * stored `plan_hash` column (a bot can write that column). It covers the plan fields (through
 * planHash) plus who asked (`created_by`), where the result goes (`deliver_to`), the proposed time
 * (`run_after`) and the approval preview (owner name, voice endpoints), so a swap of any of them
 * after the page rendered is a refusal, not an approval of content the owner never saw.
 */
export function approvalViewHash(call, preview = null) {
  const c = call || {};
  const view = { plan: planHash(c), created_by: c.created_by ?? null, deliver_to: c.deliver_to ?? null, run_after: c.run_after ?? null, preview: preview ?? null };
  return createHash("sha256").update("phone-approval-view-v2\0" + JSON.stringify(canonical(view))).digest("hex");
}

export function planHash(plan) {
  const { business_name, number_e164, goal, limits, shareable, language, notes } = plan;
  return createHash("sha256").update(JSON.stringify(canonical({ business_name, number_e164, goal, limits, shareable, language, notes }))).digest("hex");
}
