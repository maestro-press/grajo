/**
 * Crow Tax — T1c review fixes: input validation, the age that comes from a date
 * of birth, the QBI limit after the Schedule 1-A total, the Schedule 1-A form
 * lines, the 2026 tips note, and whose W-2 a document is.
 *
 * Run: node --test tests/t1c-review-fixes.test.js
 */

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

// The server reads the key when it seals a return, so any value is fine here.
process.env.CROW_TAX_ENCRYPTION_KEY = process.env.CROW_TAX_ENCRYPTION_KEY || "test-t1c-review-fixes-key";

// A scratch instance home when this run has none: nothing here may touch the real one.
import "./helpers/era-home.js";

import { loadTables } from "../engine/index.js";
import { getFormLines, FORM_REGISTRY } from "../engine/forms/index.js";
import { TaxReturn } from "../engine/schema.js";
import { createTaxServer } from "../server/server.js";
import { createDbClient } from "../server/db.js";
import { initTaxTables } from "../server/init-tables.js";
import { mk, makeW2, calc } from "./helpers/builders.js";
import { readStoredReturn } from "./helpers/at-rest.js";
import { aadFor, getKeyring, sealJson } from "../server/at-rest.js";

// Each server suite gets its own scratch folder and database file.
const TOOL_TMP = mkdtempSync(join(tmpdir(), "crow-tax-t1c-tools-"));
const TOOL_DB = join(TOOL_TMP, "tools.db");
// The folder migrateAtRest sweeps for plain forms an earlier release wrote: a scratch
// folder here, so a server start never looks inside the worktree's bundles/tax/pdf/output.
const LEGACY_PDF_TMP = mkdtempSync(join(tmpdir(), "crow-tax-t1c-legacy-pdf-"));
after(() => { try { rmSync(LEGACY_PDF_TMP, { recursive: true, force: true }); } catch { /* best effort */ } });
const DOCS_TMP = mkdtempSync(join(tmpdir(), "crow-tax-t1c-docs-"));
const DOCS_DB = join(DOCS_TMP, "documents.db");

// One 17-character VIN, the length a real one has.
const VIN = "1HGBH41JXMN109186";

// A taxpayer born in 1950 is 65 or older for every year these tests use.
const OLDER = { name: "A Sample", ssn: "000000000", dateOfBirth: "1950-05-05" };

// Car-loan data with every statutory condition met unless a case overrides one.
function carLoan(overrides = {}) {
  return {
    interest: 4000,
    vin: VIN,
    isNew: true,
    usFinalAssembly: true,
    purchasedAfter2024: true,
    eligibilityConfirmed: true,
    ...overrides,
  };
}

function paper(result, line) {
  return result.workPapers.find(w => w.line === line);
}

// --- Engine-only tests: no server, no database ------------------------------

