#!/usr/bin/env node

/**
 * Crow Tax — the panel's own route for saying where a return's capital gains come from.
 *
 * The panel router is mounted the way the gateway mounts it (express, a pass-through auth
 * middleware and redirectAfterPost) over a scratch instance of its own, and the one route
 * this file is about is asked for what a return's owner would ask it for: the choice, and
 * then a value that is neither of the two choices.
 *
 * The dashboard page itself is not mounted in this harness — only the panel's API router
 * is — so what is asserted here is the route and the record it writes, not the page's own
 * markup.
 *
 * Every value here is synthetic.
 *
 * Run: node --test tests/t2c-fix2-panel.test.js
 */

import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The panel reads the key from this instance's add-on entry, so any value is fine here.
const KEY = "test-key-9999999999999999";
process.env.CROW_TAX_ENCRYPTION_KEY = KEY;
delete process.env.CROW_TAX_ENCRYPTION_KEY_PREVIOUS;
delete process.env.CROW_TAX_LEDGER_BACKUP_DIR;

const ROOT = mkdtempSync(join(tmpdir(), "crow-tax-fix2-panel-"));
process.env.CROW_HOME = join(ROOT, "home");
mkdirSync(process.env.CROW_HOME, { recursive: true });
// The folder migrateAtRest sweeps for plain forms an earlier release wrote: a scratch
// folder here, so no test ever looks inside the worktree.

import { createDbClient } from "../server/db.js";
import { initTaxTables } from "../server/init-tables.js";
import { aadFor, getKeyring, sealJson } from "../server/at-rest.js";
import { mk } from "./helpers/builders.js";
import { readStoredReturn } from "./helpers/at-rest.js";

const opened = [];
after(() => {
  for (const db of opened) { try { db.close(); } catch { /* already closed */ } }
  try { rmSync(ROOT, { recursive: true, force: true }); } catch { /* best effort */ }
});

/** One sealed return row written straight into the store, the way an earlier run of the
 * server left it. */
async function seedReturn(db, { id, data, status = "calculated" }) {
  const keyring = await getKeyring(db, { key: KEY });
  await db.execute({
    sql: "INSERT INTO tax_returns (id, tax_year, filing_status, data, status) VALUES (?, ?, ?, ?, ?)",
    args: [
      id,
      data.taxYear,
      data.filingStatus,
      await sealJson(keyring, data, aadFor("tax_returns", "data", id)),
      status,
    ],
  });
}

/** A body read as JSON, or null when it is not JSON at all. */
function jsonOf(text) {
  try { return JSON.parse(text); } catch { return null; }
}

describe("Crow Tax — the panel's capital gains source route", () => {
  it("test_panel_capital_gains_source_route", async () => {
    // The panel router, mounted the way the gateway mounts it: express, a pass-through
    // auth middleware and redirectAfterPost, over a scratch instance of its own.
    const panelDir = join(ROOT, "panel");
    const panelHome = join(panelDir, "home");
    const panelData = join(panelDir, "data");
    const backupDir = join(panelDir, "backups");
    for (const dir of [panelHome, panelData, backupDir]) mkdirSync(dir, { recursive: true, mode: 0o700 });

    const saved = {
      CROW_HOME: process.env.CROW_HOME,
      CROW_DATA_DIR: process.env.CROW_DATA_DIR,
      CROW_DB_PATH: process.env.CROW_DB_PATH,
      CROW_TAX_LEDGER_BACKUP_DIR: process.env.CROW_TAX_LEDGER_BACKUP_DIR,
    };
    const crowDbPath = join(panelData, "crow.db");
    process.env.CROW_HOME = panelHome;
    process.env.CROW_DATA_DIR = panelData;
    process.env.CROW_DB_PATH = crowDbPath;
    process.env.CROW_TAX_LEDGER_BACKUP_DIR = backupDir;
    writeFileSync(
      join(panelHome, "mcp-addons.json"),
      JSON.stringify({ tax: { env: { CROW_TAX_ENCRYPTION_KEY: KEY } } }),
      { mode: 0o600 },
    );

    const db = createDbClient(crowDbPath);
    opened.push(db);
    await initTaxTables(db);
    await seedReturn(db, { id: "tr-panel-source", data: mk({ year: 2025, wages: 40000 }) });

    let appServer = null;
    try {
      const express = (await import("express")).default;
      const { default: taxRouter } = await import("../panel/routes.js");
      assert.equal(typeof taxRouter, "function", "the panel exports a router factory");

      const app = express();
      app.use(express.json());
      app.use(express.urlencoded({ extended: true }));
      app.use((req, res, next) => { res.redirectAfterPost = (url) => res.redirect(303, url); next(); });
      app.use(taxRouter((req, res, next) => next()));
      appServer = await new Promise((ready) => {
        const listening = app.listen(0, "127.0.0.1", () => ready(listening));
      });
      const base = `http://127.0.0.1:${appServer.address().port}`;
      const headers = { accept: "application/json", "content-type": "application/json" };
      const bodyOf = async (res) => {
        try { return await res.text(); } catch { return ""; }
      };

      // The router's start-up pass takes its own safety backup of this database before the
      // ledger migration: the Backups section answering is what says the panel is up.
      let entries = [];
      let last = { status: 0, text: "" };
      for (let attempt = 0; attempt < 200 && entries.length === 0; attempt++) {
        const res = await fetch(`${base}/api/tax/backups`, { headers: { accept: "application/json" } });
        last = { status: res.status, text: await bodyOf(res) };
        if (res.ok) {
          const body = jsonOf(last.text);
          entries = Array.isArray(body) ? body : (body?.backups ?? body?.entries ?? []);
        }
        if (entries.length === 0) await new Promise((r) => setTimeout(r, 25));
      }
      assert.equal(last.status, 200, `GET /api/tax/backups: ${last.status} ${last.text}`);
      assert.ok(entries.length > 0, `the panel is up: ${last.text}`);

      // The choice, through the panel's own route.
      const chosen = await fetch(`${base}/api/tax/returns/tr-panel-source/capital-gains-source`, {
        method: "POST",
        headers,
        body: JSON.stringify({ source: "manual" }),
      });
      const chosenText = await bodyOf(chosen);
      assert.equal(chosen.status, 200, chosenText);
      assert.equal(jsonOf(chosenText)?.ok, true, `the route answered ok: ${chosenText}`);
      assert.equal(
        (await readStoredReturn(db, "tr-panel-source")).capitalGainsSource,
        "manual",
        "the route stored the choice on the return",
      );

      // A value that is neither of the two choices is refused, and the stored choice stays.
      const bad = await fetch(`${base}/api/tax/returns/tr-panel-source/capital-gains-source`, {
        method: "POST",
        headers,
        body: JSON.stringify({ source: "both" }),
      });
      const badText = await bodyOf(bad);
      assert.ok(bad.status >= 400 && bad.status < 500, `a value that is neither choice is refused: ${bad.status} ${badText}`);
      assert.doesNotMatch(badText, /Cannot POST/, "the route is there and refused the value itself");
      assert.equal(
        (await readStoredReturn(db, "tr-panel-source")).capitalGainsSource,
        "manual",
        "a refused value changes nothing",
      );
    } finally {
      if (appServer) await new Promise((done) => appServer.close(done));
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});