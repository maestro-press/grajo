/**
 * The ADD-ON SYNC DOOR: a walled OWNER add-on's sync change leaves the box through one exact gateway
 * op, with a per-spawn token the add-on never holds (the model door's pattern, one door over).
 *
 * WHY. F1 seals every `sync_outbox` row under `K_sync`, and only a process that can read
 * `secrets/sync-outbox.key` can queue one. The gateway runs an add-on walled, and a wall binds no
 * `secrets/`, so the add-on's own stdio seal never installs and its `emitOrQueue` writes nothing.
 * Its changes stayed on the instance they were made on. This door is the way they leave, without
 * giving the add-on a key: the gateway re-emits the row the add-on posts, under its own live sync
 * manager, and the outbox row is sealed by the gateway as every other change is.
 *
 * WHO MAY CALL. Only an OWNER walled spawn of an add-on on the reviewed, code-held list below. A
 * broker child (a bot's spawn) never gets the token, so a bot's Ramble writes stay local, exactly as
 * the bot sync door decided (a bot writes crow.db and could rewrite an owner's row; this door's
 * caller is the owner's own add-on code). A prepare ("warmup") run never gets one. An unwalled owner
 * copy needs none: it has `secrets/`, so its own seal installs.
 *
 * WHAT IS IN THIS FILE, all of it code or this process's memory:
 *  - `ADDON_SYNC_DOOR_ADDONS`, the frozen list of add-on ids this door serves;
 *  - the ONE op (`ADDON_SYNC_DOOR_METHOD` + `ADDON_SYNC_DOOR_PATH`), exact method and exact raw
 *    target: no query, no trailing slash, no percent-escape, exact case;
 *  - the header the relay injects, and the headers it strips from every add-on request;
 *  - `ADDON_SYNC_ALLOW`: the per-add-on (table, op) allow-list, derived from the add-on's own emit
 *    sites (see the header of the list) and pinned by `tests/addon-sync-door-policy.test.js`, so a
 *    new emit site fails until it is reviewed;
 *  - `ADDON_SYNC_META_COLUMNS` (a posted sync-meta column is a REFUSAL, never dropped: an add-on that
 *    could pick its own lamport would win every LWW tie on a peer) and the 16 KB row cap;
 *  - the per-spawn token: 32 random bytes, kept only as sha256 here (one map per PROCESS), mapped to
 *    the add-on id it was minted for and cleared when that spawn closes. It is separate from the
 *    owner door slot, the broker tokens and the model token;
 *  - the per-add-on caps the gateway applies (calls in flight and a per-window budget), shared by
 *    every spawn of one add-on id.
 *
 * PURE: node's crypto only. Nothing here reads a setting, a file or a row, so nothing an add-on (or a
 * bot) can write can widen it.
 */
import { createHash, randomBytes } from "node:crypto";

function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const key of Object.keys(value)) deepFreeze(value[key]);
    Object.freeze(value);
  }
  return value;
}

/**
 * The add-on ids whose OWNER walled spawn may use this door. One entry today. Adding a second add-on
 * means its own review: its emit sites, its per-table ops and its natural keys.
 */
export const ADDON_SYNC_DOOR_ADDONS = Object.freeze(["ramble"]);

/** The one op this door defines: exact method and exact raw target. */
export const ADDON_SYNC_DOOR_METHOD = "POST";
export const ADDON_SYNC_DOOR_PATH = "/sync-addon/enqueue";

/** The header the relay injects with the spawn's sync token (lower case, as node reads it). */
export const ADDON_SYNC_DOOR_HEADER = "x-crow-addon-sync";

/**
 * Headers the relay strips from a door request before it injects its own: the token header itself and
 * any bearer. The token header is stripped from EVERY add-on gateway request, as the model token is.
 */
export const ADDON_SYNC_DOOR_STRIP_HEADERS = Object.freeze([ADDON_SYNC_DOOR_HEADER, "authorization"]);

/**
 * The plain, non-secret env flag the spawn sets on a spawn that got the token. The add-on reads it to
 * choose the door; the token itself is never in its env (the relay injects it).
 */
export const ADDON_SYNC_DOOR_FLAG = "CROW_SYNC_ADDON_DOOR";

/**
 * Columns that are SYNC METADATA, never row data: the envelope lamport and the LWW tie-break origin,
 * both assigned by the sync layer (`servers/shared/sync-stamp.js`, `emitOrQueue`). A door row that
 * carries one is refused, so an add-on cannot pick its own lamport and win every tie on a peer.
 */
