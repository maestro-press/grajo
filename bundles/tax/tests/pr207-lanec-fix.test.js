#!/usr/bin/env node

/**
 * Crow Tax — the lane C fixes for PR #207.
 *
 * The state that decides whether an older release's records may still be sealed, whether the
 * plaintext pass has finished, whether the ledger's row seals are enforced and how much
 * clean-up is owed lives in a file under the instance's secrets folder, outside the database
 * every contained bot can write. This file pins the consequences:
 *
 *   BLOCK 1  a copied window value cannot reopen the sealing window
 *   BLOCK 2  the older per-record format is refused everywhere
 *   SHOULD-FIX 3  a first keying owes one clean-up even when nothing was sealed
 *   SHOULD-FIX 4  wiping the database rows does not reopen the window
 *   SHOULD-FIX 5  a ledger row's flags and a return's status are sealed
 *   SHOULD-FIX 6  a planted ledger marker does not skip the backup or the migration
 *
 * The protection record itself is read here as a plain file, so every case below fails on the
 * behaviour it names rather than on a missing export. Synthetic values only.
 *
 * Run: node --test tests/pr207-lanec-fix.test.js
 */

import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createDbClient } from "../server/db.js";
import { initTaxTables } from "../server/init-tables.js";
import { aadFor, atRestPassDone, getKeyring, migrateAtRest, openJson, sealJson } from "../server/at-rest.js";
import { encrypt } from "../server/crypto.js";
import { listRecords, migrateLedger, upsertRecord } from "../server/ledger-db.js";
import { createTaxServer } from "../server/server.js";

// Synthetic values only.
const KEY = "test-key-lanec-aaaaaaaaaaaa";
const SSN = "900-12-3456";
const ROOT = mkdtempSync(join(tmpdir(), "crow-tax-lanec-"));
process.env.CROW_HOME = join(ROOT, "home");
mkdirSync(join(process.env.CROW_HOME, "secrets"), { recursive: true, mode: 0o700 });
process.env.CROW_TAX_ENCRYPTION_KEY = KEY;
delete process.env.CROW_TAX_ENCRYPTION_KEY_PREVIOUS;

const opened = [];
after(() => {
  for (const db of opened) { try { db.close(); } catch { /* closed */ } }
  try { rmSync(ROOT, { recursive: true, force: true }); } catch { /* best effort */ }
});

/* --------------------------------------------------------- the protection record */

const eraPath = () => join(process.env.CROW_HOME, "secrets", "tax-era.json");

/** The whole file, read as a plain file: this test never imports the module that writes it. */
function eraDoc() {
  try {
    return JSON.parse(readFileSync(eraPath(), "utf8"));
  } catch {
    return null;
  }
}

/** This database's entry: the id is the sha256 of the database file's own path. */
function eraEntry(file) {
  const id = createHash("sha256").update(file, "utf8").digest("hex");
  return eraDoc()?.installs?.[id] ?? null;
}

function forgetEra() {
  try { unlinkSync(eraPath()); } catch { /* already gone */ }
}

let counted = 0;
async function freshDb(name) {
  const file = join(ROOT, `${name}-${++counted}.db`);
  const db = createDbClient(file);
  opened.push(db);
  await initTaxTables(db);
  return { db, file };
}

/** A plain JSON record, planted the way a forged row would arrive. */
async function plantPlainReturn(db, id, data = { taxYear: 2025, filingStatus: "single", taxpayer: { name: "A Sample", ssn: SSN }, w2s: [{ employer: "Planted Employer", wages: 999999 }] }) {
  await db.execute({
    sql: "INSERT INTO tax_returns (id, tax_year, filing_status, data) VALUES (?, 2025, 'single', ?)",
    args: [id, JSON.stringify(data)],
  });
  return id;
}

async function rowValue(db, table, column, id) {
  const rows = (await db.execute({ sql: `SELECT ${column} AS v FROM ${table} WHERE id = ?`, args: [id] })).rows;
  return rows[0]?.v ?? null;
}

async function metaHint(db, key) {
  const rows = (await db.execute({ sql: "SELECT value AS v FROM tax_meta WHERE key = ?", args: [key] })).rows;
  return rows[0]?.v ?? null;
}

const noPdfs = { legacyPdfDirs: [] };
const quiet = { log: () => {} };

