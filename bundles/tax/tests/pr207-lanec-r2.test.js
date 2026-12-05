#!/usr/bin/env node

/**
 * Crow Tax — the lane C round-2 fixes for PR #207.
 *
 * Every case here is an attack a contained bot can attempt on the tax database, which it
 * holds read-write. What has to hold afterwards:
 *
 *   A   the row seals are enforced from the protection record alone, never from a hint the
 *       database carries, so a restored or moved database (or a crash between the migration's
 *       commit and its advance) still ends up refusing a cleared status seal
 *   B   a return's household and its status version are inside the status seal, so a changed
 *       household and a replayed filed/draft pair are refused
 *   C   a document's status, owner and type are sealed the same way
 *   D   a saved result is bound to the saved data it was worked out from
 *   SF1 a planted key row does not lock a never-keyed install
 *   SF2 plain JSON left in tax_returns.data is never sealed (no older release wrote one)
 *   SF4 a missing salt is never replaced under an existing protection record
 *
 * The modules are imported as namespaces, so a helper this round introduces is checked for
 * inside the test that needs it: the file fails on behaviour, never on an import.
 *
 * Synthetic values only.
 *
 * Run: node --test tests/pr207-lanec-r2.test.js
 */

import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Synthetic values only.
const KEY = "test-key-lanec-r2-000000000000";
const SSN = "900-12-3456";
process.env.CROW_TAX_ENCRYPTION_KEY = KEY;
delete process.env.CROW_TAX_ENCRYPTION_KEY_PREVIOUS;

import * as atRest from "../server/at-rest.js";
import * as era from "../server/tax-era.js";
import * as filing from "../server/filing.js";
import * as ledger from "../server/ledger-db.js";
import { createDbClient } from "../server/db.js";
import { initTaxTables } from "../server/init-tables.js";
import { createTaxServer } from "../server/server.js";

// A scratch instance home of this file's own: nothing here may touch the real one, and no
// other test file shares it.
const ROOT = mkdtempSync(join(tmpdir(), "crow-tax-lanec-r2-"));
process.env.CROW_HOME = join(ROOT, "home");
mkdirSync(join(process.env.CROW_HOME, "secrets"), { recursive: true, mode: 0o700 });

const opened = [];
after(() => {
  for (const db of opened) { try { db.close(); } catch { /* closed */ } }
  try { rmSync(ROOT, { recursive: true, force: true }); } catch { /* best effort */ }
});

const quiet = { log: () => {}, legacyPdfDirs: [] };

/* --------------------------------------------------------- the protection record */

const eraPath = () => join(process.env.CROW_HOME, "secrets", "tax-era.json");

function eraDoc() {
  try {
    return JSON.parse(readFileSync(eraPath(), "utf8"));
  } catch {
    return null;
  }
}

