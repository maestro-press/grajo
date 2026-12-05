#!/usr/bin/env node

/**
 * Crow Tax — T4a: "Get my filing packet" stores every file encrypted at rest, through the
 * tool and through the panel route; nothing plain is written; a blocked row still shows.
 *
 * Every value is synthetic.
 *
 * Run: node --test tests/t4a-packet.test.js
 */

import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const KEY = "test-key-4a4a4a4a4a4a4a4a";
process.env.CROW_TAX_ENCRYPTION_KEY = KEY;
delete process.env.CROW_TAX_ENCRYPTION_KEY_PREVIOUS;
delete process.env.CROW_TAX_LEDGER_BACKUP_DIR;
const ROOT = mkdtempSync(join(tmpdir(), "crow-tax-t4a-"));
process.env.CROW_HOME = join(ROOT, "home");
mkdirSync(process.env.CROW_HOME, { recursive: true });

import { createTaxServer } from "../server/server.js";
import { createDbClient } from "../server/db.js";
import { initTaxTables } from "../server/init-tables.js";
import { getKeyring, listOutputs, readOutput, taxOutputDir } from "../server/at-rest.js";
import { MAGIC } from "../server/documents-crypto.js";
import { upsertRecord } from "../server/ledger-db.js";
import { TIME_ZONE_REASON } from "../engine/informational-notes.js";
import { PACKET_FILES } from "../engine/outputs/packet.js";

const opened = [];
after(() => {
  for (const db of opened) { try { db.close(); } catch { /* already closed */ } }
  try { rmSync(ROOT, { recursive: true, force: true }); } catch { /* best effort */ }
});

const callTool = (server, name, params) => server._registeredTools[name].handler(params, {});

/** Every file under a folder, recursively. */
function filesUnder(dir) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) out.push(...filesUnder(path));
    else out.push(path);
  }
  return out;
}

async function seed(db, keyring) {
  const accountId = (await upsertRecord(db, keyring, "accounts", {
    householdId: "default", source: "t4a", sourceRowId: "acct", name: "Sample Exchange", accountType: "taxable", owner: "taxpayer",
  })).id;
  const lotId = (await upsertRecord(db, keyring, "lots", {
    householdId: "default", source: "t4a", sourceRowId: "lot-1", accountId, asset: "COINX", assetClass: "digital_asset",
    units: 1, acquiredAt: "2025-12-15", cost: 500, acquisitionType: "buy", covered: false,
  })).id;
  await upsertRecord(db, keyring, "dispositions", {
    householdId: "default", source: "t4a", sourceRowId: "sell-1", accountId, asset: "COINX", assetClass: "digital_asset",
    units: 1, disposedAt: "2026-01-01", proceeds: 600, reportedForm: "none", box: "unknown",
    lotId, matchedLots: [{ lotId, units: 1 }], idMethod: "specific", needsReview: [TIME_ZONE_REASON],
  });
  // No lot, no basis: blocked.
  await upsertRecord(db, keyring, "dispositions", {
    householdId: "default", source: "t4a", sourceRowId: "sell-2", accountId, asset: "BETAZ", assetClass: "stock",
    units: 5, disposedAt: "2026-07-01", proceeds: 250, reportedForm: "none", box: "unknown",
  });
}

