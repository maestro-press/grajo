/**
 * S28: the bound on a synced row's INTEGER id.
 *
 * The generic sync applier (instance-sync.js `_applyInsert`) writes the WIRE
 * id into tables keyed `INTEGER PRIMARY KEY AUTOINCREMENT`. SQLite then raises
 * that table's sqlite_sequence to the id, so ONE row with id
 * 9223372036854775807 leaves the receiver unable to insert another row there
 * (SQLITE_FULL), permanently. An id above 2^53 is already harmful: JavaScript
 * reads it back rounded, so two rows can answer to the same id. Contained bots
 * have crow.db read-write and their memories sync, so such a row can be
 * planted on one box and carried to every peer.
 *
 * ONE BOUND, the absolute one, applied to an id before it is written (inbound):
 * a positive safe integer no greater than SYNC_ID_CEILING. It does not depend on
 * anything a bot can write, so a bot that first inflates its own box's sequence
 * or plants a high row there cannot widen it, and it protects older peers that
 * do not check at all (they never receive such a row from an instance running
 * this code). A missing or null id is allowed: SQLite then assigns a fresh local
 * one, which cannot move the sequence past its own next value.
 *
 * THE CEILING ITSELF lives in `servers/shared/sync-outbox-seam.js`
 * (`SYNC_ID_ABSOLUTE_MAX`), the import-free seam both directions already read —
 * this module holds no second 2^40. `SYNC_ID_CEILING` is this module's alias.
 *
 * Inbound a refusal is CONSUMED, never held: it becomes an `op='insert'` sync
 * conflict (which "restore the other version" cannot resurrect) plus at most one
 * owner notice per origin peer per day. OUTBOUND IS NOT JUDGED HERE: the F1 rule
 * in `instance-sync.js` (`syncableIdInRange`, over the table's high-water mark and
 * the same absolute bound) SEALS an out-of-range live change, queues it BLOCKED
 * for the owner and never sends or drops it. The near-cap notice rings once a day
 * when a table's numbers pass SYNC_ID_NEAR_CAP (2^39), in either direction.
 *
 * ACCEPTED LIMIT (owner decision): there is no relative bound, no per-origin
 * high-water and no jump budget any more. A bot can still walk a peer's ids
 * toward 2^40 one accepted row at a time (a slow denial of service, flagged by
 * the near-cap notice); portable uuid keys (S27) remove integer ids from the
 * wire altogether.
 *
 * Only these tables take the wire id (WIRE_ID_TABLES). The other integer-keyed
 * synced tables (crow_context, contacts, messages, contact_groups,
 * ramble_marks, ramble_wallet, session-summary memories) are applied by their
 * natural keys and drop the wire id; crow_instances and providers are keyed by
 * text.
 */
import { SYNC_ID_ABSOLUTE_MAX } from "../shared/sync-outbox-seam.js";

/** No synced integer id is ever above this (2^40), whatever the local tables say. */
export const SYNC_ID_CEILING = SYNC_ID_ABSOLUTE_MAX;

/** Item numbers this large are worth the owner's attention (half the ceiling). */
export const SYNC_ID_NEAR_CAP = 2 ** 39;

/** How wide a gap between two consecutive ids the repair CLI reports (report only). */
export const SYNC_ID_GAP_WARN = 10_000;

/** Synced tables whose generic apply writes the WIRE integer id. */
export const WIRE_ID_TABLES = Object.freeze([
  "memories",
  "shared_items",
  "relay_config",
  "research_notes",
  "glasses_note_sessions",
]);

export function isWireIdTable(table) {
  return WIRE_ID_TABLES.includes(table);
}

/** A positive safe integer within the absolute ceiling (a JS number; never a string or bigint). */
export function idShapeOk(id) {
  return typeof id === "number" && Number.isSafeInteger(id) && id >= 1 && id <= SYNC_ID_CEILING;
}

function quoteIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

/** A SQLite integer read back as a JS number, capped at the ceiling (a poisoned value reads past it). */
function capped(v) {
  if (v === null || v === undefined) return 0;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(n, SYNC_ID_CEILING);
}

async function scalar(db, sql, args) {
  try {
    const { rows } = await db.execute({ sql, args });
    const row = rows[0];
    if (!row) return null;
    return row[Object.keys(row)[0]];
  } catch {
    return null;
  }
}

/**
 * Judge a WIRE id, inbound (instance-sync.js `_applyInsert`, before the INSERT).
 * `{ ok: true }` (or a missing/null id) or `{ ok: false, reason }` with a fixed
 * word ("shape" | "ceiling"), never the value. A refusal is always consumed:
 * there is nothing to hold. Outbound is F1's rule (`syncableIdInRange`).
 */
