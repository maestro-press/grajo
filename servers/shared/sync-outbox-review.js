/**
 * The OWNER REVIEW of HELD sync changes (F1 §2.5) — the one place the Fix-it card
 * (`servers/gateway/fix-it/detectors/sync-outbox-held.js`) and the operator CLI
 * (`scripts/cli/sync-outbox-review.mjs`) agree.
 *
 * A HELD row is an outbox row with no `outbox_mac`, or one sealed under a key id that is not this
 * Crow's current one (a forged row, or a stdio child still holding the old key after
 * `token-hmac.mjs --reset`). The drain never claims it, Crow never sends it, and nothing purges it
 * unseen: it waits for the owner.
 *
 * TWO CLASSES, FROM THE HOST LEDGER (N4 v). A held row carries nothing trustworthy — its `author`,
 * `created_at` and every other column are bot-writable — so a class can never be keyed on the row.
 * The deploy step `--close-window` runs once the stale writers AND the bots are stopped and records
 * the exact SET of held ids and their digests in the ledger's `window_set`. The deploy-window class
 * is exactly that set: a held row whose id is in it AND whose CURRENT digest equals the recorded one.
 * Everything else held is "post-window: probably not from you" (a new row, or a set member whose
 * `row_json`, `table_name` or `op` changed afterwards — the recorded digest covers all three). The
 * card lists the deploy-window class first. Nothing is evicted in either class.
 *
 * SEND ANYWAY (§2.5, N4 ii/iii/iv; N5). The owner reviews ONE row and its digest
 * `D = sha256 over the reviewed tuple [table_name, op, row_json]` as rendered — the WHOLE tuple: the
 * `table_name` and `op` columns are bot-writable too, so a digest over `row_json` alone would let a
 * bot keep the payload and repoint the reviewed change at another table or operation. The send:
 *   1. reads the row ONCE and compares `D` over that read — a row whose payload, table or op changed
 *      after the card rendered has a different digest and is refused;
 *   2. is REFUSED for memories `update`/`delete` and for every `erase`, until S27;
 *   3. is REFUSED for any of the five integer-id tables unless `idInRange(table, row.id)` holds (N5),
 *      so the owner can never be talked into sending a poisoning id;
 *   4. hands THOSE SAME BYTES to the one writer (`insertSealed`'s `rowJson`), which mints a FRESH
 *      lamport (the held row's is never trusted), stamps the source row with it, and seals a new
 *      `entry_uuid` with `author = "owner-approved"`;
 *   5. deletes the held row, and only after the sealed row exists.
 *
 * DISCARD deletes the row, and ONLY the row. A held row is unsealed, so its `entry_uuid` is
 * bot-chosen; refusing the ledger entry it names would let a planted row suppress an owner's queued
 * change. The ledger's own sweep prunes an orphaned queued entry later, exactly as the drain leaves
 * a row that fails verification to the sweep (N3).
 *
 * DISPLAY. The author is ALWAYS "unknown (unsealed)" — the row's own `author` column is bot-written
 * and is never shown. Every value goes through `safeText` (the escaper the bot-schedule CLI uses:
 * everything outside printable ASCII becomes a visible `\uXXXX`), and the payload is rendered only
 * on request (a collapsed `details` on the card, `--show` on the CLI).
 *
 * HOST-ONLY-ish: this module reads `sync_outbox` and writes through the import-free seal seam
 * (`servers/shared/sync-outbox-seam.js`), so the gateway (whose boot installed the seal) and an
 * operator CLI (which installs it from the derived key) are its two callers.
 */
import { createHash } from "node:crypto";
import { t } from "../gateway/dashboard/shared/i18n.js";
import {
  SYNC_ID_ABSOLUTE_MAX, SYNC_ID_TABLES, closeOutboxWindowSealed, idInRangeSealed, insertSealed,
  markOutboxBlockedSealed, outboxEraStateSealed, outboxHighWaterSealed, outboxKeyIdSealed,
  outboxLedgerStateSealed, readOutboxWindowSetSealed, setOutboxHighWaterSealed,
} from "./sync-outbox-seam.js";

