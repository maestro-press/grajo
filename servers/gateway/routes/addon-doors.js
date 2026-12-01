/**
 * Add-on doors that must run in the gateway (D3: browser container control and
 * the walled browser's name lookups).
 *
 * A walled add-on has no docker socket and no shell; `crow_browser_launch`'s
 * restart and proxy relaunch used to be two `docker` calls from the add-on's own
 * process. They run here instead, with an argv that is fixed in this file:
 *
 *   POST /api/addon-doors/browser/container
 *     { action: "restart" | "recreate", proxy_url? }
 *
 * Order, every refusal a JSON body that never echoes docker's output:
 *   1. the socket carries the add-on relay mark (isAddonRelayAddr)      else 403
 *   2. Bearer <this spawn's browser door token>, for exactly this
 *      method and path (validateAddonDoorToken)                         else 401
 *   3. action is one of the two words; proxy_url only with "recreate",
 *      and then "" or a proxy URL the browser would accept              else 400
 *   4. the container name comes from THIS instance's installed bundle
 *      .env, never from the request, and must be a plain docker name    else 500
 *   5. docker restart, or a compose recreate of the bundle's own file  else 502;
 *      one docker call at a time — a request arriving while one runs is 429
 *      `busy`, and it never reaches docker
 *
 * Nothing from the request reaches the argv: only the validated proxy_url, as
 * CROW_BROWSER_PROXY in the compose run's environment. The socket carries the
 * relay mark only because the relay process — outside the sandbox — binds it, so
 * an add-on cannot choose it, and the token is the one value the relay lets
 * through to this path.
 *
 *   POST /api/addon-doors/browser/resolve
 *     { host: "<name>" }
 *     -> { addresses: ["<addr>", ...] }
 *
 * A walled add-on runs in its own network namespace, where the only interface is
 * `lo`: its /etc/resolv.conf names a resolver that does not exist there, so every
 * `dns.lookup` fails and the browser's private-address gate refuses every named
 * site (fails closed). This door answers the lookup from the gateway, which does
 * have a resolver. Same order as the container door:
 *   1. the add-on relay mark                                          else 403
 *   2. this spawn's browser door token, this method and path          else 401
 *   3. host is a string, <= 253 chars, DNS-name shape only (labels of
 *      letters/digits/hyphens; no address literal, port or scheme)     else 400
 *   4. at most 2 lookups in flight and 600 a minute, per process      else 429 `busy`;
 *      a slot is the RESOLVER's, freed when the underlying resolution settles
 *      — never at the answer's timeout, because the resolver may still be using
 *      a thread of the gateway's libuv pool
 *   5. `resolve4` and `resolve6` through a c-ares `Resolver` (2 s a query, one
 *      try) -> the union, deduped, under a 3 s backstop; a failure answers 200
 *      { addresses: [] } (the gate then fails closed as it always did), never
 *      resolver text. getaddrinfo/`dns.lookup` is deliberately NOT used: that
 *      runs on a libuv threadpool thread (four by default, never raised here),
 *      and a nameserver that never answers would hold the thread for 10-30 s
 *      after the door has already answered — with the whole pool taken, every
 *      async fs, zlib and crypto call in the gateway queues behind it.
 *      /etc/hosts is not consulted; a local name is refused by the gate anyway.
 *
 * The gateway does NOT judge public vs private here: the add-on's own gate stays
 * the judge, and it is handed the raw answers.
 *
 * Mountable on a bare express app: every dependency is a parameter.
 */
