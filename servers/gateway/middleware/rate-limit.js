/**
 * Shared rate-limit factories for gateway routes (W2-1).
 *
 * Three flavors:
 *   - tieredRateLimit: wraps express-rate-limit v8 with an ordered tier
 *     list (first matching tier wins) — extracted from blog-embed-api.js.
 *   - fixedWindowLimit: in-process Map-based fixed window with lazy reset —
 *     formalizes the hand-rolled limiters previously in chat.js.
 *     Exact legacy semantics preserved: window resets when
 *     (now - windowStart) > windowMs (strictly greater), and the check is
 *     increment-then-compare (count <= max).
 *   - createOAuthLimiter: the /authorize + /token + /register limiter, keyed
 *     per (source, kind, client_id) with a per-source 15-minute ceiling whose
 *     size follows the source CLASS, plus an hourly /register ceiling (backlog #100).
 *
 * All accept an injectable `now` for tests (fixedWindowLimit, createOAuthLimiter)
 * / pure tier-picking (pickTier) so no fake timers are needed.
 */

import express from "express";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import { classifyIp } from "../../shared/ip-classify.js";

/**
 * Dashboard login limiter key: the client address plus the tailnet login, but
 * the login only when tailscaled asserted it (req.crowPeer from
 * resolveClientMiddleware, servers/shared/peer-class.js). A client-supplied
 * Tailscale-User-Login never changes the key, so rotating it buys no fresh
 * buckets.
 */
export function dashboardLoginKey(req) {
  return `${ipKeyGenerator(req.ip || "")}:${req.crowPeer?.tailnetLogin || ""}`;
}

/**
 * Pick the first tier whose match(req) is truthy; a tier without `match`
 * always matches (use as the final fallback). Exported for tests.
 *
 * @param {Array<{match?: (req)=>boolean, key: (req)=>string, max: number}>} tiers
 * @param {object} req
 */
export function pickTier(tiers, req) {
  for (const t of tiers) {
    if (!t.match || t.match(req)) return t;
  }
  return tiers[tiers.length - 1];
}

/**
 * Tiered express-rate-limit middleware. Behavior-identical wrapper: the
 * picked tier supplies both the per-window max and the bucket key.
 *
 * @param {object} opts
 * @param {number} [opts.windowMs=60000]
 * @param {Array<{match?: (req)=>boolean, key: (req)=>string, max: number}>} opts.tiers
 * @param {object} [opts.message={ error: "Too many requests" }]  429 body
 */
export function tieredRateLimit({ windowMs = 60 * 1000, tiers, message = { error: "Too many requests" } }) {
  if (!Array.isArray(tiers) || tiers.length === 0) {
    throw new Error("tieredRateLimit requires a non-empty tiers array");
  }
  return rateLimit({
    windowMs,
    max: (req) => pickTier(tiers, req).max,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => pickTier(tiers, req).key(req),
    message,
  });
}

/**
 * Fixed-window in-process limiter.
 *
 * Returns an Express middleware function that also exposes:
 *   .check(key)  — raw check for handlers that gate mid-route (chat keeps
 *                  its original response ordering: 404/409 checks still
 *                  run before the 429).
 *   .prune()     — drop expired buckets (also runs on an interval unless
 *                  pruneIntervalMs is 0).
 *
 * @param {object} opts
 * @param {number} opts.max               requests per window
 * @param {number} opts.windowMs          window length in ms
 * @param {(req)=>string} [opts.keyGenerator]  middleware key (default req.ip || "unknown")
 * @param {object} [opts.message={ error: "Too many requests" }]  middleware 429 body
 * @param {()=>number} [opts.now=Date.now]  injectable clock for tests
 * @param {number} [opts.pruneIntervalMs=300000]  0 disables the interval
 */