export const ADDON_SYNC_META_COLUMNS = Object.freeze(["lamport_ts", "lamport_origin"]);

/** The largest row this door accepts, in bytes of its JSON text. */
export const ADDON_SYNC_ROW_MAX_BYTES = 16 * 1024;

/**
 * One frozen allow-list row: the operations the add-on's own code emits for that table.
 *
 * THE LIST IS DERIVED, NOT GUESSED. `tests/addon-sync-door-policy.test.js` scans every
 * `safeEmit(emit, "<table>", "<op>")` site in `bundles/ramble/server/**` AND drives every bot-callable
 * tool against an emit sink; the list below must equal that set exactly, so a new emit site fails the
 * test until someone reviews it here. Deletes appear only for the two tables Ramble really deletes
 * (`ramble_marks` when a mark expires or the owner goes invisible, `ramble_blocks` when a persona is
 * unblocked), as owner authority.
 *
 * `ramble_settings` and `ramble_wallet` ARE served: the grid keys (`master`,
 * `grid.<audience>.<channel>`, `public_identity_level`) are the owner's sharing and privacy switches,
 * so a switch turned off in AI chat must reach every paired Crow, and the wallet's lay-day keys keep
 * the once-a-day guard whole across peers. Both are computed rows, never re-reads, and the Ramble page
 * already syncs them. The BOT door's exclusion of them was the owner's ruling for bots, and does not
 * apply to the owner's own add-on.
 */
export const ADDON_SYNC_ALLOW = deepFreeze({
  ramble: {
    ramble_marks: ["insert", "delete"],
    ramble_blocks: ["insert", "delete"],
    ramble_eggs: ["insert", "update"],
    ramble_pet: ["update"],
    ramble_settings: ["update"],
    ramble_wallet: ["insert", "update"],
    ramble_cells: ["insert"],
    ramble_trades: ["insert", "update"],
  },
});

/** The one refusal reason for a table or an operation off the list (never echoes a name). */
export const ADDON_SYNC_NOT_ALLOWED = "not-allowed";

/**
 * Whether one posted row VALUE may go on the wire: a string, a finite number, a boolean or null.
 *
 * A wire row is COLUMNS, never nested data: an object or an array in a value is a refusal (never
 * dropped, never coerced), and a number that is not finite is one too. `1e999` is valid JSON text and
 * parses to `Infinity`, so a non-finite value really can reach the door over HTTP; a peer's apply
 * path must never be handed one. Every other refusal check in the door is likewise a refusal, never
 * a silent drop.
 */
export function isAddonSyncRowValue(value) {
  if (value === null) return true;
  const kind = typeof value;
  if (kind === "string" || kind === "boolean") return true;
  if (kind === "number") return Number.isFinite(value);
  return false;
}

/**
 * Per add-on id in gateway memory, across all of its spawns.
 *
 * `perWindow` is SIZED FROM THE MEASURED worst case of ONE tool call: `tests/addon-sync-door-policy.test.js`
 * drives every bot-callable Ramble tool against an emitting sink and pins the largest fan-out it saw
 * (6 emits: `ramble_moves_today`, which draws the day's cards, writes the day's settings and touches
 * the pet). 120 calls per 10 minutes is 20x that, so a normal chat turn's fan-out is never clipped
 * while a runaway loop is. A REFUSED call spends no budget: the slot is taken after every refusal
 * check, and the budget is counted only on acceptance.
 */
export const ADDON_SYNC_CAPS = Object.freeze({ windowMs: 10 * 60 * 1000, perWindow: 120, inFlight: 4 });

const ADDON_ID_RE = /^[a-z0-9][a-z0-9-]*$/;
const TOKEN_RE = /^[0-9a-f]{64}$/;

/** Whether `id` is an add-on this door serves. */
export function isAddonSyncDoorAddon(id) {
  return typeof id === "string" && ADDON_SYNC_DOOR_ADDONS.includes(id);
}

/** The frozen `[table, op]` pairs served for one add-on id (empty for an id the door does not serve). */
export function addonSyncPairsFor(id) {
  if (!isAddonSyncDoorAddon(id)) return [];
  const map = ADDON_SYNC_ALLOW[id];
  const out = [];
  for (const table of Object.keys(map)) for (const op of map[table]) out.push([table, op]);
  return out;
}

/**
 * Is this `(add-on, table, op)` triple served? hasOwnProperty, never a bare lookup: a body naming
 * `__proto__` or `constructor` must be refused like any other unknown table.
 */
