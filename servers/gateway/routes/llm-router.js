/**
 * Gateway LLM-router route — folds the old standalone voice model proxy
 * (a retired systemd service on loopback :11435) INTO the gateway
 * as an OpenAI-compatible route.
 *
 *   POST /llm/v1/chat/completions   pick fast vs escalate, forward + stream
 *                                   (or a door forward when explicitly addressed)
 *   POST /llm/v1/{completions,embeddings,rerank}   door forwards only
 *   POST /llm/p/<provider>/v1/...    the provider-scoped door
 *   POST /llm/c/<provider>/v1/...    the cloud door (consented cloud rows only)
 *   GET  /llm/v1/models             voice ids + forwardable door models
 *
 * It does ONE job: choose which local model answers each turn, then forward the
 * request verbatim and stream the response straight back. The Meta Glasses and
 * the Kiosk display both point their LLM base_url here, so each keeps running
 * its own tool loop — MCP tools, the client-side crow_wm window/media control,
 * and token streaming all keep working; this route only chooses the upstream.
 *
 * Routing (ported verbatim from model-proxy.mjs):
 *   - default             → fast model  (crow-voice / qwen3.5-4b, :8011)
 *   - leading "!escalate"  → escalation model (crow-chat / qwen3.6-35b-a3b, :8003)
 *   - tool-intent / recent tool context → escalation (the fast 4B narrates tool
 *     use instead of calling; the 35B is the far better tool-caller).
 *
 * SECURITY: mounted WITHOUT dashboardAuth. isAllowedNetwork() rejects bare
 * loopback (auth.js), and a host-networked voice device arrives as loopback, so
 * password/network auth here would 403 every legitimate turn. The gateway
 * listens on ALL interfaces (LAN + tailnet + loopback), so binding is not a
 * boundary. Every /llm/v1 and /llm/p request — the voice path included
 * (Casey decision 2026-10-02: every voice device is on Tailscale) — door
 * addressing (provider path /llm/p/<provider>/v1, the X-Crow-Provider header,
 * a qualified "<provider>/<model>" id, or a bare id that resolves to a
 * forwardable row) and /llm/acquire are limited to loopback and the tailnet
 * (100.64.0.0/10, fd7a:115c:a1e0::/48) or a bearer token. Funnel is refused
 * here (first middleware, so CROW_DASHBOARD_PUBLIC cannot bypass it) and by
 * the global rejectFunneledMiddleware (asserted in tests/auth-network.test.js).
 * NOT a pi gateway: it never spawns pi.
 *
 * IDENTITY (phase A1, SHADOW): every one of those three checks now also asks
 * models/door-identity.js WHO is calling — loopback, local-token, peer-token,
 * owner-login (Serve + the owner's tailnet login) or unidentified — and records
 * one bounded, deduped, token-free "would refuse" line when today's rule admits
 * an unidentified caller. The class never changes the answer: that is
 * CROW_LLM_DOOR_ENFORCE=1's job, which is OFF by default and, when on, refuses
 * `unidentified` with 401 DOOR_CREDENTIAL_REQUIRED (and a caller it cannot name
 * at all — the classifier threw — with 503 DOOR_IDENTITY_UNAVAILABLE). The Nest's
 * `llm-door:unidentified-callers` item summarises the last 24 h.
 *
 * The cloud door /llm/c is stricter than the rest (roles phase 2, Task 16;
 * models/cloud-door.js): it adds a real provider key inside the gateway, so
 * the tailnet is NOT enough. Only a loopback socket with no forwarding header
 * and no Tailscale identity header, carrying the per-boot cloud-door token
 * (and no other token), reaches it; Funnel is refused by name. It forwards
 * only to the row's own base URL, only while this box's consent still matches
 * that URL and key (re-read every request), over https, through safeRequest.
 * No --no-auth bypass exists: the router never reads that flag. A same-box
 * forwarder that adds no forwarding or tailscale-* header (`tailscale serve
 * --tcp` onto this port, a host-network container) looks exactly like a bot:
 * there the token is the only gate. Provider server tools (web_search and the
 * like) pass, since they run on the user's own key; OpenRouter's
 * models/route/provider and anthropic's mcp_servers are stripped.
 *
 * A RELAYED SOCKET (a contained bot's egress relay, or a walled add-on's mark —
 * servers/shared/bot-doors.js isRelayedSocket) never authenticates as the owner
 * here: the local MCP token, the models token and a paired instance's peer token
 * all have their verifier in bot-writable crow.db, so a bot could write one and
 * present it. Such a caller keeps the door it legitimately has — the source rule
 * (a bot reaches /llm/v1 and /llm/p with no bearer at all) and the cloud door's
 * own token — and nothing else (doorCallerAllowed).
 */

import express from "express";
import { Readable } from "node:stream";
import { createHash } from "node:crypto";
import dns from "node:dns";
import { createDbClient } from "../../db.js";
import { resolveProviderConfig } from "../ai/resolve-profile.js";
import { maybeAcquireLocalProvider, warmProviderByName, getNativeHandle } from "../gpu-orchestrator.js";
import { requesterTag } from "../requester-tag.js";
import { ReservedError, readReservation } from "../box-reservation.js";
import { isAddonRelayAddr, isRelayedSocket } from "../../shared/bot-doors.js";
import {
  ADDON_MODEL_DOOR_KINDS, ADDON_MODEL_HEADER, addonIdForModelToken, addonModelOpOf, isAddonModelGrantValue, takeAddonModelSlot,
} from "../../shared/addon-model-door.js";
import { addonModelOpGrant } from "../../shared/addon-walls-file.js";
import { resolveCrowHome } from "../../shared/crow-home.js";
import { ServingClassError } from "../models/serving-class.js";
import { connectTimeout, isTimeoutError, LLM_CONNECT_TIMEOUT_MS } from "../../shared/http-timeout.js";
import { isLazyLoader } from "../../shared/lazy-loader.js";
import { extractUsageFromOpenAIResponse, recordUsageEvent } from "../../shared/metering.js";
import { resolveTenantId } from "../../shared/tenancy.js";
import { loadProviders } from "../../shared/providers.js";
import { validateLocalToken, validateModelsToken } from "../local-token.js";
import { resolveDoorTarget, listDoorModels, isTrustedDoorRequest, isTrustedDoorSource, isDoorUrl, forwardedAddrs, isLocalClassTarget, DOOR_PROVIDER_HEADER, DOOR_HOP_HEADER } from "../models/door-resolve.js";
import { classifyDoorCaller, DOOR_CLASS, recordDoorShadow, ownerTailnetLogin, doorEnforceOn } from "../models/door-identity.js";
import { classifyPeer, normalizeAddr } from "../../shared/peer-class.js";
import { classifyIp } from "../../shared/ip-classify.js";
import { isForeignInstanceHost } from "../../shared/provider-host.js";
import { getOrCreateLocalInstanceId, validateInstanceToken } from "../instance-registry.js";
import { providerDoorUrl } from "../models/door.js";
import { isIP } from "node:net";
import { pinnedTargetOf, pinnedLookup, dialAt, isAllowedSelfPath, isAllowedSelfForward, isRebindableHost, gatewayListenPorts, isForbiddenSelfTarget, targetHost } from "../models/self-target.js";
import { isKnownLocalModelTarget, describeTarget, logOwnHostTargetRefusal, nativeHandleVouchDeps } from "../models/local-model-servers.js";
import { safeRequest, readJson } from "../models/safe-upstream.js";
import { createCloudDoor, CLOUD_DOOR_DEFAULTS } from "../models/cloud-door.js";
import { validateLlmCloudToken } from "../local-token.js";
import { readCloudConsent, readCloudConsentSalt } from "../../shared/cloud-consent.js";
import { providerRowToObject } from "../../shared/provider-row.js";
import { PROVIDER_KEY_UNREADABLE } from "../../shared/provider-keyring.js";
import { nowContext, relativeDatesContext, mentionsRelativeDay } from "../../shared/relative-dates.js";
import { withTurnContext } from "../voice/context-echo.js";
import { createSseEchoFilter, stripJsonEcho } from "../voice/sse-echo.js";
import { resolveRole } from "../../shared/model-roles-store.js";
import { resolveVoiceKeys, logRoleMiss, VOICE_RAW_KEYS } from "../../shared/voice-keys.js";
import { isRoleRef } from "../../shared/model-roles.js";

/**
 * THE ADDRESSES A JUDGEMENT IS ABOUT. `pinnedTargetOf` resolves a NAME target ONCE
 * and keeps every answer in resolver order (`dialAnswers`); that LIST is handed to
 * the own-host vouch (`isKnownLocalModelTarget`), which judges each answer in order
 * and answers with the one address that passed — and `dialAt` turns THAT address
 * into the connection's pin (`pinnedLookup`). So exactly one address is dialled and
 * it is one that was judged: a dual-stack `localhost` whose ::1 has nothing
 * listening still reaches the model bound to 127.0.0.1. An IP literal needs
 * neither: the URL already carries the exact address, so there is nothing to hand
 * over and no second resolution is possible.
 */
function dialAddressesOf(target) {
  if (!target) return undefined;
  if (Array.isArray(target.dialAnswers) && target.dialAnswers.length) return target.dialAnswers.map((a) => a.address);
  return target.dial ? [target.dial.address] : undefined;
}

/**
 * THE DEPS OF ONE OWN-HOST VOUCH: the addresses that will be dialled, plus the
 * `status()` of the live native handle THIS gateway's orchestrator holds for
 * exactly `ctx.providerId` (looked up by provider id, never by port;
 * `local-model-servers.js` `nativeHandleVouchDeps`, the one builder of that dep).
 * A native model's state-file reservation names the pid of the gateway that
 * registered it, so after a restart only the handle proves the port is ours
 * (`ownNativeHandleVouches`).
 */
export function vouchDepsFor(dialAddresses, ctx, { nativeHandleFn = getNativeHandle } = {}) {
  const out = {};
  if (dialAddresses) out.dialAddresses = dialAddresses;
  const providerId = ctx && typeof ctx.providerId === "string" ? ctx.providerId : null;
  Object.assign(out, nativeHandleVouchDeps(providerId, { nativeHandleFn }));
  return Object.keys(out).length ? out : undefined;
}

// The raw fast/escalate keys are computed once, in servers/shared/voice-keys.js.
const { fast: FAST_KEY, escalate: ESC_KEY } = VOICE_RAW_KEYS;
// Disable visible chain-of-thought on the fast voice route (set "0" to keep it).
const FAST_DISABLE_THINKING = (process.env.COMPANION_FAST_DISABLE_THINKING || "1") !== "0";

// Leading tokens that force escalation to the big model. Stripped before forward.
const ESCALATE_RE = /^\s*!escalate\b[:,]?\s*/i;

// Smart tool-intent escalation. The fast 4B reliably chats but tends to NARRATE
// tool use ("I'll search your music") instead of emitting a tool call, and
// !escalate can't survive speech-to-text. So when tools are on the table and the
// user's message reads like an action request, route to the big model (a far
// better tool-caller). Set COMPANION_TOOL_ESCALATION=0 to disable.
const TOOL_ESCALATION = (process.env.COMPANION_TOOL_ESCALATION || "1") !== "0";
// Action verbs/targets that map to a voice turn's crow_wm + storage tools
// (open/play media, transport control, search, files, image gen, calls). Word-
// boundary, case-insensitive. False positives only cost a slower (still-correct)
// turn; false negatives look like a hang — so this leans toward escalating.
const TOOL_INTENT_RE = new RegExp(
  "\\b(" +
    [
      "open", "launch", "play", "pause", "unpause", "resume", "stop",
      "mute", "unmute", "skip", "rewind", "volume", "louder", "quieter",
      "turn it (up|down)", "turn (up|down)",
      "watch", "show me", "pull up", "bring up", "go to", "navigate", "browse",
      "search", "look up", "look for", "find me", "google",
      "youtube", "jellyfin", "plex", "playlist",
      "upload", "download", "list (my )?files",
      "wallpaper", "background", "generate (an? )?(image|picture|background)",
      "video call", "start a call", "set (the )?background",
    ].join("|") +
    ")\\b",
  "i"
);

// How many trailing messages count as "recent" for sticky escalation. A tool turn
// leaves an assistant{tool_calls} + tool-result + assistant-reply in history (~3
// msgs); a plain turn adds ~2. A window of 8 keeps the next ~2-3 conversational
// follow-ups on the big model, then reverts to the fast model for pure chat.
const TOOL_CONTEXT_LOOKBACK = parseInt(process.env.COMPANION_TOOL_CONTEXT_LOOKBACK || "8", 10);

function splitKey(key) {
  const i = key.indexOf("/");
  return i < 0 ? [key, undefined] : [key.slice(0, i), key.slice(i + 1)];
}