/**
 * Control and invisible characters, made visible — the ONE display rule for bot-written text.
 *
 * This is the rule `scripts/cli/bot-def-reapprove.mjs` established (Unicode categories Cc, Cf, Zl, Zp
 * and Zs plus the historic invisible few, escaped as `\uXXXX` in the BMP and `\u{XXXXX}` above it,
 * with a plain U+0020 space left alone). It is reproduced HERE rather than imported because the
 * Fix-it registry (`servers/gateway/fix-it/index.js`) is reachable from bot-reachable code, and both
 * existing implementations live in operator CLIs whose import graph drags a host-only key module
 * (`token-mac.js`, via bot-schedule-seal.js) into a bot's process. Five lines of regex are cheaper
 * than that, and `tests/sync-outbox-review.test.js` pins the escaping this card depends on.
 */
const UNSAFE_SOURCE = `(?![ ])[\\p{Cc}\\p{Cf}\\p{Zl}\\p{Zp}\\p{Zs}\\u00ad\\u034f\\u180e]`;
const UNSAFE_CHAR_ALL = new RegExp(UNSAFE_SOURCE, "gu");

function escapeChar(ch) {
  const cp = ch.codePointAt(0);
  return cp <= 0xffff ? `\\u${cp.toString(16).padStart(4, "0")}` : `\\u{${cp.toString(16)}}`;
}

/** One bot-written string, safe to print or to escape into HTML: control/invisible → `\uXXXX`. */
export function safeText(value) {
  return String(value ?? "").replace(UNSAFE_CHAR_ALL, escapeChar);
}

/** Re-exported for both callers (the list is the seam's, the rule is §2.4's). */
export { SYNC_ID_ABSOLUTE_MAX, SYNC_ID_TABLES };

/** The deploy-window class: a row the `--close-window` snapshot recorded, unchanged since. */
export const CLASS_DEPLOY = "deploy-window";
/** Everything else held: a new row, or a snapshotted one edited afterwards. */
export const CLASS_POST = "post-window";
export const HELD_CLASSES = Object.freeze([CLASS_DEPLOY, CLASS_POST]);

/** The deploy-window snapshot's cap (§2.5): past this the close refuses (never truncates). */
export const WINDOW_CAP = 5000;
/** The most held rows one listing reads (a flood is counted, not listed). */
export const HELD_ROW_CAP = 5000;
/** Rows per card page. */
export const REVIEW_PAGE_SIZE = 20;
/** The most payload characters one card row renders (escaped, and the tail is cut). */
export const PAYLOAD_DISPLAY_CAP = 4000;

/** The tables a bot can normally queue (§3.2). Used ONLY for one warning line — never to refuse. */
export const DOOR_QUEUEABLE_TABLES = Object.freeze(["memories", "crow_context"]);

/** The one i18n key the author label always comes from (N4 i: the row's own column is never shown). */
export const AUTHOR_KEY = "syncOutbox.authorUnknown";
/** The one author label a HELD row ever shows (N4 i). */
export function authorLabel(lang = "en") {
  return t(AUTHOR_KEY, lang);
}
/** The rev-5 refusal, EN or ES (design §2.5). */
export function closeWindowMessage(lang = "en") {
  return t("syncOutbox.closeWindowTooMany", lang);
}

/**
 * The canonical encoding the digest D is taken over: the WHOLE reviewed tuple, each element a string
 * (or null when absent). The domain string keeps this hash from being read as any other one, and the
 * array shape keeps the three values from running into one another.
 */
export function reviewedTupleJson(row = {}) {
  const str = (value) => (typeof value === "string" ? value : null);
  return JSON.stringify(["sync-outbox-review-v1", str(row?.table_name), str(row?.op), str(row?.row_json)]);
}

/**
 * `sha256` over the reviewed tuple, hex — the digest D the owner is shown and must repeat.
 *
 * It binds `table_name` and `op` as well as `row_json`, because all three columns are bot-writable:
 * a digest over the payload alone would let a bot keep the reviewed bytes and repoint the change at
 * another table (or another operation) between the review and "Send anyway". ONE function computes
 * D for the card, the CLI, the send and the deploy-window snapshot.
 */
export function heldDigest(row = {}) {
  return createHash("sha256").update(reviewedTupleJson(row), "utf8").digest("hex");
}

/** A payload for display: pretty-printed when it parses, escaped either way, capped. */
export function payloadForDisplay(rowJson) {
  let text;
  try {
    text = JSON.stringify(JSON.parse(rowJson), null, 2);
  } catch {
    text = String(rowJson ?? "");
  }
  const escaped = safeText(text);
  return escaped.length > PAYLOAD_DISPLAY_CAP
    ? `${escaped.slice(0, PAYLOAD_DISPLAY_CAP)}\n… (${escaped.length - PAYLOAD_DISPLAY_CAP} more characters)`
    : escaped;
}

