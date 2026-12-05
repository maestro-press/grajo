#!/usr/bin/env node

/**
 * Crow Tax — the lane C round-3 (r2f) fixes for PR #207.
 *
 * Two of the findings in the round-3 review lock a return through ordinary use, so they are
 * MUSTs here:
 *
 *   A  a return's status version never locks it: the protection record's anchor is moved only
 *      AFTER the row write landed, the write is a compare-and-swap on the version it was read
 *      at, and a row AHEAD of the anchor is accepted (the anchor catches up) — a row behind it
 *      is still refused
 *   B  a saved result whose data hash does not match is "no saved result, recalculate" in
 *      `loadReturn`, so `crow_tax_calculate` (which starts there) can repair it; every other
 *      reader of a result still refuses it
 *   C  the one-time seal upgrade advances the anchor only for rows whose sealed data opens, and
 *      writes every advance in one go, so planted rows cannot grow the protection record
 *   D  the "start fresh" path renames the key rows it ignores instead of deleting them, spends
 *      the window (there is nothing here left to migrate), and a missing tax table is not special
 *
 * The modules are imported as namespaces, so a helper this round introduces is checked for
 * inside the test that needs it: the file fails on behaviour, never on an import.
 *
 * Synthetic values only.
 *
 * Run: node --test tests/pr207-lanec-r2f.test.js
 */

import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Synthetic values only.
const KEY = "test-key-lanec-r2f-0000000000000";
process.env.CROW_TAX_ENCRYPTION_KEY = KEY;
delete process.env.CROW_TAX_ENCRYPTION_KEY_PREVIOUS;
delete process.env.CROW_TAX_LEDGER_BACKUP_DIR;

// A scratch instance home of this file's own, set unconditionally before any module of the
// bundle is loaded: nothing here may touch the real one, and no other test file shares it.
const ROOT = mkdtempSync(join(tmpdir(), "crow-tax-lanec-r2f-"));
process.env.CROW_HOME = join(ROOT, "home");
mkdirSync(join(process.env.CROW_HOME, "secrets"), { recursive: true, mode: 0o700 });

import * as atRest from "../server/at-rest.js";
import * as filing from "../server/filing.js";
import * as ledger from "../server/ledger-db.js";
import { createDbClient } from "../server/db.js";
import { initTaxTables } from "../server/init-tables.js";
import { createTaxServer } from "../server/server.js";

const openedDb = [];
const openedServers = [];
after(() => {
  for (const server of openedServers) { try { server.close?.(); } catch { /* already closed */ } }
  for (const db of openedDb) { try { db.close(); } catch { /* already closed */ } }
  try { rmSync(ROOT, { recursive: true, force: true }); } catch { /* best effort */ }
});

/** The at-rest pass, with the bundle's own pdf/output folder left alone. */
const quiet = { log: () => {}, legacyPdfDirs: [] };

/** The message a row whose saved status does not match its record is refused with. */
const STATUS_DAMAGED = /does not match its record/i;

let counted = 0;

/* -------------------------------------------------------- the protection record */

const eraPath = () => join(process.env.CROW_HOME, "secrets", "tax-era.json");

function dbIdOfFile(file) {
  return createHash("sha256").update(file, "utf8").digest("hex");
}

function eraEntryOfFile(file) {
  try {
    const doc = JSON.parse(readFileSync(eraPath(), "utf8"));
    return doc?.installs?.[dbIdOfFile(file)] ?? null;
  } catch {
    return null;
  }
}

