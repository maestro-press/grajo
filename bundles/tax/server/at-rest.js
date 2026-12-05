/**
 * Crow Tax — records and generated forms at rest.
 *
 * Every figure Crow Tax stores is sealed with the bundle key:
 *   tax_returns.data, tax_returns.result                        → keyring.seal()
 *   tax_documents.extracted_data, tax_documents.warnings        → keyring.seal()
 *   generated PDFs under <CROW_HOME>/tax-output                 → encryptDocument()
 *   uploaded documents under <CROW_HOME>/tax-documents           → encryptDocument()
 *
 * Each sealed value carries its own associated-data label (aadFor): a value moved to
 * another row or column no longer opens, so it is reported as damage instead of read.
 *
 * Three columns a row is READ by are sealed beside the sealed values, because what they say
 * decides what the figures are taken to be: a return's `status` and `status_mac` (with its
 * `household_id` and `status_v` inside the seal), a document's `status`, `owner` and
 * `doc_type` in `doc_mac`, and the sealed `data` a saved `result` was worked out from in the
 * result's own `dataHash`. Every writer sets them in the same statement it writes the row.
 *
 * A value nothing opens is an error with a plain message, never a fall back to the stored
 * text. The only exception is the one-time migration below: values an older release left
 * as plain JSON are sealed, after which reading one is an error too.
 *
 * A value in the older per-record format (crypto.js encrypt()/decrypt()) is refused every-
 * where except that one migration, so a legacy ciphertext pasted into a row is never read as
 * a record and never counts as a marker or a window.
 *
 * WHICH PASSES AND WHICH READ A PLAIN VALUE IS NOT DECIDED HERE. The whole answer — the window,
 * whether the plaintext pass has finished, whether the row seals are enforced, how much clean-up
 * is owed — lives in the protection record under the instance's secrets folder (tax-era.js),
 * outside the database every contained bot can write. `tax_meta` holds the key material and two
 * notes that are now only HINTS, so an older release still finds them and nothing decides on
 * them:
 *   kdf_salt        the 16-byte salt every derived key uses (shared by the whole instance)
 *   index_key       the stable 32 bytes an HMAC index column is built from, sealed
 *   at_rest_v2_done a sealed note that the plaintext pass last ran clean
 *   legacy_window   a sealed note that a first keying happened (never a window of its own)
 * The salt and the index key are the key material of the whole database: without those two
 * rows nothing in it can be read, so any backup has to include tax_meta.
 */
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";

import { TaxKeyError, createKeyring, kdfDerivationCount, needsUpgrade, V2_PREFIX } from "./crypto.js";
import {
  decryptDocument,
  encryptDocument,
  encryptStoredDocuments,
  isEncryptedDocument,
  legacyTaxDocsDir,
  taxDocsDir,
  writePrivateAtomic,
} from "./documents-crypto.js";
import { LEDGER_KINDS, TABLE_OF } from "../engine/ledger-schema.js";
import {
  ERA_MISSING_MESSAGE,
  KEY_ROWS_MISSING_MESSAGE,
  TaxEraError,
  advanceEntry,
  createEntryIfAbsent,
  dbIdOf,
  eraFilePath,
  readEntry,
} from "./tax-era.js";

export { TaxEraError, eraFilePath, kdfDerivationCount, needsUpgrade, taxDocsDir, legacyTaxDocsDir, writePrivateAtomic };

const SALT_BYTES = 16;
const SALT_PATTERN = new RegExp(`^[0-9a-f]{${SALT_BYTES * 2}}$`);
const INDEX_BYTES = 32;
const MARKER = "at_rest_v2_done";
/** A sealed note kept beside the protection record: written at the end of a clean pass so an
 * older release still finds its marker, and read only as a hint. */
const WINDOW = "legacy_window";
const WINDOW_AAD = aadFor("tax_meta", WINDOW, WINDOW);
/** A scrub (VACUUM + WAL truncate) that could not run is retried on the next start. */
const MARKER_AAD = aadFor("tax_meta", MARKER, MARKER);
const SCRUB_PENDING = "scrub_pending";
const META_TABLE = "CREATE TABLE IF NOT EXISTS tax_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)";
const SAFE_NAME = /^[A-Za-z0-9._-]+$/;
const OUTPUT_SUFFIX = ".enc";
/** Where an older release wrote generated forms as plain PDFs (the bundle's pdf/output). */
const LEGACY_PDF_DIR = fileURLToPath(new URL("../pdf/output", import.meta.url));

/** What a return whose saved status does not match its own record is told. */
export const STATUS_DAMAGED_MESSAGE =
  "This return's saved status does not match its record, so it was not used.";

/** What a document whose saved status, owner or type does not match its own record is told. */
export const DOCUMENT_DAMAGED_MESSAGE =
  "This document's saved status does not match its record, so it was not used.";

/** What a saved result that does not belong to the saved data in its row is told. */
export const RESULT_DATA_MISMATCH_MESSAGE =
  "This return's saved figures do not match its saved data. Recalculate the return.";
/** The `code` a mismatch carries, so a caller can tell it from any other refused record: a
 * mismatch is "no saved result, recalculate", never damage. */
export const RESULT_DATA_MISMATCH_CODE = "RESULT_DATA_MISMATCH";

/** What a write that lost a race with another save of the same return is told. */
export const STATUS_CONFLICT_MESSAGE =
  "This return was changed by another save, so nothing was written. Try again.";

/** The first keying of a database nothing was ever keyed in. */
const FIRST_KEYING = Object.freeze({
  window: "open", v2Done: false, rowSeal: false, ledgerDone: false, scrubOwed: 1, scrubDone: 0,
});
/** A database keyed before this protection record existed, adopted from a done marker. */
const ADOPTED = Object.freeze({
  window: "spent", v2Done: true, rowSeal: false, ledgerDone: false, scrubOwed: 1, scrubDone: 0,
});
/**
 * A database that carries key rows nothing here opened, and no record this key opens either: the
 * rows are planted, or left over from another install. Its flags are the adopted ones on purpose —
 * there is nothing to migrate, so the window is SPENT as the record is made: no plain value is
 * accepted and no value in the older per-record format is decrypted on this install.
 */
const KEY_ROWS_SET_ASIDE = Object.freeze({
  window: "spent", v2Done: true, rowSeal: false, ledgerDone: false, scrubOwed: 1, scrubDone: 0,
});

/**
 * The associated-data label of one record: the table and column it lives in and the id of
 * its own row (`String`ed, so a numeric id is the same label as it is written). A ledger row
 * also carries its own version (`version`), so the payload an earlier write of the same row
 * sealed does not open in the row today.
 */