// Resolve a "provider/model" key → { baseUrl, model, apiKey }. Cached briefly so
// we don't hit the DB every request, but short enough to pick up registry edits.
const _cache = new Map(); // key -> { at, val }
const CACHE_MS = 15000;
let _db = null;
function db() {
  if (!_db) _db = createDbClient();
  return _db;
}
async function resolveKey(key) {
  const hit = _cache.get(key);
  const now = Date.now();
  if (hit && now - hit.at < CACHE_MS) return hit.val;
  const [providerId, modelId] = splitKey(key);
  const r = await resolveProviderConfig(db(), providerId, modelId);
  const val = {
    baseUrl: (r.baseUrl || r.base_url || "").replace(/\/$/, ""),
    model: r.model || r.modelId || r.model_id || modelId,
    apiKey: r.apiKey || "none",
    keyState: r.keyState ?? (r.apiKey ? "sealed" : "none"),
  };
  _cache.set(key, { at: now, val });
  return val;
}

/**
 * 503 for a provider whose saved key this process cannot read (design §3.2):
 * zero upstream requests, never the stored cell, never a "none" fallback.
 */
function unreadableKeyBody(providerId) {
  return { code: PROVIDER_KEY_UNREADABLE, message: PROVIDER_KEY_UNREADABLE, provider: providerId ?? null };
}

/**
 * Raise (at most once per provider) the existing "needs a key on this device"
 * bell for an unreadable key. Fire and forget: a notification-table problem must
 * never change the door's answer.
 */
function noteUnreadableProviderKey(providerId) {
  if (typeof providerId !== "string" || providerId === "") return;
  void (async () => {
    try {
      const { noticeProviderKeyUnreadable } = await import("../../shared/provider-key-need.js");
      await noticeProviderKeyUnreadable(db(), providerId);
    } catch { /* the bell is best effort */ }
  })();
}

function authHeaders(apiKey) {
  return apiKey && apiKey !== "none" ? { Authorization: `Bearer ${apiKey}` } : {};
}

/**
 * The dedicated voice-turn model id ("crow-companion"). Only a request naming exactly this id gets the turn
 * context below: a request with no model, an unknown id or a bare fast/escalate id (a peer, pi-lab, an outside
 * client) is forwarded as it came. The voice route still accepts it (the retired AI Companion used to send it);
 * renaming it belongs to the voice redesign that owns /llm/v1.
 */
export const COMPANION_TURN_MODEL = "crow-companion";

/**
 * The bare model ids a request may name and still get the voice heuristics: the resolved fast and escalate
 * ids, the raw constants' ids (a client configured before a role was chosen keeps working) and
 * COMPANION_TURN_MODEL. With the raw keys this is exactly the old constant list.
 */
export function companionModelIds(keys) {
  const ids = [keys?.fast, keys?.escalate, FAST_KEY, ESC_KEY]
    .map((k) => (typeof k === "string" ? splitKey(k)[1] : undefined))
    .filter(Boolean);
  return [...new Set([...ids, COMPANION_TURN_MODEL])];
}

/** The cloud door's token check: the cloud-door hash only (never the local or models token). */
async function defaultCloudTokenAuth(token) {
  if (!token) return false;
  try { return await validateLlmCloudToken(db(), token); } catch { return false; }
}

/** One row, read fresh from the providers table (never the 30 s providers cache). */
async function defaultCloudProviders(id) {
  const { rows } = await db().execute({ sql: "SELECT * FROM providers WHERE id = ?", args: [id] });
  return rows[0] ? { [id]: providerRowToObject(rows[0]) } : {};
}

/** This box's consent map and salt, read fresh on every request. */
async function defaultCloudConsent() {
  const [consent, salt] = await Promise.all([readCloudConsent(db()), readCloudConsentSalt(db())]);
  return { consent, salt };
}

async function defaultDoorAuth(token) {
  if (!token) return false;
  try { return (await validateLocalToken(db(), token)) || (await validateModelsToken(db(), token)); } catch { return false; }
}

/** A paired instance's per-peer token: the crow_instances row it authenticates,
 * or null. validateInstanceToken applies the one trust predicate (trusted, not
 * revoked, not paused) and reads the row fresh, so a revoke lands immediately. */
async function defaultPeerDoorToken(token) {
  if (!token) return null;
  try { return await validateInstanceToken(db(), token); } catch { return null; }
}

// ---- the door's shadow census (private engineering notes, the AR3 work) ----
// The source rule is about to be narrowed to loopback and the tailnet with no
// bearer exception, so this line is the live confirmation that nothing is
// admitted by a credential today: it fires ONLY when the source check FAILED
// and a bearer then VALIDATED, and it names the FIRST source the rule refused —
// the socket, then each forwarded entry in header order — so a loopback socket
// relaying a LAN client logs the LAN address, never 127.0.0.1.
//
// Rails, all load-bearing:
//  - an entry that is not an address logs the class `invalid` ONLY: the value
//    can be an obfuscated token or carry control characters, and is never echoed;
//  - the token, `req.ip` and every other header value are never logged; the
//    route and the optional `x-crow-client` tag are bounded and printable-only;
//  - at most one line per (class, address) per DOOR_CENSUS_WINDOW_MS, whatever
//    the route, in a map capped at DOOR_CENSUS_MAX_KEYS with the oldest evicted,
//    so a spray of spoofed addresses cannot grow memory;
//  - no DB write, no setting, no counter file.
export const DOOR_CENSUS_WINDOW_MS = 60 * 60 * 1000; // one line per key per hour
export const DOOR_CENSUS_MAX_KEYS = 256;
const doorCensusSeen = new Map(); // "<class> <address>" -> last logged at, ms

/** The capped map's size, and a reset. Test seams; nothing else reads them. */
export function doorCensusSize() { return doorCensusSeen.size; }
export function resetDoorCensus() { doorCensusSeen.clear(); }

/** Census bucket for one source address the door refused: `loopback`, `tailnet`,
 * `lan`, `bridge`, `public` or `invalid`. Only reached for a source the trust
 * check already rejected, so loopback/tailnet here mean an exotic spelling.
 * `bridge` is Docker's 172.16/12; the documentation/lab ranges land in `lan`
 * because an address there is not reachable from the internet either. */
function censusClass(addr) {
  if (addr === null || addr === undefined || String(addr).trim() === "") return "invalid";
  const { cls, v4, via } = classifyIp(addr);
  if (cls === "invalid") return "invalid";
  // An IPv4 reached through a translator or tunnel is not a local source.
  if (via !== null && via !== "mapped") return "public";
  if (cls === "loopback") return "loopback";
  if (isTrustedDoorSource(addr)) return "tailnet";
  // classifyIp leaves v4 null for a plain IPv4 literal, so test the address itself too.
  if (cls === "private") return /^172\.(1[6-9]|2\d|3[01])\./.test(v4 ?? normalizeAddr(addr) ?? "") ? "bridge" : "lan";
  if (cls === "public") return "public";
  return "lan";
}

/** The first source the rule refused: the socket, then each forwarded address in
 * header order. `undefined` when every source was trusted (never happens on the
 * census path), `null` for a forwarded value that is not an address. */
function firstUntrustedDoorSource(socketAddr, headers) {
  if (!isTrustedDoorSource(socketAddr)) return socketAddr ?? null;
  for (const a of forwardedAddrs(headers || {})) {
    if (a === null || !isTrustedDoorSource(a)) return a;
  }
  return undefined;
}

/** Printable, bounded copy of an untrusted string (control characters -> "?"). */
function printable(s, max) {
  return String(s ?? "").replace(/[^\x20-\x7e]/g, "?").slice(0, max);
}

/** The census line (see the block above). Never throws: a logger that throws
 * must not change whether the door admitted the request. */
function logBearerAdmission(req, deps, socketAddr) {
  try {
    const addr = firstUntrustedDoorSource(socketAddr, req.headers);
    if (addr === undefined) return;
    const cls = censusClass(addr);
    // An IPv6 zone id (`fe80::1%anything`) is caller-chosen text: never logged.
    // Anything that is not a plain address after that is logged as its class only.
    const bare = String(normalizeAddr(addr) ?? "").replace(/%.*$/, "");
    const plain = cls !== "invalid" && /^[0-9a-f:.]+$/i.test(bare);
    const where = plain ? `${cls} ${bare.slice(0, 64)}` : cls;
    const now = deps.nowFn();
    const last = doorCensusSeen.get(where);
    if (last !== undefined && now - last < DOOR_CENSUS_WINDOW_MS) return;
    doorCensusSeen.delete(where);
    doorCensusSeen.set(where, now);
    while (doorCensusSeen.size > DOOR_CENSUS_MAX_KEYS) doorCensusSeen.delete(doorCensusSeen.keys().next().value);
    const route = doorRouteOf(req);
    const raw = req.headers["x-crow-client"];
    const client = printable(Array.isArray(raw) ? raw[0] : raw, 80).trim() || "-";
    deps.logFn(`[llm-router] bearer admitted from a non-tailnet source (would be refused after AR3): ${where} route=${route} client=${client}`);
  } catch { /* the census never changes the door's answer */ }
}

/**
 * The door's one gate, for /llm/v1, /llm/p and /llm/acquire.
 *
 * The allow/deny ANSWER is exactly today's: a loopback/tailnet source
 * (isTrustedDoorRequest), or a bearer the door's own check accepts. Nothing
 * about it changes here.
 *
 * What is new (phase A1, SHADOW): an admitted caller is then classified
 * (models/door-identity.js) — loopback, local-token, peer-token, owner-login or
 * unidentified. When the answer is YES but the class is `unidentified` (the
 * caller's only credential is its 100.64/10 address), one bounded, deduped,
 * token-free "would refuse" line is recorded. Only with
 * CROW_LLM_DOOR_ENFORCE=1 does that same caller get refused instead, and then
 * with 401 DOOR_CREDENTIAL_REQUIRED (see doorRefusal), never the source rule's
 * 403. In shadow mode a classifier failure leaves the answer untouched; under
 * CROW_LLM_DOOR_ENFORCE=1 an undetermined caller is refused with 503
 * DOOR_IDENTITY_UNAVAILABLE (see doorRefusal), because there the identity rule
 * IS the door.
 */

/** One WARN per process for a classifier that throws while the door enforces:
 * the operator needs to see it, and a broken classifier is one bug, not one per
 * request. */
let doorIdentityFailureLogged = false;

/**
 * THE ADD-ON MODEL DOOR (servers/shared/addon-model-door.js), the one admit path
 * for a walled add-on's relay mark. A caller on the mark is admitted only when
 * ALL of these hold, judged on the RAW target (`req.originalUrl`, which Express
 * never case-folds or trims, unlike its routing): the exact method and target
 * of one op in ADDON_MODEL_OPS, no bearer, a model token that is a live spawn's
 * of add-on X, and X's grant in addon-walls.json — re-read on every call, so a
 * revoke lands on the next request — naming that op with one exact
 * `<provider>/<model>`. Returns `{ id, op, model }` or null. Never throws.
 */
function addonModelAdmit(req, deps, socketAddr) {
  try {
    if (!isAddonRelayAddr(socketAddr)) return null;
    const op = addonModelOpOf(req.method, req.originalUrl);
    if (!op) return null;
    if (req.headers.authorization !== undefined) return null;
    const token = req.headers[ADDON_MODEL_HEADER];
    const id = addonIdForModelToken(typeof token === "string" ? token : null);
    if (!id) return null;
    const model = deps.addonModelGrantFn(id, op);
    if (!isAddonModelGrantValue(model)) return null;
    return { id, op, model };
  } catch {
    return null;
  }
}

