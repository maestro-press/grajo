/**
 * "Check" for the owner's public report origin: does this address reach ONLY the public-link listener,
 * and nothing of this gateway?
 *
 * THE PROBE IS NOT A SCANNER (rev 4.1 B2). The route that calls this takes no URL: the caller passes the
 * origin in the save form being submitted or the one stored in the owner file, and nothing else. Only
 * https is accepted, under `exactHttpsOrigin`'s rules (no path, no query, no credentials), and this
 * module never returns a status line, a header or a body to the caller: the answer is ONE code from
 * `CHECK_CODES`, and the page/CLI shows the one approved sentence for it. That is what keeps the button
 * from becoming an internal-port and banner scanner.
 *
 * THREE FIXED GETs, ALL THREE MUST BE THE LISTENER'S SANDBOXED 404 (rev 4.1 B4):
 *   <origin>/r/<43 x "A">   a token-shaped path: the listener's own "this link doesn't open a report" page
 *   <origin>/               the front's root, which must not be anything of Crow's
 *   <origin>/dashboard      the dashboard's path, which must not answer at all
 * The listener sends one fixed header set on every response (scripts/artifact-public/server.mjs
 * `fixedHeaders`): its `sandbox` CSP — the value pinned in `servers/shared/artifact-public-csp.js` —
 * `X-Robots-Tag: noindex`, `no-store` and `no-referrer`. A 200, a redirect, a login page, or a 404 whose
 * CSP is not EXACTLY that value is `not_listener` (lane B's F2): Crow's own artifact origin also answers a
 * sandboxed+noindex 404, and a substring test (`/sandbox/i`) accepted it as the listener. A front mapped
 * at `/` of the gateway would publish the dashboard, and this is the one place that can say so before the
 * owner points mail at it.
 *
 * NO REDIRECTS, NO CREDENTIALS, 5 s EACH, NO BODY KEPT. The host is resolved ONCE
 * (`pinnedTargetOf`, self-target.js) and the socket is pinned to the judged address (`pinnedLookup`): a
 * DNS answer that changes between the judgement and the connect cannot move the probe. An OWN-HOST name
 * (at least one answer is this box, so every answer is kept and judged here) that carries a link-local,
 * cloud-metadata or otherwise refused answer makes the whole Check `forbidden_target`, and NOTHING is
 * dialled (lane B's F1). A name off this box is not the same case: `pinnedTargetOf` DROPS a refused answer
 * there and pins the rest, so a forbidden answer beside a public one is dropped and never dialled, and the
 * Check goes on with the vetted set. `safeRequest`'s `allowAddressFn` accepts only the exact addresses
 * that were judged here — it is never `() => true`, which would have let a name that answered with
 * `[127.0.0.1, 169.254.169.254]` reach the metadata endpoint through the own-host verdict. Own-host stays
 * allowed for these three fixed paths — a same-host Caddy in front of the listener is a normal install —
 * and `safeRequest` runs with `agent: false`, so no environment proxy is used either.
 *
 * RATE LIMITED: 6 checks a minute per owner session (the page's own budget; the CLI takes the same limiter
 * under its own key). The counter lives in THIS process, so a CLI run starts from zero every time: there is
 * deliberately no cross-process or on-disk state for it, and a separate `check` run is never refused.
 * Every check writes one line naming the origin's HOST and the outcome, never the full address and never a
 * token.
 *
 * `checkPublicLinkOrigin` is the ONE function: the settings block and `scripts/cli/reports-public-origin.mjs
 * check` both call it. Its `deps` are a test seam (`setPublicLinkCheckDeps`) — the resolver and the
 * request are small functions, so a test never needs a real certificate.
 */
import { isIP } from "node:net";
import { pinnedLookup, pinnedTargetOf } from "../models/self-target.js";
import { addressRefused, safeRequest } from "../models/safe-upstream.js";
import { exactHttpsOrigin } from "../../shared/reports-link-files.js";
import { PUBLIC_LISTENER_CSP } from "../../shared/artifact-public-csp.js";

