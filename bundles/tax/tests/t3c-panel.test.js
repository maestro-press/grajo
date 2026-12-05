#!/usr/bin/env node

/**
 * Crow Tax — T3c: the Investments section's routes, mounted the way the gateway mounts the
 * panel router (express, a pass-through auth middleware, redirectAfterPost) over a scratch
 * instance. The page's own markup is checked in t3c-non-technical.test.js; what is checked
 * here is the route and the records it writes: upload, preview (writes nothing), confirm
 * (writes), cancel (writes nothing), the choices a person makes on the review screen
 * (sent as an ordinary form, the way a browser sends it) and the refusals.
 *
 * A real browser is NOT driven here: the page itself is not mounted in this harness.
 *
 * Every value is synthetic.
 *
 * Run: node --test tests/t3c-panel.test.js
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
const ROOT = mkdtempSync(join(tmpdir(), "crow-tax-t3c-panel-"));
process.env.CROW_HOME = join(ROOT, "home");
mkdirSync(process.env.CROW_HOME, { recursive: true });

import { createDbClient } from "../server/db.js";
import { initTaxTables } from "../server/init-tables.js";
import { getKeyring } from "../server/at-rest.js";
import { readLedger } from "../server/ledger-db.js";
import { HISTORY_CSV, B_ROW, B_ENTRY } from "./helpers/t3c.js";

const opened = [];
after(() => {
  for (const db of opened) { try { db.close(); } catch { /* already closed */ } }
  try { rmSync(ROOT, { recursive: true, force: true }); } catch { /* best effort */ }
});

const jsonOf = (text) => { try { return JSON.parse(text); } catch { return null; } };

