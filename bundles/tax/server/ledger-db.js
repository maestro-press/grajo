/**
 * Crow Tax — the household ledger, in the tax database.
 *
 * One set of `tax_`-prefixed tables holds every account, lot, disposition, transfer,
 * wash-sale link, income item and carryover of a household, across all tax years, so a
 * return for one year reads what the household already recorded in the years before it.
 *
 * Every sensitive field sits in a sealed `payload` column, bound by its associated-data
 * label to the row's own id AND its own version: a payload moved to another row, or the payload
 * an earlier write of the same row left behind, is reported as damage instead of being read.
 * The columns left in the clear are only what the queries need:
 *
 *   id, household_id, tax_year, source, row_key, review_flag, rv, row_mac, created_at, updated_at
 *
 * `rv` is the row's own version, counted up on every write, and `row_mac` seals it together with
 * the row's own flags (`household_id`, `tax_year`, `source`, `row_key`, `review_flag`, and an
 * account's type, owner and closed flag). Those flags decide how a row is read — which year,
 * which household, which owner, whether it still needs review — so a write that changes one of
 * them without the key is caught when the row is read.
 *
 * `row_key` is the HMAC index of the kind, the source and the source's own row id
 * together (keyring.hmac), never the plain id: it is what makes an upsert of the same
 * imported row land on the same record while a unique index enforces that. The key is
 * worked out again from the row itself on every read, so a key that does not belong to
 * its row is reported as damage instead of trusted. Accounts also keep their type, owner
 * and closed flag in the clear (a listing sorts and filters by them); their name and
 * custodian stay sealed.
 *
 * The `ledger_v1_done` row is a sealed HINT: whether the migration has run is decided by the
 * protection record beside the database (`at-rest.js`), and the row is written only so an older
 * release still finds it. A planted or edited value is ignored, never a reason to skip the
 * backup or the migration.
 *
 * A migration moves an install's existing `tax_returns.data.capitalGains` rows into the
 * ledger as dispositions flagged for review — but never before a safety backup of the
 * whole database exists, and the schema change, the rows and the done marker are one
 * write transaction, so a failure anywhere leaves the database exactly as it was. One
 * start at a time per database, so two starts that arrive together take one backup.
 */
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, closeSync, mkdirSync, openSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import { aadFor, advanceEra, dataHashOf, documentMac, eraState, legacyReturnStatusMac, nextReturnStatusVersion, openJson, readVerifiedReturn, returnStatusMac } from "./at-rest.js";
import { V2_PREFIX } from "./crypto.js";
import { createDbClient } from "./db.js";
import { ensureFilingSchema } from "./filing.js";
import {
  DEFAULT_HOUSEHOLD,
  LEDGER_KINDS,
  LedgerValidationError,
  TABLE_OF,
  isIsoDate,
  tableOf,
  taxYearOf,
  validateRecord,
} from "../engine/ledger-schema.js";
import { CLASH_REASONS, FORM_1099_SOURCES, UNCHECKED_REASON, conflictReason } from "../engine/ingest/form1099-b-da.js";
import { duplicateOf, isBrokerFormRecord, isSameSourceRepeat, isUnreportedRecord, tradeKeyOf } from "../engine/importers/duplicates.js";

const MARKER = "ledger_v1_done";
const MARKER_AAD = aadFor("tax_meta", MARKER, MARKER);
const CARRYOVER_SOURCE = "carryover";
/** The tax_meta key prefix of one safety backup: one row per backup taken. */
const BACKUP_META_PREFIX = "backup:";
/** The return table, in the shape the tax tables use, for a database that has none yet. */
const RETURNS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS tax_returns (
  id TEXT PRIMARY KEY,
  tax_year INTEGER NOT NULL,
  filing_status TEXT NOT NULL,
  data TEXT NOT NULL,
  result TEXT,
  status TEXT NOT NULL DEFAULT 'draft',
  status_mac TEXT,
  status_v INTEGER NOT NULL DEFAULT 0,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
)`;
/** The review flag every migrated capital-gains row carries: its form box is not known. */
const LEGACY_REVIEW_FLAG = "legacy_box_unknown";

/* ------------------------------------------------------------------- schema */

const ACCOUNT_COLUMNS = [
  "  account_type TEXT",
  "  owner TEXT",
  "  closed INTEGER",
];

/** The CREATE statements for the seven tables and their indexes (idempotent). */
export function ledgerSchemaStatements() {
  const statements = [];
  for (const kind of LEDGER_KINDS) {
    const table = TABLE_OF[kind];
    const extra = kind === "accounts" ? `${ACCOUNT_COLUMNS.join(",\n")},\n` : "";
    statements.push(
      `CREATE TABLE IF NOT EXISTS ${table} (
  id TEXT PRIMARY KEY,
  household_id TEXT NOT NULL,
  tax_year INTEGER,
  source TEXT NOT NULL,
  row_key TEXT NOT NULL,
  review_flag TEXT,
${extra}  payload TEXT NOT NULL,
  rv INTEGER NOT NULL DEFAULT 0,
  row_mac TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
)`,
    );
    statements.push(
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_${table}_key ON ${table}(household_id, source, row_key)`,
    );
    statements.push(
      `CREATE INDEX IF NOT EXISTS idx_${table}_year ON ${table}(household_id, tax_year)`,
    );
  }
  return statements;
}

/** Add one column to a table that predates it. Idempotent. */
async function ensureColumn(db, table, name, declaration) {
  let columns = [];
  try {
    columns = (await db.execute(`PRAGMA table_info(${table})`)).rows.map((row) => String(row.name));
  } catch {
    return; // no such table here
  }
  if (columns.includes(name)) return;
  try {
    await db.execute(`ALTER TABLE ${table} ADD COLUMN ${name} ${declaration}`);
  } catch (err) {
    // Another writer added it first: it is there, which is what this wants.
    if (!/duplicate column name/i.test(String(err?.message || ""))) throw err;
  }
}

/** Create the ledger's tables and indexes if they are not there yet, and the row-version
 * columns on the ones an earlier release made. Idempotent. */
export async function ensureLedgerSchema(db) {
  await db.executeMultiple(`${ledgerSchemaStatements().map((sql) => `${sql};`).join("\n")}\n`);
  for (const kind of LEDGER_KINDS) {
    const table = TABLE_OF[kind];
    await ensureColumn(db, table, "rv", "INTEGER NOT NULL DEFAULT 0");
    await ensureColumn(db, table, "row_mac", "TEXT");
  }
}

/**
 * The columns of one kind that live in the clear, with the field name each maps to, how a
 * value is written into the column, and how it is read back.
 */
const PLAIN_OF = {
  accounts: [
    { column: "account_type", field: "accountType", write: (v) => (v == null ? null : String(v)), read: (v) => (v == null ? null : String(v)) },
    { column: "owner", field: "owner", write: (v) => (v == null ? null : String(v)), read: (v) => (v == null ? null : String(v)) },
    { column: "closed", field: "closed", write: (v) => (v ? 1 : 0), read: (v) => Boolean(Number(v ?? 0)) },
  ],
};

/** Move the columns that stay in the clear out of the sealed fields. */
function splitPlain(kind, fields) {
  const sealed = { ...fields };
  const columns = {};
  for (const spec of PLAIN_OF[kind] || []) {
    columns[spec.column] = spec.write(sealed[spec.field]);
    delete sealed[spec.field];
  }
  return { sealed, columns };
}

function plainFields(kind, row) {
  const out = {};
  for (const spec of PLAIN_OF[kind] || []) out[spec.field] = spec.read(row[spec.column]);
  return out;
}

/* -------------------------------------------------------------------- reads */

/** A row whose stored key is not the one its own row implies: damage, not a record. */
function damagedRecord(message) {
  return new Error(`This ledger record is damaged: ${message}`);
}

/** The message a row whose sealed flags do not match it is reported with. */
const FLAGS_DAMAGED = "its saved flags do not match.";

/** The columns `row_mac` seals, in order. An account also keeps its type, owner and closed
 * flag in the clear, and those decide how it is read, so they are inside the seal too. */
const MAC_COLUMNS = Object.freeze([
  "id", "household_id", "tax_year", "source", "row_key", "review_flag",
]);
const ACCOUNT_MAC_COLUMNS = Object.freeze(["account_type", "owner", "closed"]);

/** One value in the row's seal: null and the empty string are told apart. */
function macPart(value) {
  return value === null || value === undefined ? "\u0000-" : `\u0000=${String(value)}`;
}

/** The row's own seal: the kind, the table, its version and the flags it is read by. */
function rowMacText(kind, row, rv) {
  const parts = ["ledger-row-v1", kind, TABLE_OF[kind], String(rv)];
  for (const column of MAC_COLUMNS) parts.push(macPart(row[column]));
  if (kind === "accounts") for (const column of ACCOUNT_MAC_COLUMNS) parts.push(macPart(row[column]));
  return parts.join("");
}

/** The seal one row carries, from the columns it is read by. */
function rowMacOf(keyring, kind, row, rv) {
  return keyring.hmac(rowMacText(kind, row, rv));
}

/** True once the protection record enforces the row seals (see `at-rest.js`). */
function rowSealOn(keyring) {
  try {
    return eraState(keyring)?.rowSeal === true;
  } catch {
    return true; // a damaged protection record is never "not enforced"
  }
}

/** The label a row's payload is sealed under, at the version the row is at. */
function payloadAad(table, id, rv) {
  return aadFor(table, "payload", id, rv >= 1 ? rv : undefined);
}

/**
 * The index value of one record: the HMAC of the kind, the source and the source's own
 * row id together, so the same row id under another source, or under another kind, is
 * another record.
 */
function rowKeyFor(keyring, kind, source, sourceRowId) {
  return keyring.hmac(`${kind}\u0000${source}\u0000${String(sourceRowId)}`);
}

async function recordOf(kind, keyring, row) {
  const table = TABLE_OF[kind];
  const rv = Number(row.rv ?? 0) || 0;
  const sealed = rowSealOn(keyring);
  // A row at version 0 is one written before the versions existed: damage once they are
  // enforced, and read under the older label until then.
  if (sealed && rv < 1) throw damagedRecord(FLAGS_DAMAGED);
  // The payload opens under the row's own id and version, so a payload an earlier write of
  // this row sealed (or another row's) is damage, never a figure.
  const payload = await openJson(keyring, row.payload, payloadAad(table, row.id, rv)) || {};
  if (rv >= 1 || sealed) {
    const stored = typeof row.row_mac === "string" ? row.row_mac : "";
    if (stored === "") {
      if (sealed) throw damagedRecord(FLAGS_DAMAGED);
    } else if (stored !== rowMacOf(keyring, kind, row, rv)) {
      throw damagedRecord(FLAGS_DAMAGED);
    }
  }
  const { sourceRowId, ...fields } = payload;
  // The key is worked out again from the row itself: a key that does not belong to this
  // row means the index was changed under it, which is damage.
  if (row.row_key !== undefined && row.row_key !== null) {
    const stored = String(row.row_key);
    if (stored !== rowKeyFor(keyring, kind, row.source, sourceRowId)) {
      throw damagedRecord("it is stored under a key that does not belong to it.");
    }
  }
  return {
    id: row.id,
    householdId: row.household_id,
    source: row.source,
    sourceRowId,
    taxYear: row.tax_year === null || row.tax_year === undefined ? null : Number(row.tax_year),
    reviewFlag: row.review_flag ?? null,
    ...fields,
    ...plainFields(kind, row),
  };
}