function eraEntry(file) {
  const id = createHash("sha256").update(file, "utf8").digest("hex");
  return eraDoc()?.installs?.[id] ?? null;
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

async function rowOf(db, id) {
  const rows = (await db.execute({ sql: "SELECT * FROM tax_returns WHERE id = ?", args: [id] })).rows;
  return rows[0] ?? null;
}

/** A return row with the seal this release writes, tolerant of the columns a database the
 * ledger migration never reached does not carry. */
async function seedReturn(db, keyring, { id, status = "draft", household = "default", version = 0, data = { taxYear: 2025, filingStatus: "single" } }) {
  const sealed = await atRest.sealJson(keyring, data, atRest.aadFor("tax_returns", "data", id));
  await db.execute({
    sql: "INSERT INTO tax_returns (id, tax_year, filing_status, data, status, status_mac) VALUES (?, 2025, 'single', ?, ?, ?)",
    args: [id, sealed, status, atRest.returnStatusMac(keyring, id, status, household, version)],
  });
  for (const [column, value] of [["household_id", household], ["status_v", version]]) {
    try { await db.execute({ sql: `UPDATE tax_returns SET ${column} = ? WHERE id = ?`, args: [value, id] }); } catch { /* the column is not there yet */ }
  }
  return id;
}

/** Put a row's own (status, seal, version) back where they were: the copy-and-restore a bot
 * that opened the database can make. The version is written only where the column exists. */
async function restoreStatusPair(db, row) {
  await db.execute({
    sql: "UPDATE tax_returns SET status = ?, status_mac = ? WHERE id = ?",
    args: [row.status, row.status_mac, row.id],
  });
  if (row.status_v !== undefined && row.status_v !== null) {
    await db.execute({ sql: "UPDATE tax_returns SET status_v = ? WHERE id = ?", args: [row.status_v, row.id] });
  }
}

/** The document table the panel makes, with the seal column this round adds. */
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

async function statusRowOf(db, id) {
  return rowOf(db, id);
}

/** The message a row whose saved status does not match its record is refused with. */
const STATUS_DAMAGED = /does not match its record/i;

/* ================================================================ A. the anchor only */

describe("A — the row seals are enforced from the protection record alone", () => {
  it("an adopted anchor turns enforcement on, so a cleared status seal is refused", async () => {
    const { db, file } = await freshDb("adopt");
    const first = await atRest.getKeyring(db, { key: KEY });
    await atRest.migrateAtRest(db, first, quiet);
    const run = await ledger.migrateLedger(db, first, { log: () => {} });
    assert.equal(run.alreadyDone, false, "the ledger migration ran");

    await seedReturn(db, first, { id: "tr-r2-adopt", status: "calculated" });

    // The protection record is lost — a keychain restore, a database moved to another host —
    // and the database carries a done marker this key opens, so it is adopted again.
    forgetEra();
    const adopted = await atRest.getKeyring(db, { key: KEY });
    assert.equal(atRest.eraState(adopted).rowSeal, false, "an adopted entry starts with the seals not enforced");

    const again = await ledger.migrateLedger(db, adopted, { log: () => {} });
    assert.equal(atRest.eraState(adopted).rowSeal, true, "the adopted entry enforces the row seals afterwards");
    assert.equal(atRest.eraState(adopted).ledgerDone, true);
    assert.ok(again.alreadyDone !== undefined);

    // The seal a bot cleared is then refused, not read as "not filed".
    await db.execute({ sql: "UPDATE tax_returns SET status_mac = NULL WHERE id = 'tr-r2-adopt'" });
    const row = await statusRowOf(db, "tr-r2-adopt");
    assert.throws(() => atRest.verifiedReturnStatus(adopted, row), STATUS_DAMAGED);

    // And the tool that writes a return refuses the same row instead of saving over it.
    const server = createTaxServer(file);
    try {
      await server.ledgerReady;
      const call = (name, params) => server._registeredTools[name].handler(params, {});
      const answer = await call("crow_tax_add_w2", {
        return_id: "tr-r2-adopt",
        employer: "Sample Employer",
        wages: 60000,
        federal_withheld: 0,
        ss_wages: 60000,
        ss_tax: 0,
        medicare_wages: 60000,
        medicare_tax: 0,
      });
      const text = answer.content.map((c) => c.text).join("\n");
      assert.equal(answer.isError, true, text);
      assert.match(text, STATUS_DAMAGED);
      assert.equal((await statusRowOf(db, "tr-r2-adopt")).status_mac, null, "nothing was written");
    } finally {
      try { server.close?.(); } catch { /* best effort */ }
    }
  });

  it("a crash between the commit and the advance still ends with enforcement on", async () => {
    const { db, file } = await freshDb("crash");
    const keyring = await atRest.getKeyring(db, { key: KEY });
    await atRest.migrateAtRest(db, keyring, quiet);
    await seedReturn(db, keyring, { id: "tr-r2-crash", status: "calculated" });
    await ledger.migrateLedger(db, keyring, { log: () => {} });
    assert.equal(eraEntry(file).rowSeal, true);

    // The advance never landed: the entry is gone and the database is adopted again, exactly
    // as a start after a crash before the advance would find it.
    forgetEra();
    const adopted = await atRest.getKeyring(db, { key: KEY });
    assert.equal(atRest.eraState(adopted).rowSeal, false);

    await ledger.migrateLedger(db, adopted, { log: () => {} });
    assert.equal(atRest.eraState(adopted).rowSeal, true, "the seals are enforced again");
    assert.equal(eraEntry(file).ledgerDone, true);

    await db.execute({ sql: "UPDATE tax_returns SET status_mac = '' WHERE id = 'tr-r2-crash'" });
    const row = await statusRowOf(db, "tr-r2-crash");
    assert.throws(() => atRest.verifiedReturnStatus(adopted, row), STATUS_DAMAGED);
  });
});

/* ================================================ B. household and status version */

describe("B — a return's household and status version are sealed with its status", () => {
  it("a return whose household was changed is refused", async () => {
    const { db } = await freshDb("household");
    const keyring = await atRest.getKeyring(db, { key: KEY });
    await atRest.migrateAtRest(db, keyring, quiet);
    await ledger.migrateLedger(db, keyring, { log: () => {} });
    await seedReturn(db, keyring, { id: "tr-r2-house", status: "calculated", household: "h1" });

    const before = await statusRowOf(db, "tr-r2-house");
    assert.equal(atRest.verifiedReturnStatus(keyring, before), "calculated");

    await db.execute({ sql: "UPDATE tax_returns SET household_id = 'nobody' WHERE id = 'tr-r2-house'" });
    const after = await statusRowOf(db, "tr-r2-house");
    assert.equal(String(after.household_id), "nobody");
    assert.throws(() => atRest.verifiedReturnStatus(keyring, after), STATUS_DAMAGED);
  });

  it("a filed status copied and written back after reopening is refused", async () => {
    const { db } = await freshDb("refile");
    const keyring = await atRest.getKeyring(db, { key: KEY });
    await atRest.migrateAtRest(db, keyring, quiet);
    await ledger.migrateLedger(db, keyring, { log: () => {} });
    await seedReturn(db, keyring, { id: "tr-r2-refile", status: "draft" });

    const filed = await filing.markFiled(db, { returnId: "tr-r2-refile", keyring });
    assert.equal(filed.ok, true, filed.message);
    const filedRow = await statusRowOf(db, "tr-r2-refile");
    assert.equal(filedRow.status, "filed");

    const reopened = await filing.undoMarkFiled(db, { returnId: "tr-r2-refile", confirm: true, keyring });
    assert.equal(reopened.ok, true, reopened.message);

    // The pair the bot kept from before the reopen.
    await restoreStatusPair(db, filedRow);
    const restored = await statusRowOf(db, "tr-r2-refile");
    assert.equal(restored.status, "filed");
    assert.throws(() => atRest.verifiedReturnStatus(keyring, restored), STATUS_DAMAGED);
  });

  it("the draft pair kept from before filing cannot be written back (the unfile attack)", async () => {
    const { db } = await freshDb("unfile");
    const keyring = await atRest.getKeyring(db, { key: KEY });
    await atRest.migrateAtRest(db, keyring, quiet);
    await ledger.migrateLedger(db, keyring, { log: () => {} });
    await seedReturn(db, keyring, { id: "tr-r2-unfile", status: "draft" });
    const draftRow = await statusRowOf(db, "tr-r2-unfile");

    const filed = await filing.markFiled(db, { returnId: "tr-r2-unfile", keyring });
    assert.equal(filed.ok, true, filed.message);
    assert.equal(atRest.verifiedReturnStatus(keyring, await statusRowOf(db, "tr-r2-unfile")), "filed");

    // Writing the earlier draft pair back would unfreeze a return already sent.
    await restoreStatusPair(db, draftRow);
    const restored = await statusRowOf(db, "tr-r2-unfile");
    assert.equal(restored.status, "draft");
    assert.throws(() => atRest.verifiedReturnStatus(keyring, restored), STATUS_DAMAGED);
  });

  it("the protection record takes a status version map, forward only, and loads without one", () => {
    const path = join(ROOT, "era-status-v.json");
    const id = "db-r2";
    const entry = {
      createdAt: new Date().toISOString(),
      window: "spent", v2Done: true, rowSeal: true, ledgerDone: true, scrubOwed: 0, scrubDone: 0,
    };
    writeFileSync(path, JSON.stringify({ v: 1, installs: { [id]: entry } }), { mode: 0o600 });

    // An older file carries no map at all and is still read.
    const loaded = era.readEntry(path, id);
    assert.ok(loaded, "an entry with no status versions loads");

    const bumped = era.advanceEntry(path, id, { statusV: { "tr-1": 3 } });
    assert.equal(bumped.statusV?.["tr-1"], 3, "a status version is recorded");

    const backward = era.advanceEntry(path, id, { statusV: { "tr-1": 2 } });
    assert.equal(backward.statusV["tr-1"], 3, "a backward version is dropped");

    const merged = era.advanceEntry(path, id, { statusV: { "tr-2": 1 } });
    assert.deepEqual(merged.statusV, { "tr-1": 3, "tr-2": 1 }, "another return's version is merged, never replaced");

    // A shape nothing wrote is not read as a version map.
    const bad = join(ROOT, "era-status-v-bad.json");
    writeFileSync(bad, JSON.stringify({ v: 1, installs: { [id]: { ...entry, statusV: { "tr-1": -1 } } } }), { mode: 0o600 });
    assert.throws(() => era.readEntry(bad, id), era.TaxEraError);
  });
});

/* ==================================================== C. a document's own columns */

describe("C — a document's status, owner and type are sealed", () => {
  it("a document whose status was changed by hand is refused", async () => {
    assert.equal(typeof atRest.documentMac, "function", "at-rest.js seals a document's own columns");
    assert.equal(typeof atRest.verifiedDocument, "function");

    const { db } = await freshDb("doc-status");
    await ensureDocumentTable(db);
    const keyring = await atRest.getKeyring(db, { key: KEY });
    await atRest.migrateAtRest(db, keyring, quiet);
    await ledger.migrateLedger(db, keyring, { log: () => {} });

    const row = { id: 501, status: "ingested", owner: "taxpayer", doc_type: "w2" };
    await db.execute({
      sql: `INSERT INTO tax_documents (id, filename, doc_type, owner, file_path, status, extracted_data)
            VALUES (?, 'w2.pdf', ?, ?, 'w2.pdf.enc', ?, ?)`,
      args: [row.id, row.doc_type, row.owner, row.status, await atRest.sealJson(keyring, { wages: 60000, employeeSsn: SSN }, atRest.aadFor("tax_documents", "extracted_data", row.id))],
    });
    await db.execute({ sql: "UPDATE tax_documents SET doc_mac = ? WHERE id = ?", args: [atRest.documentMac(keyring, row), row.id] });

    const stored = (await db.execute({ sql: "SELECT * FROM tax_documents WHERE id = ?", args: [row.id] })).rows[0];
    assert.doesNotThrow(() => atRest.verifiedDocument(keyring, stored));

    // An unreviewed document flipped to confirmed.
    await db.execute({ sql: "UPDATE tax_documents SET status = 'confirmed' WHERE id = ?", args: [row.id] });
    const flipped = (await db.execute({ sql: "SELECT * FROM tax_documents WHERE id = ?", args: [row.id] })).rows[0];
    assert.throws(
      () => atRest.verifiedDocument(keyring, flipped),
      /does not match its record/,
    );
  });

  it("a document whose owner was swapped is refused", async () => {
    assert.equal(typeof atRest.documentMac, "function", "at-rest.js seals a document's own columns");

    const { db } = await freshDb("doc-owner");
    await ensureDocumentTable(db);
    const keyring = await atRest.getKeyring(db, { key: KEY });
    await atRest.migrateAtRest(db, keyring, quiet);
    await ledger.migrateLedger(db, keyring, { log: () => {} });

    const row = { id: 502, status: "confirmed", owner: "taxpayer", doc_type: "w2" };
    await db.execute({
      sql: `INSERT INTO tax_documents (id, filename, doc_type, owner, file_path, status, extracted_data)
            VALUES (?, 'w2.pdf', ?, ?, 'w2.pdf.enc', ?, ?)`,
      args: [row.id, row.doc_type, row.owner, row.status, await atRest.sealJson(keyring, { wages: 60000, employeeSsn: SSN }, atRest.aadFor("tax_documents", "extracted_data", row.id))],
    });
    await db.execute({ sql: "UPDATE tax_documents SET doc_mac = ? WHERE id = ?", args: [atRest.documentMac(keyring, row), row.id] });

    await db.execute({ sql: "UPDATE tax_documents SET owner = 'spouse' WHERE id = ?", args: [row.id] });
    const swapped = (await db.execute({ sql: "SELECT * FROM tax_documents WHERE id = ?", args: [row.id] })).rows[0];
    assert.throws(() => atRest.verifiedDocument(keyring, swapped), /does not match its record/);
  });
});

/* ================================================== D. a result is bound to its data */

describe("D — a saved result is bound to the saved data it came from", () => {
  it("an older sealed result written back is refused; the current one reads fine", async () => {
    const file = join(ROOT, `result-${++counted}.db`);
    const server = createTaxServer(file);
    const db = createDbClient(file);
    opened.push(db);
    try {
      await server.ledgerReady;
      const call = (name, params) => server._registeredTools[name].handler(params, {});
      const text = (answer) => answer.content.map((c) => c.text).join("\n");

      const made = text(await call("crow_tax_new_return", {
        tax_year: 2025, filing_status: "single", taxpayer_name: "A Sample", taxpayer_ssn: "900123456",
      }));
      const found = made.match(/ID: (tr-\S+)/);
      assert.ok(found, `the return was created: ${made}`);
      const id = found[1];

      const w2 = (wages) => ({
        return_id: id,
        employer: "Sample Employer",
        wages,
        federal_withheld: 0,
        ss_wages: wages,
        ss_tax: 0,
        medicare_wages: wages,
        medicare_tax: 0,
      });

      assert.ok(!(await call("crow_tax_add_w2", w2(60000))).isError);
      const firstCalc = await call("crow_tax_calculate", { return_id: id });
      assert.ok(!firstCalc.isError, text(firstCalc));
      const firstResult = (await db.execute({ sql: "SELECT result FROM tax_returns WHERE id = ?", args: [id] })).rows[0].result;
      assert.ok(firstResult, "the first calculation stored a result");

      assert.ok(!(await call("crow_tax_add_w2", w2(90000))).isError);
      const secondCalc = await call("crow_tax_calculate", { return_id: id });
      assert.ok(!secondCalc.isError, text(secondCalc));
      const secondResult = (await db.execute({ sql: "SELECT result FROM tax_returns WHERE id = ?", args: [id] })).rows[0].result;

      // The figures of the first calculation, put back beside the second one's data. The tool
      // that shows a return's figures does not show this one: `loadReturn` drops a result that
      // does not match its data (so the recalculation that starts there can replace it), and a
      // reader that opens the result itself refuses it with the mismatch in so many words.
      await db.execute({ sql: "UPDATE tax_returns SET result = ? WHERE id = ?", args: [firstResult, id] });
      const read = await call("crow_tax_get_form", { return_id: id, form: "f1040" });
      assert.equal(read.isError, true, text(read));
      assert.doesNotMatch(text(read), /Line 1/, "no figure of the result that does not fit is shown");
      const packet = await call("crow_tax_filing_packet", { return_id: id });
      assert.equal(packet.isError, true, text(packet));
      assert.match(text(packet), /do not match its saved data/i);

      // The result that belongs to the data in the row reads back as it was saved.
      await db.execute({ sql: "UPDATE tax_returns SET result = ? WHERE id = ?", args: [secondResult, id] });
      const ok = await call("crow_tax_get_form", { return_id: id, form: "f1040" });
      assert.ok(!ok.isError, text(ok));
    } finally {
      try { server.close?.(); } catch { /* best effort */ }
    }
  });

  it("a new passphrase moves a saved result along with the data it was worked out from", async () => {
    const { db } = await freshDb("rotate");
    const first = await atRest.getKeyring(db, { key: KEY });
    await atRest.migrateAtRest(db, first, quiet);
    await ledger.migrateLedger(db, first, { log: () => {} });

    const sealedData = await atRest.sealJson(first, { taxYear: 2025, filingStatus: "single" }, atRest.aadFor("tax_returns", "data", "tr-r2-rotate"));
    const sealedResult = await atRest.sealJson(first, { totalTax: 1234, dataHash: atRest.dataHashOf(sealedData) }, atRest.aadFor("tax_returns", "result", "tr-r2-rotate"));
    await db.execute({
      sql: "INSERT INTO tax_returns (id, tax_year, filing_status, data, result, status) VALUES ('tr-r2-rotate', 2025, 'single', ?, ?, 'calculated')",
      args: [sealedData, sealedResult],
    });

    // The owner changes the passphrase: the old one stays in the previous slot for one pass.
    const rotated = await atRest.getKeyring(db, { key: `${KEY}-new`, previous: KEY });
    await atRest.migrateAtRest(db, rotated, quiet);

    const row = await rowOf(db, "tr-r2-rotate");
    const result = await atRest.openReturnResult(rotated, row);
    assert.equal(result.totalTax, 1234, "the saved result still belongs to the saved data");
    assert.equal(result.dataHash, atRest.dataHashOf(row.data));
  });
});

/* ============================================= SF1. a planted key row, never keyed */

describe("SF1 — a planted key row does not lock a never-keyed install", () => {
  it("junk key rows on an empty database are ignored and the install starts fresh", async () => {
    const { db, file } = await freshDb("planted-key");
    await db.execute({
      sql: "INSERT OR REPLACE INTO tax_meta (key, value) VALUES ('kdf_salt', 'not-a-salt-at-all')",
    });
    await db.execute({
      sql: "INSERT OR REPLACE INTO tax_meta (key, value) VALUES ('index_key', 'junk-index-key')",
    });

    let keyring;
    try {
      keyring = await atRest.getKeyring(db, { key: KEY });
    } catch (err) {
      assert.fail(`the planted key rows were not ignored: ${err.message}`);
    }
    assert.ok(keyring, "a keyring is handed back");

    const salt = String(await metaValue(db, "kdf_salt") ?? "");
    assert.match(salt, /^[0-9a-f]{32}$/, "the planted salt is gone and a real one is there");
    assert.notEqual(String(await metaValue(db, "index_key") ?? ""), "junk-index-key", "the planted index key is gone");

    const entry = eraEntry(file);
    assert.ok(entry, "the protection record holds this database");
    // A fresh start over rows nothing opened has NOTHING to migrate, so the window is spent: a
    // window here would seal whatever plain value a writer had planted as a genuine record.
    assert.equal(entry.window, "spent", "a fresh start over planted key rows spends the window");
    assert.equal(entry.v2Done, true);
  });
});

/* ================================================= SF2. no plaintext in return data */

describe("SF2 — plain JSON left in tax_returns.data is never sealed", () => {
  it("a plain value in data is reported and left as it is", async () => {
    const { db } = await freshDb("plain-data");
    const keyring = await atRest.getKeyring(db, { key: KEY });
    const plain = JSON.stringify({ taxYear: 2025, filingStatus: "single", note: "planted" });
    await db.execute({ sql: "INSERT INTO tax_returns (id, tax_year, filing_status, data) VALUES ('tr-r2-plain', 2025, 'single', ?)", args: [plain] });

    const pass = await atRest.migrateAtRest(db, keyring, quiet);
    assert.equal(pass.sealed, 0, "nothing was sealed");
    assert.ok(pass.unopenable >= 1, "the plain value is counted as unopenable");

    const stored = (await db.execute({ sql: "SELECT data FROM tax_returns WHERE id = 'tr-r2-plain'" })).rows[0].data;
    assert.equal(stored, plain, "the plain value is left byte-for-byte as it was");
  });
});

/* ============================== SF4. a new salt is never written under an anchor */

describe("SF4 — a missing salt is never replaced under an existing protection record", () => {
  it("deleting the salt after a completed install refuses instead of making a new one", async () => {
    const { db } = await freshDb("salt-gone");
    const keyring = await atRest.getKeyring(db, { key: KEY });
    await atRest.migrateAtRest(db, keyring, quiet);
    assert.equal(atRest.eraState(keyring).v2Done, true);

    await db.execute("DELETE FROM tax_meta WHERE key = 'kdf_salt'");

    let raised = null;
    try {
      await atRest.getKeyring(db, { key: KEY });
    } catch (err) {
      raised = err;
    }
    assert.ok(raised, "a missing salt under a finished install is an error");
    assert.ok(raised instanceof atRest.TaxEraError, `an at-rest error is raised: ${raised?.name}`);
    assert.equal(typeof era.KEY_ROWS_MISSING_MESSAGE, "string", "the message is exported from tax-era.js");
    assert.equal(raised.message, era.KEY_ROWS_MISSING_MESSAGE);
    assert.match(raised.message, /key information for this database is missing/i);

    assert.equal(await metaValue(db, "kdf_salt"), null, "no new salt is written under an existing record");
  });
});