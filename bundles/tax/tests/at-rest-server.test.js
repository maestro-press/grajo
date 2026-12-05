#!/usr/bin/env node

/**
 * Crow Tax — the MCP tool paths read and write sealed records.
 *
 * Every return and document is stored sealed with the bundle key: the tools
 * open it on the way in and seal it on the way out, a wrong key answers a plain
 * error instead of throwing, and the generated PDFs live in the encrypted store
 * under the instance home.
 *
 * Run: node --test tests/at-rest-server.test.js
 */

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createTaxServer } from "../server/server.js";
import { createDbClient } from "../server/db.js";
import { initTaxTables } from "../server/init-tables.js";
import { V2_PREFIX, createKeyring, encrypt } from "../server/crypto.js";
import {
  aadFor,
  documentMac,
  getKeyring,
  returnStatusMac,
  sealJson,
  taxOutputDir,
  writeEncryptedOutput,
  listOutputs,
} from "../server/at-rest.js";
import { mk } from "./helpers/builders.js";

// Synthetic values only.
const KEY = "test-key-aaaaaaaaaaaaaaaa";
const PREV = "test-key-old-bbbbbbbbbbbb";
const WRONG = "test-key-wrong-cccccccccc";

const ROOT = mkdtempSync(join(tmpdir(), "crow-tax-atrest-server-"));
process.env.CROW_HOME = join(ROOT, "home");
mkdirSync(process.env.CROW_HOME, { recursive: true });
// The folder migrateAtRest sweeps for plain forms an earlier release wrote: a scratch
// folder here, so a server start never looks inside the worktree's bundles/tax/pdf/output.
process.env.CROW_TAX_ENCRYPTION_KEY = KEY;
delete process.env.CROW_TAX_ENCRYPTION_KEY_PREVIOUS;

const clients = [];
after(() => {
  for (const db of clients) { try { db.close(); } catch { /* already closed */ } }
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

const PDF = Buffer.from("%PDF-1.4\n% synthetic summary\n%%EOF\n");

// The property names a registered tool accepts (the SDK stores a zod object).
function paramNames(tool) {
  const schema = tool?.inputSchema;
  if (!schema) return [];
  if (schema.shape && typeof schema.shape === "object") return Object.keys(schema.shape);
  if (typeof schema._def?.shape === "function") return Object.keys(schema._def.shape());
  return Object.keys(schema);
}

function withEnv(name, value, fn) {
  const saved = process.env[name];
  process.env[name] = value;
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      if (saved === undefined) delete process.env[name];
      else process.env[name] = saved;
    });
}