describe("T1c review fixes — dates of birth", () => {
  it("test_dob_must_be_iso_and_a_real_calendar_date", () => {
    const withDob = (dateOfBirth) => mk({
      wages: 1000,
      taxpayer: { name: "A Sample", ssn: "000000000", dateOfBirth },
    });

    // An American-style date is not the ISO shape the return stores.
    const slash = TaxReturn.safeParse(withDob("12/31/1985"));
    assert.equal(slash.success, false);
    assert.match(slash.error.issues.map(i => i.message).join(" "), /YYYY-MM-DD/);

    // ISO-shaped but February 1985 had 28 days: not a real calendar date.
    const feb30 = TaxReturn.safeParse(withDob("1985-02-30"));
    assert.equal(feb30.success, false);
    assert.match(feb30.error.issues.map(i => i.message).join(" "), /YYYY-MM-DD/);

    // A real ISO date passes as it stands.
    const good = TaxReturn.safeParse(withDob("1985-12-31"));
    assert.equal(good.success, true);
    assert.equal(good.data.taxpayer.dateOfBirth, "1985-12-31");

    // An absent date of birth is still allowed: the 65+ flag stands in for it.
    const none = TaxReturn.safeParse(mk({ wages: 1000, taxpayer: { name: "A Sample", ssn: "000000000" } }));
    assert.equal(none.success, true);
    assert.equal(none.data.taxpayer.dateOfBirth, undefined);
  });

  it("test_dob_age_boundary_senior_deduction", () => {
    // TY2025 reads a date of birth before 1961-01-02 as 65 by the end of the year.
    // MAGI 50,000 is under the 75,000 threshold, so the full 6,000 applies.
    const jan1 = calc(mk({ wages: 50000, taxpayer: { ...OLDER, dateOfBirth: "1961-01-01" } }));
    assert.equal(jan1.schedule1A.senior.eligiblePersons, 1);
    assert.equal(jan1.schedule1A.senior.amount, 6000);

    // One day later (1961-01-02) the cut-off is not met, so nothing applies.
    const jan2 = calc(mk({ wages: 50000, taxpayer: { ...OLDER, dateOfBirth: "1961-01-02" } }));
    assert.equal(jan2.schedule1A.senior.eligiblePersons, 0);
    assert.equal(jan2.schedule1A.senior.amount, 0);
  });

  it("test_std_deduction_age_comes_from_date_of_birth", () => {
    const tables = loadTables(2025);

    // TY2025 single: 15,750 base + the 2,000 additional amount for 65+ = 17,750.
    const older = calc(mk({ wages: 50000, taxpayer: OLDER }));
    assert.equal(older.deduction.usesItemized, false);
    assert.equal(
      older.deduction.chosen,
      tables.standardDeduction.single + tables.additionalStandardDeduction.single
    );
    // MAGI 50,000 is under the 75,000 threshold: the full 6,000 senior amount.
    assert.equal(older.schedule1A.senior.amount, 6000);

    // The same return with a 1990 date of birth: base 15,750 and no senior amount.
    const younger = calc(mk({
      wages: 50000,
      taxpayer: { name: "A Sample", ssn: "000000000", dateOfBirth: "1990-01-01" },
    }));
    assert.equal(younger.deduction.chosen, tables.standardDeduction.single);
    assert.equal(younger.schedule1A.senior.amount, 0);

    // The gap between the two is exactly the table's 65+ addition.
    assert.equal(older.deduction.chosen - younger.deduction.chosen, tables.additionalStandardDeduction.single);
  });

  it("test_date_of_birth_wins_over_the_65_flag", () => {
    const tables = loadTables(2025);

    // Flagged 65+ but born in 1990: the date of birth wins, so the additional
    // amount does not apply and the senior part gives nothing. The work papers
    // have to say why the flag was not used.
    const mismatched = calc(mk({
      wages: 50000,
      taxpayer: { name: "A Sample", ssn: "000000000", dateOfBirth: "1990-01-01" },
      specialSituations: { over65Taxpayer: true },
    }));
    assert.equal(mismatched.deduction.chosen, tables.standardDeduction.single);
    assert.equal(mismatched.schedule1A.senior.amount, 0);
    const mismatchText = mismatched.workPapers.map(w => w.explanation).join("\n");
    assert.match(mismatchText, /date of birth/i);
    assert.match(mismatchText, /65/);

    // No date of birth at all: the flag stands in, so the additional amount
    // applies and there is no mismatch to report.
    const flagged = calc(mk({
      wages: 50000,
      taxpayer: { name: "A Sample", ssn: "000000000" },
      specialSituations: { over65Taxpayer: true },
    }));
    assert.equal(
      flagged.deduction.chosen,
      tables.standardDeduction.single + tables.additionalStandardDeduction.single
    );
    assert.equal(flagged.schedule1A.senior.amount, 6000);
    const flaggedText = flagged.workPapers.map(w => w.explanation).join("\n");
    assert.doesNotMatch(flaggedText, /mismatch|disagree|does not match|does not agree|conflict/i);
  });

  it("test_mfj_spouse_date_of_birth_adds_the_additional_amount", () => {
    const tables = loadTables(2025);

    // MFJ, the taxpayer born 1990 and the spouse born 1950: base 31,500 plus the
    // 1,600 additional amount for the one spouse who is 65 by year end = 33,100.
    const olderSpouseRaw = mk({
      fs: "mfj",
      wages: 100000,
      taxpayer: { name: "A Sample", ssn: "000000000", dateOfBirth: "1990-01-01" },
    });
    olderSpouseRaw.spouse = { ...olderSpouseRaw.spouse, dateOfBirth: "1950-05-05" };
    const olderSpouse = calc(olderSpouseRaw);
    assert.equal(
      olderSpouse.deduction.chosen,
      tables.standardDeduction.mfj + tables.additionalStandardDeduction.mfj
    );
    // MAGI 100,000 is under the 150,000 joint threshold: 6,000 for one person.
    assert.equal(olderSpouse.schedule1A.senior.eligiblePersons, 1);
    assert.equal(olderSpouse.schedule1A.senior.amount, 6000);

    // Neither spouse is 65: the base 31,500 only.
    const youngRaw = mk({
      fs: "mfj",
      wages: 100000,
      taxpayer: { name: "A Sample", ssn: "000000000", dateOfBirth: "1990-01-01" },
    });
    youngRaw.spouse = { ...youngRaw.spouse, dateOfBirth: "1992-01-01" };
    const young = calc(youngRaw);
    assert.equal(young.deduction.chosen, tables.standardDeduction.mfj);
    assert.equal(young.schedule1A.senior.amount, 0);
  });
});