export function aadFor(table, column, rowId, version) {
  const base = `${table}.${column}:${rowId}`;
  return version === undefined || version === null || version === "" ? base : `${base}#${version}`;
}

const INDEX_KEY_AAD = aadFor("tax_meta", "index_key", "index_key");

/** Where generated forms live for this instance. */
export function taxOutputDir(env = process.env) {
  return join(env.CROW_HOME || join(homedir(), ".crow"), "tax-output");
}

async function metaValue(db, key) {
  const res = await db.execute({ sql: "SELECT value FROM tax_meta WHERE key = ?", args: [key] });
  return res.rows[0]?.value ?? null;
}

async function ensureSalt(db) {
  await db.execute({
    sql: "INSERT OR IGNORE INTO tax_meta (key, value) VALUES ('kdf_salt', ?)",
    args: [randomBytes(SALT_BYTES).toString("hex")],
  });
  const value = String(await metaValue(db, "kdf_salt") ?? "");
  if (!new RegExp(`^[0-9a-f]{${SALT_BYTES * 2}}$`).test(value)) {
    throw new Error("The tax key salt stored in this database is unreadable.");
  }
  return Buffer.from(value, "hex");
}

/**
 * The instance's index key: created once, sealed under the current passphrase. Two
 * processes starting together agree on one value (INSERT OR IGNORE, then read). After a
 * passphrase change it is opened with the previous key and sealed again with the new one,
 * so the values built from it never change.
 */
async function ensureIndexKey(db, { salt, key, previous }) {
  const current = createKeyring({ salt, key });
  const reader = previous && previous !== key ? createKeyring({ salt, key, previous }) : current;
  const read = () => metaValue(db, "index_key");

  let stored = await read();
  if (!stored) {
    await db.execute({
      sql: "INSERT OR IGNORE INTO tax_meta (key, value) VALUES ('index_key', ?)",
      args: [current.seal(randomBytes(INDEX_BYTES).toString("hex"), INDEX_KEY_AAD)],
    });
    stored = await read();
  }
  if (!stored) throw new Error("The tax index key could not be stored.");

  const opened = reader.open(stored, { aad: INDEX_KEY_AAD });
  if (opened.usedPrevious) {
    await db.execute({
      sql: "UPDATE tax_meta SET value = ? WHERE key = 'index_key' AND value = ?",
      args: [current.seal(opened.plain, INDEX_KEY_AAD), stored],
    });
  }
  return Buffer.from(opened.plain, "hex");
}

/** True when the stored marker is a sealed note this keyring opens. Plain text, an older
 * release's timestamp, and a value in the older per-record format do not count. */
function markerValid(stored, keyring) {
  if (typeof stored !== "string" || stored === "") return false;
  if (!stored.startsWith(V2_PREFIX)) return false;
  try {
    keyring.open(stored, { aad: MARKER_AAD });
    return true;
  } catch { return false; }
}

/**
 * Whether a database this record does not know can be adopted: the salt has to be there, the
 * index key has to open with this key, and the done marker has to be a note this key sealed.
 * Anything else is not an adoption — a planted key row is not key material.
 */
function adoptionOpens(markerStored, { salt, key, previous, indexStored }) {
  try {
    if (typeof indexStored !== "string" || indexStored === "") return false;
    const candidate = createKeyring({ salt, key, previous });
    try { candidate.open(indexStored, { aad: INDEX_KEY_AAD }); } catch { return false; }
    return markerValid(markerStored, candidate);
  } catch { return false; }
}

/** Whether one table's column holds any value carrying the current format's prefix. A table that
 * is not in this database holds none: the panel creates `tax_documents` later and the seven
 * ledger tables are created lazily, so most of them are absent on any given install. */
async function tableHasSealedValue(db, table, column) {
  try {
    const res = await db.execute({
      sql: `SELECT 1 FROM ${table} WHERE ${column} LIKE ? LIMIT 1`,
      args: [`${V2_PREFIX}%`],
    });
    return res.rows.length > 0;
  } catch { return false; }
}

/**
 * Whether this database's own tables hold a value carrying the current format's prefix: any of
 * the four sealed return/document columns, or a ledger row's payload (all seven ledger tables).
 * "sealed" or "fresh", nothing else: a table that is not here holds no value, and a missing
 * table is no evidence of anything.
 *
 * A PREFIX IS NOT A RECORD. Any writer of this database can plant one, so this answer never
 * decides that a database was keyed and never decides that records are here: only
 * `dbHoldsSealedData` asks whether a value really opens, and that is the question a missing
 * protection record turns on. This is used where there is no salt to check a value with, and a
 * prefixed value is then the only evidence there is.
 */
export async function dbSealedState(db) {
  for (const { table, column } of AT_REST_COLUMNS) {
    if (await tableHasSealedValue(db, table, column)) return "sealed";
  }
  for (const kind of LEDGER_KINDS) {
    if (await tableHasSealedValue(db, TABLE_OF[kind], "payload")) return "sealed";
  }
  return "fresh";
}

/** How many prefixed values one call looks at before it answers that nothing here opens. A
 * database whose first fifty candidates all fail is treated as holding no record at all. */
const SEALED_PROBE_LIMIT = 50;

/** True when one stored value really opens with this ring under one of the labels its own row
 * gives it. A value that merely carries the prefix opens under none of them. */
function opensUnderLabel(ring, value, labels) {
  if (typeof value !== "string" || !value.startsWith(V2_PREFIX)) return false;
  for (const aad of labels) {
    try { ring.open(value, { aad }); return true; } catch { /* the next label, or nothing */ }
  }
  return false;
}

/**
 * True when this database holds a record that really opens with this key: a value in one of the
 * four sealed return/document columns, or a ledger row's payload, read under the label its own row
 * gives it (`aadFor`, or a ledger payload's versioned label, with the unversioned one tried too
 * for a row an older release wrote).
 *
 * Nothing verifies without a valid salt: without it no key is derived, so no value can be shown
 * to be a record. The search is bounded — at most SEALED_PROBE_LIMIT candidates per call — so a
 * database full of planted prefixes costs no more than a database full of records.
 */
