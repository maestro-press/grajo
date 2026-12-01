/**
 * The private-address gate's name resolver for a WALLED browser add-on.
 *
 * A walled add-on runs under bwrap in its own network namespace, where the only
 * interface is `lo`. Its /etc/resolv.conf still names the host's stub resolver
 * (127.0.0.53), which does not exist inside that namespace, so `dns.lookup` fails
 * for every name and the gate in private-address.js fails closed ("host did not
 * resolve") — every named site refused, example.com included.
 *
 * So a walled spawn asks the gateway to look the name up:
 *
 *   POST /api/addon-doors/browser/resolve   { "host": "<name>" }
 *     -> { "addresses": ["<addr>", ...] }   (200 with [] when it does not resolve)
 *
 * That door is in the browser's own door set (servers/shared/addon-doors.js), so
 * the same relay, base URL, token file and bearer header the container door uses
 * carry this call too — the token is the one value the relay lets through to
 * exactly this path. The gateway hands back the raw answers; THIS side stays the
 * judge of public vs private, exactly as it is today.
 *
 * Walled is detected the way the add-on already knows it: the spawn writes a
 * door token file and names it in CROW_ADDON_DOOR_TOKEN_FILE (scripts/
 * addon-sandbox/spawn.mjs). With no such file the add-on is unwalled, reaches the
 * network itself, and keeps the local `dns.promises.lookup` private-address.js has
 * always used — this module then contributes nothing at all.
 *
 * Anything that goes wrong on the way (no token file, an unreadable token, a
 * network error, a non-200, a body that is not the documented shape) answers with
 * no addresses, so the caller fails closed exactly as it does today.
 */
import { readFileSync } from "node:fs";

/** The gateway's door for a walled spawn's name lookups. */
export const BROWSER_RESOLVE_DOOR = "/api/addon-doors/browser/resolve";
/** How long one door call may take (the gateway gives the lookup itself 5 s). */
const DOOR_TIMEOUT_MS = 6_000;
/** How many addresses one answer may carry onward. */
const MAX_ADDRESSES = 32;

/**
 * The door token file this spawn was given, or null when it reaches the network
 * directly (not walled).
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string|null}
 */
export function doorTokenFile(env = process.env) {
  const file = env && env.CROW_ADDON_DOOR_TOKEN_FILE;
  return typeof file === "string" && file !== "" ? file : null;
}

/**
 * The gateway's base URL from inside the wall: the relay's loopback port, the
 * same one the container door calls.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function doorBaseUrl(env = process.env) {
  const port = (env && (env.PORT || env.CROW_GATEWAY_PORT)) || 3001;
  return `http://127.0.0.1:${port}`;
}

/**
 * A resolver `(host) => Promise<string[]>` that asks the gateway's door.
 *
 * Every dependency is injectable so a test never touches the network or a real
 * token file.
 * @param {object} [o]
 * @param {NodeJS.ProcessEnv} [o.env] - the spawn's environment
 * @param {Function} [o.fetchImpl] - the fetch used for the door call
 * @param {Function} [o.readToken] - `(file) => string`, the token file's reader
 * @param {string} [o.baseUrl] - the gateway's origin
 * @returns {(host: string) => Promise<string[]>}
 */
export function createDoorResolver({ env = process.env, fetchImpl = null, readToken = null, baseUrl = null } = {}) {
  const doFetch = typeof fetchImpl === "function" ? fetchImpl : fetch;
  const read = typeof readToken === "function" ? readToken : (file) => readFileSync(file, "utf8");
  const base = typeof baseUrl === "string" && baseUrl !== "" ? baseUrl : doorBaseUrl(env);
  return async function resolveThroughDoor(host) {
    const file = doorTokenFile(env);
    if (!file) return [];
    let token;
    try { token = String(read(file)).trim(); } catch { return []; }
    if (!token) return [];
    try {
      const r = await doFetch(base + BROWSER_RESOLVE_DOOR, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ host: String(host) }),
        signal: AbortSignal.timeout(DOOR_TIMEOUT_MS),
      });
      if (!r || r.ok !== true) return [];
      const body = await r.json();
      const answers = body && Array.isArray(body.addresses) ? body.addresses : [];
      const addresses = [];
      for (const answer of answers) {
        if (typeof answer !== "string" || answer === "") continue;
        addresses.push(answer);
        if (addresses.length >= MAX_ADDRESSES) break;
      }
      return addresses;
    } catch {
      // A door that cannot be reached is a lookup that failed: fail closed.
      return [];
    }
  };
}

/**
 * The options `checkUrl`, `installPrivateAddressGuard` and `guardedFetch` take for
 * the private-address rule: `{ resolve }` when this spawn is WALLED, and nothing
 * at all when it is not (so the module's own `dns.promises.lookup` stays in use).
 *
 * The gate's own name cache (private-address.js `resolveName`) covers this resolver
 * exactly as it covers the local one, so one page's sub-requests still resolve once.
 * @param {object} [o]
 * @param {NodeJS.ProcessEnv} [o.env] - the spawn's environment
 * @param {Function} [o.fetchImpl] - the fetch used for the door call
 * @param {Function} [o.readToken] - `(file) => string`, the token file's reader
 * @param {string} [o.baseUrl] - the gateway's origin
 * @returns {{resolve?: (host: string) => Promise<string[]>}}
 */
export function privateAddressResolveOptions({ env = process.env, baseUrl = null, ...rest } = {}) {
  if (!doorTokenFile(env)) return {};
  return { resolve: createDoorResolver({ env, baseUrl, ...rest }) };
}