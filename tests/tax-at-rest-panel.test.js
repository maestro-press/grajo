/**
 * Crow Tax — the panel keeps the stored figures sealed and decrypts only in memory.
 *
 * The documents column, the returns summary and the generated forms are opened
 * with the bundle key on the way to the browser; the download route hands bytes
 * back without ever writing a plain file.
 *
 * Scratch CROW_HOME / CROW_DATA_DIR; no docker, no network.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { rmScratch } from "./helpers/safe-rm.js";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Synthetic values only.
const KEY = "test-key-aaaaaaaaaaaaaaaa";
const WRONG = "test-key-wrong-cccccccccc";

const TMP_HOME = mkdtempSync(join(tmpdir(), "crow-taxatrest-home-"));
process.env.CROW_HOME = TMP_HOME;
// The folder migrateAtRest sweeps for plain forms an earlier release wrote: the panel
// router runs that pass at mount, so a scratch folder here keeps it out of the worktree.
const TMP_LEGACY_PDF = mkdtempSync(join(tmpdir(), "crow-taxatrest-legacy-pdf-"));
const TMP_DATA = mkdtempSync(join(tmpdir(), "crow-taxatrest-data-"));
process.env.CROW_DATA_DIR = TMP_DATA;
process.env.CROW_DISABLE_HEALTH_MONITOR = "1";
process.env.CROW_DISABLE_INSTANCE_SYNC = "1";
process.env.CROW_DISABLE_NOSTR = "1";
process.env.CROW_TAX_ENCRYPTION_KEY = KEY;
delete process.env.CROW_TAX_ENCRYPTION_KEY_PREVIOUS;
execFileSync(process.execPath, ["scripts/init-db.js"], { env: process.env, stdio: "pipe" });
after(() => { for (const d of [TMP_HOME, TMP_DATA, TMP_LEGACY_PDF]) rmScratch(d); });
const PDF = Buffer.from("%PDF-1.4\n% synthetic 1099 for a sample payer\n%%EOF\n");

const { createDbClient } = await import("../servers/db.js");
const { initTaxTables } = await import("../bundles/tax/server/init-tables.js");
const { V2_PREFIX } = await import("../bundles/tax/server/crypto.js");
const {
  aadFor,
  getKeyring,
  sealJson,
  taxOutputDir,
  writeEncryptedOutput,
} = await import("../bundles/tax/server/at-rest.js");

const db = createDbClient();
after(() => { try { db.close(); } catch { /* already closed */ } });
await initTaxTables(db);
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
  ingested_at TEXT
)`);

// The panel router, mounted the way the gateway mounts it.
const { default: taxRouter } = await import("../bundles/tax/panel/routes.js");
const app = express();
app.use(express.json());
app.use((req, res, next) => { res.redirectAfterPost = (url) => res.redirect(303, url); next(); });
app.use(taxRouter((req, res, next) => next()));
const panel = await new Promise((resolve) => {
  const s = app.listen(0, "127.0.0.1", () => resolve(s));
});
const BASE = `http://127.0.0.1:${panel.address().port}`;
after(() => panel.close());

function filesUnder(dir) {
  let out = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    out = statSync(path).isDirectory() ? out.concat(filesUnder(path)) : out.concat(path);
  }
  return out;
}

function plainPdfFiles() {
  const found = [];
  for (const root of [TMP_HOME, TMP_DATA]) {
    for (const path of filesUnder(root)) {
      if (readFileSync(path).includes(Buffer.from("%PDF"))) found.push(path);
    }
  }
  return found;
}

async function insertReturn(id, payload) {
  const keyring = await getKeyring(db, { key: KEY });
  const data = { taxYear: 2025, filingStatus: "single", taxpayer: { name: "A Sample", ssn: "000000000" } };
  const sealedData = await sealJson(keyring, data, aadFor("tax_returns", "data", id));
  // The result carries the digest of the sealed data it was worked out from, inside its own seal.
  const dataHash = createHash("sha256").update(sealedData, "utf8").digest("hex");
  const toStore = { ...payload, dataHash };
  await db.execute({
    sql: "INSERT OR REPLACE INTO tax_returns (id, tax_year, filing_status, data, result, status) VALUES (?, 2025, 'single', ?, ?, 'calculated')",
    args: [
      id,
      sealedData,
      await sealJson(keyring, toStore, aadFor("tax_returns", "result", id)),
    ],
  });
}