export async function dbHoldsSealedData(db, { salt, key, previous = "" } = {}) {
  if (!salt || !key) return false;
  let ring;
  try { ring = createKeyring({ salt, key, previous }); } catch { return false; }
  let budget = SEALED_PROBE_LIMIT;

  for (const { table, column } of AT_REST_COLUMNS) {
    if (budget <= 0) return false;
    let rows = [];
    try {
      rows = (await db.execute({
        sql: `SELECT id, ${column} AS value FROM ${table} WHERE ${column} LIKE ? LIMIT ?`,
        args: [`${V2_PREFIX}%`, budget],
      })).rows;
    } catch { continue; } // this table is not in this database
    budget -= rows.length;
    for (const row of rows) {
      if (opensUnderLabel(ring, row.value, [aadFor(table, column, row.id)])) return true;
    }
  }

  for (const kind of LEDGER_KINDS) {
    if (budget <= 0) return false;
    const table = TABLE_OF[kind];
    let rows = [];
    try {
      rows = (await db.execute({
        sql: `SELECT id, rv, payload FROM ${table} WHERE payload LIKE ? LIMIT ?`,
        args: [`${V2_PREFIX}%`, budget],
      })).rows;
    } catch { continue; } // this table is not in this database
    budget -= rows.length;
    for (const row of rows) {
      const rv = Number(row.rv);
      const versioned = Number.isInteger(rv) && rv >= 1 ? rv : undefined;
      if (opensUnderLabel(ring, row.payload, [
        aadFor(table, "payload", row.id, versioned),
        aadFor(table, "payload", row.id),
      ])) return true;
    }
  }
  return false;
}

/**
 * Set aside the key rows nothing here opened: each is RENAMED to `<key>_ignored_<ms>`, never
 * deleted. A restore may simply be looking at the wrong secrets folder, and a key row that is
 * gone cannot be read again; a row that is still there under a name nothing reads costs nothing.
 */
async function setAsideKeyRows(db) {
  const stamp = Date.now();
  for (const key of ["kdf_salt", "index_key", MARKER, WINDOW]) {
    try {
      await db.execute({
        sql: "UPDATE OR REPLACE tax_meta SET key = ? WHERE key = ?",
        args: [`${key}_ignored_${stamp}`, key],
      });
    } catch { /* a row that cannot be set aside is left exactly where it is */ }
  }
}

/**
 * The protection record's entry for the keyring's own database, or null when the keyring was
 * made without one. Reading it throws `TaxEraError` when the file is damaged: a caller that
 * cannot tell what was recorded must not go on.
 */
export function eraState(keyring) {
  const era = keyring?.era;
  if (!era?.path || !era?.dbId) return null;
  return readEntry(era.path, era.dbId);
}

/** Move the protection record's entry forward (forward-only: see tax-era.js). */
export function advanceEra(keyring, patch) {
  const era = keyring?.era;
  if (!era?.path || !era?.dbId) return null;
  return advanceEntry(era.path, era.dbId, patch);
}

/**
 * The keyring for this database, plus `legacyPlaintextAllowed`: plain JSON can be read only
 * while the protection record says the one-time window is open.
 *
 * The record is the authority. A database it already knows is decided by its entry alone: a
 * deleted, forged or replayed row in `tax_meta` changes nothing. A database it does not know is
 * either one nothing was ever keyed in (a first keying, the record made here) or one that was
 * keyed before this record existed: that one is adopted only from a done marker this key opens,
 * and otherwise refused when a record in it really opens, because nothing here can tell a fresh
 * install from a database whose records are still there.
 *
 * Two rules keep a plantable row from locking or rewriting an install:
 *   - with no record and no key rows, the install is a first keying and the window opens, because
 *     an install from a release that never wrote `tax_meta` still has plain records to seal;
 *   - with no record and key rows that open nothing, and no value in this database that opens
 *     either, the rows are set aside — renamed, never deleted — and the install starts with the
 *     window SPENT: nothing here is left to migrate, and a window here would seal whatever plain
 *     value a writer had planted as a genuine record. Only a value that really OPENS refuses the
 *     install (ERA_MISSING), so a prefixed value, a junk salt and a renamed-away table count for
 *     nothing either way;
 *   - with a record that already knows this database, a missing salt is refused, never replaced:
 *     a new salt would leave every row there unreadable.
 */
export async function getKeyring(db, { key, previous = "", eraPath } = {}) {
  if (!key) {
    throw new TaxKeyError("CROW_TAX_ENCRYPTION_KEY is not set, so saved returns and uploaded documents cannot be read or saved.");
  }
  await db.execute(META_TABLE);
  const path = eraFilePath(process.env, eraPath);
  const dbId = await dbIdOf(db);
  let entry = readEntry(path, dbId); // a damaged file throws here, before anything is read
  const entryExisted = entry !== null;

  const saltStored = await metaValue(db, "kdf_salt");
  const indexStored = await metaValue(db, "index_key");
  const markerStored = await metaValue(db, MARKER);
  const windowStored = await metaValue(db, WINDOW);

  const salt = SALT_PATTERN.test(String(saltStored ?? "")) ? Buffer.from(String(saltStored), "hex") : null;
  const keyRows = saltStored !== null || indexStored !== null || markerStored !== null || windowStored !== null;

  let prefixedKnown = null;
  const prefixedState = async () => {
    if (prefixedKnown === null) prefixedKnown = await dbSealedState(db);
    return prefixedKnown;
  };

  // The salt is the one thing every key in this database is worked out from. Once the record
  // knows this database, a new one would only make the rows that are there unreadable, so a
  // missing salt is refused rather than written. With no salt in hand nothing can be shown to
  // open, so a value carrying the current format's prefix is the only evidence there is here.
  if (entryExisted && salt === null && (entry.v2Done === true || (await prefixedState()) === "sealed")) {
    throw new TaxEraError(KEY_ROWS_MISSING_MESSAGE);
  }

  let setRowsAside = false;
  if (!entry) {
    if (!keyRows) {
      // No key material anywhere: the first keying of a database nothing was keyed in.
      entry = createEntryIfAbsent(path, dbId, { ...FIRST_KEYING });
    } else if (salt !== null && adoptionOpens(markerStored, { salt, key, previous, indexStored })) {
      // This database was keyed before the protection record existed. It is adopted only from a
      // done marker this key opens: a fresh keying of a database that already holds something is
      // never assumed, and never opens a window.
      entry = createEntryIfAbsent(path, dbId, { ...ADOPTED });
      // stdout carries the MCP stream in the tax server: diagnostics go to stderr.
      console.error("[tax] protection record created from an already-upgraded database");
    } else if (await dbHoldsSealedData(db, { salt, key, previous })) {
      // A record in this database really opens with this key, and no done marker does: the
      // protection record is missing. Nothing here can tell that from a database someone else
      // keyed, so it is refused rather than keyed afresh.
      throw new TaxEraError(ERA_MISSING_MESSAGE);
    } else {
      // Key rows that open nothing, and no record this key opens: a fresh start is the only thing
      // they can be. There is nothing here to migrate, so the window is SPENT — a window over an
      // install with nothing to seal is a window over whatever plain value a writer planted. The
      // rows are set aside, not deleted: a restore may be looking at the wrong secrets folder.
      await setAsideKeyRows(db);
      setRowsAside = true;
      console.error("[tax] ignored unverified key rows in tax_meta; starting fresh");
      entry = createEntryIfAbsent(path, dbId, { ...KEY_ROWS_SET_ASIDE });
    }
  }

  // The salt every derived key comes from: created once, and created here only when the record
  // above let this call through. Rows just set aside are gone from their names, so this asks for
  // a new salt rather than reusing one the database no longer holds.
  const saltForKeys = (setRowsAside ? null : salt) ?? await ensureSalt(db);
  const indexKey = await ensureIndexKey(db, { salt: saltForKeys, key, previous });
  const keyring = createKeyring({ salt: saltForKeys, key, previous, indexKey });

  const legacyPlaintextAllowed = entry.window === "open" && entry.v2Done !== true;
  if (legacyPlaintextAllowed && windowStored === null) {
    // A hint for anything that still reads the old row. Nothing decides on it.
    await db.execute({
      sql: "INSERT OR IGNORE INTO tax_meta (key, value) VALUES (?, ?)",
      args: [WINDOW, keyring.seal(new Date().toISOString(), WINDOW_AAD)],
    });
  }
  // Only the migration reads this. openJson never accepts plain text, and the older format
  // only with the migration's explicit permission.
  return Object.assign(keyring, { legacyPlaintextAllowed, era: { path, dbId } });
}

