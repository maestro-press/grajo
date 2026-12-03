/**
 * SEALED sync outbox rows (F1 §2.2–§2.4), under the sync outbox's derived key.
 *
 * WHY. `sync_outbox` is how a change written with no live sync manager (every stdio process, an owner
 * CLI, the gateway when its feeds are off) reaches paired peers later: the drain claims the row and
 * replays it through `emitChange`, which signs it with the owner's instance identity and appends it
 * to every trusted peer's feed. crow.db is bound read-write into every contained bot, so one raw
 * INSERT — or one edited `row_json` — plants or deletes owner-signed memories, context sections,
 * contacts, settings or providers on every peer. This module makes a row unforgeable:
 *
 *   outbox_mac = "h1." + keyId + "." + hex( HMAC-SHA256(K_sync, "crow-sync-outbox-v1\0" + tuple) )
 *
 * over the canonical tuple (§2.2):
 *   { v, entry_uuid, table_name, op, row_sha256, lamport_ts, origin_instance_id, created_at, author,
 *     generation }
 *
 * Field by field:
 *   entry_uuid        binds the MAC to THIS row (the AUTOINCREMENT id stays the drain order).
 *   table_name/op     which table and operation peers will apply.
 *   row_sha256        sha256 of `row_json` AS STORED: the payload, its keys and its project_uuid.
 *   lamport_ts        a raised lamport would win LWW on every peer.
 *   origin_instance_id refuses a row copied in from another box.
 *   created_at        supplied by the writer, so a sealed tuple cannot be re-dated.
 *   author            keeps LOCAL attribution honest ('owner' | 'bot:<id>'; never on the wire).
 *   generation        comes from the host ledger below, so a reused uuid cannot match an old tuple.
 * `delivered_json` and `claimed_at` are NOT covered: they are bookkeeping, and the ledger owns
 * delivery.
 *
 * THE LAMPORT IS MINTED BEFORE THE MAC (§2.2). `mintLamport` is one atomic `UPDATE … RETURNING`; the
 * MAC is computed from that value; then ONE batch runs `[seed, floor, literal stamp, INSERT with mac]`
 * — today's preserve-lamport path. A crash between the mint and the batch leaves only a gap in the
 * counter, which Lamport tolerates; "stamped but never queued" stays impossible. Two writers may land
 * in id order n+1, n, which peers resolve by lamport (tests/sync-outbox-lamport-order.test.js).
 *
 * THE LEDGER, `<CROW_HOME>/secrets/sync-outbox-generations.json` (§2.4), built on the shared file
 * engine (`servers/shared/host-ledger.js`): entries keyed by `entry_uuid`
 *   queued  { state:"queued", g, at, table, op, row_sha256, author }   the writer, BEFORE its INSERT
 *   …the drain moves it on (T5), and a done entry is removed.
 * plus the two scalars: `hw.<table>` for the five integer-id tables and `window_set`.
 *
 * `window_set` (`{<outbox id>: <digest>}`, §2.5) is the deploy-window snapshot: the owner's
 * `sync-outbox-review --close-window` records the exact SET of held outbox ids and their digests once
 * the stale writers and the bots are stopped. The digest is the review's own D — sha256 over the
 * WHOLE reviewed tuple (`table_name`, `op`, `row_json`; see `sync-outbox-review.js`), so changing any
 * of the three moves the row out of the set. A held row is in the deploy-window class only while its
 * id is in that set AND its current digest equals the recorded one; anything else is post-window. It
 * is capped at `OUTBOX_WINDOW_CAP` (5000) and the close refuses past that rather than truncating — a
 * class is never half-recorded.
 *
 * THE ID RANGE (N1, N5). A host writer never takes an id from `sqlite_sequence` (a bot can write it):
 * it calls `allocateId(table)`, the next free id in `(hw, hw+1000]`, and INSERTs with that explicit
 * id. `idInRange(table, id)` is the one rule the drain, the live emit, the door and "send anyway" all
 * apply: a safe integer in `[1, min(hw + 1000, 2^40)]`. A bot that raises `sqlite_sequence` to 2^62
 * therefore only moves ITS OWN later ids out of range; the owner's inserts continue at hw+1.
 *
 * HOST-ONLY. This module holds the derived key (never the master: see
 * `servers/shared/sync-outbox-key.js`), writes the one INSERT and owns the ledger. Bot-loadable code
 * reaches it only through the import-free seam `servers/shared/sync-outbox-seam.js`, which this
 * module installs into on import. `tests/sync-outbox-single-writer.test.js` keeps the INSERT here.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { dirname, join } from "node:path";
import { canonicalJson } from "./satellite-protocol.js";
import { readLedgerFile, updateLedger, writeLedgerFile } from "./host-ledger.js";
import { readSyncOutboxKeyFile, syncOutboxKeyId, syncOutboxKeyPath } from "./sync-outbox-key.js";
import {
  NO_ORIGIN_COLUMN, ensureLamportOriginColumn, floorCounterSql, mintLamport, normalizeLamportOrigin,
  seedCounterSql, settingsOriginReady, stampSql,
} from "./sync-stamp.js";
import { getOrCreateLocalInstanceId, isUnpinnedInstanceId } from "../gateway/instance-registry.js";
import {
  SYNC_ID_ABSOLUTE_MAX, SYNC_ID_RANGE_STEP, SYNC_ID_TABLES, installSyncOutboxSealImpl,
} from "./sync-outbox-seam.js";

/** Re-exported for the seal's own callers (the seam owns the list; see its comment). */
export { SYNC_ID_ABSOLUTE_MAX, SYNC_ID_RANGE_STEP, SYNC_ID_TABLES };

/** The MAC domain: the NUL keeps it from running into the tuple. */
export const SYNC_OUTBOX_MAC_DOMAIN = "crow-sync-outbox-v1\u0000";
/** The tuple's version. */
export const SYNC_OUTBOX_MAC_VERSION = 1;

/** The ops a sealed row carries (§2.1's `op` column, plus the erase event). */
export const OUTBOX_OPS = Object.freeze(["insert", "update", "delete", "erase"]);

/** The host ledger's file name inside `secrets/`. */
export const SYNC_OUTBOX_LEDGER_FILENAME = "sync-outbox-generations.json";
/** The era record's file name inside `secrets/` (written by the boot converter, T6). */
export const SYNC_OUTBOX_ERA_FILENAME = "sync-outbox-era.json";

/** A coded failure of the SEAL itself (key, ledger, id range) — never of a row's content. */
export class SyncOutboxSealError extends Error {
  constructor(code, message, cause) {
    super(message, cause ? { cause } : undefined);
    this.name = "SyncOutboxSealError";
    this.code = code;
  }
}

const sha256hex = (v) => createHash("sha256").update(v).digest("hex");
const asIs = (v) => (v === undefined ? null : v);
const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
/** `datetime('now')`'s own format (UTC), so the stored column and the MAC agree byte for byte. */
const sqliteNow = (at = new Date()) => at.toISOString().slice(0, 19).replace("T", " ");

