/**
 * The requester's side of the peer project lookup (F1 §3.3, PR2 T10).
 *
 * Before a bot's home project can be pinned, this instance asks its peers which project a uuid names
 * for them. The pin rule (`servers/gateway/boot/bot-home-pin.js`, T11) reads this module's answer:
 * auto-pin only when EVERY peer answered and none of them knows the uuid; anything else is owner
 * review, and an unreachable peer is NEVER treated as "unknown".
 *
 * The peer set is ONLY the entries in `<CROW_HOME>/secrets/peer-tokens.json`
 * (servers/shared/peer-credentials.js) — never `crow_instances` or its `trusted` flag, which a bot
 * could flip to hide the one peer that knows the uuid (N2). An entry with no `pinned_origin` counts as
 * unreachable: the pairing ceremony pins a peer's gateway origin, and a credential goes nowhere else.
 *
 * Each peer is dialled at exactly that origin (`peerUrlAllowed` re-checks it), with the request's
 * pair-key MAC, a 10 s timeout and NO redirects (`noRedirectFetch`: a 3xx is an error, so a peer that
 * answers 307 cannot move the pair-key signature to a host none of the origin checks judged). A
 * response is accepted only when all of these hold:
 *
 *   - it is JSON with the four answered fields and a 128-hex `sig`;
 *   - `sig` verifies, with THIS instance's identity pubkey, over the canonical JSON of exactly
 *     `{ instance_id, requester_id, nonce, results }` (the same identity every feed entry is verified
 *     with; only gateways hold it);
 *   - `nonce` is the nonce we sent, `requester_id` is us, `instance_id` is the peer we asked;
 *   - `results` answers exactly the uuids we asked, once each, with `known` a boolean, `name` a
 *     string or null (capped at 200 characters here too) and `archived` a boolean.
 *
 * A response that fails ANY of those counts as unreachable, never as "unknown". A request that could
 * not even be attempted (no pair key, no pinned origin, no identity to verify with) is unreachable too.
 *
 * HOST-ONLY: imported by the gateway's boot (the pin converter) and tests. Nothing bot-reachable
 * imports this module, and the pair key never leaves this process.
 */
import { randomBytes } from "node:crypto";
import {
  loadPeerCreds, peerUrlAllowed, noRedirectFetch,
} from "../shared/peer-credentials.js";
import { loadIdentityIfPresent, verify } from "../sharing/identity.js";
import { getOrCreateLocalInstanceId } from "./instance-registry.js";
import {
  PROJECT_LOOKUP_PATH, PROJECT_LOOKUP_MAX_UUIDS, PROJECT_LOOKUP_MAX_NAME,
  projectLookupMac, projectLookupResponsePayload,
} from "./routes/project-lookup.js";

/** The default per-peer dial timeout: a lookup is one small POST before an owner-facing decision. */
export const PROJECT_LOOKUP_TIMEOUT_MS = 10_000;

const UUID_RE = /^[0-9a-f]{32}$/;
const HEX_RE = /^(?:[0-9a-f]{2})+$/;
const HEX128_RE = /^[0-9a-f]{128}$/;

/** The uuids a caller asked about, normalised (lowercase, first occurrence wins); throws on junk. */
function normaliseUuids(uuids) {
  if (!Array.isArray(uuids) || uuids.length < 1 || uuids.length > PROJECT_LOOKUP_MAX_UUIDS) {
    throw new TypeError(`lookupProjectsAcrossPeers: uuids must be 1..${PROJECT_LOOKUP_MAX_UUIDS} strings`);
  }
  const out = [];
  for (const value of uuids) {
    if (typeof value !== "string") throw new TypeError("lookupProjectsAcrossPeers: every uuid must be a string");
    const uuid = value.trim().toLowerCase();
    if (!UUID_RE.test(uuid)) throw new TypeError("lookupProjectsAcrossPeers: a uuid is not 32 lowercase hex characters");
    if (!out.includes(uuid)) out.push(uuid);
  }
  return out;
}

