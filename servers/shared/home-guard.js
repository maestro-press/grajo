/**
 * The HOME LOCATION copy guard — the seam between the code that WRITES a copy of a model's (or a
 * person's) text and the host that owns the address (design 23e §6, C1).
 *
 * WHO IS GIVEN A COPY: only the GATEWAY process. Every injection path is gateway-side (the dashboard
 * chat, voice, Perch), so no other process is handed the address to make a copy of — the thing this
 * seam protects is a copy the gateway itself is about to store or send, and what the owner types
 * into their own sessions is the owner's own words, not a Crow copy. An uncontained bot running as
 * the gateway's user can read `<CROW_HOME>/secrets/` for itself (Tier A), so this seam is not a
 * boundary against that: it keeps the address out of the copies Crow writes and the tool calls Crow
 * runs.
 *
 * WHY A SEAM AND NOT THE STORE ITSELF: the store (`servers/shared/home-location.js`) is HOST-ONLY —
 * `tests/bot-seed-import-guard.test.js` refuses any bot-reachable chain that imports it, because a
 * bot child that could import the reader could read the address out of the one directory no sandbox
 * binds. But the places that must redact a stored copy or refuse a tool call are, most of them,
 * exactly the bot-reachable servers: the memory server (`crow_store_memory`), the research server
 * (`crow_web_search`), the storage/sharing servers' audit writes, the notification builder the memory
 * server loads. They cannot import the store, so they ask this module instead, and the GATEWAY
 * installs the store's implementation into it at boot (`installHomeGuardSeam`, called from
 * `servers/gateway/index.js`).
 *
 * A process with no installed guard (a sandboxed stdio server, a bot's own spawn) holds no Crow copy
 * of the address, so it has nothing to redact or refuse; a copy from an earlier turn of the same
 * conversation is the only edge.
 *
 * THIS FILE IMPORTS NOTHING. It sits on a bot's load path, so it carries no key, no path and no
 * store: `installHomeGuard` holds two function references and the fixed refusal text, and nothing
 * else. Redaction is never cached here — the installed implementation reads the file fresh on every
 * call — so a read fault means no redaction and no refusal, consistent with the injection's
 * no-location line (design §4).
 *
 * FAILURE SHAPES: `redactHomeCopy` answers the text unchanged when no guard is installed or when the
 * installed reader faults (a display path never breaks over it), and `carriesHomeCopy` answers
 * `false` with no guard (nothing to protect in this process) but `true` when an INSTALLED guard
 * throws — a write that cannot be checked is refused rather than stored (fail closed).
 */

/** The model-facing refusal: the exact sentence design 23e §3/§6 fixes. Never reworded. */
export const HOME_LOCATION_REFUSAL = "the home location cannot be written or sent by a tool";

/** @type {Readonly<{redact: (text: string) => string, carries: (value: unknown) => boolean}>|null} */
let host = null;

/**
 * Install this process's implementation (the gateway's, at boot). FIRST WINS, like the other seams
 * in this tree: a second install is refused rather than replacing an implementation that is already
 * deciding writes.
 *
 * @param {{redact?: Function, carries?: Function}} impl
 * @returns {boolean} true when this call installed it, false when a guard was already there.
 */
export function installHomeGuard({ redact, carries } = {}) {
  if (host) return false;
  if (typeof redact !== "function" || typeof carries !== "function") {
    throw new TypeError("home-guard: installHomeGuard needs redact(text) and carries(value)");
  }
  host = Object.freeze({ redact, carries });
  return true;
}

/** Is a guard installed in this process? (A bot child's stdio server: no.) */
export function homeGuardInstalled() {
  return host !== null;
}

/**
 * Redact a copy about to be STORED or SENT: `[home address]` in place of the owner's street, and in
 * place of the whole address when it is written out. City and ZIP alone stay (design Q1a: they are
 * not the secret). Never throws, and a non-string is returned as it is, so a caller can wrap any
 * column's value without a shape check.
 *
 * @param {unknown} text
 * @returns {unknown}
 */
export function redactHomeCopy(text) {
  if (typeof text !== "string" || text === "" || !host) return text;
  try {
    return host.redact(text);
  } catch {
    return text; // a faulting reader means no redaction (design §6)
  }
}

/**
 * Does this value — a tool call's args, a card's fields, anything about to be written — carry the
 * owner's street? A deep scan; see the store's `carriesHome` for the bounds. With no guard installed
 * there is nothing to scan for; with one that throws, the answer is `true` (fail closed).
 *
 * @param {unknown} value
 * @returns {boolean}
 */
export function carriesHomeCopy(value) {
  if (!host) return false;
  try {
    return host.carries(value) === true;
  } catch {
    return true;
  }
}