/**
 * The page fetch a RELAYED (contained) session gets on the projects bot door, behind
 * `CROW_BOT_DOOR_FETCH` (servers/shared/door-fetch-flag.js, off by default).
 *
 * A contained bot has no network of its own: its one way out is its egress relay
 * (scripts/pi-bots/pi_egress.mjs), which opens a CONNECT tunnel only on DEFAULT_EGRESS_PORTS (443),
 * only to a host `relayConnectHost` accepts (an IP literal or a HOSTNAME_RE name, after the relay's
 * own normalization), only to a name whose EVERY address passes `egressDenyReason` (global unicast;
 * not this host per the kernel's local table; not a network this host sits on, nor the /64 of an own
 * global IPv6 address; not the operator's CROW_PI_EGRESS_DENY_NETS; IPv4 embedded in IPv6 judged as
 * the IPv4, ISATAP included; extra metadata hosts; refuse-all when the own-host view cannot be
 * read), and only to a host the bot's own `permission_policy.egress` list allows (`hostAllowed`).
 * When the gateway fetches a page FOR such a bot, it must not reach anything that relay would
 * refuse. So every hop here, the first and each redirect, must pass ALL of:
 *
 *   - https only, on a port the relay opens (443, written or implied), no URL credentials;
 *   - the relay's host shape and the bot's egress list, judged on the relay's normalized host;
 *   - every resolved address (and an IP literal) passes BOTH fetch-page's own rule
 *     (`isPublicEgressIp`) AND the relay's `egressDenyReason`. The address that was judged is the
 *     address the socket connects to (fetch-page's guarded lookup, no second resolution).
 *
 * No blocking on the gateway's event loop: the relay's own cached read of the kernel tables is a
 * `spawnSync("ip")`. Here the table comes from `readLocalTableAsync` (the same parser, read
 * asynchronously) through a short cache with a deadline; a read that fails or misses the deadline is
 * an unreadable table, which refuses every address (fail closed). The relay process keeps its sync
 * read.
 *
 * No env proxy: fetch-page sends every hop with `agent: false` and the guarded lookup. On Node 24 an
 * explicit agent is never given the NODE_USE_ENV_PROXY/HTTP(S)_PROXY proxy (only the global agent is);
 * tests/door-page-fetch.test.js proves it in a child process with both set.
 *
 * The bot's egress list is re-read from its VERIFIED definition on every call (`readEgress`), so an
 * owner's edit applies to the next fetch; a definition that no longer verifies, is disabled or opted
 * out of the core doors refuses the fetch.
 *
 * Size and time limits are fetch-page's defaults; no caller option reaches the request.
 *
 * Per bot, at most DOOR_FETCH_MAX fetches per DOOR_FETCH_WINDOW_MS (counted at the call, refused
 * ones included) and at most DOOR_FETCH_MAX_IN_FLIGHT at once; over either cap the call gets the
 * same refusal a relayed session gets with the flag off.
 *
 * HOST-ONLY: imported by servers/gateway/core-bot-doors.js alone.
 */
import { fetchPage as defaultFetchPage, failedRequest } from "../shared/fetch-page.js";
import { isPublicEgressIp } from "../shared/ip-classify.js";
import {
  DEFAULT_EGRESS_PORTS, egressDenyNetsFromEnv, egressDenyReason, hostAllowed, readLocalTableAsync, relayConnectHost,
} from "../../scripts/pi-bots/pi_egress.mjs";

/** The refusal a contained bot's page fetch gets on the projects door (no new egress). */
export const NO_EGRESS_REASON = "network fetches are not available to a contained bot";

/** A fetchPage-shaped refusal: the shape fetch-page.js answers a failed fetch with. */
export async function refusedFetch(url) {
  return { ok: false, fetch_status: "failed", reason: NO_EGRESS_REASON, final_url: typeof url === "string" ? url : null, http_status: null };
}

export const DOOR_FETCH_MAX = 30;
export const DOOR_FETCH_WINDOW_MS = 10 * 60 * 1000;
export const DOOR_FETCH_MAX_IN_FLIGHT = 3;

/**
 * Per-bot caps: a sliding window (`take`) and a concurrency count (`enter` returns a release
 * function, or null when the bot already has `maxInFlight` fetches running).
 */
export function createDoorFetchLimiter({ max = DOOR_FETCH_MAX, windowMs = DOOR_FETCH_WINDOW_MS, maxInFlight = DOOR_FETCH_MAX_IN_FLIGHT, now = Date.now } = {}) {
  const hits = new Map();
  const running = new Map();
  return {
    take(botId) {
      const key = String(botId || "");
      const t = now();
      const list = (hits.get(key) || []).filter((at) => t - at < windowMs);
      if (list.length >= max) { hits.set(key, list); return false; }
      list.push(t);
      hits.set(key, list);
      return true;
    },
    enter(botId) {
      const key = String(botId || "");
      const n = running.get(key) || 0;
      if (n >= maxInFlight) return null;
      running.set(key, n + 1);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        const left = (running.get(key) || 1) - 1;
        if (left > 0) running.set(key, left); else running.delete(key);
      };
    },
  };
}

