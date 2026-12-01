import { Router, json } from "express";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { pathToFileURL } from "node:url";
import { timingSafeEqual, createHash } from "node:crypto";
import { isIP } from "node:net";

const CROW_HOME = () => process.env.CROW_HOME || join(homedir(), ".crow");
function serverDir() {
  const installed = join(CROW_HOME(), "bundles", "phone", "server");
  if (existsSync(join(installed, "store.js"))) return installed;
  return join(process.env.CROW_APP_ROOT || join(homedir(), "crow"), "bundles", "phone", "server");
}
const bundleImport = (f) => import(pathToFileURL(join(serverDir(), f)).href);
/** The panel-side half of the bundle (panel/), resolved the same way: an installed
 *  copy first, else the app checkout. The approval-authority checks live there,
 *  never in server/: a bundle's server/ tree is bot-reachable and those checks
 *  read the gateway's own owner rule. See panel/authority.js. */
function panelDir() {
  const installed = join(CROW_HOME(), "bundles", "phone", "panel");
  if (existsSync(join(installed, "authority.js"))) return installed;
  return join(process.env.CROW_APP_ROOT || join(homedir(), "crow"), "bundles", "phone", "panel");
}
const panelImport = (f) => import(pathToFileURL(join(panelDir(), f)).href);
const appImport = (rel) => import(pathToFileURL(join(process.env.CROW_APP_ROOT || join(homedir(), "crow"), rel)).href);
const eqSecret = (a, b) => { const x = createHash("sha256").update(String(a)).digest(), y = createHash("sha256").update(String(b)).digest(); return timingSafeEqual(x, y); };

async function readSettings(db) {
  const rows = (await db.execute({ sql: "SELECT key, value FROM dashboard_settings WHERE key LIKE 'phone_%'", args: [] })).rows;
  const m = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  return {
    ownerName: m.phone_owner_name || "", ownerNumber: m.phone_owner_number || null,
    dailyCap: Number(m.phone_daily_cap || 10), localModel: m.phone_local_model || "", cloudModel: m.phone_cloud_model || "",
    tcpaAck: m.phone_tcpa_ack === "true",
  };
}

/** One read of the enabled provider row: the endpoint a call dials, plus the row it came from. */
async function liveLookup(db, spec) {
  if (!spec || !spec.includes("/")) return null;
  const [providerId, ...rest] = spec.split("/");
  const row = (await db.execute({ sql: "SELECT * FROM providers WHERE id = ? AND COALESCE(disabled,0)=0", args: [providerId] })).rows[0];
  if (!row) return null;
  // The row's key through the one mapper: the OPENED plaintext, never the stored
  // cell (an envelope is not a credential). A key this host cannot read fails
  // closed like an absent provider, rather than placing an unauthenticated call.
  const { providerRowToObject } = await appImport("servers/shared/provider-row.js");
  const mapped = providerRowToObject(row);
  if (mapped.keyState === "unreadable") return null;
  return { endpoint: { provider: providerId, base_url: row.base_url, api_key: mapped.apiKey || "none", model: rest.join("/"), label: spec }, row };
}

async function rowLookup(db, spec) {
  return (await liveLookup(db, spec))?.endpoint ?? null;
}

/**
 * A Phone model key to an endpoint. A raw "<provider>/<model>" is the row
 * lookup; a "role:<id>" takes the full role walk on this instance's bindings,
 * then the same row lookup of the resolved key. With `local`, any key (raw or
 * role) that isStrictCloud calls not proven local (a row flagged host "cloud"
 * on any hop, N4; or any hop not proven local, with this box's "This is
 * local" marks) gives {error:"local_now_cloud"}: the local slot fails closed.
 * A key the old host-column check called local logs one disagreement
 * (logStrictDisagreement). The verdict is taken on the live row the call
 * dials (the role context is memoized and can be up to a second stale), so
 * verdict and endpoint come from one read.
 *
 * This is the FULL shape: main's endpoint plus the provider id, which the judged target
 * (`endpointView`), the seal and the dispatcher show. `resolveModelSpec` is main's shape.
 */