/** True when an error is a record that cannot be read: a wrong key, damage, an older format
 * that is no longer accepted, a status that does not match its record, or plain text left in a
 * column after the one-time migration. */
export function isAtRestError(err) {
  if (err instanceof TaxKeyError || err instanceof TaxEraError) return true;
  return /different encryption key|not encrypted|older format|damaged|does not match its record|do not match its saved data|changed by another save/i.test(String(err?.message || ""));
}

/** Seal one JSON value, bound to the label of the record it belongs to. Null stays null. */
export async function sealJson(keyring, value, aad) {
  if (value === null || value === undefined) return null;
  return keyring.seal(JSON.stringify(value), aad);
}

/**
 * Open one JSON value; null (or an empty column) stays null. A value nothing opens throws,
 * and so does a value whose label is not this record's (it was moved there).
 */
export async function openJson(keyring, stored, aad) {
  if (stored === null || stored === undefined || stored === "") return null;
  const opened = keyring.open(stored, { allowPlaintext: false, aad });
  return JSON.parse(opened.plain);
}

// The columns the migration walks. `returnsData` marks the one reencryptToCurrentKey counts.
// `sealedAlways` marks `tax_returns.data`, which no release ever wrote as plain JSON: a plain
// value there is damage, never a record to seal. The plaintext pass covers the other three.
const AT_REST_COLUMNS = [
  { table: "tax_returns", column: "data", returnsData: true, sealedAlways: true },
  { table: "tax_returns", column: "result", returnsData: false },
  { table: "tax_documents", column: "extracted_data", returnsData: false },
  { table: "tax_documents", column: "warnings", returnsData: false },
];

async function rewrapIndexKey(db, keyring) {
  const stored = await metaValue(db, "index_key");
  if (!stored) return;
  let opened;
  try { opened = keyring.open(stored, { aad: INDEX_KEY_AAD }); } catch { return; } // an index key from another install: left alone
  if (!opened.usedPrevious) return;
  await db.execute({
    sql: "UPDATE tax_meta SET value = ? WHERE key = 'index_key' AND value = ?",
    args: [keyring.seal(opened.plain, INDEX_KEY_AAD), stored],
  });
}

/**
 * Delete the plain PDFs an earlier release left in one folder. Non-recursive; only regular
 * files whose name ends .pdf (any case) are removed, never a symlink or a folder. A folder
 * that is not a real folder — missing, or reached through a symlink — is skipped whole,
 * with everything inside it left where it is. Returns how many went.
 */
function removeOldPdfs(dirs) {
  let removed = 0;
  for (const dir of dirs || []) {
    // The folder itself has to be a real directory: a link to one is not followed.
    try { if (!lstatSync(dir).isDirectory()) continue; } catch { continue; }
    let entries = [];
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (!/\.pdf$/i.test(entry.name)) continue;
      const path = join(dir, entry.name);
      try {
        if (!lstatSync(path).isFile()) continue; // a symlink or a folder is left where it is
        rmSync(path, { force: true });
        removed++;
      } catch { /* not ours to remove */ }
    }
  }
  return removed;
}

/**
 * One pass over every sealed record (and, when given, the generated forms and uploaded
 * documents). Plain values are sealed; values an older release sealed, or that only the
 * previous passphrase opens, are re-sealed with the current one. Every write is a
 * compare-and-swap, so a save that lands meanwhile wins. A value neither key opens is left
 * exactly as it is, reported in `errors`, and counted in one log line: it does not hold the
 * marker back, because only a plaintext record that could not be sealed is a real failure.
 * Idempotent.
 *
 * Whether plain text and the older per-record format may be read is the protection record's
 * answer, never a row's: `alreadyDone` is its `v2Done` flag, and the window is open only while
 * its entry says so. At the end of a clean pass the record is advanced FIRST, and only then are
 * the database's own hints (the done marker, the window row) brought in line.
 *
 * `legacyPdfDirs` (default: the bundle's own pdf/output; tests pass their own, no environment
 * variable names a folder to sweep) removes the plain PDFs an earlier release wrote there. It runs on every
 * start, whatever the marker says.
 */