// ─── paths ─────────────────────────────────────────────────────────────────

/** The secrets dir the derived key lives in (never `dirname(dirname())`). */
function secretsDirOf(opts = {}) {
  return dirname(syncOutboxKeyPath(opts));
}

/** `<secrets>/sync-outbox-generations.json`. */
export function syncOutboxLedgerPath(opts = {}) {
  return opts.ledgerPath || join(secretsDirOf(opts), SYNC_OUTBOX_LEDGER_FILENAME);
}

/** `<secrets>/sync-outbox-era.json`. */
export function syncOutboxEraPath(opts = {}) {
  return opts.eraPath || join(secretsDirOf(opts), SYNC_OUTBOX_ERA_FILENAME);
}

// ─── the derived key (read once per process) ───────────────────────────────

const keyCache = new Map();

/** Test seam: forget the cached derived key (a key reset, a fixture that rewrote the file). */
export function forgetSyncOutboxKey(path) {
  if (path) keyCache.delete(path);
  else keyCache.clear();
}

/**
 * This process's current K_sync key id (16 hex), or null when no usable key is here.
 *
 * The DRAIN and the OWNER REVIEW both need to tell a row sealed under the CURRENT key from one sealed
 * under another key id (a forged row, or a row written by a stdio child still holding the old key
 * after `token-hmac.mjs --reset`). Such a row is HELD for owner review, so it must never be claimed by
 * the drain (B1) and it must be listed by the card and the CLI. Answering with the id — never the key
 * — is what lets those two SQL filters be exact without shipping the key anywhere near them.
 */
export function currentOutboxKeyId(opts = {}) {
  const loaded = loadOutboxKey(opts);
  return loaded.ok ? syncOutboxKeyId(loaded.key) : null;
}

/** `{ok: true, key, path}` or `{ok: false, reason: "key-missing"|"key-invalid"}` — never throws. */
function loadOutboxKey(opts = {}) {
  const path = syncOutboxKeyPath(opts);
  const cached = keyCache.get(path);
  if (cached) return { ok: true, key: cached, path };
  const st = readSyncOutboxKeyFile(path);
  if (st.state === "ok") {
    keyCache.set(path, st.key);
    return { ok: true, key: st.key, path };
  }
  return { ok: false, reason: st.state === "missing" ? "key-missing" : "key-invalid", path };
}

// ─── the era record (who may CREATE a ledger; fails closed) ────────────────

/**
 * `{state: "absent"|"unreadable"|"pre-era"|"converted"|…}`. Absent, unreadable or any unknown value
 * is NOT "converted", so a writer may still create the ledger before the era — exactly S26's rule.
 * Once the boot converter records "converted", a missing ledger is restored from backups, never
 * started over (that would reset the never-lowered generation counter).
 */
export function readOutboxEraState(opts = {}) {
  const path = syncOutboxEraPath(opts);
  let st;
  try {
    st = readLedgerFile(path, { label: "sync outbox era", maxBytes: 64 * 1024, unreadableCode: "SYNC_OUTBOX_ERA_UNREADABLE" });
  } catch {
    return { state: "unreadable", path };
  }
  if (st.unsafe || st.corrupt) return { state: "unreadable", path };
  if (!st.exists) return { state: "absent", path };
  const state = typeof st.doc.state === "string" && st.doc.state ? st.doc.state : "unreadable";
  return { state, at: typeof st.doc.at === "string" ? st.doc.at : null, path };
}

/** Record the era (atomic, 0600). "converted" is final. */
export function writeOutboxEraState(state, meta = {}, opts = {}) {
  if (typeof state !== "string" || state === "") throw new TypeError("writeOutboxEraState needs a state name");
  const path = syncOutboxEraPath(opts);
  if (state !== "converted" && readOutboxEraState(opts).state === "converted") return false;
  const body = { v: 1, state, at: meta.at || new Date().toISOString() };
  if (meta.reason) body.reason = String(meta.reason).slice(0, 300);
  writeLedgerFile(path, body);
  return true;
}

// ─── the ledger ───────────────────────────────────────────────────────────

const ENTRY_STATES = Object.freeze(["queued", "sending", "refused"]);

function emptyLedger(path, { exists = false, corrupt = false, unsafe = false } = {}) {
  return { path, exists, corrupt, unsafe, next: 0, entries: {}, hw: {}, window_set: {} };
}

/** One entry as the ledger may hold it, or null when its shape is not one this module writes. */
function cleanEntry(uuid, entry) {
  if (typeof uuid !== "string" || uuid === "" || !isPlainObject(entry)) return null;
  if (!ENTRY_STATES.includes(entry.state)) return null;
  const out = { state: entry.state, g: Number(entry.g) };
  if (!Number.isSafeInteger(out.g) || out.g < 1) return null;
  out.at = typeof entry.at === "string" ? entry.at : null;
  if (entry.state === "queued") {
    if (typeof entry.table !== "string" || typeof entry.op !== "string") return null;
    out.table = entry.table;
    out.op = entry.op;
    out.row_sha256 = typeof entry.row_sha256 === "string" ? entry.row_sha256 : null;
    out.author = typeof entry.author === "string" ? entry.author : null;
    // §2.4: a queued entry whose id is outside the high-water window waits as `blocked: "id-range"`
    // and is re-checked every drain pass.
    if (typeof entry.blocked === "string" && entry.blocked !== "") out.blocked = entry.blocked;
  }
  if (entry.state === "sending") {
    out.mac = typeof entry.mac === "string" ? entry.mac : null;
    out.sent_at = typeof entry.sent_at === "string" ? entry.sent_at : null;
    out.delivered = isPlainObject(entry.delivered) ? entry.delivered : {};
  }
  if (entry.state === "refused") {
    out.reason = typeof entry.reason === "string" ? entry.reason : null;
  }
  return out;
}

/** One deploy-window snapshot entry: a decimal outbox id and a 64-hex digest, exactly as written. */
const WINDOW_ID_RE = /^[1-9][0-9]{0,15}$/;
const WINDOW_DIGEST_RE = /^[0-9a-f]{64}$/;

/**
 * The ledger's `window_set`, or null when the shape is not the one this module writes.
 *
 * A `window_set` is the deploy-window snapshot: `{<outbox id>: <digest>}`, at most
 * `OUTBOX_WINDOW_CAP` entries. Anything else — an array, a nested object, a non-hex digest, an id
 * that is not a decimal integer, more than the cap — is DAMAGE, not an empty snapshot: the caller
 * then reads the whole ledger as corrupt, which holds everything instead of quietly declaring the
 * owner's deploy-window class empty (and inviting "send anyway" on rows nobody snapshotted).
 */