async function doorCallerAllowed(req, deps) {
  const socketAddr = deps.remoteAddressFn(req);
  // A walled add-on's mark is admitted ONLY through its model-op grant (above);
  // every other request on the mark falls through to today's rule, which refuses it.
  req.crowAddonModel = addonModelAdmit(req, deps, socketAddr);
  if (req.crowAddonModel) return true;
  // A socket the egress relay opened (a contained bot, or a walled add-on) is
  // never the owner here. Both credentials this door's bearer check knows are
  // owner/lifecycle authority whose verifier lives in bot-writable crow.db: the
  // full local MCP token and the models token (`mcp_local_token_hash` /
  // `mcp_models_token_hash` in dashboard_settings), and the classifier below
  // also tries a paired instance's per-peer token (`crow_instances.auth_token_hash`).
  // A contained bot has crow.db bound read-write, so it can write any of those
  // and then present its own value — the same hole localTokenAuthMiddleware
  // closes for the full local token (servers/gateway/local-token.js: a relayed
  // socket simply never authenticates with it).
  //
  // What a relayed caller keeps: the door's own source rule (a bot reaches
  // /llm/v1 and /llm/p with no bearer at all, on its loopback mark) and the
  // path-scoped cloud door (/llm/c, models/cloud-door.js, its own token and
  // consent). Only the owner-authority bearers are refused, and only on the
  // mark: nothing about a non-relayed caller changes.
  const relayed = isRelayedSocket(req.socket);
  // Today's answer first, unchanged: the socket AND every forwarded address
  // loopback/tailnet (final review I1), or a bearer the door's check accepts.
  let allowed;
  if (isTrustedDoorRequest(socketAddr, req.headers)) {
    allowed = true;
  } else {
    const h = req.headers.authorization || "";
    allowed = !relayed && h.startsWith("Bearer ") && (await deps.doorAuthFn(h.slice(7)));
    // Admitted by the credential alone: exactly the case the census exists for.
    if (allowed) logBearerAdmission(req, deps, socketAddr);
  }
  // A refused caller is refused for the same reason as before, and is never
  // classified: no token lookup is spent on somebody the door already turned
  // away.
  if (!allowed) return false;

  // Then WHO is calling, so a caller admitted only on its tailnet address can be
  // counted (shadow) or refused (CROW_LLM_DOOR_ENFORCE=1). A request already
  // classified by an earlier gate keeps that verdict (/llm/v1 and /llm/p are
  // gated before the body parser AND again in handleDoor).
  if (!req.crowDoor) {
    try {
      req.crowDoor = await deps.classifyDoorCallerFn(req, {
        remoteAddressFn: deps.remoteAddressFn,
        classifyPeerFn: deps.classifyPeerFn,
        // The classifier names the credential a caller presented. On a relayed
        // socket neither resolver is asked at all: a bot-written hash must not
        // even be NAMED owner or peer authority there (under
        // CROW_LLM_DOOR_ENFORCE=1 that class is what admits a caller), and the
        // refusal above is the only answer either token can earn.
        localTokenFn: relayed ? async () => false : deps.localTokenFn,
        peerTokenFn: relayed ? async () => null : deps.peerTokenFn,
        ownerLogin: deps.ownerLoginFn(),
        nowFn: deps.nowFn,
        // Shadow mode memoises a token's verdict; enforcement never does, so a
        // revoked peer token lands on the next request.
        memoize: !deps.enforceFn(),
      });
    } catch {
      req.crowDoor = null;
      // A classifier that throws proves nothing.
      //  - shadow mode: unchanged, the answer stays YES (a broken census must
      //    not close a door that is open today);
      //  - CROW_LLM_DOOR_ENFORCE=1: identity IS the rule, so "unknown" must
      //    refuse — 503 DOOR_IDENTITY_UNAVAILABLE (doorRefusal), which says our
      //    census broke rather than pretending the caller lacks a credential.
      //    A loopback caller included: under enforcement nobody is admitted on
      //    an address alone, so an address we cannot classify is not a pass.
      if (deps.enforceFn()) {
        req.crowDoorUnavailable = true;
        if (!doorIdentityFailureLogged) {
          doorIdentityFailureLogged = true;
          try {
            deps.logFn(`[llm-router] WARN the door's caller classifier threw while CROW_LLM_DOOR_ENFORCE=1: refusing undetermined callers with DOOR_IDENTITY_UNAVAILABLE`);
          } catch { /* logging never changes the answer */ }
        }
        return false;
      }
    }
  }

  if (req.crowDoor && req.crowDoor.cls === DOOR_CLASS.UNIDENTIFIED) {
    if (deps.enforceFn()) {
      // The one behaviour CROW_LLM_DOOR_ENFORCE=1 adds. The caller answers 401
      // from doorRefusal; the event is logged (deduped) as a real refusal.
      req.crowDoorRefused = true;
      noteDoorShadow(req, deps, true);
      return false;
    }
    // Shadow: recorded, never refused. The model id lives in the body, which
    // for /llm/v1 and /llm/p is parsed AFTER this gate, so those are finished by
    // the middleware mounted after the parser; /llm/acquire's body is already
    // parsed when its own gate runs.
    if (req.body !== undefined) noteDoorShadow(req, deps, false);
  }
  return true;
}

/** The door a request came to, as a FIXED label (models/door-identity.js
 *  DOOR_ROUTES): "v1", "p" or "acquire", else "other". Never the caller's path
 *  or method — a caller-chosen subpath (/llm/v1/<random>, /llm/p/<random>/…)
 *  would otherwise mint a fresh dedupe key and log line per request and push a
 *  real source out of the census ring. */
function doorRouteOf(req) {
  const p = `${(req && req.baseUrl) || ""}${(req && req.path) || ""}`;
  if (/^\/llm\/v1(?:\/|$)/i.test(p)) return "v1";
  if (/^\/llm\/p(?:\/|$)/i.test(p)) return "p";
  if (/^\/llm\/acquire(?:\/|$)/i.test(p)) return "acquire";
  return "other";
}

/** The provider a request names: the /llm/p/<id>/… path segment (the door the
 *  path-scoped callers use), else the model id's own prefix. Caller-chosen
 *  either way, so it is only ever used to look a name up in this instance's own
 *  providers, and is never echoed. */
function doorProviderOf(req, model) {
  const p = `${(req && req.baseUrl) || ""}${(req && req.path) || ""}`;
  const m = /^\/llm\/p\/([^/]+)/i.exec(p);
  if (m) {
    try { return decodeURIComponent(m[1]); } catch { return m[1]; }
  }
  const slash = model.indexOf("/");
  return slash > 0 ? model.slice(0, slash) : null;
}

/** The model label the census keeps: the caller's own model id ONLY when it
 *  belongs to a provider this instance knows (the provider set is ours, so the
 *  value is not free-form caller text), else "other", else null for a request
 *  with no body to read. */
function doorModelOf(req, deps) {
  const raw = req && req.body && typeof req.body === "object" ? req.body.model : null;
  if (typeof raw !== "string") return null;
  const model = printable(raw, 120).trim();
  if (!model) return null;
  let providers = {};
  try { providers = (deps.loadProvidersFn() || {}).providers || {}; } catch { providers = {}; }
  const pid = doorProviderOf(req, model);
  return pid && Object.prototype.hasOwnProperty.call(providers, pid) ? model : "other";
}

/**
 * Record this request's would-refuse/refused event once (the gate stashes the
 * verdict; the middleware mounted after the body parser — or its error handler,
 * when the body never parsed — fills the model id in). Idempotent, so the
 * acquire route can record where its body is already parsed. Never throws.
 */
function noteDoorShadow(req, deps, enforced) {
  const d = req && req.crowDoor;
  if (!d || d.cls !== DOOR_CLASS.UNIDENTIFIED || d.recorded) return false;
  d.recorded = true;
  return recordDoorShadow({
    cls: d.cls,
    source: d.source,
    login: d.login,
    route: doorRouteOf(req),
    model: doorModelOf(req, deps),
    enforced,
  }, deps.nowFn(), deps.logFn);
}

/** The refusal body for a caller the door did not admit: 401 when the identity
 *  rule (CROW_LLM_DOOR_ENFORCE=1) refused an unidentified caller, 503
 *  DOOR_IDENTITY_UNAVAILABLE when it could not classify the caller at all while
 *  enforcing (our census failed, not the caller's credential), 403 for the
 *  source rule that has always been here. */
function doorRefusal(req, res, { message, acquire = false }) {
  if (req && req.crowDoorUnavailable) {
    const m = "the model door could not establish who is calling, and it now requires a Crow credential";
    return acquire
      ? res.status(503).json({ ok: false, error: "DOOR_IDENTITY_UNAVAILABLE", message: m })
      : res.status(503).json({ error: { code: "DOOR_IDENTITY_UNAVAILABLE", message: m } });
  }
  if (req && req.crowDoorRefused) {
    const m = "this caller has no Crow credential, and the model door now requires one";
    return acquire
      ? res.status(401).json({ ok: false, error: "DOOR_CREDENTIAL_REQUIRED", message: m })
      : res.status(401).json({ error: { code: "DOOR_CREDENTIAL_REQUIRED", message: m } });
  }
  return acquire
    ? res.status(403).json({ ok: false, error: "DOOR_SOURCE_REFUSED", message })
    : res.status(403).json({ error: { code: "DOOR_SOURCE_REFUSED", message } });
}