export async function migrateAtRest(db, keyring, { log = console.log, outputDir, docsDirs, legacyPdfDirs, scrub = false } = {}) {
  const out = {
    sealed: 0,
    upgraded: 0,
    errors: [],
    plaintextFailures: 0,
    unopenable: 0,
    outputsRotated: 0,
    oldPdfsDeleted: 0,
    alreadyDone: false,
    moved: 0,
    resultsRebound: 0,
  };
  const entry = eraState(keyring);
  out.alreadyDone = entry ? entry.v2Done === true : markerValid(await metaValue(db, MARKER), keyring);
  const windowOpen = entry ? entry.window === "open" && entry.v2Done !== true : keyring.legacyPlaintextAllowed === true;
  const allowPlaintext = !out.alreadyDone && windowOpen;
  // The older per-record format carries no row label, so it is read only in the same window.
  const allowLegacy = allowPlaintext;
  // Freed pages are overwritten with zeros for this pass's own writes (H1).
  const priorSecureDelete = await secureDeleteState(db);
  if (allowPlaintext) await setSecureDelete(db, 1);

  const dataMoved = [];

  for (const { table, column, returnsData, sealedAlways } of AT_REST_COLUMNS) {
    let rows;
    try {
      rows = (await db.execute({ sql: `SELECT id, ${column} AS value FROM ${table}`, args: [] })).rows;
    } catch { continue; } // the table does not exist in this database
    for (const row of rows) {
      const value = row.value;
      if (typeof value !== "string" || value === "") continue;
      const aad = aadFor(table, column, row.id);
      let opened;
      try {
        opened = keyring.open(value, { allowPlaintext: allowPlaintext && sealedAlways !== true, allowLegacy, aad });
      } catch (err) {
        // Nothing available opens it (another key, or damage): it stays byte-identical.
        out.unopenable++;
        out.errors.push(`${table}.${column} ${row.id}: ${err.message}`);
        continue;
      }
      if (!needsUpgrade(opened)) continue;
      const plaintext = opened.format === "plaintext";
      let res;
      let next;
      try {
        next = keyring.seal(opened.plain, aad);
        res = await db.execute({
          sql: `UPDATE ${table} SET ${column} = ? WHERE id = ? AND ${column} = ?`,
          args: [next, row.id, value],
        });
      } catch (err) {
        // A plaintext row that could not be sealed is a failure that holds the marker back.
        if (plaintext) out.plaintextFailures++;
        out.errors.push(`${table}.${column} ${row.id}: ${err.message}`);
        continue;
      }
      if (Number(res.rowsAffected ?? res.changes ?? 0) <= 0) continue; // a save landed first
      if (plaintext) out.sealed++;
      else out.upgraded++;
      if (returnsData && (plaintext || opened.usedPrevious)) out.moved++;
      // A new passphrase makes a new sealed `data` string: the saved result that says which
      // sealed data it was worked out from is moved to the new one, but only when it was bound
      // to the value just replaced — a result of any other data is left for its reader to refuse.
      if (table === "tax_returns" && column === "data") dataMoved.push({ id: row.id, from: value, to: next });
    }
  }

  for (const { id, from, to } of dataMoved) {
    try {
      const rows = (await db.execute({ sql: "SELECT result FROM tax_returns WHERE id = ? AND data = ?", args: [id, to] })).rows;
      const stored = rows[0]?.result;
      if (typeof stored !== "string" || stored === "") continue;
      const result = await openJson(keyring, stored, aadFor("tax_returns", "result", id));
      if (!result || typeof result !== "object" || Array.isArray(result)) continue;
      if (result.dataHash !== dataHashOf(from)) continue;
      const rebound = keyring.seal(JSON.stringify({ ...result, dataHash: dataHashOf(to) }), aadFor("tax_returns", "result", id));
      await db.execute({ sql: "UPDATE tax_returns SET result = ? WHERE id = ? AND result = ?", args: [rebound, id, stored] });
      out.resultsRebound++;
    } catch { /* a result nothing opens stays as it is, and is reported where it is read */ }
  }

  await rewrapIndexKey(db, keyring);

  if (outputDir) out.outputsRotated = await rotateOutputs(outputDir, { key: keyring.currentKey, previous: keyring.previousKey });

  if (docsDirs) {
    const docs = await encryptStoredDocuments(db, {
      key: keyring.currentKey,
      previous: keyring.previousKey || null,
      docsDirs,
    });
    if (docs.errors?.length) console.warn(`[tax] ${docs.errors.length} stored document(s) were left as they are: ${docs.errors.join("; ")}`);
  }

  out.oldPdfsDeleted = removeOldPdfs(legacyPdfDirs === undefined ? [LEGACY_PDF_DIR] : legacyPdfDirs);

  const parts = [];
  if (out.sealed || out.upgraded) {
    parts.push(`sealed ${out.sealed} plaintext value(s), upgraded ${out.upgraded} older encrypted value(s)`);
  }
  if (out.resultsRebound) parts.push(`moved ${out.resultsRebound} saved result(s) to the data it was worked out from`);
  if (out.outputsRotated) parts.push(`re-encrypted ${out.outputsRotated} generated form(s)`);
  if (parts.length > 0 && typeof log === "function") log(`[tax] at-rest migration: ${parts.join(", ")}`);
  if (out.unopenable > 0 && typeof log === "function") {
    log(`[tax] ${out.unopenable} record(s) could not be opened with the current keys and were left as they are`);
  }
  if (out.oldPdfsDeleted > 0 && typeof log === "function") {
    log(`[tax] removed ${out.oldPdfsDeleted} plaintext form(s) saved by an earlier release under pdf/output`);
  }

  if (out.plaintextFailures === 0 && !out.alreadyDone) {
    // THE RECORD FIRST: from here on the window is shut for every process, whatever happens to
    // the rows below.
    if (entry) advanceEra(keyring, { window: "spent", v2Done: true });
    await db.execute({
      sql: "INSERT OR REPLACE INTO tax_meta (key, value) VALUES (?, ?)",
      args: [MARKER, keyring.seal(new Date().toISOString(), MARKER_AAD)],
    });
    await db.execute({ sql: "DELETE FROM tax_meta WHERE key = ?", args: [WINDOW] });
    if (out.unopenable > 0 && typeof log === "function") {
      log(`[tax] ${out.unopenable} record(s) from an older release could not be opened and cannot be opened later; restore the right key and ask for a re-import`);
    }
  } else if (out.alreadyDone && !markerValid(await metaValue(db, MARKER), keyring)) {
    // The record says the pass is done and the database's own hint is missing or was tampered
    // with: the hint is rewritten. Nothing is read from it either way.
    await db.execute({
      sql: "INSERT OR REPLACE INTO tax_meta (key, value) VALUES (?, ?)",
      args: [MARKER, keyring.seal(new Date().toISOString(), MARKER_AAD)],
    });
  }

  // H1: values sealed in place leave their old bytes in freed pages and in the WAL. The clean-up
  // owed is counted in the protection record, so deleting the database's own pending row cannot
  // cancel the retry. Only the MCP server process passes `scrub: true`: a VACUUM of the whole
  // database must never run on the gateway's event loop. Anywhere else, a pass that owes one
  // leaves the pending mark and the MCP server's next start does the rebuild.
  const owedBefore = entry ? entry.scrubOwed : 0;
  const doneBefore = entry ? entry.scrubDone : 0;
  let owed = owedBefore;
  const bump = () => {
    owed += 1;
    const next = entry ? advanceEra(keyring, { scrubOwed: owed }) : null;
    if (next) owed = next.scrubOwed;
  };
  const sealedSomething = out.sealed > 0 || out.upgraded > 0;
  const pendingBefore = (await metaValue(db, SCRUB_PENDING)) !== null;
  out.scrubbed = null;
  if (entry) {
    if (sealedSomething) bump();
    if (scrub) {
      if (owed > doneBefore) {
        const ran = await scrubFreedPages(db, log);
        out.scrubbed = ran;
        if (ran) advanceEra(keyring, { scrubDone: owed });
      }
    } else if (sealedSomething || pendingBefore) {
      await db.execute({ sql: "INSERT OR REPLACE INTO tax_meta (key, value) VALUES (?, ?)", args: [SCRUB_PENDING, new Date().toISOString()] });
      if (owed <= doneBefore) bump();
    }
  } else if (out.sealed > 0 || pendingBefore) {
    // A keyring with no protection record in hand: the older behaviour, unchanged.
    if (scrub) out.scrubbed = await scrubFreedPages(db, log);
    else await db.execute({ sql: "INSERT OR REPLACE INTO tax_meta (key, value) VALUES (?, ?)", args: [SCRUB_PENDING, new Date().toISOString()] });
  }
  if (allowPlaintext) await setSecureDelete(db, priorSecureDelete);

  // Plain lines (no data) at every start while either is still outstanding.
  if (typeof log === "function") {
    const nowEntry = eraState(keyring);
    const cleanUpOwed = nowEntry
      ? nowEntry.scrubOwed > nowEntry.scrubDone
      : (await metaValue(db, SCRUB_PENDING)) !== null;
    if (cleanUpOwed) {
      log("[tax] a clean-up of the database file after sealing is still pending; the tax server retries it at its next start");
    }
    const stillOpen = nowEntry
      ? nowEntry.window === "open" && nowEntry.v2Done !== true
      : (await metaValue(db, WINDOW)) !== null;
    if (stillOpen) {
      log("[tax] the one-time sealing of records from an older release is still open: some records have not been sealed yet");
    }
  }

  return out;
}

