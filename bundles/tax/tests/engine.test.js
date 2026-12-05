/**
 * Crow Tax Engine — Unit Tests
 *
 * Run: node --test tests/engine.test.js
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));

import { processReturn, loadTables, calculate, validate } from "../engine/index.js";
import { TaxReturn } from "../engine/schema.js";

// Load test fixture
const fixture = JSON.parse(
  readFileSync(resolve(__dirname, "fixtures/2025-sample.json"), "utf-8")
);

describe("Schema validation", () => {
  it("should validate the 2025 sample fixture", () => {
    const result = TaxReturn.safeParse(fixture);
    assert.equal(result.success, true, `Validation errors: ${JSON.stringify(result.error?.issues)}`);
  });

  it("should reject invalid filing status", () => {
    const bad = { ...fixture, filingStatus: "invalid" };
    const result = TaxReturn.safeParse(bad);
    assert.equal(result.success, false);
  });

  it("should reject invalid SSN", () => {
    const bad = { ...fixture, taxpayer: { ...fixture.taxpayer, ssn: "12345" } };
    const result = TaxReturn.safeParse(bad);
    assert.equal(result.success, false);
  });
});

describe("Tax tables", () => {
  it("should load 2025 tables", () => {
    const tables = loadTables(2025);
    assert.equal(tables.year, 2025);
    assert.equal(tables.standardDeduction.mfj, 31500);
    assert.equal(tables.saltCap.default, 40000);
    assert.equal(tables.hsaLimits.self, 4300);
  });

  it("should throw for unsupported year", () => {
    assert.throws(() => loadTables(2020), /not found/);
  });
});

describe("Calculator — John & Jane 2025", () => {
  const { result, forms, warnings, errors } = processReturn(fixture);

  it("should calculate without errors", () => {
    assert.equal(errors.length, 0);
    assert.ok(result !== null);
  });

  it("should compute total wages correctly", () => {
    // W-2 #1: $55,000 + W-2 #2: $72,000 = $127,000
    assert.equal(result.income.totalWages, 127000);
  });

  it("should NOT deduct HSA employer contributions", () => {
    // Employer contributed $1,200 via W-2 code W
    // Personal contributions are $0
    // HSA deduction should be $0
    assert.equal(result.adjustments.hsaDeduction, 0);
  });

  it("should only allow qualified educator expenses", () => {
    // Jane: teacher, K-12, 1800hrs → qualifies, $300
    assert.equal(result.adjustments.educatorExpenseDeduction, 300);
  });

  it("should compute student loan interest deduction", () => {
    // $1,250 paid, under $2,500 cap, AGI under phaseout
    assert.equal(result.adjustments.studentLoanDeduction, 1250);
  });

  it("should compute total adjustments", () => {
    // educator $300 + HSA $0 + student loan $1,250 = $1,550
    assert.equal(result.adjustments.totalAdjustments, 1550);
  });

  it("should compute AGI correctly", () => {
    // $127,000 - $1,550 = $125,450
    assert.equal(result.agi, 125450);
  });

  it("should use standard deduction for MFJ", () => {
    assert.equal(result.deduction.chosen, 31500);
    assert.equal(result.deduction.usesItemized, false);
  });

  it("should compute taxable income", () => {
    // $125,450 - $31,500 = $93,950
    assert.equal(result.taxableIncome, 93950);
  });

  it("should compute bracket tax correctly", () => {
    // MFJ taxable income $93,950 is under $100,000, so the Tax Table applies:
    // the band holding 93,950 has midpoint 93,975
    // 10% on the first $23,850 = $2,385
    // 12% on $23,850 to $93,975 = $8,415
    // Total = $10,800
    assert.equal(result.tax.bracketTax, 10800);
  });

  it("should compute total tax", () => {
    assert.equal(result.result.totalTax, 10800);
  });

  it("should compute federal withholding", () => {
    // W-2 #1: $4,400 + W-2 #2: $7,200 = $11,600
    assert.equal(result.payments.federalWithheld, 11600);
  });

  it("should compute refund", () => {
    // $11,600 payments - $10,800 tax = $800 refund
    assert.ok(result.result.refundOrOwed > 0);
    assert.equal(result.result.refundOrOwed, 800);
  });

  it("should have HSA taxable distributions = $0 (all qualified)", () => {
    // $850 distributions, $850 qualified expenses → $0 taxable
    assert.equal(result.income.hsaTaxableDistributions, 0);
  });

  it("should generate workPapers audit trail", () => {
    assert.ok(result.workPapers.length > 0);
    const agiPaper = result.workPapers.find(w => w.line === "1040.11");
    assert.ok(agiPaper);
    assert.equal(agiPaper.value, 125450);
  });

  it("should generate required forms", () => {
    assert.ok("f1040" in forms);
    assert.ok("schedule1" in forms);
    assert.ok("f8889" in forms);
  });
});

describe("Form 8889 — HSA", () => {
  const { result, forms } = processReturn(fixture);
  const f8889 = forms.f8889?.lines;

  it("should map Form 8889 lines", () => {
    assert.ok(f8889);
  });

  it("should show employer contributions on line 9", () => {
    assert.equal(f8889["9"], 1200);
  });

  it("should have $0 personal deduction on line 13", () => {
    // Personal contributions are $0
    assert.equal(f8889["13"], 0);
  });

  it("should have $0 taxable distributions on line 16", () => {
    // $850 distributions - $850 qualified expenses = $0
    assert.equal(f8889["16"], 0);
  });
});

describe("Validation rules", () => {
  it("should flag HSA over-contribution", () => {
    const overContrib = {
      ...fixture,
      hsa: {
        ...fixture.hsa,
        personalContributions: 5000, // $1,200 employer + $5,000 = exceeds $4,300 self limit
      },
    };
    const { errors } = processReturn(overContrib);
    assert.ok(errors.some(e => e.includes("HSA total contributions")));
  });

  it("should flag MFJ without spouse", () => {
    const noSpouse = { ...fixture, spouse: undefined };
    const { errors } = processReturn(noSpouse);
    assert.ok(errors.some(e => e.includes("requires spouse")));
  });
});

// ---------------------------------------------------------------------------
// Return builders for the single-W-2 cases below
// ---------------------------------------------------------------------------

function round2(n) {
  return Math.round(n * 100) / 100;
}

function makeW2(opts) {
  const wages = opts.wages;
  const medicareWages = opts.medicareWages ?? wages;
  return {
    employer: opts.employer ?? "Sample Employer",
    wages,
    federalWithheld: opts.federalWithheld ?? 0,
    ssWages: opts.ssWages ?? wages,
    ssTaxWithheld: opts.ssTaxWithheld ?? round2(wages * 0.062),
    medicareWages,
    medicareTaxWithheld: opts.medicareTaxWithheld ?? round2(medicareWages * 0.0145),
    code12: [],
    isStatutoryEmployee: false,
  };
}

// One W-2, no HSA, no educator expenses, no 1099 forms, no dependents.
function mk({ year = 2025, fs = "single", wages = 0, w2s = null, ...overrides }) {
  const ret = {
    ...fixture,
    taxYear: year,
    filingStatus: fs,
    w2s: w2s ?? [makeW2({ wages })],
    income1099: {},
    deductions: {},
    hsa: undefined,
    dependents: [],
    educationCredits: [],
    specialSituations: {},
    ...overrides,
  };
  if (fs === "mfj" || fs === "mfs") ret.spouse = fixture.spouse;
  else delete ret.spouse;
  return ret;
}

function calc(raw) {
  return calculate(TaxReturn.parse(raw), loadTables(raw.taxYear));
}

// One synthetic dependent. EITC and CTC qualification are set per test.
function makeDependent({ name = "Robin Q. Sample", eitc = false, ctc = false } = {}) {
  return {
    name,
    ssn: "000000003",
    dateOfBirth: "2015-04-01",
    relationship: "child",
    monthsLived: 12,
    qualifiesForChildTaxCredit: ctc,
    qualifiesForEitc: eitc,
  };
}

describe("Tax tables 2025 corrections", () => {
  const tables = loadTables(2025);

  it("test_2025_amended_std_deduction", () => {
    assert.equal(tables.standardDeduction.single, 15750);
    assert.equal(tables.standardDeduction.mfj, 31500);
    assert.equal(tables.standardDeduction.mfs, 15750);
    assert.equal(tables.standardDeduction.hoh, 23625);
    assert.equal(tables.standardDeduction.qw, 31500);

    assert.deepEqual(tables.additionalStandardDeduction, {
      single: 2000, mfj: 1600, mfs: 1600, hoh: 2000, qw: 1600,
    });

    assert.equal(tables.hsaLimits.self, 4300);
    assert.equal(tables.hsaLimits.family, 8550);

    assert.equal(tables.capitalGainsRates.rate15Threshold.mfs, 300000);

    assert.equal(tables.childTaxCredit.phaseoutStart.qw, 200000);

    assert.deepEqual(tables.studentLoanPhaseout.single, { start: 85000, end: 100000 });
    assert.deepEqual(tables.studentLoanPhaseout.hoh, { start: 85000, end: 100000 });
    assert.deepEqual(tables.studentLoanPhaseout.qw, { start: 85000, end: 100000 });
    assert.deepEqual(tables.studentLoanPhaseout.mfj, { start: 170000, end: 200000 });

    assert.equal(tables.saltCap.phaseoutRate, 0.30);
  });
});

describe("Tax tables 2026", () => {
  it("test_2026_tables_all_statuses", () => {
    const tables = loadTables(2026);
    assert.equal(tables.year, 2026);

    const expectedMins = {
      single: [0, 12400, 50400, 105700, 201775, 256225, 640600],
      mfj: [0, 24800, 100800, 211400, 403550, 512450, 768700],
      mfs: [0, 12400, 50400, 105700, 201775, 256225, 384350],
      hoh: [0, 17700, 67450, 105700, 201750, 256200, 640600],
      qw: [0, 24800, 100800, 211400, 403550, 512450, 768700],
    };

    for (const fs of ["single", "mfj", "mfs", "hoh", "qw"]) {
      const brackets = tables.brackets[fs];
      assert.ok(Array.isArray(brackets), `missing brackets for ${fs}`);
      assert.equal(brackets.length, 7, `bracket count for ${fs}`);
      assert.deepEqual(brackets.map(b => b.min), expectedMins[fs], `bracket lower bounds for ${fs}`);
      assert.deepEqual(brackets.map(b => b.rate), [0.10, 0.12, 0.22, 0.24, 0.32, 0.35, 0.37], `rates for ${fs}`);
      assert.equal(brackets[0].min, 0, `first bracket min for ${fs}`);
      assert.equal(brackets[brackets.length - 1].max, null, `last bracket max for ${fs}`);
      for (let i = 0; i < brackets.length - 1; i++) {
        assert.equal(brackets[i].max, brackets[i + 1].min, `bracket ${i} max for ${fs}`);
      }
    }

    assert.deepEqual(tables.standardDeduction, {
      single: 16100, mfj: 32200, mfs: 16100, hoh: 24150, qw: 32200,
    });
    assert.deepEqual(tables.additionalStandardDeduction, {
      single: 2050, mfj: 1650, mfs: 1650, hoh: 2050, qw: 1650,
    });

    assert.deepEqual(tables.capitalGainsRates.rate0Threshold, {
      single: 49450, mfj: 98900, mfs: 49450, hoh: 66200, qw: 98900,
    });
    assert.deepEqual(tables.capitalGainsRates.rate15Threshold, {
      single: 545500, mfj: 613700, mfs: 306850, hoh: 579600, qw: 613700,
    });
    assert.deepEqual(tables.capitalGainsRates.rates, [0, 0.15, 0.20]);

    assert.deepEqual(tables.netInvestmentIncomeTaxThreshold, {
      single: 200000, mfj: 250000, mfs: 125000, hoh: 200000, qw: 250000,
    });
    assert.equal(tables.netInvestmentIncomeTaxRate, 0.038);

    assert.deepEqual(tables.additionalMedicareThreshold, {
      single: 200000, mfj: 250000, mfs: 125000, hoh: 200000, qw: 200000,
    });
    assert.equal(tables.additionalMedicareRate, 0.009);

    assert.deepEqual(tables.studentLoanPhaseout.single, { start: 85000, end: 100000 });
    assert.deepEqual(tables.studentLoanPhaseout.hoh, { start: 85000, end: 100000 });
    assert.deepEqual(tables.studentLoanPhaseout.qw, { start: 85000, end: 100000 });
    assert.deepEqual(tables.studentLoanPhaseout.mfj, { start: 175000, end: 205000 });
    assert.equal(tables.studentLoanInterestMax, 2500);

    assert.equal(tables.saltCap.default, 40400);
    assert.equal(tables.saltCap.phaseoutStart.default, 505000);
    assert.equal(tables.saltCap.phaseoutRate, 0.30);
    assert.equal(tables.saltCap.floor.default, 10000);

    assert.equal(tables.childTaxCredit.amount, 2200);
    assert.equal(tables.childTaxCredit.refundableMax, 1700);
    assert.equal(tables.childTaxCredit.phaseoutStart.qw, 200000);
    assert.equal(tables.childTaxCredit.phaseoutStart.mfj, 400000);
    assert.equal(tables.childTaxCredit.phaseoutStart.single, 200000);
    assert.equal(tables.childTaxCredit.phaseoutStart.mfs, 200000);
    assert.equal(tables.childTaxCredit.phaseoutStart.hoh, 200000);
    assert.equal(tables.childTaxCredit.phaseoutRate, 50);

    assert.equal(tables.educatorExpenseLimit, 350);
    assert.equal(tables.hsaLimits.self, 4400);
    assert.equal(tables.hsaLimits.family, 8750);
    assert.equal(tables.hsaLimits.catchUp55, 1000);
  });

  it("should note a source for every table key in 2025 and 2026", () => {
    for (const year of [2025, 2026]) {
      const tables = loadTables(year);
      assert.ok(tables.sources && typeof tables.sources === "object", `year ${year} has no sources note`);
      for (const key of Object.keys(tables)) {
        if (key === "year" || key === "sources") continue;
        const note = tables.sources[key];
        assert.equal(typeof note, "string", `${year}: sources.${key} should be a string`);
        assert.ok(note.trim().length > 0, `${year}: sources.${key} should not be empty`);
      }
    }
  });

  it("should list 2026 as an available year", () => {
    assert.throws(() => loadTables(2020), (err) =>
      /not found/.test(err.message) && err.message.includes("2026"));
  });
});

describe("Amounts come from the tables", () => {
  function stripComments(src) {
    return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  }

  it("test_no_hardcoded_amounts", () => {
    const source = stripComments(
      readFileSync(resolve(__dirname, "../engine/calculator.js"), "utf-8")
    );
    assert.equal(
      /\b(2000|1600|1650|2050)\b/.test(source),
      false,
      "additional standard deduction amounts must come from the tables"
    );
    assert.equal(
      /\b0\.(15|20)\b/.test(source),
      false,
      "capital gain rates must come from the tables"
    );
    assert.equal(
      /\b0\.2\b/.test(source),
      false,
      "capital gain rates must come from the tables"
    );
  });

  it("should take the additional standard deduction from the tables", () => {
    // The fixture taxpayer carries a 1990-01-01 date of birth, which now decides
    // the 65+ question. A case that wants the over-65 flag to stand in leaves the
    // date of birth out (and the spouse's too), the way a return with no saved
    // date does.
    const build = (opts) => {
      const raw = mk({ taxpayer: { name: "A Sample", ssn: "000000000" }, ...opts });
      if (raw.spouse) raw.spouse = { ...raw.spouse, dateOfBirth: undefined };
      return raw;
    };

    const s2025 = calc(build({ year: 2025, fs: "single", wages: 40000, specialSituations: { over65Taxpayer: true } }));
    assert.equal(s2025.deduction.standard, 17750);

    const s2025both = calc(build({ year: 2025, fs: "single", wages: 40000, specialSituations: { over65Taxpayer: true, blindTaxpayer: true } }));
    assert.equal(s2025both.deduction.standard, 19750);

    const mfj2025 = calc(build({ year: 2025, fs: "mfj", wages: 40000, specialSituations: { over65Taxpayer: true, over65Spouse: true } }));
    assert.equal(mfj2025.deduction.standard, 34700);

    const s2026 = calc(build({ year: 2026, fs: "single", wages: 40000, specialSituations: { over65Taxpayer: true } }));
    assert.equal(s2026.deduction.standard, 18150);

    const mfj2026 = calc(build({ year: 2026, fs: "mfj", wages: 40000, specialSituations: { over65Taxpayer: true, blindSpouse: true } }));
    assert.equal(mfj2026.deduction.standard, 35500);

    const hoh2026 = calc(build({ year: 2026, fs: "hoh", wages: 40000, specialSituations: { blindTaxpayer: true } }));
    assert.equal(hoh2026.deduction.standard, 26200);
  });

  it("test_2024_additional_std_deduction", () => {
    assert.deepEqual(loadTables(2024).additionalStandardDeduction, {
      single: 1950, mfj: 1550, mfs: 1550, hoh: 1950, qw: 1550,
    });

    // The fixture dates of birth would decide the 65+ question, so these cases
    // leave them out and let the flags stand in.
    const noDob = { name: "A Sample", ssn: "000000000" };

    // 2024 single: 14,600 + 1,950
    const single65 = calc(mk({
      year: 2024, fs: "single", wages: 50000, taxpayer: noDob,
      specialSituations: { over65Taxpayer: true },
    }));
    assert.equal(single65.deduction.standard, 16550);

    // 2024 mfj: 29,200 + 1,550 + 1,550
    const mfj65Raw = mk({
      year: 2024, fs: "mfj", wages: 50000, taxpayer: noDob,
      specialSituations: { over65Taxpayer: true, over65Spouse: true },
    });
    mfj65Raw.spouse = { ...mfj65Raw.spouse, dateOfBirth: undefined };
    const mfj65 = calc(mfj65Raw);
    assert.equal(mfj65.deduction.standard, 32300);
  });

  it("should take the capital gain rates from the tables", () => {
    // Ordinary income far above the 15% breakpoint: the top rate applies.
    const high = mk({
      year: 2025,
      fs: "single",
      wages: 15750 + 600000,
      income1099: {
        div: [{ payer: "Sample Fund", ordinaryDividends: 10000, qualifiedDividends: 10000 }],
      },
    });
    const highResult = calc(high);
    const prefPaper = highResult.workPapers.find(w => w.line === "1040.16");
    assert.ok(prefPaper, "missing 1040.16 work paper");
    assert.match(prefPaper.explanation, /preferential/i);

    // Preferential income inside the 15% band: changing the table rate changes the tax.
    const mid = mk({
      year: 2025,
      fs: "single",
      wages: 65750,
      income1099: {
        div: [{ payer: "Sample Fund", ordinaryDividends: 10000, qualifiedDividends: 10000 }],
      },
    });
    const midResult = calc(mid);

    const mutatedTables = loadTables(2025);
    mutatedTables.capitalGainsRates.rates = [0, 0.10, 0.20];
    const mutatedResult = calculate(TaxReturn.parse(mid), mutatedTables);

    assert.notEqual(
      mutatedResult.tax.bracketTax,
      midResult.tax.bracketTax,
      "the calculator should read the capital gain rates from the table"
    );
  });
});

describe("Student loan interest phaseout", () => {
  it("test_sli_phaseout_2025_2026", () => {
    const cases = [
      { year: 2025, fs: "single", wages: 85000, expected: 2500 },
      { year: 2025, fs: "single", wages: 92500, expected: 1250 },
      { year: 2025, fs: "single", wages: 100000, expected: 0 },
      { year: 2025, fs: "hoh", wages: 92500, expected: 1250 },
      { year: 2025, fs: "qw", wages: 92500, expected: 1250 },
      { year: 2025, fs: "qw", wages: 170000, expected: 0 },
      { year: 2025, fs: "mfj", wages: 170000, expected: 2500 },
      { year: 2025, fs: "mfj", wages: 185000, expected: 1250 },
      { year: 2025, fs: "mfj", wages: 200000, expected: 0 },
      { year: 2026, fs: "single", wages: 92500, expected: 1250 },
      { year: 2026, fs: "qw", wages: 92500, expected: 1250 },
      { year: 2026, fs: "mfj", wages: 190000, expected: 1250 },
      { year: 2026, fs: "mfj", wages: 175000, expected: 2500 },
      { year: 2026, fs: "mfj", wages: 205000, expected: 0 },
      { year: 2025, fs: "mfs", wages: 50000, expected: 0 },
      { year: 2026, fs: "mfs", wages: 50000, expected: 0 },
    ];

    for (const c of cases) {
      const result = calc(mk({
        year: c.year,
        fs: c.fs,
        wages: c.wages,
        deductions: { studentLoanInterest: 2500 },
      }));
      assert.equal(
        result.adjustments.studentLoanDeduction,
        c.expected,
        `student loan deduction for ${c.year} ${c.fs} at $${c.wages} AGI`
      );
    }
  });

  it("test_sli_phaseout_uses_magi_before_the_deduction", () => {
    const tables = loadTables(2025);
    const { start, end } = tables.studentLoanPhaseout.single;
    const paid = 2500; // equals studentLoanInterestMax
    const ira = 5000;
    // (wages - ira) sits strictly inside the single range, wages alone does not
    // give the same answer, so ignoring the IRA in MAGI changes the result.
    const wages = 92000;
    const magi = wages - ira;
    assert.ok(magi > start && magi < end, `magi ${magi} should be strictly inside ${start}..${end}`);

    const expected = round2(paid * (end - magi) / (end - start));
    const ignoringIra = round2(paid * (end - wages) / (end - start));
    assert.notEqual(expected, ignoringIra, "the two MAGI versions should differ for this case");

    const result = calc(mk({
      year: 2025,
      fs: "single",
      wages,
      deductions: { studentLoanInterest: paid, iraContributions: ira },
    }));

    assert.equal(result.adjustments.iraDeduction, ira);
    assert.equal(result.adjustments.studentLoanDeduction, expected);
  });
});

describe("Education credits", () => {
  function student(name) {
    return {
      studentName: name,
      institution: "Sample College",
      tuitionPaid: 4000,
      scholarships: 0,
      isGraduate: false,
      isHalfTime: true,
      yearsClaimedAotc: 0,
      felonyDrugConviction: false,
    };
  }

  it("test_aotc_refundable_summed_per_student", () => {
    const two = calc(mk({
      year: 2025,
      fs: "single",
      wages: 40000,
      educationCredits: [student("Alex Q. Sample"), student("Kim Q. Sample")],
    }));
    assert.equal(two.credits.americanOpportunityCredit, 5000);
    assert.equal(two.credits.aotcRefundable, 2000);

    const one = calc(mk({
      year: 2025,
      fs: "single",
      wages: 40000,
      educationCredits: [student("Alex Q. Sample")],
    }));
    assert.equal(one.credits.americanOpportunityCredit, 2500);
    assert.equal(one.credits.aotcRefundable, 1000);
  });
});

describe("Additional Medicare withheld", () => {
  it("test_additional_medicare_withheld_credited", () => {
    // Two W-2s, aggregate boxes: 4800 withheld vs 1.45% of 300000
    const twoW2 = mk({
      year: 2025,
      fs: "single",
      w2s: [
        makeW2({ employer: "Alpha Co", wages: 250000, medicareWages: 250000, medicareTaxWithheld: 4075 }),
        makeW2({ employer: "Beta Co", wages: 50000, medicareWages: 50000, medicareTaxWithheld: 725 }),
      ],
    });
    const r = calc(twoW2);
    assert.equal(r.payments.additionalMedicareWithheld, 450);
    assert.equal(r.tax.additionalMedicareTax, 900);
    assert.ok(
      Math.abs(r.payments.totalPayments - (r.payments.federalWithheld + r.credits.totalRefundableCredits + 450)) <= 0.01,
      `totalPayments ${r.payments.totalPayments} should include the 450 credit`
    );
    const paper = r.workPapers.find(w => w.line === "1040.25c");
    assert.ok(paper, "missing the 1040.25c work paper");
    assert.equal(paper.value, 450);

    // Aggregated over all W-2s: an under-withheld form is netted against the others
    const aggregated = calc(mk({
      year: 2025,
      fs: "single",
      w2s: [
        makeW2({ employer: "Alpha Co", wages: 100000, medicareWages: 100000, medicareTaxWithheld: 1000 }),
        makeW2({ employer: "Beta Co", wages: 200000, medicareWages: 200000, medicareTaxWithheld: 3250 }),
      ],
    }));
    assert.equal(aggregated.payments.additionalMedicareWithheld, 0);
    assert.equal(
      aggregated.workPapers.some(w => w.line === "1040.25c"),
      false,
      "no credit work paper when nothing was over-withheld"
    );

    // Below the threshold
    const below = calc(mk({
      year: 2025,
      fs: "single",
      w2s: [makeW2({ employer: "Alpha Co", wages: 100000, medicareWages: 100000, medicareTaxWithheld: 1450 })],
    }));
    assert.equal(below.payments.additionalMedicareWithheld, 0);
    assert.equal(below.workPapers.some(w => w.line === "1040.25c"), false);

    // MFJ: the credit is withheld vs 1.45%, the tax uses the MFJ threshold
    const mfj = calc(mk({
      year: 2025,
      fs: "mfj",
      w2s: [
        makeW2({ employer: "Alpha Co", wages: 150000, medicareWages: 150000, medicareTaxWithheld: 2175 }),
        makeW2({ employer: "Beta Co", wages: 150000, medicareWages: 150000, medicareTaxWithheld: 2175 }),
      ],
    }));
    assert.equal(mfj.payments.additionalMedicareWithheld, 0);
    assert.equal(mfj.tax.additionalMedicareTax, 450);
  });

  it("test_additional_medicare_rate_explanation", () => {
    const tables = loadTables(2025);
    assert.equal(tables.additionalMedicareRate, 0.009);
    assert.equal(tables.additionalMedicareThreshold.single, 200000);

    const result = calc(mk({ year: 2025, fs: "single", wages: 250000 }));
    // ($250,000 - $200,000) x 0.9%
    assert.equal(result.tax.additionalMedicareTax, 450);

    const paper = result.workPapers.find(w => w.line === "schedule2.11");
    assert.ok(paper, "missing the schedule2.11 work paper");
    assert.equal(paper.value, 450);
    assert.match(paper.explanation, /0\.9%/);
  });
});

describe("SALT cap", () => {
  // Married filing separately halves the limitation, the phase-out threshold and
  // the floor, so its cap is half of the joint computation:
  //   half(max(10,000, limitation - 0.30 * (AGI - threshold)))
  // 2025 uses 40,000 / 500,000, 2026 uses 40,400 / 505,000, so the halved
  // thresholds are 250,000 and 252,500.
  it("test_mfs_salt_threshold", () => {
    const cases = [
      // 2025 MFS: half(max(10,000, 40,000 - 0.30 * (AGI - 250,000)))
      { year: 2025, fs: "mfs", wages: 250000, expected: 20000 },   // at the threshold: half of 40,000
      { year: 2025, fs: "mfs", wages: 255000, expected: 19250 },   // half of 38,500
      { year: 2025, fs: "mfs", wages: 300000, expected: 12500 },   // half of 25,000
      { year: 2025, fs: "mfs", wages: 350000, expected: 5000 },    // half of the 10,000 floor
      { year: 2025, fs: "mfs", wages: 400000, expected: 5000 },    // reduction past the floor: still half of 10,000
      // 2026 MFS: half(max(10,000, 40,400 - 0.30 * (AGI - 252,500)))
      { year: 2026, fs: "mfs", wages: 252500, expected: 20200 },   // at the threshold: half of 40,400
      { year: 2026, fs: "mfs", wages: 302500, expected: 12700 },   // half of 25,400
      // The other filing statuses use the table value as-is
      { year: 2025, fs: "mfj", wages: 500000, expected: 30000 },
      { year: 2025, fs: "mfj", wages: 550000, expected: 25000 },
      { year: 2025, fs: "mfj", wages: 700000, expected: 10000 },
      { year: 2025, fs: "single", wages: 520000, expected: 34000, saltTaxes: 40000 },
      { year: 2025, fs: "single", wages: 550000, expected: 25000 },
      { year: 2026, fs: "single", wages: 555000, expected: 25400 },
      { year: 2026, fs: "mfj", wages: 505000, expected: 30000 },
      { year: 2026, fs: "single", wages: 700000, expected: 10000 },
      { year: 2024, fs: "single", wages: 150000, expected: 10000 },
    ];

    for (const c of cases) {
      const result = calc(mk({ year: c.year, fs: c.fs, wages: c.wages, deductions: { saltTaxes: c.saltTaxes ?? 30000 } }));
      assert.equal(
        result.deduction.itemizedSalt,
        c.expected,
        `SALT cap for ${c.year} ${c.fs} at $${c.wages} AGI`
      );
    }
  });

  it("test_mfs_salt_is_derived_not_listed", () => {
    for (const year of [2025, 2026]) {
      const cap = loadTables(year).saltCap;
      assert.equal("mfs" in cap, false, `${year}: the MFS cap must be derived by halving, not a table value`);
      assert.equal("mfs" in (cap.floor ?? {}), false, `${year}: the floor must not carry an MFS value`);
    }
  });
});

describe("Tax table", () => {
  it("test_tax_table_under_100k", () => {
    const single2025 = [
      [0, 0], [4, 0], [10, 1], [20, 2], [2990, 299], [3010, 303],
      [25300, 2801], [50000, 5920], [60000, 8120], [93950, 15589],
      [99975, 16909], [99999, 16909], [100000, 16914],
    ];
    for (const [target, expected] of single2025) {
      const result = calc(mk({ year: 2025, fs: "single", wages: 15750 + target }));
      assert.equal(result.taxableIncome, target, `taxable income for target ${target}`);
      assert.equal(result.tax.bracketTax, expected, `single 2025 tax at taxable income ${target}`);
    }

    const mfj2025 = [
      [25300, 2562], [60000, 6726], [93950, 10800], [99975, 11823], [100000, 11828],
    ];
    for (const [target, expected] of mfj2025) {
      const result = calc(mk({ year: 2025, fs: "mfj", wages: 31500 + target }));
      assert.equal(result.taxableIncome, target, `taxable income for target ${target}`);
      assert.equal(result.tax.bracketTax, expected, `mfj 2025 tax at taxable income ${target}`);
    }

    // Qualified dividends inside the preferential worksheet use the same Table
    const divReturn = (wages) => mk({
      year: 2025,
      fs: "single",
      wages,
      income1099: {
        div: [{ payer: "Sample Fund", ordinaryDividends: 10000, qualifiedDividends: 10000 }],
      },
    });

    const highDiv = calc(divReturn(65750));
    assert.equal(highDiv.taxableIncome, 60000);
    assert.equal(highDiv.tax.bracketTax, 7420);

    const lowDiv = calc(divReturn(45750));
    assert.equal(lowDiv.taxableIncome, 40000);
    assert.equal(lowDiv.tax.bracketTax, 3365);
  });
});

describe("EITC", () => {
  it("test_eitc_2026_pinned", () => {
    // 2026 now carries its own EITC figures, so the key is no longer listed in notPinned.
    const tables = loadTables(2026);
    assert.ok(tables.eitc, "the 2026 table should carry an eitc key");
    assert.equal(
      Array.isArray(tables.notPinned) && tables.notPinned.includes("eitc"),
      false,
      "eitc must no longer be listed in notPinned"
    );
  });

  it("test_eitc_2026_no_child_no_earned_income", () => {
    // Nothing on this return needs the EITC figures, so it still calculates.
    const result = calc(mk({ year: 2026, fs: "single", wages: 0 }));
    assert.equal(result.credits.eitc, 0);
    assert.equal(result.result.totalTax, 0);
  });

  it("test_eitc_2026_single_no_children_phase_in", () => {
    // 2026 single, no children, wages 8,000 — AGI is wages (no adjustments).
    // Earned income 8,000 sits in the 8,000-8,049 band, midpoint 8,025.
    // 7.65% x 8,025 = 613.9125, under the 664 maximum for no children.
    // AGI band 8,025 is below the 10,860 phaseout start, so no reduction.
    // 613.9125 rounds to 614.
    const result = calc(mk({ year: 2026, fs: "single", wages: 8000 }));
    assert.equal(result.credits.eitc, 614);
  });

  it("test_eitc_2026_single_no_children_above_limit", () => {
    // Wages 25,000 are past the 19,540 completed phaseout for a single filer with
    // no qualifying children, so the credit is $0.
    const result = calc(mk({ year: 2026, fs: "single", wages: 25000 }));
    assert.equal(result.credits.eitc, 0);
  });

  it("test_eitc_2026_mfj_two_children_plateau", () => {
    // 2026 MFJ, two EITC children, wages 30,000. The 30,000-30,049 band has
    // midpoint 30,025. The plateau is reached at 18,290 of earned income, so
    // 40% x 18,290 = 7,316, the maximum for two children.
    // AGI band 30,025 is below the 31,160 MFJ phaseout start: no reduction.
    const result = calc(mk({
      year: 2026,
      fs: "mfj",
      wages: 30000,
      dependents: [
        makeDependent({ name: "Alex Q. Sample", eitc: true }),
        makeDependent({ name: "Kim Q. Sample", eitc: true }),
      ],
    }));
    assert.equal(result.credits.eitc, 7316);
  });

  it("test_eitc_2026_mfj_two_children_phaseout", () => {
    // Same household at 50,000 wages: band midpoint 50,025.
    // Reduction 21.06% x (50,025 - 31,160) = 0.2106 x 18,865 = 3,972.969.
    // 7,316 - 3,972.969 = 3,343.031, rounded to 3,343.
    const result = calc(mk({
      year: 2026,
      fs: "mfj",
      wages: 50000,
      dependents: [
        makeDependent({ name: "Alex Q. Sample", eitc: true }),
        makeDependent({ name: "Kim Q. Sample", eitc: true }),
      ],
    }));
    assert.equal(result.credits.eitc, 3343);
  });

  it("test_eitc_2026_investment_income_over_limit", () => {
    // Two EITC children and 30,000 wages plus 12,201 of taxable interest: one
    // dollar over the 12,200 investment income limit, so the credit is $0
    // (without the limit the phase-in would reach the 7,316 maximum).
    const result = calc(mk({
      year: 2026,
      fs: "mfj",
      wages: 30000,
      dependents: [
        makeDependent({ name: "Alex Q. Sample", eitc: true }),
        makeDependent({ name: "Kim Q. Sample", eitc: true }),
      ],
      income1099: { int: [{ payer: "Sample Bank", interest: 12201 }] },
    }));
    assert.equal(result.credits.eitc, 0);
  });

  it("test_eitc_2026_investment_income_at_limit", () => {
    // 12,200 of interest is exactly the limit, so the credit still applies.
    // AGI 30,000 + 12,200 = 42,200, band midpoint 42,225.
    // Reduction 21.06% x (42,225 - 31,160) = 0.2106 x 11,065 = 2,330.289.
    // 7,316 - 2,330.289 = 4,985.711, rounded to 4,986.
    const result = calc(mk({
      year: 2026,
      fs: "mfj",
      wages: 30000,
      dependents: [
        makeDependent({ name: "Alex Q. Sample", eitc: true }),
        makeDependent({ name: "Kim Q. Sample", eitc: true }),
      ],
      income1099: { int: [{ payer: "Sample Bank", interest: 12200 }] },
    }));
    assert.equal(result.credits.eitc, 4986);
  });

  it("test_eitc_2026_mfs_no_credit", () => {
    // Married filing separately is not allowed the credit, so a return with one
    // EITC child and 20,000 wages gets $0.
    const result = calc(mk({
      year: 2026,
      fs: "mfs",
      wages: 20000,
      dependents: [makeDependent({ eitc: true })],
    }));
    assert.equal(result.credits.eitc, 0);
  });
});

describe("Table values the year must provide", () => {
  it("test_missing_additional_medicare_threshold_named", () => {
    const t = structuredClone(loadTables(2025));
    delete t.additionalMedicareThreshold;
    assert.throws(
      () => calculate(TaxReturn.parse(mk({ year: 2025, fs: "single", wages: 250000 })), t),
      /additionalMedicareThreshold/
    );
  });

  it("test_missing_additional_medicare_rate_named", () => {
    const t = structuredClone(loadTables(2025));
    delete t.additionalMedicareRate;
    assert.throws(
      () => calculate(TaxReturn.parse(mk({ year: 2025, fs: "single", wages: 250000 })), t),
      /additionalMedicareRate/
    );
  });

  it("test_missing_salt_cap_named", () => {
    const t = structuredClone(loadTables(2025));
    delete t.saltCap;
    assert.throws(
      () => calculate(TaxReturn.parse(mk({
        year: 2025,
        fs: "single",
        wages: 50000,
        deductions: { saltTaxes: 30000 },
      })), t),
      /saltCap/
    );
  });

  it("test_not_pinned_wording_for_2026", () => {
    // selfEmploymentTaxRate is one of the keys 2026 lists in notPinned.
    assert.throws(
      () => calc(mk({
        year: 2026,
        fs: "single",
        wages: 0,
        selfEmployment: {
          grossReceipts: 50000,
          costOfGoodsSold: 0,
          expenses: {},
          homeOfficeDeduction: 0,
        },
      })),
      (err) => /not pinned/i.test(err.message) && err.message.includes("2026"),
      "a key listed in notPinned must be reported as not pinned for the year"
    );
  });
});