describe("T1c review fixes — QBI after the Schedule 1-A total", () => {
  it("test_qbi_limit_uses_taxable_income_after_schedule1a", () => {
    // TY2025 single, no wages, Schedule C net profit 80,000, taxpayer born
    // 1950-05-05 (65 by year end), nothing else on the return.
    //
    // SE earnings = 80,000 x 0.9235 = 73,880
    // SE tax     = 73,880 x 12.4% (SS, both halves) = 9,161.12
    //            + 73,880 x 2.9%  (Medicare)        = 2,142.52  -> 11,303.64
    // Deductible half = 11,303.64 / 2 = 5,651.82
    // AGI = 80,000 - 5,651.82 = 74,348.18
    // Standard deduction = 15,750 base + 2,000 (65+) = 17,750
    // Schedule 1-A: MAGI 74,348.18 is under 75,000, so the senior amount is
    //   the full 6,000 and the total is 6,000.
    // Taxable income before QBI = 74,348.18 - 17,750 - 6,000 = 50,598.18
    // QBI = 20% of the lower of 80,000 and 50,598.18 = 20% x 50,598.18
    //     = 10,119.636, rounded down to 10,119.
    const raw = mk({
      wages: 0,
      w2s: [],
      taxpayer: OLDER,
      selfEmployment: {
        grossReceipts: 80000,
        costOfGoodsSold: 0,
        expenses: {},
        homeOfficeDeduction: 0,
      },
    });
    const result = calc(raw);

    // The preconditions the QBI line is built on.
    assert.equal(result.income.schedCNetProfit, 80000);
    assert.equal(result.agi, 74348.18);
    assert.equal(result.deduction.usesItemized, false);
    assert.equal(result.deduction.chosen, 17750);
    assert.equal(result.schedule1A.senior.amount, 6000);
    assert.equal(result.schedule1A.total, 6000);
    const taxableBeforeQbi = 74348.18 - 17750 - 6000;
    assert.equal(Math.round(taxableBeforeQbi * 100) / 100, 50598.18);

    // 20% of the net profit is 16,000, so the taxable-income limit binds.
    assert.equal(result.deduction.qbiDeduction, 10119);
    // Leaving the Schedule 1-A total out would give 20% x 56,598.18 = 11,319,
    // so this figure is exactly what the subtraction of the 6,000 changes.
    assert.notEqual(result.deduction.qbiDeduction, 11319);

    // Taxable income = 74,348.18 - 17,750 - 10,119 - 6,000 = 40,479.18, floored
    // to whole dollars.
    assert.equal(result.taxableIncome, 40479);
  });
});