/** One record by its id, or null when there is none. A payload nothing opens throws. */
export async function getRecord(db, keyring, kind, id) {
  const table = tableOf(kind);
  const rows = (await db.execute({ sql: `SELECT * FROM ${table} WHERE id = ?`, args: [id] })).rows;
  if (rows.length === 0) return null;
  return recordOf(kind, keyring, rows[0]);
}

/**
 * The records of one household, optionally narrowed to one tax year, a range of years, or
 * one review flag, and optionally to the records that are not copies of an old form's own
 * rows (`excludeStale`).
 *
 * A year bound applies only to a kind that has a year of its own: an account and a lot
 * belong to every year, so a range keeps them.
 */
export async function listRecords(db, keyring, kind, {
  householdId = DEFAULT_HOUSEHOLD,
  taxYear,
  fromYear,
  toYear,
  reviewFlag,
  excludeStale = false,
} = {}) {
  const table = tableOf(kind);
  const where = ["household_id = ?"];
  const args = [String(householdId)];
  if (taxYear !== undefined && taxYear !== null && taxYear !== "") {
    where.push("tax_year = ?");
    args.push(Number(taxYear));
  }
  if (fromYear !== undefined && fromYear !== null && fromYear !== "") {
    where.push("(tax_year IS NULL OR tax_year >= ?)");
    args.push(Number(fromYear));
  }
  if (toYear !== undefined && toYear !== null && toYear !== "") {
    where.push("(tax_year IS NULL OR tax_year <= ?)");
    args.push(Number(toYear));
  }
  if (reviewFlag !== undefined && reviewFlag !== null) {
    where.push("review_flag = ?");
    args.push(String(reviewFlag));
  }
  const rows = (await db.execute({
    sql: `SELECT * FROM ${table} WHERE ${where.join(" AND ")} ORDER BY created_at, id`,
    args,
  })).rows;
  const records = [];
  for (const row of rows) {
    const record = await recordOf(kind, keyring, row);
    // A migrated row is a copy of a form's own row, kept for reference and marked
    // `stale_source`. A listing that has to work from live figures leaves those out.
    // T2b must not use legacy-return dispositions until T3c re-syncs them.
    if (excludeStale && record.stale_source === true) continue;
    records.push(record);
  }
  return records;
}

/** The ledger's kinds, and the field of the read each one is handed back under. */
const READ_AS = Object.freeze({
  accounts: "accounts",
  lots: "lots",
  dispositions: "dispositions",
  transfers: "transfers",
  wash_links: "washLinks",
  income_items: "incomeItems",
  carryovers: "carryovers",
});

/**
 * The whole ledger of one household, in the shape the engine reads: every kind's records,
 * with the copies of an old form's own rows left out (they are reference, not live
 * figures). Nothing is narrowed to a tax year: a lot or an account belongs to every year,
 * and a sale in an earlier year still takes or moves the units a later one can reach.
 *
 * The seven reads are taken one after another, so a caller gets one whole picture instead
 * of a mixture of two.
 */
export async function readLedger(db, keyring, { householdId = DEFAULT_HOUSEHOLD } = {}) {
  const ledger = {};
  for (const [kind, field] of Object.entries(READ_AS)) {
    ledger[field] = await listRecords(db, keyring, kind, { householdId, excludeStale: true });
  }
  return ledger;
}

/** The tax years the household has dispositions, income items or carryovers in. */
export async function listLedgerYears(db, { householdId = DEFAULT_HOUSEHOLD } = {}) {
  const years = new Set();
  for (const kind of ["dispositions", "income_items", "carryovers"]) {
    const rows = (await db.execute({
      sql: `SELECT DISTINCT tax_year FROM ${TABLE_OF[kind]} WHERE household_id = ? AND tax_year IS NOT NULL`,
      args: [String(householdId)],
    })).rows;
    for (const row of rows) {
      const year = Number(row.tax_year);
      if (Number.isInteger(year)) years.add(year);
    }
  }
  return [...years].sort((a, b) => a - b);
}

/* ------------------------------------------------------------------- writes */

async function findRowId(db, table, householdId, source, rowKey) {
  try {
    const rows = (await db.execute({
      sql: `SELECT id FROM ${table} WHERE household_id = ? AND source = ? AND row_key = ?`,
      args: [String(householdId), String(source), String(rowKey)],
    })).rows;
    return rows[0]?.id ?? null;
  } catch {
    // The table is not there yet: nothing to find.
    return null;
  }
}

/** The version a row is at right now (0 for a row written before the versions existed). */
async function rowVersion(db, table, id) {
  try {
    const rows = (await db.execute({ sql: `SELECT rv FROM ${table} WHERE id = ?`, args: [id] })).rows;
    const rv = Number(rows[0]?.rv ?? 0);
    return Number.isInteger(rv) && rv > 0 ? rv : 0;
  } catch {
    return 0; // the column is not there yet
  }
}

/** The flags a row will be stored with, exactly as the columns will hold them. */
function storedFlags(kind, row, columns) {
  const stored = {
    id: row.id,
    household_id: String(row.householdId),
    tax_year: row.taxYear ?? null,
    source: String(row.source),
    row_key: String(row.rowKey),
    review_flag: row.reviewFlag ?? null,
  };
  if (kind === "accounts") {
    stored.account_type = columns.account_type ?? null;
    stored.owner = columns.owner ?? null;
    stored.closed = columns.closed ?? null;
  }
  return stored;
}

/**
 * Seal one record's fields for the version it is being written at. The payload is bound to
 * the row's own id and that version, so the payload of an earlier write does not open in the
 * row today.
 */
function sealPayload(keyring, kind, id, fields, sourceRowId, rv) {
  const table = TABLE_OF[kind];
  const { sealed, columns } = splitPlain(kind, fields);
  const payload = keyring.seal(
    JSON.stringify({ ...sealed, sourceRowId }),
    payloadAad(table, id, rv),
  );
  return { payload, columns };
}

async function insertRow(db, keyring, kind, row) {
  const table = TABLE_OF[kind];
  const rv = 1;
  const { payload, columns } = sealPayload(keyring, kind, row.id, row.fields, row.sourceRowId, rv);
  const flags = storedFlags(kind, row, columns);
  const names = ["id", "household_id", "tax_year", "source", "row_key", "review_flag", "payload", "rv", "row_mac", ...Object.keys(columns)];
  const values = [
    row.id, flags.household_id, flags.tax_year, flags.source, flags.row_key, flags.review_flag,
    payload, rv, rowMacOf(keyring, kind, flags, rv), ...Object.values(columns),
  ];
  await db.execute({
    sql: `INSERT INTO ${table} (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`,
    args: values,
  });
}

async function updateRow(db, keyring, kind, row) {
  const table = TABLE_OF[kind];
  const rv = (await rowVersion(db, table, row.id)) + 1;
  const { payload, columns } = sealPayload(keyring, kind, row.id, row.fields, row.sourceRowId, rv);
  const flags = storedFlags(kind, row, columns);
  const sets = [
    "household_id = ?", "tax_year = ?", "source = ?", "row_key = ?", "review_flag = ?",
    "payload = ?", "rv = ?", "row_mac = ?",
  ];
  const args = [
    flags.household_id, flags.tax_year, flags.source, flags.row_key, flags.review_flag,
    payload, rv, rowMacOf(keyring, kind, flags, rv),
  ];
  for (const [column, value] of Object.entries(columns)) {
    sets.push(`${column} = ?`);
    args.push(value);
  }
  sets.push("updated_at = datetime('now')");
  args.push(row.id);
  await db.execute({ sql: `UPDATE ${table} SET ${sets.join(", ")} WHERE id = ?`, args });
}

/**
 * What the person has to know about a record that lands in a year already filed: the
 * filed return was not changed, so its own figures no longer tell the whole story.
 *
 * Which returns are this household's is decided by each row's own seal (`readVerifiedReturn`),
 * never by the household column: a filed return moved to another household by hand is still a
 * return of this year, and its own seal says which household it belongs to. A row whose seal
 * does not match it is not trusted to say either way, so it counts as filed — the note is the
 * safe side — and one plain line says the note was shown for that reason.
 *
 * A database with no return table, or no household column, says nothing: that is what it has
 * always done, and there is then nothing to compare a household with.
 */
async function filedYearWarnings(db, keyring, householdId, taxYear) {
  if (!Number.isInteger(taxYear)) return [];
  try {
    let ids;
    try {
      // Every return of the year, with no household filter: the household is judged per row, off
      // the row's own seal. `household_id` is asked for so a database the filing schema never
      // reached answers nothing, as it always has.
      ids = (await db.execute({
        sql: "SELECT id, household_id FROM tax_returns WHERE tax_year = ?",
        args: [taxYear],
      })).rows.map((row) => row.id);
    } catch {
      return []; // no return table, or no household column: nothing to say
    }
    let anyFiled = false;
    let unchecked = 0;
    for (const id of ids) {
      let verified;
      try {
        verified = await readVerifiedReturn(db, keyring, id);
      } catch {
        unchecked += 1;
        anyFiled = true;
        continue;
      }
      if (!verified) continue; // a row that went between the two reads says nothing
      if (String(verified.householdId) !== String(householdId)) continue;
      if (verified.status === "filed") anyFiled = true;
    }
    if (!anyFiled) return [];
    if (unchecked > 0) {
      // stdout carries the MCP stream in the tax server: diagnostics go to stderr.
      console.error(`[tax] a saved return of tax year ${taxYear} could not be checked, so the filed-year note was shown`);
    }
    return [
      `This record lands in tax year ${taxYear}, whose return is marked filed. `
      + "The filed return was not changed; review it before relying on the new figures.",
    ];
  } catch {
    return []; // no return table: nothing to say
  }
}

/**
 * Write one record. The same (household, source, source row id) is the same record: a
 * second write updates that row under its own id and reports `created: false`, so
 * importing the same rows twice adds nothing. The lookup key is the HMAC index of the
 * kind, the source and the source row id, and a unique index makes that the database's
 * own rule too. `warnings` carries anything the person has to know about the write.
 */
