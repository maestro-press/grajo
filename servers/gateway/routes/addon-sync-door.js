/**
 * THE ADD-ON SYNC DOOR (F1 follow-up): `POST /sync-addon/enqueue`.
 *
 * WHY (design §1, §3). F1 seals every `sync_outbox` row under `K_sync`, and only a process that can
 * read `secrets/sync-outbox.key` can queue one. The gateway runs the owner's add-on WALLED, and a wall
 * binds no `secrets/`, so the add-on's stdio seal never installs and its `emitOrQueue` wrote nothing:
 * its changes made through AI chat stayed on the instance they were made on. This route is the way
 * they leave, without handing the add-on a key: the gateway takes the row the add-on posted and emits
 * it with its OWN live sync manager, so the change rides the normal sealed path.
 *
 * WHO MAY CALL (§3.1). Only an OWNER walled spawn of an add-on on the reviewed list
 * (`servers/shared/addon-sync-door.js`, `ADDON_SYNC_DOOR_ADDONS`), judged by ALL of:
 *   1. the socket carries the add-on relay mark (`isAddonRelayAddr`, `servers/shared/bot-doors.js`):
 *      a bot's mark and a plain loopback socket are not this door;
 *   2. `req.originalUrl` is exactly the door's path and the method is POST (Express routes
 *      case-insensitively and non-strictly, so the RAW target is the gate, never its routing);
 *   3. there is no `Authorization` header at all;
 *   4. the token header names a LIVE spawn token of a LISTED add-on.
 * A bot's Ramble writes stay local: a broker child never gets a token (and a bot reaches the add-on
 * broker's own child, not this route; the add-on's own predicate is not one of the bot doors,
 * `BOT_DOOR_PREFIXES`).
 *
 * THE BODY IS `{table, op, row}`: the ROW AS THE ADD-ON PROCESS WROTE IT, never a key to re-read.
 * This is deliberate: the bytes that go out are the ones the owner's add-on code produced, never what
 * a bot may have left in crow.db since.
 *   - `table` and `op` must be on this add-on's list. The list is exactly the add-on's own emit sites
 *     (`ADDON_SYNC_ALLOW`), pinned by a test against the emitting-sink scan.
 *   - `row` is a plain object of at most 16 KB of JSON. EVERY column must be in that table's synced
 *     column set MINUS the sync-meta columns: the live table's own columns, minus what the wire never
 *     carries (`EXCLUDED_COLUMNS`, the shared map the live emit path strips), minus `lamport_ts` /
 *     `lamport_origin`. A posted meta column, an instance-local column or any unknown column is a
 *     REFUSAL, never dropped. Each value must be a SCALAR (`isAddonSyncRowValue`): a string, a finite
 *     number, a boolean or null. An object, an array or a non-finite number is the same fixed
 *     `bad-row` refusal, never a drop and never a coercion.
 *   - then the SHARED instance-sync row validator runs (`shouldSyncRow`, ruling R3: the per-table owner
 *     rules such as `self` for the pet, key presence, the `local.` settings-key gate): the same
 *     function, never a copy, before the emit.
 *
 * ATTRIBUTION is local: `emitOrQueue(…, {author: "addon:<id>"})` names the add-on in the outbox row's
 * `author` column and the host ledger, never on the wire.
 *
 * CAPS live in this process's memory, per add-on id (§3.4): 4 calls in flight and a per-10-minute
 * budget sized from the measured worst-case fan-out of one tool call. Over a cap: a 429 and ONE log
 * line per add-on per hour. A refused call spends no budget (the slot is taken after every refusal
 * check, and the budget is counted only on acceptance).
 *
 * Every refusal is a fixed short body: `{error: "<code>"}`. Nothing from the request, the row, an
 * error or a name is ever echoed, and nothing is written on a refusal.
 *
 * HOST-ONLY: mounted by the gateway's boot alone (`boot/mcp-mounts.js`), on every boot (it is the
 * owner's own add-on door, not a bot door). Nothing bot-reachable imports this module.
 */
import { Router } from "express";