export function fixedWindowLimit({
  max,
  windowMs,
  keyGenerator = (req) => req.ip || "unknown",
  message = { error: "Too many requests" },
  now = Date.now,
  pruneIntervalMs = 5 * 60 * 1000,
}) {
  /** key → { count, windowStart } */
  const buckets = new Map();

  function check(key) {
    const t = now();
    let entry = buckets.get(key);
    if (!entry || (t - entry.windowStart) > windowMs) {
      entry = { count: 0, windowStart: t };
      buckets.set(key, entry);
    }
    entry.count++;
    return entry.count <= max;
  }

  function prune() {
    const t = now();
    for (const [key, entry] of buckets) {
      if ((t - entry.windowStart) > windowMs) buckets.delete(key);
    }
  }

  if (pruneIntervalMs > 0) {
    const timer = setInterval(prune, pruneIntervalMs);
    timer.unref?.();
  }

  function middleware(req, res, next) {
    if (!check(keyGenerator(req))) {
      return res.status(429).json(message);
    }
    next();
  }
  middleware.check = check;
  middleware.prune = prune;
  middleware._buckets = buckets; // test introspection only
  return middleware;
}

// ---------------------------------------------------------------------------
// The OAuth endpoints (`/authorize`, `/token`, `/register`) — backlog #100.
//
// These three used to share ONE express-rate-limit bucket keyed on the request
// address, 20 per 15 minutes. Every local MCP client reaches the gateway from the
// same address (loopback, through the TLS front), so one client's retries locked
// every other client out — sign-ins included — and the 429 was never logged. The
// MCP SDK's own per-address limiters on the same routes have the same problem.
//
// So: one budget per (source, kind, client) PLUS one ceiling per source address.
// Both count every request; both must pass. Everything a caller chooses (the
// grant_type that picks the kind, the client_id from the body, the query or HTTP
// Basic) is only ever a BUCKET LABEL: never trusted, never logged. A log line
// carries the kind, which scope refused, and the source CLASS — never the
// address, the client_id or any body value.
//
// The source CLASS decides WHICH ceiling applies, and is taken ONCE per request
// from `req.ip` — the same value the buckets are keyed on, so a request is never
// judged by one ceiling and logged under another class:
//
//   - loopback / private (the box itself, a LAN, a tailnet, a cgnat range): the
//     per-client budgets plus OAUTH_SOURCE_MAX (300) per 15 min. This is the
//     live-failure case — one machine legitimately runs many local MCP clients
//     — so this class must never be locked out by one client.
//   - public (an install behind Caddy or another front on a public address;
//     Funnel refuses these paths): OAUTH_PUBLIC_SOURCE_MAX (20) per 15 min for
//     the WHOLE source, across every kind and client. That is what the limiter
//     this replaces allowed per address, and a stranger is not one of the
//     operator's local clients: rotating client_id must not buy more than that.
//     The per-client budgets still count (they may refuse earlier; they can
//     never allow more).
//   - `/register`, EVERY class: OAUTH_REGISTER_MAX (20) per OAUTH_REGISTER_WINDOW_MS
//     (one hour) per source, its own bucket — the MCP SDK's dynamic-registration
//     limiter was 20 per HOUR, and its per-client budget (20 per 15 min) also
//     still counts. A register request counts against every applicable budget.
// ---------------------------------------------------------------------------

/** Window length for the per-client buckets and the 15-minute source ceiling. */
export const OAUTH_WINDOW_MS = 15 * 60 * 1000;

/** Window length for the `/register` per-source bucket: one hour, like the MCP
 * SDK's own dynamic-registration limiter. */
export const OAUTH_REGISTER_WINDOW_MS = 60 * 60 * 1000;

/** `/register`, per source, per hour — EVERY source class. */
export const OAUTH_REGISTER_MAX = 20;

/** Per (source, kind, client) budgets, per window. */
export const OAUTH_CLIENT_LIMITS = Object.freeze({
  refresh: 60,
  code: 20,
  authorize: 30,
  register: 20,
  "token-other": 20,
});

/** One ceiling per source address, across EVERY kind and client, so rotating
 * client_id cannot buy unlimited attempts. Loopback and private sources only. */
export const OAUTH_SOURCE_MAX = 300;

/** The ceiling for a PUBLIC source: every kind and client, per 15 min. What the
 * per-address limiter this replaces allowed, so rotating client_id buys nothing. */
export const OAUTH_PUBLIC_SOURCE_MAX = 20;