function incomingHop(req) {
  const n = Number.parseInt(String(req.headers[DOOR_HOP_HEADER] || "0"), 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * THE LOCKED-TURN PIN (the writer is scripts/pi-bots/pi_contain_agent.mjs
 * CONTAINED_PIN_HEADER / pinOfBaseUrl, which puts this header on the generated models.json entry of a
 * report pickup's contained spawn).
 *
 * The bridge's local-model floor judged a provider row BEFORE the turn started, but `providers` is
 * bot-writable in crow.db, so the row can be pointed at another address between that judgement and
 * this dial — and the door forwards from the row it reads AT REQUEST TIME. A local-class flip (one
 * lane/box instead of another) is not refused by any address rule, so the pin is the rule: the value
 * is sha256 of the base URL the floor judged, the door hashes the row's CURRENT base URL the same way
 * (both trim trailing slashes, exactly as the forward URL is built), and a mismatch is refused before
 * any forward and before acquireFn. A request with no pin header — every caller but such a turn — is
 * untouched.
 */
export const LOCKED_TURN_PIN_HEADER = "x-crow-pin-base";
/** The pin value for a base URL (mirrored by pi_contain_agent.mjs pinOfBaseUrl; a test pins the two). */
export function pinBaseValue(baseUrl) {
  return createHash("sha256").update(String(baseUrl == null ? "" : baseUrl).replace(/\/+$/, "")).digest("hex");
}

/** Forward one door request and stream the response back. */
async function forwardDoor(req, res, target, op, deps, { ownHostOnly = false } = {}) {
  // THE LOCKED-TURN PIN, first: a request that names the endpoint its turn was judged on is never
  // forwarded to a different one (the row is bot-writable, so this is the only thing that keeps the
  // floor's judgement true at dial time). Nothing is opened and nothing is acquired before this. A
  // request that CARRIES the header must carry a matching value: an empty, duplicated or malformed one
  // is refused too (fail closed), and only a request without the header at all keeps today's path.
  if (Object.prototype.hasOwnProperty.call(req.headers, LOCKED_TURN_PIN_HEADER)) {
    const pinned = req.headers[LOCKED_TURN_PIN_HEADER];
    if (typeof pinned !== "string" || pinned !== pinBaseValue(target.url)) {
      return res.status(409).json({ error: { code: "LOCKED_TURN_PIN_MISMATCH", message: `provider "${target.providerId}" is not the endpoint this turn was judged on; the door refuses the forward` } });
    }
  }
  if (target.keyState === "unreadable") {
    noteUnreadableProviderKey(target.providerId);
    return res.status(503).json({ error: unreadableKeyBody(target.providerId) });
  }
  const body = { ...(req.body || {}), model: target.modelId };
  const headers = { "Content-Type": "application/json", Accept: req.headers.accept || "application/json", ...authHeaders(target.apiKey) };
  let base = target.url;
  if (target.doorKind === "native-foreign") {
    headers[DOOR_PROVIDER_HEADER] = target.providerId;
    // Final review minor 5: a pre-plan-2 row stores the BARE /llm/v1 door. A
    // peer on an old router ignores X-Crow-Provider and would answer with its
    // companion heuristics (the wrong model, silently); the provider-scoped
    // path makes an old peer answer 404 instead (loud), a new one routes it.
    if (/\/llm\/v1$/i.test(base)) base = providerDoorUrl(base.replace(/\/llm\/v1$/i, "/llm/v1"), target.providerId);
  }
  // Every door forward carries hop+1 (upstream model servers ignore it); the
  // receiving door refuses a forward to another door at hop >= 1 and anything
  // at hop >= 2 (508), so even a non-door-shaped self-loop terminates.
  headers[DOOR_HOP_HEADER] = String(incomingHop(req) + 1);
  const url = `${base}/${op}`;
  // THE CONFUSED DEPUTY (security review 2026-11). `base` came from a providers
  // row — bot-writable in every field (base_url, api_key, gpu_policy) — so a
  // caller could point it at this BOX with a path that is not a model operation
  // (`/llm/models/<m>/start?x=`, `/llm/acquire`, the kiosk announce routes …) and
  // hand it an api_key the row carries. The forward then leaves as a fresh,
  // UNMARKED loopback socket, so every "a relayed socket never authenticates as
  // the owner" rule is bypassed in one hop. Refused BEFORE acquireFn, so a
  // refused forward never starts or evicts a model either.
  //
  // THE PATH RULE applies to EVERY caller, not only a relayed one: the row is
  // the same bot-writable row whoever asks, and an operator voice turn or a
  // `completeText` job would run the same unmarked loopback work. The rule is a
  // PATH rule, not a port rule: co-hosted sibling gateways exist (crow :3001 and
  // crow-r4 :3008 on one box), so "any port" is judged, and the only targets
  // allowed on this host are `/v1/<op>` (a model server's own port) and
  // `/llm/v1/<op>` (this gateway's own door, which a bot may already call), with
  // no query and no fragment (models/self-target.js isAllowedSelfPath). For a
  // RELAYED caller `/llm/v1/<op>` is limited further to this gateway's OWN listen
  // ports (`own.self`): a sibling's model door is not a door this gateway hands a
  // bot (`isAllowedSelfForward`). A name we could not resolve is refused for
  // EVERY caller (N1), not only a relayed one: our lookup and the fetch's are
  // two resolutions of the same name, and the request would fail on the second
  // one anyway. The name is resolved through the same `deps.lookupFn` seam the
  // voice path (`handleChat`) and `completeText` use, so it is judged here and
  // not by the fetch's own lookup.
  const relayed = isRelayedSocket(req.socket);
  const own = await pinnedTargetOf(url, { lookupFn: deps.lookupFn, ports: deps.listenPortsFn() });
  if (own.unresolved || (own.own && !isAllowedSelfForward(url, { relayed, self: own.self }))) {
    return res.status(403).json({ error: { code: "SELF_TARGET_REFUSED", message: `provider "${target.providerId}" points at this gateway${relayed ? "; a relayed caller may not use it as a forward" : ""}` } });
  }
  // An add-on model-op call lands only on THIS host (and, below, only on a vouched
  // listener): a row repointed at a tailnet peer is refused, never forwarded.
  if (ownHostOnly && !own.own) return notForwardable(res, target.providerId);
  // Unconditional (relayed or not, and the one thing every own-host target gets):
  // a provider's api_key never travels to a forward that lands on this box. The
  // key came from the same bot-writable row, and none of the server types Crow
  // launches on this host (native llama-server, an inference bundle, an external
  // engine) takes a bearer — see the launch layer: buildLlamaServerArgs passes no
  // --api-key, bundle providers are registered with apiKey "none", and an
  // external engine has no auth at all.
  if (own.own) delete headers.Authorization;
  if (target.doorKind === "native-owned" || target.doorKind === "bundle") {
    await deps.acquireFn(target.providerId, { requester: requesterTag(req) });
  }
  // THE OWN-HOST VOUCH (models/local-model-servers.js), AFTER the acquire and
  // immediately before the fetch: the address class alone is not enough, because a
  // contained bot shares the host network and can write this very row
  // (`base_url: http://127.0.0.1:<free port>/v1`) and then listen there itself
  // with a relay. It must be (1) a port some source OUTSIDE crow.db vouches for
  // (a docker/compose publish, a live native reservation, an operator pin) AND
  // (2) held by a listener that is not a bot. The acquire comes first on purpose:
  // starting a cold native model is what makes its listener and its reservation
  // exist. Refusal is this door's existing not-forwardable answer, logged once.
  let known = null;
  if (own.own) {
    known = await deps.knownLocalTargetFn(url, dialAddressesOf(own), { providerId: target.providerId });
    if (!known.local) {
      const { address, port } = describeTarget(url);
      logOwnHostTargetRefusal({ address: known.address || address, port, providerId: target.providerId, reason: known.reason }, deps.logFn);
      // The target IS on this machine; what failed is the vouch (owner-approved wording, 2026-11-28).
      return res.status(400).json({ error: { code: "NOT_FORWARDABLE", message: `provider "${target.providerId}" is on this machine, but Crow could not confirm the program listening on that port is a model server it started or knows; start the model from Crow, or pin the endpoint, and try again.` } });
    }
  }
  // WHERE THE SOCKET OPENS. An own-host target whose host is a NAME (`localhost`, a
  // tailnet name this box answers on) was resolved ONCE above, and the vouch judged
  // every answer IN ORDER: the connection is opened to the address the vouch
  // accepted (`known.address`, `dialAt`), through `pinnedLookup`, so nothing
  // resolves the name a second time between the judgement and the connect and the
  // address dialled is one that was judged. An IP-literal target already carries
  // its address.
  const dialTo = own.own && own.dial ? dialAt(known, own.dial) : null;
  // AN OWN-HOST FORWARD ALWAYS GOES THROUGH `safeRequest` (H1), even for an IP
  // literal: `fetch` cannot verify the socket it got, and the race (a same-uid bot
  // opening a SO_REUSEPORT listener on the model's port between this check and the
  // connect) is about exactly that socket. `verifiedConnection` opens the socket
  // itself, verifies the ACCEPTED end before a request byte is written, and never
  // pools it. A remote target keeps plain fetch / the pinned transport.
  const verifiedAddress = own.own ? ((dialTo && dialTo.address) || targetHost(url) || null) : null;
  let upstream;
  try {
    const t = connectTimeout(LLM_CONNECT_TIMEOUT_MS);
    // NO REDIRECTS: a 3xx is never followed. A redirect from a model server is
    // either a misconfiguration or an attempt to move the forward somewhere the
    // own-host checks above never judged, and Node would follow it on a fresh
    // socket of its own.
    upstream = t.disarm(dialTo || verifiedAddress
      ? await deps.requestFn(url, {
        method: "POST", headers, body: JSON.stringify(body), signal: t.signal,
        timeoutMs: LLM_CONNECT_TIMEOUT_MS, idleTimeoutMs: 0,
        lookupFn: pinnedLookup(dialTo || { address: verifiedAddress, family: isIP(verifiedAddress) }), allowAddressFn: () => true,
        verifiedConnection: verifiedAddress
          ? { address: verifiedAddress, deps: deps.vouchDeps, log: deps.logFn, providerId: target.providerId }
          : null,
      })
      : await fetch(url, { method: "POST", headers, body: JSON.stringify(body), signal: t.signal, redirect: "manual" }));
  } catch (e) {
    // A connection that is not one Crow accepts (a bot won the reuseport race):
    // the door's existing not-forwardable refusal, with its own reason logged once
    // by the transport (models/verified-connect.js) — never a 502, which would
    // read like a broken model server.
    if (e && e.code === "CONNECTION_NOT_TRUSTED") {
      return res.status(400).json({ error: { code: "NOT_FORWARDABLE", message: `provider "${target.providerId}" is not on a loopback, private or tailnet address; the door never forwards to the internet` } });
    }
    const msg = isTimeoutError(e) ? `upstream connect timeout after ${Math.round(LLM_CONNECT_TIMEOUT_MS / 1000)}s` : `upstream ${target.providerId} unreachable: ${e.message}`;
    return res.status(502).json({ error: { code: "UPSTREAM_UNREACHABLE", message: msg } });
  }
  if (upstream.status >= 300 && upstream.status < 400) {
    try {
      if (dialTo || verifiedAddress) upstream.stream?.destroy?.();
      else upstream.body?.cancel?.()?.catch?.(() => {});
    } catch { /* the body is irrelevant */ }
    return res.status(502).json({ error: { code: "UPSTREAM_UNREACHABLE", message: `upstream ${target.providerId} unreachable: redirect ${upstream.status} not followed` } });
  }
  console.log(`[llm-router] door ${op} -> ${target.providerId}/${target.modelId} (${target.doorKind}) requester=${requesterTag(req)}`);
  res.status(upstream.status);
  res.set("Content-Type", (dialTo || verifiedAddress ? upstream.headers?.["content-type"] : upstream.headers.get("content-type")) || "application/json");
  // fetch hands a web stream, safeRequest a Node one; both are piped the same below.
  const nodeUpstream = (dialTo || verifiedAddress) ? upstream.stream : (upstream.body ? Readable.fromWeb(upstream.body) : null);
  if (!nodeUpstream) return res.end();
  await new Promise((resolve) => {
    const s = nodeUpstream;
    s.on("error", (e) => { console.error(`[llm-router] door stream error: ${e.message}`); if (!res.writableEnded) res.end(); resolve(); });
    // A client abort destroys the stream with "close", not "error", and res never
    // emits "finish": resolve on close too, or one promise leaks per aborted stream.
    res.on("close", () => { s.destroy(); resolve(); });
    res.on("finish", resolve);
    s.pipe(res);
  });
}

function doorTargetFor(req, deps, keys) {
  const cfg = deps.loadProvidersFn() || { providers: {} };
  return resolveDoorTarget({
    providers: cfg.providers || {},
    providerHeader: (req.params && req.params.provider) || req.headers[DOOR_PROVIDER_HEADER] || null,
    model: req.body && req.body.model,
    companionModelIds: companionModelIds(keys),
    hop: incomingHop(req),
  });
}

function sendDoorError(res, t) {
  return res.status(t.status).json({ error: { code: t.code, message: t.message, ...(t.candidates ? { candidates: t.candidates } : {}) } });
}

/** A beside hold's refusal reason (a render/video job sharing the card). */
const BESIDE_REASON = "gpu_job_beside";

/**
 * The system note that says why a start was refused. A beside hold names the
 * render/video job rather than claiming the box is reserved by somebody.
 */
function reservedDegradeNote(err) {
  const until = err.expires_at || "?";
  if (err.reason === BESIDE_REASON) {
    return `Note: a render/video job is using part of the box (${err.owner} until ${until}); the larger model does not fit beside it, answer with what you have.`;
  }
  return `Note: the box is reserved (by ${err.owner} until ${until}); the larger model is unavailable, answer with what you have.`;
}

/** Program-facing door: orchestrator refusals answer 409, as /llm/acquire does. */
function sendAcquireError(res, err) {
  if (err instanceof ReservedError) {
    return res.status(409).json({ error: { code: "box_reserved", message: err.message, owner: err.owner, expires_at: err.expires_at, reason: err.reason } });
  }
  if (err instanceof ServingClassError) {
    return res.status(409).json({ error: { code: "serving_class_refused", message: err.message, serving_class: err.servingClass } });
  }
  return res.status(502).json({ error: { code: "router_error", message: err?.message || String(err) } });
}

/** The door's not-forwardable refusal, as forwardDoor words it for an unvouched own-host target. */
function notForwardable(res, providerId) {
  return res.status(400).json({ error: { code: "NOT_FORWARDABLE", message: `provider "${providerId}" is not on a loopback, private or tailnet address; the door never forwards to the internet` } });
}

/**
 * One add-on model-op call. The caller was admitted by addonModelAdmit in the
 * /llm/v1 source gate, which read the grant ONCE for this request and took the
 * add-on's call slot; that same grant is used here. The body `model` is
 * overwritten with the granted `<provider>/<model>` and the door's provider, pin
 * and hop headers are dropped, so nothing the add-on sends picks the target. A
 * target whose door kind runs an acquire (bundle, native) is refused, so a grant
 * never starts or evicts a model, and so is a door URL; the forward must land on
 * this host and be vouched.
 */
async function handleAddonModel(req, res, op, deps, keys) {
  if (!req.crowAddonModel || req.crowAddonModel.op !== op) {
    return doorRefusal(req, res, { message: "door addressing is limited to loopback and the tailnet, or a bearer token" });
  }
  const grant = req.crowAddonModel;
  delete req.headers[DOOR_PROVIDER_HEADER];
  delete req.headers[LOCKED_TURN_PIN_HEADER];
  delete req.headers[DOOR_HOP_HEADER];
  const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
  req.body = { ...body, model: grant.model };
  const door = doorTargetFor(req, deps, keys);
  if (door.kind === "error") {
    if (door.code === PROVIDER_KEY_UNREADABLE) noteUnreadableProviderKey(door.providerId);
    return sendDoorError(res, door);
  }
  if (door.kind !== "forward") {
    return res.status(404).json({ error: { code: "MODEL_NOT_FOUND", message: `no forwardable local model "${grant.model}" for /${op}` } });
  }
  if (!ADDON_MODEL_DOOR_KINDS.includes(door.doorKind) || isDoorUrl(door.url)) return notForwardable(res, door.providerId);
  try { await forwardDoor(req, res, door, op, deps, { ownHostOnly: true }); }
  catch (err) { if (!res.headersSent) sendAcquireError(res, err); }
}

/** One door request: resolve, gate the caller, forward. */
async function handleDoor(req, res, op, deps, door) {
  if (!(await doorCallerAllowed(req, deps))) {
    return doorRefusal(req, res, { message: "door addressing is limited to loopback and the tailnet, or a bearer token" });
  }
  if (door.kind === "error") {
    if (door.code === PROVIDER_KEY_UNREADABLE) noteUnreadableProviderKey(door.providerId);
    return sendDoorError(res, door);
  }
  try { await forwardDoor(req, res, door, op, deps); }
  catch (err) { if (!res.headersSent) sendAcquireError(res, err); }
}

// Flatten the latest user message to plain text (string or multi-part content).
function lastUserText(body) {
  const msgs = Array.isArray(body?.messages) ? body.messages : [];
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i]?.role === "user") {
      const c = msgs[i].content;
      return typeof c === "string"
        ? c
        : Array.isArray(c)
          ? c.map((p) => (typeof p === "string" ? p : p?.text || "")).join(" ")
          : "";
    }
  }
  return "";
}