/**
 * Run `work` with SQLite's `secure_delete` on, so the pages a delete or an overwrite frees are
 * wiped rather than left in the file. The setting it found is put back afterwards, whatever
 * `work` answers.
 */
export async function withSecureDelete(db, work) {
  const prior = await secureDeleteState(db);
  await setSecureDelete(db, 1);
  try {
    return await work();
  } finally {
    await setSecureDelete(db, prior);
  }
}

function sha256Hex(value) {
  return createHash("sha256").update(String(value ?? ""), "utf8").digest("hex");
}

/**
 * The household a return's row carries: "default" when the column is absent or empty. Private
 * to this module on purpose: the household sits inside the status seal beside the status, so
 * it is only ever read off a row whose seal was checked — `readVerifiedReturn` is the one way
 * out. A household read straight off a row is a household nothing checked.
 */
function householdOfRow(row) {
  return String(row?.household_id ?? "").trim() || "default";
}

/** A row's own status version, as a whole number that only ever counts up. */
export function returnStatusVersionOf(row) {
  const n = Number(row?.status_v);
  return Number.isInteger(n) && n >= 0 ? n : 0;
}

/** How many rows one write changed, in the shape both database clients answer with. */
export function changedRows(result) {
  return Number(result?.rowsAffected ?? result?.changes ?? 0);
}

/**
 * Refuse a status write that did not land on exactly the row it was read from: another save of
 * the same return got there first, so nothing of ours was written.
 */
export function requireStatusWrite(result) {
  if (changedRows(result) !== 1) throw new Error(STATUS_CONFLICT_MESSAGE);
  return true;
}

/** True once the protection record enforces the rows' own seals (never read from a row). */
function rowSealsEnforced(keyring) {
  if (!keyring?.era) return false;
  try {
    return eraState(keyring)?.rowSeal === true;
  } catch {
    return true; // a damaged protection record is never "not enforced"
  }
}

/** The protection record's entry for this database, or null; a damaged one throws. */
function recordOf(keyring) {
  if (!keyring?.era) return null;
  return eraState(keyring);
}

/**
 * The seal over one return's stored status: its own id and status, the household it belongs
 * to, and the version of the pair. A status edited by hand, moved to another household, or
 * replayed from an earlier copy no longer matches it.
 */
export function returnStatusMac(keyring, id, status, householdId, statusVersion) {
  const household = String(householdId ?? "").trim() || "default";
  const version = Number.isInteger(Number(statusVersion)) && Number(statusVersion) >= 0 ? Number(statusVersion) : 0;
  return keyring.hmac(
    `return-status\u0000${String(id)}\u0000${String(status)}\u0000${household}\u0000${version}`,
  );
}

/** The seal every release before this one wrote: the id and the status alone. It is read only
 * while the row seals are being turned on, so a row sealed by that release keeps its status. */
export function legacyReturnStatusMac(keyring, id, status) {
  return keyring.hmac(`return-status\u0000${String(id)}\u0000${String(status)}`);
}

/**
 * The next version of one return's status pair: one past the higher of the row's own version and
 * the version the protection record holds for it.
 *
 * NOTHING IS WRITTEN HERE. The record is moved to it only once the row write has landed
 * (`recordReturnStatusVersion`), because an anchor that runs ahead of the row is a return that
 * every later read refuses: a crash between the two, or two saves of one return, would lock the
 * return out of every tool, the recalculation included.
 */
export function nextReturnStatusVersion(keyring, id, currentVersion) {
  const key = String(id);
  const rowVersion = Number.isInteger(Number(currentVersion)) && Number(currentVersion) > 0 ? Number(currentVersion) : 0;
  const entry = recordOf(keyring);
  const anchored = Number(entry?.statusV?.[key] ?? 0) || 0;
  return Math.max(rowVersion, anchored) + 1;
}

/**
 * Move the protection record's anchor to a version whose row write has landed. Forward only (see
 * tax-era.js), and never a failure of the write: the row is already saved, and a record that
 * could not be moved is caught up by the next read of that row.
 */
