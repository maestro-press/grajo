/**
 * CROW_NOSTR_RELAYS — an operator allowlist of the Nostr relays this instance
 * may dial. Import-free (no repo imports, no package imports) so the gateway,
 * the sharing server and the pi-bots host can all use the same rules.
 *
 * Unset (or empty/whitespace) means "no allowlist": every existing default and
 * relay_config row applies, exactly as before this file existed.
 *
 * When the variable IS set it REPLACES the relay set rather than intersecting
 * with it: the instance dials exactly those relays, never `DEFAULT_RELAYS`,
 * never a relay_config row, never a relay named in an invite or a contact row.
 *
 * FAIL CLOSED: one invalid entry makes the whole value invalid. The list then
 * reads as `[]` (dial nothing), so a typo cannot quietly fall back to the public
 * defaults. `resolveRelayAllowlist` logs one fixed line per process for that.
 *
 * Entry rules: `wss:` only — plus `ws:` when the host is loopback (127.0.0.0/8,
 * ::1, localhost) — no credentials, no query, no fragment. Normalized with
 * `new URL(...).href`, a bare host losing its trailing `/`, deduped
 * case-insensitively (first occurrence wins).
 */

/** @typedef {null | string[]} RelayAllowlist */

const ENV_KEY = "CROW_NOSTR_RELAYS";

const INVALID_LINE = "[nostr] CROW_NOSTR_RELAYS is invalid; no relays will be dialled";
const ROWS_IGNORED_LINE = "[nostr] relay_config rows ignored: CROW_NOSTR_RELAYS is set";

let invalidLogged = false;
let rowsIgnoredLogged = false;

/** Loopback host check for the `ws:` exception (URL gives us "[::1]" for IPv6). */
function isLoopbackHost(hostname) {
  const host = String(hostname || "").toLowerCase();
  if (host === "localhost") return true;
  if (host === "::1" || host === "[::1]") return true;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

/**
 * Normalize one entry, or null when it is not a relay URL we can dial.
 * @param {string} value
 * @returns {string | null}
 */
export function normalizeRelayUrl(value) {
  const text = String(value ?? "").trim();
  if (!text) return null;
  // Literal query/fragment markers. The parsed getters read "" for an EMPTY
  // `?`/`#`, so the raw text is the honest check here.
  if (text.includes("?") || text.includes("#")) return null;
  let url;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  const secure = url.protocol === "wss:";
  const loopbackWs = url.protocol === "ws:" && isLoopbackHost(url.hostname);
  if (!secure && !loopbackWs) return null;
  if (url.username || url.password) return null;
  if (url.search || url.hash) return null;
  if (!url.hostname) return null;
  const href = url.href;
  // `new URL("wss://host")` serializes as "wss://host/"; the allowlist keeps a
  // bare origin bare so comparisons and logs stay stable.
  return url.pathname === "/" && href.endsWith("/") ? href.slice(0, -1) : href;
}

/**
 * Parse CROW_NOSTR_RELAYS.
 * @param {Record<string, string | undefined>} [env]
 * @returns {RelayAllowlist} null = no allowlist; [] = invalid (dial nothing)
 */
export function parseRelayAllowlist(env = process.env) {
  const raw = env ? env[ENV_KEY] : undefined;
  if (typeof raw !== "string") return null;
  const entries = raw.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
  if (entries.length === 0) return null;

  const out = [];
  const seen = new Set();
  for (const entry of entries) {
    const normalized = normalizeRelayUrl(entry);
    if (!normalized) return []; // fail closed: one bad entry voids the value
    const key = normalized.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(normalized);
  }
  return out;
}

/**
 * parseRelayAllowlist plus the one fixed log line when the value is invalid.
 * Every dial path calls this, so the message is emitted once per process.
 * @param {Record<string, string | undefined>} [env]
 * @returns {RelayAllowlist}
 */
export function resolveRelayAllowlist(env = process.env) {
  const allow = parseRelayAllowlist(env);
  if (Array.isArray(allow) && allow.length === 0 && !invalidLogged) {
    invalidLogged = true;
    console.warn(INVALID_LINE);
  }
  return allow;
}

/**
 * The relay URLs a dial site may use. With no allowlist the caller's list is
 * returned untouched (byte-identical behaviour); with one, the allowlist
 * REPLACES it — order and membership come from the allowlist alone.
 * @param {string[]} urls
 * @param {RelayAllowlist} allow
 * @returns {string[]}
 */
export function filterToAllowlist(urls, allow) {
  if (allow === null || allow === undefined) return urls;
  if (!Array.isArray(allow)) return [];
  return [...allow];
}

/**
 * Is a single relay URL allowed? Used by sites that handle one URL at a time
 * (a relay already in a map, a URL from a row, an invite hint). Normalized
 * comparison; with no allowlist everything is allowed.
 * @param {string} url
 * @param {RelayAllowlist} allow
 * @returns {boolean}
 */
export function relayAllowed(url, allow) {
  if (allow === null || allow === undefined) return true;
  if (!Array.isArray(allow)) return false;
  const normalized = normalizeRelayUrl(url);
  if (!normalized) return false;
  const key = normalized.toLowerCase();
  return allow.some((entry) => String(entry).toLowerCase() === key);
}

/**
 * One fixed line, once per process, when relay_config rows exist while the
 * allowlist is set (they are ignored, not merged).
 */
export function noteRelayRowsIgnored() {
  if (rowsIgnoredLogged) return;
  rowsIgnoredLogged = true;
  console.log(ROWS_IGNORED_LINE);
}

/** Test seam: forget the once-per-process notice flags. */
export function _resetRelayAllowlistNotices() {
  invalidLogged = false;
  rowsIgnoredLogged = false;
}

export { ENV_KEY as RELAY_ALLOWLIST_ENV_KEY, INVALID_LINE as RELAY_ALLOWLIST_INVALID_LINE, ROWS_IGNORED_LINE as RELAY_ALLOWLIST_ROWS_IGNORED_LINE };