describe("BLOCK 1 — a copied window value cannot reopen the sealing window", () => {
  it("the window stays shut after the pass, whatever the database says", async () => {
    const { db, file } = await freshDb("replay");
    await getKeyring(db, { key: KEY });
    const windowValue = await metaHint(db, "legacy_window");
    assert.ok(windowValue, "a first keying writes the window hint");

    const first = await migrateAtRest(db, await getKeyring(db, { key: KEY }), { ...quiet, ...noPdfs });
    assert.equal(first.alreadyDone, false);

    const anchor = eraEntry(file);
    assert.ok(anchor, "the protection record holds this database");
    assert.equal(anchor.v2Done, true, "the pass is recorded outside the database");
    assert.equal(anchor.window, "spent", "the window is spent outside the database");

    // A bot copies the window value, deletes the done marker and writes the copy back.
    await db.execute("DELETE FROM tax_meta WHERE key = 'at_rest_v2_done'");
    await db.execute({ sql: "INSERT OR REPLACE INTO tax_meta (key, value) VALUES ('legacy_window', ?)", args: [windowValue] });
    const id = await plantPlainReturn(db, "tr-replay");

    const after = await getKeyring(db, { key: KEY });
    assert.equal(after.legacyPlaintextAllowed, false, "the window is not open again");
    const again = await migrateAtRest(db, after, { ...quiet, ...noPdfs });
    assert.equal(again.sealed, 0, "the planted record is not sealed");

    const stored = await rowValue(db, "tax_returns", "data", id);
    assert.ok(String(stored).startsWith("{"), "the planted record is left exactly as it was");
    await assert.rejects(
      async () => openJson(after, stored, aadFor("tax_returns", "data", id)),
      /not encrypted|older format/i,
      "and it is never read as a real record",
    );
  });
});

describe("SHOULD-FIX 4 — wiping the rows does not reopen the window", () => {
  it("no marker, no returns, no ledger rows: the window is still spent", async () => {
    const { db, file } = await freshDb("wiped");
    const keyring = await getKeyring(db, { key: KEY });
    await db.execute({
      sql: "INSERT INTO tax_returns (id, tax_year, filing_status, data, status) VALUES ('tr-wiped', 2025, 'single', ?, 'calculated')",
      args: [await sealJson(keyring, { taxYear: 2025, filingStatus: "single" }, aadFor("tax_returns", "data", "tr-wiped"))],
    });
    await migrateAtRest(db, keyring, { ...quiet, ...noPdfs });
    assert.equal(eraEntry(file).v2Done, true);

    // The rows a bot can write are wiped: the done marker, the window note and every return.
    // The salt and the index key stay, because a key record that is there does not get a new
    // salt written under it.
    await db.execute("DELETE FROM tax_meta WHERE key IN ('at_rest_v2_done', 'legacy_window')");
    await db.execute("DELETE FROM tax_returns");
    const id = await plantPlainReturn(db, "tr-wiped-plain");

    const after = await getKeyring(db, { key: KEY });
    assert.equal(after.legacyPlaintextAllowed, false);
    assert.equal((await migrateAtRest(db, after, { ...quiet, ...noPdfs })).sealed, 0);
    assert.ok(String(await rowValue(db, "tax_returns", "data", id)).startsWith("{"));
    assert.equal(await atRestPassDone(db, after), true, "the pass is done, in the record outside the database");
  });
});

describe("BLOCK 2 — the older per-record format is refused", () => {
  it("a legacy ciphertext in a return is not read after the pass", async () => {
    const { db } = await freshDb("legacy-row");
    const keyring = await getKeyring(db, { key: KEY });
    await migrateAtRest(db, keyring, { ...quiet, ...noPdfs });

    const legacy = encrypt(JSON.stringify({ taxYear: 2025, note: "planted" }), KEY);
    await db.execute({
      sql: "INSERT INTO tax_returns (id, tax_year, filing_status, data) VALUES ('tr-legacy-plant', 2025, 'single', ?)",
      args: [legacy],
    });

    const after = await getKeyring(db, { key: KEY });
    await assert.rejects(
      async () => openJson(after, legacy, aadFor("tax_returns", "data", "tr-legacy-plant")),
      /older format/i,
    );
  });

  it("a legacy ciphertext is neither a done marker nor a window", async () => {
    const { db } = await freshDb("legacy-hints");
    const keyring = await getKeyring(db, { key: KEY });
    await migrateAtRest(db, keyring, { ...quiet, ...noPdfs });

    const legacy = encrypt(JSON.stringify({ at: "2026-01-01" }), KEY);
    await db.execute({ sql: "INSERT OR REPLACE INTO tax_meta (key, value) VALUES ('at_rest_v2_done', ?)", args: [legacy] });
    await db.execute({ sql: "INSERT OR REPLACE INTO tax_meta (key, value) VALUES ('legacy_window', ?)", args: [legacy] });

    const after = await getKeyring(db, { key: KEY });
    assert.equal(after.legacyPlaintextAllowed, false, "a legacy value does not open the window");

    const id = await plantPlainReturn(db, "tr-legacy-window");
    const pass = await migrateAtRest(db, after, { ...quiet, ...noPdfs });
    assert.equal(pass.alreadyDone, true, "the legacy value is not undone by a legacy marker either");
    assert.equal(pass.sealed, 0);
    assert.ok(String(await rowValue(db, "tax_returns", "data", id)).startsWith("{"));
  });
});