export function judgeWireId(id) {
  if (id === undefined || id === null) return { ok: true };
  if (!idShapeOk(id)) {
    return { ok: false, reason: Number.isSafeInteger(id) && id > SYNC_ID_CEILING ? "ceiling" : "shape" };
  }
  return { ok: true };
}

/** max(local max id, local sqlite_sequence), capped at the ceiling. */
export async function localIdHigh(db, table) {
  const maxId = await scalar(db, `SELECT MAX("id") AS m FROM ${quoteIdent(table)}`, []);
  const seq = await scalar(db, "SELECT seq FROM sqlite_sequence WHERE name = ?", [table]);
  return Math.max(capped(maxId), capped(seq));
}

// ── owner notices (at most one a day per origin peer / for the near-cap bell) ─

const DAY_MS = 24 * 60 * 60 * 1000;
const NOTICE_WINDOW_MS = DAY_MS;
const _noticeLatch = new Map(); // source -> ms of the last notice this process raised

/** Test seam. */
export function _resetSyncIdNoticesForTest() {
  _noticeLatch.clear();
}

export function inboundNoticeSource(peerId) {
  return `instance-sync:id-refused:${String(peerId ?? "unknown").slice(0, 64)}`;
}
export const NEAR_CAP_NOTICE_SOURCE = "instance-sync:id-near-cap";

async function readLang(db) {
  const v = await scalar(db, "SELECT value FROM dashboard_settings WHERE key = 'language'", []);
  return v === "es" ? "es" : "en";
}

async function peerLabel(db, peerId) {
  const name = await scalar(db, "SELECT name FROM crow_instances WHERE id = ?", [String(peerId ?? "")]);
  const text = typeof name === "string" ? name.replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim().slice(0, 60) : "";
  return text || String(peerId ?? "").slice(0, 8) || "?";
}

async function raiseOnce(db, source, build, nowMs) {
  const last = _noticeLatch.get(source);
  if (last !== undefined && nowMs - last < NOTICE_WINDOW_MS) return "already";
  _noticeLatch.set(source, nowMs);
  const recent = await scalar(
    db,
    "SELECT COUNT(*) AS n FROM notifications WHERE source = ? AND created_at > datetime('now', '-1 day')",
    [source],
  );
  if (Number(recent) > 0) return "already";
  const [{ createNotification }, { t, fill }] = await Promise.all([
    import("../shared/notifications.js"),
    import("../gateway/dashboard/shared/i18n.js"),
  ]);
  const lang = await readLang(db);
  const { title, body } = await build({ t, fill, lang });
  const created = await createNotification(db, {
    type: "system",
    source,
    priority: "high",
    title,
    body,
    action_url: "/dashboard/settings?section=sync-conflicts",
  });
  return created ? "raised" : "filtered";
}

/** One owner notice per origin peer per 24 h for refused inbound ids. Never throws; never the row's content. */
export async function noticeInboundIdRefused(db, peerId, { now = Date.now() } = {}) {
  try {
    return await raiseOnce(db, inboundNoticeSource(peerId), async ({ t, fill, lang }) => ({
      title: fill(t("sync.idRefusedTitle", lang), { peer: await peerLabel(db, peerId) }),
      body: t("sync.idRefusedBody", lang),
    }), now);
  } catch (err) {
    console.warn("[instance-sync] could not raise the refused-id notice:", err?.message ?? err);
    return "failed";
  }
}

/** One owner notice a day when a synced list's numbers get close to the ceiling. */
export async function noticeNearCap(db, table, { now = Date.now() } = {}) {
  try {
    const high = await localIdHigh(db, table);
    if (high < SYNC_ID_NEAR_CAP) return "not-near";
    return await raiseOnce(db, NEAR_CAP_NOTICE_SOURCE, async ({ t, lang }) => ({
      title: t("sync.idNearCapTitle", lang),
      body: t("sync.idNearCapBody", lang),
    }), now);
  } catch (err) {
    console.warn("[instance-sync] could not raise the near-cap notice:", err?.message ?? err);
    return "failed";
  }
}

/**
 * Ring the near-cap notice when `id` is in that neighbourhood (cheap gate: the
 * identity check runs only for an id at or above SYNC_ID_NEAR_CAP). Exported as
 * one call site for the inbound apply and the outbound emit.
 */
export async function maybeNoticeNearCap(db, table, id, { now = Date.now() } = {}) {
  const n = Number(id);
  if (!Number.isFinite(n) || n < SYNC_ID_NEAR_CAP) return "not-near";
  return noticeNearCap(db, table, { now });
}