export async function resolveVoiceEndpoint(db, spec, { local = false } = {}) {
  if (typeof spec !== "string" || !spec) return null;
  let key = spec;
  if (spec.startsWith("role:")) {
    const { resolveRole } = await appImport("servers/shared/model-roles-store.js");
    ({ key } = await resolveRole(db, spec, { need: "chat" }));
    if (!key) return null;
  }
  const live = await liveLookup(db, key);
  if (!live) return null;
  if (local) {
    let cloud = true; // an unreadable context or row is not proof of local
    try {
      const [{ loadRoleContext }, { isStrictCloud, oldCheckCloud, logStrictDisagreement }, { providerRowToObject }] = await Promise.all([
        appImport("servers/shared/model-roles-store.js"), appImport("servers/shared/provider-local-marks.js"), appImport("servers/shared/provider-row.js")]);
      const own = providerRowToObject(live.row);
      const ctx = await loadRoleContext(db);
      // The live row stands in for its context copy; the rest of the context only serves door hops.
      const providers = [own, ...ctx.providers.filter((p) => p.id !== own.id)];
      cloud = isStrictCloud(key, { providers, localMarks: ctx.localMarks });
      logStrictDisagreement("phone", key, { strictCloud: cloud, oldCloud: oldCheckCloud(key, { providers }) });
    } catch { /* fail closed */ }
    if (cloud) return { error: "local_now_cloud" };
  }
  return live.endpoint;
}

/**
 * The same resolution, returned as main returns it: `{ base_url, api_key, model, label }` and
 * nothing else (the golden values in tests/model-roles-behaviour-preserved.test.js). A caller
 * that needs the provider id calls `resolveVoiceEndpoint`; every other caller keeps this one.
 */
export async function resolveModelSpec(db, spec, options) {
  const ep = await resolveVoiceEndpoint(db, spec, options);
  if (!ep || ep.error) return ep;
  const { provider, ...main } = ep;
  return main;
}

// A repeated refresh failure warns once per message per minute (a stalled DB would otherwise warn on every
// rebind and every 30 s tick).
const WARN_EVERY_MS = 60_000;
const lastWarned = new Map(); // `${what}|${message}` -> at
export function warnRefreshFailure(what, err, now = Date.now()) {
  const msg = String(err?.message || err);
  const id = `${what}|${msg}`;
  const at = lastWarned.get(id);
  if (at !== undefined && now - at < WARN_EVERY_MS) return false;
  if (lastWarned.size > 100) lastWarned.clear();
  lastWarned.set(id, now);
  console.warn(`[phone] ${what}:`, msg);
  return true;
}

// The bindings-change and marks-change listeners are registered once per process (setBinding, markLocal and
// unmarkLocal fire them); they refresh the dispatcher settings of the router that initialised last. A failing
// refresh only warns.
let refreshOnChange = null;
let changeListenersRegistered = false;
async function listenForRoleChanges(refresh) {
  refreshOnChange = refresh;
  if (changeListenersRegistered) return;
  changeListenersRegistered = true;
  const onChange = () => {
    try {
      const p = refreshOnChange?.();
      if (p && typeof p.catch === "function") p.catch((e) => warnRefreshFailure("settings refresh after a role or mark change", e));
    } catch (e) { warnRefreshFailure("settings refresh after a role or mark change", e); }
  };
  try {
    const [{ addBindingsChangeListener }, { addLocalMarksChangeListener }] = await Promise.all([
      appImport("servers/shared/model-roles-store.js"), appImport("servers/shared/provider-local-marks.js")]);
    addBindingsChangeListener(onChange);
    addLocalMarksChangeListener(onChange);
  } catch (e) {
    changeListenersRegistered = false;
    console.warn("[phone] cannot follow role or mark changes at once (the 30 s refresh still applies):", e?.message);
  }
}

/**
 * Coalesce: at most one refresh runs and at most one waits behind it. Callers arriving while one waits share
 * it (it reads after every change they announce), so a stuck read never queues more than one behind it.
 */
export function coalesced(fn) {
  let running = null, pending = null;
  const run = () => {
    if (!running) {
      running = Promise.resolve().then(fn).finally(() => { running = null; });
      return running;
    }
    if (!pending) pending = running.catch(() => {}).then(() => { pending = null; return run(); });
    return pending;
  };
  return run;
}

/** The settings a call is placed with, resolved now: the owner name, the local voice endpoint (null
 *  when it is not proven local: `localNowCloud`) and the cloud one. The dispatcher's cache and the
 *  approval page (review round 2, I2) read it through this one function. */