function wantsEscalation(body) {
  return ESCALATE_RE.test(lastUserText(body));
}

// True when there's tool activity in the recent message window: a mid-loop tool
// result, OR a prior assistant turn that called a tool. The latter catches
// conversational FOLLOW-UPS that continue an action ("Josh Johnson stand-up
// comedy" after "play Josh Johnson on YouTube") which carry no action verb of
// their own and would otherwise fall back to the tool-weak fast model.
function recentToolContext(body) {
  const msgs = Array.isArray(body?.messages) ? body.messages : [];
  const start = Math.max(0, msgs.length - TOOL_CONTEXT_LOOKBACK);
  for (let i = msgs.length - 1; i >= start; i--) {
    const m = msgs[i];
    if (m?.role === "tool") return true;
    if (m?.role === "assistant" && Array.isArray(m.tool_calls) && m.tool_calls.length) return true;
  }
  return false;
}

// Escalate when tools are available AND either there's recent tool context or the
// user's message reads like an action request the fast model would only narrate.
function wantsToolEscalation(body) {
  if (!TOOL_ESCALATION) return false;
  const tools = body?.tools;
  if (!Array.isArray(tools) || tools.length === 0) return false;
  if (recentToolContext(body)) return true;
  return TOOL_INTENT_RE.test(lastUserText(body));
}

// Strip the !escalate token from the latest user message in-place (so the model
// and the transcript the model sees never contain it).
function stripEscalate(body) {
  const msgs = Array.isArray(body?.messages) ? body.messages : [];
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i]?.role === "user") {
      const c = msgs[i].content;
      if (typeof c === "string") {
        msgs[i] = { ...msgs[i], content: c.replace(ESCALATE_RE, "") };
      } else if (Array.isArray(c)) {
        msgs[i] = {
          ...msgs[i],
          content: c.map((p) =>
            typeof p === "object" && typeof p?.text === "string"
              ? { ...p, text: p.text.replace(ESCALATE_RE, "") }
              : p
          ),
        };
      }
      return;
    }
  }
}

/**
 * The voice turn's context (dates follow-up to queue item 17a). A voice client sends a static system prompt and
 * no date, so "add a dentist appointment Monday" had nothing to count from. On a request naming COMPANION_TURN_MODEL,
 * the LAST user message gets [Now] (every turn) and [Dates] (when the user's words name a relative day), closed by
 * the [Note] line (context-echo.js withTurnContext). Never the system message or an earlier message: a voice client
 * keeps the raw text in its memory, so history (and the prefix cache over it) matches turn to turn. Server zone (the
 * client sends none). Skipped when the message already carries a [Now]/[Dates] line or a dashboard-style "Current date
 * and time:" stamp. COMPANION_TURN_CONTEXT=0 turns it off (read per request).
 * → the injected context text (for the echo guard), or null when nothing was added.
 */
const ALREADY_STAMPED = /^\[(Now|Dates)\] |Current date and time:/m;
function injectCompanionTurnContext(body, now) {
  if (process.env.COMPANION_TURN_CONTEXT === "0") return null;
  if (body?.model !== COMPANION_TURN_MODEL) return null;
  const msgs = Array.isArray(body.messages) ? body.messages : [];
  let i = msgs.length - 1;
  while (i >= 0 && msgs[i]?.role !== "user") i--;
  if (i < 0) return null;
  const text = lastUserText(body);
  if (ALREADY_STAMPED.test(text)) return null;
  const ctx = nowContext(now, null) + (mentionsRelativeDay(text) ? `\n${relativeDatesContext(now, null)}` : "");
  const c = msgs[i].content;
  if (typeof c === "string") {
    msgs[i] = { ...msgs[i], content: withTurnContext(ctx, c) };
  } else if (Array.isArray(c)) {
    const k = c.findIndex((p) => p && typeof p === "object" && p.type === "text" && typeof p.text === "string");
    const content = c.slice();
    if (k >= 0) content[k] = { ...c[k], text: withTurnContext(ctx, c[k].text) };
    else content.unshift({ type: "text", text: withTurnContext(ctx, "") });
    msgs[i] = { ...msgs[i], content };
  } else {
    return null;
  }
  return ctx;
}

/** The reply-side echo guard for an injected turn: SSE by content-type, else a whole JSON body. */
function echoTransform(contentType, ctx) {
  if (/text\/event-stream/i.test(contentType || "")) return createSseEchoFilter([ctx]);
  const decoder = new TextDecoder("utf-8");
  let all = "";
  return {
    write(chunk) { all += decoder.decode(chunk, { stream: true }); return ""; },
    end() { all += decoder.decode(); return stripJsonEcho(all, [ctx]); },
  };
}

/** The fast/escalate keys the router and the kiosk voice turn share. */
export const VOICE_ROUTE_KEYS = Object.freeze({ fast: FAST_KEY, escalate: ESC_KEY });
/** COMPANION_TOOL_ESCALATION: may a voice turn escalate on tool/action intent at all? (The Bot Builder's ability line asks.) */
export function toolEscalationEnabled() { return TOOL_ESCALATION; }

/**
 * THE voice routing policy (kiosk spec §7.2): the same decision /llm/v1 makes,
 * callable in-process so the kiosk needs no HTTP hop. `messages` is the full
 * OpenAI-style list; `hasTools` says whether the turn advertises any tools.
 * `actionIntent` (the in-process voice turn only; /llm/v1 never sets it): the user
 * asked for an action and the assistant has tools the quick model was not offered,
 * so the quick model could only pretend (queue item 29) — escalate.
 */
export function chooseVoiceRoute(messages, { hasTools = false, actionIntent = false, keys = VOICE_ROUTE_KEYS } = {}) {
  const body = { messages: Array.isArray(messages) ? messages : [], tools: hasTools ? [{}] : [] };
  if (wantsEscalation(body)) return { route: "escalate", reason: "manual", key: keys.escalate };
  // COMPANION_TOOL_ESCALATION=0 turns this off too (the same switch as the tool-intent regex).
  if (actionIntent === true && TOOL_ESCALATION) return { route: "escalate", reason: "action-intent", key: keys.escalate };
  if (wantsToolEscalation(body)) return { route: "escalate", reason: "tool-intent", key: keys.escalate };
  return { route: "fast", reason: null, key: keys.fast };
}

// resolveVoiceKeys lives in the light servers/shared/voice-keys.js (Task 20, m9); re-exported here for its callers.
export { resolveVoiceKeys };

/**
 * A bot's fast voice model key: a raw key comes back unchanged; a `role:` ref resolves by the full walk (an
 * explicit ref, so a seeded binding serves it); a missing key or an unresolvable role gives `fallback`.
 */
export async function resolveBotVoiceKey(dbc, key, { fallback } = {}) {
  if (typeof key !== "string" || !key) return fallback;
  if (!isRoleRef(key)) return key;
  try {
    const r = await resolveRole(dbc, key, { need: "chat" });
    if (r && typeof r.key === "string" && r.key) return r.key;
    logRoleMiss(`bot ${key}`, r);
  } catch (err) {
    logRoleMiss(`bot ${key}`, { reason: err?.message || String(err) });
  }
  return fallback;
}

/** deps.resolveVoiceKeysFn(db()) with the raw constants on any failure (the db client itself included). */
async function voiceKeysFor(deps) {
  try {
    const k = await deps.resolveVoiceKeysFn(db());
    if (k && typeof k.fast === "string" && typeof k.escalate === "string") return k;
  } catch (err) {
    logRoleMiss("voice keys", { reason: err?.message || String(err) });
  }
  // No keys read: nothing is proven local (the strict check, Task 20).
  return { fast: FAST_KEY, escalate: ESC_KEY, fastRole: null, escalateRole: null, fastCloud: true, escalateCloud: true };
}

export const resolveVoiceKey = (key) => resolveKey(key);

/**
 * THE VOICE PATH'S TARGET RULE — the door's rule for EVERY caller.
 *
 * This path resolves its upstream from the same bot-writable `providers` row
 * (resolveKeyFn) as the door, so it gets the same two rules, and it applies them
 * BEFORE `maybeAcquireLocalProvider` (a refused turn must not start or evict a
 * model):
 *
 *   a) THE PATH RULE (`isAllowedSelfForward`): on this host (any port, co-hosted
 *      siblings included) only an exact `/v1/<op>` or `/llm/v1/<op>` model call
 *      with no query and no fragment. For a RELAYED caller `/llm/v1/<op>` is
 *      limited to this gateway's own listen ports (`self`), and
 *      `own.unresolved` — a name the resolver did not answer for, `*.ts.net`
 *      included — is refused for EVERY caller (N1): our lookup and the fetch's
 *      are two resolutions of the name, and the request would fail on the
 *      second one anyway.
 *   a2) THE FORBIDDEN-ADDRESS RULE, for EVERY caller: link-local (169.254/16,
 *      cloud metadata) and the named metadata hosts are refused whatever the
 *      path, judged on the target's own address. An IP-literal row used to be
 *      called "not this host" and dialled.
 *   b) REBINDING: a DNS name other than localhost/*.localhost/*.ts.net is
 *      resolved ONCE here (`pinnedTargetOf`, 2 s cap) and the connection is
 *      pinned to that answer (`pinned`); a name that answers with this host,
 *      does not resolve, or has no dialable answer is refused. A relayed caller
 *      may not use a rebindable name at all (the door's own address class: an
 *      IP literal, localhost or a tailnet name), nor a query or a fragment.
 *      The Authorization strip stays unconditional: no provider api_key travels
 *      to a forward that lands on this box.
 *
 * `refusal` is `{ status, code, message }` (existing codes and messages only);
 * otherwise `{ own, pinned }` is what the caller forwards with — `own.dialAnswers` is
 * every answer this judgement resolved a name to, in order (`own.dial` the first,
 * for a caller with no vouch to ask), and the own-host vouch picks the ONE of them
 * that is a model server (`dialAt`), which is the address the socket is opened to;
 * `pinned` is the same for a rebindable name.
 */
async function voiceTargetGuard(req, key, url, deps) {
  const relayed = isRelayedSocket(req.socket);
  const notForwardable = () => ({ refusal: { status: 400, code: "NOT_FORWARDABLE", message: `the model key ${key} is not on a loopback, private or tailnet address; the door never forwards to the internet` } });
  const selfRefused = () => ({ refusal: { status: 403, code: "SELF_TARGET_REFUSED", message: `the model key ${key} points at this gateway${relayed ? "; a relayed caller may not use it as a forward" : ""}` } });
  const forbidden = () => ({ refusal: { status: 400, code: "FORBIDDEN_TARGET", message: `the model key ${key} points at a link-local or metadata address; the door refuses it` } });
  // The address class is EVERY caller's: the operator's own voice turn reads the
  // same bot-writable row as a relayed one.
  if (isForbiddenSelfTarget(url)) return forbidden();
  if (relayed) {
    if (isRebindableHost(url)) return notForwardable();
    if (!isLocalClassTarget(url)) return notForwardable();
  }
  const own = await pinnedTargetOf(url, { lookupFn: deps.lookupFn, ports: deps.listenPortsFn() });
  // A name nobody answered for is refused for EVERY caller (N1), never forwarded.
  if (own.unresolved || (own.own && !isAllowedSelfForward(url, { relayed, self: own.self }))) return selfRefused();
  if (relayed) {
    // No query and no fragment on ANY relayed target: `${base}/chat/completions`
    // turns a base_url carrying `?x=` into a POST to another route on the far end.
    // (An own-host target with a query was already refused by the path rule above.)
    let parsed;
    try { parsed = new URL(url); } catch { return notForwardable(); }
    if (parsed.search || parsed.hash) return notForwardable();
  }
  if (isRebindableHost(url)) {
    if (own.unresolved || own.own || own.forbidden || !own.pinned) return selfRefused();
    return { own, pinned: own.pinned };
  }
  return { own, pinned: null };
}

/**
 * One raw `provider/model` key resolved against the given db client: resolveKey's answer plus the row's
 * `host` (the owner check needs it), uncached. `resolveKeyFrom(dbc)` is the same resolution bound to a
 * CALLER'S db, for a caller that must not read the gateway's own: the reports model blocks resolve the
 * endpoint they were sealed over from the run's db, so a row repointed in between cannot be reached.
 */
function resolveKeyFrom(dbc, key) {
  const [providerId, modelId] = splitKey(key);
  return resolveProviderConfig(dbc, providerId, modelId).then((r) => ({
    baseUrl: (r.baseUrl || r.base_url || "").replace(/\/$/, ""),
    model: r.model || r.modelId || r.model_id || modelId,
    apiKey: r.apiKey || "none",
    keyState: r.keyState ?? (r.apiKey ? "sealed" : "none"),
    host: r.host || "local",
    providerType: r.provider_type || r.providerType || null,
  }));
}