/** The in-memory maps are bounded: attacker-chosen client_ids must never grow
 * them without limit. Past the per-client cap a NEW key is simply not tracked
 * (the source ceiling still applies to it); a full per-source table refuses the
 * untracked source (fail closed — an untracked ceiling is no ceiling). The
 * register-hour map is bounded on the same rules (same cap, its own window). */
export const OAUTH_CLIENT_KEY_CAP = 10_000;
export const OAUTH_SOURCE_KEY_CAP = 10_000;

/** The 429 body, unchanged from the limiter this replaces. */
export const OAUTH_LIMIT_MESSAGE = Object.freeze({ error: "Too many authentication attempts, please try again later" });

/** Sentinel bucket for "the source table is full": it carries the refusal and
 * the once-per-window log line for every untracked source at once (one per map). */
const OVERFLOW_SOURCE = "\u0000overflow";

/** The request's ORIGINAL url (the mount path is stripped from req.path,
 * originalUrl is not), or null when it does not parse. */
function requestUrl(req) {
  try {
    return new URL(String(req.originalUrl || req.url || ""), "http://gateway.invalid");
  } catch {
    return null;
  }
}

/** The three paths this limiter counts. */
function oauthRouteOf(url) {
  if (!url) return null;
  const p = url.pathname.toLowerCase().replace(/\/+$/, "");
  if (p.endsWith("/token")) return "token";
  if (p.endsWith("/authorize")) return "authorize";
  if (p.endsWith("/register")) return "register";
  return null;
}

/** A bucket label: a string of at most 128 chars, else "". Never interpreted. */
function normalizeClientId(v) {
  return typeof v === "string" && v.length > 0 && v.length <= 128 ? v : "";
}

/** The first usable client_id among the places a caller may put one. */
function pickClientId(...candidates) {
  for (const c of candidates) {
    const id = normalizeClientId(c);
    if (id !== "") return id;
  }
  return "";
}

/** `client_id` from HTTP Basic (the part before the `:`, RFC 6749 §2.3.1). */
function basicClientId(header) {
  if (typeof header !== "string") return "";
  const m = header.match(/^basic\s+([A-Za-z0-9+/=_-]+)\s*$/i);
  if (!m) return "";
  const decoded = Buffer.from(m[1], "base64").toString("utf8");
  const at = decoded.indexOf(":");
  return at > 0 ? decoded.slice(0, at) : "";
}

/** The request kind (picks the per-client budget) and its client label. */
function oauthLabels(route, req, body, url) {
  if (route === "register") return { kind: "register", client: "" };
  if (route === "authorize") {
    return { kind: "authorize", client: pickClientId(body.client_id, url?.searchParams.get("client_id")) };
  }
  const grant = body.grant_type;
  const kind = grant === "refresh_token" ? "refresh" : grant === "authorization_code" ? "code" : "token-other";
  return { kind, client: pickClientId(body.client_id, basicClientId(req.headers?.authorization)) };
}

/** The source CLASS for a log line: never the address itself. */
function oauthSourceClass(ip) {
  const { cls } = classifyIp(String(ip || ""));
  if (cls === "loopback") return "loopback";
  if (cls === "private" || cls === "cgnat" || cls === "linklocal" || cls === "ula") return "private";
  return "public";
}

/**
 * The OAuth limiter for `/authorize`, `/token` and `/register`: ONE middleware
 * mounted on all three paths.
 *
 * A request is counted in its per-client bucket `${source}|${kind}|${client}`, in
 * its `${source}` ceiling (300 per 15 min for a loopback/private source, 20 for a
 * PUBLIC one) and — on `/register` — in its `${source}` hour bucket; a refusal is
 * a 429 with the old JSON body and a `Retry-After`, and logs ONE line per bucket
 * per window (`scope=client|source|register-hour`).
 *
 * @param {object} [opts]
 * @param {()=>number} [opts.now=Date.now]  injectable clock (no fake timers needed)
 * @param {(line: string)=>void} [opts.log=console.warn]  one line per bucket per window
 * @param {number} [opts.pruneIntervalMs=300000]  0 disables the interval
 */