/** Move the protection record's own flags for one database, as a restore or a crash leaves it. */
function editEraEntry(file, change) {
  const doc = JSON.parse(readFileSync(eraPath(), "utf8"));
  const id = dbIdOfFile(file);
  doc.installs[id] = { ...doc.installs[id], ...change };
  writeFileSync(eraPath(), `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
}

/* ------------------------------------------------------------------ the database */

async function freshDb(name) {
  const file = join(ROOT, `${name}-${++counted}.db`);
  const db = createDbClient(file);
  openedDb.push(db);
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

async function taxTableNames(db) {
  const rows = (await db.execute("SELECT name FROM sqlite_master WHERE type = 'table'")).rows;
  return rows.map((row) => String(row.name));
}

/* ------------------------------------------------------------------ the server */

function callTool(server, name, params) {
  const tool = server._registeredTools[name];
  assert.ok(tool, `the tool ${name} is registered`);
  return tool.handler(params, {});
}

const textOf = (answer) => answer.content.map((c) => c.text).join("\n");

function newServer(file) {
  const server = createTaxServer(file);
  openedServers.push(server);
  return server;
}

const W2 = (returnId, wages, employer = "Sample Employer") => ({
  return_id: returnId,
  employer,
  wages,
  federal_withheld: 0,
  ss_wages: wages,
  ss_tax: 0,
  medicare_wages: wages,
  medicare_tax: 0,
});

/** A scratch database with a tax server started on it (so the at-rest pass and the ledger
 * migration have run and the row seals are enforced), plus one return stored through the real
 * save path — version 1, and the protection record moved to it. */
async function seededReturn(name) {
  const file = join(ROOT, `${name}-${++counted}.db`);
  const db = createDbClient(file);
  openedDb.push(db);
  await initTaxTables(db);
  const server = newServer(file);
  assert.equal(await server.ledgerReady, true, "the ledger migration ran");
  const keyring = await atRest.getKeyring(db, { key: KEY });

  const made = await callTool(server, "crow_tax_new_return", {
    tax_year: 2025,
    filing_status: "single",
    taxpayer_name: "A Sample",
    taxpayer_ssn: "000000000",
  });
  const found = textOf(made).match(/ID: (tr-\S+)/);
  assert.ok(found, `the return was created: ${textOf(made)}`);
  return { server, db, keyring, id: found[1], file };
}

/** The pair a row carries, put back where it was: the copy-and-restore a bot that opened the
 * database can make. */
async function restoreStatusPair(db, row) {
  await db.execute({
    sql: "UPDATE tax_returns SET status = ?, status_mac = ?, status_v = ? WHERE id = ?",
    args: [row.status, row.status_mac, Number(row.status_v ?? 0) || 0, row.id],
  });
}

/* ============================================ A. the version never locks a return */

describe("A — the status version can never lock a return", () => {
  it("a row written ahead of the anchor loads, saves, and the anchor catches up", async () => {
    assert.equal(typeof atRest.nextReturnStatusVersion, "function");
    const { server, db, keyring, id, file } = await seededReturn("ahead-of-anchor");

    const row = await rowOf(db, id);
    assert.equal(Number(row.status_v), 1, "the save landed at version 1");
    assert.equal(Number(eraEntryOfFile(file).statusV?.[id]), 1, "the anchor was moved to it");

    // A crash between the row write and the advance: the row is at 2 and the anchor is at 1.
    // The seal is the one that write left, so nothing about the row is wrong.
    const ahead = 2;
    await db.execute({
      sql: "UPDATE tax_returns SET status_v = ?, status_mac = ? WHERE id = ?",
      args: [ahead, atRest.returnStatusMac(keyring, id, row.status, String(row.household_id ?? "default"), ahead), id],
    });
    assert.equal(Number(eraEntryOfFile(file).statusV?.[id]), 1, "the anchor is still behind the row");

    // A row ahead of the anchor is not damage: it loads, and the anchor catches up to it.
    const loaded = await callTool(server, "crow_tax_validate", { return_id: id });
    assert.ok(!loaded.isError, textOf(loaded));
    assert.equal(Number(eraEntryOfFile(file).statusV?.[id]), ahead, "the anchor caught up to the landed write");

    // And the return saves: the next version counts past the row's own.
    const saved = await callTool(server, "crow_tax_add_w2", W2(id, 60000));
    assert.ok(!saved.isError, textOf(saved));
    const after = await rowOf(db, id);
    assert.equal(Number(after.status_v), ahead + 1);
    assert.equal(Number(eraEntryOfFile(file).statusV?.[id]), ahead + 1, "the anchor follows the landed write");
  });

  it("a throw before the row write leaves the return loadable and saveable", async () => {
    const { server, db, id, file } = await seededReturn("throw-before-write");
    const before = await rowOf(db, id);
    const anchorBefore = Number(eraEntryOfFile(file).statusV?.[id]);

    // The write this save makes is refused after the version has been worked out (a database
    // that answers SQLITE_BUSY, an I/O error, a crash): the row never changes.
    await db.execute(`CREATE TRIGGER r2f_block_status_write BEFORE UPDATE ON tax_returns
      WHEN OLD.id = '${id}'
      BEGIN SELECT RAISE(ABORT, 'the write was blocked for this test'); END`);

    const failed = await callTool(server, "crow_tax_add_w2", W2(id, 60000));
    assert.equal(failed.isError, true, textOf(failed));
    assert.doesNotMatch(textOf(failed), STATUS_DAMAGED, "a failed save is not reported as a damaged return");

    const unchanged = await rowOf(db, id);
    assert.equal(Number(unchanged.status_v), Number(before.status_v), "the row was not written");
    assert.equal(Number(eraEntryOfFile(file).statusV?.[id]), anchorBefore, "the anchor was not moved");

    // Once the cause is gone the return loads and saves as before: no lockout was left behind.
    await db.execute("DROP TRIGGER r2f_block_status_write");
    const loaded = await callTool(server, "crow_tax_validate", { return_id: id });
    assert.ok(!loaded.isError, textOf(loaded));
    const saved = await callTool(server, "crow_tax_add_w2", W2(id, 60000));
    assert.ok(!saved.isError, textOf(saved));
    assert.equal(Number((await rowOf(db, id)).status_v), Number(before.status_v) + 1);
  });

  it("two saves at once: one wins, the other is told plainly, and the return still works", async () => {
    assert.equal(typeof atRest.STATUS_CONFLICT_MESSAGE, "string", "at-rest.js words the conflict it answers with");
    assert.equal(typeof atRest.changedRows, "function", "at-rest.js reads how many rows a write changed");
    assert.equal(typeof atRest.requireStatusWrite, "function", "at-rest.js refuses a write that landed on nothing");

    const { server, db, id, file } = await seededReturn("two-saves");

    const answers = await Promise.all([
      callTool(server, "crow_tax_add_w2", W2(id, 60000, "Sample Employer One")),
      callTool(server, "crow_tax_add_w2", W2(id, 61000, "Sample Employer Two")),
    ]);
    assert.ok(answers.some((answer) => !answer.isError), "one of the two saves landed");
    for (const answer of answers.filter((entry) => entry.isError)) {
      assert.equal(textOf(answer), atRest.STATUS_CONFLICT_MESSAGE, textOf(answer));
      assert.doesNotMatch(textOf(answer), STATUS_DAMAGED);
    }

    // The anchor never runs ahead of the row: a later load and save have nothing to refuse.
    const after = await rowOf(db, id);
    assert.equal(Number(eraEntryOfFile(file).statusV?.[id]), Number(after.status_v), "the anchor is where the row is");
    const loaded = await callTool(server, "crow_tax_validate", { return_id: id });
    assert.ok(!loaded.isError, textOf(loaded));
    const saved = await callTool(server, "crow_tax_add_w2", W2(id, 62000, "Sample Employer Three"));
    assert.ok(!saved.isError, textOf(saved));

    // The write a loser makes is the same statement the writers use: a version the row no
    // longer carries changes nothing, and is answered with the plain conflict.
    const stale = await db.execute({
      sql: "UPDATE tax_returns SET status = status WHERE id = ? AND status_v = ?",
      args: [id, Number(after.status_v) + 99],
    });
    assert.equal(atRest.changedRows(stale), 0, "a stale compare-and-swap changes nothing");
    assert.throws(
      () => atRest.requireStatusWrite(stale),
      (err) => err.message === atRest.STATUS_CONFLICT_MESSAGE,
      "a write that landed on nothing is refused in plain words",
    );
  });

  it("a row behind the anchor is still refused (a restored older pair)", async () => {
    const { server, db, id } = await seededReturn("behind-anchor");
    const kept = await rowOf(db, id);

    const saved = await callTool(server, "crow_tax_add_w2", W2(id, 60000));
    assert.ok(!saved.isError, textOf(saved));
    assert.ok(Number((await rowOf(db, id)).status_v) > Number(kept.status_v));

    await restoreStatusPair(db, kept);
    const loaded = await callTool(server, "crow_tax_validate", { return_id: id });
    assert.equal(loaded.isError, true, textOf(loaded));
    assert.match(textOf(loaded), STATUS_DAMAGED);
  });

  it("the filed pair kept from before a reopen is still refused", async () => {
    const { db, keyring, id } = await seededReturn("filed-pair");
    const marked = await filing.markFiled(db, { returnId: id, keyring });
    assert.equal(marked.ok, true, marked.message);
    const filed = await rowOf(db, id);

    const reopened = await filing.undoMarkFiled(db, { returnId: id, confirm: true, keyring });
    assert.equal(reopened.ok, true, reopened.message);

    await restoreStatusPair(db, filed);
    const restored = await rowOf(db, id);
    assert.equal(restored.status, "filed");
    assert.throws(() => atRest.verifiedReturnStatus(keyring, restored), STATUS_DAMAGED);
  });
});

/* ====================================================== B. a result that does not fit */

describe("B — a result whose data hash does not match does not lock the return", () => {
  it("a crash mid rotation is repaired by the calculation, and forms still refuse it first", async () => {
    const { server, db, keyring, id } = await seededReturn("result-mismatch");

    const added = await callTool(server, "crow_tax_add_w2", W2(id, 60000));
    assert.ok(!added.isError, textOf(added));
    const calculated = await callTool(server, "crow_tax_calculate", { return_id: id });
    assert.ok(!calculated.isError, textOf(calculated));

    const saved = await rowOf(db, id);
    assert.ok(saved.result, "a result was stored");

    // A crash in the middle of a passphrase rotation: the sealed data was re-sealed, the saved
    // result was not moved with it, so the result names a hash of data that is not there now.
    const opened = atRest.openJson;
    const plain = await opened(keyring, saved.data, atRest.aadFor("tax_returns", "data", id));
    const resealed = await atRest.sealJson(keyring, plain, atRest.aadFor("tax_returns", "data", id));
    assert.notEqual(resealed, saved.data);
    await db.execute({ sql: "UPDATE tax_returns SET data = ? WHERE id = ?", args: [resealed, id] });

    // Nothing about the figures is shown as if they were this return's own.
    const packet = await callTool(server, "crow_tax_filing_packet", { return_id: id });
    assert.equal(packet.isError, true, textOf(packet));
    assert.match(textOf(packet), /do not match its saved data/i);
    const pdfs = await callTool(server, "crow_tax_generate_pdfs", { return_id: id });
    assert.equal(pdfs.isError, true, textOf(pdfs));

    // The tool that can repair it starts by loading the return, so it has to be able to load it.
    const recalculated = await callTool(server, "crow_tax_calculate", { return_id: id });
    assert.ok(!recalculated.isError, textOf(recalculated));

    // The fresh result is bound to the data that is there now, and the next load is clean.
    const repaired = await rowOf(db, id);
    const result = await atRest.openReturnResult(keyring, repaired);
    assert.equal(result.dataHash, atRest.dataHashOf(repaired.data));
    const forms = await callTool(server, "crow_tax_get_form", { return_id: id, form: "f1040" });
    assert.ok(!forms.isError, textOf(forms));
  });
});

/* ================================================ C. the upgrade pass, and planted rows */

describe("C — the one-time seal upgrade does not let planted rows grow the anchor", () => {
  it("2000 planted rows leave the record small, and the install still works", async () => {
    const { db, file } = await freshDb("planted-rows");
    const keyring = await atRest.getKeyring(db, { key: KEY });
    await atRest.migrateAtRest(db, keyring, quiet);
    await ledger.migrateLedger(db, keyring, { log: () => {} });
    assert.equal(eraEntryOfFile(file).rowSeal, true, "the row seals are enforced");

    // Rows a contained bot plants: an id, a junk `data` value, no seal.
    const planted = [];
    for (let index = 0; index < 2000; index += 1) {
      planted.push({
        sql: "INSERT INTO tax_returns (id, tax_year, filing_status, data, status) VALUES (?, 2025, 'single', ?, 'draft')",
        args: [`tr-planted-${index}`, `planted junk ${index}`],
      });
    }
    await db.batch(planted);

    // The record is turned back to "not enforced yet", which is the state a restored or moved
    // database is in when the upgrade pass runs again.
    editEraEntry(file, { rowSeal: false });

    const before = statSync(eraPath()).size;
    const lines = [];
    const run = await ledger.migrateLedger(db, keyring, { log: (line) => lines.push(String(line)) });
    assert.equal(run.alreadyDone, true);
    const after = statSync(eraPath()).size;

    assert.ok(after - before < 4096, `the protection record grew ${after - before} bytes`);
    assert.deepEqual(Object.keys(eraEntryOfFile(file).statusV ?? {}), [], "no planted row is in the anchor");
    assert.equal(
      lines.filter((line) => /saved return row\(s\) could not be opened and were left as they are/.test(line)).length,
      1,
      `one plain line says what was left alone: ${JSON.stringify(lines)}`,
    );

    // The rows themselves are exactly as they were.
    const one = await rowOf(db, "tr-planted-7");
    assert.equal(one.status_mac ?? null, null, "no seal was invented for a row nothing opens");
    assert.equal(Number(one.status_v), 0, "no version was invented for it either");

    // And the install still works: the keyring is handed back, and a return saves.
    assert.ok(await atRest.getKeyring(db, { key: KEY }));
    const server = newServer(file);
    assert.equal(await server.ledgerReady, true);
    const made = await callTool(server, "crow_tax_new_return", {
      tax_year: 2025,
      filing_status: "single",
      taxpayer_name: "A Sample",
      taxpayer_ssn: "000000000",
    });
    const found = textOf(made).match(/ID: (tr-\S+)/);
    assert.ok(found, textOf(made));
    assert.equal(Number(eraEntryOfFile(file).statusV?.[found[1]]), 1, "a save this install made moves the anchor");
    const w2 = await callTool(server, "crow_tax_add_w2", W2(found[1], 60000));
    assert.ok(!w2.isError, textOf(w2));
  });
});

/* ================================================ D. the fresh-start path, and missing tables */

describe("D — starting fresh never deletes a key row, and a missing table is not special", () => {
  it("tax tables renamed away with a planted salt: a fresh start, the window spent, the row kept", async () => {
    const { db, file } = await freshDb("renamed-away");
    await ledger.ensureLedgerSchema(db);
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

    // Every table the tax data lives in is renamed away, which is what a writer holding the
    // database can do, and a junk salt is planted where a keyed install keeps its own.
    const names = await taxTableNames(db);
    for (const name of names.filter((entry) => entry.startsWith("tax_") && entry !== "tax_meta")) {
      await db.execute(`ALTER TABLE ${name} RENAME TO ${name}_gone`);
    }
    await db.execute("INSERT OR REPLACE INTO tax_meta (key, value) VALUES ('kdf_salt', 'not-a-salt-at-all')");

    const namesAfter = await taxTableNames(db);
    assert.ok(!namesAfter.includes("tax_returns"), `the return table is gone: ${namesAfter.join(",")}`);

    // A missing table is no evidence of anything: nothing here opens with this key, so the key
    // row is set aside and the install starts fresh — with the window spent, because there is
    // nothing left here to migrate.
    const keyring = await atRest.getKeyring(db, { key: KEY });
    assert.ok(keyring, "a keyring is handed back");
    assert.equal(eraEntryOfFile(file).window, "spent", "a fresh start over planted key rows spends the window");
    assert.equal(eraEntryOfFile(file).v2Done, true);
    assert.match(String(await metaValue(db, "kdf_salt") ?? ""), /^[0-9a-f]{32}$/, "a real salt is in use");
    const aside = (await db.execute({
      sql: "SELECT value FROM tax_meta WHERE key LIKE 'kdf_salt_ignored_%'",
      args: [],
    })).rows;
    assert.equal(aside.length, 1, "the planted salt is set aside, never deleted");
    assert.equal(String(aside[0].value), "not-a-salt-at-all");
  });

  it("junk key rows on an empty database still start fresh, and the rows are kept aside", async () => {
    const { db, file } = await freshDb("junk-keys");
    await db.execute("INSERT OR REPLACE INTO tax_meta (key, value) VALUES ('kdf_salt', 'not-a-salt-at-all')");
    await db.execute("INSERT OR REPLACE INTO tax_meta (key, value) VALUES ('index_key', 'junk-index-key')");

    const keyring = await atRest.getKeyring(db, { key: KEY });
    assert.ok(keyring, "a keyring is handed back");
    assert.match(String(await metaValue(db, "kdf_salt") ?? ""), /^[0-9a-f]{32}$/, "a real salt is in use");
    // A fresh start over rows nothing opened has nothing to migrate, so the window is spent: a
    // window here would seal whatever plain value a writer had planted as a genuine record.
    assert.equal(eraEntryOfFile(file).window, "spent", "a fresh start over planted key rows spends the window");
    assert.equal(eraEntryOfFile(file).v2Done, true);

    // The rows nothing opened are set aside, never deleted: their key says what they were.
    const saltAside = (await db.execute({
      sql: "SELECT key, value FROM tax_meta WHERE key LIKE 'kdf_salt_ignored_%'",
      args: [],
    })).rows;
    assert.equal(saltAside.length, 1, "the planted salt is still in the table");
    assert.equal(String(saltAside[0].value), "not-a-salt-at-all");
    const indexAside = (await db.execute({
      sql: "SELECT key, value FROM tax_meta WHERE key LIKE 'index_key_ignored_%'",
      args: [],
    })).rows;
    assert.equal(indexAside.length, 1, "the planted index key is still in the table");
    assert.equal(String(indexAside[0].value), "junk-index-key");
  });
});