export async function upsertRecord(db, keyring, kind, record = {}) {
  const table = tableOf(kind);
  const {
    householdId = DEFAULT_HOUSEHOLD,
    source,
    sourceRowId,
    reviewFlag = null,
    taxYear: askedYear,
    ...given
  } = record || {};

  const household = String(householdId ?? "").trim() || DEFAULT_HOUSEHOLD;
  if (typeof source !== "string" || source.trim() === "") {
    throw new LedgerValidationError("Every ledger record needs the source it came from.");
  }
  const rowIdValue = typeof sourceRowId === "number" || typeof sourceRowId === "string" ? sourceRowId : null;
  if (rowIdValue === null || String(rowIdValue).trim() === "") {
    throw new LedgerValidationError("Every ledger record needs the id of the row it came from.");
  }

  const fields = validateRecord(kind, given);
  const taxYear = askedYear === undefined || askedYear === null || askedYear === ""
    ? taxYearOf(kind, { ...fields, taxYear: askedYear })
    : Number(askedYear);

  const rowKey = rowKeyFor(keyring, kind, source, rowIdValue);
  const row = {
    id: null,
    householdId: household,
    taxYear: Number.isFinite(taxYear) ? taxYear : null,
    source,
    rowKey,
    reviewFlag,
    fields,
    sourceRowId: rowIdValue,
  };
  const warnings = await filedYearWarnings(db, keyring, household, row.taxYear);

  const existing = await findRowId(db, table, household, source, rowKey);
  if (existing) {
    row.id = existing;
    await updateRow(db, keyring, kind, row);
    return { id: existing, created: false, warnings };
  }

  row.id = randomUUID();
  try {
    await insertRow(db, keyring, kind, row);
    return { id: row.id, created: true, warnings };
  } catch (err) {
    if (!/unique|constraint/i.test(String(err?.message || ""))) throw err;
    // Another writer put the same record in between: update that row instead.
    const raced = await findRowId(db, table, household, source, rowKey);
    if (!raced) throw err;
    row.id = raced;
    await updateRow(db, keyring, kind, row);
    return { id: raced, created: false, warnings };
  }
}

/** The figures of a 1099 row that make it the same sale or a different one. */
function figuresOf(record) {
  return JSON.stringify([
    record.proceeds ?? null, record.reportedBasis ?? null, record.acquiredAt ?? null, record.term ?? null,
    record.basisReported ?? null, record.box ?? null, record.adjustments ?? null, record.units ?? null,
    record.marketDiscount ?? null, record.federalWithheld ?? null,
  ]);
}

/**
 * Overwrite one stored record in place, keeping its row id, and give it the source and source
 * row id of the record that replaces it. Anything that points at the row by id (a wash-sale
 * link names its loss sale by id) keeps pointing at it. Used when a broker's own form replaces
 * the same sale that came in from a CSV.
 */
async function overwriteRecord(db, keyring, kind, id, record) {
  const { householdId = DEFAULT_HOUSEHOLD, source, sourceRowId, reviewFlag = null, taxYear: askedYear, ...given } = record;
  const household = String(householdId ?? "").trim() || DEFAULT_HOUSEHOLD;
  const fields = validateRecord(kind, given);
  const taxYear = askedYear === undefined || askedYear === null || askedYear === ""
    ? taxYearOf(kind, { ...fields, taxYear: askedYear })
    : Number(askedYear);
  const row = {
    id,
    householdId: household,
    taxYear: Number.isFinite(taxYear) ? taxYear : null,
    source,
    rowKey: rowKeyFor(keyring, kind, source, sourceRowId),
    reviewFlag,
    fields,
    sourceRowId,
  };
  await updateRow(db, keyring, kind, row);
  return { id, warnings: await filedYearWarnings(db, keyring, household, row.taxYear) };
}

/* ------------------------------------------------------------ import storage */

/** The kinds an importer writes that can be the same event seen twice, by their ledger field. */
const DUPLICATE_KINDS = Object.freeze({ lots: "lots", dispositions: "dispositions", income_items: "incomeItems" });

/**
 * Store the records an importer returned, without counting one event twice.
 *
 * A record whose own (source, source row id) is already in the ledger is the same row read
 * again: it is updated in place, as `upsertRecord` always does. A new record is compared with
 * what the ledger already holds from any other row or source: the same kind, account, asset,
 * date, units and amount (within a small tolerance) is likely the same event seen twice (the
 * engine's fill and the history's "Advanced Trade" row of one trade, or one period exported in
 * two history layouts). That record is NOT written; it is handed back in `duplicates` for the
 * person to review. The rest of the same trade (its other legs) is held with it, so half a
 * trade is never written. Each stored row can stand behind one new record only, so two real
 * trades that look alike are still two. The comparison reads the ledger as it was before the
 * call, so two identical rows in one file are never taken for each other.
 *
 * It lives here, and not in the importers, because the importers are pure (text in, records
 * out) and this is where the household's stored records and the idempotent write already are.
 *
 * One exception: a broker's own 1099 row that matches a stored row no form reported (a CSV)
 * REPLACES that row in place (same id, so wash links and named lots stay attached) and is
 * listed in `replaced`; the form states the box, basis and wash-sale loss, the CSV does not.
 *
 * A lot whose basis the person typed in by hand (`userBasis`, see `setLotBasis`) keeps that basis
 * when the same row comes in again: the file's figure is kept beside it (`importedCost`), never
 * over it, and the row is listed in `keptBasis`.
 *
 * `dryRun` runs every comparison and answers exactly what a real call would, but writes
 * nothing at all: it is the preview the panel shows before the person confirms.
 *
 * @returns {{written: object[], duplicates: object[], replaced: object[], alreadyStored: object[], keptBasis: object[]}}
 */
