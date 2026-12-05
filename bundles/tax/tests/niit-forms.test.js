/**
 * Crow Tax — Net investment income tax, Schedule 2, Forms 8960/8959, Schedule B (TY2025).
 *
 * Run: node --test tests/niit-forms.test.js
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));

import { getFormLines, getAllFormLines, requiredForms } from "../engine/index.js";
import { TaxReturn } from "../engine/schema.js";
import { mk, makeW2, calc, round2, makeDependent } from "./helpers/builders.js";

const fixture = JSON.parse(
  readFileSync(resolve(__dirname, "fixtures/2025-sample.json"), "utf-8")
);

// A return plus its parsed form, so lines can be read without re-parsing per call.
function analyze(raw) {
  return { result: calc(raw), parsed: TaxReturn.parse(raw) };
}

function interestForms(amounts) {
  return amounts.map((interest, i) => ({ payer: `Sample Bank ${i + 1}`, interest }));
}

function dividendForms(amounts) {
  return amounts.map((ordinaryDividends, i) => ({ payer: `Sample Fund ${i + 1}`, ordinaryDividends }));
}

const ALL_NO_ANSWERS = {
  foreignAccount: false,
  fbarRequired: false,
  foreignCountries: [],
  foreignTrust: false,
};

describe("Net investment income tax — thresholds", () => {
  it("test_niit_threshold_mfj", () => {
    // MFJ: wages 240,000 + interest 20,000 = AGI 260,000.
    // Threshold 250,000 -> excess 10,000; NII 20,000; min = 10,000.
    // NIIT = 3.8% x 10,000 = 380.
    const above = analyze(mk({
      fs: "mfj",
      wages: 240000,
      income1099: { int: interestForms([20000]) },
    }));
    assert.equal(above.result.agi, 260000);
    assert.equal(above.result.niit.threshold, 250000);
    assert.equal(above.result.niit.nii, 20000);
    assert.equal(round2(above.result.niit.amount), 380);
    assert.equal(above.result.tax.niit, 380);

    // Exactly at the threshold: wages 230,000 + interest 20,000 = AGI 250,000,
    // excess 0 -> NIIT 0.
    const atThreshold = analyze(mk({
      fs: "mfj",
      wages: 230000,
      income1099: { int: interestForms([20000]) },
    }));
    assert.equal(atThreshold.result.agi, 250000);
    assert.equal(round2(atThreshold.result.niit.amount), 0);
    assert.equal(atThreshold.result.tax.niit, 0);
  });

  it("test_niit_threshold_mfs", () => {
    // MFS: wages 100,000 + interest 30,000 = AGI 130,000.
    // Threshold 125,000 -> excess 5,000; NII 30,000; min = 5,000.
    // NIIT = 3.8% x 5,000 = 190.
    const { result } = analyze(mk({
      fs: "mfs",
      wages: 100000,
      income1099: { int: interestForms([30000]) },
    }));
    assert.equal(result.agi, 130000);
    assert.equal(result.niit.threshold, 125000);
    assert.equal(result.niit.nii, 30000);
    assert.equal(round2(result.niit.amount), 190);
  });

  it("test_niit_threshold_qw", () => {
    // Qualifying surviving spouse uses the 250,000 threshold:
    // wages 240,000 + interest 20,000 = AGI 260,000 -> excess 10,000.
    // NIIT = 3.8% x 10,000 = 380.
    const { result } = analyze(mk({
      fs: "qw",
      wages: 240000,
      income1099: { int: interestForms([20000]) },
    }));
    assert.equal(result.agi, 260000);
    assert.equal(result.niit.threshold, 250000);
    assert.equal(round2(result.niit.amount), 380);
  });

  it("test_niit_threshold_hoh_single", () => {
    // Head of household uses the 200,000 threshold:
    // wages 190,000 + interest 30,000 = AGI 220,000 -> excess 20,000.
    // NIIT = 3.8% x 20,000 = 760.
    const { result } = analyze(mk({
      fs: "hoh",
      wages: 190000,
      dependents: [{
        name: "Robin Q. Sample",
        ssn: "000000003",
        dateOfBirth: "2015-04-01",
        relationship: "child",
        monthsLived: 12,
        qualifiesForChildTaxCredit: false,
        qualifiesForEitc: false,
      }],
      income1099: { int: interestForms([30000]) },
    }));
    assert.equal(result.agi, 220000);
    assert.equal(result.niit.threshold, 200000);
    assert.equal(round2(result.niit.amount), 760);
  });

  it("test_t1bfix_2_foreign_exclusion_throws", () => {
    // A foreign earned income exclusion needs Form 2555, which this engine does not compute.
    assert.throws(
      () => calc(mk({
        wages: 190000,
        income1099: { int: interestForms([30000]) },
        foreignEarnedIncomeExclusion: 10000,
      })),
      (err) => {
        assert.ok(err.message.includes("Form 2555 (foreign earned income exclusion) is not supported"));
        return true;
      }
    );
  });

  it("test_t1bfix_2_foreign_exclusion_zero_calculates", () => {
    // Without an exclusion the return calculates: AGI 220,000, NII 30,000,
    // excess 20,000, NIIT = 3.8% x 20,000 = 760.
    const zero = analyze(mk({
      wages: 190000,
      income1099: { int: interestForms([30000]) },
      foreignEarnedIncomeExclusion: 0,
    }));
    assert.equal(zero.result.agi, 220000);
    assert.equal(zero.result.niit.magi, 220000);
    assert.equal(zero.result.niit.nii, 30000);
    assert.equal(round2(zero.result.niit.amount), 760);

    // Absent (defaulted to 0) behaves the same.
    const absent = analyze(mk({
      wages: 190000,
      income1099: { int: interestForms([30000]) },
    }));
    assert.equal(absent.result.niit.magi, 220000);
    assert.equal(round2(absent.result.niit.amount), 760);
  });
});

describe("Net investment income tax — one component per test", () => {
  it("test_niit_interest", () => {
    // AGI = 190,000 + 30,000 interest = 220,000; excess 20,000.
    // NII 30,000; min 20,000. NIIT = 3.8% x 20,000 = 760.
    const { result } = analyze(mk({
      wages: 190000,
      income1099: { int: interestForms([30000]) },
    }));
    assert.equal(result.niit.nii, 30000);
    assert.equal(round2(result.niit.amount), 760);
  });

  it("test_niit_ordinary_dividends", () => {
    // AGI = 190,000 + 30,000 dividends = 220,000; excess 20,000.
    // NII 30,000; min 20,000. NIIT = 3.8% x 20,000 = 760.
    const { result } = analyze(mk({
      wages: 190000,
      income1099: { div: [{ payer: "Sample Fund", ordinaryDividends: 30000, qualifiedDividends: 0 }] },
    }));
    assert.equal(result.niit.nii, 30000);
    assert.equal(round2(result.niit.amount), 760);
  });

  it("test_niit_cg_distributions", () => {
    // AGI = 190,000 + 30,000 capital gain distributions = 220,000; excess 20,000.
    // The distributions reach NII once, through 1040 line 7: NII 30,000.
    // NIIT = 3.8% x 20,000 = 760.
    const { result, parsed } = analyze(mk({
      wages: 190000,
      income1099: {
        div: [{ payer: "Sample Fund", ordinaryDividends: 0, capitalGainDistributions: 30000 }],
      },
    }));
    const f1040 = getFormLines("f1040", result, parsed);
    assert.equal(f1040["7"], 30000);
    assert.equal(result.niit.nii, 30000);
    assert.equal(round2(result.niit.amount), 760);
  });

  it("test_niit_net_gain_after_loss_limit_gain", () => {
    // Long-term 35,000 proceeds - 10,000 basis = +25,000.
    // AGI = 190,000 + 25,000 = 215,000; excess 15,000.
    // NII = 1040 line 7 = 25,000; min 15,000.
    // NIIT = 3.8% x 15,000 = 570.
    const { result } = analyze(mk({
      wages: 190000,
      capitalGains: [
        { description: "Sample LT lot", dateSold: "2025-09-01", proceeds: 35000, costBasis: 10000, isLongTerm: true },
      ],
    }));
    assert.equal(result.agi, 215000);
    assert.equal(result.niit.nii, 25000);
    assert.equal(round2(result.niit.amount), 570);
  });

  it("test_niit_loss_limit_reduces_nii", () => {
    // Short-term 1,000 proceeds - 11,000 basis = -10,000, limited to -3,000.
    // AGI = 205,000 + 3,500 - 3,000 = 205,500; excess 5,500.
    // NII = 3,500 - 3,000 = 500; min 500.
    // NIIT = 3.8% x 500 = 19.
    const { result } = analyze(mk({
      wages: 205000,
      income1099: { int: interestForms([3500]) },
      capitalGains: [
        { description: "Sample ST lot", dateSold: "2025-10-01", proceeds: 1000, costBasis: 11000, isLongTerm: false },
      ],
    }));
    assert.equal(result.agi, 205500);
    assert.equal(result.niit.nii, 500);
    assert.equal(round2(result.niit.amount), 19);
  });

  it("test_niit_other_investment_income", () => {
    // Staking income of 30,000 goes on Schedule 1 line 8z and counts as NII.
    // AGI = 190,000 + 30,000 = 220,000; excess 20,000; NII 30,000.
    // NIIT = 3.8% x 20,000 = 760.
    const { result, parsed } = analyze(mk({
      wages: 190000,
      otherInvestmentIncome: 30000,
    }));
    assert.equal(result.agi, 220000);
    assert.equal(result.niit.nii, 30000);
    assert.equal(round2(result.niit.amount), 760);

    const schedule1 = getFormLines("schedule1", result, parsed);
    assert.equal(schedule1["8z"], 30000);

    const f8960 = getFormLines("f8960", result, parsed);
    assert.equal(f8960["7"], 30000);
    assert.equal(f8960["8"], 30000);

    // Treating staking rewards as NII is a judgment call, and the work papers say so.
    assert.ok(result.workPapers.some(w => /judgment/i.test(w.explanation)));
  });

  it("test_niit_excludes_wages", () => {
    // Wages alone are never NII: AGI 300,000, but NII 0 and NIIT 0.
    const { result } = analyze(mk({ wages: 300000 }));
    assert.equal(result.agi, 300000);
    assert.equal(result.niit.nii, 0);
    assert.equal(round2(result.niit.amount), 0);
    assert.equal(result.tax.niit, 0);
  });

  it("test_niit_excludes_tax_exempt_interest", () => {
    // Tax-exempt interest is not on 1040 line 2b:
    // wages 210,000, tax-exempt interest 50,000 -> NII 0, NIIT 0.
    const { result } = analyze(mk({
      wages: 210000,
      income1099: { int: [{ payer: "Sample Bank", interest: 0, taxExemptInterest: 50000 }] },
    }));
    assert.equal(result.income.taxableInterest, 0);
    assert.equal(result.income.taxExemptInterest, 50000);
    assert.equal(result.niit.nii, 0);
    assert.equal(round2(result.niit.amount), 0);
  });
});

describe("Schedule 2, Form 8960 and Form 8959", () => {
  it("test_schedule2_flows_to_1040", () => {
    // Case 1 — NIIT only: wages 190,000 + dividends 30,000.
    // AGI 220,000; MAGI 220,000; NII 30,000; excess 20,000.
    // NIIT = 3.8% x 20,000 = 760.
    const niitRaw = mk({
      wages: 190000,
      income1099: { div: [{ payer: "Sample Fund", ordinaryDividends: 30000, qualifiedDividends: 0 }] },
    });
    const niit = analyze(niitRaw);
    const s2 = getFormLines("schedule2", niit.result, niit.parsed);
    const f1040 = getFormLines("f1040", niit.result, niit.parsed);
    const f8960 = getFormLines("f8960", niit.result, niit.parsed);

    assert.equal(s2["4"], 0);
    assert.equal(s2["11"], 0);
    assert.equal(s2["12"], 760);
    assert.equal(s2["21"], 760);
    assert.equal(f1040["23"], 760);
    assert.equal(f1040["24"], niit.result.result.totalTax);

    const needed = requiredForms(niit.result, niit.parsed);
    assert.ok(needed.includes("schedule2"));
    assert.ok(needed.includes("f8960"));

    // Form 8960: line 2 dividends 30,000; line 8 total 30,000; line 12 NII 30,000;
    // line 13 MAGI 220,000; line 14 threshold 200,000; line 15 = 20,000;
    // line 16 = min(12, 15) = 20,000; line 17 = 3.8% x 20,000 = 760.
    assert.equal(f8960["2"], 30000);
    assert.equal(f8960["8"], 30000);
    assert.equal(f8960["12"], 30000);
    assert.equal(f8960["13"], 220000);
    assert.equal(f8960["14"], 200000);
    assert.equal(f8960["15"], 20000);
    assert.equal(f8960["16"], 20000);
    assert.equal(f8960["17"], 760);

    // Case 2 — Additional Medicare only: Medicare wages 250,000.
    // 0.9% x (250,000 - 200,000) = 450; box 6 = 1.45% x 250,000 = 3,625 withheld,
    // so nothing extra was withheld.
    const medicareRaw = mk({ wages: 250000 });
    const medicare = analyze(medicareRaw);
    const s2Medicare = getFormLines("schedule2", medicare.result, medicare.parsed);
    const f1040Medicare = getFormLines("f1040", medicare.result, medicare.parsed);
    const f8959 = getFormLines("f8959", medicare.result, medicare.parsed);

    assert.equal(s2Medicare["11"], 450);
    assert.equal(s2Medicare["21"], 450);
    assert.equal(f1040Medicare["23"], 450);

    const medicareNeeded = requiredForms(medicare.result, medicare.parsed);
    assert.ok(medicareNeeded.includes("schedule2"));
    assert.ok(medicareNeeded.includes("f8959"));

    // Form 8959: line 1 box 5 250,000; line 5 threshold 200,000; line 6 50,000;
    // line 7 = 0.9% x 50,000 = 450; line 18 = 450; line 19 box 6 total 3,625;
    // line 20 = line 1 = 250,000; line 21 = 1.45% x 250,000 = 3,625;
    // line 22 = 3,625 - 3,625 = 0; line 24 = 0.
    assert.equal(f8959["1"], 250000);
    assert.equal(f8959["5"], 200000);
    assert.equal(f8959["6"], 50000);
    assert.equal(f8959["7"], 450);
    assert.equal(f8959["18"], 450);
    assert.equal(f8959["19"], 3625);
    assert.equal(f8959["20"], 250000);
    assert.equal(f8959["21"], 3625);
    assert.equal(f8959["22"], 0);
    assert.equal(f8959["24"], 0);

    // Case 3 — self-employment tax keeps its place on Schedule 2 line 4.
    const seRaw = mk({
      fs: "mfj",
      w2s: fixture.w2s,
      selfEmployment: {
        businessName: "Freelance Sample",
        grossReceipts: 50000,
        costOfGoodsSold: 0,
        expenses: { legalAndProfessional: 500, officeExpense: 200, supplies: 300, utilities: 100 },
        homeOfficeDeduction: 1500,
      },
    });
    const se = analyze(seRaw);
    const s2Se = getFormLines("schedule2", se.result, se.parsed);
    const f1040Se = getFormLines("f1040", se.result, se.parsed);

    assert.ok(se.result.tax.seTax > 0, "the fixture-based return should carry SE tax");
    assert.equal(s2Se["4"], round2(se.result.tax.seTax));
    assert.equal(
      f1040Se["23"],
      round2(se.result.tax.seTax + se.result.tax.additionalMedicareTax + se.result.tax.niit)
    );
    // Line 21 is the sum of lines 4, 11 and 12.
    assert.equal(
      s2Se["21"],
      round2(se.result.tax.seTax + se.result.tax.additionalMedicareTax + se.result.tax.niit)
    );
  });

  it("test_f8959_withheld_credit_aggregated", () => {
    // MFJ, two W-2s: A box 5 150,000 with box 6 2,175 (1.45%);
    // B box 5 140,000 with box 6 2,130 (1.45% = 2,030 plus 100 extra).
    // Box 5 total 290,000; threshold 250,000; additional tax 0.9% x 40,000 = 360.
    // Line 19 = 2,175 + 2,130 = 4,305; line 21 = 1.45% x 290,000 = 4,205;
    // line 22 = 100, which is the credit on 1040 line 25c.
    const raw = mk({
      fs: "mfj",
      w2s: [
        makeW2({ employer: "Alpha Co", wages: 150000, medicareWages: 150000, medicareTaxWithheld: 2175 }),
        makeW2({ employer: "Beta Co", wages: 140000, medicareWages: 140000, medicareTaxWithheld: 2130 }),
      ],
    });
    const { result, parsed } = analyze(raw);
    const f8959 = getFormLines("f8959", result, parsed);
    const f1040 = getFormLines("f1040", result, parsed);

    assert.equal(f8959["1"], 290000);
    assert.equal(f8959["5"], 250000);
    assert.equal(f8959["6"], 40000);
    assert.equal(f8959["7"], 360);
    assert.equal(f8959["19"], 4305);
    assert.equal(f8959["20"], 290000);
    assert.equal(f8959["21"], 4205);
    assert.equal(f8959["22"], 100);
    assert.equal(result.payments.additionalMedicareWithheld, 100);
    assert.equal(f1040["25c"], 100);
  });
});

describe("Schedule B", () => {
  it("test_scheduleB_threshold", () => {
    // Each test is a separate return: the 1,500 test is per form type, not a sum.
    const cases = [
      {
        label: "interest exactly 1,500",
        income1099: { int: interestForms([1500]) },
        required: false,
      },
      {
        label: "interest 1,501",
        income1099: { int: interestForms([1501]) },
        required: true,
      },
      {
        label: "dividends exactly 1,500",
        income1099: { div: dividendForms([1500]) },
        required: false,
      },
      {
        label: "dividends 1,501",
        income1099: { div: dividendForms([1501]) },
        required: true,
      },
      {
        label: "interest 1,000 plus dividends 1,000",
        income1099: { int: interestForms([1000]), div: dividendForms([1000]) },
        required: false,
      },
    ];

    for (const c of cases) {
      const raw = mk({ wages: 0, income1099: c.income1099 });
      const { result, parsed } = analyze(raw);
      const needed = requiredForms(result, parsed);
      assert.equal(needed.includes("scheduleB"), c.required, c.label);
    }

    // A foreign account question answered Yes requires Part III, hence the form.
    const foreign = mk({
      wages: 0,
      income1099: { int: interestForms([100]) },
      scheduleBAnswers: { ...ALL_NO_ANSWERS, foreignAccount: true },
    });
    const foreignAnalyzed = analyze(foreign);
    assert.equal(
      requiredForms(foreignAnalyzed.result, foreignAnalyzed.parsed).includes("scheduleB"),
      true,
      "a foreign account answer should require Schedule B"
    );
  });

  it("test_scheduleB_interest_lines", () => {
    // Two 1099-INT payers: 900 + 601 = 1,501 of taxable interest.
    const raw = mk({
      wages: 0,
      income1099: { int: [{ payer: "Sample Bank A", interest: 900 }, { payer: "Sample Bank B", interest: 601 }] },
    });
    const { result, parsed } = analyze(raw);

    assert.equal(getFormLines("scheduleB", result, parsed)["4"], 1501);
    assert.equal("scheduleB" in getAllFormLines(result, parsed), true);

    const lines = getFormLines("scheduleB", result, parsed);
    assert.equal(lines["1_1_payer"], "Sample Bank A");
    assert.equal(lines["1_1_amount"], 900);
    assert.equal(lines["1_2_payer"], "Sample Bank B");
    assert.equal(lines["1_2_amount"], 601);

    // A return that does not need the form gets no Schedule B from getAllFormLines.
    const plain = analyze(mk({ wages: 20000 }));
    assert.equal("scheduleB" in getAllFormLines(plain.result, plain.parsed), false);
  });

  it("test_scheduleB_dividend_lines_and_answers", () => {
    // Interest 900 + 601 = 1,501; dividends 700 + 800 = 1,500.
    const raw = mk({
      wages: 0,
      income1099: {
        int: [{ payer: "Sample Bank A", interest: 900 }, { payer: "Sample Bank B", interest: 601 }],
        div: [{ payer: "Sample Fund A", ordinaryDividends: 700 }, { payer: "Sample Fund B", ordinaryDividends: 800 }],
      },
      scheduleBAnswers: {
        foreignAccount: true,
        fbarRequired: true,
        foreignCountries: ["Testland"],
        foreignTrust: false,
      },
    });
    const { result, parsed } = analyze(raw);
    const lines = getFormLines("scheduleB", result, parsed);

    assert.equal(lines["4"], 1501);
    assert.equal(lines["6"], 1500);
    assert.equal(lines["5_1_payer"], "Sample Fund A");
    assert.equal(lines["5_1_amount"], 700);
    assert.equal(lines["5_2_payer"], "Sample Fund B");
    assert.equal(lines["5_2_amount"], 800);

    // Part III: 7a foreign account Yes, 7b the country, 8 foreign trust No.
    assert.equal(lines["7a"], "Yes");
    assert.equal(lines["7b"], "Testland");
    assert.equal(lines["8"], "No");
  });
});

describe("Schedule D requirement", () => {
  it("test_sched_d_required_with_carryover_only", () => {
    // A carry-in with no transactions still needs Schedule D (lines 6 and 14).
    const raw = mk({
      wages: 60000,
      capitalLossCarryover: { shortTerm: 500, longTerm: 0 },
    });
    const { result, parsed } = analyze(raw);
    assert.ok(requiredForms(result, parsed).includes("scheduleD"));

    // An unparsed return without the carryover field must not break requiredForms.
    const rawWithoutCarryover = mk({ wages: 60000 });
    assert.doesNotThrow(() => requiredForms(result, rawWithoutCarryover));
  });
});

describe("T1b review fixes", () => {
  it("test_t1bfix_1_f8959_part_ii_se_earnings", () => {
    // Single, W-2 Medicare wages 190,000, Schedule C net profit 20,000.
    // SE earnings 20,000 x 0.9235 = 18,470; the 200,000 threshold is 10,000 above
    // the wages, so 8,470 of SE earnings is taxed at 0.9% = 76.23.
    const raw = mk({
      fs: "single",
      wages: 190000,
      selfEmployment: {
        businessName: "Sample Sole",
        grossReceipts: 20000,
        costOfGoodsSold: 0,
        expenses: {},
        homeOfficeDeduction: 0,
      },
    });
    const { result, parsed } = analyze(raw);

    assert.equal(result.tax.additionalMedicareTax, 76.23);
    assert.equal(result.additionalMedicare.amount, 76.23);
    assert.equal(result.additionalMedicare.wagesAmount, 0);
    assert.equal(result.additionalMedicare.seEarnings, 18470);
    assert.equal(result.additionalMedicare.seAmount, 76.23);

    const f8959 = getFormLines("f8959", result, parsed);
    assert.equal(f8959["7"], 0);
    assert.equal(f8959["8"], 18470);
    assert.equal(f8959["9"], 200000);
    assert.equal(f8959["10"], 190000);
    assert.equal(f8959["11"], 10000);
    assert.equal(f8959["12"], 8470);
    assert.equal(f8959["13"], 76.23);
    assert.equal(f8959["18"], 76.23);

    const needed = requiredForms(result, parsed);
    assert.ok(needed.includes("f8959"));
    assert.ok(needed.includes("schedule2"));
  });

  it("test_t1bfix_1_f8959_part_ii_below_threshold", () => {
    // Single, no wages, Schedule C net profit 10,000: SE earnings 9,235, which is
    // below the 200,000 threshold, so lines 12 and 13 stay at zero.
    const { result, parsed } = analyze(mk({
      fs: "single",
      wages: 0,
      selfEmployment: {
        businessName: "Sample Sole",
        grossReceipts: 10000,
        costOfGoodsSold: 0,
        expenses: {},
        homeOfficeDeduction: 0,
      },
    }));

    assert.equal(result.additionalMedicare.seEarnings, 9235);
    assert.equal(result.additionalMedicare.seAmount, 0);
    assert.equal(result.tax.additionalMedicareTax, 0);

    const f8959 = getFormLines("f8959", result, parsed);
    assert.equal(f8959["8"], 9235);
    assert.equal(f8959["12"], 0);
    assert.equal(f8959["13"], 0);
  });

  it("test_t1bfix_3_scheduleC_loss_still_required", () => {
    // Gross receipts 5,000 with 8,000 of expenses: a 3,000 net loss, and no
    // result.selfEmployment object, but Schedule C is still needed.
    const raw = mk({
      selfEmployment: {
        businessName: "Sample Sole",
        grossReceipts: 5000,
        costOfGoodsSold: 0,
        expenses: { other: 8000 },
        homeOfficeDeduction: 0,
      },
    });
    const { result, parsed } = analyze(raw);

    assert.equal(result.income.schedCNetProfit, -3000);
    assert.equal(result.selfEmployment, null);
    assert.ok(requiredForms(result, parsed).includes("scheduleC"));
    assert.equal(getFormLines("scheduleC", result, parsed)["31"], -3000);
  });

  it("test_t1bfix_3_scheduleC_1099nec_only", () => {
    // One 1099-NEC of 12,000 and no Schedule C data.
    const raw = mk({
      wages: 0,
      income1099: { nec: [{ payer: "Sample Client", nonemployeeCompensation: 12000 }] },
    });
    const { result, parsed } = analyze(raw);

    const needed = requiredForms(result, parsed);
    assert.ok(needed.includes("scheduleC"));
    assert.ok(needed.includes("scheduleSE"));

    const schC = getFormLines("scheduleC", result, parsed);
    assert.equal(schC["1"], 12000);
    assert.equal(schC["3"], 12000);
    assert.equal(schC["5"], 12000);
    assert.equal(schC["7"], 12000);
    assert.equal(schC["29"], 12000);
    assert.equal(schC["31"], 12000);
  });

  it("test_t1bfix_3_scheduleC_with_business_and_nec", () => {
    // Schedule C gross receipts 20,000 plus a 12,000 1099-NEC: 32,000 total.
    const raw = mk({
      income1099: { nec: [{ payer: "Sample Client", nonemployeeCompensation: 12000 }] },
      selfEmployment: {
        businessName: "Sample Sole",
        grossReceipts: 20000,
        costOfGoodsSold: 0,
        expenses: {},
        homeOfficeDeduction: 0,
      },
    });
    const { result, parsed } = analyze(raw);

    const schC = getFormLines("scheduleC", result, parsed);
    assert.equal(schC["1"], 32000);
    assert.equal(schC["7"], 32000);
    assert.equal(schC["29"], 32000);
    assert.equal(schC["31"], 32000);
  });

  it("test_t1bfix_5_collectible_transaction_throws", () => {
    const raw = mk({
      capitalGains: [{
        description: "Sample collectible lot",
        dateSold: "2025-09-15",
        proceeds: 30000,
        costBasis: 10000,
        isLongTerm: true,
        isCollectible: true,
      }],
    });
    const parsed = TaxReturn.parse(raw);
    assert.equal(parsed.capitalGains[0].isCollectible, true);
    assert.throws(
      () => calc(raw),
      (err) => {
        assert.ok(err.message.includes("28%-rate (collectibles) gain not supported"));
        return true;
      }
    );
  });

  it("test_t1bfix_5_normal_transaction_defaults_false", () => {
    const raw = mk({
      capitalGains: [{
        description: "Sample LT lot",
        dateSold: "2025-09-15",
        proceeds: 35000,
        costBasis: 10000,
        isLongTerm: true,
      }],
    });
    const parsed = TaxReturn.parse(raw);
    assert.equal(parsed.capitalGains[0].isCollectible, false);

    const result = calc(raw);
    assert.equal(result.income.netCapitalGain, 25000);
  });

  it("test_t1bfix_6_1099int_box3_is_taxable_interest", () => {
    // Box 1 1,000 plus box 3 700 is 1,700 of taxable interest, over the
    // 1,500 Schedule B threshold.
    const raw = mk({
      wages: 0,
      income1099: { int: [{ payer: "Sample Bank", interest: 1000, usSavingsBondInterest: 700 }] },
    });
    const { result, parsed } = analyze(raw);

    assert.equal(result.income.taxableInterest, 1700);
    assert.equal(getFormLines("f1040", result, parsed)["2b"], 1700);
    assert.equal(getFormLines("scheduleB", result, parsed)["2"], 1700);
    assert.ok(requiredForms(result, parsed).includes("scheduleB"));
  });

  it("test_t1bfix_6_1099int_box3_in_niit", () => {
    // Wages 199,000 + 1,700 interest = AGI 200,700; excess 700.
    // NII 1,700; NIIT = 3.8% x 700 = 26.60.
    const { result } = analyze(mk({
      wages: 199000,
      income1099: { int: [{ payer: "Sample Bank", interest: 1000, usSavingsBondInterest: 700 }] },
    }));

    assert.equal(result.agi, 200700);
    assert.equal(result.niit.nii, 1700);
    assert.equal(round2(result.niit.amount), 26.6);
  });

  it("test_t1bfix_7_f8960_line12_not_negative", () => {
    // Interest 100 and a long-term loss of 20,000 limited to 3,000:
    // NII = 100 - 3,000 = -2,900, so Form 8960 line 12 cannot be negative.
    const raw = mk({
      wages: 50000,
      income1099: { int: [{ payer: "Sample Bank", interest: 100 }] },
      capitalGains: [{
        description: "Sample LT lot",
        dateSold: "2025-11-01",
        proceeds: 0,
        costBasis: 20000,
        isLongTerm: true,
      }],
    });
    const { result, parsed } = analyze(raw);

    assert.equal(result.income.netCapitalGain, -3000);
    assert.equal(result.niit.nii, -2900);
    const f8960 = getFormLines("f8960", result, parsed);
    assert.equal(f8960["5a"], -3000);
    assert.equal(f8960["12"], 0);
  });

  it("test_t1bfix_8_scheduleD21_loss_within_limit", () => {
    // A 2,000 long-term loss is below the 3,000 limit, so all of it is deductible.
    const raw = mk({
      capitalGains: [{
        description: "Sample LT lot",
        dateSold: "2025-07-15",
        proceeds: 0,
        costBasis: 2000,
        isLongTerm: true,
      }],
    });
    const { result } = analyze(raw);

    assert.equal(result.scheduleD.line21, -2000);
    const paper = result.workPapers.find(w => w.line === "scheduleD.21");
    assert.ok(paper);
    assert.equal(paper.value, -2000);
    assert.match(paper.explanation, /within the annual limit/);
  });

  it("test_t1bfix_8_scheduleD21_loss_over_limit", () => {
    // A 5,000 long-term loss is capped at 3,000, and the rest carries forward.
    const raw = mk({
      capitalGains: [{
        description: "Sample LT lot",
        dateSold: "2025-07-15",
        proceeds: 0,
        costBasis: 5000,
        isLongTerm: true,
      }],
    });
    const { result } = analyze(raw);

    assert.equal(result.scheduleD.line21, -3000);
    const paper = result.workPapers.find(w => w.line === "scheduleD.21");
    assert.ok(paper);
    assert.equal(paper.value, -3000);
    assert.match(paper.explanation, /carries forward/);
  });

  it("test_t1bfix_9_other_investment_income_min_zero", () => {
    assert.equal(TaxReturn.safeParse(mk({ otherInvestmentIncome: -1 })).success, false);
    assert.equal(TaxReturn.safeParse(mk({ otherInvestmentIncome: 0 })).success, true);
    assert.equal(TaxReturn.safeParse(mk({ otherInvestmentIncome: 500 })).success, true);
  });

  it("test_t1bfix_10_scheduleB_fbar_line_blank_without_foreign_account", () => {
    const none = analyze(mk({ wages: 0 }));
    assert.equal(getFormLines("scheduleB", none.result, none.parsed)["7a_fbar"], "");

    const yes = analyze(mk({
      wages: 0,
      scheduleBAnswers: {
        foreignAccount: true,
        fbarRequired: true,
        foreignCountries: ["Testland"],
        foreignTrust: false,
      },
    }));
    assert.equal(getFormLines("scheduleB", yes.result, yes.parsed)["7a_fbar"], "Yes");

    const no = analyze(mk({
      wages: 0,
      scheduleBAnswers: {
        foreignAccount: true,
        fbarRequired: false,
        foreignCountries: ["Testland"],
        foreignTrust: false,
      },
    }));
    assert.equal(getFormLines("scheduleB", no.result, no.parsed)["7a_fbar"], "No");
  });

  it("test_t1bfix_11_niit_deductions_work_paper", () => {
    // Lines 9a-10 are not applied, so NII may be overstated.
    const { result } = analyze(mk({
      wages: 0,
      income1099: { int: interestForms([1000]) },
    }));
    const paper = result.workPapers.find(w => w.line === "niit.deductions");
    assert.ok(paper);
    assert.match(paper.explanation, /9a/);
    assert.match(paper.explanation, /overstated/);

    const s212 = result.workPapers.findIndex(w => w.line === "schedule2.12");
    const deductions = result.workPapers.findIndex(w => w.line === "niit.deductions");
    assert.equal(deductions, s212 + 1);

    // The entry is unconditional, even with no investment income.
    const wagesOnly = analyze(mk({}));
    assert.ok(wagesOnly.result.workPapers.some(w => w.line === "niit.deductions"));
  });
});

describe("T1b re-review follow-ups", () => {
  it("test_fu1_sch1_line3_equals_schc31", () => {
    // One 1099-NEC of 12,000 and no other business data: the same business
    // income sits on Schedule 1 line 3 and Schedule C line 31.
    const necOnly = analyze(mk({
      wages: 0,
      income1099: { nec: [{ payer: "Sample Client", nonemployeeCompensation: 12000 }] },
    }));
    const necSchedule1 = getFormLines("schedule1", necOnly.result, necOnly.parsed);
    const necScheduleC = getFormLines("scheduleC", necOnly.result, necOnly.parsed);
    assert.equal(necScheduleC["31"], 12000);
    assert.equal(necSchedule1["3"], 12000);
    assert.equal(necSchedule1["3"], necScheduleC["31"]);

    // Schedule C gross receipts 20,000 with no expenses plus the same 12,000
    // 1099-NEC: 32,000 on both lines.
    const both = analyze(mk({
      wages: 0,
      income1099: { nec: [{ payer: "Sample Client", nonemployeeCompensation: 12000 }] },
      selfEmployment: {
        businessName: "Sample Sole",
        grossReceipts: 20000,
        costOfGoodsSold: 0,
        expenses: {},
        homeOfficeDeduction: 0,
      },
    }));
    const bothSchedule1 = getFormLines("schedule1", both.result, both.parsed);
    const bothScheduleC = getFormLines("scheduleC", both.result, both.parsed);
    assert.equal(bothScheduleC["31"], 32000);
    assert.equal(bothSchedule1["3"], 32000);
    assert.equal(bothSchedule1["3"], bothScheduleC["31"]);
  });

  it("test_fu2_scheduleB_payer_lines_include_box3", () => {
    // Bank A reports box 1 1,000 and box 3 700; Bank B reports box 1 300.
    // Each payer line carries that payer's box 1 plus box 3, so the part I
    // lines add up to line 2.
    const { result, parsed } = analyze(mk({
      wages: 0,
      income1099: {
        int: [
          { payer: "Sample Bank A", interest: 1000, usSavingsBondInterest: 700 },
          { payer: "Sample Bank B", interest: 300 },
        ],
      },
    }));
    const lines = getFormLines("scheduleB", result, parsed);

    assert.equal(lines["1_1_payer"], "Sample Bank A");
    assert.equal(lines["1_1_amount"], 1700);
    assert.equal(lines["1_2_payer"], "Sample Bank B");
    assert.equal(lines["1_2_amount"], 300);
    assert.equal(lines["2"], 2000);
    assert.equal(result.income.taxableInterest, 2000);
    assert.equal(lines["1_1_amount"] + lines["1_2_amount"], lines["2"]);
  });

  it("test_fu3_eitc_phase_in_uses_published_max", () => {
    const oneChild = () => [makeDependent({ eitc: true })];

    // TY2024, single, one qualifying child, wages 30,010. The band midpoint is
    // 30,025, above the 12,390 earned income amount, so the phase-in is the
    // 4,213 maximum. Reduction 15.98% x (30,025 - 22,720 = 7,305) = 1,167.339,
    // leaving 3,045.661 -> 3,046.
    const y2024 = calc(mk({ year: 2024, fs: "single", wages: 30010, dependents: oneChild() }));
    assert.equal(y2024.agi, 30010);
    assert.equal(y2024.credits.eitc, 3046);

    // TY2025, the same shape: the phase-in is the 4,328 maximum, and the
    // reduction is 15.98% x (30,025 - 23,350 = 6,675) = 1,066.665,
    // leaving 3,261.335 -> 3,261.
    const y2025 = calc(mk({ year: 2025, fs: "single", wages: 30010, dependents: oneChild() }));
    assert.equal(y2025.agi, 30010);
    assert.equal(y2025.credits.eitc, 3261);

    // Below the phase-out start nothing is reduced, so the credit is the
    // published maximum: 4,213 for 2024 and 4,328 for 2025.
    const max2024 = calc(mk({ year: 2024, fs: "single", wages: 14000, dependents: oneChild() }));
    assert.equal(max2024.credits.eitc, 4213);
    const max2025 = calc(mk({ year: 2025, fs: "single", wages: 14000, dependents: oneChild() }));
    assert.equal(max2025.credits.eitc, 4328);
  });
});