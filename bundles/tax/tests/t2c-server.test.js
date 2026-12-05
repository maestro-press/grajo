#!/usr/bin/env node

/**
 * Crow Tax — the server's calculation reading the household's ledger (TY2025).
 *
 * The server hands `processReturn` the ledger of the return's household, so a stored
 * result's Schedule D comes from the ledger's live dispositions, and Form 8949 is stored
 * beside it. A ledger that cannot be read blocks the calculation: the tool answers with
 * the row it could not settle and stores no result at all.
 *
 * Every value here is synthetic, and the hand arithmetic for every expected number is in
 * the comment above its assert.
 *
 * Run: node --test tests/t2c-server.test.js
 */

import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The server reads the key when it seals a return, so any value is fine here.
const KEY = "test-key-bbbbbbbbbbbbbbbb";
process.env.CROW_TAX_ENCRYPTION_KEY = KEY;
delete process.env.CROW_TAX_ENCRYPTION_KEY_PREVIOUS;
delete process.env.CROW_TAX_LEDGER_BACKUP_DIR;

const ROOT = mkdtempSync(join(tmpdir(), "crow-tax-wiring-server-"));
process.env.CROW_HOME = join(ROOT, "home");
mkdirSync(process.env.CROW_HOME, { recursive: true });
// The folder migrateAtRest sweeps for plain forms an earlier release wrote: a
// scratch folder here, so no test ever looks inside the worktree.

import { createTaxServer } from "../server/server.js";
import { createDbClient } from "../server/db.js";
import { initTaxTables } from "../server/init-tables.js";
import { getKeyring } from "../server/at-rest.js";
import { readLedger, upsertRecord } from "../server/ledger-db.js";
import { readStoredResult } from "./helpers/at-rest.js";

const opened = [];
after(() => {
  for (const db of opened) { try { db.close(); } catch { /* already closed */ } }
  try { rmSync(ROOT, { recursive: true, force: true }); } catch { /* best effort */ }
});

let counted = 0;

/** One scratch database file with the return tables, plus the client for it. */
async function scratchDb(name) {
  const dir = join(ROOT, name);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `tax-${++counted}.db`);
  const db = createDbClient(path);
  opened.push(db);
  await initTaxTables(db);
  return { db, path };
}

async function callTool(server, toolName, params) {
  const tool = server._registeredTools[toolName];
  if (!tool) {
    throw new Error(`Tool ${toolName} not found. Available: ${Object.keys(server._registeredTools).join(", ")}`);
  }
  return tool.handler(params, {});
}

async function newReturn(server, overrides = {}) {
  const created = await callTool(server, "crow_tax_new_return", {
    tax_year: 2025,
    filing_status: "single",
    taxpayer_name: "A Sample",
    taxpayer_ssn: "000000000",
    ...overrides,
  });
  assert.ok(!created.isError, created.content[0].text);
  const match = created.content[0].text.match(/ID: (tr-\S+)/);
  assert.ok(match, created.content[0].text);
  return match[1];
}