describe("T1c review fixes — Schedule 1-A form lines", () => {
  it("test_schedule1a_form_lines_and_fill_by_hand", () => {
    // Single, wages 60,000 (MAGI 60,000, under every threshold), taxpayer born
    // 1950-05-05: senior 6,000; tips 5,000 (25,000 cap, no phase-out);
    // overtime premium 3,000 (12,500 cap, no phase-out); car-loan interest
    // 4,000 (10,000 cap, no phase-out). Total 5,000 + 3,000 + 4,000 + 6,000
    // = 18,000.
    const raw = mk({
      wages: 60000,
      taxpayer: OLDER,
      schedule1A: {
        tipsQualifiedOccupation: true,
        tips: 5000,
        overtimePremium: 3000,
        carLoan: carLoan({ interest: 4000 }),
      },
    });
    const parsed = TaxReturn.parse(raw);
    const result = calc(raw);

    assert.equal(result.schedule1A.tips.amount, 5000);
    assert.equal(result.schedule1A.overtime.amount, 3000);
    assert.equal(result.schedule1A.carLoan.amount, 4000);
    assert.equal(result.schedule1A.senior.amount, 6000);
    assert.equal(result.schedule1A.total, 18000);

    const lines = getFormLines("schedule1a", result, parsed);
    assert.equal(lines["13"], result.schedule1A.tips.amount);
    assert.equal(lines["13"], 5000);
    assert.equal(lines["21"], result.schedule1A.overtime.amount);
    assert.equal(lines["21"], 3000);
    assert.equal(lines["30"], result.schedule1A.carLoan.amount);
    assert.equal(lines["30"], 4000);
    assert.equal(lines["37"], result.schedule1A.senior.amount);
    assert.equal(lines["37"], 6000);
    assert.equal(lines["38"], result.schedule1A.total);
    assert.equal(lines["38"], lines["13"] + lines["21"] + lines["30"] + lines["37"]);
    assert.equal(lines["vin"], VIN);
    assert.equal(lines._fillByHand, true);

    // The filled-by-hand form has no PDF template and says so in the registry.
    assert.equal(FORM_REGISTRY.schedule1a.fillByHand, true);
    assert.equal(FORM_REGISTRY.schedule1a.pdfTemplate, undefined);

    // A return with no car loan reports an empty VIN rather than dropping the key.
    const noCarRaw = mk({ wages: 60000, taxpayer: OLDER, schedule1A: { tipsQualifiedOccupation: true, tips: 1000 } });
    const noCarLines = getFormLines("schedule1a", calc(noCarRaw), TaxReturn.parse(noCarRaw));
    assert.equal(noCarLines["vin"], "");
    assert.equal(noCarLines["30"], 0);

    // TY2026 keeps the descriptive keys and is filled by hand as well.
    const raw26 = mk({
      year: 2026,
      wages: 60000,
      taxpayer: { name: "A Sample", ssn: "000000000", dateOfBirth: "1962-01-01" },
      schedule1A: {
        tipsQualifiedOccupation: true,
        tips: 5000,
        overtimePremium: 3000,
        carLoan: carLoan({ interest: 4000 }),
      },
    });
    const result26 = calc(raw26);
    const lines26 = getFormLines("schedule1a", result26, TaxReturn.parse(raw26));
    assert.equal(lines26._fillByHand, true);
    assert.equal(lines26.tips, result26.schedule1A.tips.amount);
    assert.equal(lines26.overtime, result26.schedule1A.overtime.amount);
    assert.equal(lines26.car_loan, result26.schedule1A.carLoan.amount);
    // MAGI 60,000 is under the 150,000 joint/single threshold: senior 6,000.
    assert.equal(lines26.senior, result26.schedule1A.senior.amount);
    assert.equal(lines26.total, result26.schedule1A.total);
    // 5,000 + 3,000 + 4,000 + 6,000 = 18,000.
    assert.equal(lines26.total, 18000);
  });
});