export async function resolveCallSettings(db) {
  const next = await readSettings(db);
  // The dispatcher, the page's preview and the seal all show the provider id: the full shape.
  const r = await resolveVoiceEndpoint(db, next.localModel, { local: true });
  next.localNowCloud = !!r?.error;
  next.local = r?.error ? null : r;
  next.cloud = await resolveVoiceEndpoint(db, next.cloudModel);
  return next;
}

/**
 * The canonical form of a voice endpoint (review round 4), the PUBLIC class's sealed identity:
 * scheme; the host lower-cased in its IDNA/punycode form; the port made explicit (80/443 when
 * absent); the path with one trailing slash removed. A query, a fragment, credentials, or anything
 * that is not an absolute http(s) URL is refused (null).
 * TODO(S20): switch to servers/shared endpointKey once it is on main (the same rule).
 */
export function canonicalVoiceEndpoint(baseUrl) {
  const raw = String(baseUrl ?? "");
  if (!/^https?:\/\//i.test(raw)) return null;
  let u;
  try { u = new URL(raw); } catch { return null; }
  if (!/^https?:$/.test(u.protocol) || !u.hostname || u.username || u.password || u.search || u.hash || raw.includes("?") || raw.includes("#")) return null;
  const port = u.port || (u.protocol === "https:" ? "443" : "80");
  const path = u.pathname.endsWith("/") ? u.pathname.slice(0, -1) : u.pathname;
  return `${u.protocol}//${u.hostname.toLowerCase()}:${port}${path}`;
}

/**
 * Review rounds 3 and 4 (d): the voice endpoint judged against the gateway's own rules (CLAUDE.md
 * "A request never makes the gateway fetch itself"). The runner POSTs to `base_url` +
 * "/chat/completions", and `base_url` is a bot-writable providers row.
 *
 * The host is resolved ONCE (`models/self-target.js` targetAddresses: an IP literal is itself; a
 * name gives every A and AAAA answer) and EVERY answer is judged on its own literal URL by the
 * adapter guard (`ai/adapter-guard.js` judgeAdapterTarget, the model-op path) and by its address
 * class (`shared/ip-classify.js` classifyIp, so an IPv4 embedded in an IPv6 answer — NAT64, mapped,
 * 6to4, Teredo — decides too). Then one of two classes:
 *   - OWN: every answer is this host. Only at a VOUCHED model port, only at exactly
 *     `/v1/chat/completions` (never the `/llm/v1` door), never a gateway listen port, and with NO
 *     key. The literal the vouch accepted is the address, sealed and dialled exactly.
 *   - REMOTE: no answer is this host, loopback, link-local (cloud metadata), unspecified or
 *     multicast, and none is refused by the adapter guard. The canonical endpoint is sealed, not
 *     an address, because a cloud host's answers rotate; `dial_address` is one of the answers
 *     judged in THIS resolution, so the address judged is the address dialled.
 *   - Anything else (a mixture of own and remote answers, a name that does not resolve, a bad
 *     URL) is refused.
 * `guard` carries the seams (lookupFn, ownAddrs, knownLocalTargetFn). Returns
 * { ok: true, endpoint } — the endpoint plus class/endpoint/address/credential/dial_address, and
 * api_key only when it may ride — or { ok: false }. Never throws.
 */
const REMOTE_REFUSED_CLASSES = new Set(["unspecified", "loopback", "linklocal", "multicast", "invalid"]);
export async function judgeVoiceEndpoint(ep, guard = {}) {
  if (!ep || typeof ep !== "object") return { ok: false };
  try {
    const key = canonicalVoiceEndpoint(ep.base_url);
    if (!key) return { ok: false };
    const u = new URL(String(ep.base_url).replace(/\/+$/, "") + "/chat/completions");
    const [{ judgeAdapterTarget }, { targetAddresses, isOwnHostAddress }, { classifyIp }] = await Promise.all([
      appImport("servers/gateway/ai/adapter-guard.js"), appImport("servers/gateway/models/self-target.js"), appImport("servers/shared/ip-classify.js")]);
    const answers = await targetAddresses(u.href, guard.lookupFn ? { lookupFn: guard.lookupFn } : {});
    if (!answers.length) return { ok: false };
    const own = (a) => (guard.ownAddrs ? isOwnHostAddress(a, guard.ownAddrs) : isOwnHostAddress(a));
    const at = (a) => { const v = new URL(u.href); v.hostname = isIP(a) === 6 ? `[${a}]` : a; return v.href; };
    const judgeOne = (a) => judgeAdapterTarget(at(a), { kind: "model", providerId: ep.provider, ...guard });
    const base = { provider: ep.provider ?? null, base_url: ep.base_url, model: ep.model, label: ep.label, endpoint: key };
    // Own-host means the answer ITSELF is this host. An IPv4 embedded in an IPv6 answer (NAT64,
    // mapped, 6to4, Teredo) is never dialled as this host: a loopback or link-local one is refused
    // below with the remote class.
    const ownish = answers.map((x) => { const c = classifyIp(x.address); return !c.via && (own(x.address) || c.cls === "loopback"); });
    if (ownish.every(Boolean)) {
      // OWN: the first answer the guard accepts (vouched port, exact path, not a gateway port).
      if (u.pathname !== "/v1/chat/completions") return { ok: false };
      for (const x of answers) {
        const v = await judgeOne(x.address);
        if (v && v.mode === "own" && !v.target.self) {
          return { ok: true, endpoint: { ...base, class: "own", address: x.address, dial_address: x.address, credential: false } };
        }
      }
      return { ok: false };
    }
    if (ownish.some(Boolean)) return { ok: false };
    // REMOTE: every answer must pass, by class (embedded IPv4 included) and by the adapter guard.
    for (const x of answers) {
      const c = classifyIp(x.address);
      if (REMOTE_REFUSED_CLASSES.has(c.cls) || (c.v4 && own(c.v4))) return { ok: false };
      const v = await judgeOne(x.address);
      if (!v || v.mode === "refused" || v.mode === "own") return { ok: false };
    }
    const endpoint = { ...base, class: "remote", address: null, dial_address: answers[0].address, credential: true };
    const voiceKey = ep.api_key;
    if (voiceKey && voiceKey !== "none") return { ok: true, endpoint: { ...endpoint, api_key: voiceKey } };
    return { ok: true, endpoint };
  } catch { return { ok: false }; }
}

async function readLang(db) {
  try {
    const v = (await db.execute({ sql: "SELECT value FROM dashboard_settings WHERE key = 'language'", args: [] })).rows[0]?.value;
    return v === "es" ? "es" : "en";
  } catch { return "en"; }
}

export default function phoneRouter(authMiddleware, seams = {}) {
  const router = Router();
  let mods = null, db = seams.db || null, runner = seams.runner || null, authority = seams.authority || null, csrf = seams.csrf || null, notifyCard = seams.notifyCard || null;
  // Phone 0.2.12: the owner-approval seal and dial ledger (servers/shared/phone-approval-seal.js).
  // HOST-ONLY (it holds the token-mac key), so it is loaded HERE, in the gateway, and handed to the
  // store and the dispatcher as an object; nothing under server/ (bot-reachable) imports it.
  let approvals = seams.approvals || null;

  let ready = null;

  // Perch session -> its bot (store.perchSessionBot: a direct read, never adopts or
  // wakes a session, spec 2026-10-01 §4.1). A transient DB error throws → 500 via wrap.
  const perchSessionBot = seams.perchSessionBot || ((sid) => mods.store.perchSessionBot(db, sid));
  function ensure() { return ready ??= init().catch((e) => { ready = null; throw e; }); }

  async function init() {
    seams.onInit?.();
    const [store, plan, secrets, deliver, rc, disp, card, auth] = await Promise.all([
      ...["store.js", "plan.js", "secrets.js", "deliver.js", "runner-client.js", "dispatcher.js", "card.js"].map(bundleImport),
      panelImport("authority.js")]);
    if (!db) { const { createDbClient } = await appImport("servers/db.js"); db = createDbClient(); }
    const { initPhoneTables } = await bundleImport("init-tables.js"); await initPhoneTables(db);
    const secret = secrets.readRunnerSecret();
    if (!secret) console.warn("[phone] PHONE_RUNNER_SECRET not configured: calls cannot start until it is set (reinstall or set it in Extensions)");
    if (!runner) runner = rc.createRunnerClient({ baseUrl: process.env.PHONE_RUNNER_URL || "http://127.0.0.1:3065", secret });
    if (!authority) authority = auth;
    if (!approvals) { const { createPhoneApprovals } = await appImport("servers/shared/phone-approval-seal.js"); approvals = createPhoneApprovals(); }
    // crow.db's phone_suppression rows are NOT copied into the ledger (review round 1): they are
    // bot-writable, and a bot could fill the ledger's bounded list with them. They still block at
    // dial time (the dispatcher checks the union), they just never enter the list that counts.
    const m = { store, plan, secrets, deliver, disp, card };
    // Spec 2026-10-01 §4.2: card frames into the requesting Perch chat (the engine
    // checks I3). Resolved per push through the process singleton; never created here.
    if (!notifyCard) {
      let warnedNoEngine = false;
      notifyCard = async (sid, frame, opts) => {
        const { notifyCardToResident } = await appImport("servers/gateway/perch-interactive.js");
        const r = await notifyCardToResident(sid, frame, opts);
        if (r && r.reason === "no_engine") { if (!warnedNoEngine) { warnedNoEngine = true; console.warn("[phone] no Perch engine in this process yet: call cards appear when the chat is opened"); } }
        return r;
      };
    }
    if (seams.startDispatcher !== false) {
      const { createNotification } = await appImport("servers/shared/notifications.js");
      let perchMessage = null;
      try {
        const { getInteractiveEngine } = await appImport("servers/gateway/perch-interactive.js");
        perchMessage = deliver.enginePerchMessage(getInteractiveEngine); // no engine yet = transient (no_engine)
      } catch { /* perch unavailable → notify only */ }
      let cached = null, warnedLocalCloud = false;
      const readNow = async () => {
        const next = await resolveCallSettings(db);
        // The local slot on a provider not proven local: no local model (fail closed), logged once per episode.
        if (next.localNowCloud) { if (!warnedLocalCloud) { warnedLocalCloud = true; console.warn(`[phone] local model ${next.localModel} now resolves to a provider not proven local (local_now_cloud): local calls are refused until it is proven local again`); } }
        else warnedLocalCloud = false;
        cached = next;
      };
      // One refresh at a time and at most one waiting (coalesced), so an older read never overwrites a newer one.
      const refresh = coalesced(readNow);
      await refresh();
      await listenForRoleChanges(refresh); // a rebind or a mark change reaches the local slot at once
      setInterval(() => refresh().catch((e) => warnRefreshFailure("settings refresh", e)), 30000).unref(); // provider edits
      const settings = () => ({ ownerName: cached.ownerName, ownerNumber: cached.ownerNumber, dailyCap: cached.dailyCap, line: "interactive",
        model: (call) => (call.allow_cloud && cached.cloud) ? { ...cached.cloud, label: "cloud:" + cached.cloudModel } : (cached.local || null) });
      const d = (seams.createDispatcher || disp.createDispatcher)({ db, runner,
        deps: { notify: createNotification, deliver: deliver.deliverPhoneResult, perchMessage, notifyCard, approvals, judgeVoice: (ep) => judgeVoiceEndpoint(ep, seams.voiceGuard || {}) }, settings });
      seams.onDispatcher?.({ refresh, settings }); // test seam: drive the refresh, read what the dispatcher reads
      setInterval(() => d.tick().catch((e) => console.warn("[phone] dispatcher:", e.message)), 2000).unref();
    }
    mods = m;
    return mods;
  }

  const wrap = (fn) => async (req, res) => {
    try { await ensure(); await fn(req, res); }
    catch (e) {
      // The seal could not be written (no key, a corrupt or locked ledger): the approval did not happen.
      if (e && (e.name === "PhoneLedgerError" || e.name === "TokenMacKeyError")) {
        console.warn("[phone] approval seal unavailable:", e.message);
        return res.status(503).json({ error: "approval_seal_unavailable", message: "Crow could not record this approval securely, so the call was not approved. Check the gateway log." });
      }
      const st = { voice_target_refused: 409, owner_name_too_long: 409, run_after_too_far: 400, not_found: 404, not_pending: 409, not_editable: 409, invalid_plan: 400, rate_limited: 429, plan_changed: 409, plan_hash_required: 400 }[e.code] || 500; res.status(st).json({ error: e.code || "error", message: e.message });
    }
  };
  const pushCard = async (id) => {
    try { await mods.card.pushCallCard(db, await mods.store.getCall(db, id), notifyCard); }
    catch (e) { console.warn(`[phone] card push failed for ${id}: ${e.message}`); }
  };
  const csrfMw = async (req, res, next) => {
    if (!csrf) { const m = await appImport("servers/gateway/dashboard/shared/csrf.js"); csrf = m.csrfMiddleware; }
    return csrf(req, res, next);
  };

  router.use("/api/phone", json({ limit: "64kb" }));

  // Runner → gateway: redeem the single-use start token (runner secret, NOT a dashboard session).
  router.post("/api/phone/verify", wrap(async (req, res) => {
    const h = req.headers.authorization || "";
    const b = req.body || {};
    const secret = mods.secrets.readRunnerSecret();
    if (!secret || !h.startsWith("Bearer ") || !eqSecret(h.slice(7), secret)) return res.status(401).json({ ok: false });
    // Phone 0.2.12: the token alone is not enough (its hash is in bot-writable crow.db): the row's
    // owner seal must still verify and the dispatcher must have dialled it under that approval.
    const id = String(b.call_id || "");
    const row = await mods.store.getCall(db, id);
    if (!row || !approvals.verifyDialled(row)) return res.json({ ok: false });
    res.json({ ok: await mods.store.consumeToken(db, id, String(b.token || "")) });
  }));

  router.use("/api/phone", authMiddleware, csrfMw);

  // What an approval page is shown. `plan_hash` here is the VIEW hash (plan.js approvalViewHash)
  // over exactly these served fields, computed now, never the stored column: the approve route
  // recomputes it from the row and refuses on any difference, so a page can only approve what it
  // was served. The secret columns and the seal itself are never served.
  // Review round 2 (I2): the page also shows `approval_preview` (the owner name and the local and
  // cloud voice endpoints as they resolve NOW, never a key), and the view hash covers it.
  // Round 3 (d): each endpoint is shown as the gateway judged it (the pinned address, whether the
  // key rides), or marked refused; approving with a refused one is refused.
  const judge = (ep) => judgeVoiceEndpoint(ep, seams.voiceGuard || {});
  const currentPreview = async () => {
    const st = await resolveCallSettings(db);
    const judged = {};
    for (const k of ["local", "cloud"]) {
      if (!st[k]) { judged[k] = null; continue; }
      const j = await judge(st[k]);
      judged[k] = j.ok ? j.endpoint : { ...st[k], api_key: undefined, refused: true };
    }
    return { st, judged, preview: mods.plan.approvalPreview({ ownerName: st.ownerName, local: judged.local, cloud: judged.cloud }) };
  };
  const served = ({ token_hash, approved_by_session, approval_mac, approval_generation, approval_context_json, ...c }, preview) =>
    ({ ...c, approval_preview: preview, plan_hash: mods.plan.approvalViewHash(c, preview) });

  const localOnly = async (req, res) => {
    if (await authority.isLocalDashboardSession(db, req)) return true;
    res.status(403).json({ error: "local_login_required", message: "Sign in on this Crow with your password to use Phone (peer sign-in is not enough)." });
    return false;
  };

  // I7: any dashboard session may ask; only a local password session learns
  // the 2FA requirement and the cloud model label.
  router.get("/api/phone/whoami", wrap(async (req, res) => {
    const local = await authority.isLocalDashboardSession(db, req);
    if (!local) return res.json({ local: false, totp_required: false, cloud_model: null });
    const st = await readSettings(db);
    res.json({ local: true, totp_required: !!(await authority.totpRequired()), cloud_model: st.cloudModel || null });
  }));
  // I5: one Perch chat's calls — that session's bot only, newest 20, local only.
  router.get("/api/phone/perch/:sid/calls", wrap(async (req, res) => {
    if (!(await localOnly(req, res))) return;
    const sid = String(req.params.sid || "");
    const botId = await perchSessionBot(sid);
    if (!botId) return res.json({ calls: [] });
    const calls = await mods.store.listPerchCalls(db, sid, botId, 20);
    const { preview } = await currentPreview();
    res.json({ calls: calls.map((c) => served(c, preview)) });
  }));
  router.get("/api/phone/calls", wrap(async (req, res) => {
    if (!(await localOnly(req, res))) return;
    const calls = await mods.store.listCalls(db, { status: req.query.status || undefined, limit: 100 });
    const { preview } = await currentPreview();
    res.json({ calls: calls.map((c) => served(c, preview)) });
  }));
  router.get("/api/phone/calls/:id", wrap(async (req, res) => {
    if (!(await localOnly(req, res))) return;
    const c = await mods.store.getCall(db, req.params.id);
    if (!c) return res.status(404).json({ error: "not_found" });
    const { preview } = await currentPreview();
    res.json({ call: served(c, preview) });
  }));

  router.post("/api/phone/calls/:id/approve", wrap(async (req, res) => {
    const b = req.body || {};
    if (!(await authority.isLocalDashboardSession(db, req))) return res.status(403).json({ error: "local_login_required", message: "Sign in on this Crow with your password to approve calls (peer sign-in is not enough)." });
    if (!(await authority.stepUpOk(b.totp))) return res.status(403).json({ error: "totp_required", message: "Enter your current 2FA code." });
    if (b.business_confirmed !== true) return res.status(400).json({ error: "business_confirmation_required" });
    const st = await readSettings(db);
    if (!st.tcpaAck) return res.status(409).json({ error: "notice_not_acknowledged", message: "Acknowledge the AI-call notice in Phone settings first." });
    if (!String(st.ownerName || "").trim()) return res.status(409).json({ error: "owner_name_required", message: "Set your first name in Phone settings first (the assistant says who it is calling for)." });
    // "Approve now" sends run_after:null and clears any proposed time; an ISO
    // instant schedules it; an absent field keeps what is stored. Anything else
    // (a number, false, "", a loose date string) is refused, never ignored.
    let runAfter;
    if (b.run_after === null) runAfter = null;
    else if (b.run_after !== undefined) {
      runAfter = mods.plan.parseIsoInstant(b.run_after);
      if (!runAfter) return res.status(400).json({ error: "invalid_run_after", message: "run_after must be an ISO-8601 date and time with a time zone (or null for now)." });
    }
    // I4: the hash check runs last, after every other gate, so a refused session
    // or a missing 2FA code never learns whether the plan changed.
    // I2: the preview resolved NOW must be the one the page showed (the view hash covers it), and
    // the approval seals the owner name and the ONE endpoint this call will use.
    const { st: now, judged, preview } = await currentPreview();
    if (String(now.ownerName || "").length > mods.plan.OWNER_NAME_MAX) return res.status(409).json({ error: "owner_name_too_long", message: `Your name in Phone settings must be at most ${mods.plan.OWNER_NAME_MAX} characters.` });
    const endpoint = (b.allow_cloud && judged.cloud) ? judged.cloud : judged.local;
    if (endpoint && endpoint.refused) return res.status(409).json({ error: "voice_target_refused", message: "Crow will not contact that voice model address. Check the model provider settings." });
    await mods.store.approveCall(db, req.params.id, { session: req.dashboardSession, allowCloud: !!b.allow_cloud, edits: b.edits || undefined, runAfter,
      expectedHash: typeof b.plan_hash === "string" ? b.plan_hash : undefined, seal: approvals.sealApproval,
      preview, context: mods.plan.approvalContext({ ownerName: now.ownerName, endpoint }), voiceKey: endpoint ? endpoint.api_key : undefined });
    await pushCard(req.params.id);
    res.json({ ok: true });
  }));
  router.post("/api/phone/calls/:id/reject", wrap(async (req, res) => {
    if (!(await localOnly(req, res))) return;
    await mods.store.rejectCall(db, req.params.id, { revoke: (id) => approvals.revoke(id) }); await pushCard(req.params.id); res.json({ ok: true });
  }));
  router.post("/api/phone/calls/:id/edit", wrap(async (req, res) => {
    if (!(await localOnly(req, res))) return;
    // Round 3: the edit is validated first; only a valid edit voids the approval, then lands.
    await mods.store.editCall(db, req.params.id, (req.body || {}).edits || {}, { revoke: (id) => approvals.revoke(id) }); await pushCard(req.params.id); res.json({ ok: true });
  }));
  // Stop is gated only by a dashboard session (any, incl. peer SSO): stopping a call is always safe.
  // Stop always ends the call: ask the runner to stop; if the runner says it is
  // not running this call (orphaned by a runner restart), finalize it here.
  router.post("/api/phone/calls/:id/stop", wrap(async (req, res) => {
    const id = req.params.id;
    await Promise.resolve().then(() => runner.stop(id)).catch(() => {});
    const c = await mods.store.getCall(db, id);
    if (c && (c.status === "live" || c.status === "starting")) {
      let r = null;
      try { r = await runner.events(id, c.event_seq); } catch { /* unreachable: the dispatcher times it out */ }
      if (r && r.active === false && !r.done) {
        if (await mods.store.finalizeCall(db, id, { outcome: "stopped", booking: null, summary: null, error: "stopped by owner" })) await pushCard(id);
      }
    }
    res.json({ ok: true });
  }));
  router.post("/api/phone/calls/:id/farend", wrap(async (req, res) => {
    if (!(await localOnly(req, res))) return;
    const c = await mods.store.getCall(db, req.params.id);
    if (!c || c.status !== "live") return res.status(409).json({ error: "not_live" });
    const b = req.body || {};
    const text = String(b.text || "").slice(0, 1000).trim();
    if (!text) return res.status(400).json({ error: "empty" });
    await runner.farend(req.params.id, text); res.json({ ok: true });
  }));

  router.get("/api/phone/settings", wrap(async (req, res) => {
    if (!(await localOnly(req, res))) return;
    res.json(await readSettings(db));
  }));
  router.post("/api/phone/settings", wrap(async (req, res) => {
    const b = req.body || {};
    if (!(await authority.isLocalDashboardSession(db, req))) return res.status(403).json({ error: "local_login_required", message: "Sign in on this Crow with your password to change Phone settings." });
    if (!(await authority.stepUpOk(b.totp))) return res.status(403).json({ error: "totp_required", message: "Enter your current 2FA code." });
    const checkModel = async (spec, { local }) => {
      if (spec === "") return true;
      const role = spec.startsWith("role:");
      if (!role) {
        const [pid, ...rest] = spec.split("/");
        if (!pid || !rest.join("/")) { res.status(400).json({ error: "invalid_model", message: `Model must be "<provider_id>/<model>" with an existing, enabled provider.` }); return false; }
      }
      const r = await resolveModelSpec(db, spec, { local });
      if (r?.error) {
        const { t } = await appImport("servers/gateway/dashboard/shared/i18n.js");
        res.status(400).json({ error: "local_not_proven_local", message: t("phone.localNotProvenLocal", await readLang(db)) });
        return false;
      }
      if (!r) {
        res.status(400).json({ error: "invalid_model", message: role ? `Role "${spec.slice(5)}" is not set up on this Crow.` : `Model must be "<provider_id>/<model>" with an existing, enabled provider.` });
        return false;
      }
      return true;
    };
    if (b.localModel != null && !(await checkModel(String(b.localModel), { local: true }))) return;
    if (b.cloudModel != null && !(await checkModel(String(b.cloudModel), { local: false }))) return;
    const put = (k, v) => db.execute({ sql: "INSERT INTO dashboard_settings (key, value, updated_at) VALUES (?, ?, datetime('now')) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at", args: [k, String(v)] });
    if (b.ownerName != null && String(b.ownerName).length > mods.plan.OWNER_NAME_MAX) return res.status(400).json({ error: "owner_name_too_long", message: `Your name must be at most ${mods.plan.OWNER_NAME_MAX} characters.` });
    if (b.ownerName != null) await put("phone_owner_name", String(b.ownerName));
    if (b.ownerNumber) await put("phone_owner_number", mods.plan.normalizeNumber(b.ownerNumber));
    if (b.dailyCap != null) {
      const cap = Math.max(1, Math.min(50, Math.floor(Number(b.dailyCap)) || 10));
      approvals.setDailyCap(cap); // the cap that counts: outside crow.db (the row below only lowers it)
      await put("phone_daily_cap", cap);
    }
    if (b.localModel != null) await put("phone_local_model", String(b.localModel));
    if (b.cloudModel != null) await put("phone_cloud_model", String(b.cloudModel));
    if (b.tcpaAck === true) await put("phone_tcpa_ack", "true");
    res.json({ ok: true });
  }));

  if (seams.startDispatcher !== false) ensure().catch((e) => console.warn("[phone] init failed:", e.message));

  return router;
}
