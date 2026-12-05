#!/usr/bin/env node

/**
 * Crow Tax — the two follow-ups left open by the final review of PR #207 (lane C).
 *
 *   1  a fresh start over key rows that open nothing SPENDS the sealing window. A bot that can
 *      write the tax database can plant a key row and a prefixed value; what it must not get
 *      is a window that seals planted plaintext as a genuine record. Key rows are set aside
 *      (renamed, never deleted) and the install starts with nothing to migrate, so plain JSON
 *      is never accepted and the older per-record format is never decrypted on it.
 *   2  the filed-year note reads each return of the year through its own seal
 *      (`readVerifiedReturn`), so a filed return moved to another household by hand does not
 *      silently hide the note. A return that cannot be checked counts as filed — the note is
 *      the safe side — and one plain line on stderr says so.
 *
 * The rows here are synthetic. The scratch instance home is this file's own and is set before
 * any module of the bundle is loaded.
 *
 * Run: node --test tests/pr207-final.test.js
 */

import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Synthetic values only.
const KEY = "test-key-pr207-final-0000000000";
process.env.CROW_TAX_ENCRYPTION_KEY = KEY;
delete process.env.CROW_TAX_ENCRYPTION_KEY_PREVIOUS;
delete process.env.CROW_TAX_LEDGER_BACKUP_DIR;

// A scratch instance home of this file's own, set unconditionally before any module of the
// bundle is loaded: nothing here may touch the real one, and no other test file shares it.
const ROOT = mkdtempSync(join(tmpdir(), "crow-tax-pr207-final-"));
process.env.CROW_HOME = join(ROOT, "home");
mkdirSync(join(process.env.CROW_HOME, "secrets"), { recursive: true, mode: 0o700 });

import * as atRest from "../server/at-rest.js";
import * as era from "../server/tax-era.js";
import * as ledger from "../server/ledger-db.js";
import { createDbClient } from "../server/db.js";
import { initTaxTables } from "../server/init-tables.js";

const opened = [];
after(() => {
  for (const db of opened) { try { db.close(); } catch { /* closed */ } }
  try { rmSync(ROOT, { recursive: true, force: true }); } catch { /* best effort */ }
});

const quiet = { log: () => {}, legacyPdfDirs: [] };

/* --------------------------------------------------------- the protection record */

const eraPath = () => join(process.env.CROW_HOME, "secrets", "tax-era.json");

function eraEntryOfFile(file) {
  try {
    const doc = JSON.parse(readFileSync(eraPath(), "utf8"));
    const id = createHash("sha256").update(file, "utf8").digest("hex");
    return doc?.installs?.[id] ?? null;
  } catch {
    return null;
  }
}

function forgetEra() {
  try { unlinkSync(eraPath()); } catch { /* already gone */ }
}

/* ------------------------------------------------------------------- the database */

let counted = 0;

async function freshDb(name) {
  const file = join(ROOT, `${name}-${++counted}.db`);
  const db = createDbClient(file);
  opened.push(db);
  await initTaxTables(db);
  return { db, file };
}

async function metaValue(db, key) {
  try {
    const rows = (await db.execute({ sql: "SELECT value FROM tax_meta WHERE key = ?", args: [key] })).rows;
    return rows[0]?.value ?? null;
  } catch {
    return null;
  }
}

async function rowValue(db, table, column, id) {
  const rows = (await db.execute({ sql: `SELECT ${column} AS v FROM ${table} WHERE id = ?`, args: [id] })).rows;
  return rows[0]?.v ?? null;
}

async function setMeta(db, key, value) {
  await db.execute({ sql: "INSERT OR REPLACE INTO tax_meta (key, value) VALUES (?, ?)", args: [key, value] });
}

/** The document table the panel makes. */
async function ensureDocumentTable(db) {
  await db.execute(`CREATE TABLE IF NOT EXISTS tax_documents (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    filename TEXT NOT NULL,
    doc_type TEXT NOT NULL,
    owner TEXT DEFAULT 'taxpayer',
    file_path TEXT NOT NULL,
    status TEXT DEFAULT 'uploaded',
    return_id TEXT,
    extracted_data TEXT,
    confidence TEXT,
    warnings TEXT,
    uploaded_at TEXT DEFAULT (datetime('now')),
    ingested_at TEXT,
    doc_mac TEXT
  )`);
}

async function plantPlainReturn(db, id, data = { taxYear: 2025, filingStatus: "single", note: "planted" }) {
  const plain = JSON.stringify(data);
  await db.execute({
    sql: "INSERT INTO tax_returns (id, tax_year, filing_status, data) VALUES (?, 2025, 'single', ?)",
    args: [id, plain],
  });
  return plain;
}

