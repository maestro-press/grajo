/**
 * The peer project-lookup route (F1 §3.1/§3.3, PR2 T10): the read-only question one paired Crow asks
 * another before it pins a bot's home project —
 *
 *   POST /instance-sync/project-lookup
 *   { requester_id, nonce: 32 hex, ts, uuids: [≤ 20 × 32-hex], mac }
 *   → { instance_id, requester_id, nonce, results: [{ uuid, known, name, archived }], sig }
 *
 * WHY IT IS NOT THE `crow_instances` BEARER. `instanceAuthMiddleware` authenticates a caller against
 * `crow_instances.auth_token_hash`, and crow.db is bound read-write into every contained bot: a bot
 * can plant a row and its own verifier, then call as that peer. A host-network bot could then ask this
 * route anything it answers. The route only answers this instance's own project names, so that is
 * small — but it is answered anyway, and the answer is the one signal the pin converter trusts.
 *
 * So the caller proves the PAIR key:
 *
 *   mac = HMAC-SHA256(signing_key, "crow-project-lookup-v1\0" + canonicalJson(
 *           { requester_id, nonce, ts, uuids }))
 *
 * `signing_key` is the pair's shared key in `<CROW_HOME>/secrets/peer-tokens.json`
 * (servers/shared/peer-credentials.js — the same key the existing pair-key signatures use). That file
 * is host-held: the pi sandbox hides `secrets/`, so no bot sees it. No bearer is read here at all, and
 * `crow_instances` — its `trusted` flag included — is never consulted: the store is the peer set (N2).
 *
 * Refusals:
 *   - a request carrying `Tailscale-Funnel-Request` (403, before anything else — the route is not in
 *     PUBLIC_FUNNEL_PREFIXES either, so the gateway middleware refuses it too);
 *   - a socket the egress relay opened (`isRelayedSocket`: a contained bot, 403);
 *   - a malformed body (400), a MAC that is not 64 hex included;
 *   - an unknown `requester_id`, one with no usable `signing_key`, or a MAC that does not verify (403);
 *   - a `ts` more than 2 minutes off this clock (403);
 *   - a `(requester_id, nonce)` seen inside the last 2 minutes (403) — the cache is only touched AFTER
 *     the MAC verifies, so an unauthenticated caller cannot poison it;
 *   - both of those BEFORE the budget, so a stale or replayed request never spends one;
 *   - a peer over 30 ACCEPTED calls in one hour (429);
 *   - this instance holding no identity (503): it cannot sign its answer, so it answers nothing.
 *
 * The answer is signed by the instance identity (ed25519, `servers/sharing/identity.js` — the same
 * identity every feed entry is verified with; only gateways hold it, and the identity file is masked
 * from every bot sandbox) over the canonical JSON of exactly the four answered fields. `results` has
 * one entry per uuid asked, in the order asked (`known: false` with a null name for a uuid this
 * instance does not have), and a name is capped at 200 characters.
 *
 * Mountable on a bare express app: every dependency is a function parameter.
 */
import { Router } from "express";
import { createHmac, timingSafeEqual } from "node:crypto";
import { canonicalJson } from "../../shared/bot-def-mac.js";
import { getPeerCreds } from "../../shared/peer-credentials.js";
import { isRelayedSocket } from "../../shared/bot-doors.js";
import { getOrCreateLocalInstanceId } from "../instance-registry.js";
import { deriveInstanceIdentity, identityDataDir, loadInstanceSeed, sign } from "../../sharing/identity.js";

/** The one path this route answers. */
export const PROJECT_LOOKUP_PATH = "/instance-sync/project-lookup";

/** The MAC's domain-separation prefix; the raw signing key can never stand in for this message. */
export const PROJECT_LOOKUP_DOMAIN = "crow-project-lookup-v1";

/** The most uuids one request may ask about, and the most of a project name an answer carries. */
export const PROJECT_LOOKUP_MAX_UUIDS = 20;
export const PROJECT_LOOKUP_MAX_NAME = 200;

/** A `ts` this far from our clock is refused, and a nonce is remembered this long. */
export const PROJECT_LOOKUP_SKEW_MS = 120_000;
export const PROJECT_LOOKUP_NONCE_TTL_MS = 120_000;

/** Accepted calls one peer may make in one hour. */
export const PROJECT_LOOKUP_PER_HOUR = 30;

const HOUR_MS = 3_600_000;
// project_spaces.uuid is lower(hex(randomblob(16))): exactly 32 lowercase hex characters.
const UUID_RE = /^[0-9a-f]{32}$/;
const NONCE_RE = /^[0-9a-f]{32}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const HEX_RE = /^(?:[0-9a-f]{2})+$/;
// A peer instance id, the same shape crow_instances.id and peer-tokens.json keys use.
const PEER_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