/** Escaped, single-line text for a value that is NOT the payload (a key, a table name). */
export function shown(value, max = 80) {
  return safeText(String(value ?? "")).slice(0, max);
}

/** The natural key candidates, in the order a row's own key is looked for. */
const KEY_FIELDS = ["id", "uuid", "key", "section_key", "slug", "crow_id", "contact_id", "name", "path"];

/**
 * The "key (id or natural key)" the card shows for one row: `#<id>` for a numeric id, otherwise the
 * first present natural key, escaped and capped. Never throws on a payload that is not JSON.
 */
export function rowKeyOf(row, lang = "en") {
  let payload = null;
  try { payload = JSON.parse(typeof row?.row_json === "string" ? row.row_json : ""); } catch { payload = null; }
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    if (Number.isSafeInteger(payload.id)) return `#${payload.id}`;
    for (const field of KEY_FIELDS) {
      const v = payload[field];
      if (typeof v === "string" && v !== "") return `${shown(field, 20)}=${shown(v, 60)}`;
      if (Number.isSafeInteger(v)) return `${shown(field, 20)}=${v}`;
    }
  }
  return t("syncOutbox.reviewNoKey", lang);
}

/**
 * The SQL predicate naming a row the owner must review: unsealed, not already refused — OR sealed
 * under a key id that is not this Crow's current one (a forged row, or a row a stdio child sealed
 * with the old key after `token-hmac.mjs --reset`). The second class is a per-row HOLD at the drain
 * (never sent, never refused), so it belongs in exactly the same review as an unsealed row: same
 * "unknown (unsealed)" author, same send-anyway (which re-seals the reviewed bytes under the CURRENT
 * key), same discard (B1).
 *
 * With no usable key in this process nothing can be judged, so only the unsealed class is named — the
 * review never invents a class it cannot decide.
 */
function HELD_WHERE_SQL() {
  const keyId = outboxKeyIdSealed();
  if (!keyId) return "outbox_mac IS NULL AND refused_at IS NULL";
  return `refused_at IS NULL AND (outbox_mac IS NULL OR outbox_mac NOT LIKE 'h1.${keyId}.%')`;
}

/** One held row exactly as stored, or null. The ONE read "send anyway" compares its digest against. */
export async function readHeldRow(db, id) {
  const rid = Number(id);
  if (!Number.isSafeInteger(rid) || rid < 1) return null;
  const { rows } = await db.execute({
    sql: `SELECT id, table_name, op, row_json, lamport_ts, created_at, entry_uuid, author
          FROM sync_outbox WHERE ${HELD_WHERE_SQL()} AND id = ?`,
    args: [rid],
  });
  const row = rows?.[0];
  if (!row) return null;
  return { ...row, id: Number(row.id), digest: heldDigest(row) };
}

/** Up to `cap` held rows, oldest first (id order is local write order). */
export async function readHeldRows(db, { cap = HELD_ROW_CAP } = {}) {
  const { rows } = await db.execute({
    sql: `SELECT id, table_name, op, row_json, lamport_ts, created_at, entry_uuid, author
          FROM sync_outbox WHERE ${HELD_WHERE_SQL()} ORDER BY id ASC LIMIT ?`,
    args: [cap],
  });
  return (rows || []).map((row) => ({ ...row, id: Number(row.id), digest: heldDigest(row) }));
}

/** How many held rows there are (a flood is counted, never listed whole). */
export async function countHeldRows(db) {
  const { rows } = await db.execute({ sql: `SELECT COUNT(*) AS n FROM sync_outbox WHERE ${HELD_WHERE_SQL()}` });
  return Number(rows?.[0]?.n ?? 0);
}

/**
 * The deploy-window class: a row in the `window_set` whose digest still equals the recorded one. The
 * recorded digest covers the whole tuple, so a table or op change drops the row out of the class.
 */
export function klassOf(row, windowSet = {}) {
  const recorded = windowSet[String(row.id)];
  return recorded && recorded === row.digest ? CLASS_DEPLOY : CLASS_POST;
}

/**
 * Groups of held rows, by (table, op), with counts — deploy-window first, then oldest first (the
 * order the card and the CLI list them in).
 * @returns {Array<{klass, table, op, count, firstId, ids, digests}>}
 */
