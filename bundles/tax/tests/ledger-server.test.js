#!/usr/bin/env node

/**
 * Crow Tax — the tax server and the ledger behind it.
 *
 * At start the server migrates the ledger (with a safety backup first), so a
 * return belongs to a household, a return marked filed cannot be changed, a
 * stored result carries the digest of the ledger it was calculated from, and a
 * calculation that has gone stale says so. When the migration cannot run, the
 * server keeps working without a ledger rather than losing the returns.
 *
 * Every value here is synthetic.
 *
 * Run: node --test tests/ledger-server.test.js
 */

import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The server reads the key when it seals a return, so any value is fine here.
const KEY = "test-key-aaaaaaaaaaaaaaaa";
process.env.CROW_TAX_ENCRYPTION_KEY = KEY;
delete process.env.CROW_TAX_ENCRYPTION_KEY_PREVIOUS;
delete process.env.CROW_TAX_LEDGER_BACKUP_DIR;

const ROOT = mkdtempSync(join(tmpdir(), "crow-tax-ledger-server-"));
process.env.CROW_HOME = join(ROOT, "home");
mkdirSync(process.env.CROW_HOME, { recursive: true });
// The folder migrateAtRest sweeps for plain forms an earlier release wrote: a
// scratch folder here, so no test ever looks inside the worktree.

import { createTaxServer } from "../server/server.js";
import { createDbClient } from "../server/db.js";
import { initTaxTables } from "../server/init-tables.js";
import { aadFor, getKeyring, sealJson } from "../server/at-rest.js";
import { ledgerDigest, recalculateNeeded, upsertRecord } from "../server/ledger-db.js";
import { mk } from "./helpers/builders.js";
import { readStoredResult, readStoredReturn } from "./helpers/at-rest.js";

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

/** One sealed return row written straight into the store, the way an earlier run
 * of the server left it. */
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

/** A mutating tool on a filed return has to refuse: either with isError and the
 * plain message, or by throwing it. */
async function assertFiledRefusal(promise, label) {
  let answer;
  try {
    answer = await promise;
  } catch (err) {
    assert.match(String(err.message), /marked filed/i, `${label}: ${err.message}`);
    assert.doesNotMatch(String(err.message), /\n\s+at\s/, `${label}: a plain message, not a stack trace`);
    return;
  }
  assert.equal(answer.isError, true, `${label}: ${answer?.content?.[0]?.text}`);
  assert.match(answer.content[0].text, /marked filed/i, `${label}: ${answer.content[0].text}`);
}