export function recordReturnStatusVersion(keyring, id, version) {
  const entry = recordOf(keyring);
  if (!entry) return null;
  try {
    return advanceEra(keyring, { statusV: { [String(id)]: Number(version) || 0 } });
  } catch (err) {
    // stdout carries the MCP stream in the tax server: diagnostics go to stderr.
    console.error(`[tax] the protection record could not be moved to the status version just written (${err?.message ?? err}); the next read catches it up`);
    return null;
  }
}

/**
 * The status of one return, as its own seal says it is. A status whose seal is missing (once
 * the protection record enforces the row seals) or does not match it is refused: a return that
 * was frozen when it was filed is not unfrozen by editing one column. A pair whose version is
 * behind the one the protection record holds is a copy of an earlier write and is refused too.
 * A pair AHEAD of it is a write whose advance did not land (a crash, or a save that could not
 * reach the record): it is accepted, and the record catches up here, so an anchor that is
 * behind can never lock a return out.
 *
 * `row` has to carry the columns the seal covers — its id, status, `status_mac`, `household_id`
 * and `status_v` (readStatusRow reads them all) — because a row read from a narrower select
 * would be compared against a seal it cannot match.
 */
export function verifiedReturnStatus(keyring, row) {
  const status = String(row?.status ?? "");
  const stored = typeof row?.status_mac === "string" ? row.status_mac : "";
  const sealed = rowSealsEnforced(keyring);
  const entry = recordOf(keyring);
  if (stored === "") {
    if (sealed) throw new Error(STATUS_DAMAGED_MESSAGE);
    return status; // a row written before the seals were enforced
  }
  let expected;
  try {
    expected = returnStatusMac(keyring, row?.id, status, row?.household_id, returnStatusVersionOf(row));
  } catch {
    throw new Error(STATUS_DAMAGED_MESSAGE);
  }
  if (expected !== stored) throw new Error(STATUS_DAMAGED_MESSAGE);
  const rowVersion = returnStatusVersionOf(row);
  const anchored = Number(entry?.statusV?.[String(row?.id)] ?? 0) || 0;
  if (rowVersion < anchored) throw new Error(STATUS_DAMAGED_MESSAGE);
  // The row is where the write left it and the record is behind it: the record catches up. A
  // record that cannot be written changes nothing about this row, which is already sealed.
  if (rowVersion > anchored) recordReturnStatusVersion(keyring, row?.id, rowVersion);
  return status;
}

/**
 * One return's row as its status seal needs it, or null when it is not there. The household and
 * version columns are absent on a database the ledger never reached, so each shape is tried.
 */
export async function readStatusRow(db, id, extraColumns = []) {
  const shapes = [
    ["id", "status", "status_mac", "status_v", "household_id", ...extraColumns],
    ["id", "status", "status_mac", "household_id", ...extraColumns],
    ["id", "status", ...extraColumns],
  ];
  for (const columns of shapes) {
    try {
      const rows = (await db.execute({
        sql: `SELECT ${columns.join(", ")} FROM tax_returns WHERE id = ?`,
        args: [id],
      })).rows;
      return rows[0] ?? null;
    } catch { /* a column this database does not carry */ }
  }
  return null;
}

/**
 * One return as its own seal says it is: the row (with whatever extra columns the caller
 * asked for), the status that seal holds, and the household it belongs to. Null when the
 * return is not there at all.
 *
 * The status and the household are the two columns the seal covers AND the two a sibling
 * path would otherwise read raw — the household decides which ledger is read, the status
 * decides whether the return is frozen. A row whose status, household or version does not
 * match its seal throws the same plain error `verifiedReturnStatus` raises, so a caller can
 * never end up using either column off a row nothing checked.
 */
export async function readVerifiedReturn(db, keyring, id, extraColumns = []) {
  const row = await readStatusRow(db, id, extraColumns);
  if (!row) return null;
  return { row, status: verifiedReturnStatus(keyring, row), householdId: householdOfRow(row) };
}

/** One value inside a document's seal: null and the empty string are told apart. */
function docPart(value) {
  return value === null || value === undefined ? "\u0000-" : `\u0000=${String(value)}`;
}

/**
 * The seal over one document's own columns: the id, the status, the owner and the type. Those
 * decide what the document's figures are taken to be, and which person's return they land on.
 */
export function documentMac(keyring, row) {
  return keyring.hmac(
    `doc-seal${docPart(row?.id)}${docPart(row?.status)}${docPart(row?.owner)}${docPart(row?.doc_type)}`,
  );
}

/**
 * One document, as its own seal says it is. Once the row seals are enforced, a document whose
 * seal is missing or does not match is refused: an unreviewed document is not made confirmed,
 * and one person's figures are not filed as the other's, by editing a column.
 */
export function verifiedDocument(keyring, row) {
  const stored = typeof row?.doc_mac === "string" ? row.doc_mac : "";
  if (stored === "") {
    if (rowSealsEnforced(keyring)) throw new Error(DOCUMENT_DAMAGED_MESSAGE);
    return row; // a document saved before the seals were enforced
  }
  let expected;
  try {
    expected = documentMac(keyring, row);
  } catch {
    throw new Error(DOCUMENT_DAMAGED_MESSAGE);
  }
  if (expected !== stored) throw new Error(DOCUMENT_DAMAGED_MESSAGE);
  return row;
}

/** The digest of a sealed `data` column, which a saved result carries its own copy of. */
export function dataHashOf(sealedData) {
  return sha256Hex(sealedData);
}

/**
 * One return's saved result, null when there is none. Once the row seals are enforced, a result
 * whose data hash is missing or does not match the row's sealed data is REFUSED: figures worked
 * out from an earlier version of the return are not shown as if they were its own. The refusal
 * carries `code: RESULT_DATA_MISMATCH_CODE`, which is how the one caller that may work without a
 * result (the calculation) tells it from a record nothing opens.
 */
export async function openReturnResult(keyring, row) {
  const result = await openJson(keyring, row?.result, aadFor("tax_returns", "result", row?.id));
  if (result === null) return null;
  if (!rowSealsEnforced(keyring)) return result;
  const expected = typeof row?.data === "string" && row.data !== "" ? dataHashOf(row.data) : "";
  if (expected === "" || result?.dataHash !== expected) {
    const mismatch = new Error(RESULT_DATA_MISMATCH_MESSAGE);
    mismatch.code = RESULT_DATA_MISMATCH_CODE;
    throw mismatch;
  }
  return result;
}