/** The one answer a check gives. Every value has exactly one approved sentence (the strings module). */
export const CHECK_CODES = Object.freeze({
  ok: "ok",
  notListener: "not_listener",
  timeout: "timeout",
  tlsError: "tls_error",
  refused: "refused",
  forbiddenTarget: "forbidden_target",
  tooMany: "too_many",
  /** Not an outcome of a probe: the caller gave no address, or not an exact https origin. The page shows
   * its "bad address" line for this, the CLI its EN refusal, and NOTHING is probed. */
  invalid: "invalid_address",
});
const VALUES = new Set(Object.values(CHECK_CODES));

/** The fixed GET paths, in the order they are tried. The token is 43 `A`s: a shape, never a real token. */
export const PUBLIC_LINK_CHECK_PATHS = Object.freeze([`/r/${"A".repeat(43)}`, "/", "/dashboard"]);

/** 5 s per probe. */
export const PUBLIC_LINK_CHECK_TIMEOUT_MS = 5_000;
/** 6 checks a minute, per owner session (or per CLI process: the counter is in memory only). */
export const PUBLIC_LINK_CHECK_LIMIT = 6;
export const PUBLIC_LINK_CHECK_WINDOW_MS = 60_000;

/** TLS failures arrive as socket codes with these prefixes (the mail adapter's list, same reason). */
const TLS_CODE_RE = /^(?:ERR_TLS_|ERR_SSL_|CERT_|DEPTH_ZERO|UNABLE_TO_VERIFY|SELF_SIGNED|EPROTO)/;
const TIMEOUT_CODES = new Set(["TIMEOUT", "ETIMEOUT", "ETIMEDOUT", "ESOCKETTIMEDOUT", "Timeout", "TimeoutError"]);

/**
 * The listener's sandboxed 404: status 404 AND its CSP EQUAL to the listener's own value
 * (`PUBLIC_LISTENER_CSP`, trimmed) AND `X-Robots-Tag: noindex`. Equality, not a substring: Crow's artifact
 * origin answers a sandboxed, noindex 404 too, and only the listener's exact header set may pass.
 * @param {{status?: number, headers?: Record<string, string|string[]|undefined>}|null} response
 */
export function isListenerNotFound(response) {
  if (!response || Number(response.status) !== 404) return false;
  const headers = response.headers || {};
  const header = (name) => {
    const value = headers[name] ?? headers[name.toLowerCase()];
    return Array.isArray(value) ? value.join(",") : String(value ?? "");
  };
  return header("content-security-policy").trim() === PUBLIC_LISTENER_CSP && /noindex/i.test(header("x-robots-tag"));
}

/**
 * Is ONE resolver answer an address no probe may dial?
 *
 * The same judgement a single address gets everywhere else (`addressRefused`, mode "other" with no port:
 * link-local — IPv4 `169.254/16` and IPv6 `fe80::/10` — cloud metadata, unspecified, multicast, plus an
 * IPv4 embedded in an IPv6 address), so a name cannot smuggle a metadata endpoint past the own-host
 * verdict by answering with it beside a loopback address (lane B's F1).
 */
export function forbiddenAnswer(address) {
  const value = String(address ?? "").replace(/^\[|\]$/g, "");
  if (!value) return true;
  return addressRefused(value, { mode: "other" });
}

/**
 * One thrown probe failure as its outcome code. `FORBIDDEN_TARGET` and `BAD_URL` come from `safeRequest`
 * itself; a TLS/SSL/certificate code is `tls_error`; a timeout is `timeout`; everything else (refused,
 * reset, unreachable, no address) is `refused`.
 */
export function classifyCheckError(err) {
  const code = String((err && err.code) || "");
  const name = String((err && err.name) || "");
  if (code === "FORBIDDEN_TARGET") return CHECK_CODES.forbiddenTarget;
  if (code === "BAD_URL") return CHECK_CODES.invalid;
  if (TIMEOUT_CODES.has(code) || TIMEOUT_CODES.has(name)) return CHECK_CODES.timeout;
  if (TLS_CODE_RE.test(code)) return CHECK_CODES.tlsError;
  return CHECK_CODES.refused;
}

/* ------------------------------------------------------------------------- the rate limit */

const checkSlots = new Map();
let checkBucket = null;

/**
 * Take one check slot for `key` in the current minute. False means the caller is over the budget (the page
 * shows "too many checks"). The map is pruned whenever the minute turns, so it stays bounded.
 */
