/**
 * The add-on model door: a walled add-on the owner granted may call exactly one
 * model operation (embeddings) through the gateway's own `/llm/v1` door.
 *
 * Three things live here, all in this process's memory or in code:
 *  - `ADDON_MODEL_OPS`, the frozen table of operations a grant may name, each one
 *    exact method + exact path. Nothing an add-on can write reaches it.
 *  - the per-spawn model token: 32 random bytes, kept only as sha256 here (one
 *    map per PROCESS, like the door tokens in addon-doors.js), mapped to the
 *    add-on id it was minted for and cleared when that spawn closes. It is
 *    separate from the owner and broker door tokens.
 *  - the per-add-on caps the gateway applies (calls per minute and calls in
 *    flight), shared by every spawn of one add-on id, broker children included.
 *
 * The grant itself (`modelOps` in `<CROW_HOME>/addon-walls.json`) is read and
 * written by servers/shared/addon-walls-file.js.
 */

import { createHash, randomBytes } from "node:crypto";

function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const key of Object.keys(value)) deepFreeze(value[key]);
    Object.freeze(value);
  }
  return value;
}

/** The model operations a grant may name: one exact method and raw target each. */
export const ADDON_MODEL_OPS = deepFreeze({
  embeddings: { method: "POST", path: "/llm/v1/embeddings" },
});

/** The header the relay injects with the spawn's model token (lower case, as node reads it). */
export const ADDON_MODEL_HEADER = "x-crow-addon-model";

/**
 * Headers the relay strips from a model-op request before it injects its own:
 * the token header itself, the door's provider/pin/hop headers and any bearer.
 */
export const ADDON_MODEL_STRIP_HEADERS = Object.freeze([
  ADDON_MODEL_HEADER, "x-crow-provider", "x-crow-pin-base", "x-crow-door-hop", "authorization",
]);

/** The door kinds a granted call may land on: never one that runs an acquire. */
export const ADDON_MODEL_DOOR_KINDS = Object.freeze(["opt-in", "external"]);

/** Per add-on id, across all of its spawns. */
export const ADDON_MODEL_CAPS = Object.freeze({ perMinute: 60, inFlight: 2 });

const ADDON_ID_RE = /^[a-z0-9][a-z0-9-]*$/;
/** `<provider>/<model>`: a provider id, one slash, a model id; printable, no spaces. */
const GRANT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\/[A-Za-z0-9][A-Za-z0-9._:@+-]{0,199}$/;
const TOKEN_RE = /^[0-9a-f]{64}$/;

/** Whether `op` is a model operation this table defines. */
export function isAddonModelOp(op) {
  return typeof op === "string" && Object.prototype.hasOwnProperty.call(ADDON_MODEL_OPS, op);
}

/** Whether `value` is a grant target this door accepts (one exact `<provider>/<model>`). */
export function isAddonModelGrantValue(value) {
  return typeof value === "string" && GRANT_RE.test(value);
}

/**
 * The relay's predicate for a set of granted ops: `(rawTarget, method) => boolean`,
 * true only for an op's exact method and exact raw target (no query, no trailing
 * slash, no percent-encoding, exact case).
 */
export function addonModelPredicateFor(ops) {
  const allowed = [];
  for (const op of Array.isArray(ops) ? ops : []) {
    if (isAddonModelOp(op)) allowed.push(ADDON_MODEL_OPS[op]);
  }
  return (url, method) => {
    if (typeof url !== "string" || typeof method !== "string") return false;
    return allowed.some((e) => e.method === method && e.path === url);
  };
}

/** The op whose exact method + raw target this is, or null. */
export function addonModelOpOf(method, rawTarget) {
  for (const [op, e] of Object.entries(ADDON_MODEL_OPS)) {
    if (e.method === method && e.path === rawTarget) return op;
  }
  return null;
}

// --- the per-spawn model token ---------------------------------------------

const TOKEN_MAP_KEY = Symbol.for("crow.addonModelTokenHashes");
/** sha256 hex of every live model token -> the add-on id it was minted for. */
const tokenIds = globalThis[TOKEN_MAP_KEY] instanceof Map
  ? globalThis[TOKEN_MAP_KEY]
  : (globalThis[TOKEN_MAP_KEY] = new Map());

const sha256Hex = (text) => createHash("sha256").update(String(text)).digest("hex");

/** Mint one spawn's model token for `id`. Several spawns of one id each hold their own. */
export function mintAddonModelToken(id) {
  if (typeof id !== "string" || !ADDON_ID_RE.test(id)) throw new Error("invalid add-on id");
  const token = randomBytes(32).toString("hex");
  tokenIds.set(sha256Hex(token), id);
  return token;
}

/** Forget one spawn's model token. Never throws. */
export function clearAddonModelToken(token) {
  try {
    if (typeof token === "string" && TOKEN_RE.test(token)) tokenIds.delete(sha256Hex(token));
  } catch { /* nothing held */ }
}

/**
 * The add-on id a live model token was minted for, or null. The lookup key is
 * the sha256 of the presented value, so no comparison runs on the token itself.
 */
export function addonIdForModelToken(token) {
  try {
    if (typeof token !== "string" || !TOKEN_RE.test(token)) return null;
    const id = tokenIds.get(sha256Hex(token));
    return typeof id === "string" ? id : null;
  } catch {
    return null;
  }
}

// --- caps (gateway side, per add-on id) -------------------------------------

const CAP_MAP_KEY = Symbol.for("crow.addonModelCaps");
const caps = globalThis[CAP_MAP_KEY] instanceof Map
  ? globalThis[CAP_MAP_KEY]
  : (globalThis[CAP_MAP_KEY] = new Map());

/**
 * Take one call slot for add-on `id`: a release function, or null when the add-on
 * is over its per-minute count or already has its in-flight limit running.
 * The release is idempotent.
 */
export function takeAddonModelSlot(id, { now = Date.now(), limits = ADDON_MODEL_CAPS } = {}) {
  if (typeof id !== "string" || !ADDON_ID_RE.test(id)) return null;
  let st = caps.get(id);
  if (!st) { st = { inFlight: 0, stamps: [] }; caps.set(id, st); }
  while (st.stamps.length && now - st.stamps[0] >= 60_000) st.stamps.shift();
  if (st.inFlight >= limits.inFlight || st.stamps.length >= limits.perMinute) return null;
  st.inFlight++;
  st.stamps.push(now);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    st.inFlight = Math.max(0, st.inFlight - 1);
  };
}

/** Test seam: forget every cap counter. */
export function resetAddonModelCaps() {
  caps.clear();
}