test("test_extracted_data_encrypted", async () => {
  const form = new FormData();
  form.append("doc_type", "1099-int");
  form.append("document", new Blob([PDF], { type: "application/pdf" }), "my 1099.pdf");
  const uploaded = await fetch(`${BASE}/api/tax/upload`, { method: "POST", body: form });
  assert.equal(uploaded.status, 201, await uploaded.clone().text());
  const created = await uploaded.json();
  assert.ok(created.id, JSON.stringify(created));

  const corrected = { payer: "Sample Payer", interest: 1234.5, federalWithheld: 0 };
  const confirmed = await fetch(`${BASE}/api/tax/documents/${created.id}/confirm`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ corrected_data: corrected }),
  });
  assert.equal(confirmed.status, 200, await confirmed.clone().text());

  const raw = (await db.execute({
    sql: "SELECT extracted_data FROM tax_documents WHERE id = ?",
    args: [created.id],
  })).rows[0].extracted_data;
  assert.ok(raw.startsWith(V2_PREFIX), "the column holds V2 ciphertext");
  assert.equal(raw.includes("Sample Payer"), false);

  const listed = await (await fetch(`${BASE}/api/tax/documents`, { headers: { accept: "application/json" } })).json();
  const listedDoc = listed.documents.find((d) => Number(d.id) === Number(created.id));
  assert.ok(listedDoc, "the document is listed");
  assert.equal(typeof listedDoc.extracted_data, "object", "the list route hands back parsed data");
  assert.equal(listedDoc.extracted_data.payer, "Sample Payer");
  assert.equal(JSON.stringify(listed).includes(V2_PREFIX), false);

  const detail = await (await fetch(`${BASE}/api/tax/documents/${created.id}`, { headers: { accept: "application/json" } })).json();
  assert.equal(typeof detail.extracted_data, "object");
  assert.equal(detail.extracted_data.interest, 1234.5);
  assert.equal(JSON.stringify(detail).includes(V2_PREFIX), false);
});

test("test_panel_summary_opens_result", async () => {
  const payload = { taxYear: 2025, agi: 60000, result: { totalTax: 4321.5, refundOrOwed: -321.5 } };
  await insertReturn("tr-panel-summary", payload);

  const res = await fetch(`${BASE}/api/tax/returns/tr-panel-summary/summary`, { headers: { accept: "application/json" } });
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.equal(text.includes(V2_PREFIX), false, "no ciphertext in the answer");
  const body = JSON.parse(text);
  assert.equal(body.result.result.totalTax, 4321.5);
  assert.equal(body.result.agi, 60000);

  // A key that no longer opens the record answers a plain message, never ciphertext.
  process.env.CROW_TAX_ENCRYPTION_KEY = WRONG;
  try {
    const wrong = await fetch(`${BASE}/api/tax/returns/tr-panel-summary/summary`, { headers: { accept: "application/json" } });
    const wrongText = await wrong.text();
    assert.ok(wrong.status >= 400, `the panel reports a key error (${wrong.status})`);
    assert.match(wrongText, /key/i, wrongText);
    assert.equal(wrongText.includes(V2_PREFIX), false, "no ciphertext in the answer");
    assert.equal(wrongText.includes("4321.5"), false, "no figures without the key");
  } finally {
    process.env.CROW_TAX_ENCRYPTION_KEY = KEY;
  }
});