describe("Crow Tax — the tools keep records sealed", () => {
  const TMP = join(ROOT, "main");
  const DB = join(TMP, "tax.db");
  let db;
  let server;

  async function callTool(toolName, params) {
    const tool = server._registeredTools[toolName];
    if (!tool) {
      throw new Error(`Tool ${toolName} not found. Available: ${Object.keys(server._registeredTools).join(", ")}`);
    }
    return tool.handler(params, {});
  }

  async function newReturn(overrides = {}) {
    const created = await callTool("crow_tax_new_return", {
      tax_year: 2025,
      filing_status: "single",
      taxpayer_name: "A Sample",
      taxpayer_ssn: "000000000",
      ...overrides,
    });
    const match = created.content[0].text.match(/ID: (tr-\S+)/);
    assert.ok(match, created.content[0].text);
    return match[1];
  }

  async function addW2(id, wages) {
    const added = await callTool("crow_tax_add_w2", {
      return_id: id,
      employer: "Sample Employer",
      wages,
      federal_withheld: 0,
      ss_wages: wages,
      ss_tax: 0,
      medicare_wages: wages,
      medicare_tax: 0,
    });
    assert.ok(!added.isError, added.content[0].text);
  }

  async function rawRow(id) {
    return (await db.execute({ sql: "SELECT data, result FROM tax_returns WHERE id = ?", args: [id] })).rows[0];
  }

  before(async () => {
    mkdirSync(TMP, { recursive: true });
    db = createDbClient(DB);
    clients.push(db);
    await initTaxTables(db);
    await db.execute(TAX_DOCUMENTS_DDL);
    server = createTaxServer(DB);
  });

  it("test_result_column_encrypted", async () => {
    const id = await newReturn();
    await addW2(id, 60000);

    const calculated = await callTool("crow_tax_calculate", { return_id: id });
    assert.ok(!calculated.isError, calculated.content[0].text);

    const row = await rawRow(id);
    assert.ok(row.result.startsWith(V2_PREFIX), "the result column holds V2 ciphertext");
    assert.equal(row.result.includes("totalTax"), false, "no plain result key in the column");
    assert.equal(row.result.includes("{"), false, "no plain JSON in the column");
    assert.ok(row.data.startsWith(V2_PREFIX), "the data column holds V2 ciphertext");
    assert.equal(row.data.includes("Sample Employer"), false);

    // The tools still read the numbers back.
    const form = await callTool("crow_tax_get_form", { return_id: id, form: "f1040" });
    assert.ok(!form.isError, form.content[0].text);
    assert.ok(form.content[0].text.includes("60000"), "line values come from the opened result");
    assert.equal(form.content[0].text.includes(V2_PREFIX), false);
    const again = await callTool("crow_tax_calculate", { return_id: id });
    assert.ok(again.content[0].text.includes("Total tax"));
    assert.equal(again.content[0].text.includes(V2_PREFIX), false);
  });

  it("test_legacy_row_loads_and_saves_as_v2", async () => {
    // A row the older code wrote: the per-record-salt format. It is upgraded by the one-time
    // pass, which runs while its window is still open, and a save then writes the V2 format.
    const legacy = mk({ wages: 55000 });
    const legacyPath = join(ROOT, `legacy-${Date.now()}.db`);
    const legacyDb = createDbClient(legacyPath);
    clients.push(legacyDb);
    await initTaxTables(legacyDb);
    await legacyDb.execute({
      sql: "INSERT INTO tax_returns (id, tax_year, filing_status, data) VALUES ('tr-legacy', 2025, 'single', ?)",
      args: [encrypt(JSON.stringify(legacy), KEY)],
    });

    const legacyServer = createTaxServer(legacyPath);
    await legacyServer.ledgerReady;
    const callLegacy = (name, params) => legacyServer._registeredTools[name].handler(params, {});

    const calculated = await callLegacy("crow_tax_calculate", { return_id: "tr-legacy" });
    assert.ok(!calculated.isError, calculated.content[0].text);
    assert.ok(calculated.content[0].text.includes("55000"));

    const row = (await legacyDb.execute("SELECT data, result FROM tax_returns WHERE id = 'tr-legacy'")).rows[0];
    assert.ok(row.data.startsWith(V2_PREFIX), "the pass and the save write the V2 format");
    assert.ok(row.result.startsWith(V2_PREFIX));

    const keyring = await getKeyring(legacyDb, { key: KEY });
    assert.equal(JSON.parse(keyring.open(row.data, { aad: aadFor("tax_returns", "data", "tr-legacy") }).plain).w2s[0].wages, 55000);
    assert.equal(JSON.parse(keyring.open(row.result, { aad: aadFor("tax_returns", "result", "tr-legacy") }).plain).taxYear, 2025);

    // A row sealed with the passphrase now in the previous slot opens, and the save moves it
    // to the current one: while the previous passphrase is named, the older format is not
    // needed and is not read.
    const earlier = mk({ wages: 25000 });
    const salt = Buffer.from((await legacyDb.execute("SELECT value FROM tax_meta WHERE key = 'kdf_salt'")).rows[0].value, "hex");
    const earlierRing = createKeyring({ salt, key: PREV });    await legacyDb.execute({
      sql: "INSERT INTO tax_returns (id, tax_year, filing_status, data, status, status_mac) VALUES ('tr-previous', 2025, 'single', ?, 'draft', ?)",
      args: [
        earlierRing.seal(JSON.stringify(earlier), aadFor("tax_returns", "data", "tr-previous")),
        returnStatusMac(keyring, "tr-previous", "draft"),
      ],
    });
    await withEnv("CROW_TAX_ENCRYPTION_KEY_PREVIOUS", PREV, async () => {
      const res = await callLegacy("crow_tax_calculate", { return_id: "tr-previous" });
      assert.ok(!res.isError, res.content[0].text);
    });
    const moved = (await legacyDb.execute("SELECT data FROM tax_returns WHERE id = 'tr-previous'")).rows[0];
    assert.ok(moved.data.startsWith(V2_PREFIX));
    const only = await getKeyring(legacyDb, { key: KEY });
    assert.equal(only.open(moved.data, { aad: aadFor("tax_returns", "data", "tr-previous") }).usedPrevious, false, "the save re-sealed it under the current key");
    assert.equal(JSON.parse(only.open(moved.data, { aad: aadFor("tax_returns", "data", "tr-previous") }).plain).w2s[0].wages, 25000);

    // Once the window has closed, a row still in the older format is refused, not upgraded.
    const again = encrypt(JSON.stringify(mk({ wages: 15000 })), KEY);
    await legacyDb.execute({
      sql: "INSERT INTO tax_returns (id, tax_year, filing_status, data, status, status_mac) VALUES ('tr-legacy-late', 2025, 'single', ?, 'draft', ?)",
      args: [again, returnStatusMac(only, "tr-legacy-late", "draft")],
    });
    const late = await callLegacy("crow_tax_calculate", { return_id: "tr-legacy-late" });
    assert.equal(late.isError, true, late.content[0].text);
    assert.match(late.content[0].text, /older format/i);
    const untouched = (await legacyDb.execute("SELECT data FROM tax_returns WHERE id = 'tr-legacy-late'")).rows[0];
    assert.equal(untouched.data, again, "the older value is left exactly as it is");
  });

  it("test_extracted_data_encrypted", async () => {
    const keyring = await getKeyring(db, { key: KEY });
    const extracted = {
      employeeName: "C Sample",
      employeeSsn: "000000000",
      employer: "Sealed Employer",
      wages: 30000,
      federalWithheld: 0,
      ssWages: 30000,
      ssTaxWithheld: 0,
      medicareWages: 30000,
      medicareTaxWithheld: 0,
      code12: [],
    };
    await db.execute({
      sql: `INSERT INTO tax_documents (id, filename, doc_type, owner, file_path, status, extracted_data, uploaded_at)
            VALUES (900, 'sealed-w2.pdf', 'w2', 'taxpayer', 'sealed-w2.pdf.enc', 'confirmed', ?, '2025-01-05 00:00:00')`,
      args: [await sealJson(keyring, extracted, aadFor("tax_documents", "extracted_data", 900))],
    });
    // The row's own status, owner and type are sealed beside the figures.
    await db.execute({
      sql: "UPDATE tax_documents SET doc_mac = ? WHERE id = 900",
      args: [documentMac(keyring, { id: 900, status: "confirmed", owner: "taxpayer", doc_type: "w2" })],
    });

    const raw = (await db.execute("SELECT extracted_data FROM tax_documents WHERE id = 900")).rows[0].extracted_data;
    assert.ok(raw.startsWith(V2_PREFIX), "the column holds V2 ciphertext");
    assert.equal(raw.includes("Sealed Employer"), false);

    const listed = await callTool("crow_tax_get_documents", {});
    assert.ok(!listed.isError, listed.content[0].text);
    assert.ok(listed.content[0].text.includes("Sealed Employer"), listed.content[0].text);
    assert.ok(listed.content[0].text.includes("$30000.00"), listed.content[0].text);
    assert.equal(listed.content[0].text.includes(V2_PREFIX), false);

    const prepared = await callTool("crow_tax_prepare_from_documents", {
      tax_year: 2025,
      filing_status: "single",
      taxpayer_name: "A Sample",
      taxpayer_ssn: "000000000",
    });
    assert.ok(!prepared.isError, prepared.content[0].text);
    assert.ok(prepared.content[0].text.includes("Sealed Employer"), prepared.content[0].text);
    assert.ok(prepared.content[0].text.includes("30000"), prepared.content[0].text);
    assert.equal(prepared.content[0].text.includes(V2_PREFIX), false);
  });

  it("test_generate_pdfs_no_output_dir", async () => {
    const tool = server._registeredTools["crow_tax_generate_pdfs"];
    assert.ok(tool, "crow_tax_generate_pdfs is registered");
    const params = paramNames(tool);
    assert.ok(params.includes("return_id"), params.join(", "));
    assert.equal(params.includes("output_dir"), false, `no output_dir parameter: ${params.join(", ")}`);

    const id = await newReturn();
    await addW2(id, 60000);
    const calculated = await callTool("crow_tax_calculate", { return_id: id });
    assert.ok(!calculated.isError, calculated.content[0].text);

    const outside = join(ROOT, "outside");
    mkdirSync(outside, { recursive: true });
    const generated = await callTool("crow_tax_generate_pdfs", { return_id: id, output_dir: outside });
    assert.deepEqual(readdirSync(outside), [], "the removed parameter writes nothing");

    if (!generated.isError) {
      const text = generated.content[0].text;
      assert.equal(text.includes(taxOutputDir()), false, "the tool reports names, not absolute paths");
      const folder = join(taxOutputDir(), id);
      assert.ok(existsSync(folder), "the forms are stored under the instance home");
      const names = readdirSync(folder);
      assert.ok(names.length >= 1, text);
      for (const name of names) {
        assert.match(name, /\.enc$/, name);
        assert.equal(readFileSync(join(folder, name)).includes(Buffer.from("%PDF")), false, "no plain PDF on disk");
      }
    }
  });

  it("test_purge_removes_generated_pdfs", async () => {
    const id = await newReturn();
    await addW2(id, 60000);
    const calculated = await callTool("crow_tax_calculate", { return_id: id });
    assert.ok(!calculated.isError, calculated.content[0].text);

    const dir = taxOutputDir();
    const path = await writeEncryptedOutput({ dir, returnId: id, name: "tax-summary-2025", bytes: PDF, key: KEY });
    assert.ok(existsSync(path));
    assert.deepEqual(await listOutputs(dir, id), ["tax-summary-2025"]);

    const purged = await callTool("crow_tax_purge_return", { return_id: id, confirm: true });
    assert.ok(purged.content[0].text.includes("deleted from the live database"), purged.content[0].text);
    assert.equal(existsSync(path), false, "the generated forms go with the return");
    assert.deepEqual(await listOutputs(dir, id), []);
  });
});