async function addW2(server, id, wages) {
  const added = await callTool(server, "crow_tax_add_w2", {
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

/** One taxable account of the household, and its id. */
async function seedAccount(db, keyring, sourceRowId, name) {
  const written = await upsertRecord(db, keyring, "accounts", {
    householdId: "default",
    source: "wiring-test",
    sourceRowId,
    name,
    accountType: "taxable",
    owner: "taxpayer",
  });
  return written.id;
}

describe("Crow Tax — the calculation reads the household ledger", () => {
  it("test_server_schedule_d_from_ledger", async () => {
    const { db, path } = await scratchDb("wiring");
    const server = createTaxServer(path);
    assert.equal(await server.ledgerReady, true);

    const id = await newReturn(server);
    await addW2(server, id, 60000);

    // The household's ledger: 100 units of ACME bought for 1,000 on 2025-02-01 and sold
    // for 1,300 on 2025-09-01 — 1,300 - 1,000 = +300, short term, so the row is box C
    // (no form reported it) and Schedule D line 3 carries the 300.
    const keyring = await getKeyring(db, { key: KEY });
    const accountId = await seedAccount(db, keyring, "acct-wiring", "Sample Brokerage");
    await upsertRecord(db, keyring, "lots", {
      householdId: "default",
      source: "wiring-test",
      sourceRowId: "lot-wiring",
      accountId,
      asset: "ACME",
      assetClass: "stock",
      units: 100,
      acquiredAt: "2025-02-01",
      cost: 1000,
      fees: 0,
      acquisitionType: "buy",
      covered: false,
    });
    await upsertRecord(db, keyring, "dispositions", {
      householdId: "default",
      source: "wiring-test",
      sourceRowId: "sale-wiring",
      accountId,
      asset: "ACME",
      units: 100,
      disposedAt: "2025-09-01",
      proceeds: 1300,
      box: "unknown",
      reportedForm: "none",
    });

    const calculated = await callTool(server, "crow_tax_calculate", { return_id: id });
    assert.ok(!calculated.isError, calculated.content[0].text);
    // The summary says the capital gain is the ledger's 300.
    assert.match(calculated.content[0].text, /Capital gains:\s+\$300\.00/);

    const stored = await readStoredResult(db, id);
    assert.ok(stored, "the result is stored");

    // Line 3 (box C) 300 and nothing else: line 6 0, line 7 = 300 - 0 = 300,
    // line 15 = 0 + 0 - 0 = 0, line 16 = 300 + 0 = 300, 1040 line 7 = 300.
    assert.equal(stored.scheduleD.ledgerLines["3"].d, 1300);
    assert.equal(stored.scheduleD.ledgerLines["3"].e, 1000);
    assert.equal(stored.scheduleD.ledgerLines["3"].h, 300);
    assert.equal(stored.scheduleD.line7, 300);
    assert.equal(stored.scheduleD.line15, 0);
    assert.equal(stored.scheduleD.line16, 300);
    assert.equal(stored.income.netCapitalGain, 300);

    // The form is stored with the result, one box C page with the one row.
    assert.ok(stored.form8949, "the stored result carries Form 8949");
    assert.equal(stored.form8949.pages.length, 1);
    assert.equal(stored.form8949.pages[0].box, "C");
    assert.equal(stored.form8949.pages[0].rows.length, 1);
    assert.equal(stored.form8949.pages[0].rows[0].d, 1300);
    assert.equal(stored.form8949.pages[0].rows[0].h, 300);
  });

  it("test_server_blocked_ledger_stores_no_result", async () => {
    const { db, path } = await scratchDb("blocked");
    const server = createTaxServer(path);
    assert.equal(await server.ledgerReady, true);

    const id = await newReturn(server);
    await addW2(server, id, 60000);

    // A sale of 100 units of BETA that no lot stands behind: the basis is not recorded,
    // so the row cannot go on the form.
    const keyring = await getKeyring(db, { key: KEY });
    const accountId = await seedAccount(db, keyring, "acct-blocked", "Sample Brokerage");
    await upsertRecord(db, keyring, "dispositions", {
      householdId: "default",
      source: "wiring-test",
      sourceRowId: "sale-no-basis",
      accountId,
      asset: "BETA",
      units: 100,
      disposedAt: "2025-10-01",
      proceeds: 2000,
      box: "unknown",
      reportedForm: "none",
    });

    // The row as the engine reads it, so the answer can be compared with its id.
    const book = await readLedger(db, keyring, { householdId: "default" });
    const blockedRow = book.dispositions.find((row) => row.sourceRowId === "sale-no-basis");
    assert.ok(blockedRow, "the sale landed in the ledger");

    const answer = await callTool(server, "crow_tax_calculate", { return_id: id });
    assert.equal(answer.isError, true, answer.content[0].text);
    // The answer names the row it could not settle and says what is missing.
    assert.match(answer.content[0].text, new RegExp(blockedRow.id));
    assert.match(answer.content[0].text, /basis/i);

    // Nothing was calculated, so no result was stored.
    assert.equal(await readStoredResult(db, id), null);
  });
});