export function groupHeldChanges(rows = []) {
  const groups = new Map();
  for (const row of rows) {
    const key = `${row.klass}:${row.table}:${row.op}`;
    let g = groups.get(key);
    if (!g) {
      g = { klass: row.klass, table: row.table, op: row.op, count: 0, firstId: row.id, ids: [], digests: [] };
      groups.set(key, g);
    }
    g.count += 1;
    g.ids.push(row.id);
    g.digests.push(row.digest);
  }
  return [...groups.values()].sort((a, b) => {
    if (a.klass !== b.klass) return a.klass === CLASS_DEPLOY ? -1 : 1;
    return a.firstId - b.firstId;
  });
}

/**
 * Everything the card and the CLI need to list the held rows: the rows (capped), the total, the
 * groups, and the class of each row.
 * @returns {Promise<{ok: true, total: number, capped: boolean, rows: object[], groups: object[],
 *   windowSetKnown: boolean, windowReason?: string}>}
 */
export async function listHeldChanges(db, { cap = HELD_ROW_CAP, now = Date.now(), lang = "en" } = {}) {
  let raw;
  let total;
  try {
    raw = await readHeldRows(db, { cap });
    total = await countHeldRows(db);
  } catch (err) {
    return { ok: false, reason: String(err?.message || err) };
  }
  const windowRes = readOutboxWindowSetSealed();
  const windowSet = windowRes.ok ? windowRes.windowSet : {};
  const rows = raw.map((row) => ({
    id: row.id,
    table: row.table_name,
    op: row.op,
    digest: row.digest,
    created_at: row.created_at,
    lamport_ts: Number(row.lamport_ts),
    // NEVER the row's own `author` column (N4 i): a held row carries nothing trustworthy.
    author: authorLabel(lang),
    key: rowKeyOf(row, lang),
    klass: klassOf(row, windowSet),
    ageMs: ageOf(row.created_at, now),
    entryUuid: row.entry_uuid,
    // Why this row can never be sent (S27 or N5), or null — the CARD shows it, so the owner knows
    // before clicking; `sendHeldRow` enforces the same set at action time.
    refusal: sendRefusalFor(row),
    // One warning line for a kind of change no bot can normally queue (§3.2) — never a refusal.
    notABotChange: notABotChange(row.table_name),
  }));
  return {
    ok: true,
    total,
    capped: total > rows.length,
    rows,
    groups: groupHeldChanges(rows),
    windowSetKnown: windowRes.ok,
    ...(windowRes.ok ? {} : { windowReason: windowRes.reason }),
  };
}

/** Age in ms from a SQLite `datetime('now')` string (UTC, "YYYY-MM-DD HH:MM:SS"). */
function ageOf(createdAt, now) {
  const ms = Date.parse(`${String(createdAt ?? "").replace(" ", "T")}Z`);
  return Number.isFinite(ms) ? Math.max(0, now - ms) : null;
}

/**
 * Why a row can never be sent, or null when it is sendable. Pure and synchronous, so the CARD can
 * show the reason and the refusal notes before the owner clicks, and the send enforces the same set.
 * @returns {"never-sends"|"row-json"|"id-range"|null}
 */
export function sendRefusalFor(row) {
  const table = typeof row?.table_name === "string" ? row.table_name : "";
  const op = typeof row?.op === "string" ? row.op : "";
  // Until S27: a memories update/delete and every erase stay local, whoever queued them.
  if (op === "erase") return "never-sends";
  if (table === "memories" && (op === "update" || op === "delete")) return "never-sends";
  if (op !== "insert" && op !== "update" && op !== "delete") return "never-sends";
  let payload;
  try { payload = JSON.parse(typeof row?.row_json === "string" ? row.row_json : ""); } catch { return "row-json"; }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return "row-json";
  // N5: the five integer-id tables are judged by the same bound S28 and the drain use.
  if (SYNC_ID_TABLES.includes(table) && !idInRangeSealed(table, payload.id)) return "id-range";
  return null;
}

/** The i18n key explaining one refusal (the card shows it, and the flash says it). */
export const REFUSAL_FLASH_KEYS = Object.freeze({
  "digest-stale": "fixit.flash.syncRefusedStale",
  "never-sends": "fixit.flash.syncRefusedNever",
  "id-range": "fixit.flash.syncRefusedId",
  "row-json": "fixit.flash.syncRefused",
  "not-held": "fixit.flash.syncRefused",
});