test("test_panel_pdf_download_decrypts_in_memory", async () => {
  const id = "tr-panel-pdfs";
  await insertReturn(id, { taxYear: 2025, result: { totalTax: 100 } });

  const dir = taxOutputDir();
  const path = await writeEncryptedOutput({ dir, returnId: id, name: "tax-summary-2025", bytes: PDF, key: KEY });
  assert.ok(readFileSync(path).includes(Buffer.from("%PDF")) === false);

  const listRes = await fetch(`${BASE}/api/tax/returns/${id}/pdfs`, { headers: { accept: "application/json" } });
  assert.equal(listRes.status, 200);
  const listed = await listRes.json();
  const names = Array.isArray(listed) ? listed : (listed.names || listed.pdfs || listed.files || []);
  assert.deepEqual(names, ["tax-summary-2025"], JSON.stringify(listed));

  const res = await fetch(`${BASE}/api/tax/returns/${id}/pdfs/tax-summary-2025`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") || "", /application\/pdf/);
  assert.match(res.headers.get("cache-control") || "", /no-store/);
  const bytes = Buffer.from(await res.arrayBuffer());
  assert.equal(bytes.subarray(0, 4).toString(), "%PDF");
  assert.equal(bytes.equals(PDF), true);

  assert.equal((await fetch(`${BASE}/api/tax/returns/${id}/pdfs/no-such-form`)).status, 404);
  const traversal = await fetch(`${BASE}/api/tax/returns/${id}/pdfs/..%2F..%2Fetc%2Fpasswd`);
  assert.ok(traversal.status >= 400 && traversal.status < 500, `a traversal name is refused (${traversal.status})`);
  assert.equal(Buffer.from(await traversal.arrayBuffer()).includes(Buffer.from("%PDF")), false);

  // Nothing plain was ever written for the download.
  assert.deepEqual(plainPdfFiles(), []);
});

test("test_pdf_download_nosniff_and_404", async () => {
  const id = "tr-nosniff";
  await insertReturn(id, { taxYear: 2025, result: { totalTax: 250 } });
  const dir = taxOutputDir();
  await writeEncryptedOutput({ dir, returnId: id, name: "tax-summary-2025", bytes: PDF, key: KEY });

  const res = await fetch(`${BASE}/api/tax/returns/${id}/pdfs/tax-summary-2025`);
  assert.equal(res.status, 200, await res.clone().text());
  assert.equal(res.headers.get("x-content-type-options"), "nosniff", "a download is never sniffed as another type");
  assert.match(res.headers.get("content-type") || "", /application\/pdf/);
  assert.equal(Buffer.from(await res.arrayBuffer()).subarray(0, 4).toString(), "%PDF");

  // A form stored for a return the database does not know: both routes answer 404, even
  // though the bytes are on disk.
  const ghost = "tr-no-such-return";
  await writeEncryptedOutput({ dir, returnId: ghost, name: "tax-summary-2025", bytes: PDF, key: KEY });

  const list = await fetch(`${BASE}/api/tax/returns/${ghost}/pdfs`, { headers: { accept: "application/json" } });
  assert.equal(list.status, 404, await list.clone().text());
  assert.deepEqual(await list.json(), { error: "Not found" });

  const one = await fetch(`${BASE}/api/tax/returns/${ghost}/pdfs/tax-summary-2025`, { headers: { accept: "application/json" } });
  assert.equal(one.status, 404, await one.clone().text());
  assert.deepEqual(await one.json(), { error: "Not found" });

  // Neither answer wrote a plain file.
  assert.deepEqual(plainPdfFiles(), []);
});

test("test_panel_shows_sealed_warnings", async () => {
  const form = new FormData();
  form.append("doc_type", "1099-int");
  form.append("document", new Blob([PDF], { type: "application/pdf" }), "unreadable 1099.pdf");
  const uploaded = await fetch(`${BASE}/api/tax/upload`, { method: "POST", body: form });
  assert.equal(uploaded.status, 201, await uploaded.clone().text());
  const created = await uploaded.json();
  assert.ok(created.id, JSON.stringify(created));

  // The upload could not read the document, so the error path wrote the warnings. The
  // column is sealed like every other figure; the browser still gets the readable list.
  const raw = (await db.execute({
    sql: "SELECT status, warnings FROM tax_documents WHERE id = ?",
    args: [created.id],
  })).rows[0];
  assert.equal(raw.status, "error", "the upload took the error path");
  assert.ok(String(raw.warnings).startsWith(V2_PREFIX), `warnings is sealed: ${raw.warnings}`);
  assert.equal(String(raw.warnings).includes("extraction"), false, "no plain warning text in the column");

  const listed = await (await fetch(`${BASE}/api/tax/documents`, { headers: { accept: "application/json" } })).json();
  const listedDoc = listed.documents.find((d) => Number(d.id) === Number(created.id));
  assert.ok(listedDoc, "the document is listed");
  assert.ok(Array.isArray(listedDoc.warnings), `the list route opens the warnings array: ${JSON.stringify(listedDoc.warnings)}`);
  assert.ok(listedDoc.warnings.length >= 1, JSON.stringify(listedDoc.warnings));
  for (const warning of listedDoc.warnings) assert.equal(typeof warning, "string");
  assert.equal(JSON.stringify(listed).includes(V2_PREFIX), false, "no ciphertext in the list");

  const detail = await (await fetch(`${BASE}/api/tax/documents/${created.id}`, { headers: { accept: "application/json" } })).json();
  assert.ok(Array.isArray(detail.warnings), `the detail route opens the warnings array: ${JSON.stringify(detail.warnings)}`);
  assert.ok(detail.warnings.length >= 1, JSON.stringify(detail.warnings));
  for (const warning of detail.warnings) assert.equal(typeof warning, "string");
  assert.equal(JSON.stringify(detail).includes(V2_PREFIX), false, "no ciphertext in the detail");
});