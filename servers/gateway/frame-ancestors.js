/**
 * CSP frame-ancestors for every gateway response: who may embed a gateway
 * page in a frame.
 *
 * The directive is 'self' plus EXACT origins (`https://host[:port]`), never a
 * wildcard port and never a bare host. The old rule was `https://<host>:*`,
 * which let a page on ANY port of this host frame the dashboard; on a real box
 * many ports are third-party apps mapped straight to the app, so any of them
 * could clickjack the owner. The origins are:
 *
 *  - this gateway's own configured public origin(s): CROW_GATEWAY_URL and
 *    CROW_DASHBOARD_URL (https only; anything else is skipped);
 *  - each trusted paired peer's PINNED gateway origin (the pairing ceremony's
 *    `pinned_origin`, never the bot-writable crow_instances row), https only;
 *  - CROW_FRAME_ANCESTORS_EXTRA: a space- or comma-separated list of exact
 *    https origins the operator trusts to frame gateway pages (for example a
 *    proxied app on its own port that frames the dashboard). Each entry must be
 *    `https://host[:port]`: no wildcard, no http, no path/query/credentials. A
 *    bad entry is dropped (and reported by configuredFrameOrigins().rejected),
 *    never written into the header.
 *
 * Deliberately NOT listed: the artifact and apps origins. They run third-party
 * code, and the dashboard frames THEM (their own frame-ancestors names the
 * dashboard); they never need to frame a gateway page. The same-origin
 * dashboard panels and the noVNC viewer are covered by 'self'.
 */
const HOSTNAME_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/;
const MAX_ORIGINS = 32;

/**
 * An exact https origin `https://host[:port]` from a URL-ish value, or null.
 * Refuses wildcards, other schemes, credentials, query/fragment and any path
 * beyond a bare "/".
 */
export function normalizeFrameOrigin(value) {
  if (typeof value !== "string") return null;
  const raw = value.trim();
  if (!raw || raw.length > 300 || /[\s*;,'"]/.test(raw)) return null;
  let u;
  try { u = new URL(raw); } catch { return null; }
  if (u.protocol !== "https:") return null;
  if (u.username || u.password || u.search || u.hash) return null;
  if (u.pathname !== "/") return null;
  if (raw.includes("?") || raw.includes("#")) return null;
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  if (!host || host.length > 253 || !HOSTNAME_RE.test(host)) return null;
  return `https://${host}${u.port ? `:${u.port}` : ""}`;
}

/** Origins named by the environment: own URLs plus the validated EXTRA list. */
export function configuredFrameOrigins(env = process.env) {
  const origins = [];
  const rejected = [];
  for (const name of ["CROW_GATEWAY_URL", "CROW_DASHBOARD_URL"]) {
    const raw = env?.[name];
    if (typeof raw !== "string" || !raw.trim()) continue;
    let o = null;
    try { const u = new URL(raw.trim()); o = normalizeFrameOrigin(u.origin); } catch { /* not a URL */ }
    if (o) origins.push(o);
  }
  const extra = typeof env?.CROW_FRAME_ANCESTORS_EXTRA === "string" ? env.CROW_FRAME_ANCESTORS_EXTRA : "";
  for (const entry of extra.split(/[\s,]+/).filter(Boolean)) {
    const o = normalizeFrameOrigin(entry);
    if (o) origins.push(o); else rejected.push(entry);
  }
  return { origins: [...new Set(origins)], rejected };
}

/** The directive: 'self' plus the given exact origins (each re-validated, deduped, capped). */
export function frameAncestorsFor(origins = []) {
  const out = [];
  for (const o of Array.isArray(origins) ? origins : []) {
    const n = normalizeFrameOrigin(o);
    if (n && !out.includes(n)) out.push(n);
    if (out.length >= MAX_ORIGINS) break;
  }
  return ["frame-ancestors 'self'", ...out].join(" ");
}

/**
 * Pinned gateway origins from the peer-credentials store itself (a mapping of
 * instance id -> entry). It never consults crow_instances: a bot can write that
 * table's `trusted` flag and ids. A store entry counts only when its id is in
 * `trustedIds` (the ids whose crow_instances row passes TRUSTED_PEER_SQL, so a
 * paused or untrusted peer is out); a bot writing those rows can only narrow the
 * set to peers already pinned in the store, never add an origin. Only each entry's own `pinned_origin` is read,
 * and it is normalized (https only, exact origin); anything else is dropped.
 */
export function pinnedPeerOrigins(loadCreds, trustedIds) {
  if (!(trustedIds instanceof Set)) return [];
  const store = loadCreds();
  if (!store || typeof store !== "object" || Array.isArray(store)) return [];
  const out = [];
  for (const id of Object.keys(store)) {
    if (!Object.hasOwn(store, id) || !trustedIds.has(id)) continue;
    const entry = store[id];
    if (!entry || typeof entry !== "object" || !Object.hasOwn(entry, "pinned_origin")) continue;
    const o = normalizeFrameOrigin(entry.pinned_origin);
    if (o && !out.includes(o)) out.push(o);
  }
  return out;
}

/**
 * The trusted peers' origins, cached. get() never waits: it returns the
 * last list and, when that is older than ttlMs, starts one background
 * refresh. A failed load keeps the previous list.
 */
export function createPeerFrameHosts(loadHosts, { ttlMs = 60_000, now = Date.now } = {}) {
  let hosts = [];
  let at = -Infinity;
  let inflight = null;
  return {
    get() {
      if (!inflight && now() - at >= ttlMs) {
        at = now();
        inflight = Promise.resolve()
          .then(loadHosts)
          .then((list) => { if (Array.isArray(list)) hosts = list.map(normalizeFrameOrigin).filter(Boolean); })
          .catch(() => {})
          .finally(() => { inflight = null; });
      }
      return hosts;
    },
    refreshed() { return inflight || Promise.resolve(); },
  };
}