describe("SHOULD-FIX 3 — a clean-up is owed from the first keying", () => {
  it("an empty database is scrubbed once, and a second pass scrubs nothing", async () => {
    const { db, file } = await freshDb("scrub");
    const keyring = await getKeyring(db, { key: KEY });

    const first = await migrateAtRest(db, keyring, { ...quiet, ...noPdfs, scrub: true });
    assert.equal(first.scrubbed, true, "the file is rebuilt even though nothing was sealed");
    const anchor = eraEntry(file);
    assert.ok(anchor, "the protection record holds this database");
    assert.ok(anchor.scrubDone >= 1, `the clean-up is recorded: ${JSON.stringify(anchor)}`);

    const second = await migrateAtRest(db, await getKeyring(db, { key: KEY }), { ...quiet, ...noPdfs, scrub: true });
    assert.notEqual(second.scrubbed, true, "nothing more is owed");
  });
});

describe("SHOULD-FIX 5 — a ledger row and a return's status are sealed", () => {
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

  it("an older payload of the same row is damage", async () => {
    const { db } = await freshDb("rv");
    const keyring = await getKeyring(db, { key: KEY });
    await migrateLedger(db, keyring, { ...quiet });

    const made = await upsertRecord(db, keyring, "dispositions", sale());
    const firstPayload = await rowValue(db, "tax_dispositions", "payload", made.id);
    await upsertRecord(db, keyring, "dispositions", sale({ proceeds: 20.5 }));

    await db.execute({ sql: "UPDATE tax_dispositions SET payload = ? WHERE id = ?", args: [firstPayload, made.id] });
    await assert.rejects(
      async () => listRecords(db, keyring, "dispositions", { householdId: "h1" }),
      /damaged/i,
    );
  });

  it("a migrated sale whose review flag is cleared is damage", async () => {
    const { db } = await freshDb("flag");
    const keyring = await getKeyring(db, { key: KEY });
    await db.execute({
      sql: "INSERT INTO tax_returns (id, tax_year, filing_status, data, status) VALUES ('tr-2024', 2024, 'single', ?, 'calculated')",
      args: [await sealJson(keyring, {
        taxYear: 2024,
        filingStatus: "single",
        capitalGains: [{
          description: "Planted Asset",
          dateAcquired: "2021-01-02",
          dateSold: "2024-03-04",
          proceeds: 1500.25,
          costBasis: 1000.5,
          isLongTerm: true,
        }],
      }, aadFor("tax_returns", "data", "tr-2024"))],
    });
    const run = await migrateLedger(db, keyring, { ...quiet });
    assert.equal(run.dispositionsMigrated, 1);

    const rows = await listRecords(db, keyring, "dispositions", { householdId: "default" });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].reviewFlag, "legacy_box_unknown");

    await db.execute({ sql: "UPDATE tax_dispositions SET review_flag = NULL WHERE id = ?", args: [rows[0].id] });
    await assert.rejects(
      async () => listRecords(db, keyring, "dispositions", { householdId: "default" }),
      /damaged/i,
    );
  });

  it("a filed return whose status is edited by hand is not honoured", async () => {
    const file = join(ROOT, `status-${++counted}.db`);
    const server = createTaxServer(file);
    await server.ledgerReady;
    const db = createDbClient(file);
    opened.push(db);
    const call = (name, params) => server._registeredTools[name].handler(params, {});
    const text = (answer) => answer.content.map((c) => c.text).join("\n");

    const made = text(await call("crow_tax_new_return", {
      tax_year: 2025, filing_status: "single", taxpayer_name: "A Sample", taxpayer_ssn: "900123456",
    }));
    const found = made.match(/ID: (tr-\S+)/);
    assert.ok(found, `the return was created: ${made}`);
    const id = found[1];
    const filed = await call("crow_tax_mark_filed", { return_id: id });
    assert.ok(!filed.isError, text(filed));

    await db.execute({ sql: "UPDATE tax_returns SET status = 'draft' WHERE id = ?", args: [id] });

    const wrote = await call("crow_tax_add_w2", {
      return_id: id,
      employer: "Sample Employer",
      wages: 60000,
      federal_withheld: 0,
      ss_wages: 60000,
      ss_tax: 0,
      medicare_wages: 60000,
      medicare_tax: 0,
    });
    assert.equal(wrote.isError, true, text(wrote));
    assert.match(text(wrote), /does not match its record/i);
    const after = (await db.execute({ sql: "SELECT status FROM tax_returns WHERE id = ?", args: [id] })).rows[0];
    assert.equal(after.status, "draft", "the tool wrote nothing: the row is as the edit left it");
  });
});