function safeEqualHex(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  try {
    return timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
  } catch {
    return false;
  }
}

/**
 * The string a request's MAC covers: the domain prefix, a NUL separator (which no canonical JSON
 * document contains) and the canonical JSON of the four fields. Both sides build it through here, so
 * neither can spell the message differently; changing it is a wire change.
 */
export function projectLookupRequestMessage({ requester_id, nonce, ts, uuids }) {
  return PROJECT_LOOKUP_DOMAIN + "\u0000" + canonicalJson({ requester_id, nonce, ts, uuids });
}

/** `mac = HMAC-SHA256(signing_key, the message above)`, hex. Throws on a key that is not hex. */
export function projectLookupMac(signingKeyHex, request) {
  if (typeof signingKeyHex !== "string" || !HEX_RE.test(signingKeyHex)) {
    throw new TypeError("project-lookup: the pair signing key must be non-empty hex");
  }
  return createHmac("sha256", Buffer.from(signingKeyHex, "hex"))
    .update(projectLookupRequestMessage(request))
    .digest("hex");
}

/**
 * The bytes the identity signs: the canonical JSON of exactly the four answered fields, so a peer that
 * adds a fifth field to its answer signs nothing this route or the client would accept. The client
 * rebuilds it from the fields it reads, never from the raw text.
 */
export function projectLookupResponsePayload({ instance_id, requester_id, nonce, results }) {
  return canonicalJson({ instance_id, requester_id, nonce, results });
}

/**
 * The instance identity, resolved from the env AT CALL TIME (the gateway's seed file is
 * `<instance data dir>/identity.json`, and the data dir is an env answer — a module-load constant would
 * go stale when the gateway's own .env sets it). Returns null rather than throwing: an install with no
 * usable identity answers nothing.
 */
function loadIdentityFromEnv() {
  try {
    const seed = loadInstanceSeed(identityDataDir(process.env));
    return deriveInstanceIdentity(seed);
  } catch {
    return null;
  }
}

/**
 * @param {object} o
 * @param {() => object} o.createDbClient  a client for the instance DB (project_spaces)
 * @param {object} [o.deps]
 * @param {(id: string) => object|null} [o.deps.getCreds]     the pair store (defaults to peer-tokens.json)
 * @param {string|(() => string)} [o.deps.localId]            this instance's id (defaults to the registry)
 * @param {() => object|null} [o.deps.loadIdentity]           the instance identity (defaults to the env seed)
 * @param {() => number} [o.deps.now]                         ms clock
 * @returns {import("express").Router}
 */