import { isAddonRelayAddr } from "../../shared/bot-doors.js";
import { EXCLUDED_COLUMNS, shouldSyncRow } from "../../sharing/instance-sync.js";
import { emitOrQueue } from "../../shared/sync-emit.js";
import {
  ADDON_SYNC_CAPS, ADDON_SYNC_DOOR_HEADER, ADDON_SYNC_DOOR_METHOD, ADDON_SYNC_DOOR_PATH,
  ADDON_SYNC_META_COLUMNS, ADDON_SYNC_NOT_ALLOWED, ADDON_SYNC_ROW_MAX_BYTES,
  addonIdForSyncToken, addonSyncAllowed, isAddonSyncDoorAddon, isAddonSyncRowValue, takeAddonSyncSlot,
} from "../../shared/addon-sync-door.js";

const isPlainObject = (v) => !!v && typeof v === "object" && !Array.isArray(v);

/** A fixed, short refusal: never a header, never a value, never an error from anywhere. */
function refuse(res, status, reason) {
  if (res.headersSent) return;
  res.status(status).json({ error: reason });
}

/**
 * One add-on id's over-cap line, at most once per hour (a standing condition, not one per call).
 * `capLoggedAt` is this process's, keyed by the add-on id only.
 */
const capLoggedAt = new Map();
function noteOverCap(id, now, log) {
  const last = capLoggedAt.get(id);
  if (last !== undefined && now - last < 60 * 60 * 1000) return;
  capLoggedAt.set(id, now);
  try { log(`[addon-sync] ${id}: refusing calls over its sync door cap for the rest of this window`); } catch { /* logging never changes the answer */ }
}

/** Test seam: forget the over-cap log clock. */
export function _resetAddonSyncDoorLog() { capLoggedAt.clear(); }

/**
 * The columns this table's wire row may carry: the live table's own columns, minus the shared
 * `EXCLUDED_COLUMNS` the emit path strips, minus the sync-metadata columns. `null` when the table has
 * no columns here (not installed, or unreadable), which refuses every row: a missing table is not an
 * empty one.
 */
async function syncedColumnsOf(db, table) {
  let rows = [];
  try {
    const res = await db.execute({ sql: "SELECT name FROM pragma_table_info(?)", args: [table] });
    rows = res.rows || [];
  } catch {
    return null;
  }
  if (rows.length === 0) return null;
  const skip = new Set([...(EXCLUDED_COLUMNS[table] || []), ...ADDON_SYNC_META_COLUMNS]);
  const out = new Set();
  for (const row of rows) {
    const name = typeof row?.name === "string" ? row.name : null;
    if (!name || skip.has(name)) continue;
    out.add(name);
  }
  return out;
}

/**
 * Did `emitOrQueue` really emit or queue this change? The live manager answers a lamport (a number);
 * the queue path answers `{queued: true, …}`. A manager whose feeds are off, a row the live path
 * filters or any internal failure answers `null`, and a sealed row that had to be HELD answers
 * `{queued: true, unsealed: true}`: neither is an emit.
 */
function emitted(result) {
  if (typeof result === "number") return Number.isFinite(result);
  if (!isPlainObject(result)) return false;
  if (result.unsealed === true) return false;
  return result.queued === true || Number.isFinite(result.lamport);
}

/**
 * @param {object} o
 * @param {() => object} o.createDbClient opens a crow.db client (closed per request)
 * @param {() => object|null} [o.getSyncManager] the live instance-sync manager, or null
 * @param {object} [o.deps] test seams
 * @param {() => number} [o.deps.now]
 * @param {{windowMs: number, perWindow: number, inFlight: number}} [o.deps.limits]
 * @param {(line: string) => void} [o.deps.log]
 * @returns {import("express").Router}
 */