describe("SHOULD-FIX 6 — a planted ledger marker is not a done marker", () => {
  it("an unsealed marker does not skip the backup or the migration", async () => {
    const { db } = await freshDb("ledger-marker");
    const keyring = await getKeyring(db, { key: KEY });
    await db.execute({
      sql: "INSERT INTO tax_returns (id, tax_year, filing_status, data, status) VALUES ('tr-gains', 2024, 'single', ?, 'calculated')",
      args: [await sealJson(keyring, {
        taxYear: 2024,
        filingStatus: "single",
        capitalGains: [{
          description: "Planted Asset",
          dateAcquired: "2021-01-02",
          dateSold: "2024-03-04",
          proceeds: 1500.25,
          costBasis: 1000.5,
          isLongTerm: true,
        }],
      }, aadFor("tax_returns", "data", "tr-gains"))],
    });
    await db.execute({
      sql: "INSERT OR REPLACE INTO tax_meta (key, value) VALUES ('ledger_v1_done', '2026-01-01T00:00:00.000Z')",
    });

    const run = await migrateLedger(db, keyring, { ...quiet, backupDir: join(ROOT, `bk-${++counted}`) });
    assert.equal(run.alreadyDone, false, "the planted marker does not count");
    assert.ok(run.backupPath, "the safety backup is still taken");
    assert.equal(run.dispositionsMigrated, 1, "the migration still runs");
  });
});

describe("fail closed", () => {
  it("a corrupt protection record stops the keyring", async () => {
    const { db } = await freshDb("corrupt");
    try {
      writeFileSync(eraPath(), "{ this is not the record", { mode: 0o600 });
      await assert.rejects(
        async () => getKeyring(db, { key: KEY }),
        /could not read its protection record/i,
      );
    } finally {
      forgetEra();
    }
  });

  it("a missing record over sealed records with no valid marker is refused", async () => {
    const { db } = await freshDb("missing");
    const keyring = await getKeyring(db, { key: KEY });
    await db.execute({
      sql: "INSERT INTO tax_returns (id, tax_year, filing_status, data, status) VALUES ('tr-sealed', 2025, 'single', ?, 'calculated')",
      args: [await sealJson(keyring, { taxYear: 2025, filingStatus: "single" }, aadFor("tax_returns", "data", "tr-sealed"))],
    });
    await db.execute("DELETE FROM tax_meta WHERE key = 'at_rest_v2_done'");
    forgetEra();

    await assert.rejects(
      async () => getKeyring(db, { key: KEY }),
      /protection record is missing/i,
    );
  });

  it("a missing record over a verified marker is created once", async () => {
    const { db, file } = await freshDb("recreate");
    const keyring = await getKeyring(db, { key: KEY });
    await migrateAtRest(db, keyring, { ...quiet, ...noPdfs });
    assert.equal(eraEntry(file).v2Done, true);
    forgetEra();

    const rebuilt = await getKeyring(db, { key: KEY });
    assert.equal(rebuilt.legacyPlaintextAllowed, false, "the window is not reopened");
    const entry = eraEntry(file);
    assert.ok(entry, "the record is created from the verified marker");
    assert.equal(entry.window, "spent");
    assert.equal(entry.v2Done, true);

    const bytes = readFileSync(eraPath(), "utf8");
    await getKeyring(db, { key: KEY });
    assert.equal(readFileSync(eraPath(), "utf8"), bytes, "a second call does not write it again");
  });
});