/** Is this table one a bot could normally queue? (One warning line — never a refusal.) */
export function notABotChange(table) {
  return !DOOR_QUEUEABLE_TABLES.includes(String(table ?? ""));
}

/**
 * SEND ANYWAY (§2.5, N4 ii-iv; N5): seal exactly the bytes reviewed, then drop the held row.
 *
 * @param {object} db
 * @param {{id: number|string, digest: string}} o `digest` is the D the owner was SHOWN
 * @param {object} [opts] seal options (a scratch `crowHome` in tests)
 * @returns {Promise<{ok: true, reason: "sealed", entryUuid: string, generation: number, lamport: number}
 *   | {ok: false, reason: string}>}
 */
export async function sendHeldRow(db, { id, digest } = {}, opts = {}) {
  if (typeof digest !== "string" || !/^[0-9a-f]{64}$/.test(digest)) return { ok: false, reason: "digest-stale" };
  const row = await readHeldRow(db, id);
  if (!row) return { ok: false, reason: "not-held" };
  // The ONE read above is the read that is compared AND sealed: a second read is never taken between
  // the compare and the seal (N4 iv), so the bytes cannot change under us.
  if (row.digest !== digest) return { ok: false, reason: "digest-stale" };
  const refusal = sendRefusalFor(row);
  if (refusal) return { ok: false, reason: refusal };

  const payload = JSON.parse(row.row_json);
  let sealed;
  try {
    sealed = await insertSealed(db, {
      table: row.table_name,
      op: row.op,
      row: payload,
      rowJson: row.row_json,
      author: "owner-approved",
    }, opts);
  } catch (err) {
    return { ok: false, reason: String(err?.code || "seal-failed") };
  }

  // The held row goes only once the sealed row exists; a failed delete leaves BOTH, and a second
  // send of the same held row will be refused by its (now spent) ledger entry — never double-sent.
  try {
    await db.execute({ sql: `DELETE FROM sync_outbox WHERE id = ? AND ${HELD_WHERE_SQL()}`, args: [row.id] });
  } catch (err) {
    return { ok: true, reason: "sealed", entryUuid: sealed.entryUuid, generation: sealed.generation, lamport: sealed.lamport, warning: String(err?.code || "delete-failed") };
  }
  return { ok: true, reason: "sealed", entryUuid: sealed.entryUuid, generation: sealed.generation, lamport: sealed.lamport };
}

/**
 * DISCARD one held row. The row goes; the LEDGER IS NOT TOUCHED.
 *
 * A held row is unsealed, so its `entry_uuid` is bot-chosen: refusing the entry it names would let a
 * bot plant a held row carrying an owner's live uuid and have the owner's own discard refuse the
 * owner's real queued change. The ledger sweep prunes an orphaned queued entry on its own (I1), the
 * same rule the drain applies to a row that fails verification (N3).
 */
export async function discardHeldRow(db, id) {
  const row = await readHeldRow(db, id);
  if (!row) return { ok: false, reason: "not-held" };
  try {
    await db.execute({ sql: `DELETE FROM sync_outbox WHERE id = ? AND ${HELD_WHERE_SQL()}`, args: [row.id] });
  } catch (err) {
    return { ok: false, reason: String(err?.code || "delete-failed") };
  }
  return { ok: true, reason: "discarded", id: row.id };
}

/**
 * DISCARD every held row of ONE group (class + table + op). Re-listed at action time, so a row that
 * changed class (edited after the close) is NOT swept in: its group key no longer matches.
 */
export async function discardHeldGroup(db, { klass, table, op } = {}) {
  if (!HELD_CLASSES.includes(klass) || typeof table !== "string" || table === "" || typeof op !== "string" || op === "") {
    return { ok: false, reason: "bad-group" };
  }
  const listed = await listHeldChanges(db);
  if (!listed.ok) return { ok: false, reason: listed.reason };
  const members = listed.rows.filter((r) => r.klass === klass && r.table === table && r.op === op);
  let discarded = 0;
  for (const member of members) {
    const r = await discardHeldRow(db, member.id);
    if (r.ok) discarded += 1;
  }
  return { ok: true, reason: "discarded", count: discarded };
}