import express, { Router } from "express";
import { execFile } from "node:child_process";
import { promises as dnsPromises } from "node:dns";
import { isIP } from "node:net";
import { promisify } from "node:util";
import { readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { isAddonRelayAddr } from "../../shared/bot-doors.js";
import { validateAddonDoorToken } from "../../shared/addon-doors.js";
import { parseEnvText } from "../bundle-env-codec.js";
import { resolveCrowHome } from "../../shared/crow-home.js";
import { composeIdsEnv } from "../compose-guard.js";

export const BROWSER_CONTAINER_PATH = "/api/addon-doors/browser/container";
export const BROWSER_RESOLVE_PATH = "/api/addon-doors/browser/resolve";

/** Lookups in flight at once, per process: one slot is one resolver still
 * running (see the door's step 4), and the gateway's threadpool is small. */
export const RESOLVE_MAX_INFLIGHT = 2;
/** Lookups a minute, per process. */
export const RESOLVE_PER_MINUTE = 600;
/** The rate window. */
const RESOLVE_WINDOW_MS = 60_000;
/** How long one lookup may take before the door answers with no answers. */
export const RESOLVE_TIMEOUT_MS = 3_000;
/** How long one c-ares query may take, and how many times it is tried. */
export const RESOLVE_QUERY_TIMEOUT_MS = 2_000;
/** Longest host name a door call carries (RFC 1035). */
const HOST_MAX_CHARS = 253;
/** Longest label a host name may hold. */
const LABEL_MAX_CHARS = 63;
/** One DNS label: letters, digits and inner hyphens. */
const LABEL_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/;
/** How many addresses one answer carries (a resolver never answers more). */
const MAX_ADDRESSES = 32;

/** What the browser's own compose file falls back to when the .env names nothing. */
export const DEFAULT_CONTAINER_NAME = "crow-browser";

/** A docker container name: what `docker` itself accepts, and nothing else. */
const CONTAINER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

/** The proxy schemes `crow_browser_launch` documents. */
const PROXY_SCHEMES = new Set(["http:", "https:", "socks5:", "socks5h:"]);

/** Longest proxy_url this door carries. */
const PROXY_MAX_CHARS = 512;

/** Bounds on the two docker calls (a compose recreate may rebuild an image). */
const RESTART_TIMEOUT_MS = 30_000;
const RECREATE_TIMEOUT_MS = 90_000;

/**
 * The validated form of a `proxy_url` body field, or null when it is not one.
 *
 * `""` clears the proxy. Otherwise an absolute URL with one of the browser's
 * schemes, a host, an explicit port, no userinfo, no path beyond "/", no query
 * or fragment, and no whitespace or control character.
 * @param {unknown} value
 * @returns {string|null}
 */
export function proxyUrlValue(value) {
  if (typeof value !== "string" || value.length > PROXY_MAX_CHARS) return null;
  if (value === "") return "";
  // Refuse before the parser can normalise anything away (a space, a tab, a NUL).
  if (/[\u0000-\u0020\u007f]/.test(value)) return null;
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (!PROXY_SCHEMES.has(url.protocol)) return null;
  if (url.username !== "" || url.password !== "") return null;
  if (url.hostname === "") return null;
  if (url.port === "") return null;
  const port = Number(url.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  if (url.pathname !== "" && url.pathname !== "/") return null;
  if (url.search !== "" || url.hash !== "") return null;
  return value;
}

/**
 * This instance's browser container name, read from the installed bundle's .env
 * (the same file the browser server reads), or null when the file names one that
 * docker would not accept as a plain container name.
 * @param {string} crowHome
 * @returns {string|null}
 */
export function browserContainerName(crowHome) {
  let name = DEFAULT_CONTAINER_NAME;
  try {
    const values = parseEnvText(readFileSync(join(crowHome, "bundles", "browser", ".env"), "utf8"));
    const named = values.CROW_BROWSER_CONTAINER_NAME;
    if (typeof named === "string" && named.trim() !== "") name = named.trim();
  } catch {
    // No .env (a fresh install, or one never written): the default name.
  }
  return CONTAINER_NAME_RE.test(name) ? name : null;
}

/** A path a compose run may use as CROW_HOME: symlinks resolved when possible. */
function canonicalHome(crowHome) {
  try {
    return realpathSync(crowHome);
  } catch {
    return resolve(crowHome);
  }
}

/**
 * The environment a compose recreate runs with: the gateway's own PATH, HOME and
 * LANG, this instance's canonical home, the validated proxy, and the two ids that name
 * the GATEWAY's uid/gid — the browser's compose runs its CDP relay as that uid, and an
 * empty value there stops the container. Nothing else of the gateway's environment is
 * inherited by the docker call.
 * @param {string} crowHome
 * @param {string|undefined} proxy - undefined when the request named none
 */
function composeEnv(crowHome, proxy) {
  const env = {};
  for (const key of ["PATH", "HOME", "LANG"]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  env.CROW_HOME = canonicalHome(crowHome);
  Object.assign(env, composeIdsEnv()); // CROW_GATEWAY_UID / CROW_GATEWAY_GID, from this process
  if (proxy !== undefined) env.CROW_BROWSER_PROXY = proxy;
  return env;
}

/**
 * The validated form of a `host` body field, or null when it is not a name.
 *
 * A DNS name only: every label is letters, digits and inner hyphens, at most 63
 * characters, and the whole name is at most 253. An address literal is refused
 * outright — the browser's gate classifies literals itself, so no lookup is ever
 * needed for one — and a port, a scheme, a trailing dot, a bracket, a space or a
 * percent escape never matches a label.
 * @param {unknown} value
 * @returns {string|null}
 */
export function hostNameValue(value) {
  if (typeof value !== "string" || value === "" || value.length > HOST_MAX_CHARS) return null;
  if (isIP(value) !== 0) return null;
  for (const label of value.split(".")) {
    if (label.length === 0 || label.length > LABEL_MAX_CHARS) return null;
    if (!LABEL_RE.test(label)) return null;
  }
  return value;
}

/**
 * The string addresses of a resolver's answer, deduped and capped. Anything the
 * resolver says that is not a non-empty string is dropped: the gate classifies
 * addresses, and a shape it cannot read is not one it should be handed.
 * @param {unknown} answers
 * @returns {string[]}
 */
export function addressList(answers) {
  const out = [];
  const seen = new Set();
  for (const answer of Array.isArray(answers) ? answers : []) {
    const address = typeof answer === "string"
      ? answer
      : (answer && typeof answer === "object" ? answer.address : null);
    if (typeof address !== "string" || address === "" || seen.has(address)) continue;
    seen.add(address);
    out.push(address);
    if (out.length >= MAX_ADDRESSES) break;
  }
  return out;
}

/** What a lookup-style resolver is handed: every answer, in resolver order. */
const LOOKUP_OPTIONS = Object.freeze({ all: true, verbatim: true });

/**
 * The door's default resolver: c-ares, on its own sockets, never getaddrinfo.
 *
 * `dns.lookup` runs getaddrinfo on a libuv threadpool thread, and the pool has
 * four of them (the gateway never raises UV_THREADPOOL_SIZE). A name whose
 * nameserver never answers holds that thread until the system resolver gives up
 * — often 10 to 30 s — long after this door has answered its own timeout, and
 * every async fs, zlib and crypto call in the gateway queues behind it. So the
 * default asks a `Resolver` (c-ares, off the pool) with a query timeout and one
 * try, and both families at once; a family that fails is simply no answers for
 * that family. The union is deduped and capped as the door always did.
 *
 * Losing /etc/hosts is fine: a name that only lives there is a local name, and
 * the add-on's own gate refuses those anyway.
 *
 * @param {object} [o]
 * @param {number} [o.timeoutMs] - one query's c-ares timeout
 * @param {number} [o.tries] - how many times c-ares tries
 * @param {new (options: object) => object} [o.Resolver] - tests inject one
 * @returns {(host: string) => Promise<string[]>}
 */
export function createDnsResolver({
  timeoutMs = RESOLVE_QUERY_TIMEOUT_MS,
  tries = 1,
  Resolver = dnsPromises.Resolver,
} = {}) {
  return async function doorResolver(host) {
    const resolver = new Resolver({ timeout: timeoutMs, tries });
    // Both families are asked at once; a family that throws or rejects is no
    // answers for that family, never an error for the name.
    const attempt = (fn) => {
      try {
        return Promise.resolve(fn()).catch(() => []);
      } catch {
        return Promise.resolve([]);
      }
    };
    try {
      const [v4, v6] = await Promise.all([
        attempt(() => resolver.resolve4(host)),
        attempt(() => resolver.resolve6(host)),
      ]);
      return addressList([...(Array.isArray(v4) ? v4 : []), ...(Array.isArray(v6) ? v6 : [])]);
    } finally {
      try { if (typeof resolver.cancel === "function") resolver.cancel(); } catch { /* nothing to release */ }
    }
  };
}

/**
 * One lookup, bounded, with the underlying resolution's own settle signal.
 *
 * `addresses` settles at the timeout (with no answers) or when the resolver
 * answers — whichever comes first. `done` settles ONLY when the resolver itself
 * settles, which is what frees the door's in-flight slot: a lookup that never
 * answers may keep answering callers with `[]`, but it must not let a new
 * lookup in while the resolver behind it is still running.
 * @param {Function} lookupFn
 * @param {string} host
 * @param {number} timeoutMs
 * @returns {{ addresses: Promise<string[]>, done: Promise<void> }}
 */
export function boundedLookup(lookupFn, host, timeoutMs = RESOLVE_TIMEOUT_MS) {
  let releaseDone;
  const done = new Promise((resolveDone) => { releaseDone = resolveDone; });
  const addresses = new Promise((settle) => {
    let answered = false;
    const finish = (value) => {
      if (answered) return;
      answered = true;
      clearTimeout(timer);
      settle(value);
    };
    // The resolver's own settle handler, not the timer: this is the one place a
    // slot is freed.
    const settleUnderlying = (value) => {
      finish(value);
      releaseDone();
    };
    const timer = setTimeout(() => finish([]), timeoutMs);
    if (typeof timer.unref === "function") timer.unref();
    if (typeof lookupFn !== "function") {
      settleUnderlying([]);
      return;
    }
    let pending;
    try {
      pending = lookupFn(host, LOOKUP_OPTIONS);
    } catch {
      settleUnderlying([]);
      return;
    }
    Promise.resolve(pending).then(
      (answers) => settleUnderlying(addressList(answers)),
      () => settleUnderlying([]),
    );
  });
  return { addresses, done };
}

/**
 * One lookup, bounded: whatever the resolver answers, in time, as string
 * addresses. A rejection, a hang or a throw is an empty answer — the gate then
 * refuses the name, exactly as it does when a lookup fails today. A timer is
 * unref'd, so a hung lookup never holds the process open.
 * @param {Function} lookupFn
 * @param {string} host
 * @param {number} timeoutMs
 * @returns {Promise<string[]>}
 */
export function lookupWithin(lookupFn, host, timeoutMs = RESOLVE_TIMEOUT_MS) {
  return boundedLookup(lookupFn, host, timeoutMs).addresses;
}

/**
 * @param {object} [o]
 * @param {string} [o.crowHome] - this instance's Crow home (default: the gateway's)
 * @param {Function} [o.runner] - `(file, args, options) => Promise`; tests inject one
 * @param {Function} [o.json] - the JSON body parser (a 4 KB cap by default)
 * @param {Function} [o.lookup] - `(host, options) => Promise`; the resolver the
 *   resolve door asks (default: `createDnsResolver()`, c-ares — never
 *   getaddrinfo); tests inject one
 * @param {number} [o.lookupTimeoutMs] - how long one lookup may take
 */
export function addonDoorsRouter({
  crowHome = null,
  runner = null,
  json = null,
  lookup = null,
  lookupTimeoutMs = RESOLVE_TIMEOUT_MS,
} = {}) {
  const run = typeof runner === "function" ? runner : promisify(execFile);
  const parseJson = typeof json === "function" ? json : express.json({ limit: "4kb" });
  const home = typeof crowHome === "string" && crowHome !== "" ? crowHome : null;
  const resolveHost = typeof lookup === "function" ? lookup : createDnsResolver();
  const router = Router();
  // One docker call at a time: a second request while one runs is told so, and
  // never reaches docker (a compose recreate and a restart racing each other is
  // the way a container is left half-built).
  let busy = false;

  router.post(BROWSER_CONTAINER_PATH, parseJson, async (req, res) => {
    const fail = (status, error) => {
      if (!res.headersSent) res.status(status).json({ ok: false, error });
    };

    // 1. Only a socket the add-on relay opened.
    let marked = false;
    try { marked = isAddonRelayAddr(req.socket?.remoteAddress) === true; } catch { marked = false; }
    if (!marked) return fail(403, "not an add-on door caller");

    // 2. Only this spawn's browser door token, for this door.
    const auth = String(req.headers.authorization || "");
    let doorOk = false;
    try {
      doorOk = validateAddonDoorToken(auth.startsWith("Bearer ") ? auth.slice(7) : "", "browser", "POST", BROWSER_CONTAINER_PATH) === true;
    } catch { doorOk = false; }
    if (!doorOk) return fail(401, "unauthorized");

    // 3. The request: two words, and a proxy only where one can be applied.
    const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : null;
    if (!body) return fail(400, "bad_request");
    const action = body.action;
    if (action !== "restart" && action !== "recreate") return fail(400, "bad_request");
    let proxy;
    if (Object.hasOwn(body, "proxy_url")) {
      if (action !== "recreate") return fail(400, "bad_request");
      const value = proxyUrlValue(body.proxy_url);
      if (value === null) return fail(400, "bad_request");
      proxy = value;
    }

    // 4. This instance's container, from its own bundle .env — never the request.
    const base = home || resolveCrowHome();
    const container = browserContainerName(base);
    if (!container) return fail(500, "browser container name is invalid");

    // 5. The fixed docker calls, one at a time.
    if (busy) return fail(429, "busy");
    busy = true;
    try {
      if (action === "restart") {
        await run("docker", ["restart", container], { timeout: RESTART_TIMEOUT_MS });
      } else {
        await run(
          "docker",
          ["compose", "-f", join(base, "bundles", "browser", "docker-compose.yml"), "up", "-d", "--force-recreate"],
          { timeout: RECREATE_TIMEOUT_MS, cwd: join(base, "bundles", "browser"), env: composeEnv(base, proxy) },
        );
      }
    } catch {
      return fail(502, "docker failed");
    } finally {
      busy = false;
    }
    return res.json({ ok: true });
  });

  // The resolve door's own window: a count that resets a minute after it opened.
  let windowStart = 0;
  let windowCount = 0;
  // Lookups in flight at once, per process (shared by every caller of this router).
  let inFlight = 0;

  router.post(BROWSER_RESOLVE_PATH, parseJson, async (req, res) => {
    const fail = (status, error) => {
      if (!res.headersSent) res.status(status).json({ ok: false, error });
    };

    // 1. Only a socket the add-on relay opened.
    let marked = false;
    try { marked = isAddonRelayAddr(req.socket?.remoteAddress) === true; } catch { marked = false; }
    if (!marked) return fail(403, "not an add-on door caller");

    // 2. Only this spawn's browser door token, for THIS door (method and path).
    const auth = String(req.headers.authorization || "");
    let doorOk = false;
    try {
      doorOk = validateAddonDoorToken(auth.startsWith("Bearer ") ? auth.slice(7) : "", "browser", "POST", BROWSER_RESOLVE_PATH) === true;
    } catch { doorOk = false; }
    if (!doorOk) return fail(401, "unauthorized");

    // 3. The request: one host name, and nothing but a host name.
    const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : null;
    if (!body) return fail(400, "bad_request");
    const host = hostNameValue(body.host);
    if (!host) return fail(400, "bad_request");

    // 4. The caps: in flight, and a minute's worth.
    const now = Date.now();
    if (now - windowStart >= RESOLVE_WINDOW_MS) {
      windowStart = now;
      windowCount = 0;
    }
    if (inFlight >= RESOLVE_MAX_INFLIGHT || windowCount >= RESOLVE_PER_MINUTE) return fail(429, "busy");
    inFlight += 1;
    windowCount += 1;
    // The slot belongs to the RESOLVER, not to this answer: it is freed in the
    // underlying resolution's own settle handler (`done`), so a lookup that is
    // still running when its backstop fires keeps the door at its cap until the
    // resolver really stops.
    const call = boundedLookup(resolveHost, host, lookupTimeoutMs);
    call.done.then(() => { inFlight -= 1; }, () => { inFlight -= 1; });
    let addresses;
    try {
      addresses = await call.addresses;
    } catch {
      addresses = [];
    }

    // 5. The raw answers, judged by the add-on's own gate — never here.
    return res.json({ addresses });
  });

  return router;
}