/**
 * Validate and normalise one answer's `results` against the uuids we asked. Returns the entries in our
 * order, or null when the answer is not exactly one answer per uuid asked.
 */
function normaliseResults(raw, uuids) {
  if (!Array.isArray(raw) || raw.length !== uuids.length) return null;
  const byUuid = new Map();
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
    const uuid = typeof entry.uuid === "string" ? entry.uuid.trim().toLowerCase() : "";
    if (!UUID_RE.test(uuid) || !uuids.includes(uuid) || byUuid.has(uuid)) return null;
    if (typeof entry.known !== "boolean" || typeof entry.archived !== "boolean") return null;
    if (entry.name !== null && typeof entry.name !== "string") return null;
    if (entry.known && entry.name === null) return null;              // a known project has a name
    if (!entry.known && entry.name !== null) return null;             // an unknown one names nothing
    byUuid.set(uuid, {
      uuid,
      known: entry.known,
      name: entry.name === null ? null : entry.name.slice(0, PROJECT_LOOKUP_MAX_NAME),
      archived: entry.archived,
    });
  }
  return uuids.map((uuid) => byUuid.get(uuid) || null).every(Boolean) ? uuids.map((uuid) => byUuid.get(uuid)) : null;
}

/**
 * Ask every paired peer in the credential store one question about `uuids`.
 *
 * @param {string[]} uuids 1..20 × 32-hex project uuids (this instance's candidates, from
 *   `project_spaces.uuid`)
 * @param {object} [opts]
 * @param {object|null} [opts.identity] the instance identity (defaults to this instance's, if present)
 * @param {string} [opts.localId] this instance's id (defaults to the instance registry)
 * @param {object} [opts.peers] the peer store (defaults to peer-tokens.json)
 * @param {(id: string, url: string) => {ok: boolean, reason?: string}} [opts.urlAllowed]
 * @param {Function} [opts.fetchImpl] the fetch to use (no redirects are ever followed)
 * @param {() => number} [opts.now]
 * @param {number} [opts.timeoutMs] per-peer dial timeout (default 10 s)
 * @param {object} [opts.logger] `{ warn }` for a peer that could not be asked (never a key, never a URL)
 * @returns {Promise<{peers: Array<object>, unreachable: string[], everyPeerAnswered: boolean,
 *   results: Array<{uuid: string, peers: Array<object>}>}>}
 */