describe("Crow Tax — a wrong key", () => {
  const TMP = join(ROOT, "wrongkey");
  const DB = join(TMP, "tax.db");
  let db;
  let server;

  before(async () => {
    mkdirSync(TMP, { recursive: true });
    db = createDbClient(DB);
    clients.push(db);
    await initTaxTables(db);
  });

  it("test_wrong_key_tool_errors", async () => {
    // A return sealed with one passphrase; the tools then run with another.
    const rightRing = await getKeyring(db, { key: KEY });
    const stored = rightRing.seal(
      JSON.stringify(mk({ wages: 60000 })),
      aadFor("tax_returns", "data", "tr-wrong-key"),
    );
    await db.execute({
      sql: "INSERT INTO tax_returns (id, tax_year, filing_status, data) VALUES ('tr-wrong-key', 2025, 'single', ?)",
      args: [stored],
    });

    await withEnv("CROW_TAX_ENCRYPTION_KEY", WRONG, async () => {
      server = createTaxServer(DB);
      for (const [toolName, params] of [
        ["crow_tax_validate", { return_id: "tr-wrong-key" }],
        ["crow_tax_calculate", { return_id: "tr-wrong-key" }],
      ]) {
        const tool = server._registeredTools[toolName];
        const res = await tool.handler(params, {});
        assert.equal(res.isError, true, `${toolName}: ${res.content?.[0]?.text}`);
        const text = res.content[0].text;
        assert.match(text, /different encryption key/, `${toolName}: ${text}`);
        assert.equal(text.includes(V2_PREFIX), false, `${toolName} prints no ciphertext`);
        assert.equal(text.includes(stored.slice(0, 60)), false, `${toolName} prints no stored text`);
        assert.equal(text.includes("60000"), false, `${toolName} shows no figures`);
      }
    });
  });
});

