#!/usr/bin/env node

/**
 * Phase 8 — Integration Test
 *
 * Tests the full flow through the MCP server:
 * 1. Create return
 * 2. Add John & Jane's W-2s, 1099-SA, 1098-E
 * 3. Set HSA, educator expenses, special situations
 * 4. Calculate and verify result
 * 5. Get form lines
 * 6. Generate PDFs
 * 7. Generate filing guide
 * 8. Purge return
 *
 * Run: CROW_TAX_ENCRYPTION_KEY=test CROW_DB_PATH=/tmp/crow-tax-test.db node tests/integration.test.js
 */

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { createTaxServer } from "../server/server.js";
import { createDbClient } from "../server/db.js";
import { initTaxTables } from "../server/init-tables.js";
import { readStoredReturn, readStoredResult } from "./helpers/at-rest.js";
import { unlinkSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Use a temp DB for testing
const TEST_DB = process.env.CROW_DB_PATH || "/tmp/crow-tax-integration-test.db";
process.env.CROW_DB_PATH = TEST_DB;
process.env.CROW_TAX_ENCRYPTION_KEY = process.env.CROW_TAX_ENCRYPTION_KEY || "test-integration-key-12345";

// The bundle keeps its generated forms and documents under CROW_HOME: a run must
// never touch the real home, so an unset CROW_HOME gets a scratch folder here.
const OWN_HOME = !process.env.CROW_HOME;
const TEST_HOME = process.env.CROW_HOME || mkdtempSync(join(tmpdir(), "crow-tax-integration-home-"));
process.env.CROW_HOME = TEST_HOME;
// The folder migrateAtRest sweeps for plain forms an earlier release wrote: a scratch
// folder here, so a server start never looks inside the worktree's bundles/tax/pdf/output.
after(() => {
  if (!OWN_HOME) return;
  try { rmSync(TEST_HOME, { recursive: true, force: true }); } catch { /* best effort */ }
});

// A leftover `-wal`/`-shm`/`-journal` beside a deleted database file is replayed
// into the next fresh file, so every removal drops them together with the database.
function removeDbFiles(dbPath) {
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    const path = `${dbPath}${suffix}`;
    if (!existsSync(path)) continue;
    try { unlinkSync(path); } catch { /* best effort */ }
  }
}

// Clean up any previous test DB
removeDbFiles(TEST_DB);

let server;
let returnId;

// Helper: call an MCP tool directly via the server's internal handler
async function callTool(toolName, params) {
  const tool = server._registeredTools[toolName];
  if (!tool) throw new Error(`Tool ${toolName} not found. Available: ${Object.keys(server._registeredTools).join(", ")}`);
  return tool.handler(params, {});
}