describe("T3c: the Investments routes", () => {
  it("test_panel_import_routes", async () => {
    const panelDir = join(ROOT, "panel");
    const panelHome = join(panelDir, "home");
    const panelData = join(panelDir, "data");
    const backupDir = join(panelDir, "backups");
    for (const dir of [panelHome, panelData, backupDir]) mkdirSync(dir, { recursive: true, mode: 0o700 });
    const saved = {
      CROW_HOME: process.env.CROW_HOME, CROW_DATA_DIR: process.env.CROW_DATA_DIR,
      CROW_DB_PATH: process.env.CROW_DB_PATH, CROW_TAX_LEDGER_BACKUP_DIR: process.env.CROW_TAX_LEDGER_BACKUP_DIR,
    };
    const crowDbPath = join(panelData, "crow.db");
    process.env.CROW_HOME = panelHome;
    process.env.CROW_DATA_DIR = panelData;
    process.env.CROW_DB_PATH = crowDbPath;
    process.env.CROW_TAX_LEDGER_BACKUP_DIR = backupDir;
    writeFileSync(join(panelHome, "mcp-addons.json"), JSON.stringify({ tax: { env: { CROW_TAX_ENCRYPTION_KEY: KEY } } }), { mode: 0o600 });

    const db = createDbClient(crowDbPath);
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
      const asJson = { accept: "application/json", "content-type": "application/json" };

      // The panel is up when the Backups route answers (the start-up pass has run).
      for (let attempt = 0; attempt < 200; attempt++) {
        const res = await fetch(`${base}/api/tax/backups`, { headers: { accept: "application/json" } });
        const body = jsonOf(await res.text());
        if (res.ok && (body?.backups ?? []).length > 0) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      const keyring = await getKeyring(db, { key: KEY });
      const ledger = (household = "default") => readLedger(db, keyring, { householdId: household });
      const post = (path, body) => fetch(`${base}${path}`, { method: "POST", headers: asJson, body: JSON.stringify(body) });

      // An account, through the route (an IRA, and the spouse's).
      const made = await post("/api/tax/investments/accounts", { name: "Main exchange", account_type: "taxable", owner: "taxpayer" });
      const madeBody = jsonOf(await made.text());
      assert.equal(made.status, 201, JSON.stringify(madeBody));
      const accountId = madeBody.id;
      const hers = await post("/api/tax/investments/accounts", { name: "Her IRA", account_type: "ira", owner: "spouse" });
      assert.equal(hers.status, 201);
      const wallet = await post("/api/tax/investments/accounts", { name: "My wallet", account_type: "taxable", owner: "taxpayer" });
      const walletId = (await wallet.json()).id;
      const badAccount = await post("/api/tax/investments/accounts", { name: "X", account_type: "piggy_bank", owner: "taxpayer" });
      assert.equal(badAccount.status, 400);
      assert.equal((await ledger()).accounts.length, 3);

      // Upload a file (multipart, the way the page's form sends it): a preview, and nothing saved.
      const form = new FormData();
      form.set("account_id", accountId);
      form.set("source", "coinbase_history");
      form.set("file", new Blob([HISTORY_CSV], { type: "text/csv" }), "history.csv");
      const uploaded = await fetch(`${base}/api/tax/investments/preview`, { method: "POST", headers: { accept: "application/json" }, body: form });
      const uploadedText = await uploaded.text();
      assert.equal(uploaded.status, 200, uploadedText);
      const preview = jsonOf(uploadedText);
      assert.equal(preview.ok, true);
      assert.ok(preview.importId);
      assert.ok(preview.review.willWrite.length === 2);
      assert.equal((await ledger()).lots.length, 0, "the preview wrote nothing");

      // Cancel writes nothing, and the preview is gone.
      const cancelled = await post("/api/tax/investments/cancel", { import_id: preview.importId });
      assert.equal(cancelled.status, 200);
      const late = await post("/api/tax/investments/confirm", { import_id: preview.importId });
      assert.equal(late.status, 409);
      assert.equal((await ledger()).lots.length, 0);

      // A second preview, confirmed with an ordinary form post (how a browser sends the review
      // screen): the Send is a move to my own wallet, the Receive has no known cost, and the
      // purchase with no cost gets its basis typed in.
      const second = jsonOf(await (await post("/api/tax/investments/preview", { account_id: accountId, source: "coinbase_history", text: HISTORY_CSV })).text());
      const send = second.review.needsClassification.find((r) => r.direction === "out");
      const receive = second.review.needsClassification.find((r) => r.direction === "in");
      const needs = second.review.needsBasis[0];
      const params = new URLSearchParams();
      params.set("import_id", second.importId);
      params.set(`classify:${send.key}`, "self_transfer");
      params.set(`other:${send.key}`, walletId);
      params.set(`classify:${receive.key}`, "unknown_basis");
      params.set(`basis:${needs.key}`, "4,100.00");
      const confirmed = await fetch(`${base}/api/tax/investments/confirm`, {
        method: "POST", redirect: "manual",
        headers: { accept: "text/html", "content-type": "application/x-www-form-urlencoded" },
        body: params.toString(),
      });
      assert.equal(confirmed.status, 303, "a browser is sent back to the page");
      assert.match(confirmed.headers.get("location"), /\/dashboard\/tax\?tab=investments/);
      const after = await ledger();
      assert.equal(after.lots.length, 3, "two purchases and the received coin");
      assert.equal(after.transfers.length, 1);
      assert.equal(after.lots.find((l) => l.asset === "ETH").cost, 4100);

      // The status view answers in words.
      const status = jsonOf(await (await fetch(`${base}/api/tax/investments`, { headers: { accept: "application/json" } })).text());
      assert.ok(status.accounts.length === 3);
      assert.ok(status.accounts.some((a) => /spouse/i.test(a.ownerText) && /retirement/i.test(a.typeText)));
      assert.equal(status.needsBasis.length, 1, "the received coin still needs a cost");

      // The basis route: fix the received coin's basis; another household's lot is refused.
      const sol = after.lots.find((l) => l.asset === "SOL");
      const refused = await post("/api/tax/investments/basis", { lot_id: sol.id, cost: 200, household_id: "someone-else" });
      assert.equal(refused.status, 409);
      const fixed = await post("/api/tax/investments/basis", { lot_id: sol.id, cost: 200 });
      assert.equal(fixed.status, 200, await fixed.text());
      assert.equal((await ledger()).lots.find((l) => l.id === sol.id).cost, 200);

      // A 1099 entry with the "corrects an earlier entry" mark, through the route.
      const entryPost = (entry, extra = {}) => post("/api/tax/investments/preview", { account_id: accountId, source: "1099_b", entry, ...extra });
      const f1 = jsonOf(await (await entryPost(B_ENTRY(B_ROW))).text());
      await post("/api/tax/investments/confirm", { import_id: f1.importId });
      const fixedRow = { ...B_ROW, box1d: "2,600.00", box1e: "1,100.00" };
      const f2 = jsonOf(await (await entryPost(B_ENTRY(fixedRow), { corrected: "on" })).text());
      assert.equal(f2.review.duplicates.length, 0);
      await post("/api/tax/investments/confirm", { import_id: f2.importId });
      const sales = (await ledger()).dispositions;
      assert.equal(sales.length, 1);
      assert.equal(sales[0].proceeds, 2600);

      // The page itself: the handler draws the Investments tab, with the preview waiting on it.
      const { default: panel } = await import("../panel/tax.js");
      const waiting = jsonOf(await (await post("/api/tax/investments/preview", { account_id: accountId, source: "coinbase_history", text: HISTORY_CSV })).text());
      let page = "";
      await panel.handler({ query: { tab: "investments" } }, {}, {
        db, appRoot: join(import.meta.dirname, "..", "..", ".."), layout: ({ content }) => { page = content; return content; },
      });
      assert.match(page, /Look this over/);
      assert.match(page, /action="\/api\/tax\/investments\/confirm"/);
      assert.match(page, /Save these/);
      await post("/api/tax/investments/cancel", { import_id: waiting.importId });
      let gone = "";
      await panel.handler({ query: { tab: "investments" } }, {}, {
        db, appRoot: join(import.meta.dirname, "..", "..", ".."), layout: ({ content }) => { gone = content; return content; },
      });
      assert.doesNotMatch(gone, /Look this over/, "a cancelled preview is not drawn again");

      // Refusals: an account of no household known here, and no file at all.
      const stranger = await post("/api/tax/investments/preview", { account_id: "nope", source: "coinbase_history", text: HISTORY_CSV });
      assert.equal(stranger.status, 409);
      assert.match((await stranger.json()).message, /not one of this household's accounts/i);
      const empty = await post("/api/tax/investments/preview", { account_id: accountId, source: "coinbase_history" });
      assert.equal(empty.status, 400);
    } finally {
      if (appServer) await new Promise((done) => appServer.close(done));
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    }
  });
});