/** What an unreadable own-host view looks like to egressDenyReason: every address refused. */
const UNREADABLE_TABLE = Object.freeze({ v4: [], v6: [], onLink4: [], onLink6: [], v4Failed: true, v6Failed: true, onLinkFailed: true });

export const LOCAL_TABLE_TTL_MS = 5000;
export const LOCAL_TABLE_DEADLINE_MS = 3000;

/**
 * The kernel-table view for the door fetch, read without blocking: cached for `ttlMs`, one read in
 * flight at a time, and a read that throws, answers garbage or misses `deadlineMs` is cached as
 * UNREADABLE (never remembered as a success).
 */
export function createLocalTableCache({ read = readLocalTableAsync, ttlMs = LOCAL_TABLE_TTL_MS, deadlineMs = LOCAL_TABLE_DEADLINE_MS, now = Date.now } = {}) {
  let cached = null; // { at, value }
  let pending = null;
  const refresh = () => {
    pending ||= (async () => {
      let timer;
      const deadline = new Promise((resolve) => { timer = setTimeout(() => resolve(null), deadlineMs); timer.unref?.(); });
      let value = null;
      try { value = await Promise.race([Promise.resolve().then(read), deadline]); } catch { value = null; }
      clearTimeout(timer);
      if (!value || typeof value !== "object") value = UNREADABLE_TABLE;
      cached = { at: now(), value };
      pending = null;
      return value;
    })();
    return pending;
  };
  return {
    async get() {
      if (cached && now() - cached.at <= ttlMs) return cached.value;
      return refresh();
    },
  };
}

const sharedLimiter = createDoorFetchLimiter();
const sharedLocalTable = createLocalTableCache();

/** Does this address pass both fetch-page's rule and the bot relay's rule? `egressOpts.local` is
 * the own-host table; without it egressDenyReason would read the kernel synchronously, so the door
 * fetch always supplies one. */
export function doorFetchAddressAllowed(address, egressOpts = {}) {
  return isPublicEgressIp(address) && egressDenyReason(address, egressOpts) === null;
}

/** Does this hop's URL pass the relay's scheme, port and host shape, and the bot's egress list? */
export function doorFetchHopAllowed(url, egressAllow = null) {
  if (!url || url.protocol !== "https:") return false;
  if (url.username || url.password) return false;
  const port = url.port === "" ? 443 : Number(url.port);
  if (!DEFAULT_EGRESS_PORTS.includes(port)) return false;
  const host = relayConnectHost(String(url.hostname || "").replace(/^\[|\]$/g, ""));
  if (!host) return false;
  return hostAllowed(host, Array.isArray(egressAllow) ? egressAllow : null);
}

/**
 * The fetchPage seam for one relayed door session.
 *
 * @param {{botId: string, readEgress?: () => Promise<{ok: boolean, list?: string[]|null}>,
 *   egressAllow?: string[]|null, env?: object, limiter?: object, localTable?: {get: Function},
 *   fetchPage?: Function, lookup?: Function, request?: Function, egress?: object}} o
 *   `readEgress` re-reads the bot's verified egress list per call (production always passes it);
 *   without it the fixed `egressAllow` is used. `lookup`/`request` are fetch-page's resolver and
 *   transport seams, `egress` and `localTable` the own-host view seams; tests only.
 */
export function createRelayedDoorFetch(o) {
  const botId = String(o?.botId || "");
  const fixedList = Array.isArray(o?.egressAllow) ? o.egressAllow.slice() : null;
  const readEgress = typeof o?.readEgress === "function" ? o.readEgress : async () => ({ ok: true, list: fixedList });
  const limiter = o?.limiter || sharedLimiter;
  const localTable = o?.localTable || sharedLocalTable;
  const fetchImpl = typeof o?.fetchPage === "function" ? o.fetchPage : defaultFetchPage;
  const env = o?.env || process.env;
  const denyNets = egressDenyNetsFromEnv(env);

  return async function relayedDoorFetch(url) {
    if (!limiter.take(botId)) return refusedFetch(url);
    const release = limiter.enter(botId);
    if (!release) return refusedFetch(url);
    try {
      let egress;
      try { egress = await readEgress(); } catch { egress = null; }
      if (!egress || egress.ok !== true) return refusedFetch(url);
      const egressAllow = Array.isArray(egress.list) ? egress.list : null;
      let first;
      try { first = new URL(String(url)); } catch { return failedRequest({ code: "EBADURL" }); }
      if (!doorFetchHopAllowed(first, egressAllow)) return refusedFetch(url);
      // One own-host view per call, read without blocking; a test's `egress.local` wins.
      const local = o?.egress?.local || await localTable.get();
      const egressOpts = { ...(o?.egress || {}), local, denyNets };
      return await fetchImpl(first.href, {
        isAllowedAddress: (address) => doorFetchAddressAllowed(address, egressOpts),
        onHop: (next) => doorFetchHopAllowed(next, egressAllow),
        ...(typeof o?.lookup === "function" ? { lookup: o.lookup } : {}),
        ...(typeof o?.request === "function" ? { request: o.request } : {}),
      });
    } finally {
      release();
    }
  };
}