describe("T1c review fixes — car-loan conditions", () => {
  it("test_car_loan_vin_must_be_17_characters", () => {
    // 8 characters is not a VIN.
    const shortVin = TaxReturn.safeParse(mk({
      wages: 60000,
      schedule1A: { carLoan: carLoan({ vin: "SHORT123" }) },
    }));
    assert.equal(shortVin.success, false);

    // A 17-character VIN passes the schema.
    const goodVin = TaxReturn.safeParse(mk({
      wages: 60000,
      schedule1A: { carLoan: carLoan() },
    }));
    assert.equal(goodVin.success, true);
  });

  it("test_car_loan_eligibility_not_confirmed_gives_nothing", () => {
    // Every flag true except the eligibility confirmation: nothing is allowed,
    // and the work paper names the two facts the confirmation covers.
    const notConfirmed = calc(mk({
      wages: 60000,
      schedule1A: { carLoan: carLoan({ interest: 5000, eligibilityConfirmed: false }) },
    }));
    assert.equal(notConfirmed.schedule1A.carLoan.amount, 0);
    const text = paper(notConfirmed, "schedule1A.carLoan").explanation;
    assert.match(text, /first lien/i);
    assert.match(text, /personal use/i);

    // Confirmed: MAGI 60,000 is under the 100,000 threshold, so all 5,000 of the
    // interest is allowed (10,000 cap, no phase-out).
    const confirmed = calc(mk({
      wages: 60000,
      schedule1A: { carLoan: carLoan({ interest: 5000 }) },
    }));
    assert.equal(confirmed.schedule1A.carLoan.amount, 5000);
  });
});

describe("T1c review fixes — 2026 tips note", () => {
  it("test_ty2026_tips_note_mentions_box12_tp", () => {
    // TY2026 single, wages 60,000, a W-2 with box 12 code TP of 1,000 and the
    // tipped occupation flagged: MAGI 60,000 is under the 150,000 threshold, so
    // the 1,000 counts and 1,000 is deducted.
    const result = calc(mk({
      year: 2026,
      wages: 60000,
      w2s: [{ ...makeW2({ wages: 60000 }), code12: [{ code: "TP", amount: 1000 }] }],
      schedule1A: { tipsQualifiedOccupation: true },
    }));
    assert.equal(result.schedule1A.tips.amount, 1000);

    // The tips work paper has to say where the amount came from and that it must
    // not also be typed in by hand. The implementation's sentence:
    // "Tips already on a W-2 (box 12 code TP) are counted automatically: do not
    //  enter them again by hand."
    const tips = paper(result, "schedule1A.tips");
    assert.ok(tips, "the tips work paper should exist");
    assert.match(tips.explanation, /code TP/);
    assert.match(tips.explanation, /box 12 code TP/);
    assert.match(tips.explanation, /do not enter them again/);
  });
});

// --- Tool-level tests: the handlers validate their own params ----------------

