#!/usr/bin/env node

/**
 * Crow Tax — T3c review fix M2: a browser form that hits an error is sent back to the page
 * with a plain sentence, never shown raw JSON or an internal error text. Same harness as
 * t3c-panel.test.js. A real browser is NOT driven here.
 *
 * Run: node --test tests/t3c-fix-panel.test.js
 */

import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const KEY = "test-key-9999999999999999";
process.env.CROW_TAX_ENCRYPTION_KEY = KEY;
delete process.env.CROW_TAX_ENCRYPTION_KEY_PREVIOUS;
delete process.env.CROW_TAX_LEDGER_BACKUP_DIR;
const ROOT = mkdtempSync(join(tmpdir(), "crow-tax-t3c-fixpanel-"));
process.env.CROW_HOME = join(ROOT, "home");
mkdirSync(process.env.CROW_HOME, { recursive: true });

import { createDbClient } from "../server/db.js";
import { initTaxTables } from "../server/init-tables.js";
import { HISTORY_CSV } from "./helpers/t3c.js";

const opened = [];
after(() => {
  for (const db of opened) { try { db.close(); } catch { /* already closed */ } }
  try { rmSync(ROOT, { recursive: true, force: true }); } catch { /* best effort */ }
});
const jsonOf = (text) => { try { return JSON.parse(text); } catch { return null; } };

describe("M2: a failure on the Investments routes is told in words", () => {
  it("test_no_raw_json_on_a_browser_form_error", async () => {
    const dir = join(ROOT, "panel");
    const home = join(dir, "home");
    const data = join(dir, "data");
    const backups = join(dir, "backups");
    for (const d of [home, data, backups]) mkdirSync(d, { recursive: true, mode: 0o700 });
    const saved = { CROW_HOME: process.env.CROW_HOME, CROW_DATA_DIR: process.env.CROW_DATA_DIR, CROW_DB_PATH: process.env.CROW_DB_PATH, CROW_TAX_LEDGER_BACKUP_DIR: process.env.CROW_TAX_LEDGER_BACKUP_DIR };
    const dbPath = join(data, "crow.db");
    Object.assign(process.env, { CROW_HOME: home, CROW_DATA_DIR: data, CROW_DB_PATH: dbPath, CROW_TAX_LEDGER_BACKUP_DIR: backups });
    writeFileSync(join(home, "mcp-addons.json"), JSON.stringify({ tax: { env: { CROW_TAX_ENCRYPTION_KEY: KEY } } }), { mode: 0o600 });
    const db = createDbClient(dbPath);
    opened.push(db);
    await initTaxTables(db);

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
      for (let i = 0; i < 200; i++) {
        const res = await fetch(`${base}/api/tax/backups`, { headers: { accept: "application/json" } });
        if (res.ok && ((jsonOf(await res.text()))?.backups ?? []).length > 0) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      const made = jsonOf(await (await fetch(`${base}/api/tax/investments/accounts`, {
        method: "POST", headers: { accept: "application/json", "content-type": "application/json" },
        body: JSON.stringify({ name: "Main", account_type: "taxable", owner: "taxpayer" }),
      })).text());

      // A panel confirm or cancel carries the household: a preview of another household is refused.
      const post = (path, body) => fetch(`${base}${path}`, { method: "POST", headers: { accept: "application/json", "content-type": "application/json" }, body: JSON.stringify(body) });
      const other = jsonOf(await (await post("/api/tax/investments/accounts", { household_id: "h-x", name: "Theirs", account_type: "taxable", owner: "taxpayer" })).text());
      const theirs = jsonOf(await (await post("/api/tax/investments/preview", { household_id: "h-x", account_id: other.id, source: "coinbase_history", text: HISTORY_CSV })).text());
      assert.equal(theirs.ok, true);
      const wrong = await post("/api/tax/investments/confirm", { import_id: theirs.importId });
      assert.equal(wrong.status, 409, "a confirm that names no household is the default household's, not this preview's");
      const wrongCancel = await post("/api/tax/investments/cancel", { import_id: theirs.importId });
      assert.equal(wrongCancel.status, 409);
      const right = await post("/api/tax/investments/confirm", { import_id: theirs.importId, household_id: "h-x" });
      assert.equal(right.status, 200, await right.text());

      // Break the ledger under the panel, so the next request throws a database error.
      await db.execute({ sql: "ALTER TABLE tax_lots RENAME TO tax_lots_gone", args: [] });
      const body = new URLSearchParams({ account_id: made.id, source: "coinbase_history", text: HISTORY_CSV });
      const html = await fetch(`${base}/api/tax/investments/preview`, {
        method: "POST", redirect: "manual", body: body.toString(),
        headers: { accept: "text/html", "content-type": "application/x-www-form-urlencoded" },
      });
      assert.equal(html.status, 303, "a browser form is sent back to the page, not shown JSON");
      const where = decodeURIComponent(html.headers.get("location"));
      assert.match(where, /tab=investments/);
      assert.match(where, /problem=/);
      assert.doesNotMatch(where, /no such table|tax_lots|SQLITE/i, "no database text in the sentence");

      const asJson = await fetch(`${base}/api/tax/investments/preview`, {
        method: "POST", body: body.toString(),
        headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
      });
      const text = await asJson.text();
      assert.equal(asJson.status, 500);
      assert.doesNotMatch(text, /no such table|tax_lots|SQLITE/i);
      assert.match(jsonOf(text)?.message ?? "", /nothing was (saved|imported)/i);
    } finally {
      if (appServer) await new Promise((done) => appServer.close(done));
      for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
  });
});