async function plantPlainDocument(db, id = 1, extracted = { wages: 999999, employeeSsn: "900-12-3456" }) {
  const plain = JSON.stringify(extracted);
  await db.execute({
    sql: "INSERT INTO tax_documents (id, filename, doc_type, file_path, extracted_data) VALUES (?, 'planted.pdf', 'w2', 'planted.pdf.enc', ?)",
    args: [id, plain],
  });
  return plain;
}

/** The rows the fresh-start path set aside, as key → value. */
async function setAsideKeyRows(db) {
  const rows = (await db.execute({
    sql: "SELECT key, value FROM tax_meta WHERE key LIKE '%_ignored_%'",
    args: [],
  })).rows;
  return Object.fromEntries(rows.map((row) => [String(row.key), String(row.value)]));
}

/** One value a bot can write: the current format's prefix with nothing behind it. */
const NOT_A_RECORD = "crowtax:v2:not-a-record-at-all";

/* ================================================= 1. a fresh start SPENDS the window */

describe("1a — key rows that open nothing spend the window, and nothing is sealed", () => {
  it("planted plaintext stays plaintext: no window, no sealing, the key rows set aside", async () => {
    const { db, file } = await freshDb("plain-planted");
    await ensureDocumentTable(db);

    const returnId = "tr-final-plain";
    const docId = 1;
    const plantedReturn = await plantPlainReturn(db, returnId);
    const plantedDocument = await plantPlainDocument(db, docId);

    // A bot's key rows: nothing this install ever wrote.
    await setMeta(db, "kdf_salt", "not-a-salt-at-all");
    await setMeta(db, "index_key", "junk-index-key");
    assert.equal(eraEntryOfFile(file), null, "the protection record knows nothing about this database");

    let keyring;
    try {
      keyring = await atRest.getKeyring(db, { key: KEY });
    } catch (err) {
      assert.fail(`the key rows nothing opens were not set aside: ${err.message}`);
    }

    const entry = eraEntryOfFile(file);
    assert.ok(entry, "the protection record holds this database");
    assert.equal(entry.window, "spent", "the window is spent: nothing here is a record to migrate");
    assert.equal(entry.v2Done, true, "the pass is recorded as done");
    assert.equal(keyring.legacyPlaintextAllowed, false, "the plaintext pass is not allowed");
    assert.match(String(await metaValue(db, "kdf_salt") ?? ""), /^[0-9a-f]{32}$/, "a real salt is in use");

    const pass = await atRest.migrateAtRest(db, keyring, quiet);
    assert.equal(pass.sealed, 0, "no planted plaintext value was sealed");
    assert.equal(pass.upgraded, 0, "no value was upgraded either");

    const afterReturn = await rowValue(db, "tax_returns", "data", returnId);
    assert.equal(afterReturn, plantedReturn, "the planted return value is byte-for-byte as it was");
    const afterDocument = await rowValue(db, "tax_documents", "extracted_data", docId);
    assert.equal(afterDocument, plantedDocument, "the planted document value is byte-for-byte as it was");

    await assert.rejects(
      async () => atRest.openJson(keyring, afterReturn, atRest.aadFor("tax_returns", "data", returnId)),
      /not encrypted|older format/i,
      "a plain value is never read as a record",
    );
    await assert.rejects(
      async () => atRest.openJson(keyring, afterDocument, atRest.aadFor("tax_documents", "extracted_data", docId)),
      /not encrypted|older format/i,
    );

    // Renamed, never deleted: a restore may be looking at the wrong secrets folder.
    const aside = await setAsideKeyRows(db);
    const values = Object.values(aside);
    assert.ok(values.includes("not-a-salt-at-all"), `the planted salt is still in the table: ${JSON.stringify(aside)}`);
    assert.ok(values.includes("junk-index-key"), "the planted index key is still in the table");
  });
});