export function projectLookupRouter({ createDbClient, deps = {} } = {}) {
  if (typeof createDbClient !== "function") throw new TypeError("projectLookupRouter: createDbClient is required");
  const getCreds = typeof deps.getCreds === "function" ? deps.getCreds : getPeerCreds;
  const localIdFn = typeof deps.localId === "function" ? deps.localId
    : typeof deps.localId === "string" ? () => deps.localId
      : getOrCreateLocalInstanceId;
  const loadIdentity = typeof deps.loadIdentity === "function" ? deps.loadIdentity : loadIdentityFromEnv;
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();

  // Per-process state, per router instance (the gateway builds one): nonces seen inside the window,
  // and each peer's fixed-window call budget.
  const nonces = new Map();   // `${requester_id}:${nonce}` → expiresAt
  const budgets = new Map();  // requester_id → { since, count }

  const router = Router();

  router.post(PROJECT_LOOKUP_PATH, async (req, res) => {
    const refuse = (status, error) => { if (!res.headersSent) res.status(status).json({ error }); };

    // 1. Never public, and never reached through a contained bot's relay. Both are decided from the
    //    socket/headers, before a body is read or a peer is looked up.
    if (req.headers && req.headers["tailscale-funnel-request"]) return refuse(403, "refused");
    if (isRelayedSocket(req.socket)) return refuse(403, "refused");

    // 2. The request's shape. Nothing here is trusted: every field is validated as a plain value.
    const b = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : null;
    if (!b) return refuse(400, "bad_request");
    const requester_id = typeof b.requester_id === "string" ? b.requester_id.trim() : "";
    if (!PEER_ID_RE.test(requester_id)) return refuse(400, "bad_request");
    const nonce = typeof b.nonce === "string" ? b.nonce.trim().toLowerCase() : "";
    if (!NONCE_RE.test(nonce)) return refuse(400, "bad_request");
    const ts = b.ts;
    if (!Number.isSafeInteger(ts) || ts <= 0) return refuse(400, "bad_request");
    const rawUuids = Array.isArray(b.uuids) ? b.uuids : null;
    if (!rawUuids || rawUuids.length < 1 || rawUuids.length > PROJECT_LOOKUP_MAX_UUIDS) return refuse(400, "bad_request");
    const uuids = [];
    for (const value of rawUuids) {
      if (typeof value !== "string") return refuse(400, "bad_request");
      // Strictly the stored spelling: project_spaces.uuid is lower(hex(randomblob(16))). A second
      // spelling of one uuid would be a second request, so it is a malformed body, not an alias; a
      // repeated uuid likewise, so the MAC covers exactly the list the answer answers.
      if (!UUID_RE.test(value) || uuids.includes(value)) return refuse(400, "bad_request");
      uuids.push(value);
    }
    const mac = typeof b.mac === "string" ? b.mac.trim().toLowerCase() : "";
    if (!HEX64_RE.test(mac)) return refuse(400, "bad_request");

    // 3. The caller proves the pair key. An unknown peer, an entry without a usable key and a wrong MAC
    //    all get the SAME answer, so nothing here reports which instance ids exist.
    let entry = null;
    try { entry = getCreds(requester_id); } catch { entry = null; }
    const signingKey = entry && typeof entry === "object" && typeof entry.signing_key === "string" ? entry.signing_key : "";
    if (!HEX_RE.test(signingKey)) return refuse(403, "refused");
    const want = projectLookupMac(signingKey, { requester_id, nonce, ts, uuids });
    if (!safeEqualHex(want, mac)) return refuse(403, "refused");

    // 4. This instance must be able to SIGN its answer before it spends any of the caller's budget or
    //    remembers its nonce: an install with no identity answers nothing, and a retry after the
    //    operator fixes it is not a replay.
    const identity = loadIdentity();
    if (!identity || !identity.ed25519Priv || !identity.ed25519Pubkey) return refuse(503, "no_identity");

    // 5. The clock and the replay cache BEFORE the budget: a stale request or a replayed nonce is
    //    refused without spending one of the caller's 30 calls, so a peer (or anyone who captured a
    //    signed request) cannot use them to exhaust the real peer's budget. A nonce is recorded only
    //    now, after the MAC verified, and only for a call that is actually going to be answered.
    const t = now();
    if (Math.abs(t - ts) > PROJECT_LOOKUP_SKEW_MS) return refuse(403, "refused");
    for (const [key, expiresAt] of nonces) if (expiresAt <= t) nonces.delete(key);
    const nonceKey = `${requester_id}:${nonce}`;
    if (nonces.has(nonceKey)) return refuse(403, "refused");

    // 6. The budget (only a caller that proved the key can spend it).
    const budget = budgets.get(requester_id);
    if (!budget || t - budget.since >= HOUR_MS) budgets.set(requester_id, { since: t, count: 1 });
    else if (budget.count >= PROJECT_LOOKUP_PER_HOUR) return refuse(429, "rate_limited");
    else budget.count++;
    nonces.set(nonceKey, t + PROJECT_LOOKUP_NONCE_TTL_MS);

    // 7. This instance's own answer, signed with its identity.
    let results;
    let db = null;
    try {
      db = createDbClient();
      const placeholders = uuids.map(() => "?").join(",");
      const { rows } = await db.execute({
        sql: `SELECT uuid, name, status, archived_at FROM project_spaces WHERE uuid IN (${placeholders})`,
        args: uuids,
      });
      const byUuid = new Map();
      for (const row of rows || []) {
        if (!row || typeof row.uuid !== "string") continue;
        byUuid.set(row.uuid.toLowerCase(), row);
      }
      results = uuids.map((uuid) => {
        const row = byUuid.get(uuid);
        if (!row) return { uuid, known: false, name: null, archived: false };
        const name = String(row.name ?? "").slice(0, PROJECT_LOOKUP_MAX_NAME);
        return { uuid, known: true, name, archived: row.status === "archived" || row.archived_at != null };
      });
    } catch (err) {
      console.warn(`[project-lookup] could not answer a peer's lookup: ${err?.message ?? err}`);
      return refuse(500, "lookup_failed");
    } finally {
      if (db) { try { db.close(); } catch { /* already closed */ } }
    }

    const answer = { instance_id: localIdFn(), requester_id, nonce, results };
    try {
      answer.sig = sign(projectLookupResponsePayload(answer), identity.ed25519Priv);
    } catch (err) {
      console.warn(`[project-lookup] could not sign an answer: ${err?.message ?? err}`);
      return refuse(503, "no_identity");
    }
    return res.json(answer);
  });

  return router;
}