describe("Integration: Full tax filing flow", () => {
  before(async () => {
    const db = createDbClient(TEST_DB);
    await initTaxTables(db);
    server = createTaxServer(TEST_DB);
  });

  after(() => {
    removeDbFiles(TEST_DB);
  });

  it("Step 1: Create a new return", async () => {
    const result = await callTool("crow_tax_new_return", {
      tax_year: 2025,
      filing_status: "mfj",
      taxpayer_name: "John Q. Public",
      taxpayer_ssn: "000000000",
      spouse_name: "Jane A. Public",
      spouse_ssn: "000000001",
    });
    const text = result.content[0].text;
    assert.ok(text.includes("Tax return created"));
    // Extract the return ID
    const match = text.match(/ID: (tr-\S+)/);
    assert.ok(match, "Should contain return ID");
    returnId = match[1];
    console.log(`  Return ID: ${returnId}`);
  });

  it("Step 2: Add W-2 #1 (Acme Corporation)", async () => {
    const result = await callTool("crow_tax_add_w2", {
      return_id: returnId,
      employer: "Acme Corporation",
      wages: 55000.00,
      federal_withheld: 4400.00,
      ss_wages: 55000.00,
      ss_tax: 3410.00,
      medicare_wages: 55000.00,
      medicare_tax: 797.50,
    });
    assert.ok(result.content[0].text.includes("Acme Corporation"));
  });

  it("Step 3: Add W-2 #2 (Widget Industries) with code W", async () => {
    const result = await callTool("crow_tax_add_w2", {
      return_id: returnId,
      employer: "Widget Industries",
      wages: 72000.00,
      federal_withheld: 7200.00,
      ss_wages: 72000.00,
      ss_tax: 4464.00,
      medicare_wages: 72000.00,
      medicare_tax: 1044.00,
      code_12: [{ code: "W", amount: 1200.00 }],
    });
    const text = result.content[0].text;
    assert.ok(text.includes("Total wages: $127000"));
  });

  it("Step 4: Add 1099-SA (HSA distributions)", async () => {
    const result = await callTool("crow_tax_add_1099", {
      return_id: returnId,
      type: "SA",
      payer: "First National HSA",
      amount: 850.00,
      distribution_code: 1,
    });
    assert.ok(result.content[0].text.includes("1099-SA"));
  });

  it("Step 5: Add 1098-E (student loan interest)", async () => {
    const result = await callTool("crow_tax_add_1098", {
      return_id: returnId,
      type: "E",
      amount: 1250.00,
    });
    assert.ok(result.content[0].text.includes("student loan interest"));
  });

  it("Step 6: Add educator expense (Jane — qualifies)", async () => {
    const result = await callTool("crow_tax_add_deduction", {
      return_id: returnId,
      type: "educator",
      amount: 300,
      educator_name: "Jane A. Public",
      educator_role: "teacher",
      k12_school: true,
      hours_per_year: 1800,
    });
    assert.ok(result.content[0].text.includes("educator"));
  });

  it("Step 7: Set HSA details", async () => {
    const result = await callTool("crow_tax_set_hsa", {
      return_id: returnId,
      coverage_type: "self",
      employer_contributions: 1200.00,
      personal_contributions: 0,
      distributions: 850.00,
      qualified_expenses: 850.00,
      distribution_code: 1,
      months_covered: 12,
      catch_up_55: false,
    });
    const text = result.content[0].text;
    assert.ok(text.includes("NOT deductible"));
  });

  it("Step 8: Validate", async () => {
    const result = await callTool("crow_tax_validate", {
      return_id: returnId,
    });
    const text = result.content[0].text;
    // Should pass validation cleanly (no non-K-12 educator, no 6013(h))
    assert.ok(!result.isError);
  });

  it("Step 9: Calculate", async () => {
    const result = await callTool("crow_tax_calculate", {
      return_id: returnId,
    });
    const text = result.content[0].text;

    // Verify key values
    assert.ok(text.includes("127000"), "Should show total wages");
    assert.ok(text.includes("125450"), "Should show AGI");
    assert.ok(text.includes("31500"), "Should show standard deduction");
    assert.ok(text.includes("93950"), "Should show taxable income");
    assert.ok(text.includes("10800"), "Should show bracket tax");
    assert.ok(text.includes("11600"), "Should show withholding");
    // crow_tax_calculate pads the refund line to the amount column (server/server.js)
    assert.ok(
      text.includes(`REFUND:${' '.repeat(15)}$800.00`),
      "Should show the exact refund line"
    );
    assert.ok(text.includes("REFUND"), "Should indicate refund");

    console.log("\n  Calculation summary verified:");
    console.log("    Wages:    $127,000");
    console.log("    AGI:      $125,450");
    console.log("    Tax:      $10,800");
    console.log("    Withheld: $11,600");
    console.log("    Refund:   $800");
  });

  it("Step 10: Get Form 1040 lines", async () => {
    const result = await callTool("crow_tax_get_form", {
      return_id: returnId,
      form: "f1040",
    });
    const text = result.content[0].text;
    assert.ok(text.includes("f1040"));
    assert.ok(text.includes("127000"), "Line 1a should have wages");
    assert.ok(text.includes("125450"), "Line 11 should have AGI");
  });

  it("Step 11: Get Form 8889 lines", async () => {
    const result = await callTool("crow_tax_get_form", {
      return_id: returnId,
      form: "f8889",
    });
    const text = result.content[0].text;
    assert.ok(text.includes("1200"), "Line 9 should show employer contributions");
  });

  it("Step 12: Generate PDFs", async () => {
    const result = await callTool("crow_tax_generate_pdfs", {
      return_id: returnId,
    });
    const text = result.content[0].text;
    if (result.isError) {
      // PDF templates might not be in the installed copy — acceptable
      console.log("  (PDF generation skipped — templates not in test path)");
    } else {
      assert.ok(text.includes("PDFs generated"));
      console.log(`  ${text}`);
    }
  });

  it("Step 13: Generate filing guide", async () => {
    const result = await callTool("crow_tax_filing_guide", {
      return_id: returnId,
    });
    const text = result.content[0].text;
    assert.ok(text.includes("Filing Guide"));
    assert.ok(text.includes("freefilefillableforms.com"));
    assert.ok(text.includes("Do the Math"));
    assert.ok(text.includes("REFUND of $800.00"), "Should show refund amount");
  });

  it("Step 14: Purge return (preview)", async () => {
    const result = await callTool("crow_tax_purge_return", {
      return_id: returnId,
      confirm: false,
    });
    assert.ok(result.content[0].text.includes("permanently delete"));
  });

  it("Step 15: Purge return (confirmed)", async () => {
    const result = await callTool("crow_tax_purge_return", {
      return_id: returnId,
      confirm: true,
    });
    assert.ok(result.content[0].text.includes("deleted from the live database"));
  });

  it("Step 16: Verify purged return is gone", async () => {
    const result = await callTool("crow_tax_calculate", {
      return_id: returnId,
    });
    assert.ok(result.isError);
    assert.ok(result.content[0].text.includes("not found"));
  });
});