/** `resolveKeyFrom` bound to one db client: what a caller hands completeText as `resolveKeyFn`. */
export const resolveDirectKeyFrom = (dbc) => (key) => resolveKeyFrom(dbc, key);

/** completeText's own resolver: the gateway's db, as before. */
async function resolveDirectKey(key) {
  return resolveKeyFrom(db(), key);
}

// The lazy-loader rule lives in servers/shared/lazy-loader.js (the reports approvals path reads it too);
// re-exported here for this route's callers.
export { isLazyLoader };

/** completeText's skip: `reason` is a fixed code (box_reserved, lazy_loader, ...). */
export class CompleteTextSkipped extends Error {
  constructor(reason) { super("completeText: skipped, " + reason); this.reason = reason; }
}
export const probeVoiceReady = (baseUrl) => defaultProbeReady(baseUrl);

/**
 * One non-streaming completion for gateway-internal jobs (the session summary
 * job): resolve a raw `provider/model` key the way the router does, POST one
 * chat request, and return the reply text. Metered like a routed turn.
 *
 * It NEVER starts or warms a model: background jobs must not be a new
 * on-demand model starter (box reservations and operator windows). A model
 * that is not up fails the call, and the caller writes nothing.
 * While a box reservation is held it sends nothing (CompleteTextSkipped
 * "box_reserved"), and it never sends to a provider whose kind loads models
 * lazily (ollama, llama-swap, lemonade and the like: "lazy_loader"); only a
 * direct, already-running llama-server-style endpoint is used.
 * An own-host endpoint is additionally VOUCHED (`models/local-model-servers.js`
 * `isKnownLocalModelTarget`) right before the fetch: the port must be one a
 * source outside crow.db vouches for and its listener must not be a bot, or the
 * job is refused like every other own-host forward (SELF_TARGET_REFUSED).
 * Thinking tags in the reply are stripped. Throws on any failure; the error
 * message never quotes the prompt or the reply.
 *
 * @param {{model:string, prompt:string, maxTokens?:number, timeoutMs?:number}} req
 * @returns {Promise<string>}
 */
export async function completeText({ model, prompt, maxTokens = 400, timeoutMs = 60_000 } = {}, {
  resolveKeyFn = resolveDirectKey, fetchFn = fetch, requestFn = safeRequest, lookupFn = dns.lookup,
  recordUsageFn = (event) => recordUsageEvent(db(), event),
  ownInstanceIdFn = getOrCreateLocalInstanceId, reservationFn = () => readReservation(),
  // The own-host VOUCH (models/local-model-servers.js) and where its one refusal
  // line goes: the same seams the door's forward uses, so a test can furnish its
  // own vouch snapshot exactly as it furnishes lookupFn/requestFn.
  knownLocalTargetFn = (url, dialAddresses, ctx) => isKnownLocalModelTarget(url, vouchDepsFor(dialAddresses, ctx)),
  logFn = (line) => console.log(line),
} = {}) {
  if (!model || typeof prompt !== "string") throw new Error("completeText: model and prompt are required");
  // The box is spoken for (an operator window, a benchmark): a background
  // job adds no load at all, even to a model that is already up.
  // The reservation's allow list (isStartAllowed: crow-embed and the like) is
  // ignored on purpose: it permits STARTING an exempt model, while this job is
  // optional work that simply waits for the window to end.
  let held = null;
  try { held = reservationFn(); } catch { held = { corrupt: true }; } // unreadable: fail closed
  if (held) throw new CompleteTextSkipped("box_reserved");
  const up = await resolveKeyFn(model);
  if (!up || !up.baseUrl) throw new Error("completeText: no base url for the model");
  if (up.keyState === "unreadable") {
    // Fail closed with the code, never a keyless request and never the cell.
    const err = new Error(PROVIDER_KEY_UNREADABLE);
    err.code = PROVIDER_KEY_UNREADABLE;
    throw err;
  }
  if (isLazyLoader(up)) throw new CompleteTextSkipped("lazy_loader");
  // Never through a door: a /llm/v1 (or /llm/p/<id>/v1) base URL is another
  // gateway's router, which can start a model on demand there and applies the
  // companion heuristics; a row owned by another instance (a native-foreign
  // row, or a co-hosted peer's) is that instance's to start, not ours.
  if (isDoorUrl(up.baseUrl)) throw new Error("completeText: refused, the model is behind a door");
  if (isForeignInstanceHost(up.host, ownInstanceIdFn)) throw new Error("completeText: refused, another instance's model");
  // THE PATH RULE, for EVERY caller — a scheduled job is not a privileged
  // caller: this URL came from the same bot-writable providers row, and
  // `${base}/chat/completions` turns `http://127.0.0.1:3001/llm/models/m/start?x=`
  // into a POST to the model START route on a fresh, unmarked loopback socket.
  // On this host only the operations a forward may run are allowed
  // (models/self-target.js isAllowedSelfPath), judged BEFORE any fetch.
  const url = `${up.baseUrl}/chat/completions`;
  // THE FORBIDDEN-ADDRESS RULE, for EVERY caller: a scheduled job is not a
  // privileged caller either, and the row it reads is bot-writable. Judged on the
  // address, so an IP-literal metadata endpoint is refused before any socket.
  if (isForbiddenSelfTarget(url)) {
    throw Object.assign(new Error("Crow will not contact that address"), { code: "FORBIDDEN_TARGET" });
  }
  const own = await pinnedTargetOf(url, { lookupFn });
  const selfRefused = () => Object.assign(new Error("completeText: refused, the model is on this gateway"), { code: "SELF_TARGET_REFUSED" });
  // A name the resolver did not answer for is refused for EVERY caller (N1):
  // never a forward that leaves the only resolution of it to the fetch.
  if (own.unresolved) throw selfRefused();
  if (own.own && !isAllowedSelfPath(url)) throw selfRefused();
  // REBINDING, for every caller: a DNS name is resolved ONCE above and the
  // connection is pinned to that answer (the 2 s lookup cap is self-target.js's).
  // A name that answers with this host, does not resolve, or has no dialable
  // answer is refused here; a public cloud host keeps its Authorization because
  // the socket is pinned to the address that was vetted.
  let pinned = null;
  if (isRebindableHost(url)) {
    if (own.own || own.forbidden || !own.pinned) throw selfRefused();
    pinned = own.pinned;
  }
  const body = { model: up.model, messages: [{ role: "user", content: prompt }], max_tokens: maxTokens, temperature: 0.2, stream: false };
  // A reasoning model (qwen3.x) spent the whole max_tokens thinking and answered "" (every session
  // summary ended empty_output, 2026-10-30). This is short structured writing: no thinking. Only a
  // provider on our own boxes gets the llama.cpp/vLLM flag; a cloud endpoint may reject unknown fields.
  if (up.host !== "cloud") body.chat_template_kwargs = { enable_thinking: false };
  // The same two rules as the door and the voice path (see forwardDoor): never
  // hand a provider's api_key to a forward that lands on this box (the row, and
  // so the key, came from bot-writable crow.db), and never follow a redirect.
  // `redirect: "manual"` leaves a 3xx as an !ok status, so it answers the fixed
  // "upstream status" error below instead of being followed on a new socket.
  const headers = { "Content-Type": "application/json", ...authHeaders(up.apiKey) };
  if (own.own) delete headers.Authorization;
  // THE OWN-HOST VOUCH (models/local-model-servers.js), immediately before the
  // fetch: loopback was never the question. A contained bot shares the host
  // network and can write this very row (`base_url: http://127.0.0.1:<free
  // port>/v1`) and then listen on the port itself with a relay to a cloud API, so
  // the port must be vouched by a source OUTSIDE crow.db (a Docker/compose
  // publish, a live native reservation, an operator pin, this gateway's own
  // listen port, or a listening socket THIS process owns) AND the process holding
  // the LISTEN socket must not be a bot. A scheduled job is not a privileged
  // caller here either. Refusal is this path's existing SELF_TARGET_REFUSED, and
  // the operator gets the one log line the door prints.
  let known = null;
  if (own.own) {
    known = await knownLocalTargetFn(url, dialAddressesOf(own), { providerId: splitKey(model)[0] });
    if (!known || !known.local) {
      const { address, port } = describeTarget(url);
      logOwnHostTargetRefusal({ address: (known && known.address) || address, port, providerId: splitKey(model)[0], reason: (known && known.reason) || "listener-not-trusted" }, logFn);
      throw selfRefused();
    }
  }
  // WHERE THE SOCKET OPENS: a rebindable NAME's vetted answer (`pinned`), or the
  // address an own-host NAME's answers were judged on and one of them accepted
  // (`dialAt(known)` — the first answer that passed, never the name's first answer
  // by assumption). The judged address is the connected address; nothing resolves
  // the name again after the vouch. An IP-literal target needs neither.
  const dialTo = pinned || (own.own && own.dial ? dialAt(known, own.dial) : null);
  // An OWN-HOST target is verified at the socket (H1), even as an IP literal: the
  // reuseport race is about the connection, not the name.
  const verifiedAddress = own.own ? ((dialTo && dialTo.address) || targetHost(url) || null) : null;
  let json;
  if (dialTo || verifiedAddress) {
    // safeRequest opens the socket to the EXACT address judged above
    // (pinnedLookup), never to a second answer for the name; the host name still
    // rides the URL. allowAddressFn is safe here because the address already passed
    // the own-host/forbidden vetting.
    let r;
    try {
      r = await requestFn(url, {
        method: "POST", headers, body: JSON.stringify(body), timeoutMs,
        lookupFn: pinnedLookup(dialTo || { address: verifiedAddress, family: isIP(verifiedAddress) }), allowAddressFn: () => true,
        verifiedConnection: verifiedAddress
          ? { address: verifiedAddress, deps: { lookupFn }, log: logFn, providerId: splitKey(model)[0] }
          : null,
      });
    } catch (e) {
      if (e && e.code === "CONNECTION_NOT_TRUSTED") throw selfRefused();
      throw e;
    }
    if (r.status < 200 || r.status >= 300) {
      try { r.stream?.destroy?.(); } catch { /* the body is irrelevant */ }
      throw new Error(`completeText: upstream status ${r.status}`);
    }
    try { json = await readJson(r); } catch { throw new Error("completeText: invalid upstream body"); }
  } else {
    const res = await fetchFn(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "manual",
    });
    if (!res.ok) {
      try { res.body?.cancel?.()?.catch?.(() => {}); } catch { /* the body is irrelevant */ }
      throw new Error(`completeText: upstream status ${res.status}`);
    }
    try { json = await res.json(); } catch { throw new Error("completeText: invalid upstream body"); }
  }
  try {
    const usage = extractUsageFromOpenAIResponse(JSON.stringify(json));
    if (usage) {
      await recordUsageFn({
        tenantId: resolveTenantId(), surface: "llm", providerId: splitKey(model)[0], providerType: null,
        modelId: up.model, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, cachedTokens: usage.cachedTokens,
      });
    }
  } catch { /* metering is best effort */ }
  const content = json?.choices?.[0]?.message?.content;
  const text = typeof content === "string"
    ? content
    : (Array.isArray(content) ? content.map((c) => (c && typeof c.text === "string" ? c.text : "")).join("") : "");
  return text.replace(/<think>[\s\S]*?<\/think>/gi, "").replace(/^[\s\S]*?<\/think>/i, "").trim();
}

/** Is the fast model answering right now? A 2 s GET on its models list —
 *  same shape as the orchestrator's readiness probe, kept local so the
 *  router's degrade decision has no orchestrator dependency. */
async function defaultProbeReady(baseUrl) {
  try {
    const r = await fetch(`${baseUrl}/models`, { signal: AbortSignal.timeout(2_000) });
    return r.ok;
  } catch { return false; }
}