function cleanWindowSet(value) {
  if (value === undefined) return {};
  if (!isPlainObject(value)) return null;
  const keys = Object.keys(value);
  if (keys.length > OUTBOX_WINDOW_CAP) return null;
  const out = {};
  for (const key of keys) {
    const digest = value[key];
    if (!WINDOW_ID_RE.test(key)) return null;
    if (typeof digest !== "string" || !WINDOW_DIGEST_RE.test(digest)) return null;
    out[key] = digest;
  }
  return out;
}

/** This file's schema. An entry of an unknown shape is dropped (it then reads as MISSING). */
function parseLedger(doc, path) {
  if (doc === null) return { corrupt: false, state: emptyLedger(path) };
  const next = Number(doc.next === undefined ? 0 : doc.next);
  const entries = doc.entries === undefined ? {} : doc.entries;
  const hw = doc.hw === undefined ? {} : doc.hw;
  const windowSet = cleanWindowSet(doc.window_set);
  if (windowSet === null) return { corrupt: true };
  if (!Number.isSafeInteger(next) || next < 0 || !isPlainObject(entries) || !isPlainObject(hw) || !isPlainObject(windowSet)) {
    return { corrupt: true };
  }
  const cleanEntries = {};
  for (const [uuid, entry] of Object.entries(entries)) {
    const e = cleanEntry(uuid, entry);
    if (e) cleanEntries[uuid] = e;
  }
  const cleanHw = {};
  for (const [table, value] of Object.entries(hw)) {
    if (!SYNC_ID_TABLES.includes(table)) continue;
    if (!Number.isSafeInteger(value) || value < 0) continue;
    cleanHw[table] = Math.min(value, SYNC_ID_ABSOLUTE_MAX);
  }
  return { corrupt: false, state: { path, exists: true, corrupt: false, unsafe: false, next, entries: cleanEntries, hw: cleanHw, window_set: windowSet } };
}

/** The exact body the ledger file holds. */
function ledgerBody(state) {
  return { v: 1, next: state.next, entries: state.entries, hw: state.hw, window_set: state.window_set, updated_at: new Date().toISOString() };
}

let missingLoudAt = 0;
/** One line per 24 h: the ledger is missing, so nothing is sealed until it is restored. */
function noteLedgerMissing(path) {
  const t = Date.now();
  if (t - missingLoudAt <= 24 * 60 * 60 * 1000) return;
  missingLoudAt = t;
  console.error(`[sync-outbox] ${path} is missing, so no sync change is sealed or sent until the sync record is restored from the instance's backups.`);
}

/**
 * Read the host ledger. ENOENT is "no file"; an unreadable file THROWS; damage is reported in the
 * result (`corrupt` / `unsafe`) and every caller fails closed on it.
 */
export function readSyncOutboxLedger(opts = {}) {
  const path = syncOutboxLedgerPath(opts);
  const st = readLedgerFile(path, { label: "sync outbox ledger", unreadableCode: "SYNC_OUTBOX_LEDGER_UNREADABLE" });
  if (st.unsafe) return emptyLedger(path, { exists: true, unsafe: true });
  if (st.corrupt) return emptyLedger(path, { exists: true, corrupt: true });
  if (!st.exists) return emptyLedger(path);
  const parsed = parseLedger(st.doc, path);
  return parsed.corrupt ? emptyLedger(path, { exists: true, corrupt: true }) : parsed.state;
}

/** Read-modify-write the ledger under its lock (the shared file engine owns the lock and the write). */
function updateOutboxLedger(opts, mutate, { allowCreate = false } = {}) {
  const path = syncOutboxLedgerPath(opts);
  return updateLedger(path, (state) => {
    const res = mutate(state);
    if (res && res.write === false) return { write: false, value: res.value };
    return { doc: ledgerBody(state), value: res?.value };
  }, {
    parse: (doc, meta) => (meta.exists ? parseLedger(doc, path) : { corrupt: false, state: emptyLedger(path) }),
    allowCreate,
    label: "sync outbox ledger",
    codes: {
      unreadable: "SYNC_OUTBOX_LEDGER_UNREADABLE",
      corrupt: "SYNC_OUTBOX_LEDGER_CORRUPT",
      missing: "SYNC_OUTBOX_LEDGER_MISSING",
      locked: "SYNC_OUTBOX_LEDGER_LOCKED",
    },
    onMissing: noteLedgerMissing,
  });
}

/** May a call create a missing ledger? Only before the era is converted. */
const mayCreateLedger = (opts) => readOutboxEraState(opts).state !== "converted";

/**
 * Plan one ledger entry for a row about to be written: a fresh `entry_uuid`, the next generation
 * from the never-lowered counter, and a `queued` entry — written and fsynced BEFORE the INSERT.
 * @returns {{entryUuid: string, generation: number, at: string}}
 */
export function planOutboxEntry({ table, op, row_sha256, author }, opts = {}) {
  return updateOutboxLedger(opts, (state) => {
    const generation = state.next + 1;
    const entryUuid = randomBytes(16).toString("hex");
    const at = new Date().toISOString();
    state.next = generation;
    state.entries[entryUuid] = { state: "queued", g: generation, at, table, op, row_sha256, author };
    return { value: { entryUuid, generation, at } };
  }, { allowCreate: mayCreateLedger(opts) });
}

/** The write did not land: drop the planned entry (only while it is still this plan's, unspent). */
export function abandonOutboxEntry(entryUuid, generation, opts = {}) {
  try {
    return updateOutboxLedger(opts, (state) => {
      const e = state.entries[entryUuid];
      if (!e || e.g !== generation || e.state !== "queued") return { write: false, value: false };
      delete state.entries[entryUuid];
      return { value: true };
    });
  } catch {
    return false;
  }
}

// ─── the MAC ──────────────────────────────────────────────────────────────

/**
 * The canonical MAC input for one row (§2.2). Values are taken AS STORED — nothing is coerced, so a
 * row whose types are not the writer's cannot verify as a coerced reading of itself (verification
 * refuses such a row first, `row-types`).
 *
 * @param {object} row a stored `sync_outbox` row (or the writer's plan of one)
 * @param {{originInstanceId: string}} opts the instance this row was written on
 * @returns {string} canonical JSON
 */
export function canonicalOutboxTuple(row, { originInstanceId } = {}) {
  const rowJson = typeof row?.row_json === "string" ? row.row_json : "";
  return canonicalJson({
    v: SYNC_OUTBOX_MAC_VERSION,
    entry_uuid: asIs(row?.entry_uuid),
    table_name: asIs(row?.table_name),
    op: asIs(row?.op),
    row_sha256: sha256hex(rowJson),
    lamport_ts: asIs(row?.lamport_ts),
    origin_instance_id: asIs(originInstanceId),
    created_at: asIs(row?.created_at),
    author: asIs(row?.author),
    generation: asIs(row?.outbox_generation ?? row?.generation),
  });
}

