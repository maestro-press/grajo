#!/usr/bin/env node

/**
 * Crow Tax — what the server does with a saved result the ledger has moved past, and the
 * choice between the household's ledger and the capital-gain entries typed in on a return.
 *
 * What these tests describe:
 *   - a calculation that comes back with no result for a ledger reason (a blocked row)
 *     clears the saved result, so nothing stale is left to make forms from, and the two
 *     tools that make forms refuse in plain words;
 *   - a ledger change with no recalculation after it is the same refusal, with the saved
 *     result left as it was;
 *   - a fresh calculation lets the filing guide answer, and the guide lists Schedule D for
 *     a year whose only ledger rows are Exception-1 rows;
 *   - the source tool stores the choice, clears the result the choice no longer matches,
 *     refuses a value that is neither choice, and refuses a filed return;
 *   - with both sides carrying capital gains the calculation refuses until the choice is
 *     made, and then uses only the side that was chosen;
 *   - the server module behind the tool answers the same way on its own.
 *
 * Every value here is synthetic, and the hand arithmetic for every expected number is in
 * the comment above its assert.
 *
 * Run: node --test tests/t2c-fix2-server.test.js
 */

import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The server reads the key when it seals a return, so any value is fine here.
const KEY = "test-key-ffffffffffffffff";
process.env.CROW_TAX_ENCRYPTION_KEY = KEY;
delete process.env.CROW_TAX_ENCRYPTION_KEY_PREVIOUS;
delete process.env.CROW_TAX_LEDGER_BACKUP_DIR;

const ROOT = mkdtempSync(join(tmpdir(), "crow-tax-fix2-server-"));
process.env.CROW_HOME = join(ROOT, "home");
mkdirSync(process.env.CROW_HOME, { recursive: true });
// The folder migrateAtRest sweeps for plain forms an earlier release wrote: a scratch
// folder here, so no test ever looks inside the worktree.

import { createTaxServer } from "../server/server.js";
import { createDbClient } from "../server/db.js";
import { initTaxTables } from "../server/init-tables.js";
import { getKeyring, listOutputs, taxOutputDir } from "../server/at-rest.js";
import { ledgerDigest, recalculateNeeded, upsertRecord } from "../server/ledger-db.js";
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
    source: "fix2-test",
    sourceRowId,
    name,
    accountType: "taxable",
    owner: "taxpayer",
  });
  return written.id;
}

/**
 * One row in the household's ledger the broker reported with the basis on the form (box A):
 * 100 units of ACME bought for 1,000 on 2025-06-01 and sold for 1,300 on 2025-09-01 —
 * 1,300 - 1,000 = +300, short term, so the row is an Exception 1 row on Schedule D line 1a
 * and no page of Form 8949 is made for it. The sale records its asset class, so the year
 * answers the digital-asset question: ACME is stock, not a digital asset.
 */
async function seedBoxASale(db, keyring, tag) {
  const accountId = await seedAccount(db, keyring, `acct-${tag}`, "Sample Brokerage");
  await upsertRecord(db, keyring, "dispositions", {
    householdId: "default",
    source: "fix2-test",
    sourceRowId: `sale-box-a-${tag}`,
    accountId,
    asset: "ACME",
    assetClass: "stock",
    units: 100,
    disposedAt: "2025-09-01",
    proceeds: 1300,
    reportedForm: "1099-B",
    box: "A",
    reportedBasis: 1000,
    basisReported: true,
    acquiredAt: "2025-06-01",
    term: "short",
  });
  return accountId;
}

/** The stored row of one return, for its status column. */
async function returnRow(db, id) {
  const rows = (await db.execute({ sql: "SELECT * FROM tax_returns WHERE id = ?", args: [id] })).rows;
  return rows[0] ?? null;
}