async function handleChat(req, res, deps) {
  const body = req.body && typeof req.body === "object" ? req.body : null;
  if (!body) return res.status(400).json({ error: { message: "invalid JSON body" } });

  const keys = await voiceKeysFor(deps);
  const door = doorTargetFor(req, deps, keys);
  if (door.kind !== "companion") return handleDoor(req, res, "chat/completions", deps, door);
  // door.kind === "companion": fall through to the fast/escalate heuristics, unchanged.

  const decision = chooseVoiceRoute(body.messages, { hasTools: Array.isArray(body.tools) && body.tools.length > 0, keys });
  if (decision.reason === "manual") stripEscalate(body); // only the typed token is stripped
  // After the route decision (it reads the user's own words) and before any degrade note is appended.
  const injected = injectCompanionTurnContext(body, deps.nowFn());
  const escalate = decision.route === "escalate";
  const escReason = decision.reason;
  let key = escalate ? keys.escalate : keys.fast;
  let routeLabel = escalate ? `escalate(${escReason})` : "fast";
  // Only a role-resolved key is labelled, so an unedited instance logs exactly what it did before.
  const roleOf = () => (key === keys.fast ? keys.fastRole : key === keys.escalate ? keys.escalateRole : null);
  // Not proven local (strict, Task 20): a key the resolver did not judge counts as cloud.
  const cloudOf = () => (key === keys.fast ? keys.fastCloud !== false : key === keys.escalate ? keys.escalateCloud !== false : true);

  // Voice quality: the fast model (Qwen3.5-4B) emits its chain-of-thought as
  // PLAIN text ("Thinking Process: ...") that the avatar would speak aloud, so
  // disable thinking on the fast route. Escalation keeps reasoning (agentic work;
  // its <think> output is separated by the model's template, not spoken).
  if (!escalate && FAST_DISABLE_THINKING) {
    body.chat_template_kwargs = { ...(body.chat_template_kwargs || {}), enable_thinking: false };
  }

  // Warm before forward (N3): bring up a cold / swapped-out local provider (e.g.
  // the on-demand 35B) before forwarding. No-op for non-local / no-bundle
  // providers; never throws. Native (llama.cpp, gateway-supervised) providers
  // warm through this EXACT SAME call as chat.js's SSE route — Item G, Task 10
  // needed no change here: `maybeAcquireLocalProvider` already branches into
  // the native acquire path (proven by
  // tests/gpu-orchestrator-native.test.js's "maybeAcquireLocalProvider does
  // not early-out on a native provider's null bundleId"). What this route
  // does NOT have is chat.js's `provider_warming`/`error` SSE events — this
  // is a raw OpenAI-compat proxy for the voice/glasses LLM loop, which
  // forwards the upstream body verbatim and never authors its own SSE
  // frames, so there is no event channel to put a "warming" notice on. The
  // companion sees a warm-up simply as this await taking longer, same as
  // before this task.
  let [providerId] = splitKey(key);
  const requester = requesterTag(req);

  // Resolve and JUDGE the target BEFORE anything is started: a refused turn must
  // never start or evict a model (the door refuses before its acquire too), and
  // the row this reads is bot-writable, so the refusal cannot wait for it.
  let up;
  try {
    up = await deps.resolveKeyFn(key);
  } catch (e) {
    return res.status(502).json({ error: { message: `model routing failed for ${key}: ${e.message}` } });
  }
  // Neither the stored cell nor a keyless request: a key this process cannot
  // read stops here, before the guard, the acquire and the forward.
  if (up?.keyState === "unreadable") {
    noteUnreadableProviderKey(providerId);
    return res.status(503).json({ error: unreadableKeyBody(providerId) });
  }
  let guard = await voiceTargetGuard(req, key, `${up.baseUrl}/chat/completions`, deps);
  if (guard.refusal) {
    return res.status(guard.refusal.status).json({ error: { code: guard.refusal.code, message: guard.refusal.message } });
  }

  try {
    await deps.acquireFn(providerId, { requester });
  } catch (err) {
    if (err instanceof ServingClassError) {
      // serving.class refusal (the private engineering notes
      // §3.3): DEGRADE like a box reservation — an escalation falls back to
      // the resident fast model with a note; anything else gets a fast 409
      // (never a retry: this class of model never becomes available on its
      // own, so there is nothing to wait on).
      const fast = escalate ? await deps.resolveKeyFn(keys.fast).catch(() => null) : null;
      // The fallback is a forward too: it gets the same target rule, so a refused
      // row is not dialled even though the acquire already ran. A key this
      // process cannot read is not a candidate either.
      const fastGuard = fast && fast.keyState !== "unreadable" ? await voiceTargetGuard(req, keys.fast, `${fast.baseUrl}/chat/completions`, deps) : null;
      if (fast && fast.keyState !== "unreadable" && !fastGuard?.refusal && await deps.probeReadyFn(fast.baseUrl)) {
        key = keys.fast;
        [providerId] = splitKey(key);
        up = fast;
        guard = fastGuard;
        routeLabel = "degraded(serving_class)";
        body.messages = [
          ...(Array.isArray(body.messages) ? body.messages : []),
          { role: "system", content: `Note: ${err.provider || "the larger model"} is a ${err.servingClass} model that only runs in an operator window; answer with what you have.` },
        ];
      } else {
        console.log(`[llm-router] route=refused(serving_class) -> ${key} requester=${requester} class=${err.servingClass}`);
        return res.status(409).json({ error: { code: "serving_class_refused", message: err.message, serving_class: err.servingClass } });
      }
    } else if (!(err instanceof ReservedError)) {
      throw err;
    } else {
      // Box reserved (docs/architecture/box-reservation.md): DEGRADE, never
      // stall and never retry — a retry is exactly what turned one refused
      // start into a second ownership strike on 2026-08-29. An escalation
      // falls back to the resident fast model with a note; anything else (or
      // a cold fast model) gets a fast 503 the client can show or wait on.
      const fast = escalate ? await deps.resolveKeyFn(keys.fast).catch(() => null) : null;
      const fastGuard = fast && fast.keyState !== "unreadable" ? await voiceTargetGuard(req, keys.fast, `${fast.baseUrl}/chat/completions`, deps) : null;
      if (fast && fast.keyState !== "unreadable" && !fastGuard?.refusal && await deps.probeReadyFn(fast.baseUrl)) {
        key = keys.fast;
        [providerId] = splitKey(key);
        up = fast;
        guard = fastGuard;
        routeLabel = "degraded(box_reserved)";
        body.messages = [
          ...(Array.isArray(body.messages) ? body.messages : []),
          { role: "system", content: reservedDegradeNote(err) },
        ];
      } else {
        const secs = Math.round((Date.parse(err.expires_at || 0) - Date.now()) / 1000);
        const retryAfter = Math.max(60, Number.isFinite(secs) ? secs : 60);
        console.log(`[llm-router] route=refused(box_reserved) -> ${key} requester=${requester} owner=${err.owner} reason=${err.reason || "reserved"}`);
        res.setHeader("Retry-After", String(retryAfter));
        return res.status(503).json({ error: { code: "box_reserved", message: err.message, owner: err.owner, expires_at: err.expires_at, reason: err.reason, retry_after: retryAfter } });
      }
    }
  }

  // Forward to the chosen upstream, rewriting the model field to its real id.
  // The target was already judged by voiceTargetGuard (path rule + rebinding),
  // before the acquire: `guard.own` is that judgement, and `guard.pinned` /
  // `guard.own.dial` are the addresses the socket may be opened to.
  // The own-host VOUCH is judged here, AFTER the acquire (a cold native model is
  // started by it) and immediately before the fetch: loopback is not enough when
  // a contained bot shares the host network and can write this row and then
  // listen on the port itself (models/local-model-servers.js).
  let known = null;
  if (guard.own.own) {
    known = await deps.knownLocalTargetFn(`${up.baseUrl}/chat/completions`, dialAddressesOf(guard.own), { providerId });
    if (!known.local) {
      const { address, port } = describeTarget(`${up.baseUrl}/chat/completions`);
      logOwnHostTargetRefusal({ address: known.address || address, port, providerId, reason: known.reason }, deps.logFn);
      return res.status(400).json({ error: { code: "NOT_FORWARDABLE", message: `the model key ${key} is not on a loopback, private or tailnet address; the door never forwards to the internet` } });
    }
  }
  body.model = up.model;
  const url = `${up.baseUrl}/chat/completions`;
  // The socket's address: a rebindable NAME's vetted answer (`guard.pinned`), or
  // the address an OWN-HOST name's answers were judged on and one accepted
  // (`dialAt(known)` — the first answer that passed, out of the ordered list —
  // never the name's first answer by assumption). The judged address is the
  // connected address, with no second resolution in between. An IP literal needs
  // neither (the URL carries it).
  const pinned = guard.pinned || (guard.own.own && guard.own.dial ? dialAt(known, guard.own.dial) : null);
  // An own-host target is verified at the SOCKET (H1) even as an IP literal: the
  // reuseport race is about the connection, never the name.
  const verifiedAddress = guard.own.own ? ((pinned && pinned.address) || targetHost(url) || null) : null;
  const upHeaders = { "Content-Type": "application/json", Accept: "text/event-stream", ...authHeaders(up.apiKey) };
  if (guard.own.own) delete upHeaders.Authorization;
  const t0 = Date.now();
  const role = roleOf();
  console.log(`[llm-router] route=${routeLabel} -> ${key} (${up.model})${role ? ` role=${role}` : ""} cloud=${cloudOf()} stream=${!!body.stream} requester=${requester}`);

  let upstream;
  try {
    const t = connectTimeout(LLM_CONNECT_TIMEOUT_MS);
    // NO REDIRECTS (see forwardDoor): a 3xx is a 502, never followed.
    upstream = t.disarm(pinned || verifiedAddress
      // A rebindable name, or an own-host NAME: safeRequest opens the socket to the
      // EXACT address judged above (pinnedLookup), never to a second answer for the
      // same name. allowAddressFn is safe: the address already passed the
      // own-host/forbidden vetting.
      ? await deps.requestFn(url, {
        method: "POST", headers: upHeaders, body: JSON.stringify(body),
        signal: t.signal, timeoutMs: LLM_CONNECT_TIMEOUT_MS, idleTimeoutMs: 0,
        lookupFn: pinnedLookup(pinned || { address: verifiedAddress, family: isIP(verifiedAddress) }), allowAddressFn: () => true,
        verifiedConnection: verifiedAddress
          ? { address: verifiedAddress, deps: deps.vouchDeps, log: deps.logFn, providerId: key }
          : null,
      })
      : await fetch(url, {
        method: "POST",
        headers: upHeaders,
        body: JSON.stringify(body),
        signal: t.signal,
        redirect: "manual",
      }));
  } catch (e) {
    if (e && e.code === "CONNECTION_NOT_TRUSTED") return selfRefused();
    const msg = isTimeoutError(e)
      ? `upstream connect timeout after ${Math.round(LLM_CONNECT_TIMEOUT_MS / 1000)}s`
      : `upstream ${url} unreachable: ${e.message}`;
    return res.status(502).json({ error: { message: msg } });
  }
  const upstreamStatus = upstream.status;
  const upstreamType = (pinned || verifiedAddress)
    ? (upstream.headers?.["content-type"] || "application/json")
    : (upstream.headers.get("content-type") || "application/json");
  if (upstreamStatus >= 300 && upstreamStatus < 400) {
    try {
      if (pinned || verifiedAddress) upstream.stream?.destroy?.();
      else upstream.body?.cancel?.()?.catch?.(() => {});
    } catch { /* the body is irrelevant */ }
    return res.status(502).json({ error: { code: "UPSTREAM_UNREACHABLE", message: `upstream ${url} unreachable: redirect ${upstreamStatus} not followed` } });
  }

  // Mirror status + content-type; stream the body straight through (SSE or JSON).
  res.status(upstreamStatus);
  res.set("Content-Type", upstreamType);
  // fetch hands a web stream, safeRequest a Node one; both are piped the same below.
  const nodeUpstream = (pinned || verifiedAddress) ? upstream.stream : (upstream.body ? Readable.fromWeb(upstream.body) : null);
  if (!nodeUpstream) return res.end();
  // Tap the pass-through to meter usage (voice/glasses). Bytes are forwarded
  // unchanged; we keep only a bounded tail because the OpenAI usage block rides
  // the final include_usage SSE frame (or is the whole non-streaming JSON body).
  // An injected companion turn goes through the echo guard (not an error body: that passes as it came); the
  // metering tap then reads the filtered bytes (the usage frame passes the filter untouched).
  const ok = upstreamStatus >= 200 && upstreamStatus < 300;
  let captured = "";
  const CAP = 64 * 1024;
  const tap = (text) => { captured += text; if (captured.length > CAP) captured = captured.slice(-CAP); };
  const xf = injected && ok ? echoTransform(upstreamType, injected) : null;
  try {
    await new Promise((resolve, reject) => {
      const nodeStream = nodeUpstream;
      nodeStream.on("error", reject);
      // A client abort destroys the stream with "close", not "error", and res never emits "finish": resolve on
      // close too (as forwardDoor does), or the turn never settles.
      res.on("close", () => { nodeStream.destroy(); resolve(); });
      res.on("finish", resolve);
      if (!xf) {
        nodeStream.on("data", (chunk) => tap(chunk.toString("utf8")));
        nodeStream.pipe(res);
        return;
      }
      nodeStream.on("data", (chunk) => {
        const out = xf.write(chunk);
        if (!out) return;
        tap(out);
        if (!res.write(out)) { nodeStream.pause(); res.once("drain", () => nodeStream.resume()); }
      });
      nodeStream.on("end", () => { const out = xf.end(); if (out) tap(out); res.end(out); });
    });
    // Metering: best-effort, never affects the proxied response.
    if (ok) {
      try {
        const usage = extractUsageFromOpenAIResponse(captured);
        if (usage) {
          await deps.recordUsageFn({
            tenantId: resolveTenantId(),
            surface: "llm",
            providerId,
            providerType: null,
            modelId: up.model,
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
            cachedTokens: usage.cachedTokens,
          });
        }
      } catch (meterErr) {
        console.warn(`[metering] /llm usage record failed: ${meterErr.message}`);
      }
    }
  } catch (e) {
    console.error(`[llm-router] stream error: ${e.message}`);
    if (!res.writableEnded) res.end();
  } finally {
    console.log(`[llm-router] done ${key} in ${Date.now() - t0}ms`);
  }
}