export function takeCheckSlot(key, now = Date.now()) {
  const bucket = Math.floor(now / PUBLIC_LINK_CHECK_WINDOW_MS);
  if (bucket !== checkBucket) {
    checkBucket = bucket;
    checkSlots.clear();
  }
  const used = checkSlots.get(key) || 0;
  if (used >= PUBLIC_LINK_CHECK_LIMIT) return false;
  checkSlots.set(key, used + 1);
  return true;
}

/** Test seam: forget every counted check. */
export function resetCheckRateLimits() {
  checkSlots.clear();
  checkBucket = null;
}

/* --------------------------------------------------------------------------- the probes */

/** The headers a probe sends: none of the caller's, no credential, no cookie. */
const PROBE_HEADERS = Object.freeze({ accept: "text/html", "user-agent": "Crow report-link check" });

/**
 * The default ONE request: `safeRequest` with the pinned lookup, no redirects, no credentials, 5 s.
 *
 * `allowAddressFn` is NOT `() => true`: it accepts exactly the addresses the caller judged
 * (`forbiddenAnswer`), so a lookup answer nobody judged is still refused by the class rules — the seam
 * that lets an own-host verdict dial is the seam that decides which address it may dial.
 */
async function defaultRequest(url, { lookupFn, allowAddressFn } = {}) {
  const response = await safeRequest(url, {
    method: "GET",
    headers: PROBE_HEADERS,
    mode: "other",
    timeoutMs: PUBLIC_LINK_CHECK_TIMEOUT_MS,
    // The address was judged before this call (own-host is legitimate for these three fixed paths; a
    // forbidden answer on an own-host name made the whole Check `forbidden_target`, and a forbidden answer
    // on any other name was dropped from this list before it was built). `safeRequest` still refuses a
    // forbidden literal itself, whatever this answers.
    allowAddressFn: typeof allowAddressFn === "function" ? allowAddressFn : () => false,
    ...(lookupFn ? { lookupFn } : {}),
  });
  // NO BODY IS KEPT: the status and the headers decide, and the stream is dropped. The error listener is
  // there because destroying a socket a server was still writing on can surface a reset, and this probe
  // must never throw after it has its answer.
  try {
    response.stream?.on?.("error", () => {});
    response.stream?.destroy?.();
  } catch { /* already gone */ }
  return { status: response.status, headers: response.headers };
}

/** The default resolver: `pinnedTargetOf` once, for the origin (no path, no query). */
async function defaultPinned(origin, { lookupFn } = {}) {
  return pinnedTargetOf(origin, lookupFn ? { lookupFn } : {});
}

/** The live dependencies; a test replaces them through `setPublicLinkCheckDeps`. */
let deps = Object.freeze({ request: defaultRequest, pinned: defaultPinned, log: (line) => console.warn(line) });

/**
 * Replace part of the probe's dependencies (a test seam). `{ request, pinned, lookupFn, log }`; anything
 * not given keeps its default. A `request(url, { lookupFn, allowAddressFn })` stub may ignore the second
 * argument, like a front that dials whatever it is told. `resetPublicLinkCheckDeps()` puts every default
 * back.
 */
export function setPublicLinkCheckDeps(overrides = {}) {
  deps = Object.freeze({ ...deps, ...overrides });
}

export function resetPublicLinkCheckDeps() {
  deps = Object.freeze({ request: defaultRequest, pinned: defaultPinned, log: (line) => console.warn(line) });
}

/** The lookup a probe uses for a judged target: the ONE judged address, never a second resolution. */
function lookupFor(verdict) {
  if (verdict.own) {
    const answers = Array.isArray(verdict.dialAnswers) && verdict.dialAnswers.length
      ? verdict.dialAnswers
      : (verdict.dial ? [verdict.dial] : []);
    return answers.length ? pinnedLookup({ addresses: answers }) : null;
  }
  if (verdict.pinned) return pinnedLookup(verdict.pinned);
  return null; // an IP literal rides the URL itself
}

/**
 * EVERY address a verdict says a socket may open to, in the order it would be tried.
 *
 * An own-host name: EVERY resolver answer (`dialAnswers`, which is why F1 mattered — `pinnedTargetOf`
 * keeps them all when the host is this box). A judged name: the whole vetted set the pin carries (an
 * answer `pinnedTargetOf` already dropped for its address class never reaches here, and was never
 * dialable anyway). An IP literal: the literal itself (nothing resolves it, the URL carries it). This is
 * the list `forbiddenAnswer` judges and the list `allowAddressFn` then accepts — the two are the same list
 * on purpose.
 */