describe("Crow Tax — a saved result the ledger has moved past", () => {
  it("test_blocked_calculation_clears_the_saved_result", async () => {
    const { db, path } = await scratchDb("cleared");
    const server = createTaxServer(path);
    assert.equal(await server.ledgerReady, true);

    const id = await newReturn(server);
    await addW2(server, id, 60000);
    const keyring = await getKeyring(db, { key: KEY });
    const accountId = await seedBoxASale(db, keyring, "cleared");

    const calculated = await callTool(server, "crow_tax_calculate", { return_id: id });
    assert.ok(!calculated.isError, calculated.content[0].text);
    // The ledger's one row is 1,300 - 1,000 = +300, so 1040 line 7 takes the 300 whole.
    assert.match(calculated.content[0].text, /Capital gains:\s+\$300\.00/);
    assert.ok(await readStoredResult(db, id), "the good calculation is saved");

    // Then a sale of 100 units of BETA that no lot stands behind: the basis is not
    // recorded, so the row cannot be put on the form. It records its asset class too, so
    // the missing basis is the only thing wrong with the year.
    await upsertRecord(db, keyring, "dispositions", {
      householdId: "default",
      source: "fix2-test",
      sourceRowId: "sale-no-basis-cleared",
      accountId,
      asset: "BETA",
      assetClass: "stock",
      units: 100,
      disposedAt: "2025-10-01",
      proceeds: 2000,
      reportedForm: "none",
      box: "unknown",
    });

    const blocked = await callTool(server, "crow_tax_calculate", { return_id: id });
    assert.equal(blocked.isError, true, blocked.content[0].text);
    assert.match(blocked.content[0].text, /basis/i);

    // Nothing stale is left behind: the saved result is gone and the return is a draft.
    assert.equal(await readStoredResult(db, id), null, "the blocked calculation cleared the saved result");
    assert.equal(String((await returnRow(db, id)).status), "draft");

    const pdfs = await callTool(server, "crow_tax_generate_pdfs", { return_id: id });
    assert.equal(pdfs.isError, true, pdfs.content[0].text);
    assert.match(pdfs.content[0].text, /out of date or missing/);
    const guide = await callTool(server, "crow_tax_filing_guide", { return_id: id });
    assert.equal(guide.isError, true, guide.content[0].text);
    assert.match(guide.content[0].text, /out of date or missing/);
    assert.deepEqual(await listOutputs(taxOutputDir(), id), [], "no form was generated");
  });

  it("test_ledger_change_without_recalculating_refuses_forms", async () => {
    const { db, path } = await scratchDb("ledger-moved");
    const server = createTaxServer(path);
    assert.equal(await server.ledgerReady, true);

    const id = await newReturn(server);
    await addW2(server, id, 60000);
    const keyring = await getKeyring(db, { key: KEY });
    const accountId = await seedBoxASale(db, keyring, "moved");

    const calculated = await callTool(server, "crow_tax_calculate", { return_id: id });
    assert.ok(!calculated.isError, calculated.content[0].text);
    const saved = await readStoredResult(db, id);
    assert.ok(saved, "the good calculation is saved");

    // The ledger moves: another lot is recorded, and nothing is recalculated.
    await upsertRecord(db, keyring, "lots", {
      householdId: "default",
      source: "fix2-test",
      sourceRowId: "lot-later-moved",
      accountId,
      asset: "LATER",
      assetClass: "stock",
      units: 10,
      acquiredAt: "2025-02-01",
      cost: 100,
      fees: 0,
      acquisitionType: "buy",
      covered: false,
    });

    // The saved result was worked out from a different ledger.
    const digest = await ledgerDigest(db, keyring, "default", 2025);
    assert.equal(recalculateNeeded(await readStoredResult(db, id), digest), true);
    assert.ok(await readStoredResult(db, id), "the change alone does not clear the saved result");

    const pdfs = await callTool(server, "crow_tax_generate_pdfs", { return_id: id });
    assert.equal(pdfs.isError, true, pdfs.content[0].text);
    assert.match(pdfs.content[0].text, /out of date or missing/);
    const guide = await callTool(server, "crow_tax_filing_guide", { return_id: id });
    assert.equal(guide.isError, true, guide.content[0].text);
    assert.match(guide.content[0].text, /out of date or missing/);
    assert.deepEqual(await listOutputs(taxOutputDir(), id), [], "no form was generated");
  });

  it("test_fresh_calculation_lets_the_filing_guide_answer", async () => {
    const { db, path } = await scratchDb("guide-fresh");
    const server = createTaxServer(path);
    assert.equal(await server.ledgerReady, true);

    const id = await newReturn(server);
    await addW2(server, id, 60000);
    const keyring = await getKeyring(db, { key: KEY });
    await seedBoxASale(db, keyring, "guide-fresh");

    const calculated = await callTool(server, "crow_tax_calculate", { return_id: id });
    assert.ok(!calculated.isError, calculated.content[0].text);

    const guide = await callTool(server, "crow_tax_filing_guide", { return_id: id });
    assert.ok(!guide.isError, guide.content[0].text);
    const said = guide.content[0].text;
    // The year's only ledger row is on Schedule D line 1a, so the guide sends the person
    // to Schedule D even though no page of Form 8949 is filled.
    assert.match(said, /scheduleD|Schedule D/, "the guide lists Schedule D for the year");
    assert.match(said, /f1040/, "the guide still ends with Form 1040");
  });
});