export function addonSyncAllowed(id, table, op) {
  if (!isAddonSyncDoorAddon(id)) return false;
  if (typeof table !== "string" || typeof op !== "string") return false;
  const map = ADDON_SYNC_ALLOW[id];
  if (!Object.prototype.hasOwnProperty.call(map, table)) return false;
  return map[table].includes(op);
}

/**
 * The relay's predicate: true only for the door's exact method and exact raw target. `rawTarget` is
 * the request target as the client sent it, so a query, a trailing slash, a percent-escape or another
 * case is a different string and never matches.
 */
export function addonSyncDoorAllows(rawTarget, method) {
  return method === ADDON_SYNC_DOOR_METHOD && rawTarget === ADDON_SYNC_DOOR_PATH;
}

// --- the per-spawn sync token ----------------------------------------------

const TOKEN_MAP_KEY = Symbol.for("crow.addonSyncTokenHashes");
/** sha256 hex of every live sync token -> the add-on id it was minted for. */
const tokenIds = globalThis[TOKEN_MAP_KEY] instanceof Map
  ? globalThis[TOKEN_MAP_KEY]
  : (globalThis[TOKEN_MAP_KEY] = new Map());

const sha256Hex = (text) => createHash("sha256").update(String(text)).digest("hex");

/** Mint one spawn's sync token for `id`. Several spawns of one id each hold their own. */
export function mintAddonSyncToken(id) {
  if (typeof id !== "string" || !ADDON_ID_RE.test(id)) throw new Error("invalid add-on id");
  const token = randomBytes(32).toString("hex");
  tokenIds.set(sha256Hex(token), id);
  return token;
}

/** Forget one spawn's sync token. Never throws. */
export function clearAddonSyncToken(token) {
  try {
    if (typeof token === "string" && TOKEN_RE.test(token)) tokenIds.delete(sha256Hex(token));
  } catch { /* nothing held */ }
}

/**
 * The add-on id a live sync token was minted for, or null. The lookup key is the sha256 of the
 * presented value, so no comparison runs on the token itself.
 */
export function addonIdForSyncToken(token) {
  try {
    if (typeof token !== "string" || !TOKEN_RE.test(token)) return null;
    const id = tokenIds.get(sha256Hex(token));
    return typeof id === "string" ? id : null;
  } catch {
    return null;
  }
}

// --- caps (gateway side, per add-on id) ------------------------------------

const CAP_MAP_KEY = Symbol.for("crow.addonSyncCaps");
const caps = globalThis[CAP_MAP_KEY] instanceof Map
  ? globalThis[CAP_MAP_KEY]
  : (globalThis[CAP_MAP_KEY] = new Map());

/**
 * Take one call slot for add-on `id`: a handle `{ release(), spend() }`, or null when the add-on is at
 * its in-flight limit or has spent this window's budget. The in-flight slot is a concurrency bound and
 * is held for the work; the BUDGET is counted only by `spend()`, which an accepted call calls and a
 * later refusal never does. Both calls are idempotent.
 */
export function takeAddonSyncSlot(id, { now = Date.now(), limits = ADDON_SYNC_CAPS } = {}) {
  if (typeof id !== "string" || !ADDON_ID_RE.test(id)) return null;
  const windowMs = Number(limits?.windowMs) > 0 ? Number(limits.windowMs) : ADDON_SYNC_CAPS.windowMs;
  const perWindow = Number.isInteger(limits?.perWindow) ? limits.perWindow : ADDON_SYNC_CAPS.perWindow;
  const inFlightMax = Number.isInteger(limits?.inFlight) ? limits.inFlight : ADDON_SYNC_CAPS.inFlight;
  let st = caps.get(id);
  if (!st) { st = { inFlight: 0, stamps: [] }; caps.set(id, st); }
  while (st.stamps.length && now - st.stamps[0] >= windowMs) st.stamps.shift();
  if (st.inFlight >= inFlightMax) return null;
  if (st.stamps.length >= perWindow) return null;
  st.inFlight++;
  let released = false;
  let spent = false;
  return {
    release() {
      if (released) return;
      released = true;
      st.inFlight = Math.max(0, st.inFlight - 1);
    },
    spend() {
      if (spent) return;
      spent = true;
      st.stamps.push(now);
    },
  };
}

/** Test seam: forget every cap counter. */
export function resetAddonSyncCaps() {
  caps.clear();
}