describe("T1c review fixes — tool handlers validate their params", () => {
  let server;
  let db;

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

  async function loadStoredReturn(id) {
    return readStoredReturn(db, id);
  }

  before(async () => {
    db = createDbClient(TOOL_DB);
    await initTaxTables(db);
    server = createTaxServer(TOOL_DB);
  });

  after(() => {
    try { rmSync(TOOL_TMP, { recursive: true, force: true }); } catch {}
  });

  it("test_set_schedule_1a_rejects_bad_dates_of_birth", async () => {
    const id = await newReturn();

    for (const bad of ["12/31/1985", "1985-02-30"]) {
      const rejected = await callTool("crow_tax_set_schedule_1a", {
        return_id: id,
        taxpayer_date_of_birth: bad,
      });
      assert.equal(rejected.isError, true, `${bad} should be rejected`);
    }

    // Nothing was stored by the rejected calls.
    const untouched = await loadStoredReturn(id);
    assert.equal(untouched.taxpayer.dateOfBirth, undefined);

    // A real ISO date is accepted and stored.
    const accepted = await callTool("crow_tax_set_schedule_1a", {
      return_id: id,
      taxpayer_date_of_birth: "1985-12-31",
    });
    assert.ok(!accepted.isError, accepted.content?.[0]?.text);
    const stored = await loadStoredReturn(id);
    assert.equal(stored.taxpayer.dateOfBirth, "1985-12-31");
  });

  it("test_set_schedule_1a_rejects_negative_amounts", async () => {
    const id = await newReturn();

    const negativeTips = await callTool("crow_tax_set_schedule_1a", { return_id: id, tips: -1 });
    assert.equal(negativeTips.isError, true);

    const negativeOvertime = await callTool("crow_tax_set_schedule_1a", { return_id: id, overtime_premium: -1 });
    assert.equal(negativeOvertime.isError, true);

    const negativeInterest = await callTool("crow_tax_set_schedule_1a", {
      return_id: id,
      car_loan: { interest: -1.25, vin: VIN },
    });
    assert.equal(negativeInterest.isError, true);

    // None of the three calls saved anything.
    const stored = await loadStoredReturn(id);
    const s1a = stored.schedule1A || {};
    assert.ok(!(s1a.tips > 0));
    assert.ok(!(s1a.overtimePremium > 0));
    assert.ok(!(s1a.carLoan?.interest > 0));
  });

  it("test_set_schedule_1a_rejects_a_spouse_date_of_birth_without_a_spouse", async () => {
    const id = await newReturn();

    const rejected = await callTool("crow_tax_set_schedule_1a", {
      return_id: id,
      spouse_date_of_birth: "1960-12-31",
    });
    assert.equal(rejected.isError, true);
    assert.match(rejected.content[0].text, /no spouse/i);
  });

  it("test_set_schedule_1a_rejects_a_short_vin", async () => {
    const id = await newReturn();

    const rejected = await callTool("crow_tax_set_schedule_1a", {
      return_id: id,
      car_loan: { interest: 2000, vin: "SHORT123" },
    });
    assert.equal(rejected.isError, true);

    // Nothing was stored by the rejected call.
    const stored = await loadStoredReturn(id);
    assert.ok(!stored.schedule1A?.carLoan);
  });

  it("test_set_schedule_1a_valid_call_stores_values", async () => {
    const id = await newReturn();

    const result = await callTool("crow_tax_set_schedule_1a", {
      return_id: id,
      tips_qualified_occupation: true,
      tips: 1000,
      overtime_premium: 500,
      car_loan: {
        interest: 2000,
        vin: VIN,
        is_new: true,
        us_final_assembly: true,
        purchased_after_2024: true,
        eligibility_confirmed: true,
      },
      taxpayer_date_of_birth: "1950-05-05",
    });
    assert.ok(!result.isError, result.content?.[0]?.text);

    const stored = await loadStoredReturn(id);
    assert.equal(stored.schedule1A.tipsQualifiedOccupation, true);
    assert.equal(stored.schedule1A.tips, 1000);
    assert.equal(stored.schedule1A.overtimePremium, 500);
    assert.equal(stored.schedule1A.carLoan.interest, 2000);
    assert.equal(stored.schedule1A.carLoan.vin, VIN);
    assert.equal(stored.schedule1A.carLoan.eligibilityConfirmed, true);
    assert.equal(stored.taxpayer.dateOfBirth, "1950-05-05");
  });
});

// --- Documents: the W-2 owner comes from the column --------------------------

