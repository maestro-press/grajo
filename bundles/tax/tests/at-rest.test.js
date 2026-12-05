#!/usr/bin/env node

/**
 * Crow Tax — everything Crow stores is sealed with the bundle key, and a
 * decrypt failure is an error rather than a fallback to plaintext.
 *
 * Covers the keyring (crypto.js), the at-rest pass (at-rest.js), the generated
 * PDF store, and the in-memory PDF writers the PDF tools hand to it.
 *
 * Run: node --test tests/at-rest.test.js
 */

import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, existsSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCipheriv, createDecipheriv, pbkdf2Sync, randomBytes } from "node:crypto";

import { createDbClient } from "../server/db.js";
import { initTaxTables } from "../server/init-tables.js";
import {
  V2_PREFIX,
  TaxKeyError,
  createKeyring,
  kdfDerivationCount,
  needsUpgrade,
  isExampleKey,
  encrypt,
  decrypt,
} from "../server/crypto.js";
import {
  aadFor,
  getKeyring,
  sealJson,
  openJson,
  migrateAtRest,
  taxOutputDir,
  writeEncryptedOutput,
  listOutputs,
  readOutput,
  deleteOutputs,
} from "../server/at-rest.js";
import * as cryptoModule from "../server/crypto.js";
import { isEncryptedDocument } from "../server/documents-crypto.js";
import { mk, calc } from "./helpers/builders.js";

// The PDF writers need the npm package pdf-lib, which is not installed on every
// host that runs this suite. Loaded lazily so a missing dependency skips the
// writer test instead of failing this whole file at import time.
async function loadPdf() {
  try {
    return {
      ...(await import("../pdf/fill-forms.js")),
      ...(await import("../pdf/generate-summary.js")),
    };
  } catch (err) {
    if (err?.code === "ERR_MODULE_NOT_FOUND" && /pdf-lib/.test(err.message)) return null;
    throw err;
  }
}

// Synthetic values only.
const KEY = "test-key-aaaaaaaaaaaaaaaa";
const PREV = "test-key-old-bbbbbbbbbbbb";
const WRONG = "test-key-wrong-cccccccccc";
const LOST = "test-key-lost-dddddddddddd";

const ROOT = mkdtempSync(join(tmpdir(), "crow-tax-atrest-"));
process.env.CROW_HOME = join(ROOT, "home");
mkdirSync(process.env.CROW_HOME, { recursive: true });
// The folder migrateAtRest sweeps for plain forms an earlier release wrote: a scratch
// folder here, so a pass never looks inside the worktree's bundles/tax/pdf/output.
const LEGACY_PDF_DIR = join(ROOT, "legacy-pdf-default");
mkdirSync(LEGACY_PDF_DIR, { recursive: true });
process.env.CROW_TAX_LEGACY_PDF_DIR = LEGACY_PDF_DIR;

const openedDbs = [];
after(() => {
  for (const db of openedDbs) { try { db.close(); } catch { /* already closed */ } }
  try { rmSync(ROOT, { recursive: true, force: true }); } catch { /* best effort */ }
});

const TAX_DOCUMENTS_DDL = `CREATE TABLE IF NOT EXISTS tax_documents (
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
  ingested_at TEXT
);`;

let counted = 0;
async function freshDb(name) {
  const db = createDbClient(join(ROOT, `${name}-${++counted}.db`));
  openedDbs.push(db);
  await initTaxTables(db);
  await db.execute(TAX_DOCUMENTS_DDL);
  return db;
}

async function saltOf(db) {
  const row = await db.execute("SELECT value FROM tax_meta WHERE key = 'kdf_salt'");
  assert.equal(row.rows.length, 1, "tax_meta holds exactly one kdf_salt");
  return Buffer.from(row.rows[0].value, "hex");
}

async function metaValue(db, key) {
  const row = await db.execute({ sql: "SELECT value FROM tax_meta WHERE key = ?", args: [key] });
  return row.rows[0]?.value ?? null;
}

// The legacy per-record format, built here so a value "written by an older
// release" exists even for a passphrase the current encrypt() refuses.
function legacySeal(plaintext, passphrase) {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const derived = pbkdf2Sync(passphrase, salt, 100000, 32, "sha256");
  const cipher = createCipheriv("aes-256-gcm", derived, iv);
  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return Buffer.concat([salt, iv, cipher.getAuthTag(), ct]).toString("base64");
}