export function createOAuthLimiter({ now = Date.now, log = (line) => console.warn(line), pruneIntervalMs = 5 * 60 * 1000 } = {}) {
  /** `${source}|${kind}|${client}` → { count, windowStart, logged } */
  const perClient = new Map();
  /** source → { count, windowStart, logged } (the 15-minute ceiling) */
  const perSource = new Map();
  /** source → { count, windowStart, logged } (the /register hour bucket) */
  const perRegister = new Map();
  // Parsed HERE so the client_id and grant_type are readable before the SDK's
  // routes run. body-parser marks req._body, so the SDK's own urlencoded parser
  // skips it afterwards and sees exactly this body.
  const urlencoded = express.urlencoded({ extended: false, limit: "16kb" });

  function bump(map, key, t, windowMs = OAUTH_WINDOW_MS) {
    let entry = map.get(key);
    if (!entry || (t - entry.windowStart) > windowMs) {
      entry = { count: 0, windowStart: t, logged: false };
      map.set(key, entry);
    }
    entry.count++;
    return entry;
  }

  /** Count one hit. A key the map does not hold yet is refused once `cap` live
   * keys are held — after expiring what has run out, so a full map recovers by
   * itself instead of only on the prune interval. */
  function hit(map, key, t, cap, windowMs = OAUTH_WINDOW_MS) {
    if (!map.has(key) && map.size >= cap) {
      pruneMap(map, t, windowMs);
      if (!map.has(key) && map.size >= cap) return null;
    }
    return bump(map, key, t, windowMs);
  }

  function pruneMap(map, t, windowMs = OAUTH_WINDOW_MS) {
    for (const [key, entry] of map) {
      if ((t - entry.windowStart) > windowMs) map.delete(key);
    }
  }

  function prune() {
    const t = now();
    pruneMap(perClient, t);
    pruneMap(perSource, t);
    pruneMap(perRegister, t, OAUTH_REGISTER_WINDOW_MS);
  }

  function retryAfterSeconds(entry, t, windowMs = OAUTH_WINDOW_MS) {
    return Math.max(1, Math.ceil((entry.windowStart + windowMs - t) / 1000));
  }

  function judge(req, res, next, route, url) {
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const { kind, client } = oauthLabels(route, req, body, url);
    const source = ipKeyGenerator(req.ip || "");
    // The class is decided ONCE, from the same value the buckets are keyed on:
    // one request, one ceiling, one log line.
    const sourceClass = oauthSourceClass(req.ip);
    const sourceMax = sourceClass === "public" ? OAUTH_PUBLIC_SOURCE_MAX : OAUTH_SOURCE_MAX;
    const t = now();

    // A request counts against every applicable budget; all must pass.
    const clientBucket = hit(perClient, `${source}|${kind}|${client}`, t, OAUTH_CLIENT_KEY_CAP);
    let sourceBucket = hit(perSource, source, t, OAUTH_SOURCE_KEY_CAP);
    let sourceRefused = false;
    if (!sourceBucket) {
      // The source table is full of live windows: refuse the untracked source
      // (an untracked ceiling protects nothing) on one shared bucket.
      sourceRefused = true;
      sourceBucket = bump(perSource, OVERFLOW_SOURCE, t);
    } else if (sourceBucket.count > sourceMax) {
      sourceRefused = true;
    }
    const clientRefused = !!clientBucket && clientBucket.count > OAUTH_CLIENT_LIMITS[kind];

    // `/register` has its own per-source HOUR bucket as well, on the same bounded-
    // map rules (its own window, the same cap and overflow sentinel).
    let registerBucket = null;
    let registerRefused = false;
    if (route === "register") {
      registerBucket = hit(perRegister, source, t, OAUTH_SOURCE_KEY_CAP, OAUTH_REGISTER_WINDOW_MS);
      if (!registerBucket) {
        registerRefused = true;
        registerBucket = bump(perRegister, OVERFLOW_SOURCE, t, OAUTH_REGISTER_WINDOW_MS);
      } else if (registerBucket.count > OAUTH_REGISTER_MAX) {
        registerRefused = true;
      }
    }

    const refusals = [];
    if (clientRefused) refusals.push(["client", clientBucket, OAUTH_WINDOW_MS]);
    if (registerRefused) refusals.push(["register-hour", registerBucket, OAUTH_REGISTER_WINDOW_MS]);
    if (sourceRefused) refusals.push(["source", sourceBucket, OAUTH_WINDOW_MS]);
    if (refusals.length === 0) return next();

    // ONE line per bucket per window, not per request.
    for (const [scope, bucket] of refusals) {
      if (bucket.logged) continue;
      bucket.logged = true;
      log(`[oauth-limit] 429 kind=${kind} scope=${scope} source=${sourceClass}`);
    }
    res.setHeader("Retry-After", String(Math.max(...refusals.map(([, b, w]) => retryAfterSeconds(b, t, w)))));
    return res.status(429).json(OAUTH_LIMIT_MESSAGE);
  }

  if (pruneIntervalMs > 0) {
    const timer = setInterval(prune, pruneIntervalMs);
    timer.unref?.();
  }

  function middleware(req, res, next) {
    const url = requestUrl(req);
    const route = oauthRouteOf(url);
    if (!route) return next();
    if (req.method === "POST" && (route === "token" || route === "authorize")) {
      return urlencoded(req, res, (err) => (err ? next(err) : judge(req, res, next, route, url)));
    }
    return judge(req, res, next, route, url);
  }
  middleware.prune = prune;
  middleware._maps = { perClient, perSource, perRegister }; // test introspection only
  return middleware;
}