describe("Crow Tax — which side the capital gains come from", () => {
  it("test_capital_gains_source_tool_stores_the_choice", async () => {
    const { db, path } = await scratchDb("gains-source-tool");
    const server = createTaxServer(path);
    assert.equal(await server.ledgerReady, true);

    const id = await newReturn(server);
    await addW2(server, id, 60000);
    const calculated = await callTool(server, "crow_tax_calculate", { return_id: id });
    assert.ok(!calculated.isError, calculated.content[0].text);
    assert.ok(await readStoredResult(db, id), "the calculation is saved first");

    const manual = await callTool(server, "crow_tax_set_capital_gains_source", {
      return_id: id,
      source: "manual",
    });
    assert.ok(!manual.isError, manual.content[0].text);
    assert.match(manual.content[0].text, /crow_tax_calculate/, "the answer says to recalculate");
    assert.equal((await readStoredReturn(db, id)).capitalGainsSource, "manual");
    assert.equal(await readStoredResult(db, id), null, "the saved result no longer matches the choice");

    const ledgerChoice = await callTool(server, "crow_tax_set_capital_gains_source", {
      return_id: id,
      source: "ledger",
    });
    assert.ok(!ledgerChoice.isError, ledgerChoice.content[0].text);
    assert.equal((await readStoredReturn(db, id)).capitalGainsSource, "ledger");

    // A value that is neither choice is refused, and nothing changes.
    let refused = false;
    let badText = "";
    try {
      const answer = await callTool(server, "crow_tax_set_capital_gains_source", {
        return_id: id,
        source: "both",
      });
      refused = answer.isError === true;
      badText = String(answer.content?.[0]?.text ?? "");
    } catch (err) {
      refused = true;
      badText = String(err?.message ?? "");
    }
    assert.equal(refused, true, `a source that is neither ledger nor manual is refused: ${badText}`);
    assert.equal((await readStoredReturn(db, id)).capitalGainsSource, "ledger", "a refused value changes nothing");

    // A filed return is frozen, choice included.
    const marked = await callTool(server, "crow_tax_mark_filed", { return_id: id });
    assert.ok(!marked.isError, marked.content[0].text);
    const filed = await callTool(server, "crow_tax_set_capital_gains_source", {
      return_id: id,
      source: "manual",
    });
    assert.equal(filed.isError, true, filed.content[0].text);
    assert.match(filed.content[0].text, /filed/i);
    assert.equal((await readStoredReturn(db, id)).capitalGainsSource, "ledger", "the filed return keeps its choice");
  });

  it("test_capital_gains_source_ends_the_conflict", async () => {
    const { db, path } = await scratchDb("gains-source-conflict");
    const server = createTaxServer(path);
    assert.equal(await server.ledgerReady, true);

    const id = await newReturn(server);
    await addW2(server, id, 60000);
    const keyring = await getKeyring(db, { key: KEY });
    // The ledger's side: 1,300 - 1,000 = +300 short term.
    await seedBoxASale(db, keyring, "conflict");
    // The typed-in side: 5,000 - 1,000 = +4,000 long term.
    const typed = await callTool(server, "crow_tax_set_capital_gains", {
      return_id: id,
      transactions: [{
        description: "Typed-in lot",
        date_sold: "2025-05-01",
        proceeds: 5000,
        cost_basis: 1000,
        is_long_term: true,
      }],
    });
    assert.ok(!typed.isError, typed.content[0].text);

    const conflicted = await callTool(server, "crow_tax_calculate", { return_id: id });
    assert.equal(conflicted.isError, true, conflicted.content[0].text);
    assert.match(conflicted.content[0].text, /Choose one/);

    // The ledger's side once it is chosen: line 7 = 300 - 0 = 300, line 15 = 0,
    // line 16 = 0 + 300 = 300, so 1040 line 7 takes the 300.
    const ledgerChoice = await callTool(server, "crow_tax_set_capital_gains_source", {
      return_id: id,
      source: "ledger",
    });
    assert.ok(!ledgerChoice.isError, ledgerChoice.content[0].text);
    const fromLedger = await callTool(server, "crow_tax_calculate", { return_id: id });
    assert.ok(!fromLedger.isError, fromLedger.content[0].text);
    assert.match(fromLedger.content[0].text, /Capital gains:\s+\$300\.00/);
    assert.equal((await readStoredResult(db, id)).scheduleD.line15, 0);

    // The typed-in side once it is chosen: line 7 = 0, line 15 = 4,000 + 0 - 0 = 4,000,
    // line 16 = 0 + 4,000 = 4,000, so 1040 line 7 takes the 4,000.
    const manualChoice = await callTool(server, "crow_tax_set_capital_gains_source", {
      return_id: id,
      source: "manual",
    });
    assert.ok(!manualChoice.isError, manualChoice.content[0].text);
    const fromTypedIn = await callTool(server, "crow_tax_calculate", { return_id: id });
    assert.ok(!fromTypedIn.isError, fromTypedIn.content[0].text);
    assert.match(fromTypedIn.content[0].text, /Capital gains:\s+\$4000\.00/);
    const stored = await readStoredResult(db, id);
    assert.equal(stored.scheduleD.line15, 4000);
    assert.equal(stored.form8949, undefined, "the typed-in side carries no Form 8949");
  });

  it("test_set_capital_gains_source_module_answers_the_same_way", async () => {
    const { db, path } = await scratchDb("gains-source-module");
    const server = createTaxServer(path);
    assert.equal(await server.ledgerReady, true);

    const id = await newReturn(server);
    await addW2(server, id, 60000);
    const calculated = await callTool(server, "crow_tax_calculate", { return_id: id });
    assert.ok(!calculated.isError, calculated.content[0].text);
    assert.ok(await readStoredResult(db, id), "a result is saved before the choice is made");

    const keyring = await getKeyring(db, { key: KEY });
    const { setCapitalGainsSource } = await import("../server/gains-source.js");
    assert.equal(typeof setCapitalGainsSource, "function");

    const chosen = await setCapitalGainsSource(db, keyring, { returnId: id, source: "manual" });
    assert.equal(chosen.ok, true, chosen.message);
    assert.equal(chosen.source, "manual");
    assert.equal((await readStoredReturn(db, id)).capitalGainsSource, "manual");
    assert.equal(await readStoredResult(db, id), null, "the saved result no longer matches the choice");
    assert.equal(String((await returnRow(db, id)).status), "draft");

    // A return that is not there is refused in plain words rather than thrown.
    const missing = await setCapitalGainsSource(db, keyring, { returnId: "tr-not-there", source: "manual" });
    assert.equal(missing.ok, false);
    assert.equal(typeof missing.message, "string");
    assert.ok(missing.message.length > 0, "the refusal says something");
  });
});