describe("T1c review fixes — W-2 owner comes from the document row", () => {
  let server;
  let db;

  const DOCS_DDL = `CREATE TABLE IF NOT EXISTS tax_documents (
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

  async function callTool(toolName, params) {
    const tool = server._registeredTools[toolName];
    if (!tool) {
      throw new Error(`Tool ${toolName} not found. Available: ${Object.keys(server._registeredTools).join(", ")}`);
    }
    return tool.handler(params, {});
  }

  // One confirmed W-2 row. The owner COLUMN and the owner inside extracted_data
  // disagree on purpose: only the column counts. The figures are sealed the way
  // the panel stores them, bound to the row's own label.
  async function insertW2({ docId, columnOwner, extractedOwner, employer, wages, uploadedAt }) {
    const extracted = {
      owner: extractedOwner,
      employeeName: "C Sample",
      employeeSsn: "000000000",
      employer,
      wages,
      federalWithheld: 0,
      ssWages: wages,
      ssTaxWithheld: 0,
      medicareWages: wages,
      medicareTaxWithheld: 0,
      code12: [],
    };
    const keyring = await getKeyring(db, { key: process.env.CROW_TAX_ENCRYPTION_KEY });
    await db.execute({
      sql: `INSERT INTO tax_documents (id, filename, doc_type, owner, file_path, status, extracted_data, uploaded_at)
            VALUES (?, ?, 'w2', ?, ?, 'confirmed', ?, ?)`,
      args: [
        docId,
        `${employer}.pdf`,
        columnOwner,
        `${employer}.pdf.enc`,
        await sealJson(keyring, extracted, aadFor("tax_documents", "extracted_data", docId)),
        uploadedAt,
      ],
    });
  }

  before(async () => {
    db = createDbClient(DOCS_DB);
    await initTaxTables(db);
    await db.execute(DOCS_DDL);
    server = createTaxServer(DOCS_DB);
  });

  after(() => {
    try { rmSync(DOCS_TMP, { recursive: true, force: true }); } catch {}
  });

  it("test_prepare_from_documents_uses_the_owner_column", async () => {
    // Two rows the column calls the spouse's while their extracted data says
    // taxpayer, and one the other way round. The uploaded_at values fix the
    // order the documents are read in.
    await insertW2({
      docId: 1,
      columnOwner: "spouse",
      extractedOwner: "taxpayer",
      employer: "Column Spouse Co",
      wages: 30000,
      uploadedAt: "2025-01-01 00:00:00",
    });
    await insertW2({
      docId: 2,
      columnOwner: "spouse",
      extractedOwner: "taxpayer",
      employer: "Second Spouse Co",
      wages: 20000,
      uploadedAt: "2025-01-02 00:00:00",
    });
    await insertW2({
      docId: 3,
      columnOwner: "taxpayer",
      extractedOwner: "spouse",
      employer: "Column Taxpayer Co",
      wages: 40000,
      uploadedAt: "2025-01-03 00:00:00",
    });

    const prepared = await callTool("crow_tax_prepare_from_documents", {
      tax_year: 2025,
      filing_status: "mfj",
      taxpayer_name: "A Sample",
      taxpayer_ssn: "000000000",
      taxpayer_dob: "1970-01-01",
      spouse_name: "B Sample",
      spouse_ssn: "000000001",
      spouse_dob: "1972-02-02",
    });
    assert.ok(!prepared.isError, prepared.content?.[0]?.text);

    const match = prepared.content[0].text.match(/Created return (\S+)/);
    assert.ok(match, prepared.content[0].text);
    const returnId = match[1];

    const stored = await readStoredReturn(db, returnId);

    // Three W-2s in the order the rows were read: two the column calls the
    // spouse's, then the one it calls the taxpayer's.
    assert.equal(stored.w2s.length, 3);
    assert.deepEqual(stored.w2s.map(w => w.owner), ["spouse", "spouse", "taxpayer"]);
    assert.equal(stored.w2s[0].employer, "Column Spouse Co");
    assert.equal(stored.w2s[1].employer, "Second Spouse Co");
    assert.equal(stored.w2s[2].employer, "Column Taxpayer Co");
    // 30,000 + 20,000 + 40,000 = 90,000 of wages.
    assert.equal(stored.w2s.reduce((sum, w) => sum + w.wages, 0), 90000);
    assert.equal(stored.taxpayer.dateOfBirth, "1970-01-01");
    assert.equal(stored.spouse.dateOfBirth, "1972-02-02");
  });
});