function judgedAddresses(verdict, origin) {
  const listed = Array.isArray(verdict?.dialAnswers) && verdict.dialAnswers.length
    ? verdict.dialAnswers
    : (Array.isArray(verdict?.pinned?.addresses) && verdict.pinned.addresses.length
      ? verdict.pinned.addresses
      : (verdict?.dial ? [verdict.dial] : []));
  if (listed.length) {
    return listed
      .filter((a) => a && typeof a.address === "string" && a.address)
      .map((a) => ({ address: a.address, family: a.family ?? isIP(a.address) }));
  }
  let host = "";
  try { host = new URL(origin).hostname.replace(/^\[|\]$/g, ""); } catch { host = ""; }
  return isIP(host) ? [{ address: host, family: isIP(host) }] : [];
}

/**
 * Probe one path and answer its outcome code.
 * @returns {Promise<"ok"|"not_listener"|"timeout"|"tls_error"|"refused"|"forbidden_target">}
 */
async function probePath(url, { lookupFn, allowed } = {}) {
  const allowAddressFn = (hostname, address) => allowed.has(String(address ?? "").replace(/^\[|\]$/g, ""));
  try {
    const response = await deps.request(url, { lookupFn, allowAddressFn });
    return isListenerNotFound(response) ? CHECK_CODES.ok : CHECK_CODES.notListener;
  } catch (err) {
    return classifyCheckError(err);
  }
}

/** The origin's host for the one log line (never the whole address, never a token). */
function hostOf(origin) {
  try { return new URL(origin).hostname || "-"; } catch { return "-"; }
}

/**
 * Check one origin. One code in, one code out; the caller shows the approved sentence.
 *
 * @param {string} rawOrigin the address in the save form, or the stored owner-file value
 * @param {{log?: (line: string) => void}} [opts]
 * @returns {Promise<string>} one `CHECK_CODES` value
 */
export async function checkPublicLinkOrigin(rawOrigin, { log } = {}) {
  const origin = exactHttpsOrigin(typeof rawOrigin === "string" ? rawOrigin.trim() : rawOrigin);
  if (!origin) return CHECK_CODES.invalid;

  let verdict;
  try {
    verdict = await deps.pinned(origin, { lookupFn: deps.lookupFn });
  } catch {
    verdict = { unresolved: true };
  }
  const say = (code) => {
    const write = log || deps.log;
    try { write?.(`[reports] public link check ${hostOf(origin)}: ${code}`); } catch { /* a logger that throws changes nothing */ }
    return code;
  };
  if (verdict && verdict.forbidden) return say(CHECK_CODES.forbiddenTarget);
  // A name nobody answers for: the probe has no address to dial, which is the same answer as a front
  // that refuses the connection.
  if (verdict && verdict.unresolved) return say(CHECK_CODES.refused);

  // Every entry of this list is judged BEFORE any request. For an OWN-HOST name the list is EVERY answer,
  // so one link-local or metadata answer refuses the WHOLE Check and nothing is dialled at all (not even
  // the loopback answer beside it). For a name off this box `pinnedTargetOf` already dropped the refused
  // answers while building the pin, so a forbidden answer beside a public one was dropped, never dialled,
  // and this loop only ever sees the vetted set.
  const addresses = judgedAddresses(verdict, origin);
  if (addresses.some((a) => forbiddenAnswer(a.address))) return say(CHECK_CODES.forbiddenTarget);

  const lookupFn = verdict ? lookupFor(verdict) : null;
  const allowed = new Set(addresses.map((a) => a.address));
  for (const path of PUBLIC_LINK_CHECK_PATHS) {
    // An IP-literal target needs no lookup at all: the URL carries the judged address.
    const code = await probePath(`${origin}${path}`, { lookupFn: lookupFn || undefined, allowed });
    if (code !== CHECK_CODES.ok) return say(code);
  }
  return say(CHECK_CODES.ok);
}

/** Is this one of the codes a Check can answer? (The page maps unknown input to a refusal, never a sentence.) */
export function isCheckCode(value) {
  return VALUES.has(String(value));
}