export function addonSyncDoorRouter({ createDbClient, getSyncManager, deps = {} } = {}) {
  if (typeof createDbClient !== "function") throw new TypeError("addonSyncDoorRouter: createDbClient is required");
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  // The caps as they are NOW (a test seam may move the window between calls).
  const limitsOf = typeof deps.limits === "function"
    ? deps.limits
    : () => (isPlainObject(deps.limits) ? deps.limits : ADDON_SYNC_CAPS);
  const log = typeof deps.log === "function" ? deps.log : (line) => console.warn(line);
  const router = Router();

  router.post(ADDON_SYNC_DOOR_PATH, async (req, res) => {
    // 0. The EXACT raw target and method. Express routes non-strictly and case-insensitively, so
    //    `/sync-addon/enqueue/`, a query string and another case all reach this handler; the RAW
    //    target refuses them here, before any credential is judged. A query string is part of
    //    `originalUrl` and is therefore refused too.
    if (req.method !== ADDON_SYNC_DOOR_METHOD || req.originalUrl !== ADDON_SYNC_DOOR_PATH) {
      return refuse(res, 404, "not-found");
    }

    // 1. The add-on relay mark only. A bot's mark and a plain loopback socket stay out (404: this
    //    route does not exist for them at all).
    let socketAddr = null;
    try { socketAddr = req.socket?.remoteAddress ?? null; } catch { socketAddr = null; }
    if (!isAddonRelayAddr(socketAddr)) return refuse(res, 404, "not-found");

    // 2. No bearer, ever: the token header is the door's own credential, and an owner credential
    //    beside it is never accepted on this mark.
    if (req.headers.authorization !== undefined) return refuse(res, 401, "unauthorized");

    // 3. A LIVE spawn token of a LISTED add-on.
    const rawToken = req.headers[ADDON_SYNC_DOOR_HEADER];
    const token = typeof rawToken === "string" ? rawToken : null;
    const addonId = token ? addonIdForSyncToken(token) : null;
    if (!addonId || !isAddonSyncDoorAddon(addonId)) return refuse(res, 401, "unauthorized");

    // 4. The body is exactly `{table, op, row}`.
    const body = isPlainObject(req.body) ? req.body : null;
    if (!body) return refuse(res, 400, "bad-request");
    for (const name of Object.keys(body)) {
      if (name !== "table" && name !== "op" && name !== "row") return refuse(res, 400, "bad-request");
    }
    const table = typeof body.table === "string" ? body.table : null;
    const op = typeof body.op === "string" ? body.op : null;
    if (!table || !op || !isPlainObject(body.row)) return refuse(res, 400, "bad-request");
    if (!addonSyncAllowed(addonId, table, op)) return refuse(res, 403, ADDON_SYNC_NOT_ALLOWED);

    // 5. The row: a size cap, then EVERY column judged (never dropped).
    let rowText;
    try { rowText = JSON.stringify(body.row); } catch { return refuse(res, 400, "bad-row"); }
    if (Buffer.byteLength(rowText) > ADDON_SYNC_ROW_MAX_BYTES) return refuse(res, 413, "row-too-large");

    let db = null;
    let slot = null;
    try {
      db = createDbClient();
      const columns = await syncedColumnsOf(db, table);
      if (!columns) return refuse(res, 503, "unavailable");
      for (const column of Object.keys(body.row)) {
        if (!columns.has(column)) return refuse(res, 400, "bad-row");
        // The VALUE too: a string, a finite number, a boolean or null. An object, an array or a
        // non-finite number (reachable as `1e999`) is a refusal, never dropped and never coerced.
        if (!isAddonSyncRowValue(body.row[column])) return refuse(res, 400, "bad-row");
      }

      // 6. The SHARED validator (ruling R3): the same function the live emit and apply paths use, so
      //    the `local.` settings gate, the pet singleton rule and every natural-key requirement are
      //    this door's rules too, not a second copy of them.
      if (!shouldSyncRow(table, body.row)) return refuse(res, 400, "not-synced");

      // 7. The caps: the in-flight slot (a concurrency bound) now, the budget only on acceptance.
      const at = now();
      slot = takeAddonSyncSlot(addonId, { now: at, limits: limitsOf() });
      if (!slot) {
        noteOverCap(addonId, at, log);
        return refuse(res, 429, "too-many");
      }

      // 8. The one emit. `author` is LOCAL only: the outbox column and the ledger, never the wire row.
      const manager = typeof getSyncManager === "function" ? getSyncManager() : null;
      let result;
      try {
        result = await emitOrQueue(manager, db, table, op, body.row, { author: `addon:${addonId}` });
      } catch {
        return refuse(res, 503, "emit-failed");
      }
      if (!emitted(result)) return refuse(res, 503, "emit-failed");

      slot.spend();
      return res.json({ ok: true, queued: Boolean(result && result.queued) });
    } catch {
      // Never the error text: this door's answers are fixed.
      return refuse(res, 503, "emit-failed");
    } finally {
      if (slot) slot.release();
      if (db) { try { db.close(); } catch { /* closed */ } }
    }
  });

  return router;
}

/** Re-exported so boot (and the tests) can name the one path this router serves. */
export { ADDON_SYNC_DOOR_PATH };