async function secureDeleteState(db) {
  try { return Number(Object.values((await db.execute("PRAGMA secure_delete")).rows[0] ?? { v: 0 })[0]) || 0; } catch { return 0; }
}

async function setSecureDelete(db, value) {
  try { await db.execute(`PRAGMA secure_delete = ${value ? "ON" : "OFF"}`); } catch { /* best effort */ }
}

/**
 * VACUUM (secure_delete on) and a truncating WAL checkpoint, so no sealed value's old bytes
 * stay in a freed page or an old WAL frame. Returns true when it ran; on any failure it
 * leaves a `scrub_pending` row so the next start tries again. Never throws.
 */
export async function scrubFreedPages(db, log = console.log) {
  const mark = async () => {
    try {
      await db.execute({
        sql: "INSERT OR REPLACE INTO tax_meta (key, value) VALUES (?, ?)",
        args: [SCRUB_PENDING, new Date().toISOString()],
      });
    } catch { /* nothing more to do */ }
  };
  // wal_checkpoint reports a blocked checkpoint as a row (busy = 1), not as an error: a reader
  // holding a snapshot (the panel's pass, a second process) leaves old frames in the WAL.
  const truncated = async () => {
    const row = (await db.execute("PRAGMA wal_checkpoint(TRUNCATE)")).rows[0] ?? {};
    const [busy, logFrames, done] = Object.values(row).map(Number);
    if (busy !== 0) throw new Error("checkpoint blocked");
    if (logFrames > 0 && done !== logFrames) throw new Error("checkpoint incomplete");
  };
  try {
    await db.execute("PRAGMA busy_timeout = 3000");
    await setSecureDelete(db, 1);
    await truncated();
    await db.execute("VACUUM");
    await truncated();
    await db.execute({ sql: "DELETE FROM tax_meta WHERE key = ?", args: [SCRUB_PENDING] });
    return true;
  } catch {
    await mark();
    if (typeof log === "function") log("[tax] cleaning the database file after sealing could not finish; it will be retried at the next start");
    return false;
  } finally {
    try { await db.execute("PRAGMA busy_timeout = 30000"); } catch { /* best effort */ }
  }
}

/** True when the plaintext migration has finished for this database, as the protection
 * record says (or, for a keyring made without one, as the sealed marker says). */
export async function atRestPassDone(db, keyring) {
  if (!keyring) return false;
  try {
    const entry = eraState(keyring);
    if (entry) return entry.v2Done === true;
    return markerValid(await metaValue(db, MARKER), keyring);
  } catch { return false; }
}

/** A run id or a form name that cannot leave the return's own folder. */
function checkedName(value, what) {
  const name = String(value ?? "");
  if (!SAFE_NAME.test(name) || name === "." || name === "..") {
    throw new Error(`That ${what} is not a valid name.`);
  }
  return name;
}

function returnFolder(dir, returnId) {
  return join(dir, checkedName(returnId, "return id"));
}

/**
 * Write one generated form, encrypted, under <dir>/<returnId>/<name>.enc. The plain bytes
 * never touch the disk: they go through encryptDocument (CROWTAXDOC1), the same format as an
 * uploaded document. Returns the path.
 */
export async function writeEncryptedOutput({ dir, returnId, name, bytes, key }) {
  const folder = returnFolder(dir, returnId);
  const formName = checkedName(name, "form name");
  const sealed = await encryptDocument(Buffer.from(bytes), key ?? "");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  try { chmodSync(folder, 0o700); } catch { /* not ours to change */ }
  const path = join(folder, `${formName}${OUTPUT_SUFFIX}`);
  writePrivateAtomic(path, sealed);
  return path;
}

/** Remove one stored form (a file that is not there is not an error). */
export async function deleteOutput({ dir, returnId, name }) {
  const path = join(returnFolder(dir, returnId), `${checkedName(name, "form name")}${OUTPUT_SUFFIX}`);
  rmSync(path, { force: true });
}

/** The form names stored for one return, without the .enc suffix. */
export async function listOutputs(dir, returnId) {
  const folder = returnFolder(dir, returnId);
  let entries = [];
  try { entries = readdirSync(folder); } catch { return []; }
  return entries
    .filter((f) => f.endsWith(OUTPUT_SUFFIX))
    .map((f) => f.slice(0, -OUTPUT_SUFFIX.length))
    .filter((f) => SAFE_NAME.test(f))
    .sort();
}

/** One generated form, decrypted in memory. `keys` is [current, previous]. */
export async function readOutput({ dir, returnId, name, keys = [] }) {
  const folder = returnFolder(dir, returnId);
  const formName = checkedName(name, "form name");
  let buf;
  try {
    buf = readFileSync(join(folder, `${formName}${OUTPUT_SUFFIX}`));
  } catch {
    const err = new Error("That generated form was not found.");
    err.code = "ENOENT";
    throw err;
  }
  if (!isEncryptedDocument(buf)) throw new Error("That stored form is not in the encrypted format.");
  const { plain } = await decryptDocument(buf, (keys || []).filter(Boolean));
  return plain;
}

/** Re-encrypt every stored form that only the previous key opens. Returns how many. */
export async function rotateOutputs(dir, { key, previous = "" } = {}) {
  if (!key) return 0;
  let folders = [];
  try { folders = readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch { return 0; }
  let rotated = 0;
  for (const returnId of folders) {
    if (!SAFE_NAME.test(returnId) || returnId === "." || returnId === "..") continue;
    const folder = join(dir, returnId);
    let files = [];
    try { files = readdirSync(folder).filter((f) => f.endsWith(OUTPUT_SUFFIX)); } catch { continue; }
    for (const file of files) {
      const path = join(folder, file);
      let opened;
      try {
        const buf = readFileSync(path);
        if (!isEncryptedDocument(buf)) continue;
        opened = await decryptDocument(buf, [key, previous].filter(Boolean));
      } catch { continue; }
      if (opened.passphrase === key) continue;
      const next = await encryptDocument(opened.plain, key);
      const check = await decryptDocument(next, [key]);
      if (!check.plain.equals(opened.plain)) continue;
      writePrivateAtomic(path, next);
      rotated++;
    }
  }
  return rotated;
}

/** Remove every generated form stored for one return. */
export async function deleteOutputs(dir, returnId) {
  const folder = returnFolder(dir, returnId);
  let isDir = false;
  try { isDir = statSync(folder).isDirectory(); } catch { return; }
  if (!isDir) return;
  rmSync(folder, { recursive: true, force: true });
}

export { V2_PREFIX };