describe("Crow Tax — the server and its ledger", () => {
  it("test_returns_get_the_default_household", async () => {
    const { db, path } = await scratchDb("household");
    await seedReturn(db, { id: "tr-before-ledger", data: mk({ wages: 50000 }) });

    const server = createTaxServer(path);
    assert.equal(await server.ledgerReady, true, "the ledger migration ran at start");

    // The return that was already in the database belongs to the default household.
    const before = (await db.execute({
      sql: "SELECT household_id FROM tax_returns WHERE id = 'tr-before-ledger'",
      args: [],
    })).rows[0];
    assert.equal(String(before.household_id), "default");

    // A return created through the existing tool does too.
    const id = await newReturn(server, { tax_year: 2026 });
    const created = (await db.execute({
      sql: "SELECT household_id FROM tax_returns WHERE id = ?",
      args: [id],
    })).rows[0];
    assert.equal(String(created.household_id), "default", "a new return is the default household");

    const households = (await db.execute({
      sql: "SELECT DISTINCT household_id FROM tax_returns",
      args: [],
    })).rows.map((row) => String(row.household_id));
    assert.deepEqual(households, ["default"], "every return row carries a household");
  });

  it("test_filed_return_frozen", async () => {
    const { db, path } = await scratchDb("filed");
    const server = createTaxServer(path);
    assert.equal(await server.ledgerReady, true);

    const id = await newReturn(server);
    await addW2(server, id, 60000);
    const calculated = await callTool(server, "crow_tax_calculate", { return_id: id });
    assert.ok(!calculated.isError, calculated.content[0].text);

    // The user marked the return filed, through the tool the panel's own step calls.
    const marked = await callTool(server, "crow_tax_mark_filed", { return_id: id });
    assert.ok(!marked.isError, marked.content[0].text);
    const before = (await db.execute({
      sql: "SELECT data, result, status, filed_at FROM tax_returns WHERE id = ?",
      args: [id],
    })).rows[0];
    assert.equal(before.status, "filed");
    assert.ok(before.filed_at, "the moment it was marked filed is recorded");

    await assertFiledRefusal(callTool(server, "crow_tax_add_w2", {
      return_id: id,
      employer: "Second Sample Employer",
      wages: 1000,
      federal_withheld: 0,
      ss_wages: 1000,
      ss_tax: 0,
      medicare_wages: 1000,
      medicare_tax: 0,
    }), "add_w2");

    await assertFiledRefusal(callTool(server, "crow_tax_set_capital_gains", {
      return_id: id,
      transactions: [{
        description: "Sample Asset",
        date_sold: "2025-03-04",
        proceeds: 500.25,
        cost_basis: 400.5,
        is_long_term: true,
      }],
    }), "set_capital_gains");

    // Nothing was written: both sealed columns are byte-identical.
    const afterWrite = (await db.execute({
      sql: "SELECT data, result, status FROM tax_returns WHERE id = ?",
      args: [id],
    })).rows[0];
    assert.equal(afterWrite.data, before.data, "the data column is untouched");
    assert.equal(afterWrite.result, before.result, "the result column is untouched");
    assert.equal(afterWrite.status, "filed", "the status is untouched");

    // A draft return still saves normally.
    const draft = await newReturn(server, { tax_year: 2025 });
    await addW2(server, draft, 1200);
    const draftStored = await readStoredReturn(db, draft);
    assert.equal(draftStored.w2s.length, 1, "a draft return saves as usual");
    assert.equal(draftStored.w2s[0].wages, 1200);
  });

  it("test_ledger_digest_recalculate_flag", async () => {
    const { db, path } = await scratchDb("digest");
    const server = createTaxServer(path);
    assert.equal(await server.ledgerReady, true);

    const id = await newReturn(server, { tax_year: 2025 });
    await addW2(server, id, 60000);
    const first = await callTool(server, "crow_tax_calculate", { return_id: id });
    assert.ok(!first.isError, first.content[0].text);

    // The stored result carries the digest of the ledger it was calculated from.
    const stored = await readStoredResult(db, id);
    assert.match(String(stored.ledgerDigest), /^[0-9a-f]{64}$/, "the result carries a ledger digest");

    // A disposition lands in the ledger for the same household and year. It is a
    // broker's own row with the basis on it, so the year can be put on Form 8949 and the
    // calculation has a figure to read rather than a row to settle first.
    const keyring = await getKeyring(db, { key: KEY });
    await upsertRecord(db, keyring, "dispositions", {
      householdId: "default",
      source: "manual-entry",
      sourceRowId: "disp-digest-1",
      taxYear: 2025,
      disposedAt: "2025-07-08",
      proceeds: 900.25,
      costBasis: 700.5,
      box: "A",
      assetClass: "stock",
      reportedForm: "1099-B",
      reportedBasis: 700.5,
    });

    const current = await ledgerDigest(db, keyring, "default", 2025);
    assert.notEqual(current, stored.ledgerDigest, "the ledger no longer matches the stored result");
    assert.equal(recalculateNeeded(stored, current), true, "the return reads as needing a recalculation");
    assert.equal(recalculateNeeded(stored, stored.ledgerDigest), false);

    // Calculating again stores the new digest, and the flag clears.
    const second = await callTool(server, "crow_tax_calculate", { return_id: id });
    assert.ok(!second.isError, second.content[0].text);
    const recounted = await readStoredResult(db, id);
    assert.equal(recounted.ledgerDigest, current);
    assert.equal(
      recalculateNeeded(recounted, await ledgerDigest(db, keyring, "default", 2025)),
      false,
      "the flag clears once the return has been calculated again",
    );
  });

  it("test_migration_abort_keeps_the_server_usable", async () => {
    const { db, path } = await scratchDb("abort");
    await seedReturn(db, { id: "tr-abort", data: mk({ wages: 60000 }) });

    // The server passes CROW_TAX_LEDGER_BACKUP_DIR to migrateLedger as its
    // backupDir, so a folder that cannot be written aborts only the ledger part.
    const blocker = join(ROOT, "abort-blocker");
    writeFileSync(blocker, "synthetic text, not a folder");
    const savedBackupDir = process.env.CROW_TAX_LEDGER_BACKUP_DIR;
    process.env.CROW_TAX_LEDGER_BACKUP_DIR = join(blocker, "nested");

    let server;
    const stderr = [];
    const realError = console.error;
    // The MCP stream owns stdout, so the server reports on stderr.
    console.error = (...args) => { stderr.push(args.map((arg) => String(arg)).join(" ")); realError(...args); };
    try {
      server = createTaxServer(path);
      assert.equal(await server.ledgerReady, false, "the ledger migration aborted");
    } finally {
      console.error = realError;
      if (savedBackupDir === undefined) delete process.env.CROW_TAX_LEDGER_BACKUP_DIR;
      else process.env.CROW_TAX_LEDGER_BACKUP_DIR = savedBackupDir;
    }
    assert.ok(
      stderr.some((line) => /safety backup/i.test(line)),
      `stderr mentions the safety backup: ${JSON.stringify(stderr)}`,
    );

    // No ledger tables were made, and the return still loads and saves.
    const tables = (await db.execute({
      sql: "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'tax_lots'",
      args: [],
    })).rows;
    assert.equal(tables.length, 0, "no ledger tables without a migration");

    const calculated = await callTool(server, "crow_tax_calculate", { return_id: "tr-abort" });
    assert.ok(!calculated.isError, calculated.content[0].text);
    assert.ok(calculated.content[0].text.includes("Total tax"), calculated.content[0].text);

    const stored = await readStoredResult(db, "tr-abort");
    assert.ok(stored, "the result is stored");
    assert.equal(stored.ledgerDigest, undefined, "no digest is stored without a ledger");
  });
});