describe("Crow Tax — the keyring and the at-rest pass", () => {
  it("test_legacy_encrypted_data_still_readable", async () => {
    const db = await freshDb("legacy");
    const keyring = await getKeyring(db, { key: KEY });
    const data = { taxYear: 2025, filingStatus: "single", note: "sample" };

    // A value the older code wrote: the per-record-salt format. Only the one-time sealing
    // pass asks for it, so it is opened here with that permission and refused without it.
    const dataAad = aadFor("tax_returns", "data", "tr-old");
    const old = encrypt(JSON.stringify(data), KEY);
    const opened = keyring.open(old, { allowLegacy: true, aad: dataAad });
    assert.equal(opened.format, "legacy");
    assert.equal(opened.usedPrevious, false);
    assert.deepEqual(JSON.parse(opened.plain), data);
    assert.equal(needsUpgrade(opened), true, "a legacy value still has to be upgraded");
    assert.throws(() => keyring.open(old, { aad: dataAad }), /older format/i);
    await assert.rejects(async () => openJson(keyring, old, dataAad), /older format/i);

    // The same, for a row stored whole by the older code: the pass reads it, nothing else does.
    await db.execute({
      sql: "INSERT INTO tax_returns (id, tax_year, filing_status, data) VALUES ('tr-old', 2025, 'single', ?)",
      args: [old],
    });
    const stored = (await db.execute("SELECT data FROM tax_returns WHERE id = 'tr-old'")).rows[0].data;
    assert.deepEqual(JSON.parse(keyring.open(stored, { allowLegacy: true, aad: dataAad }).plain), data);
    await assert.rejects(async () => openJson(keyring, stored, dataAad), /older format/i);

    // A value now sealed with the current key, bound to this record's label.
    const sealed = keyring.seal(JSON.stringify(data), dataAad);
    assert.ok(sealed.startsWith(V2_PREFIX), "a sealed value carries the V2 prefix");
    const current = keyring.open(sealed, { aad: dataAad });
    assert.equal(current.format, "v2");
    assert.equal(current.usedPrevious, false);
    assert.equal(needsUpgrade(current), false);
    assert.deepEqual(await openJson(keyring, sealed, dataAad), data);

    // A row sealed with the passphrase that is now in the previous slot.
    const previousRing = createKeyring({ salt: await saltOf(db), key: PREV });
    const sealedEarlier = previousRing.seal(JSON.stringify(data), dataAad);
    const withPrevious = await getKeyring(db, { key: KEY, previous: PREV });
    const fromPrevious = withPrevious.open(sealedEarlier, { aad: dataAad });
    assert.equal(fromPrevious.format, "v2");
    assert.equal(fromPrevious.usedPrevious, true);
    assert.deepEqual(JSON.parse(fromPrevious.plain), data);
    assert.equal(needsUpgrade(fromPrevious), true);

    const legacyWithPrevious = encrypt(JSON.stringify(data), PREV);
    const legacyOpened = withPrevious.open(legacyWithPrevious, { allowLegacy: true, aad: dataAad });
    assert.equal(legacyOpened.format, "legacy");
    assert.equal(legacyOpened.usedPrevious, true);
    assert.deepEqual(JSON.parse(legacyOpened.plain), data);
  });

  it("test_wrong_key_errors", async () => {
    const db = await freshDb("wrongkey");
    const keyring = await getKeyring(db, { key: KEY });
    // The same salt, a different passphrase: exactly a key change that was lost.
    const wrongRing = createKeyring({ salt: await saltOf(db), key: WRONG });

    const aad = aadFor("tax_returns", "result", "tr-wrong-key");
    const sealed = keyring.seal(JSON.stringify({ totalTax: 1 }), aad);
    assert.throws(
      () => wrongRing.open(sealed, { aad }),
      (err) => err instanceof TaxKeyError && /different encryption key/.test(err.message),
      "a V2 value under another key is a key error, never text",
    );

    const legacy = encrypt(JSON.stringify({ totalTax: 1 }), KEY);
    assert.throws(
      () => wrongRing.open(legacy, { aad }),
      (err) => err instanceof TaxKeyError && /older format/i.test(err.message),
      "without permission the older format is refused before any key is tried",
    );
    assert.throws(
      () => wrongRing.open(legacy, { allowLegacy: true, aad }),
      (err) => err instanceof TaxKeyError && /different encryption key/.test(err.message),
      "a legacy value under another key is a key error too",
    );

    // A damaged record is not a key error and does not read as text either.
    const raw = Buffer.from(sealed.slice(V2_PREFIX.length), "base64");
    raw[raw.length - 1] ^= 0xff;
    const damaged = V2_PREFIX + raw.toString("base64");
    assert.throws(
      () => keyring.open(damaged, { aad }),
      (err) => !(err instanceof TaxKeyError) && /damaged/i.test(err.message),
    );

    // Plain JSON is refused unless the one-time migration window is open.
    assert.throws(() => keyring.open(JSON.stringify({ totalTax: 1 }), { aad }), /not encrypted/);
    const plain = keyring.open(JSON.stringify({ totalTax: 1 }), { allowPlaintext: true, aad });
    assert.equal(plain.format, "plaintext");
    assert.equal(needsUpgrade(plain), true);
  });

  it("test_legacy_plaintext_migrates_once_logged", async () => {
    const db = await freshDb("migrate");
    const keyring = await getKeyring(db, { key: KEY });
    const data = { taxYear: 2025, filingStatus: "single", taxpayer: { name: "A Sample" } };
    const result = { taxYear: 2025, result: { totalTax: 1234 } };
    const extracted = { employer: "Sample Employer", wages: 30000 };

    await db.execute({
      sql: "INSERT INTO tax_returns (id, tax_year, filing_status, data, result) VALUES ('tr-migrate', 2025, 'single', ?, ?)",
      args: [encrypt(JSON.stringify(data), KEY), JSON.stringify(result)],
    });
    await db.execute({
      sql: "INSERT INTO tax_documents (id, filename, doc_type, file_path, status, extracted_data) VALUES (101, 'w2.pdf', 'w2', 'w2.pdf.enc', 'confirmed', ?)",
      args: [JSON.stringify(extracted)],
    });

    const log = [];
    const first = await migrateAtRest(db, keyring, { log: (line) => log.push(String(line)), scrub: true });
    assert.ok(first.sealed >= 2, `sealed ${first.sealed} plaintext value(s)`);
    assert.ok(first.upgraded >= 1, `upgraded ${first.upgraded} older value(s)`);
    assert.deepEqual(first.errors, []);
    assert.equal(first.alreadyDone, false);
    assert.equal(log.length, 1, `one line only: ${JSON.stringify(log)}`);
    assert.match(log[0], /at-rest migration: sealed \d+ plaintext/);

    const row = (await db.execute("SELECT data, result FROM tax_returns WHERE id = 'tr-migrate'")).rows[0];
    assert.ok(row.data.startsWith(V2_PREFIX), "data is re-sealed in the V2 format");
    assert.ok(row.result.startsWith(V2_PREFIX), "result is sealed");
    assert.equal(row.result.includes("totalTax"), false);
    const doc = (await db.execute("SELECT id, extracted_data FROM tax_documents WHERE id = 101")).rows[0];
    assert.ok(doc.extracted_data.startsWith(V2_PREFIX), "extracted_data is sealed");
    assert.equal(doc.extracted_data.includes("Sample Employer"), false);

    assert.deepEqual(JSON.parse(keyring.open(row.data, { aad: aadFor("tax_returns", "data", "tr-migrate") }).plain), data);
    assert.deepEqual(JSON.parse(keyring.open(row.result, { aad: aadFor("tax_returns", "result", "tr-migrate") }).plain), result);
    assert.deepEqual(JSON.parse(keyring.open(doc.extracted_data, { aad: aadFor("tax_documents", "extracted_data", doc.id) }).plain), extracted);

    const marker = await metaValue(db, "at_rest_v2_done");
    assert.match(String(marker), /^crowtax:v2:/, "the marker holds the time of the pass");

    // A second pass changes nothing, logs nothing, and says so.
    const log2 = [];
    const second = await migrateAtRest(db, await getKeyring(db, { key: KEY }), { log: (line) => log2.push(String(line)) });
    assert.equal(second.sealed, 0);
    assert.equal(second.upgraded, 0);
    assert.deepEqual(second.errors, []);
    assert.equal(second.alreadyDone, true);
    assert.deepEqual(log2, []);
    const row2 = (await db.execute("SELECT data, result FROM tax_returns WHERE id = 'tr-migrate'")).rows[0];
    assert.equal(row2.data, row.data);
    assert.equal(row2.result, row.result);

    // After the marker a plaintext value is an error, not a silent read.
    const afterMarker = await getKeyring(db, { key: KEY });
    await db.execute({ sql: "UPDATE tax_returns SET result = ? WHERE id = 'tr-migrate'", args: ['{"totalTax":1}'] });
    await assert.rejects(
      async () => openJson(afterMarker, '{"totalTax":1}', aadFor("tax_returns", "result", "tr-migrate")),
      /not encrypted/,
    );
  });

  it("test_legacy_plaintext_row_neither_key_opens_is_kept", async () => {
    const db = await freshDb("migrate-lost");
    const lost = encrypt(JSON.stringify({ taxYear: 2025 }), LOST);
    await db.execute({
      sql: "INSERT INTO tax_returns (id, tax_year, filing_status, data) VALUES ('tr-lost', 2025, 'single', ?)",
      args: [lost],
    });

    const log = [];
    const pass = await migrateAtRest(db, await getKeyring(db, { key: KEY }), { log: (line) => log.push(String(line)) });
    assert.equal(pass.errors.length, 1, "the row is reported, not skipped");
    assert.equal(pass.plaintextFailures ?? 0, 0, "an unreadable row is not a plaintext failure");
    const row = (await db.execute("SELECT data FROM tax_returns WHERE id = 'tr-lost'")).rows[0];
    assert.equal(row.data, lost, "the row is byte-identical: never overwritten, never deleted");
    assert.match(
      String(await metaValue(db, "at_rest_v2_done")),
      /^crowtax:v2:/,
      "the marker is set: a record nothing opens does not hold it back",
    );
    assert.equal(log.filter((line) => /at-rest migration/.test(line)).length, 0, "no migration line: nothing was sealed");
    const counted = log.filter((line) => /could not be opened with the current keys/.test(line));
    assert.equal(counted.length, 1, `one line carries the count: ${JSON.stringify(log)}`);
    assert.match(counted[0], /\b1\b/);
  });

  it("test_pdf_output_encrypted_at_rest", async (t) => {
    const pdfWriters = await loadPdf();
    if (!pdfWriters) return t.skip("pdf-lib is not installed here");
    const { generateSummary, fillForms } = pdfWriters;
    const raw = mk({ wages: 60000 });
    const result = calc(raw);
    // The summary writer hands the bytes to the sink and touches no folder.
    const sinkDir = join(ROOT, "sink-output");
    const summary = [];
    const reported = await generateSummary(result, raw, sinkDir, {
      write: async (name, bytes) => { summary.push({ name, bytes }); return name; },
    });
    assert.equal(summary.length, 1);
    assert.equal(summary[0].bytes.subarray(0, 4).toString(), "%PDF");
    assert.equal(existsSync(sinkDir) ? readdirSync(sinkDir).length : 0, 0, "a sink writes nothing to the folder");
    assert.ok(reported, "the summary reports the identifier write returned");

    const formsDir = join(ROOT, "forms-output");
    const filled = [];
    const reportedForms = await fillForms(result, raw, formsDir, {
      write: async (name, bytes) => { filled.push({ name, bytes }); return name; },
    });
    assert.ok(Array.isArray(reportedForms));
    for (const f of filled) assert.equal(f.bytes.subarray(0, 4).toString(), "%PDF");
    assert.equal(existsSync(formsDir) ? readdirSync(formsDir).length : 0, 0, "a sink writes nothing to the folder");

    // The store: plain bytes never reach the disk; reading decrypts in memory.
    const pdf = Buffer.from("%PDF-1.4\n% synthetic summary\n%%EOF\n");
    const dir = join(ROOT, "store-output");
    const path = await writeEncryptedOutput({ dir, returnId: "tr-store", name: "tax-summary-2025", bytes: pdf, key: KEY });
    assert.ok(existsSync(path));
    const stored = readFileSync(path);
    assert.equal(stored.subarray(0, 11).toString(), "CROWTAXDOC1");
    assert.equal(isEncryptedDocument(stored), true);
    assert.equal(stored.includes(Buffer.from("%PDF")), false);

    const back = await readOutput({ dir, returnId: "tr-store", name: "tax-summary-2025", keys: [KEY] });
    assert.equal(back.subarray(0, 4).toString(), "%PDF");
    await assert.rejects(
      async () => readOutput({ dir, returnId: "tr-store", name: "tax-summary-2025", keys: [WRONG] }),
      /different tax key/,
    );

    // A name or an id that would leave the return's own folder is refused.
    await assert.rejects(async () => writeEncryptedOutput({ dir, returnId: "tr-store", name: "../escape", bytes: pdf, key: KEY }));
    await assert.rejects(async () => writeEncryptedOutput({ dir, returnId: "tr/../other", name: "ok", bytes: pdf, key: KEY }));
    await assert.rejects(async () => readOutput({ dir, returnId: "tr-store", name: "..", keys: [KEY] }));
    assert.equal(existsSync(join(dir, "escape.enc")), false);
    assert.equal(existsSync(join(dir, "other")), false);
    assert.equal(existsSync(join(dir, "tr-store", "escape.enc")), false);

    assert.deepEqual(await listOutputs(dir, "tr-store"), ["tax-summary-2025"], "names carry no .enc suffix");
    await deleteOutputs(dir, "tr-store");
    assert.deepEqual(await listOutputs(dir, "tr-store"), []);

    // The folder the PDF tools report into is under the instance home.
    assert.equal(taxOutputDir({ CROW_HOME: "/srv/sample-home" }), join("/srv/sample-home", "tax-output"));
  });

  it("test_kdf_once_per_process", async () => {
    const db = await freshDb("kdf");
    const unique = "test-key-kdf-eeeeeeeeeeeeeeee";
    const before = kdfDerivationCount();

    const first = await getKeyring(db, { key: unique });
    assert.ok(kdfDerivationCount() - before <= 1, `one derivation at most (got ${kdfDerivationCount() - before})`);

    const sealed = Array.from({ length: 30 }, (_, i) => first.seal(`value-${i}`, aadFor("tax_returns", "data", "tr-kdf")));
    for (const value of sealed) first.open(value, { aad: aadFor("tax_returns", "data", "tr-kdf") });
    assert.ok(kdfDerivationCount() - before <= 1, "sealing and opening reuse the derived key");

    const second = await getKeyring(db, { key: unique });
    for (const value of sealed) {
      assert.equal(
        second.open(value, { aad: aadFor("tax_returns", "data", "tr-kdf") }).plain,
        first.open(value, { aad: aadFor("tax_returns", "data", "tr-kdf") }).plain,
      );
    }
    assert.ok(kdfDerivationCount() - before <= 1, "a second keyring with the same salt and passphrase derives nothing new");

    const salt = (await db.execute("SELECT value FROM tax_meta WHERE key = 'kdf_salt'")).rows[0].value;
    assert.match(salt, /^[0-9a-f]{32}$/);
    const withPrevious = await getKeyring(db, { key: unique, previous: PREV });
    assert.ok(kdfDerivationCount() - before <= 2, "the previous passphrase is derived once");
    assert.equal(await metaValue(db, "kdf_salt"), salt, "a second getKeyring reuses the stored salt");
    assert.ok(withPrevious);
  });

  it("test_index_hmac_stable_across_rotation", async () => {
    const db = await freshDb("hmac");
    const oldRing = await getKeyring(db, { key: PREV });
    const first = oldRing.hmac("abc");
    assert.match(first, /^[0-9a-f]{64}$/);
    assert.equal(oldRing.hmac("abc"), first, "deterministic");
    assert.notEqual(oldRing.hmac("abd"), first);

    const sealedIndexKey = (await db.execute("SELECT value FROM tax_meta WHERE key = 'index_key'")).rows[0].value;
    assert.ok(sealedIndexKey.startsWith(V2_PREFIX), "index_key is sealed, not the bare hex");
    const indexAad = aadFor("tax_meta", "index_key", "index_key");
    const indexHex = oldRing.open(sealedIndexKey, { aad: indexAad }).plain;
    assert.match(indexHex, /^[0-9a-f]{64}$/);
    assert.notEqual(sealedIndexKey, indexHex);

    const rotating = await getKeyring(db, { key: KEY, previous: PREV });
    const pass = await migrateAtRest(db, rotating, { log: () => {} });
    assert.deepEqual(pass.errors, []);

    const fresh = await getKeyring(db, { key: KEY });
    assert.equal(fresh.hmac("abc"), first, "the index key survives a passphrase rotation");
    const resealedIndexKey = (await db.execute("SELECT value FROM tax_meta WHERE key = 'index_key'")).rows[0].value;
    assert.ok(resealedIndexKey.startsWith(V2_PREFIX));
    assert.equal(fresh.open(resealedIndexKey, { aad: indexAad }).plain, indexHex, "the same index key, re-sealed under the new passphrase");
    assert.throws(
      () => fresh.open(sealedIndexKey, { aad: indexAad }),
      (err) => err instanceof TaxKeyError,
      "the old seal no longer opens without the previous key",
    );

    // A keyring without an index key has nothing to hmac with.
    assert.throws(() => createKeyring({ salt: Buffer.alloc(16), key: KEY }).hmac("abc"));
  });

  it("test_rotation_covers_every_table", async () => {
    const db = await freshDb("rotate");
    const outDir = join(ROOT, "rotate-output");
    const oldRing = await getKeyring(db, { key: PREV });

    await db.execute({
      sql: "INSERT INTO tax_returns (id, tax_year, filing_status, data, result) VALUES ('tr-rotate', 2025, 'single', ?, ?)",
      args: [
        oldRing.seal(JSON.stringify({ taxYear: 2025 }), aadFor("tax_returns", "data", "tr-rotate")),
        oldRing.seal(JSON.stringify({ totalTax: 42 }), aadFor("tax_returns", "result", "tr-rotate")),
      ],
    });
    await db.execute({
      sql: "INSERT INTO tax_documents (id, filename, doc_type, file_path, status, extracted_data) VALUES (102, 'w2.pdf', 'w2', 'w2.pdf.enc', 'confirmed', ?)",
      args: [oldRing.seal(JSON.stringify({ employer: "Sample Employer", wages: 30000 }), aadFor("tax_documents", "extracted_data", 102))],
    });
    const pdf = Buffer.from("%PDF-1.4\n% synthetic summary\n%%EOF\n");
    await writeEncryptedOutput({ dir: outDir, returnId: "tr-rotate", name: "tax-summary-2025", bytes: pdf, key: PREV });

    const rotating = await getKeyring(db, { key: KEY, previous: PREV });
    const pass = await migrateAtRest(db, rotating, { log: () => {}, outputDir: outDir });
    assert.deepEqual(pass.errors, []);
    assert.equal(pass.outputsRotated, 1);

    // Only the new passphrase now.
    const only = await getKeyring(db, { key: KEY });
    const row = (await db.execute("SELECT data, result FROM tax_returns WHERE id = 'tr-rotate'")).rows[0];
    assert.equal(only.open(row.data, { aad: aadFor("tax_returns", "data", "tr-rotate") }).usedPrevious, false);
    assert.deepEqual(JSON.parse(only.open(row.data, { aad: aadFor("tax_returns", "data", "tr-rotate") }).plain), { taxYear: 2025 });
    assert.deepEqual(JSON.parse(only.open(row.result, { aad: aadFor("tax_returns", "result", "tr-rotate") }).plain), { totalTax: 42 });
    const doc = (await db.execute("SELECT id, extracted_data FROM tax_documents WHERE id = 102")).rows[0];
    const docAad = aadFor("tax_documents", "extracted_data", doc.id);
    assert.equal(only.open(doc.extracted_data, { aad: docAad }).usedPrevious, false);
    assert.equal(JSON.parse(only.open(doc.extracted_data, { aad: docAad }).plain).employer, "Sample Employer");

    const stored = await readOutput({ dir: outDir, returnId: "tr-rotate", name: "tax-summary-2025", keys: [KEY] });
    assert.equal(stored.subarray(0, 4).toString(), "%PDF");
  });

  it("test_example_key_refused", async () => {
    // The example passphrase that was once published with this bundle.
    const EXAMPLE = "change-this-to-a-strong-passphrase";
    assert.equal(isExampleKey(EXAMPLE), true);

    const ring = createKeyring({ salt: Buffer.alloc(16, 3), key: EXAMPLE });
    assert.throws(() => ring.seal('{"a":1}', "tax_returns.data:tr-example"), /example value/);

    // A record an older release saved with it still opens with the one-time pass's
    // permission: decrypt() has not changed.
    const earlier = legacySeal('{"a":1}', EXAMPLE);
    assert.equal(decrypt(earlier, EXAMPLE), '{"a":1}');
    const opened = ring.open(earlier, { allowLegacy: true, aad: "tax_returns.data:tr-example" });
    assert.equal(opened.format, "legacy");
    assert.equal(opened.plain, '{"a":1}');
    assert.throws(() => ring.open(earlier, { aad: "tax_returns.data:tr-example" }), /older format/i);
  });

  it("test_seal_json_roundtrip", async () => {
    const db = await freshDb("sealjson");
    const keyring = await getKeyring(db, { key: KEY });
    const aad = aadFor("tax_returns", "data", "tr-sealjson");
    assert.equal(await sealJson(keyring, null, aad), null);
    assert.equal(await openJson(keyring, null, aad), null);
    const sealed = await sealJson(keyring, { totalTax: 987, agi: 60000 }, aad);
    assert.ok(sealed.startsWith(V2_PREFIX));
    assert.deepEqual(await openJson(keyring, sealed, aad), { totalTax: 987, agi: 60000 });
  });

  // --- the marker, the old plain forms, associated data, cost, warnings, the sink ---

  it("test_marker_set_despite_lost_key_row", async () => {
    const db = await freshDb("marker-lost");
    const keyring = await getKeyring(db, { key: KEY });

    // One record sealed with a key that is not in this database's keyring at all.
    const lostRing = createKeyring({ salt: randomBytes(16), key: LOST });
    const lost = lostRing.seal(
      JSON.stringify({ taxYear: 2025, note: "sealed elsewhere" }),
      aadFor("tax_returns", "data", "tr-lost-v2"),
    );
    await db.execute({
      sql: "INSERT INTO tax_returns (id, tax_year, filing_status, data) VALUES ('tr-lost-v2', 2025, 'single', ?)",
      args: [lost],
    });
    // And one row an older release left as plain JSON, next to a sealed data column.
    await db.execute({
      sql: "INSERT INTO tax_returns (id, tax_year, filing_status, data, result) VALUES ('tr-plain', 2025, 'single', ?, ?)",
      args: [
        await sealJson(keyring, { taxYear: 2025 }, aadFor("tax_returns", "data", "tr-plain")),
        JSON.stringify({ totalTax: 4321 }),
      ],
    });

    const log = [];
    const pass = await migrateAtRest(db, keyring, { log: (line) => log.push(String(line)) });

    assert.equal(pass.errors.length, 1, `one unreadable record: ${JSON.stringify(pass.errors)}`);
    assert.match(pass.errors[0], /tr-lost-v2/);
    assert.equal(pass.plaintextFailures ?? 0, 0, "an unreadable record is not a plaintext failure");
    assert.ok(pass.sealed >= 1, "the plaintext result was sealed");

    assert.match(
      String(await metaValue(db, "at_rest_v2_done")),
      /^crowtax:v2:/,
      "the marker is set: only a plaintext failure holds it back",
    );

    const plainRow = (await db.execute("SELECT result FROM tax_returns WHERE id = 'tr-plain'")).rows[0];
    assert.ok(plainRow.result.startsWith(V2_PREFIX), "the plaintext row is sealed");
    assert.deepEqual(
      await openJson(keyring, plainRow.result, aadFor("tax_returns", "result", "tr-plain")),
      { totalTax: 4321 },
    );

    const lostRow = (await db.execute("SELECT data FROM tax_returns WHERE id = 'tr-lost-v2'")).rows[0];
    assert.equal(lostRow.data, lost, "the record nothing opens is byte-identical");

    const counted = log.filter((line) => /could not be opened with the current keys/.test(line));
    assert.equal(counted.length, 1, `one line carries the count: ${JSON.stringify(log)}`);
    assert.match(counted[0], /\b1\b/);
    for (const line of log) assert.equal(line.includes("tr-lost-v2"), false, "no record is named in the log");

    // After the marker a plaintext value is an error again.
    const after = await getKeyring(db, { key: KEY });
    assert.equal(after.legacyPlaintextAllowed, false);
    await assert.rejects(
      async () => openJson(after, JSON.stringify({ totalTax: 1 }), aadFor("tax_returns", "result", "tr-plain")),
      /not encrypted/,
    );
  });

  it("test_marker_not_set_when_plaintext_row_fails", async () => {
    const db = await freshDb("marker-plainfail");
    const keyring = await getKeyring(db, { key: KEY });
    const plain = JSON.stringify({ totalTax: 99 });
    await db.execute({
      sql: "INSERT INTO tax_returns (id, tax_year, filing_status, data, result) VALUES ('tr-fail', 2025, 'single', ?, ?)",
      args: [
        await sealJson(keyring, { taxYear: 2025 }, aadFor("tax_returns", "data", "tr-fail")),
        plain,
      ],
    });

    // The write that would seal the plaintext row fails (a locked or read-only database).
    const failingWrites = {
      execute: async (q) => {
        const sql = typeof q === "string" ? q : q?.sql ?? "";
        if (/^UPDATE tax_returns SET result = /.test(sql)) throw new Error("synthetic write failure");
        return db.execute(q);
      },
    };

    const log = [];
    const pass = await migrateAtRest(failingWrites, keyring, { log: (line) => log.push(String(line)) });

    assert.ok(pass.plaintextFailures >= 1, `a plaintext row that could not be sealed is counted: ${JSON.stringify(pass)}`);
    assert.ok(pass.errors.length >= 1, "it is reported in errors as well");
    assert.equal(await metaValue(db, "at_rest_v2_done"), null, "the marker waits for the plaintext row");
    const row = (await db.execute("SELECT result FROM tax_returns WHERE id = 'tr-fail'")).rows[0];
    assert.equal(row.result, plain, "the value it could not seal stays as it was");
  });

  it("test_old_pdfs_deleted_count_only", async () => {
    const db = await freshDb("legacy-pdfs");
    const dir = join(ROOT, "legacy-pdf-output");
    mkdirSync(join(dir, "sub"), { recursive: true });
    for (const name of ["a.pdf", "B.PDF", "notes.txt", join("sub", "c.pdf")]) {
      writeFileSync(join(dir, name), "%PDF-1.4\n% synthetic form\n%%EOF\n");
    }

    const keyring = await getKeyring(db, { key: KEY });
    const log = [];
    const first = await migrateAtRest(db, keyring, { log: (line) => log.push(String(line)), legacyPdfDirs: [dir] });
    assert.equal(first.oldPdfsDeleted, 2, "both plain forms go, whatever the case of the suffix");
    assert.deepEqual(readdirSync(dir).sort(), ["notes.txt", "sub"], "only the plain forms are removed");
    assert.equal(existsSync(join(dir, "sub", "c.pdf")), true, "a subfolder is never walked");

    const removal = log.find((line) => /removed/i.test(line));
    assert.ok(removal, `the pass logs the count: ${JSON.stringify(log)}`);
    assert.match(removal, /\b2\b/);
    for (const line of log) {
      for (const name of ["a.pdf", "B.PDF", "notes.txt", "c.pdf"]) {
        assert.equal(line.includes(name), false, `no file is named: ${line}`);
      }
    }

    const second = await migrateAtRest(db, keyring, { log: () => {}, legacyPdfDirs: [dir] });
    assert.equal(second.oldPdfsDeleted, 0, "a second start finds nothing to remove");

    const missing = await migrateAtRest(db, keyring, { log: () => {}, legacyPdfDirs: [join(ROOT, "no-such-pdf-dir")] });
    assert.equal(missing.oldPdfsDeleted, 0, "a folder that is not there is fine");
  });

  it("test_symlinked_old_pdf_folder_is_skipped", async () => {
    const db = await freshDb("legacy-pdfs-symlink");
    const keyring = await getKeyring(db, { key: KEY });

    // A folder that is itself a symlink is skipped whole: the folder it points at
    // keeps every file.
    const realDir = join(ROOT, "real-legacy-pdf-dir");
    mkdirSync(realDir, { recursive: true });
    writeFileSync(join(realDir, "old.pdf"), "%PDF-1.4\n% synthetic form\n%%EOF\n");
    const linkedDir = join(ROOT, "linked-legacy-pdf-dir");
    symlinkSync(realDir, linkedDir, "dir");

    const viaLink = await migrateAtRest(db, keyring, { log: () => {}, legacyPdfDirs: [linkedDir] });
    assert.equal(viaLink.oldPdfsDeleted, 0, "a folder reached through a symlink is skipped");
    assert.equal(existsSync(join(realDir, "old.pdf")), true, "nothing inside it is removed");
    assert.deepEqual(readdirSync(realDir), ["old.pdf"]);

    // A real folder whose entry link.pdf is a symlink to a file elsewhere: only the
    // regular file goes, the link and its target stay.
    const mixedDir = join(ROOT, "mixed-legacy-pdf-dir");
    mkdirSync(mixedDir, { recursive: true });
    writeFileSync(join(mixedDir, "real.pdf"), "%PDF-1.4\n% synthetic form\n%%EOF\n");
    const outsideDir = join(ROOT, "outside-pdf-dir");
    mkdirSync(outsideDir, { recursive: true });
    const outsideFile = join(outsideDir, "outside.pdf");
    writeFileSync(outsideFile, "%PDF-1.4\n% synthetic form\n%%EOF\n");
    symlinkSync(outsideFile, join(mixedDir, "link.pdf"));

    const mixed = await migrateAtRest(db, keyring, { log: () => {}, legacyPdfDirs: [mixedDir] });
    assert.equal(mixed.oldPdfsDeleted, 1, "only the regular file is removed");
    assert.equal(existsSync(join(mixedDir, "real.pdf")), false);
    assert.equal(existsSync(join(mixedDir, "link.pdf")), true, "the symlink stays where it is");
    assert.equal(existsSync(outsideFile), true, "and the file it points at is untouched");
  });

  it("test_legacy_pdf_dir_env_is_not_honoured", async () => {
    const db = await freshDb("legacy-pdfs-env");
    const dir = join(ROOT, "env-legacy-pdf-dir");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "x.pdf"), "%PDF-1.4\n% synthetic form\n%%EOF\n");
    process.env.CROW_TAX_LEGACY_PDF_DIR = dir;
    try {
      const pass = await migrateAtRest(db, await getKeyring(db, { key: KEY }), { log: () => {} });
      assert.equal(pass.oldPdfsDeleted, 0);
      assert.equal(existsSync(join(dir, "x.pdf")), true, "production code never reads the variable");
    } finally {
      delete process.env.CROW_TAX_LEGACY_PDF_DIR;
    }
  });

  it("test_associated_data_binding", async () => {
    const db = await freshDb("aad");
    const keyring = await getKeyring(db, { key: KEY });
    const aad = aadFor("tax_returns", "data", "r1");
    assert.equal(aad, "tax_returns.data:r1");

    const sealed = keyring.seal(JSON.stringify({ taxYear: 2025 }), aad);
    assert.ok(sealed.startsWith(V2_PREFIX));
    assert.deepEqual(await openJson(keyring, sealed, aad), { taxYear: 2025 });

    // The same bytes under another label are not this record: another row, another column.
    assert.throws(() => keyring.open(sealed, { aad: aadFor("tax_returns", "data", "r2") }), /damaged/i);
    assert.throws(() => keyring.open(sealed, { aad: aadFor("tax_returns", "result", "r1") }), /damaged/i);
    await assert.rejects(async () => openJson(keyring, sealed, aadFor("tax_returns", "data", "r2")), /damaged/i);

    // The label is required, on the way in and on the way out.
    assert.throws(() => keyring.seal('{"a":1}'), /associated-data label is required/i);
    assert.throws(() => keyring.seal('{"a":1}', ""), /associated-data label is required/i);
    assert.throws(() => keyring.open(sealed), /associated-data label is required/i);
    await assert.rejects(async () => openJson(keyring, sealed), /associated-data label is required/i);

    // A value an older release wrote carries no label: the one-time pass opens it, and nothing
    // else does.
    const legacy = encrypt(JSON.stringify({ taxYear: 2024 }), KEY);
    assert.equal(keyring.open(legacy, { allowLegacy: true, aad }).format, "legacy");
    assert.throws(() => keyring.open(legacy, { aad }), /older format/i);
    assert.equal(keyring.open(JSON.stringify({ taxYear: 2024 }), { allowPlaintext: true, aad }).format, "plaintext");

    // A result column filled with another row's data (raw SQL) is damage, not a figure.
    const dataA = await sealJson(keyring, { taxYear: 2025, note: "row a" }, aadFor("tax_returns", "data", "tr-a"));
    await db.execute({
      sql: "INSERT INTO tax_returns (id, tax_year, filing_status, data) VALUES ('tr-a', 2025, 'single', ?)",
      args: [dataA],
    });
    await db.execute({
      sql: `INSERT INTO tax_returns (id, tax_year, filing_status, data, result)
            VALUES ('tr-b', 2025, 'single', ?, (SELECT data FROM tax_returns WHERE id = 'tr-a'))`,
      args: [await sealJson(keyring, { taxYear: 2025 }, aadFor("tax_returns", "data", "tr-b"))],
    });
    const copied = (await db.execute("SELECT result FROM tax_returns WHERE id = 'tr-b'")).rows[0].result;
    assert.equal(copied, dataA, "the row really carries the other row's bytes");
    await assert.rejects(
      async () => openJson(keyring, copied, aadFor("tax_returns", "result", "tr-b")),
      /damaged/i,
      "a value moved to another row or column is damaged, never a figure",
    );
  });

  it("test_v2_kdf_iterations", () => {
    assert.equal(cryptoModule.V2_KDF_ITERATIONS, 600000, "the current format's cost");

    const salt = Buffer.alloc(16, 11);
    const aad = "tax_returns.data:tr-independent";
    const value = JSON.stringify({ totalTax: 123 });
    const sealed = createKeyring({ salt, key: KEY }).seal(value, aad);
    assert.ok(sealed.startsWith(V2_PREFIX));

    // Packed bytes: keyId(8) + iv(12) + tag(16) + ciphertext.
    const packed = Buffer.from(sealed.slice(V2_PREFIX.length), "base64");
    const keyId = packed.subarray(0, 8);
    const iv = packed.subarray(8, 20);
    const tag = packed.subarray(20, 36);
    const ciphertext = packed.subarray(36);
    assert.equal(keyId.length, 8);
    assert.equal(iv.length, 12);
    assert.ok(packed.length > 8 + 12 + 16, "a short record would be a damaged one");
    assert.ok(ciphertext.length > 0);

    // Opened here with node crypto alone, at the published cost.
    const decipher = createDecipheriv("aes-256-gcm", pbkdf2Sync(KEY, salt, 600000, 32, "sha256"), iv);
    decipher.setAAD(Buffer.from(aad, "utf8"));
    decipher.setAuthTag(tag);
    assert.equal(Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8"), value);

    // The older format's cost (100000) does not open it.
    const cheap = createDecipheriv("aes-256-gcm", pbkdf2Sync(KEY, salt, 100000, 32, "sha256"), iv);
    cheap.setAAD(Buffer.from(aad, "utf8"));
    cheap.setAuthTag(tag);
    assert.throws(() => Buffer.concat([cheap.update(ciphertext), cheap.final()]));

    // encrypt()/decrypt() keep the older format at its 100000 cost and still agree.
    const legacyValue = JSON.stringify({ totalTax: 456 });
    const legacy = encrypt(legacyValue, KEY);
    assert.equal(decrypt(legacy, KEY), legacyValue);
    const packedLegacy = Buffer.from(legacy, "base64");
    const legacyDecipher = createDecipheriv(
      "aes-256-gcm",
      pbkdf2Sync(KEY, packedLegacy.subarray(0, 16), 100000, 32, "sha256"),
      packedLegacy.subarray(16, 28),
    );
    legacyDecipher.setAuthTag(packedLegacy.subarray(28, 44));
    assert.equal(
      Buffer.concat([legacyDecipher.update(packedLegacy.subarray(44)), legacyDecipher.final()]).toString("utf8"),
      legacyValue,
      "the legacy format is salt(16) + iv(12) + tag(16) + ciphertext at 100000 iterations",
    );
  });

  it("test_warnings_sealed", async () => {
    const db = await freshDb("warnings");
    const keyring = await getKeyring(db, { key: KEY });
    const confidence = JSON.stringify({ employer: 0.42 });

    // A plain JSON array an older release left in the column, and one it sealed in its
    // per-record format.
    await db.execute({
      sql: `INSERT INTO tax_documents (id, filename, doc_type, file_path, status, warnings, confidence)
            VALUES (201, 'plain-w2.pdf', 'w2', 'plain-w2.pdf.enc', 'ingested', ?, ?)`,
      args: ['["low confidence"]', confidence],
    });
    await db.execute({
      sql: `INSERT INTO tax_documents (id, filename, doc_type, file_path, status, warnings, confidence)
            VALUES (202, 'old-w2.pdf', 'w2', 'old-w2.pdf.enc', 'ingested', ?, ?)`,
      args: [encrypt('["not sure about box 12"]', KEY), confidence],
    });

    const pass = await migrateAtRest(db, keyring, { log: () => {} });
    assert.deepEqual(pass.errors, []);
    assert.ok(pass.sealed >= 1, "the plaintext warnings were sealed");
    assert.ok(pass.upgraded >= 1, "the older sealed warnings were upgraded");

    const rows = (await db.execute("SELECT id, warnings, confidence FROM tax_documents ORDER BY id")).rows;
    for (const row of rows) {
      assert.ok(String(row.warnings).startsWith(V2_PREFIX), `warnings of ${row.id} is sealed`);
      assert.equal(String(row.warnings).includes("low confidence"), false);
      assert.equal(row.confidence, confidence, "confidence stays plaintext");
    }
    assert.deepEqual(await openJson(keyring, rows[0].warnings, aadFor("tax_documents", "warnings", rows[0].id)), ["low confidence"]);
    assert.deepEqual(await openJson(keyring, rows[1].warnings, aadFor("tax_documents", "warnings", rows[1].id)), ["not sure about box 12"]);
  });

  it("test_generators_require_sink", async (t) => {
    const pdfWriters = await loadPdf();
    if (!pdfWriters) return t.skip("pdf-lib is not installed here");
    const { generateSummary, fillForms } = pdfWriters;
    const raw = mk({ wages: 60000 });
    const result = calc(raw);
    const dir = join(ROOT, "no-sink-output");

    await assert.rejects(
      async () => generateSummary(result, raw, dir),
      /encrypted write sink is required/,
      "the summary writer never falls back to a plain file",
    );
    await assert.rejects(
      async () => fillForms(result, raw, dir),
      /encrypted write sink is required/,
      "the form filler never falls back to a plain file",
    );
    assert.equal(existsSync(dir), false, "a call with no sink creates no folder");
  });
});