describe("Crow Tax — a database whose key material is gone", () => {
  const TMP = join(ROOT, "taxmeta");
  let counted = 0;

  async function freshServerDb() {
    mkdirSync(TMP, { recursive: true });
    const path = join(TMP, `tax-${++counted}.db`);
    const db = createDbClient(path);
    clients.push(db);
    await initTaxTables(db);
    return { db, path };
  }

  it("test_missing_tax_meta_gives_plain_message", async () => {
    const { db, path } = await freshServerDb();
    const keyring = await getKeyring(db, { key: KEY });
    const sealed = await sealJson(keyring, mk({ wages: 60000 }), aadFor("tax_returns", "data", "tr-meta-gone"));
    await db.execute({
      sql: "INSERT INTO tax_returns (id, tax_year, filing_status, data, status) VALUES ('tr-meta-gone', 2025, 'single', ?, 'calculated')",
      args: [sealed],
    });

    // A restore that left tax_meta behind: the salt and the index key are gone, so the key
    // this database derives now is not the one that sealed the record.
    await db.execute("DELETE FROM tax_meta");

    const server = createTaxServer(path);
    const res = await server._registeredTools["crow_tax_calculate"].handler({ return_id: "tr-meta-gone" }, {});
    assert.equal(res.isError, true, res.content?.[0]?.text);
    const text = res.content[0].text;
    assert.match(text, /key/i, `a plain message names the key: ${text}`);
    assert.equal(text.includes(V2_PREFIX), false, "no ciphertext in the answer");
    assert.equal(text.includes(sealed.slice(0, 40)), false, "not even the stored text");
    assert.equal(text.includes("60000"), false, "no figures without the key");
    assert.doesNotMatch(text, /\n\s+at\s/, `no stack trace: ${text}`);
  });

  it("test_unknown_key_id_gives_the_wrong_key_message", async () => {
    const { db, path } = await freshServerDb();
    // This database's own salt, with a passphrase that is not the one in use.
    await getKeyring(db, { key: KEY });
    const salt = Buffer.from((await db.execute("SELECT value FROM tax_meta WHERE key = 'kdf_salt'")).rows[0].value, "hex");
    const elsewhere = createKeyring({ salt, key: WRONG });
    const sealed = elsewhere.seal(JSON.stringify(mk({ wages: 60000 })), aadFor("tax_returns", "data", "tr-unknown-key"));
    await db.execute({
      sql: "INSERT INTO tax_returns (id, tax_year, filing_status, data, status) VALUES ('tr-unknown-key', 2025, 'single', ?, 'calculated')",
      args: [sealed],
    });

    const server = createTaxServer(path);
    const res = await server._registeredTools["crow_tax_calculate"].handler({ return_id: "tr-unknown-key" }, {});
    assert.equal(res.isError, true, res.content?.[0]?.text);
    const text = res.content[0].text;
    assert.match(text, /different encryption key/, text);
    assert.equal(text.includes(V2_PREFIX), false, "no ciphertext in the answer");
    assert.equal(text.includes("60000"), false, "no figures without the key");
    assert.doesNotMatch(text, /\n\s+at\s/, `no stack trace: ${text}`);
  });
});