describe("1b — a missing table and a prefixed value are not a reason to refuse", () => {
  it("tax_documents renamed away, a prefixed value that does not open, junk key rows: fresh start, window spent", async () => {
    const { db, file } = await freshDb("docs-renamed");
    await ensureDocumentTable(db);
    await db.execute("ALTER TABLE tax_documents RENAME TO tax_documents_gone");

    // A value that merely carries the prefix: nothing this key opens.
    await db.execute({
      sql: "INSERT INTO tax_returns (id, tax_year, filing_status, data, result) VALUES ('tr-final-prefixed', 2025, 'single', 'planted junk', ?)",
      args: [NOT_A_RECORD],
    });
    await setMeta(db, "kdf_salt", "not-a-salt-at-all");
    assert.equal(eraEntryOfFile(file), null);

    let keyring;
    try {
      keyring = await atRest.getKeyring(db, { key: KEY });
    } catch (err) {
      assert.fail(`a database with a missing table was refused: ${err.message}`);
    }
    const entry = eraEntryOfFile(file);
    assert.equal(entry?.window, "spent", "the window is spent");
    assert.equal(entry?.v2Done, true);
    assert.equal(keyring.legacyPlaintextAllowed, false);

    const pass = await atRest.migrateAtRest(db, keyring, quiet);
    assert.equal(pass.sealed, 0, "nothing was sealed");
    assert.equal(
      await rowValue(db, "tax_returns", "result", "tr-final-prefixed"),
      NOT_A_RECORD,
      "the prefixed value is left exactly as it was",
    );

    const aside = await setAsideKeyRows(db);
    assert.ok(Object.values(aside).includes("not-a-salt-at-all"), "the junk salt is set aside, not deleted");
  });

  it("fifty prefixed values that do not open are all the search looks at", async () => {
    const { db, file } = await freshDb("fifty-planted");
    const values = Array.from({ length: 50 }, (_, index) => ({
      sql: "INSERT INTO tax_returns (id, tax_year, filing_status, data) VALUES (?, 2025, 'single', ?)",
      args: [`tr-final-many-${index}`, NOT_A_RECORD],
    }));
    await db.batch(values);
    await setMeta(db, "kdf_salt", "not-a-salt-at-all");
    await setMeta(db, "index_key", "junk-index-key");

    let keyring;
    try {
      keyring = await atRest.getKeyring(db, { key: KEY });
    } catch (err) {
      assert.fail(`fifty prefixed values nothing opens were read as records: ${err.message}`);
    }
    const entry = eraEntryOfFile(file);
    assert.equal(entry?.window, "spent");
    assert.equal(entry?.v2Done, true);
    assert.equal(keyring.legacyPlaintextAllowed, false);
    assert.equal(await rowValue(db, "tax_returns", "data", "tr-final-many-0"), NOT_A_RECORD, "nothing was touched");
  });
});

describe("1c — the marker still decides, and only a value that really opens refuses", () => {
  it("an adopted install, a real record with a failing marker, and a foreign key row", async () => {
    // (i) A real install: the anchor is deleted, and the done marker this key opens adopts it.
    {
      const { db, file } = await freshDb("adopt");
      const first = await atRest.getKeyring(db, { key: KEY });
      await atRest.migrateAtRest(db, first, quiet);
      const sealed = await atRest.sealJson(
        first,
        { taxYear: 2025, filingStatus: "single" },
        atRest.aadFor("tax_returns", "data", "tr-final-adopt"),
      );
      await db.execute({
        sql: "INSERT INTO tax_returns (id, tax_year, filing_status, data, status) VALUES ('tr-final-adopt', 2025, 'single', ?, 'calculated')",
        args: [sealed],
      });
      assert.equal(eraEntryOfFile(file)?.v2Done, true, "the pass is recorded");

      forgetEra();
      const adopted = await atRest.getKeyring(db, { key: KEY });
      const entry = eraEntryOfFile(file);
      assert.equal(entry?.window, "spent", "an adopted install has nothing left to migrate");
      assert.equal(entry?.v2Done, true);
      assert.equal(adopted.legacyPlaintextAllowed, false);
      assert.deepEqual(
        await atRest.openJson(adopted, sealed, atRest.aadFor("tax_returns", "data", "tr-final-adopt")),
        { taxYear: 2025, filingStatus: "single" },
        "the sealed record still opens",
      );

      // (ii) The same database with a marker nothing opens: a record really opens here, so the
      //      missing protection record is refused, never keyed afresh.
      await setMeta(db, "at_rest_v2_done", NOT_A_RECORD);
      forgetEra();
      await assert.rejects(
        async () => atRest.getKeyring(db, { key: KEY }),
        (err) => err instanceof atRest.TaxEraError && err.message === era.ERA_MISSING_MESSAGE,
        "a database that really holds records is refused without its record",
      );
    }

    // (iii) A salt and an index key from another install, and a prefixed value that does not
    //       open: nothing here verifies, so the rows are set aside and the window is spent.
    {
      const { db, file } = await freshDb("foreign-key-rows");
      await setMeta(db, "kdf_salt", "a".repeat(32));
      await setMeta(db, "index_key", NOT_A_RECORD);
      await db.execute({
        sql: "INSERT INTO tax_returns (id, tax_year, filing_status, data) VALUES ('tr-final-foreign', 2025, 'single', ?)",
        args: [NOT_A_RECORD],
      });
      assert.equal(eraEntryOfFile(file), null);

      let keyring;
      try {
        keyring = await atRest.getKeyring(db, { key: KEY });
      } catch (err) {
        assert.fail(`key rows from another install were read as this install's records: ${err.message}`);
      }
      const entry = eraEntryOfFile(file);
      assert.equal(entry?.window, "spent");
      assert.equal(entry?.v2Done, true);
      assert.equal(keyring.legacyPlaintextAllowed, false);
      const salt = String(await metaValue(db, "kdf_salt") ?? "");
      assert.match(salt, /^[0-9a-f]{32}$/, "a real salt is in use");
      assert.notEqual(salt, "a".repeat(32), "the other install's salt is not reused");
      assert.equal(await rowValue(db, "tax_returns", "data", "tr-final-foreign"), NOT_A_RECORD);
    }
  });
});