/**
 * Paths the GENERAL per-IP limiter in servers/gateway/index.js never counts.
 * Everything here already sits behind its own gate (the dashboard session,
 * the glasses device binding, the in-process LLM router), so the limiter
 * adds no protection there — only the failure mode where a legitimate
 * session burns the bucket. `/ramble/` (proxied map tiles: ~50 per view, and
 * the panel's static assets) and `/api/ramble/` (the panel's data calls) were
 * added 2026-09-07 after one phone walk 429'd the egg check-in and then the
 * page's own scripts on reload. `/api/workspace/live/` (Crow Workspace K5: the
 * ONLYOFFICE plugin's polls, which arrive via the tailnet Serve path from the
 * loopback proxy, so every editor shares one IP bucket) has its own limit of
 * 60 requests/min per document and editor-session-token auth in the workspace
 * bundle's server/live/routes-live.js.
 */
export const GENERAL_LIMITER_SKIP_PREFIXES = Object.freeze([
  "/dashboard", "/api/meta-glasses/", "/llm", "/ramble/", "/api/ramble/", "/api/workspace/live/",
  // Kiosk display page + its API (2 s pair polling); each has its own gate.
  "/display", "/api/kiosk/",
  // The peer relay (item 46 PR-B): loopback only, its own token and a per-boot
  // signed bot actor (routes/peer-relay.js); one bucket for every bot's calls.
  "/peer-relay/",
  // The loopback signing relay (item 46 PR-B): local only, the caller must be
  // a bot host unit's main process (routes/actor-sign.js), one call per turn.
  // A refusal here would silently run the turn unsigned.
  "/internal/actor-sign",
  // The loopback mount families (loopback-tool-mount.js): local only, each with
  // its own path-scoped token, a signed bot actor and an in-flight cap per
  // mount key. Every bot shares 127.0.0.1, so one bucket would 429 them all.
  // A remote caller is refused there with an empty 404 before any work (the
  // mount's source check is its first step, ahead of any DB read).
  "/services-tools/", "/satellite-tools/",
  // Studio's agent API (Crow Studio 1a): local callers only, its own per-boot
  // token (bundles/studio/server/web.js); every MCP call shares one 127.0.0.1
  // bucket.
  "/api/studio/agent/",
  // The add-on sync door (F1 follow-up): every walled add-on's gateway traffic
  // arrives from the ONE relay source address, so the per-IP general limiter is
  // one shared bucket; the door has its own per-add-on caps
  // (servers/shared/addon-sync-door.js) keyed on the token's add-on id.
  "/sync-addon/enqueue",
]);

/** express-rate-limit `skip` predicate for the general limiter; `extraPrefixes` = GATEWAY_RATE_LIMIT_SKIP_PREFIXES. */
export function generalLimiterSkip(req, extraPrefixes = []) {
  const path = String(req?.path ?? "");
  return GENERAL_LIMITER_SKIP_PREFIXES.some((p) => path.startsWith(p))
    || extraPrefixes.some((p) => path.startsWith(p));
}