export async function storeImportedRecords(db, keyring, { householdId = DEFAULT_HOUSEHOLD, records = [], dryRun = false } = {}) {
  const household = String(householdId ?? "").trim() || DEFAULT_HOUSEHOLD;
  const ledger = await readLedger(db, keyring, { householdId: household });
  const taken = new Set();

  // First pass: which of these rows are already stored. A row is its own stored copy, so
  // that stored row can never also stand for another new row: a file that grew (a quarter,
  // then the whole year) keeps its real repeats.
  const owns = [];
  for (const { kind, record } of records) {
    const own = await findRowId(
      db, tableOf(kind), household, record.source,
      rowKeyFor(keyring, kind, record.source, record.sourceRowId),
    );
    if (own) taken.add(own);
    owns.push(own);
  }

  // An income item has no units; the lot that came with it does.
  const pairedUnits = (rows, source, rowId) => {
    const lotId = `${String(rowId).replace(/:income$/, "")}:lot`;
    return rows.find((row) => row.source === source && String(row.sourceRowId) === lotId)?.units ?? null;
  };

  // The clash between a 1099 box total and the sales it stands for is checked here, against
  // the ledger and the rest of this batch, so it never depends on the caller having passed
  // the ledger to the parser.
  const batchSales = records.filter((entry) => entry.kind === "dispositions").map((entry) => entry.record);
  const withClash = (record, ownId) => {
    if (!FORM_1099_SOURCES.includes(record.source)) return record;
    const year = Number(String(record.disposedAt ?? "").slice(0, 4));
    const others = [
      ...ledger.dispositions.filter((row) => row.id !== ownId),
      ...batchSales.filter((row) => row !== record),
    ];
    // The clash note is recomputed, never appended to what was there.
    const reasons = (Array.isArray(record.needsReview) ? record.needsReview : [])
      .filter((reason) => reason !== UNCHECKED_REASON && !CLASH_REASONS.includes(reason));
    const clash = conflictReason(others, {
      accountId: record.accountId, taxYear: year, payer: record.payer, form: record.reportedForm, summary: record.isSummary === true,
    });
    if (clash) reasons.push(clash);
    const next = { ...record };
    if (reasons.length > 0) next.needsReview = reasons; else delete next.needsReview;
    return next;
  };
  const entries = records.map(({ kind, record }, index) => ({
    kind,
    record: kind === "dispositions" ? withClash(record, owns[index] ?? null) : record,
    own: Boolean(owns[index]), ownId: owns[index] ?? null, match: null, replace: null, trade: tradeKeyOf(record),
  }));
  // A stored 1099 row that comes in again with different figures is either a correction or a
  // second real sale with the same day, asset and size. Only an entry marked CORRECTED may
  // overwrite it; otherwise the new row is held for the person.
  for (const entry of entries) {
    if (entry.kind !== "dispositions" || !entry.ownId || entry.record.corrected === true || entry.record.isSummary === true) continue;
    if (!["1099-b", "1099-da"].includes(entry.record.source)) continue;
    const stored = ledger.dispositions.find((row) => row.id === entry.ownId);
    if (stored && figuresOf(stored) !== figuresOf(entry.record)) entry.heldCorrection = stored;
  }
  // Two passes: every row that matches on the exact day claims its stored row first, and only
  // then do the rows left over get the one-day leeway a broker form has against a CSV. So two
  // sales a day apart never swap places.
  for (const exactDate of [true, false]) {
    for (const entry of entries) {
      const { kind, record } = entry;
      const field = DUPLICATE_KINDS[kind];
      if (entry.own || entry.match || entry.replace || !field) continue;
      const incomingUnits = kind === "income_items"
        ? pairedUnits(records.filter((other) => other.kind === "lots").map((other) => other.record), record.source, record.sourceRowId)
        : null;
      for (const candidate of ledger[field]) {
        if (taken.has(candidate.id)) continue;
        // Two events from one source that agree exactly are two events; its own re-reads
        // are matched by row key above.
        if (isSameSourceRepeat(kind, record, candidate)) continue;
        const storedUnits = kind === "income_items" ? pairedUnits(ledger.lots, candidate.source, candidate.sourceRowId) : null;
        if (duplicateOf(kind, record, candidate, { incomingUnits, storedUnits, exactDate })) {
          // A broker's own form beats a row no form reported (a CSV): the form carries the box,
          // the basis and the wash-sale figure, so it takes the CSV row's place.
          if (kind === "dispositions" && isBrokerFormRecord(record) && isUnreportedRecord(candidate)) entry.replace = candidate;
          else entry.match = candidate;
          taken.add(candidate.id);
          break;
        }
      }
    }
  }

  // A trade with one leg already in the ledger is held whole, unless some of it was stored
  // before (then it is a re-read of the same file, and each row updates itself).
  const held = new Set();
  for (const entry of entries) {
    if (!entry.match) continue;
    const group = entries.filter((other) => other.trade === entry.trade);
    if (!group.some((other) => other.own)) held.add(entry.trade);
  }

  const written = [];
  const duplicates = [];
  const replaced = [];
  const alreadyStored = [];
  const keptBasis = [];
  const touched = new Set();
  for (const entry of entries) {
    const { kind, match } = entry;
    const { corrected: _instruction, ...record } = entry.record;
    if (entry.heldCorrection) {
      duplicates.push({
        kind, sourceRowId: record.sourceRowId, source: record.source, date: record.disposedAt ?? null,
        asset: record.asset ?? null, units: record.units ?? null, amount: record.proceeds ?? null,
        matchedId: entry.heldCorrection.id, matchedSource: entry.heldCorrection.source, matchedSourceRowId: entry.heldCorrection.sourceRowId,
        reason: "A sale with the same form, day, asset and size is already stored with different figures, so this row was not written over it. If this is a correction of that sale, import the corrected entry marked CORRECTED; if it is a separate sale, add it by hand.",
      });
      continue;
    }
    if (entry.replace) {
      // The stored row keeps its id and the sale's own links (the lots it named, how they were
      // chosen); everything the form states replaces the CSV's figures.
      const old = entry.replace;
      const merged = { householdId: household, ...record };
      if (merged.matchedLots === undefined && old.matchedLots !== undefined) merged.matchedLots = old.matchedLots;
      if (merged.idMethod === undefined && old.idMethod !== undefined) merged.idMethod = old.idMethod;
      const done = dryRun ? { id: old.id, warnings: [] } : await overwriteRecord(db, keyring, kind, old.id, merged);
      replaced.push({
        kind, id: done.id, sourceRowId: record.sourceRowId, source: record.source,
        replacedSource: old.source, replacedSourceRowId: old.sourceRowId,
        reason: `This sale was already in Crow from ${old.source}. The broker's own form is the better record (it states the box, the basis and any wash-sale loss), so it took that record's place and the sale is counted once.`,
        warnings: done.warnings,
      });
      continue;
    }
    if (held.has(entry.trade) && !entry.own) {
      const sibling = match ?? entries.find((other) => other.trade === entry.trade && other.match)?.match ?? null;
      const dateField = kind === "lots" ? "acquiredAt" : (kind === "dispositions" ? "disposedAt" : "receivedAt");
      const amountField = kind === "lots" ? "cost" : (kind === "dispositions" ? "proceeds" : "amount");
      const amountWord = kind === "lots" ? "cost" : (kind === "dispositions" ? "proceeds" : "value");
      const amountNow = record[amountField];
      const storedHasNone = match && !(typeof match[amountField] === "number" && Number.isFinite(match[amountField]));
      const carriesAmount = storedHasNone && typeof amountNow === "number" && Number.isFinite(amountNow);
      const costNote = carriesAmount
        ? ` The one Crow already has records no ${amountWord}, while this one carries a ${amountWord} of $${amountNow.toLocaleString("en-US", { maximumFractionDigits: 8 })}: it is the better record, so check it before keeping the other.`
        : "";
      duplicates.push({
        kind,
        sourceRowId: record.sourceRowId,
        source: record.source,
        date: record[dateField] ?? null,
        asset: record.asset ?? null,
        units: record.units ?? null,
        amount: record.cost ?? record.proceeds ?? record.amount ?? null,
        matchedId: sibling?.id ?? null,
        matchedSource: sibling?.source ?? null,
        matchedSourceRowId: sibling?.sourceRowId ?? null,
        reason: match
          ? `This looks like the same event Crow already has from ${match.source} (same account, asset, date, size and amount), so it was not added a second time. Check it, and add it by hand if it is a separate one.${costNote}`
          : "This is another part of a trade Crow already has from another file, so it was not added a second time. Check it, and add it by hand if it is a separate one.",
      });
      continue;
    }
    let toWrite = record;
    if (kind === "dispositions" && entry.ownId && ["1099-b", "1099-da"].includes(record.source)) {
      const same = ledger.dispositions.find((row) => row.id === entry.ownId);
      if (same && figuresOf(same) === figuresOf(record)) {
        alreadyStored.push({
          kind, sourceRowId: record.sourceRowId, source: record.source, date: record.disposedAt ?? null,
          asset: record.asset ?? null, units: record.units ?? null, amount: record.proceeds ?? null,
          reason: "This sale was already stored from this form with the same figures, so nothing changed. If it is a second real sale with the same day, asset and size, add it by hand.",
        });
      }
    }
    if (kind === "dispositions" && entry.ownId && FORM_1099_SOURCES.includes(record.source)) {
      // A corrected or repeated 1099 row keeps the sale's own links (the lots it named and how
      // they were chosen), as a replaced CSV row does.
      const old = ledger.dispositions.find((row) => row.id === entry.ownId);
      toWrite = { ...record };
      if (toWrite.matchedLots === undefined && old?.matchedLots !== undefined) toWrite.matchedLots = old.matchedLots;
      if (toWrite.idMethod === undefined && old?.idMethod !== undefined) toWrite.idMethod = old.idMethod;
    }
    if (kind === "lots" && entry.ownId) {
      // A basis the person typed in is theirs: the file's figure never overwrites it.
      const old = ledger.lots.find((row) => row.id === entry.ownId);
      if (old?.userBasis && typeof old.userBasis === "object") {
        toWrite = keepUserBasis(old, record);
        keptBasis.push({
          kind, source: record.source, sourceRowId: record.sourceRowId, asset: record.asset ?? null, units: record.units ?? null,
          acquiredAt: record.acquiredAt ?? null, yourCost: old.userBasis.cost, fileCost: record.cost ?? null,
        });
      }
    }
    const stored = dryRun
      ? { id: entry.ownId, created: !entry.ownId, warnings: [] }
      : await upsertRecord(db, keyring, kind, { householdId: household, ...toWrite });
    written.push({ kind, source: record.source, sourceRowId: record.sourceRowId, ...stored });
  }
  // A sale stored or replaced for an account and year can create or clear a clash with a box
  // total there, so every stored 1099 row in that account and year is checked again.
  for (const entry of entries) {
    if (entry.kind !== "dispositions") continue;
    const year = Number(String(entry.record.disposedAt ?? "").slice(0, 4));
    touched.add(`${entry.record.accountId}\u0000${year}`);
  }
  if (!dryRun) {
    for (const key of touched) {
      const [accountId, yearText] = key.split("\u0000");
      await refreshClashNotes(db, keyring, household, accountId, Number(yearText));
    }
  }
  return { written, duplicates, replaced, alreadyStored, keptBasis };
}

/**
 * An imported lot laid over the one stored under the same row, when the person typed the
 * stored lot's basis in by hand: their cost stays, the file's cost is kept beside it as
 * `importedCost`, and the lot no longer asks for a basis.
 */
function keepUserBasis(stored, incoming) {
  const next = { ...incoming, cost: stored.userBasis.cost, userBasis: stored.userBasis };
  if (typeof incoming.cost === "number") next.importedCost = incoming.cost;
  delete next.needsBasis;
  return next;
}

/**
 * Write one record the way an import does: when it lands on a lot whose basis the person typed
 * in by hand, that basis stays (see `keepUserBasis`).
 */
export async function upsertKeepingBasis(db, keyring, kind, record) {
  if (kind === "lots") {
    const household = String(record.householdId ?? "").trim() || DEFAULT_HOUSEHOLD;
    const id = await findRowId(db, tableOf(kind), household, record.source, rowKeyFor(keyring, kind, record.source, record.sourceRowId));
    const old = id ? await getRecord(db, keyring, kind, id) : null;
    if (old?.userBasis && typeof old.userBasis === "object") {
      return upsertRecord(db, keyring, kind, keepUserBasis(old, record));
    }
  }
  return upsertRecord(db, keyring, kind, record);
}

/**
 * Move an answer to a Send or a Receive (a lot, a sale or a transfer stored under one account) to
 * another account, keeping its id, its typed cost and everything else about it. The answer is
 * stored under the new account's own row id, so it is that account's answer from then on.
 * Returns { ok: false, message } when a transfer would end up between an account and itself.
 */
export async function moveAnswer(db, keyring, { householdId = DEFAULT_HOUSEHOLD, kind, id, fromAccountId, toAccountId, newSourceRowId } = {}) {
  const stored = await getRecord(db, keyring, kind, id);
  if (!stored || stored.householdId !== householdId) return { ok: false, message: "That answer is no longer in the ledger, so nothing was moved." };
  const { id: _id, householdId: _household, source, sourceRowId: _rowId, taxYear: _year, reviewFlag, ...fields } = stored;
  if (kind === "transfers") {
    const next = { ...fields };
    if (next.fromAccountId === fromAccountId) next.fromAccountId = toAccountId; else next.toAccountId = toAccountId;
    if (next.fromAccountId === next.toAccountId) return { ok: false, message: "Moving that answer would make a move from an account to itself, so nothing was changed." };
    Object.assign(fields, next);
  } else {
    fields.accountId = toAccountId;
  }
  await overwriteRecord(db, keyring, kind, id, { householdId, source, sourceRowId: newSourceRowId, reviewFlag, ...fields });
  return { ok: true };
}

/** The sealed rows of each kind, as one fingerprint: it changes whenever a row of the household is written. */
function fingerprintOf(rowsByKind) {
  const parts = [];
  for (const kind of LEDGER_KINDS) for (const row of rowsByKind[kind] ?? []) parts.push(`${kind}|${row.id}|${row.payload}`);
  return sha256Hex(parts.join("\n"));
}

/** The statements that read a household's rows, for a fingerprint. Driven by either kind of write transaction. */
function* readRowsPhase(household) {
  const rowsByKind = {};
  for (const kind of LEDGER_KINDS) {
    rowsByKind[kind] = (yield { sql: `SELECT * FROM ${TABLE_OF[kind]} WHERE household_id = ? ORDER BY id`, args: [household] }).rows;
  }
  return rowsByKind;
}

/** A fingerprint of a household's stored ledger, so a preview can tell it has gone stale. */
export async function ledgerFingerprint(db, householdId = DEFAULT_HOUSEHOLD) {
  return fingerprintOf(await driveAsync(readRowsPhase(String(householdId)), (statement) => db.execute(statement)));
}

const WRITE_STATEMENT = /^\s*(insert|update|delete)\b/i;

/**
 * Plan a change to one household's ledger, then write it ONCE.
 *
 * The plan runs `plan(scratch)` against a throwaway copy of the household's rows, so every read,
 * seal and check (the same code that would have written to the real ledger) happens first, and
 * every statement it would have written is captured. The real ledger is then written in a
 * single `inWriteTransaction`: the household's rows are read again inside it and compared with
 * the copy the plan was made from (and with `expectFingerprint`, the preview's), and only then
 * are the captured statements run, all or none. Nothing is held open across an await, so no other
 * caller's statement can join the transaction or be lost with it.
 *
 * @returns {{stale: true} | {stale: false, result: any}}
 */