/* ============================================ 2. the filed-year note reads verified rows */

describe("2 — the filed-year note reads each return's own seal", () => {
  const sale = (overrides = {}) => ({
    householdId: "h1",
    source: "manual-entry",
    sourceRowId: "sale-1",
    taxYear: 2025,
    disposedAt: "2025-01-02",
    proceeds: 10.5,
    box: "A",
    ...overrides,
  });

  /** A return stored the way this release stores one: sealed data, a sealed status pair. */
  async function seedReturn(db, keyring, { id, taxYear = 2025, household = "h1", status = "filed" }) {
    const version = 1;
    await db.execute({
      sql: `INSERT INTO tax_returns (id, tax_year, filing_status, data, status, status_mac, status_v)
            VALUES (?, ?, 'single', ?, ?, ?, ?)`,
      args: [
        id,
        taxYear,
        await atRest.sealJson(keyring, { taxYear, filingStatus: "single" }, atRest.aadFor("tax_returns", "data", id)),
        status,
        atRest.returnStatusMac(keyring, id, status, household, version),
        version,
      ],
    });
    await db.execute({ sql: "UPDATE tax_returns SET household_id = ? WHERE id = ?", args: [household, id] });
    return id;
  }

  async function filingDb(name) {
    const { db, file } = await freshDb(name);
    await ledger.ensureLedgerSchema(db);
    // The column the ledger migration adds to an install's return table.
    try {
      await db.execute("ALTER TABLE tax_returns ADD COLUMN household_id TEXT NOT NULL DEFAULT 'default'");
    } catch (err) {
      if (!/duplicate column name/i.test(String(err?.message || ""))) throw err;
    }
    const keyring = await atRest.getKeyring(db, { key: KEY });
    return { db, file, keyring };
  }

  it("a filed return moved to another household still shows the note, and says why on stderr", async () => {
    const { db, keyring } = await filingDb("filed-moved");
    await seedReturn(db, keyring, { id: "tr-final-filed", household: "h1", status: "filed" });

    // The move a bot can make: the household column, not the seal.
    await db.execute({ sql: "UPDATE tax_returns SET household_id = 'h2' WHERE id = 'tr-final-filed'" });

    const written = [];
    const original = process.stderr.write;
    process.stderr.write = (chunk) => { written.push(String(chunk)); return true; };
    let made;
    try {
      made = await ledger.upsertRecord(db, keyring, "dispositions", sale());
    } finally {
      process.stderr.write = original;
    }

    assert.equal(made.warnings.length, 1, `the filed-year note is not hidden: ${JSON.stringify(made.warnings)}`);
    assert.match(made.warnings[0], /marked filed/i);
    assert.ok(
      written.some((line) => line.includes("[tax] a saved return of tax year 2025 could not be checked, so the filed-year note was shown")),
      `one plain line says why the note is shown: ${JSON.stringify(written)}`,
    );
  });

  it("a filed return in another household shows nothing for this one", async () => {
    const { db, keyring } = await filingDb("filed-other");
    await seedReturn(db, keyring, { id: "tr-final-other", household: "h2", status: "filed" });

    const written = [];
    const original = process.stderr.write;
    process.stderr.write = (chunk) => { written.push(String(chunk)); return true; };
    let made;
    try {
      made = await ledger.upsertRecord(db, keyring, "dispositions", sale({ householdId: "h1" }));
    } finally {
      process.stderr.write = original;
    }

    assert.deepEqual(made.warnings, [], "another household's return says nothing about this one");
    assert.equal(
      written.some((line) => line.includes("could not be checked")),
      false,
      `nothing was out of reach: ${JSON.stringify(written)}`,
    );
  });

  it("a database with no return table says nothing", async () => {
    const { db, keyring } = await filingDb("no-returns");
    await db.execute("ALTER TABLE tax_returns RENAME TO tax_returns_gone");
    const made = await ledger.upsertRecord(db, keyring, "dispositions", sale({ sourceRowId: "sale-2" }));
    assert.deepEqual(made.warnings, []);
  });
});