export async function lookupProjectsAcrossPeers(uuids, opts = {}) {
  const asked = normaliseUuids(uuids);
  const identity = opts.identity === undefined ? loadIdentityIfPresent() : opts.identity;
  const localId = opts.localId === undefined ? getOrCreateLocalInstanceId() : opts.localId;
  const peers = opts.peers === undefined ? loadPeerCreds() : opts.peers;
  const urlAllowed = typeof opts.urlAllowed === "function" ? opts.urlAllowed : (peerId, url) => peerUrlAllowed(peerId, url);
  const fetchImpl = typeof opts.fetchImpl === "function" ? opts.fetchImpl : (...a) => globalThis.fetch(...a);
  const now = typeof opts.now === "function" ? opts.now : () => Date.now();
  const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : PROJECT_LOOKUP_TIMEOUT_MS;
  const logger = opts.logger && typeof opts.logger.warn === "function" ? opts.logger : console;

  const ids = peers && typeof peers === "object" && !Array.isArray(peers) ? Object.keys(peers) : [];
  const noRedirect = noRedirectFetch(fetchImpl);

  const askOne = async (peerId) => {
    const base = { peer_id: peerId };
    const entry = peers[peerId];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return { ...base, ok: false, reason: "no-creds" };
    if (typeof entry.signing_key !== "string" || !HEX_RE.test(entry.signing_key)) return { ...base, ok: false, reason: "no-key" };
    const origin = typeof entry.pinned_origin === "string" ? entry.pinned_origin.trim() : "";
    if (!origin) return { ...base, ok: false, reason: "no-pin" };
    if (!identity || typeof identity.ed25519Pubkey !== "string" || !HEX_RE.test(identity.ed25519Pubkey)) {
      return { ...base, ok: false, reason: "no-identity" };
    }
    if (typeof localId !== "string" || !localId) return { ...base, ok: false, reason: "no-local-id" };

    const url = origin.replace(/\/+$/, "") + PROJECT_LOOKUP_PATH;
    let allowed;
    try { allowed = urlAllowed(peerId, url); } catch { allowed = { ok: false, reason: "not-allowed" }; }
    if (!allowed || allowed.ok !== true) return { ...base, ok: false, reason: (allowed && allowed.reason) || "not-allowed" };

    const nonce = randomBytes(16).toString("hex");
    const ts = now();
    let mac;
    try { mac = projectLookupMac(entry.signing_key, { requester_id: localId, nonce, ts, uuids: asked }); } catch {
      return { ...base, ok: false, reason: "no-key" };
    }
    const body = JSON.stringify({ requester_id: localId, nonce, ts, uuids: asked, mac });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let answer = null;
    try {
      const response = await noRedirect(url, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body,
        signal: controller.signal,
      });
      if (!response || response.ok !== true) return { ...base, ok: false, reason: "unreachable" };
      answer = await response.json();
    } catch {
      return { ...base, ok: false, reason: "unreachable" };
    } finally {
      clearTimeout(timer);
    }

    // Shape, then the identity signature, then the binding checks. Nothing read out of `answer` is
    // used before its signature verified — and the payload is REBUILT from the four known fields, so a
    // peer's extra keys are outside what it signed.
    if (!answer || typeof answer !== "object" || Array.isArray(answer)) return { ...base, ok: false, reason: "unreachable" };
    const { instance_id, requester_id, nonce: answerNonce, results, sig } = answer;
    if (typeof instance_id !== "string" || typeof requester_id !== "string"
      || typeof answerNonce !== "string" || !Array.isArray(results) || !HEX128_RE.test(String(sig || "").toLowerCase())) {
      return { ...base, ok: false, reason: "unreachable" };
    }
    const normalised = normaliseResults(results, asked);
    if (!normalised) return { ...base, ok: false, reason: "unreachable" };
    let verified = false;
    try {
      verified = verify(
        projectLookupResponsePayload({ instance_id, requester_id, nonce: answerNonce, results: normalised }),
        String(sig).toLowerCase(),
        identity.ed25519Pubkey,
      ) === true;
    } catch { verified = false; }
    if (!verified) return { ...base, ok: false, reason: "bad-signature" };
    if (answerNonce !== nonce) return { ...base, ok: false, reason: "bad-nonce" };
    if (requester_id !== localId) return { ...base, ok: false, reason: "bad-requester" };
    if (instance_id !== peerId) return { ...base, ok: false, reason: "bad-instance" };
    return { ...base, ok: true, results: normalised };
  };

  const settled = await Promise.all(ids.map(async (peerId) => {
    try { return await askOne(peerId); } catch { return { peer_id: peerId, ok: false, reason: "unreachable" }; }
  }));

  const unreachable = settled.filter((p) => !p.ok).map((p) => p.peer_id);
  for (const failure of settled.filter((p) => !p.ok)) {
    // Counts only: a reason and a peer id. Never a key, never a URL, never a name.
    logger.warn(`[project-lookup] peer ${failure.peer_id} could not be asked (${failure.reason}); it counts as unreachable`);
  }

  const results = asked.map((uuid) => ({
    uuid,
    peers: settled
      .filter((p) => p.ok)
      .map((p) => {
        const hit = p.results.find((r) => r.uuid === uuid);
        return { peer_id: p.peer_id, known: hit.known, name: hit.name, archived: hit.archived };
      }),
  }));

  return {
    peers: settled,
    unreachable,
    everyPeerAnswered: unreachable.length === 0,
    results,
  };
}