/** `"h1." + keyId + "." + hex(HMAC-SHA256(K_sync, domain + tuple))`. */
export function macOutboxTuple(tupleJson, key) {
  const mac = createHmac("sha256", key).update(SYNC_OUTBOX_MAC_DOMAIN + tupleJson).digest("hex");
  return `h1.${syncOutboxKeyId(key)}.${mac}`;
}

const H1_STORED = /^h1\.([0-9a-f]{16})\.([0-9a-f]{64})$/;
const intAtLeast1 = (v) => Number.isSafeInteger(v) && v >= 1;
const strPresent = (v) => typeof v === "string" && v !== "";

/** Are the stored columns exactly the types the writer stores? */
function outboxRowTypesOk(row) {
  return strPresent(row.entry_uuid)
    && strPresent(row.table_name)
    && typeof row.op === "string" && OUTBOX_OPS.includes(row.op)
    && typeof row.row_json === "string"
    && intAtLeast1(row.lamport_ts)
    && strPresent(row.author)
    && strPresent(row.created_at)
    && intAtLeast1(row.outbox_generation);
}

function safeEqualHex(a, b) {
  const left = Buffer.from(String(a), "utf8");
  const right = Buffer.from(String(b), "utf8");
  if (left.length === 0 || left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/**
 * Is this row one a key holder wrote, unchanged? Synchronous, never throws.
 *
 * @param {object} row a stored `sync_outbox` row
 * @param {{originInstanceId?: string}} [opts]
 * @returns {{ok: boolean, reason: string, hold?: boolean}} `hold: true` means "cannot judge now":
 *   no MAC (an unsealed row is HELD for owner review, never refused), a MAC under another key id
 *   (a key reset: also held), or no usable key at all.
 */
export function verifyOutboxRow(row, opts = {}) {
  if (!isPlainObject(row)) return { ok: false, reason: "row-types" };
  const mac = strPresent(row.outbox_mac) ? row.outbox_mac : null;
  if (!mac) return { ok: false, reason: "no-mac", hold: true };
  if (!outboxRowTypesOk(row)) return { ok: false, reason: "row-types" };
  const h1 = H1_STORED.exec(mac);
  if (!h1) return { ok: false, reason: "mac-invalid" };
  const loaded = loadOutboxKey(opts);
  if (!loaded.ok) return { ok: false, reason: loaded.reason, hold: true };
  if (h1[1] !== syncOutboxKeyId(loaded.key)) return { ok: false, reason: "foreign-mac", hold: true };
  let originInstanceId;
  try {
    originInstanceId = opts.originInstanceId || getOrCreateLocalInstanceId();
  } catch {
    return { ok: false, reason: "origin-unavailable", hold: true };
  }
  const tuple = canonicalOutboxTuple(row, { originInstanceId });
  const expected = macOutboxTuple(tuple, loaded.key);
  const expectedMac = H1_STORED.exec(expected)?.[2] ?? "";
  if (!safeEqualHex(expectedMac, h1[2])) return { ok: false, reason: "mac-mismatch" };
  return { ok: true, reason: "mac" };
}

// ─── the id range (N1, N5) ────────────────────────────────────────────────

/** A table's high-water mark, or null when unset (nothing is in range then). Never throws. */
export function outboxHighWater(table, opts = {}) {
  if (!SYNC_ID_TABLES.includes(table)) return null;
  let hw;
  try {
    hw = readSyncOutboxLedger(opts).hw?.[table];
  } catch {
    return null; // unreadable ledger: nothing can be judged, so nothing is in range
  }
  return Number.isSafeInteger(hw) ? hw : null;
}

/**
 * Seed or raise a table's high-water mark. Never lowers it, and never above S28's absolute bound.
 * (The boot converter seeds it; the owner's `--raise-hw` raises it.)
 * @returns {number} the effective value
 */
export function setOutboxHighWater(table, value, opts = {}) {
  if (!SYNC_ID_TABLES.includes(table)) {
    throw new TypeError(`setOutboxHighWater: ${String(table)} has no integer id range`);
  }
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError("setOutboxHighWater: the high-water mark must be a non-negative safe integer");
  }
  const capped = Math.min(value, SYNC_ID_ABSOLUTE_MAX);
  return updateOutboxLedger(opts, (state) => {
    const current = state.hw[table];
    const next = Number.isSafeInteger(current) ? Math.max(current, capped) : capped;
    if (next === current) return { write: false, value: next };
    state.hw[table] = next;
    return { value: next };
  }, { allowCreate: mayCreateLedger(opts) });
}

/**
 * Is `id` inside `[1, min(hw + 1000, 2^40)]` for this table? A table outside the five integer-id
 * tables is not judged by this rule (it answers true). An UNSET high-water mark blocks everything
 * for its table — fail closed (§2.4's seed rule).
 */
export function idInRange(table, id, opts = {}) {
  if (!SYNC_ID_TABLES.includes(table)) return true;
  const hw = outboxHighWater(table, opts);
  if (!Number.isSafeInteger(hw)) return false;
  if (!Number.isSafeInteger(id) || id < 1) return false;
  return id <= Math.min(hw + SYNC_ID_RANGE_STEP, SYNC_ID_ABSOLUTE_MAX);
}

/**
 * The next id a HOST writer may use for `table`: the smallest value above the high-water mark
 * (normally hw + 1), `after` + 1 when retrying after a UNIQUE conflict with a concurrent writer.
 * Never above `min(hw + 1000, 2^40)`.
 *
 * A sandboxed writer has no allocator and keeps AUTOINCREMENT; the door judges ITS ids.
 */
export function allocateId(table, { after, occupied, ...opts } = {}) {
  if (!SYNC_ID_TABLES.includes(table)) {
    throw new TypeError(`allocateId: ${String(table)} has no integer id range`);
  }
  const hw = outboxHighWater(table, opts);
  if (!Number.isSafeInteger(hw)) {
    throw new SyncOutboxSealError(
      "SYNC_OUTBOX_HW_UNSET",
      `the sync id high-water mark for ${table} is not set (the boot converter seeds it after the sequence check); no id can be allocated`,
    );
  }
  const base = Number.isSafeInteger(after) && after > hw ? after : hw;
  const cap = Math.min(hw + SYNC_ID_RANGE_STEP, SYNC_ID_ABSOLUTE_MAX);
  // A slot can be OCCUPIED without the mark knowing: rows a paired peer sent (an inbound apply writes
  // the wire id and never advances this mark), or a row that predates the mark. `withAllocatedId`
  // reads the window's occupied ids first, so the first slot it names is one that is really free —
  // that is what keeps a local write working after a peer's rows filled `hw + 1 … hw + n`.
  const taken = occupied instanceof Set ? occupied : new Set(Array.isArray(occupied) ? occupied : []);
  let id = base + 1;
  while (taken.has(id)) id += 1;
  if (id > cap) {
    throw new SyncOutboxSealError(
      "SYNC_OUTBOX_ID_RANGE_EXHAUSTED",
      `every id in (${hw}, ${cap}] for ${table} is taken; the owner can raise the high-water mark`,
    );
  }
  return id;
}

// ─── the drain's lifecycle (§2.4/§2.5) ───────────────────────────────────

/** The 10-minute window after which a queued/sending entry counts as stuck (§2.4 I1). */
export const OUTBOX_STUCK_MS = 10 * 60 * 1000;
/** A refused entry is kept this long (evidence for the owner), then pruned. */
export const OUTBOX_REFUSED_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
/** `enforceOutboxCap`'s limit on LIVE (queued/sending) entries (§2.6). */
export const OUTBOX_CAP = 10000;
/** The deploy-window snapshot's cap (§2.5): past this the close refuses instead of truncating. */
export const OUTBOX_WINDOW_CAP = 5000;

/**
 * The ledger as the DRAIN must see it: entries, plus a verdict on whether anything may be judged at
 * all. A missing, unreadable, corrupt or unsafe ledger, or an unreadable file, is a HOLD — never
 * "empty" (an empty ledger would read as "every row is a replay" and refuse the owner's queue).
 *
 * @returns {{ok: true, entries: object, hw: object, windowSet: object} | {ok: false, reason: string}}
 */
export function outboxLedgerState(opts = {}) {
  let led;
  try {
    led = readSyncOutboxLedger(opts);
  } catch (err) {
    return { ok: false, reason: String(err?.code || "ledger-unreadable") };
  }
  if (led.unsafe) return { ok: false, reason: "ledger-unsafe" };
  if (led.corrupt) return { ok: false, reason: "ledger-corrupt" };
  if (!led.exists) return { ok: false, reason: "ledger-missing" };
  return { ok: true, entries: led.entries, hw: led.hw, windowSet: led.window_set };
}

/** One entry, or `{ok: false, reason: "missing"}` — a missing entry is a replay (§2.4). */
export function outboxEntryState(entryUuid, opts = {}) {
  const led = outboxLedgerState(opts);
  if (!led.ok) return { ok: false, reason: led.reason };
  const entry = led.entries[entryUuid];
  return entry ? { ok: true, entry } : { ok: false, reason: "missing" };
}

/**
 * The deploy-window snapshot (§2.5): `{ok: true, windowSet}` with `{<outbox id>: <64-hex digest>}`.
 *
 * A ledger nothing can read answers `{ok: false}`; every caller then treats EVERY held row as
 * post-window (the safe class: membership is display only — "send anyway" always needs the owner's
 * digest either way).
 * @returns {{ok: true, windowSet: object} | {ok: false, reason: string}}
 */
export function readOutboxWindowSet(opts = {}) {
  const led = outboxLedgerState(opts);
  if (!led.ok) return { ok: false, reason: led.reason };
  const out = {};
  for (const [id, digest] of Object.entries(led.windowSet || {})) {
    // Only the shape this module writes is a member: an id as its decimal string, a 64-hex digest.
    if (!/^[1-9][0-9]{0,15}$/.test(id)) continue;
    if (typeof digest !== "string" || !/^[0-9a-f]{64}$/.test(digest)) continue;
    out[id] = digest;
  }
  return { ok: true, windowSet: out };
}

/**
 * REPLACE the deploy-window snapshot with exactly `set` (`{<outbox id>: <64-hex digest>}`).
 *
 * A set larger than `OUTBOX_WINDOW_CAP` (or one holding an entry of another shape) is REFUSED whole
 * — the snapshot is either the complete deploy-window class or unchanged, never a truncation of it.
 * A missing ledger is created only before the era is converted, exactly like every other write here.
 *
 * @returns {{ok: true, count: number} | {ok: false, reason: "too-many"|"shape"|string, count?: number}}
 */
export function closeOutboxWindow(set, opts = {}) {
  const entries = Object.entries(isPlainObject(set) ? set : {});
  if (entries.length > OUTBOX_WINDOW_CAP) return { ok: false, reason: "too-many", count: entries.length };
  const clean = {};
  for (const [id, digest] of entries) {
    if (!/^[1-9][0-9]{0,15}$/.test(id)) return { ok: false, reason: "shape" };
    if (typeof digest !== "string" || !/^[0-9a-f]{64}$/.test(digest)) return { ok: false, reason: "shape" };
    clean[id] = digest;
  }
  return updateOutboxLedger(opts, (state) => {
    state.window_set = clean;
    return { value: { ok: true, count: entries.length } };
  }, { allowCreate: mayCreateLedger(opts) });
}

/**
 * SPEND an entry: `queued` → `sending`, written and fsynced BEFORE the caller's first `emitChange`
 * (§2.4). Idempotent for the same MAC; anything else is a replay (a row whose entry is already
 * refused, or whose `sending` MAC differs, is not the row that was written here).
 *
 * @returns {{ok: boolean, reason: string}} `reason` is "spent" | "already" | "replay"
 */
export function spendOutboxEntry(entryUuid, { mac } = {}, opts = {}) {
  if (typeof entryUuid !== "string" || entryUuid === "") return { ok: false, reason: "replay" };
  try {
    return updateOutboxLedger(opts, (state) => {
      const e = state.entries[entryUuid];
      if (!e) return { write: false, value: { ok: false, reason: "replay" } };
      if (e.state === "sending") {
        return { write: false, value: e.mac === mac ? { ok: true, reason: "already" } : { ok: false, reason: "replay" } };
      }
      if (e.state !== "queued") return { write: false, value: { ok: false, reason: "replay" } };
      state.entries[entryUuid] = {
        state: "sending", g: e.g, at: e.at, mac: mac ?? null,
        sent_at: new Date().toISOString(), delivered: {},
      };
      return { value: { ok: true, reason: "spent" } };
    });
  } catch (err) {
    return { ok: false, reason: String(err?.code || "ledger-unwritable") };
  }
}

/** Record the peers a change REALLY reached, in the ledger's `delivered` set. */
export function recordOutboxDelivery(entryUuid, peers = [], opts = {}) {
  const ids = (Array.isArray(peers) ? peers : []).filter((p) => typeof p === "string" && p !== "");
  if (ids.length === 0) return { ok: true, delivered: {} };
  try {
    return updateOutboxLedger(opts, (state) => {
      const e = state.entries[entryUuid];
      if (!e || e.state !== "sending") return { write: false, value: { ok: false, delivered: e?.delivered || {} } };
      const delivered = { ...(e.delivered || {}) };
      let changed = false;
      for (const id of ids) {
        if (delivered[id] !== true) { delivered[id] = true; changed = true; }
      }
      if (!changed) return { write: false, value: { ok: true, delivered } };
      state.entries[entryUuid] = { ...e, delivered };
      return { value: { ok: true, delivered } };
    });
  } catch (err) {
    return { ok: false, delivered: {}, reason: String(err?.code || "ledger-unwritable") };
  }
}

/** DONE: the row is delivered to every target (or was never deliverable) — drop the entry. */
export function finishOutboxEntry(entryUuid, opts = {}) {
  if (typeof entryUuid !== "string" || entryUuid === "") return false;
  try {
    return updateOutboxLedger(opts, (state) => {
      if (!state.entries[entryUuid]) return { write: false, value: false };
      delete state.entries[entryUuid];
      return { value: true };
    });
  } catch {
    return false;
  }
}

/**
 * Terminal refusal of an entry a writer created (replay, bad MAC on a recorded uuid, cap-evicted,
 * an exhausted id range) — kept as evidence, pruned after 7 days. Returns false when there is no
 * entry, which is the N3 case: the refusal is counted in gateway memory only.
 *
 * A DISCARDED held row never reaches here: its `entry_uuid` is bot-chosen, so the review deletes only
 * the row and leaves an orphaned queued entry to the sweep (see `sync-outbox-review.js`).
 */
export function refuseOutboxEntry(entryUuid, reason, opts = {}) {
  if (typeof entryUuid !== "string" || entryUuid === "") return false;
  try {
    return updateOutboxLedger(opts, (state) => {
      const e = state.entries[entryUuid];
      if (!e) return { write: false, value: false };
      state.entries[entryUuid] = { state: "refused", g: e.g, at: e.at, reason: String(reason || "refused") };
      return { value: true };
    });
  } catch {
    return false;
  }
}

/** Mark a queued entry blocked (an out-of-range id), so the drain re-checks it every pass. */
export function markOutboxBlocked(entryUuid, blocked, opts = {}) {
  if (typeof entryUuid !== "string" || entryUuid === "") return false;
  try {
    return updateOutboxLedger(opts, (state) => {
      const e = state.entries[entryUuid];
      if (!e || e.state !== "queued") return { write: false, value: false };
      if (e.blocked === blocked) return { write: false, value: true };
      state.entries[entryUuid] = { ...e, blocked };
      return { value: true };
    });
  } catch {
    return false;
  }
}

/**
 * The liveness sweep (I1: the ledger, never `claimed_at` or `refused_at`).
 *
 *   - a `queued`/`sending` entry with no outbox row and older than `orphanMs` is PRUNED ("not sent"):
 *     the row was deleted by hand, or the writer crashed between the ledger write and its INSERT;
 *   - an entry `queued`/`sending` for longer than `orphanMs` whose delivery is incomplete for a peer
 *     that is ARMED right now is STUCK (the bell);
 *   - a `refused` entry older than `refusedRetentionMs` is pruned.
 *
 * @param {{present?: Set<string>, armed?: string[], now?: number, orphanMs?: number,
 *          refusedRetentionMs?: number}} o
 * @returns {{pruned: string[], stuck: string[], refusedPruned: number, hold: string|null}}
 */
export function sweepOutboxLedger({ present = new Set(), armed = [], now = Date.now(), orphanMs = OUTBOX_STUCK_MS, refusedRetentionMs = OUTBOX_REFUSED_RETENTION_MS } = {}, opts = {}) {
  const presentSet = present instanceof Set ? present : new Set(present || []);
  const armedList = (Array.isArray(armed) ? armed : []).filter((p) => typeof p === "string" && p !== "");
  const out = { pruned: [], stuck: [], refusedPruned: 0, hold: null };
  try {
    updateOutboxLedger(opts, (state) => {
      let changed = false;
      for (const [uuid, e] of Object.entries(state.entries)) {
        const at = Date.parse(e.at || "");
        const age = Number.isFinite(at) ? now - at : Infinity;
        if (e.state === "refused") {
          if (age > refusedRetentionMs) {
            delete state.entries[uuid];
            out.refusedPruned += 1;
            changed = true;
          }
          continue;
        }
        if (!presentSet.has(uuid)) {
          if (age > orphanMs) {
            delete state.entries[uuid];
            out.pruned.push(uuid);
            changed = true;
          }
          continue;
        }
        if (age > orphanMs && armedList.length > 0) {
          const delivered = e.delivered || {};
          if (armedList.some((peer) => delivered[peer] !== true)) out.stuck.push(uuid);
        }
      }
      if (!changed) return { write: false, value: out };
      return { value: out };
    });
  } catch (err) {
    out.hold = String(err?.code || "ledger-unwritable");
  }
  return out;
}

/**
 * §2.6 — the outbox cap counts only rows whose ledger entry is `queued` or `sending`, and evicts only
 * a VERIFIED victim: its entry moves to refused (`cap-evicted`) and only then is the source row's
 * lamport NULLed. A flood of unsealed rows can therefore never evict a sealed one, and never NULLs a
 * stamp a bot chose.
 *
 * @returns {Promise<{count: number, evicted: number, victim?: number, table?: string, hold?: string}>}
 */
export async function enforceOutboxCap(db, cap = OUTBOX_CAP, opts = {}) {
  if (!db || typeof db.execute !== "function") throw new TypeError("enforceOutboxCap needs a db client");
  const led = outboxLedgerState(opts);
  if (!led.ok) return { count: 0, evicted: 0, hold: led.reason };
  const live = Object.entries(led.entries).filter(([, e]) => e.state === "queued" || e.state === "sending");
  if (live.length < cap) return { count: live.length, evicted: 0 };

  const liveUuids = new Set(live.map(([uuid]) => uuid));
  const PAGE = 200;
  let offset = 0;
  for (;;) {
    const { rows } = await db.execute({
      sql: `SELECT * FROM sync_outbox WHERE outbox_mac IS NOT NULL AND refused_at IS NULL
            ORDER BY id ASC LIMIT ${PAGE} OFFSET ?`,
      args: [offset],
    });
    if (!rows || rows.length === 0) return { count: live.length, evicted: 0, hold: "no-verified-victim" };
    for (const row of rows) {
      if (!liveUuids.has(row.entry_uuid)) continue;
      if (!verifyOutboxRow(row, opts).ok) continue; // only a VERIFIED victim
      if (!refuseOutboxEntry(row.entry_uuid, "cap-evicted", opts)) continue;
      await db.execute({ sql: "DELETE FROM sync_outbox WHERE id = ?", args: [row.id] });
      let sourceRow = null;
      try { sourceRow = JSON.parse(row.row_json); } catch { sourceRow = null; }
      if (sourceRow) {
        const origin = row.table_name === "dashboard_settings" && !(await settingsOriginReady(db))
          ? NO_ORIGIN_COLUMN : undefined;
        const nullStmt = stampSql(row.table_name, sourceRow, null, origin);
        if (nullStmt) await db.execute(nullStmt);
      }
      return { count: live.length, evicted: 1, victim: Number(row.id), table: row.table_name };
    }
    offset += rows.length;
  }
}

// ─── the writer (the ONE place a sync_outbox row is inserted) ──────────────

const INSERT_COLUMNS = ["table_name", "op", "row_json", "lamport_ts", "entry_uuid", "author", "outbox_mac",
  "outbox_generation", "created_at"];
const INSERT_SQL = `INSERT INTO sync_outbox (${INSERT_COLUMNS.join(", ")}) VALUES (${INSERT_COLUMNS.map(() => "?").join(", ")})`;

/**
 * Seal and queue ONE sync change.
 *
 * `entry` = `{table, op, row, author, rowJson?}`:
 *   - `row` is the wire row the emit site built (already stripped of local-only columns by the
 *     caller, exactly as the live path would send it);
 *   - `rowJson` (optional) is the payload's EXACT bytes. The owner's "send anyway" passes the bytes
 *     it showed and digested, so the MAC covers what was reviewed rather than a re-serialisation of
 *     it (§2.5, N4 iv). It is used as given for every table this module does not transform
 *     (`dashboard_settings` restamps its origin, so it always serialises its own row);
 *   - `author` is `"owner"`, `"bot:<id>"` or `"owner-approved"` — LOCAL only, recorded in the
 *     column and the ledger.
 *
 * Order (§2.2/§2.4): the lamport is minted first, the ledger `queued` entry is written, the MAC is
 * computed, and only then does one batch run `[seed, floor, literal stamp, INSERT]`. A batch that
 * fails abandons its ledger entry and throws.
 *
 * PRESERVE MODE (`entry.lamportTs`): a re-queue of an already-stamped row (grackle's import, a
 * conflict restore) keeps the lamport it already has — the same rule the live path's preserve mode
 * applies. Nothing is minted; the counter is floored at the given value, never regressed.
 *
 * After a successful write, §2.4's ADVANCE runs — for an INSERT only (I2): an in-range id moves that
 * table's high-water mark to its own id, so the next `allocateId` moves on and the id stays inside
 * the window. An update or a delete carrying a far-ahead id must never move the mark: nothing new
 * was inserted at that id.
 *
 * AN UNPINNED PROCESS DOES NOT SEAL (I4). `<data dir>/instance-id` is persisted only by a process
 * that may own it; a stdio child launched with a non-default CROW_HOME and neither CROW_DATA_DIR nor
 * CROW_DB_PATH gets a per-process, unpinned id instead (servers/gateway/instance-registry.js). A row
 * sealed under that id would carry an `origin_instance_id` the gateway's drain cannot reproduce, so
 * every such row would be refused as `mac-mismatch` at the drain — forever. So this process writes
 * the row UNSEALED instead: it is held for owner review (exactly like a row from an older release),
 * never sent, and never mistaken for a forgery. One log line per 24 h says why.
 *
 * @returns {Promise<{queued: true, lamport: number, entryUuid: string, generation: number, mac: string}>}
 *   An unsealed (held) write answers `{queued: true, unsealed: true, lamport}` and has no
 *   `entryUuid`/`mac`: no ledger entry is created for a row no writer sealed (N3).
 */
export async function insertSealed(db, { table, op, row, author, originInstanceId, lamportTs, rowJson: exactBytes } = {}, opts = {}) {
  if (!db || typeof db.batch !== "function") throw new TypeError("insertSealed needs a db client");
  if (!strPresent(table)) throw new TypeError("insertSealed needs a table name");
  if (!OUTBOX_OPS.includes(op)) throw new TypeError(`insertSealed: op must be one of ${OUTBOX_OPS.join(", ")}`);
  if (!isPlainObject(row)) throw new TypeError("insertSealed needs the row object");
  if (!strPresent(author)) throw new TypeError("insertSealed needs an author ('owner', 'bot:<id>' or 'owner-approved')");

  // The key FIRST: without it no row is written at all (and the ledger is left untouched).
  const loaded = loadOutboxKey(opts);
  if (!loaded.ok) {
    throw new SyncOutboxSealError(
      "SYNC_OUTBOX_KEY_UNAVAILABLE",
      `the sync outbox key is not usable here (${loaded.reason}); nothing was written`,
    );
  }

  const instanceId = originInstanceId || getOrCreateLocalInstanceId();
  // I4: an id this process minted for itself and never persisted is not one the gateway can verify.
  const unpinned = !originInstanceId && isUnpinnedInstanceId(instanceId);
  const preserveLamport = Number.isFinite(Number(lamportTs)) && lamportTs !== null && lamportTs !== undefined
    ? Number(lamportTs) : null;

  // A synced setting carries its writer in the ROW. A fresh local write names this Crow; a
  // preserve-mode re-queue keeps what the caller read from the row (never restamped here, never
  // invented) — the same rule the live path applies. The payload that gets hashed is the
  // transformed row.
  const isSettings = table === "dashboard_settings";
  const originReady = isSettings ? await settingsOriginReady(db) : await ensureLamportOriginColumn(db, table);
  let wireRow = row;
  if (isSettings) {
    wireRow = { ...row };
    if (preserveLamport !== null) wireRow.lamport_origin = normalizeLamportOrigin(row.lamport_origin);
    else if (originReady) wireRow.lamport_origin = instanceId;
    else delete wireRow.lamport_origin;
  }
  const rowJson = !isSettings && typeof exactBytes === "string" && exactBytes !== ""
    ? exactBytes
    : JSON.stringify(wireRow);
  const rowSha = sha256hex(rowJson);
  const createdAt = sqliteNow();

  // 1. the lamport (one atomic UPDATE … RETURNING; a gap here is harmless) — or, in preserve mode,
  //    the value the caller already stamped the row with.
  const lamport = preserveLamport !== null ? preserveLamport : await mintLamport(db, instanceId);

  // The row stamp (skipped on delete/erase or a shape mismatch), shared by both write shapes below.
  const stampStatements = [seedCounterSql(instanceId), floorCounterSql(instanceId, lamport)];
  if (op !== "delete" && op !== "erase") {
    // dashboard_settings: a preserve-mode re-delivery keeps its ORIGINAL origin (NO_ORIGIN_COLUMN
    // puts no origin in the statement at all); a fresh local write names this Crow when the column
    // is there. Ramble's LWW tables pass this Crow's id for both modes, as they always have.
    const stampOrigin = isSettings
      ? (preserveLamport !== null ? NO_ORIGIN_COLUMN : (originReady ? instanceId : NO_ORIGIN_COLUMN))
      : (originReady ? instanceId : undefined);
    const stamp = stampSql(table, wireRow, lamport, stampOrigin);
    if (stamp) stampStatements.push(stamp);
  }

  // I4: no pinned instance id here → an UNSEALED row, held for the owner, never a MAC the gateway's
  // drain would refuse as a forgery. No ledger entry: only a sealed writer creates one (N3).
  if (unpinned) {
    noteUnpinnedInstance();
    await db.batch([...stampStatements, {
      sql: INSERT_SQL,
      args: [table, op, rowJson, lamport, null, author, null, null, createdAt],
    }]);
    return { queued: true, unsealed: true, lamport };
  }

  // 2. the ledger entry, BEFORE the INSERT.
  const plan = planOutboxEntry({ table, op, row_sha256: rowSha, author }, opts);

  // 3. the MAC over the sealed tuple.
  let mac;
  try {
    mac = macOutboxTuple(canonicalOutboxTuple({
      entry_uuid: plan.entryUuid,
      table_name: table,
      op,
      row_json: rowJson,
      lamport_ts: lamport,
      created_at: createdAt,
      author,
      outbox_generation: plan.generation,
    }, { originInstanceId: instanceId }), loaded.key);
  } catch (err) {
    abandonOutboxEntry(plan.entryUuid, plan.generation, opts);
    throw err;
  }

  // 4. ONE atomic batch: seed, floor (never a fresh mint), the row stamp, and the sealed INSERT, all
  // carrying the SAME literal lamport.
  const statements = [...stampStatements];
  statements.push({
    sql: INSERT_SQL,
    args: [table, op, rowJson, lamport, plan.entryUuid, author, mac, plan.generation, createdAt],
  });

  try {
    await db.batch(statements);
  } catch (err) {
    abandonOutboxEntry(plan.entryUuid, plan.generation, opts);
    throw err;
  }
  // The row is written: §2.4's advance is best effort (a failed counter write must not report the
  // change as un-queued — the row IS queued, and the next write retries the mark). INSERTS ONLY
  // (I2): an update or a delete of a far-ahead id must never move the mark.
  if (op === "insert") advanceHighWaterForRow(table, wireRow, opts);
  return { queued: true, lamport, entryUuid: plan.entryUuid, generation: plan.generation, mac };
}

let unpinnedLoggedAt = 0;
/** One line per 24 h: this process has no pinned instance id, so its changes stay local (held). */
function noteUnpinnedInstance() {
  const t = Date.now();
  if (t - unpinnedLoggedAt <= 24 * 60 * 60 * 1000) return;
  unpinnedLoggedAt = t;
  console.warn(
    "[sync-outbox] this process has no pinned instance id (a non-default CROW_HOME with no CROW_DATA_DIR "
      + "or CROW_DB_PATH), so the change was queued UNSEALED and is held for the owner's review; it is not "
      + "sent, and it is not a forgery",
  );
}
/** Test seam: forget the once-per-24-h unpinned notice. */
export function _resetUnpinnedInstanceNoticeForTest() {
  unpinnedLoggedAt = 0;
}

/**
 * §2.4's ADVANCE: an IN-RANGE id moves its table's high-water mark to the id just written, so the
 * next `allocateId` returns the next slot and the row stays inside `[1, min(hw + 1000, 2^40)]`.
 *
 * A row whose id is already out of the window never moves it (an out-of-range id is blocked at the
 * drain, and letting it drag hw up would block every honest write behind it). Best effort by
 * contract: the row is already written and sealed, so a ledger failure here is not reported as a
 * failed write.
 *
 * @returns {number|null} the effective high-water mark, or null when nothing was judged
 */
export function advanceHighWaterForRow(table, row, opts = {}) {
  if (!SYNC_ID_TABLES.includes(table)) return null;
  const id = Number(row?.id);
  if (!Number.isSafeInteger(id) || id < 1) return null;
  try {
    if (!idInRange(table, id, opts)) return null;
    const current = outboxHighWater(table, opts);
    if (Number.isSafeInteger(current) && id <= current) return null;
    return setOutboxHighWater(table, id, opts);
  } catch {
    return null;
  }
}

/**
 * The ADVANCE for a HOST INSERT that did not go through `insertSealed` — the live path
 * (`emitChange`, no outbox row) and an inbound apply (a peer's row, whose id this instance now
 * holds). Same rule as `advanceHighWaterForRow`: in range, never lowered, never a jump past the
 * window, and a ledger failure is swallowed (the row is already written).
 *
 * @returns {number|null} the effective high-water mark, or null when nothing was judged
 */
export function advanceHighWaterId(table, id, opts = {}) {
  return advanceHighWaterForRow(table, { id }, opts);
}

/**
 * §2.4's LIVE-PATH block (I3): an out-of-range id is SEALED into the outbox and left BLOCKED, so the
 * change is not lost. It is never emitted (the drain re-checks `idInRange` on every pass and leaves
 * the entry `blocked: "id-range"`), it counts in the id-range bell, and the owner's
 * `sync-outbox-review --raise-hw <table> <n>` makes it sendable. Dropping it — the behaviour before
 * this — lost the write silently once the log line had scrolled away.
 *
 * @returns {Promise<{queued: true, blocked: "id-range", entryUuid?: string, lamport: number}>}
 */
export async function queueBlockedIdRange(db, { table, op, row, author = "owner" } = {}, opts = {}) {
  const sealed = await insertSealed(db, { table, op, row, author }, opts);
  if (sealed.entryUuid) markOutboxBlocked(sealed.entryUuid, "id-range", opts);
  return { ...sealed, blocked: "id-range" };
}

/** (Re)install this module into the import-free seam. Done once on import. */
export function installSyncOutboxSeal() {
  installSyncOutboxSealImpl({
    insertSealed: (db, entry, opts) => insertSealed(db, entry, opts),
    verify: (row, opts) => verifyOutboxRow(row, opts),
    allocateId: (table, opts) => allocateId(table, opts),
    idInRange: (table, id, opts) => idInRange(table, id, opts),
    highWater: (table, opts) => outboxHighWater(table, opts),
    setHighWater: (table, value, opts) => setOutboxHighWater(table, value, opts),
    advanceHighWater: (table, id, opts) => advanceHighWaterId(table, id, opts),
    keyId: (opts) => currentOutboxKeyId(opts),
    queueBlocked: (db, entry, opts) => queueBlockedIdRange(db, entry, opts),
    ledgerState: (opts) => outboxLedgerState(opts),
    entryState: (entryUuid, opts) => outboxEntryState(entryUuid, opts),
    spend: (entryUuid, meta, opts) => spendOutboxEntry(entryUuid, meta, opts),
    recordDelivery: (entryUuid, peers, opts) => recordOutboxDelivery(entryUuid, peers, opts),
    finish: (entryUuid, opts) => finishOutboxEntry(entryUuid, opts),
    refuse: (entryUuid, reason, opts) => refuseOutboxEntry(entryUuid, reason, opts),
    markBlocked: (entryUuid, blocked, opts) => markOutboxBlocked(entryUuid, blocked, opts),
    sweep: (args, opts) => sweepOutboxLedger(args, opts),
    cap: (db, cap, opts) => enforceOutboxCap(db, cap, opts),
    eraState: (opts) => readOutboxEraState(opts),
    windowSet: (opts) => readOutboxWindowSet(opts),
    closeWindow: (set, opts) => closeOutboxWindow(set, opts),
  });
}
installSyncOutboxSeal();