export async function planThenWrite(db, keyring, { householdId = DEFAULT_HOUSEHOLD, expectFingerprint, plan, onStatement } = {}) {
  const household = String(householdId);
  const rowsByKind = await driveAsync(readRowsPhase(household), (statement) => db.execute(statement));
  const base = fingerprintOf(rowsByKind);
  if (expectFingerprint !== undefined && base !== expectFingerprint) return { stale: true };

  // An in-memory copy: no file, no WAL keeper and no tripwire is ever made for it.
  const scratch = createDbClient(":memory:");
  const statements = [];
  let result;
  try {
    await ensureLedgerSchema(scratch);
    for (const kind of LEDGER_KINDS) {
      for (const row of rowsByKind[kind]) {
        const names = Object.keys(row);
        await scratch.execute({
          sql: `INSERT INTO ${TABLE_OF[kind]} (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`,
          args: names.map((name) => row[name]),
        });
      }
    }
    // Reads and writes go to the copy; the writes are also kept, in order, for the real ledger.
    const recording = {
      execute: async (arg) => {
        const sql = typeof arg === "string" ? arg : arg.sql;
        if (WRITE_STATEMENT.test(sql)) statements.push({ sql, args: typeof arg === "string" ? [] : [...(arg.args ?? [])] });
        return scratch.execute(arg);
      },
    };
    result = await plan(recording);
  } finally {
    try { scratch.close(); } catch { /* already closed */ }
  }
  if (result?.ok === false || statements.length === 0) return { stale: false, result };

  const outcome = await inWriteTransaction(db, (function* write() {
    const now = fingerprintOf(yield* readRowsPhase(household));
    if (now !== base) return { stale: true };
    let n = 0;
    for (const statement of statements) {
      n += 1;
      if (onStatement) onStatement(n);
      yield statement;
    }
    return { stale: false };
  })());
  return outcome.stale ? { stale: true } : { stale: false, result };
}

/**
 * Record a basis the person typed in for one of the household's lots. It lives in the lot's own
 * `userBasis` field, which an import never replaces (see `storeImportedRecords`), and it is laid
 * over the imported cost: the lot's `cost` is the person's figure and the file's own is kept as
 * `importedCost`. The lot must belong to this household, and the cost must be a number of
 * dollars, not below zero.
 *
 * @returns {{ok: true, id: string} | {ok: false, message: string}}
 */
export async function setLotBasis(db, keyring, { householdId = DEFAULT_HOUSEHOLD, lotId, cost, note } = {}) {
  const household = String(householdId ?? "").trim() || DEFAULT_HOUSEHOLD;
  const lot = typeof lotId === "string" && lotId !== "" ? await getRecord(db, keyring, "lots", lotId) : null;
  if (!lot || lot.householdId !== household) {
    return { ok: false, message: "That lot is not one of this household's lots, so nothing was changed." };
  }
  if (typeof cost !== "number" || !Number.isFinite(cost) || cost < 0) {
    return { ok: false, message: "The cost has to be a number of dollars, and not below zero. Nothing was changed." };
  }
  const { id, householdId: _household, source, sourceRowId, taxYear, reviewFlag, ...fields } = lot;
  const next = { ...fields, cost, userBasis: { cost, setAt: new Date().toISOString(), ...(note ? { note: String(note) } : {}) } };
  if (typeof fields.cost === "number" && !lot.userBasis) next.importedCost = fields.cost;
  delete next.needsBasis;
  await overwriteRecord(db, keyring, "lots", id, { householdId: household, source, sourceRowId, reviewFlag, ...next });
  return { ok: true, id };
}

/**
 * Write rows the person chose to add even though they were held back: each goes in as its own
 * record (`anyway`), or, when it only looks like a repeat of a row already stored from the same
 * form, under a row id of its own made from `separateTag` (`separate`). The CORRECTED instruction is never stored.
 * Every account and year touched has its box-total clash notes worked out again.
 *
 * @param {{kind: string, record: object, mode: "anyway" | "separate"}[]} entries
 */
export async function addHeldRecords(db, keyring, { householdId = DEFAULT_HOUSEHOLD, entries = [], separateTag = "1" } = {}) {
  const household = String(householdId ?? "").trim() || DEFAULT_HOUSEHOLD;
  const written = [];
  const touched = new Set();
  for (const { kind, record: given, mode } of entries) {
    const { corrected: _instruction, ...record } = given;
    // The new row id comes from the caller's tag (the preview's), so saving the same choice again
    // lands on the same row instead of adding another.
    const sourceRowId = mode === "separate" ? `${record.sourceRowId}#separate-${separateTag}` : record.sourceRowId;
    const stored = await upsertRecord(db, keyring, kind, { householdId: household, ...record, sourceRowId });
    written.push({ kind, sourceRowId, ...stored });
    if (kind === "dispositions") {
      touched.add(`${record.accountId}\u0000${Number(String(record.disposedAt ?? "").slice(0, 4))}`);
    }
  }
  for (const key of touched) {
    const [accountId, yearText] = key.split("\u0000");
    await refreshClashNotes(db, keyring, household, accountId, Number(yearText));
  }
  return { written };
}

/** Recompute the clash note of every stored 1099 row for one account and year. */
async function refreshClashNotes(db, keyring, household, accountId, year) {
  const stored = (await readLedger(db, keyring, { householdId: household })).dispositions;
  for (const row of stored) {
    if (!FORM_1099_SOURCES.includes(row.source) || String(row.accountId) !== accountId) continue;
    if (Number(String(row.disposedAt ?? "").slice(0, 4)) !== year) continue;
    const others = stored.filter((other) => other.id !== row.id);
    const reasons = (Array.isArray(row.needsReview) ? row.needsReview : []).filter((reason) => !CLASH_REASONS.includes(reason));
    const clash = conflictReason(others, {
      accountId, taxYear: year, payer: row.payer, form: row.reportedForm, summary: row.isSummary === true,
    });
    if (clash) reasons.push(clash);
    const before = JSON.stringify(row.needsReview ?? []);
    if (JSON.stringify(reasons) === before) continue;
    const { id, ...rest } = row;
    const next = { ...rest };
    if (reasons.length > 0) next.needsReview = reasons; else delete next.needsReview;
    await overwriteRecord(db, keyring, "dispositions", id, { ...next, householdId: household });
  }
}

/* ---------------------------------------------------------------- carryovers */

/** Whose a carryover is. The taxpayer's unless another owner is named, except that a
 * loss out of a joint return is the joint return's until it is attributed to a spouse. */
function carryoverOwner(owner, filingStatusAtOrigin) {
  if (owner !== undefined && owner !== null && owner !== "") return String(owner);
  return String(filingStatusAtOrigin ?? "") === "mfj" ? "joint" : "taxpayer";
}

/**
 * The carryover one person has for one tax year. There is one record per owner per year
 * — the prior year's Crow return if it has one, else figures entered by hand — so a
 * second write for the same year and owner replaces the first instead of adding a row.
 */
export async function setCarryover(db, keyring, {
  householdId = DEFAULT_HOUSEHOLD,
  taxYear,
  owner,
  shortTerm,
  longTerm,
  filingStatusAtOrigin,
  carrySource,
} = {}) {
  const year = Number(taxYear);
  if (!Number.isInteger(year)) {
    throw new LedgerValidationError("A carryover needs the tax year it is used in.");
  }
  return upsertRecord(db, keyring, "carryovers", {
    householdId,
    source: CARRYOVER_SOURCE,
    sourceRowId: `${year}:${carryoverOwner(owner, filingStatusAtOrigin)}`,
    taxYear: year,
    // The owner the row id says the record is stored under is the owner stored with it,
    // so a carryover can never be written as one owner's and read back as another's.
    owner: carryoverOwner(owner, filingStatusAtOrigin),
    shortTerm,
    longTerm,
    filingStatusAtOrigin,
    carrySource,
  });
}

const SPLIT_NEEDS_REVIEW = "carryover split needs review";
const SPLIT_FROM_JOINT_MESSAGE = `The loss carryover from a joint return needs review before it can be used: ${SPLIT_NEEDS_REVIEW}`
  + " — the loss must be attributed to the spouse who had it (Treas. Reg. §1.1212-1(c)).";
const SPLIT_BETWEEN_SPOUSES_MESSAGE = "This year has a loss carryover for each spouse, so it needs review before it can be used: "
  + `${SPLIT_NEEDS_REVIEW} — the loss must be attributed to the spouse who had it (Treas. Reg. §1.1212-1(c)).`;

function splitNeedsReview(message) {
  return { blocked: true, message, needsReview: SPLIT_NEEDS_REVIEW };
}

/**
 * The carryover a return for `taxYear` may use, or null when there is none.
 *
 * A change between a joint return and a separate one goes the other way for the two
 * spouses: how a joint carryover is split between them is not decided anywhere, so the
 * figures are withheld and the person is asked to review rather than shown a number
 * nobody chose. Two separate carryovers asked for on one joint return are each spouse's
 * own figures, so they add up, short and long separately.
 *
 * Any return that is not joint gets one owner's own figures and never a total of two:
 * the named owner's record when one is named and the household has it, nothing at all
 * when it names an owner with no record, and — with nobody named and a record for each
 * spouse — the same review, because whose loss it is has not been said.
 */
export async function carryoverFor(db, keyring, {
  householdId = DEFAULT_HOUSEHOLD,
  taxYear,
  filingStatus,
  owner,
} = {}) {
  const records = await listRecords(db, keyring, "carryovers", { householdId, taxYear });
  if (records.length === 0) return null;
  const asked = String(filingStatus ?? "");
  const named = owner === undefined || owner === null || owner === "" ? null : String(owner);
  const origins = new Set(records.map((record) => String(record.filingStatusAtOrigin ?? "")));

  // A joint return's carryover on any separate-shaped return.
  if (origins.has("mfj") && asked !== "mfj") return splitNeedsReview(SPLIT_FROM_JOINT_MESSAGE);

  // A joint return is the one return two people's records may be added up on: it is one
  // return for the household, and each record is one owner's own figures.
  if (asked === "mfj") return passThrough(records);

  // Every other return belongs to one person: the named owner's own record, and nothing
  // from a record that is another owner's.
  if (named) {
    const mine = records.find((record) => String(record.owner ?? "") === named);
    return mine ? passThrough([mine]) : null;
  }

  // Nobody said whose return this is: one owner's record answers for the year, and a
  // record for each spouse is the split question again.
  const owners = new Set(records.map((record) => String(record.owner ?? "")));
  if (owners.size > 1) return splitNeedsReview(SPLIT_BETWEEN_SPOUSES_MESSAGE);
  return passThrough(records);
}