/**
 * CLOSE THE WINDOW (§2.5): snapshot the held ids and their tuple digests into the ledger's
 * `window_set`. Past `WINDOW_CAP` it REFUSES with the rev-5 message — the owner reviews or discards
 * some groups first.
 * @returns {Promise<{ok: boolean, count?: number, reason?: string, message?: string}>}
 */
export async function closeWindow(db, opts = {}) {
  let total;
  let rows;
  try {
    total = await countHeldRows(db);
    rows = total > WINDOW_CAP ? [] : await readHeldRows(db, { cap: WINDOW_CAP });
  } catch (err) {
    return { ok: false, reason: String(err?.message || err) };
  }
  if (total > WINDOW_CAP) {
    return { ok: false, reason: "too-many", count: total, message: closeWindowMessage("en") };
  }
  const set = {};
  for (const row of rows) set[String(row.id)] = row.digest;
  const written = closeOutboxWindowSealed(set, opts);
  if (!written.ok) return { ok: false, reason: written.reason, count: total };
  return { ok: true, count: written.count };
}

/**
 * `--raise-hw <table> <n>` (§2.4): raise a table's high-water mark so its blocked rows send on the
 * next drain pass. It never lowers, is capped at S28's absolute bound, and reports what the owner
 * needs to judge it: `MAX(id)`, the table's `sqlite_sequence`, and the ids blocked today.
 *
 * @returns {Promise<{ok: boolean, reason?: string, value?: number, lowered?: boolean, maxId?: number,
 *   seq?: number, blocked?: number[]}>}
 */
export async function raiseHighWater(db, { table, value } = {}, opts = {}) {
  if (!SYNC_ID_TABLES.includes(table)) return { ok: false, reason: "table" };
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0 || n > SYNC_ID_ABSOLUTE_MAX) return { ok: false, reason: "range" };

  let maxId = null;
  let seq = null;
  try {
    const max = await db.execute(`SELECT COALESCE(MAX(id), 0) AS m FROM ${table}`);
    maxId = Number(max.rows?.[0]?.m ?? 0);
    const s = await db.execute({ sql: "SELECT seq FROM sqlite_sequence WHERE name = ?", args: [table] });
    seq = Number(s.rows?.[0]?.seq ?? 0);
  } catch {
    // A report we cannot build is no reason to refuse an owner-run bound: the raise itself is what
    // unblocks the queue, and the numbers are display only.
  }

  const blocked = await blockedIdsFor(db, table);
  const before = outboxHighWaterSealed(table, opts);
  let effective;
  try {
    effective = setOutboxHighWaterSealed(table, n, opts);
    // §2.4: a blocked ledger entry is re-checked every drain pass; clearing the marker here means the
    // row is judged on the very next pass instead of after the next queued write.
    for (const entryUuid of blocked.entryUuids) markOutboxBlockedSealed(entryUuid, "");
  } catch (err) {
    return { ok: false, reason: String(err?.code || "ledger-unwritable"), maxId, seq, blocked: blocked.ids };
  }
  return {
    ok: true,
    value: effective,
    // `n` below the mark is not an error (the mark never lowers); say so rather than pretend.
    lowered: Number.isSafeInteger(before) && n < before ? false : true,
    before: Number.isSafeInteger(before) ? before : null,
    maxId,
    seq,
    blocked: blocked.ids,
  };
}

/** The outbox rows whose ledger entry is blocked on `id-range`, for one table. */
async function blockedIdsFor(db, table) {
  const out = { ids: [], entryUuids: [] };
  const led = outboxLedgerStateSealed();
  if (!led.ok) return out;
  const entryUuids = Object.entries(led.entries)
    .filter(([, e]) => e.state === "queued" && e.blocked === "id-range" && e.table === table)
    .map(([uuid]) => uuid);
  if (entryUuids.length === 0) return out;
  const set = new Set(entryUuids);
  try {
    const { rows } = await db.execute({
      sql: `SELECT id, entry_uuid FROM sync_outbox WHERE entry_uuid IS NOT NULL AND outbox_mac IS NOT NULL AND refused_at IS NULL`,
    });
    for (const row of rows || []) {
      if (!set.has(row.entry_uuid)) continue;
      out.ids.push(Number(row.id));
      out.entryUuids.push(row.entry_uuid);
    }
  } catch { /* display only */ }
  return out;
}

/** The outbox's era record, for a caller that wants to say whether review can act at all right now. */
export function outboxEraState() {
  return outboxEraStateSealed();
}