async function handleModels(res, deps) {
  const keys = await voiceKeysFor(deps);
  const out = [];
  for (const key of [keys.fast, keys.escalate]) {
    try {
      const up = await deps.resolveKeyFn(key);
      out.push({ id: up.model, object: "model", owned_by: "crow", created: 0 });
    } catch { /* skip unresolved */ }
  }
  try {
    for (const m of listDoorModels((deps.loadProvidersFn() || {}).providers || {})) out.push({ id: m.id, object: "model", owned_by: "crow", created: 0 });
  } catch { /* the companion ids alone are still a valid listing */ }
  res.json({ object: "list", data: out });
}

/**
 * Build the LLM-router express Router. Mount in index.js with `app.use(...)`,
 * WITHOUT dashboardAuth (see the security note at the top of this file).
 *
 * @returns {import('express').Router}
 */
export default function llmRouterRouter(opts = {}) {
  // Seams (tests): acquireFn/resolveKeyFn/probeReadyFn/warmFn default to the
  // real orchestrator + providers table.
  const deps = {
    acquireFn: maybeAcquireLocalProvider,
    resolveKeyFn: resolveKey,
    probeReadyFn: defaultProbeReady,
    warmFn: warmProviderByName,
    loadProvidersFn: loadProviders,
    remoteAddressFn: (req) => req.socket?.remoteAddress || "",
    doorAuthFn: defaultDoorAuth,
    // The door's callers (models/door-identity.js, phase A1). The class never
    // changes the answer; see doorCallerAllowed. The resolvers are seams so a
    // test never needs the db, and ownerLoginFn re-reads the env per request
    // (.env is loaded after static imports).
    classifyDoorCallerFn: classifyDoorCaller,
    classifyPeerFn: classifyPeer,
    localTokenFn: defaultDoorAuth,
    peerTokenFn: defaultPeerDoorToken,
    ownerLoginFn: () => ownerTailnetLogin(),
    enforceFn: () => doorEnforceOn(),
    nowFn: Date.now,
    // The census line's sink (tests inject their own; the gateway keeps stdout).
    logFn: (line) => console.log(line),
    // The voice path's rebinding seam: a name target is resolved ONCE (this
    // lookup) and the connection is pinned to that answer (`requestFn`).
    // listenPortsFn is this gateway's own listen port(s) (PORT / CROW_GATEWAY_PORT,
    // the same expression index.js binds), so a relayed forward to /llm/v1 is
    // allowed only on OUR door and never a co-hosted sibling's.
    lookupFn: dns.lookup,
    requestFn: safeRequest,
    // The own-host vouch (models/local-model-servers.js): the seam exists so a
    // test can furnish its own vouch snapshot, exactly as lookupFn/requestFn do
    // for the resolver and the transport. The default is the real predicate, told
    // the ONE address that was resolved and will be dialled.
    knownLocalTargetFn: (url, dialAddresses, ctx) => isKnownLocalModelTarget(url, vouchDepsFor(dialAddresses, ctx)),
    listenPortsFn: () => gatewayListenPorts(),
    recordUsageFn: (event) => recordUsageEvent(db(), event),
    // The voice keys per request (m6): a seam, so router tests never need the db() singleton.
    resolveVoiceKeysFn: (dbc) => resolveVoiceKeys(dbc),
    // The cloud door (/llm/c). lookupFn/allowAddressFn are tests-only seams.
    cloudTokenAuthFn: defaultCloudTokenAuth,
    cloudProvidersFn: defaultCloudProviders,
    consentFn: defaultCloudConsent,
    tenantIdFn: resolveTenantId,
    // A broken saved key on a consented cloud row rings the same bell the /llm/v1
    // door rings (design §3.2).
    onUnreadableKeyFn: noteUnreadableProviderKey,
    // The add-on model door's grant (addon-walls.json `modelOps`), read fresh per call.
    addonModelGrantFn: (id, op) => addonModelOpGrant(resolveCrowHome(), id, op),
    ...CLOUD_DOOR_DEFAULTS,
    ...opts,
  };
  const cloudDoor = createCloudDoor(deps);
  const router = express.Router();
  // Defense in depth (review C4): the global rejectFunneledMiddleware can be
  // bypassed by CROW_DASHBOARD_PUBLIC=true; /llm never is.
  router.use("/llm", (req, res, next) => {
    if (req.headers["tailscale-funnel-request"]) return res.status(403).json({ error: { code: "FUNNEL_REFUSED", message: "/llm is never reachable through Funnel" } });
    next();
  });
  // Casey decision 2026-10-02: every device that uses the voice companion is
  // on Tailscale, and r4 reaches the gateway over loopback, so the WHOLE
  // model surface (/llm/v1 — the companion path included — and the
  // provider-scoped door /llm/p) gets the door's source check: loopback or
  // the tailnet, or a valid bearer. LAN and container-bridge sources get 403
  // before anything is acquired or forwarded. /llm and /llm/health (probes)
  // stay open; /llm/acquire has its own identical check below.
  // Each gate also classifies the caller and records the shadow census
  // (doorCallerAllowed); the answer itself is untouched unless
  // CROW_LLM_DOOR_ENFORCE=1.
  const sourceGate = async (req, res, next) => {
    try {
      if (await doorCallerAllowed(req, deps)) {
        // An admitted add-on model-op call takes its add-on's slot HERE, right after
        // the admit and before the body is parsed or any target check runs, so every
        // call the grant admitted counts against the cap (60 a minute, 2 in flight,
        // per add-on id across all its spawns), refused-later ones included.
        if (req.crowAddonModel) {
          const release = takeAddonModelSlot(req.crowAddonModel.id);
          if (!release) return res.status(503).json({ error: "unavailable" });
          res.once("close", release);
          res.once("finish", release);
        }
        return next();
      }
    } catch { /* fall through to the refusal */ }
    return doorRefusal(req, res, { message: "/llm is limited to loopback and the tailnet, or a bearer token" });
  };
  router.use("/llm/v1", sourceGate);
  router.use("/llm/p", sourceGate);
  // The cloud door's own gate: loopback socket, no forwarding or Tailscale
  // header, the cloud-door token. Before the body parser, so a refused caller's
  // body is never parsed.
  router.use("/llm/c", (req, res, next) => {
    cloudDoor.gate(req, res, next).catch(() => {
      if (!res.headersSent) res.status(403).json({ error: { code: "CLOUD_SOURCE_REFUSED", message: "the cloud door refused this request" } });
    });
  });
  // Route-scoped 10mb JSON limit: the global parser is 1mb and a multi-turn
  // companion/glasses transcript (with tool history + base64 image parts) can
  // exceed that and 413.
  router.use("/llm", express.json({ limit: "10mb" }));
  // The census for a body the parser refused: a malformed or oversize body calls
  // next(err), which skips the middleware below, so an unidentified caller's
  // parser error would otherwise leave no trace at all. This needs no body, so
  // it records with model=null and passes the error on, unchanged.
  router.use("/llm", (err, req, _res, next) => { noteDoorShadow(req, deps, req.crowDoorRefused === true); next(err); });
  // The shadow census' model id: /llm/v1 and /llm/p gate the caller BEFORE this
  // parser (so a refused caller's body is never parsed), which leaves the model
  // only known here. A no-op unless the gate stashed an unidentified caller.
  router.use("/llm", (req, _res, next) => { noteDoorShadow(req, deps, req.crowDoorRefused === true); next(); });
  router.get("/llm/v1/models", (req, res) => handleModels(res, deps));
  router.post("/llm/v1/chat/completions", (req, res) => {
    handleChat(req, res, deps).catch((err) => {
      console.error(`[llm-router] chat handler failed: ${err?.stack || err}`);
      if (res.headersSent) { if (!res.writableEnded) res.end(); return; }
      res.status(502).json({ error: { code: "router_error", message: `model routing failed: ${err?.message || err}` } });
    });
  });
  // /llm/acquire starts (and evicts) any local model. Its only caller, the
  // pi-bots host, comes over loopback, so it gets the door's source check too
  // (re-review hardening). Register this BEFORE the existing /llm/acquire
  // handler so it runs first.
  router.post("/llm/acquire", async (req, res, next) => {
    if (await doorCallerAllowed(req, deps)) return next();
    return doorRefusal(req, res, { acquire: true, message: "/llm/acquire is limited to loopback and the tailnet, or a bearer token" });
  });

  // Provider-scoped door: the path names the provider (native rows, alias rows
  // such as crow-local, and pi's managed entries point here).
  for (const op of ["chat/completions", "completions", "embeddings", "rerank"]) {
    router.post(`/llm/p/:provider/v1/${op}`, (req, res) => {
      voiceKeysFor(deps)
        .then((keys) => handleDoor(req, res, op, deps, doorTargetFor(req, deps, keys)))
        .catch((err) => {
          if (!res.headersSent) res.status(502).json({ error: { code: "router_error", message: err.message } });
        });
    });
  }
  router.post("/llm/c/:provider/v1/*", (req, res) => {
    cloudDoor.handle(req, res).catch((err) => {
      console.error(`[llm-router] cloud door failed: ${err?.message || err}`);
      if (res.headersSent) { if (!res.writableEnded) res.destroy(); return; }
      res.status(502).json({ error: { code: "router_error", message: "the cloud door failed" } });
    });
  });
  // Nothing else under /llm/c is served, and nothing falls through to later routes.
  router.all(["/llm/c", "/llm/c/*"], (req, res) => res.status(404).json({ error: { code: "NOT_FOUND", message: "the cloud door serves POST /llm/c/<provider>/v1/<op> only" } }));
  router.get("/llm/p/:provider/v1/models", (req, res) => {
    const p = ((deps.loadProvidersFn() || {}).providers || {})[req.params.provider];
    const listed = p ? listDoorModels({ [req.params.provider]: p }) : [];
    if (!listed.length) return res.status(404).json({ error: { code: "UNKNOWN_PROVIDER", message: `no forwardable provider "${req.params.provider}"` } });
    res.json({ object: "list", data: listed.map((m) => ({ id: m.id.slice(req.params.provider.length + 1), object: "model", owned_by: "crow", created: 0 })) });
  });
  for (const op of ["completions", "embeddings", "rerank"]) {
    router.post(`/llm/v1/${op}`, (req, res) => {
      voiceKeysFor(deps).then((keys) => {
        if (req.crowAddonModel) return handleAddonModel(req, res, op, deps, keys);
        const door = doorTargetFor(req, deps, keys);
        if (door.kind === "companion") {
          return res.status(404).json({ error: { code: "MODEL_NOT_FOUND", message: `no forwardable local model "${req.body?.model ?? ""}" for /${op}` } });
        }
        return handleDoor(req, res, op, deps, door);
      }).catch((err) => {
        if (!res.headersSent) res.status(502).json({ error: { code: "router_error", message: err.message } });
      });
    });
  }

  // POST /llm/acquire { provider } — warm a local model bundle and wait until it's
  // ready. The gateway chat path warms inline before a turn; this gives the same
  // capability to the pi-bots host (background jobs + bridge) which runs in a
  // SEPARATE process and must not run its own gpu-orchestrator. Resolves a
  // bundle-less alias (e.g. crow-local) to its bundled sibling. Loopback/tailnet
  // only (never funnel-exposed), same as the rest of /llm.
  router.post("/llm/acquire", async (req, res) => {
    const provider = req.body && (req.body.provider || req.body.providerId);
    if (!provider) return res.status(400).json({ ok: false, error: "provider required" });
    try {
      const warmed = await deps.warmFn(provider, { requester: requesterTag(req) });
      res.json({ ok: warmed !== false, warmed, provider });
    } catch (err) {
      if (err instanceof ReservedError) {
        return res.status(409).json({ ok: false, error: "box_reserved", owner: err.owner, expires_at: err.expires_at, reason: err.reason, message: err.message });
      }
      if (err instanceof ServingClassError) {
        return res.status(409).json({ ok: false, error: "serving_class_refused", serving_class: err.servingClass, message: err.message });
      }
      res.status(500).json({ ok: false, error: err.message });
    }
  });
  // Probe-friendly health (matches the old proxy's GET / and /health).
  router.get("/llm", (req, res) => res.json({ ok: true }));
  router.get("/llm/health", (req, res) => res.json({ ok: true }));
  return router;
}