/** The figures of one record, or of several added up short and long. */
function passThrough(records) {
  return {
    shortTerm: records.reduce((sum, record) => sum + Number(record.shortTerm ?? 0), 0),
    longTerm: records.reduce((sum, record) => sum + Number(record.longTerm ?? 0), 0),
    carrySource: records[0].carrySource,
  };
}

/* -------------------------------------------------------------------- digest */

function sha256Hex(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/** The digest of a household with nothing recorded for the year, or before it. */
export const EMPTY_LEDGER_DIGEST = sha256Hex("[]");

function canonicalRecord(kind, record) {
  const fields = {};
  for (const key of Object.keys(record).sort()) {
    if (["id", "householdId", "source", "sourceRowId", "taxYear", "reviewFlag"].includes(key)) continue;
    fields[key] = record[key];
  }
  return {
    kind,
    id: record.id,
    householdId: record.householdId,
    source: record.source,
    sourceRowId: String(record.sourceRowId ?? ""),
    taxYear: record.taxYear ?? null,
    reviewFlag: record.reviewFlag ?? null,
    fields,
  };
}

/**
 * A fingerprint of the household's ledger as one tax year sees it: every record of the
 * household with no year of its own or a year up to and including `taxYear`, opened and
 * put in a fixed order. Any change to any of them changes the digest; the order the rows
 * came back in does not.
 */
export async function ledgerDigest(db, keyring, householdId = DEFAULT_HOUSEHOLD, taxYear = null) {
  const rows = [];
  for (const kind of LEDGER_KINDS) {
    const records = await listRecords(db, keyring, kind, {
      householdId,
      toYear: taxYear === null || taxYear === undefined ? undefined : taxYear,
    });
    for (const record of records) rows.push(canonicalRecord(kind, record));
  }
  rows.sort((a, b) => (a.kind === b.kind
    ? (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    : (a.kind < b.kind ? -1 : 1)));
  return sha256Hex(JSON.stringify(rows));
}

/**
 * Whether a stored result needs recalculating: `true` when it was calculated from a
 * different ledger, `false` when the digits still match, and "unknown" when it carries no
 * ledger digest at all — a result stored before the ledger existed, which nothing here can
 * call out of date.
 */
export function recalculateNeeded(storedResult, currentDigest) {
  const stored = storedResult?.ledgerDigest;
  if (stored === undefined || stored === null || stored === "") return "unknown";
  return stored !== currentDigest;
}

/* ----------------------------------------------------------------- migration */

/** A ledger migration that did not run. Its message says what is wrong in plain words. */
export class LedgerMigrationAborted extends Error {
  constructor(message) {
    super(message);
    this.name = "LedgerMigrationAborted";
  }
}

function localStamp(now) {
  const two = (value) => String(value).padStart(2, "0");
  return `${now.getFullYear()}${two(now.getMonth() + 1)}${two(now.getDate())}`
    + `-${two(now.getHours())}${two(now.getMinutes())}${two(now.getSeconds())}`;
}

async function databaseFile(db) {
  const rows = (await db.execute("PRAGMA database_list")).rows;
  const main = rows.find((row) => String(row.name) === "main");
  const file = main?.file ? String(main.file) : "";
  return file || null;
}

function firstLine(err) {
  return String(err?.message ?? err ?? "no reason given").split("\n")[0].trim();
}

/** Quote an SQL identifier. */
const quoteId = (name) => `"${String(name).replace(/"/g, '""')}"`;

/**
 * Copy the tax tables (tax_* and tax_meta, which holds the salt and the sealed index key) and
 * their indexes into the empty database file `target`. Nothing else in crow.db goes in: it
 * belongs to other bundles and would be kept here for as long as the backup is.
 */
async function copyTaxTables(db, target) {
  const objects = (await db.execute(
    "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL AND tbl_name LIKE 'tax\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND type IN ('table','index') ORDER BY type DESC, name",
  )).rows;
  const tables = objects.filter((o) => o.type === "table" && !/^\s*CREATE\s+VIRTUAL/i.test(String(o.sql)));
  await db.execute({ sql: "ATTACH DATABASE ? AS taxbk", args: [target] });
  try {
    // One transaction: every table comes from the same snapshot.
    await db.execute("BEGIN");
    for (const t of tables) {
      const ddl = String(t.sql).replace(/^\s*CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:"[^"]+"|`[^`]+`|\[[^\]]+\]|\S+)/i, `CREATE TABLE taxbk.${quoteId(t.name)}`);
      await db.execute(ddl);
      await db.execute(`INSERT INTO taxbk.${quoteId(t.name)} SELECT * FROM main.${quoteId(t.name)}`);
    }
    const names = new Set(tables.map((t) => String(t.name)));
    for (const ix of objects.filter((o) => o.type === "index" && names.has(String(o.tbl_name)))) {
      const ddl = String(ix.sql).replace(/^(\s*CREATE\s+(?:UNIQUE\s+)?INDEX\s+)(?:IF\s+NOT\s+EXISTS\s+)?(?:"[^"]+"|`[^`]+`|\[[^\]]+\]|\S+)(\s+ON\s+)/i, `$1taxbk.${quoteId(ix.name)}$2`);
      await db.execute(ddl);
    }
    await db.execute("COMMIT");
  } catch (err) {
    await db.execute("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    await db.execute("DETACH DATABASE taxbk").catch(() => {});
  }
}

/**
 * Copy the tax tables to `<name>.pre-ledger-<date>-<time>.bak` next to it (or in
 * `backupDir`), before anything about it is changed. The copy is SQLite's own table copy (`tax_*` and `tax_meta` only, never the other bundles' tables), never a raw copy of a live database file, and only the owner may
 * read it: the target is created owner-only before SQLite writes into it, and the
 * permissions are taken back after any copy that wrote the file itself. Throws a plain
 * Error when no copy could be made, leaving no partial file behind.
 */
export async function backupDatabase(db, { now = new Date(), backupDir } = {}) {
  const file = await databaseFile(db);
  if (!file) throw new Error("the database has no file on disk to copy");

  const folder = backupDir ? String(backupDir) : dirname(file);
  const stem = `${basename(file)}.pre-ledger-${localStamp(now)}`;
  try {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    // A folder that was already there keeps whatever mode it had: the copy is private, so the
    // folder it sits in is too.
    chmodSync(folder, 0o700);
  } catch {
    throw new Error("the backup folder could not be made");
  }

  let target = join(folder, `${stem}.bak`);
  let created = false;
  for (let attempt = 0; attempt < 5 && !created; attempt++) {
    if (attempt > 0) target = join(folder, `${stem}-${attempt + 1}.bak`);
    try {
      // Owner-only from the moment it exists, so no other user can read it even for the
      // instant between the file appearing and its permissions being set.
      closeSync(openSync(target, "wx", 0o600));
      created = true;
    } catch (err) {
      if (err?.code !== "EEXIST") throw new Error("the backup file could not be created");
    }
  }
  if (!created) throw new Error("the backup file could not be created");

  const discard = () => {
    try { rmSync(target, { force: true }); } catch { /* nothing to remove */ }
    try { rmSync(`${target}-journal`, { force: true }); } catch { /* nothing to remove */ }
  };

  try {
    await copyTaxTables(db, target);
  } catch (err) {
    discard();
    throw new Error(`the database could not be copied (${firstLine(err)})`);
  }

  try {
    chmodSync(target, 0o600);
  } catch {
    discard();
    throw new Error("the backup file could not be made private to its owner");
  }
  return target;
}

async function metaValue(db, key) {
  try {
    const rows = (await db.execute({ sql: "SELECT value FROM tax_meta WHERE key = ?", args: [key] })).rows;
    return rows[0]?.value ?? null;
  } catch {
    return null; // no tax_meta yet: nothing was marked done
  }
}

/**
 * Whether a stored `ledger_v1_done` value is a note this keyring sealed. The row is only a
 * hint: it decides nothing on its own, and an unsealed or planted value is ignored (so the
 * backup and the migration still run).
 */
function ledgerMarkerVerified(stored, keyring) {
  if (typeof stored !== "string" || !stored.startsWith(V2_PREFIX)) return false;
  try {
    keyring.open(stored, { aad: MARKER_AAD });
    return true;
  } catch {
    return false;
  }
}

/** Whether the ledger migration has already run, and whether the rows' own seals are enforced.
 * The protection record answers when it knows this database; a keyring made without one decides
 * on the sealed hint, as before. The row in `tax_meta` is never the answer on its own. */
async function ledgerState(db, keyring) {
  const entry = eraState(keyring);
  if (entry) return { known: true, done: entry.ledgerDone === true, sealed: entry.rowSeal === true };
  return { known: false, done: ledgerMarkerVerified(await metaValue(db, MARKER), keyring), sealed: false };
}

async function tableColumns(db, table) {
  try {
    return (await db.execute(`PRAGMA table_info(${table})`)).rows.map((row) => String(row.name));
  } catch {
    return [];
  }
}

function yearOfReturn(row, data) {
  const fromData = Number(data?.taxYear);
  if (Number.isInteger(fromData)) return fromData;
  const fromColumn = Number(row.tax_year);
  return Number.isInteger(fromColumn) ? fromColumn : null;
}

/**
 * An identifier for the key a safety backup was sealed with: the id already carried at the
 * front of every record that key seals (the keyring's own), so nothing about a backup can
 * be worked out from the passphrase. A keyring with no key has no id, which is an error:
 * nothing was sealed with it.
 */
export function backupKeyId(keyring) {
  const id = String(keyring?.keyIdHex ?? "");
  if (id === "") throw new Error("There is no tax passphrase in hand, so a backup key cannot be named.");
  return id;
}

function* ledgerWritePhase({ keyring, now, backupPath, returnColumns, hasHousehold, dispositionRows }) {
  yield { sql: "CREATE TABLE IF NOT EXISTS tax_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)", args: [] };

  // The done hint is read again inside the write transaction: another process may have done
  // this work while this one was reading the returns. Only a value this key sealed counts.
  const marked = yield { sql: "SELECT value FROM tax_meta WHERE key = ?", args: [MARKER] };
  if (ledgerMarkerVerified(marked?.rows?.[0]?.value ?? null, keyring)) return { alreadyDone: true };

  // A database the tax tables were never created in gets them here, so the marker is never
  // written for a schema that lacks the household column.
  if (returnColumns.length === 0) yield { sql: RETURNS_TABLE_SQL, args: [] };
  for (const sql of ledgerSchemaStatements()) yield { sql, args: [] };
  // The row-version columns, on ledger tables an earlier release made.
  for (const kind of LEDGER_KINDS) {
    const info = yield { sql: `PRAGMA table_info(${TABLE_OF[kind]})`, args: [] };
    const names = (info?.rows ?? []).map((row) => String(row.name));
    for (const [name, declaration] of [
      ["rv", "INTEGER NOT NULL DEFAULT 0"],
      ["row_mac", "TEXT"],
    ]) {
      if (names.includes(name)) continue;
      yield { sql: `ALTER TABLE ${TABLE_OF[kind]} ADD COLUMN ${name} ${declaration}`, args: [] };
    }
  }
  if (!hasHousehold) {
    try {
      yield { sql: "ALTER TABLE tax_returns ADD COLUMN household_id TEXT NOT NULL DEFAULT 'default'", args: [] };
    } catch (err) {
      // Another process added the column first: it is there, which is what this wants.
      if (!/duplicate column name/i.test(String(err?.message || ""))) throw err;
    }
  }

  for (const row of dispositionRows) {
    if (row.exists) continue;
    const rv = 1;
    const { payload, columns } = sealPayload(keyring, "dispositions", row.id, row.fields, row.sourceRowId, rv);
    void columns; // a disposition keeps no plain column of its own
    const flags = {
      id: row.id,
      household_id: String(row.householdId),
      tax_year: row.taxYear ?? null,
      source: row.source,
      row_key: row.rowKey,
      review_flag: LEGACY_REVIEW_FLAG,
    };
    // A row that is already there is left exactly as it is, id and all: a second start
    // never re-seals a disposition under a new one.
    yield {
      sql: `INSERT INTO ${TABLE_OF.dispositions} (id, household_id, tax_year, source, row_key, review_flag, payload, rv, row_mac)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(household_id, source, row_key) DO NOTHING`,
      args: [row.id, flags.household_id, flags.tax_year, flags.source, flags.row_key, flags.review_flag, payload, rv, rowMacOf(keyring, "dispositions", flags, rv)],
    };
  }

  if (backupPath) {
    yield {
      sql: "INSERT OR REPLACE INTO tax_meta (key, value) VALUES (?, ?)",
      args: [
        `${BACKUP_META_PREFIX}${basename(backupPath)}`,
        JSON.stringify({ madeAt: new Date(now).toISOString(), keyId: backupKeyId(keyring) }),
      ],
    };
  }

  yield {
    sql: "INSERT OR REPLACE INTO tax_meta (key, value) VALUES (?, ?)",
    args: [MARKER, keyring.seal(new Date(now).toISOString(), MARKER_AAD)],
  };
  return { alreadyDone: false };
}

/** Walk a generator of statements through a synchronous run, handing back each result. A
 * statement that throws is raised inside the generator, so it can decide what to do. */
function driveSync(phase, run) {
  let input;
  let method = "next";
  for (;;) {
    const step = phase[method](input);
    if (step.done) return step.value;
    try {
      input = run(step.value);
      method = "next";
    } catch (err) {
      input = err;
      method = "throw";
    }
  }
}

/** The same walk, one awaited statement at a time. */
async function driveAsync(phase, run) {
  let input;
  let method = "next";
  for (;;) {
    const step = phase[method](input);
    if (step.done) return step.value;
    try {
      input = await run(step.value);
      method = "next";
    } catch (err) {
      input = err;
      method = "throw";
    }
  }
}

/**
 * Run the write phase as one IMMEDIATE write transaction.
 *
 * The client this bundle opens offers `runTransaction`, whose callback is synchronous —
 * the read-then-write unit never crosses an await, so no other statement on the handle can
 * slip between them. A libsql client offers `transaction("write")` instead; a client with
 * neither takes BEGIN IMMEDIATE and one statement at a time. Every one of the three is
 * IMMEDIATE and all-or-nothing.
 */
async function inWriteTransaction(db, phase) {
  // NOTE (libsql fallback): its write transaction opens its own connection, and this client offers
  // no way to set busy_timeout on that connection before BEGIN IMMEDIATE, so a write that meets a
  // locked database fails at once instead of waiting. The core client sets it (30 s).
  if (typeof db.runTransaction === "function") {
    return db.runTransaction((run) => driveSync(phase, (statement) => run(statement)));
  }
  if (typeof db.transaction === "function") {
    const transaction = await db.transaction("write");
    try {
      const result = await driveAsync(phase, (statement) => transaction.execute(statement));
      await transaction.commit();
      return result;
    } catch (err) {
      try { await transaction.rollback(); } catch { /* nothing to undo */ }
      throw err;
    } finally {
      try { await transaction.close(); } catch { /* already finished */ }
    }
  }
  await db.execute({ sql: "BEGIN IMMEDIATE", args: [] });
  try {
    const result = await driveAsync(phase, (statement) => db.execute(statement));
    await db.execute({ sql: "COMMIT", args: [] });
    return result;
  } catch (err) {
    try { await db.execute({ sql: "ROLLBACK", args: [] }); } catch { /* nothing to undo */ }
    throw err;
  }
}

/** One migration run at a time per database in this process. */
const MIGRATIONS = new WeakMap();

function serialiseMigration(db, work) {
  const previous = MIGRATIONS.get(db) ?? Promise.resolve();
  const run = previous.then(work, work);
  MIGRATIONS.set(db, run.then(() => {}, () => {}));
  return run;
}

/**
 * The one-time move of an install's existing capital-gains rows into the ledger.
 *
 * Nothing about the database changes before a safety backup of it exists, and one backup
 * is made per migration however many starts arrive together: a start that finds the done
 * marker answers at once, and the starts that get past it are run one at a time, with the
 * marker read again inside the write transaction for a start in another process.
 *
 * The write phase is one IMMEDIATE transaction: the ledger's tables are created,
 * `household_id` is added to `tax_returns`, every non-purged return's
 * `data.capitalGains` rows become dispositions flagged for review (their form box is not
 * known, and the row they came from is kept whole inside the sealed payload), and the
 * done marker is written. A record that cannot be opened stops the whole run before the
 * transaction, with a plain message: the migration is not marked done, and the database is
 * as it was.
 *
 * The returns' own capital-gains rows stay where they are, so the calculator keeps
 * reading them.
 */
export async function migrateLedger(db, keyring, { log = console.log, now = new Date(), backupDir, afterBackup } = {}) {
  const state = await ledgerState(db, keyring);
  if (state.done) {
    // The record says this install's migration ran. The structures are still made if they are
    // not there (a database file restored or re-created beside the same record): nothing about a
    // return changes, so no backup is needed for it.
    await ensureLedgerStructures(db);
    // The record knows this database but does not enforce the row seals yet: a start that was
    // restored, moved, or ended before its advance turns them on here, whatever the database's
    // own hint says. Only the record answers this.
    if (state.known && !state.sealed) await enforceRowSeals(db, keyring, { log });
    return { alreadyDone: true };
  }
  return serialiseMigration(db, () => runLedgerMigration(db, keyring, { log, now, backupDir, afterBackup }));
}

/** The ledger's tables, indexes and the return table's household column, made if missing. */
async function ensureLedgerStructures(db) {
  try {
    await ensureLedgerSchema(db);
    const columns = await tableColumns(db, "tax_returns");
    if (columns.length > 0 && !columns.includes("household_id")) {
      try {
        await db.execute("ALTER TABLE tax_returns ADD COLUMN household_id TEXT NOT NULL DEFAULT 'default'");
      } catch (err) {
        if (!/duplicate column name/i.test(String(err?.message || ""))) throw err;
      }
    }
  } catch {
    // A database that cannot be written here is reported by the caller's own work, not this.
  }
}

async function runLedgerMigration(db, keyring, { log, now, backupDir, afterBackup }) {
  // Read again now that this start has the database to itself in this process.
  const state = await ledgerState(db, keyring);
  if (state.done) {
    await ensureLedgerStructures(db);
    if (state.known && !state.sealed) await enforceRowSeals(db, keyring, { log });
    return { alreadyDone: true };
  }

  const returnColumns = await tableColumns(db, "tax_returns");
  const hasHousehold = returnColumns.includes("household_id");
  let returnCount = 0;
  if (returnColumns.length > 0) {
    returnCount = Number((await db.execute("SELECT COUNT(*) AS n FROM tax_returns")).rows[0]?.n ?? 0);
  }

  // 1. The safety backup comes first, before any change at all.
  let backupPath = null;
  if (returnCount > 0) {
    try {
      backupPath = await backupDatabase(db, { now, backupDir });
    } catch (err) {
      throw new LedgerMigrationAborted(
        `The tax database was NOT changed: a safety backup could not be made first (${firstLine(err)}). Fix that and restart.`,
      );
    }
    if (typeof log === "function") log(`[tax] safety backup of the tax database written to ${backupPath}`);
    // A seam for a test that wants something to happen between the backup and the write
    // transaction, as another process's start would.
    if (typeof afterBackup === "function") await afterBackup({ backupPath });
  }

  // 2. Read and open every return that holds capital-gains rows, before the transaction.
  const returns = returnColumns.length === 0
    ? []
    : (await db.execute({
      sql: `SELECT id, tax_year, status, data${hasHousehold ? ", household_id" : ""} FROM tax_returns WHERE status != 'purged'`,
      args: [],
    })).rows;

  const dispositionRows = [];
  let returnsMigrated = 0;
  for (const row of returns) {
    let data;
    try {
      data = await openJson(keyring, row.data, aadFor("tax_returns", "data", row.id));
    } catch (err) {
      throw new Error(
        `A saved return could not be opened, so the ledger was not set up and nothing was changed: ${firstLine(err)}`,
      );
    }
    const gains = Array.isArray(data?.capitalGains) ? data.capitalGains : [];
    if (gains.length === 0) continue;
    returnsMigrated++;

    const householdId = hasHousehold && row.household_id ? String(row.household_id) : DEFAULT_HOUSEHOLD;
    const taxYear = yearOfReturn(row, data);
    const source = `legacy-return:${row.id}`;

    for (let index = 0; index < gains.length; index++) {
      const original = gains[index] && typeof gains[index] === "object" && !Array.isArray(gains[index])
        ? gains[index]
        : {};
      const sourceRowId = String(index);
      const soldOn = isIsoDate(original.dateSold) ? original.dateSold : null;
      const fallback = Number.isInteger(taxYear) ? `${taxYear}-12-31` : null;
      const disposedAt = soldOn ?? fallback;
      const fields = {
        disposedAt: disposedAt ?? fail(`A sale in return ${row.id} has no usable sale date.`),
        box: "unknown",
        legacy: true,
        // The row it came from, whole and unchanged, so nothing an importer wrote is lost
        // by being moved into this ledger's own fields.
        legacyOriginal: original,
        // A copy of a form's own row: kept for reference, and never read as a live figure
        // until the re-sync rewrites it.
        stale_source: true,
      };

      const needsReview = [];
      // No figure becomes a zero: a proceeds amount nobody recorded stays missing and the
      // row says so, and so does a basis.
      if (typeof original.proceeds === "number" && Number.isFinite(original.proceeds)) {
        fields.proceeds = original.proceeds;
      } else {
        fields.proceeds = null;
        needsReview.push("proceeds_missing");
      }
      if (needsReview.length > 0) fields.needsReview = needsReview;
      if (!soldOn) fields.dateSoldAssumed = true;
      if (typeof original.costBasis === "number" && Number.isFinite(original.costBasis)) {
        fields.costBasis = original.costBasis;
      } else {
        fields.needsBasis = true;
      }
      if (typeof original.description === "string") fields.description = original.description;
      if (typeof original.dateAcquired === "string") fields.dateAcquired = original.dateAcquired;
      if (typeof original.isLongTerm === "boolean") fields.isLongTerm = original.isLongTerm;

      const normalized = validateRecord("dispositions", fields);
      const rowKey = rowKeyFor(keyring, "dispositions", source, sourceRowId);
      const existing = await findRowId(db, TABLE_OF.dispositions, householdId, source, rowKey);
      dispositionRows.push({
        id: existing ?? randomUUID(),
        householdId,
        source,
        sourceRowId,
        rowKey,
        taxYear: taxYearOf("dispositions", normalized),
        fields: normalized,
        exists: Boolean(existing),
      });
    }
  }

  // 3. One IMMEDIATE write transaction: tables, the household column, the dispositions,
  // the backup note and the done marker.
  const outcome = await inWriteTransaction(db, ledgerWritePhase({
    keyring,
    now,
    backupPath,
    returnColumns,
    hasHousehold,
    dispositionRows,
  }));
  if (outcome?.alreadyDone) {
    // The work was done between this run's backup and its write transaction, so the copy
    // this run just made is already stale: it goes again rather than being left behind.
    if (backupPath) {
      try {
        rmSync(backupPath, { force: true });
      } catch { /* the file is already gone, or not ours to remove */ }
      if (typeof log === "function") {
        log(`[tax] the ledger was already set up by another start, so the safety backup this run just made was removed again (${backupPath})`);
      }
    }
    // The rows were migrated by that earlier start, so what is left is the same: the record is
    // moved on to say so, and the seals are turned on. The hint in the database decided none of
    // this; it was only the sign that the work had been done.
    if (state.known) await enforceRowSeals(db, keyring, { log });
    return { alreadyDone: true };
  }

  const dispositionsMigrated = dispositionRows.filter((row) => !row.exists).length;

  // The row seals and the returns' status seals are enforced from here on: rows an earlier
  // release wrote get their version and their seal once, and a return with no status seal gets
  // one, before anything is refused for lacking it.
  await enforceRowSeals(db, keyring, { log });

  if (typeof log === "function") {
    log(
      `[tax] ledger migration: ${dispositionsMigrated} capital-gains row(s) from ${returnsMigrated} return(s) moved into the ledger`
      + `${backupPath ? ` (safety backup at ${backupPath})` : ""}`,
    );
  }

  return {
    alreadyDone: false,
    backupPath,
    dispositionsMigrated,
    returnsMigrated,
  };
}

function fail(message) {
  throw new Error(message);
}

/**
 * Turn the rows' own seals on: the ledger's structures, a version and a seal for every row an
 * earlier release wrote, and the protection record advanced LAST. Nothing about a row decides
 * this; the record does, and `upgradeRowSeals` only runs while the record says the seals are not
 * enforced yet, so a start that ends between the work and the advance is finished by the next.
 */
async function enforceRowSeals(db, keyring, { log } = {}) {
  await ensureLedgerStructures(db);
  const upgraded = await upgradeRowSeals(db, keyring);
  if (upgraded.failed > 0 && typeof log === "function") {
    log(`[tax] ${upgraded.failed} ledger record(s) could not be opened and were left as they are`);
  }
  if (upgraded.returnsUnopened > 0 && typeof log === "function") {
    log(`[tax] ${upgraded.returnsUnopened} saved return row(s) could not be opened and were left as they are`);
  }
  if (eraState(keyring)) advanceEra(keyring, { rowSeal: true, ledgerDone: true });
  return upgraded;
}

/**
 * Give every row an earlier release wrote its version and its seal, once, while the protection
 * record still says the seals are not enforced; and give every return a status seal. A row that
 * cannot be opened is left exactly as it is and counted: nothing here invents a record.
 */
async function upgradeRowSeals(db, keyring) {
  const out = { resealed: 0, failed: 0, returns: 0, returnsUnopened: 0, documents: 0, results: 0 };
  for (const kind of LEDGER_KINDS) {
    const table = TABLE_OF[kind];
    let rows = [];
    try { rows = (await db.execute(`SELECT * FROM ${table}`)).rows; } catch { continue; }
    for (const row of rows) {
      const rv = Number(row.rv ?? 0) || 0;
      if (rv >= 1) {
        // A row already at a version but with no seal (a release between the two): seal it as
        // it stands, at the version it carries.
        if (typeof row.row_mac !== "string" || row.row_mac === "") {
          try {
            await db.execute({ sql: `UPDATE ${table} SET row_mac = ? WHERE id = ?`, args: [rowMacOf(keyring, kind, row, rv), row.id] });
          } catch { out.failed++; }
        }
        continue;
      }
      let plain;
      try {
        plain = keyring.open(row.payload, { aad: aadFor(table, "payload", row.id) }).plain;
      } catch {
        out.failed++;
        continue; // nothing here opens it: it stays byte-identical
      }
      const nextRv = 1;
      const nextPayload = keyring.seal(plain, payloadAad(table, row.id, nextRv));
      try {
        await db.execute({
          sql: `UPDATE ${table} SET payload = ?, rv = ?, row_mac = ? WHERE id = ?`,
          args: [nextPayload, nextRv, rowMacOf(keyring, kind, row, nextRv), row.id],
        });
        out.resealed++;
      } catch {
        out.failed++;
      }
    }
  }

  // A return's status is sealed from here on: a row written before that gets its seal now. The
  // seal covers the return's id, its status, the household it belongs to and the version of the
  // pair, so a row an earlier release sealed over the id and the status alone is moved to this
  // shape once — and a seal nothing here wrote is left exactly as it is, for the reader to
  // refuse.
  //
  // A row whose sealed `data` nothing here opens is NOT a return this install wrote: it is left
  // byte-identical, counted, and it never moves the protection record. Otherwise whoever holds
  // the file could grow that record with rows of its own choosing — one anchor entry per planted
  // row — past the size the record can be read at, which would refuse the whole add-on. And only
  // a return that is (or was) filed needs an anchor version, so an anchor entry is written for
  // the rows whose status actually has to be protected against a replay.
  //
  // Every version collected here is written with ONE advance, after the loop: a rewrite and an
  // fsync of the whole record per row would be both slow and, on a large database, needlessly
  // risky.
  const statusAdvances = {};
  try {
    await ensureFilingSchema(db);
    const columns = (await db.execute("PRAGMA table_info(tax_returns)")).rows.map((row) => String(row.name));
    if (columns.includes("status_mac")) {
      const selects = ["id", "status", "status_mac", "data"];
      if (columns.includes("household_id")) selects.push("household_id");
      if (columns.includes("status_v")) selects.push("status_v");
      const rows = (await db.execute(`SELECT ${selects.join(", ")} FROM tax_returns`)).rows;
      for (const row of rows) {
        // Only a row whose own figures open under this key is a saved return of this install.
        try {
          keyring.open(row.data, { allowPlaintext: false, aad: aadFor("tax_returns", "data", row.id) });
        } catch {
          out.returnsUnopened++;
          continue;
        }
        const version = Number(row.status_v ?? 0) || 0;
        const stored = typeof row.status_mac === "string" ? row.status_mac : "";
        if (stored === returnStatusMac(keyring, row.id, row.status, row.household_id, version)) continue;
        if (stored !== "" && stored !== legacyReturnStatusMac(keyring, row.id, row.status)) continue;
        const anchored = row.status === "filed" || row.status === "purged";
        const next = anchored ? nextReturnStatusVersion(keyring, row.id, version) : version;
        const versionSet = columns.includes("status_v") ? ", status_v = ?" : "";
        const args = [returnStatusMac(keyring, row.id, row.status, row.household_id, next), row.id];
        if (versionSet) args.splice(1, 0, next);
        try {
          await db.execute({ sql: `UPDATE tax_returns SET status_mac = ?${versionSet} WHERE id = ?`, args });
        } catch {
          out.failed++;
          continue;
        }
        if (anchored) statusAdvances[String(row.id)] = next;
        out.returns++;
      }
    }
  } catch { /* no return table here: nothing to seal */ }
  if (Object.keys(statusAdvances).length > 0) {
    try {
      advanceEra(keyring, { statusV: statusAdvances });
    } catch {
      // The seals are written and the rows are readable; a record that could not be moved is
      // caught up by the next read of each of those rows (`verifiedReturnStatus`), which is why
      // this is not a failure of the pass.
    }
  }

  // A document's own status, owner and type are sealed from here on: every document an earlier
  // release wrote gets its seal now, tied to the columns as they stand.
  try {
    const columns = (await db.execute("PRAGMA table_info(tax_documents)")).rows.map((row) => String(row.name));
    if (columns.includes("doc_mac")) {
      const rows = (await db.execute("SELECT id, status, owner, doc_type, doc_mac FROM tax_documents")).rows;
      for (const row of rows) {
        if (typeof row.doc_mac === "string" && row.doc_mac !== "") continue;
        await db.execute({
          sql: "UPDATE tax_documents SET doc_mac = ? WHERE id = ?",
          args: [documentMac(keyring, row), row.id],
        });
        out.documents++;
      }
    }
  } catch { /* no document table here: nothing to seal */ }

  // A saved result carries the digest of the sealed data it was worked out from. A result stored
  // before that gets the digest of what its row holds now; a digest that is there and does not
  // match is a result of another version of the data, left for the reader to refuse.
  try {
    const rows = (await db.execute(
      "SELECT id, data, result FROM tax_returns WHERE result IS NOT NULL AND result != ''",
    )).rows;
    for (const row of rows) {
      let result;
      try {
        result = await openJson(keyring, row.result, aadFor("tax_returns", "result", row.id));
      } catch {
        out.failed++;
        continue;
      }
      if (!result || typeof result !== "object" || Array.isArray(result)) continue;
      const expected = dataHashOf(row.data);
      if (result.dataHash === expected) continue;
      if (result.dataHash !== undefined && result.dataHash !== null && result.dataHash !== "") continue;
      try {
        await db.execute({
          sql: "UPDATE tax_returns SET result = ? WHERE id = ? AND result = ?",
          args: [
            keyring.seal(JSON.stringify({ ...result, dataHash: expected }), aadFor("tax_returns", "result", row.id)),
            row.id,
            row.result,
          ],
        });
        out.results++;
      } catch {
        out.failed++;
      }
    }
  } catch { /* no return table here: nothing to bind */ }

  return out;
}