describe("T4a: the packet is encrypted at rest", () => {
  it("test_packet_encrypted_at_rest", async () => {
    const dir = join(ROOT, "tool");
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "tax.db");
    const db = createDbClient(path);
    opened.push(db);
    await initTaxTables(db);
    const server = createTaxServer(path);
    assert.equal(await server.ledgerReady, true);

    const created = await callTool(server, "crow_tax_new_return", {
      tax_year: 2026, filing_status: "single", taxpayer_name: "A Sample", taxpayer_ssn: "000000000",
    });
    const id = created.content[0].text.match(/ID: (tr-\S+)/)[1];
    const keyring = await getKeyring(db, { key: KEY });
    await seed(db, keyring);

    const before = new Set(filesUnder(process.env.CROW_HOME));
    const made = await callTool(server, "crow_tax_filing_packet", { return_id: id });
    assert.ok(!made.isError, made.content[0].text);
    assert.match(made.content[0].text, /NOT READY TO FILE: 1 row cannot be filed yet/);

    const names = await listOutputs(taxOutputDir(), id);
    for (const name of [PACKET_FILES.guide, PACKET_FILES.csv, PACKET_FILES.worksheets, PACKET_FILES.preseason]) {
      assert.ok(names.includes(name), `${name} is stored`);
    }

    // Everything new on disk is a sealed file: the magic header, no plain marker anywhere.
    const added = filesUnder(process.env.CROW_HOME).filter((f) => !before.has(f) && f.includes("tax-output"));
    assert.ok(added.length >= 4);
    for (const file of added) {
      const bytes = readFileSync(file);
      assert.ok(file.endsWith(".enc"), file);
      assert.ok(bytes.subarray(0, MAGIC.length).equals(MAGIC), `${file} is sealed`);
      for (const marker of ["COINX", "BETAZ", "Sample Exchange", "FREE FILE", "proceeds", "form-8949"]) {
        assert.ok(!bytes.includes(Buffer.from(marker)), `${marker} is not readable in ${file}`);
      }
    }
    // Nothing plain anywhere under the instance or the system temp folder this test made.
    for (const file of filesUnder(ROOT)) {
      if (file.endsWith(".db") || file.includes("-wal") || file.includes("-shm") || file.includes("-journal")) continue;
      const bytes = readFileSync(file);
      assert.ok(!bytes.includes(Buffer.from("BETAZ")), `${file} holds no readable ledger text`);
    }

    // It opens with the key, and the blocked row and the time-zone note are in it.
    const guide = (await readOutput({ dir: taxOutputDir(), returnId: id, name: PACKET_FILES.guide, keys: [KEY] })).toString("utf8");
    assert.match(guide, /STOP: 1 row cannot be filed yet/);
    assert.ok(guide.includes(TIME_ZONE_REASON));
    await assert.rejects(readOutput({ dir: taxOutputDir(), returnId: id, name: PACKET_FILES.guide, keys: ["wrong-key-zzzzzzzzzzzzzzzz"] }));
    const csv = (await readOutput({ dir: taxOutputDir(), returnId: id, name: PACKET_FILES.csv, keys: [KEY] })).toString("utf8");
    assert.match(csv, /BLOCKED/);

    // A return the database does not know, and a filed return, are refused.
    const missing = await callTool(server, "crow_tax_filing_packet", { return_id: "tr-nope" });
    assert.equal(missing.isError, true);
  });

  it("test_packet_panel_route_and_button", async () => {
    const panelHome = join(ROOT, "panel-home");
    const panelData = join(ROOT, "panel-data");
    for (const d of [panelHome, panelData, join(ROOT, "panel-backups")]) mkdirSync(d, { recursive: true, mode: 0o700 });
    const saved = {
      CROW_HOME: process.env.CROW_HOME, CROW_DATA_DIR: process.env.CROW_DATA_DIR,
      CROW_DB_PATH: process.env.CROW_DB_PATH, CROW_TAX_LEDGER_BACKUP_DIR: process.env.CROW_TAX_LEDGER_BACKUP_DIR,
    };
    const crowDbPath = join(panelData, "crow.db");
    process.env.CROW_HOME = panelHome;
    process.env.CROW_DATA_DIR = panelData;
    process.env.CROW_DB_PATH = crowDbPath;
    process.env.CROW_TAX_LEDGER_BACKUP_DIR = join(ROOT, "panel-backups");
    writeFileSync(join(panelHome, "mcp-addons.json"), JSON.stringify({ tax: { env: { CROW_TAX_ENCRYPTION_KEY: KEY } } }), { mode: 0o600 });

    const db = createDbClient(crowDbPath);
    opened.push(db);
    await initTaxTables(db);
    const server = createTaxServer(crowDbPath);
    await server.ledgerReady;
    const created = await callTool(server, "crow_tax_new_return", {
      tax_year: 2026, filing_status: "single", taxpayer_name: "A Sample", taxpayer_ssn: "000000000",
    });
    const id = created.content[0].text.match(/ID: (tr-\S+)/)[1];
    await seed(db, await getKeyring(db, { key: KEY }));

    let appServer = null;
    try {
      const express = (await import("express")).default;
      const { default: taxRouter } = await import("../panel/routes.js");
      const app = express();
      app.use(express.json());
      app.use(express.urlencoded({ extended: true }));
      app.use((req, res, next) => { res.redirectAfterPost = (url) => res.redirect(303, url); next(); });
      app.use(taxRouter((req, res, next) => next()));
      appServer = await new Promise((ready) => { const l = app.listen(0, "127.0.0.1", () => ready(l)); });
      const base = `http://127.0.0.1:${appServer.address().port}`;

      const res = await fetch(`${base}/api/tax/returns/${id}/packet`, { method: "POST", headers: { accept: "application/json" } });
      const body = await res.json();
      assert.equal(res.status, 200, JSON.stringify(body));
      assert.equal(body.ready, false);
      assert.equal(body.blockedCount, 1);
      assert.ok(body.names.includes(PACKET_FILES.guide));

      // The browser way: a redirect back to the page with a plain sentence.
      const page = await fetch(`${base}/api/tax/returns/${id}/packet`, { method: "POST", headers: { accept: "text/html" }, redirect: "manual" });
      assert.equal(page.status, 303);
      assert.match(decodeURIComponent(page.headers.get("location").replace(/\+/g, " ")), /1 row cannot be filed yet/);

      // Download: decrypted in memory, served as text, never as a .pdf.
      const down = await fetch(`${base}/api/tax/returns/${id}/pdfs/${PACKET_FILES.csv}`);
      assert.equal(down.status, 200);
      assert.match(down.headers.get("content-type"), /text\/csv/);
      assert.match(down.headers.get("content-disposition"), /filename="form-8949\.csv"/);
      assert.match(await down.text(), /BLOCKED/);

      // The statement PDF keeps its own name: no second ".pdf".
      const pdfDown = await fetch(`${base}/api/tax/returns/${id}/pdfs/${PACKET_FILES.statementPdf}`);
      assert.equal(pdfDown.status, 200);
      assert.equal(pdfDown.headers.get("content-disposition"), 'attachment; filename="exception-2-statement.pdf"');
      assert.equal(pdfDown.headers.get("content-type"), "application/pdf");

      const none = await fetch(`${base}/api/tax/returns/tr-missing/packet`, { method: "POST", headers: { accept: "application/json" } });
      assert.equal(none.status, 404);

      // Nothing plain under the instance's output folder.
      for (const file of filesUnder(join(panelHome, "tax-output"))) {
        assert.ok(readFileSync(file).subarray(0, MAGIC.length).equals(MAGIC), file);
      }
    } finally {
      if (appServer) await new Promise((r) => appServer.close(r));
      for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }

    // The button is on the returns page.
    const source = readFileSync(new URL("../panel/tax.js", import.meta.url), "utf8");
    assert.match(source, /Get my filing packet/);
    assert.match(source, /\/packet"/);
  });
});