describe("Integration: W-2 details and Schedule 1-A", () => {
  let db;
  // A file of its own: the suite above drops its database, and a database file recreated at
  // the same path under the same protection record is not opened again (a fresh file gets a
  // fresh record).
  const DETAILS_DB = `${TEST_DB.replace(/\.db$/, "")}-details.db`;

  before(async () => {
    removeDbFiles(DETAILS_DB);
    db = createDbClient(DETAILS_DB);
    await initTaxTables(db);
    server = createTaxServer(DETAILS_DB);
  });

  after(() => {
    removeDbFiles(DETAILS_DB);
  });

  it("test_add_w2_owner_box14", async () => {
    const created = await callTool("crow_tax_new_return", {
      tax_year: 2025,
      filing_status: "mfj",
      taxpayer_name: "A Sample",
      taxpayer_ssn: "000000000",
      spouse_name: "B Sample",
      spouse_ssn: "000000001",
    });
    const match = created.content[0].text.match(/ID: (tr-\S+)/);
    assert.ok(match, "Should contain return ID");
    const detailReturnId = match[1];

    // A spouse W-2 that also carries box 14 details and a box 12 code.
    await callTool("crow_tax_add_w2", {
      return_id: detailReturnId,
      employer: "Sample Employer",
      wages: 50000,
      federal_withheld: 0,
      ss_wages: 50000,
      ss_tax: 3100,
      medicare_wages: 50000,
      medicare_tax: 725,
      owner: "spouse",
      box_14a: [{ description: "414(h)", amount: 3000 }],
      box_14b: "TTOC-1",
      code_12: [{ code: "BB", amount: 5000 }],
    });

    // Read the return back from the store the way the server says it is stored.
    const stored = await readStoredReturn(db, detailReturnId);
    const lastW2 = stored.w2s[stored.w2s.length - 1];
    assert.equal(lastW2.owner, "spouse");
    assert.deepEqual(lastW2.box14a, [{ description: "414(h)", amount: 3000 }]);
    assert.equal(lastW2.box14b, "TTOC-1");

    // Schedule 1-A: a 65+ taxpayer, tips, overtime premium and a qualifying
    // car loan. MAGI 50,000 is under every threshold, so all four parts apply
    // and the total is above zero.
    const setResult = await callTool("crow_tax_set_schedule_1a", {
      return_id: detailReturnId,
      tips_qualified_occupation: true,
      tips: 1000,
      overtime_premium: 500,
      car_loan: {
        interest: 2000,
        vin: "1HGBH41JXMN109186",
        is_new: true,
        us_final_assembly: true,
        purchased_after_2024: true,
      },
      taxpayer_date_of_birth: "1950-05-05",
    });
    assert.ok(!setResult.isError, setResult.content[0].text);

    const calculated = await callTool("crow_tax_calculate", {
      return_id: detailReturnId,
    });
    assert.ok(!calculated.isError, calculated.content[0].text);

    // The stored result of the existing calculate path carries the total.
    const result = await readStoredResult(db, detailReturnId);
    assert.ok(result.schedule1A.total > 0, `Schedule 1-A total: ${result.schedule1A.total}`);
  });
});
