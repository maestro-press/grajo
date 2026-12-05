/**
 * Crow Tax — Schedule 1-A (senior, tips, overtime, car-loan interest) and W-2 detail fields.
 *
 * Run: node --test tests/schedule1a.test.js
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { getFormLines, getAllFormLines, requiredForms } from "../engine/index.js";
import { TaxReturn, W2 } from "../engine/schema.js";
import { mk, makeW2, calc } from "./helpers/builders.js";

// A taxpayer born in 1950 is 65 or older for every year these tests use.
const OLDER = { name: "A Sample", ssn: "000000000", dateOfBirth: "1950-05-05" };

// A joint return with the taxpayer born in March 1958; the spouse's date of birth is
// set by the caller because mk() always installs the fixture spouse object first.
function joint(wages, spouseDob = "1960-12-31") {
  const raw = mk({
    fs: "mfj",
    wages,
    taxpayer: { name: "A Sample", ssn: "000000000", dateOfBirth: "1958-03-10" },
  });
  raw.spouse = { ...raw.spouse, dateOfBirth: spouseDob };
  return raw;
}

// Wages 190,000 plus 20,000 of interest: AGI and MAGI are 210,000 either way.
function interestRaw(schedule1A) {
  return mk({
    wages: 190000,
    income1099: { int: [{ payer: "Sample Bank", interest: 20000 }] },
    ...(schedule1A ? { schedule1A } : {}),
  });
}

// A W-2 whose box 12 carries the given codes.
function codedW2(wages, code12) {
  return { ...makeW2({ wages }), code12 };
}

// Car-loan data with every statutory condition met unless a case overrides one.
// eligibilityConfirmed is the person's own confirmation of the three facts no
// document shows: first lien, personal use, and a purchase rather than a lease
// or refinance.
function carLoan(overrides = {}) {
  return {
    interest: 5000,
    vin: "1HGBH41JXMN109186",
    isNew: true,
    usFinalAssembly: true,
    purchasedAfter2024: true,
    eligibilityConfirmed: true,
    ...overrides,
  };
}

function schedule1APaper(result, line) {
  return result.workPapers.find(w => w.line === line);
}

describe("Schedule 1-A — senior deduction", () => {
  it("test_senior_deduction_two_spouses_phaseout", () => {
    // MFJ, both spouses 65 by year end. MAGI 160,000 is 10,000 over the joint
    // 150,000 threshold; the 6% reduction is 600 for each person's 6,000.
    // Per person 6,000 - 600 = 5,400; two persons -> 10,800.
    const at160 = calc(joint(160000));
    assert.equal(at160.schedule1A.senior.eligiblePersons, 2);
    assert.equal(at160.schedule1A.senior.perPerson, 5400);
    assert.equal(at160.schedule1A.senior.amount, 10800);

    // MAGI 200,000 is 50,000 over: 6% x 50,000 = 3,000 off each 6,000,
    // so 3,000 per person and 6,000 in total.
    const at200 = calc(joint(200000));
    assert.equal(at200.schedule1A.senior.perPerson, 3000);
    assert.equal(at200.schedule1A.senior.amount, 6000);

    // MAGI 250,000 is 100,000 over: 6% x 100,000 = 6,000, which takes each
    // person's 6,000 to zero.
    const at250 = calc(joint(250000));
    assert.equal(at250.schedule1A.senior.perPerson, 0);
    assert.equal(at250.schedule1A.senior.amount, 0);

    // A spouse born 1961-01-02 is not 65 by the end of 2025, so one person is
    // eligible: MAGI 160,000 gives 6,000 - 600 = 5,400.
    const oneSpouse = calc(joint(160000, "1961-01-02"));
    assert.equal(oneSpouse.schedule1A.senior.eligiblePersons, 1);
    assert.equal(oneSpouse.schedule1A.senior.perPerson, 5400);
    assert.equal(oneSpouse.schedule1A.senior.amount, 5400);

    // Single, born 1950-05-05, uses the 75,000 threshold. MAGI 100,000 is
    // 25,000 over: 6% x 25,000 = 1,500, so 6,000 - 1,500 = 4,500.
    const single = calc(mk({ wages: 100000, taxpayer: OLDER }));
    assert.equal(single.schedule1A.senior.eligiblePersons, 1);
    assert.equal(single.schedule1A.senior.perPerson, 4500);
    assert.equal(single.schedule1A.senior.amount, 4500);
  });

  it("test_senior_age_from_dob", () => {
    // TY2025: born on 1961-01-01 is old enough. MAGI 50,000 is under the
    // 75,000 threshold, so the full 6,000 applies.
    const jan1 = calc(mk({ wages: 50000, taxpayer: { ...OLDER, dateOfBirth: "1961-01-01" } }));
    assert.equal(jan1.schedule1A.senior.amount, 6000);

    // One day later, 1961-01-02, is not old enough.
    const jan2 = calc(mk({ wages: 50000, taxpayer: { ...OLDER, dateOfBirth: "1961-01-02" } }));
    assert.equal(jan2.schedule1A.senior.eligiblePersons, 0);
    assert.equal(jan2.schedule1A.senior.amount, 0);

    // No date of birth on the return: the over-65 flag stands in for it, so
    // MAGI 50,000 still gives the full 6,000.
    const flagged = calc(mk({
      wages: 50000,
      taxpayer: { name: "A Sample", ssn: "000000000" },
      specialSituations: { over65Taxpayer: true },
    }));
    assert.equal(flagged.schedule1A.senior.eligiblePersons, 1);
    assert.equal(flagged.schedule1A.senior.amount, 6000);

    // TY2026 moves the birth-date test one year: 1962-01-01 qualifies,
    // 1962-01-02 does not. MAGI 50,000 is under the threshold in both.
    const ty2026jan1 = calc(mk({ year: 2026, wages: 50000, taxpayer: { ...OLDER, dateOfBirth: "1962-01-01" } }));
    assert.equal(ty2026jan1.schedule1A.senior.amount, 6000);
    const ty2026jan2 = calc(mk({ year: 2026, wages: 50000, taxpayer: { ...OLDER, dateOfBirth: "1962-01-02" } }));
    assert.equal(ty2026jan2.schedule1A.senior.amount, 0);
  });
});

describe("Schedule 1-A — married filing separately", () => {
  it("test_mfs_ineligible", () => {
    // MFS is barred from the senior, tips and overtime parts: the taxpayer is 65
    // and both manual entries are present, but every part stays at zero.
    const mfs = calc(mk({
      fs: "mfs",
      wages: 50000,
      taxpayer: OLDER,
      schedule1A: { tipsQualifiedOccupation: true, tips: 5000, overtimePremium: 3000 },
    }));
    assert.equal(mfs.schedule1A.senior.amount, 0);
    assert.equal(mfs.schedule1A.tips.amount, 0);
    assert.equal(mfs.schedule1A.overtime.amount, 0);
    assert.equal(mfs.schedule1A.total, 0);
    assert.ok(schedule1APaper(mfs, "schedule1A.senior"));

    // Car-loan interest is not barred for MFS. MAGI 80,000 is under the
    // 100,000 threshold, so all 4,000 of interest is allowed.
    const carLow = calc(mk({
      fs: "mfs",
      wages: 80000,
      schedule1A: { carLoan: carLoan({ interest: 4000 }) },
    }));
    assert.equal(carLow.schedule1A.carLoan.amount, 4000);

    // MAGI 100,500 is 500 over: 500 / 1,000 rounds up to one step of 200,
    // so 4,000 - 200 = 3,800.
    const carHigh = calc(mk({
      fs: "mfs",
      wages: 100500,
      schedule1A: { carLoan: carLoan({ interest: 4000 }) },
    }));
    assert.equal(carHigh.schedule1A.carLoan.amount, 3800);
  });
});

describe("Schedule 1-A — overtime premium", () => {
  it("test_overtime_caps_single_vs_mfj", () => {
    const overtime = (fs, wages, premium) =>
      calc(mk({ fs, wages, schedule1A: { overtimePremium: premium } })).schedule1A.overtime.amount;

    // Single cap 12,500, MAGI 90,000 under 150,000: 12,500 of the 15,000.
    assert.equal(overtime("single", 90000, 15000), 12500);

    // MFJ cap 25,000, MAGI 120,000 under 300,000: 25,000 of the 30,000.
    assert.equal(overtime("mfj", 120000, 30000), 25000);

    // MFJ, premium 15,000 under the joint cap: all of it.
    assert.equal(overtime("mfj", 120000, 15000), 15000);

    // Single MAGI 155,500 is 5,500 over: 5 full steps x 100 = 500,
    // so 12,500 - 500 = 12,000.
    assert.equal(overtime("single", 155500, 12500), 12000);

    // MFJ MAGI 300,999 is 999 over: no full step, so 25,000 stands.
    assert.equal(overtime("mfj", 300999, 25000), 25000);

    // MFJ MAGI 302,000 is 2,000 over: 2 steps x 100 = 200,
    // so 25,000 - 200 = 24,800.
    assert.equal(overtime("mfj", 302000, 25000), 24800);
  });
});

describe("Schedule 1-A — tips", () => {
  it("test_tips_require_qualified_occupation", () => {
    const tips = (wages, entries) => calc(mk({ wages, schedule1A: entries }));

    // 5,000 of tips counts for nothing unless the occupation is flagged, and the
    // work paper is there to explain the zero.
    const unqualified = tips(60000, { tips: 5000, tipsQualifiedOccupation: false });
    assert.equal(unqualified.schedule1A.tips.amount, 0);
    assert.ok(schedule1APaper(unqualified, "schedule1A.tips"));

    // Flagged, MAGI 60,000 under 150,000: the full 5,000.
    assert.equal(tips(60000, { tips: 5000, tipsQualifiedOccupation: true }).schedule1A.tips.amount, 5000);

    // The cap is 25,000 for the return.
    assert.equal(tips(60000, { tips: 30000, tipsQualifiedOccupation: true }).schedule1A.tips.amount, 25000);

    // MAGI 155,500 is 5,500 over: 5 full steps x 100 = 500,
    // so 25,000 - 500 = 24,500.
    assert.equal(tips(155500, { tips: 30000, tipsQualifiedOccupation: true }).schedule1A.tips.amount, 24500);

    // MAGI 150,999 is 999 over: the 999/1,000 rounds down to no step, so 25,000.
    assert.equal(tips(150999, { tips: 30000, tipsQualifiedOccupation: true }).schedule1A.tips.amount, 25000);
  });
});

describe("Schedule 1-A — car-loan interest", () => {
  it("test_car_loan_interest_cap_phaseout", () => {
    const car = (fs, wages, interest) =>
      calc(mk({ fs, wages, schedule1A: { carLoan: carLoan({ interest }) } })).schedule1A.carLoan.amount;

    // Single cap 10,000. MAGI 100,000 is exactly at the threshold: 12,000 of
    // interest is capped, with no reduction.
    assert.equal(car("single", 100000, 12000), 10000);

    // MAGI 103,200 is 3,200 over: 3,200 / 1,000 rounds up to 4 steps x 200 = 800,
    // so 10,000 - 800 = 9,200.
    assert.equal(car("single", 103200, 12000), 9200);

    // MAGI 100,001: the first 1,000 portion costs 200, so 5,000 - 200 = 4,800.
    assert.equal(car("single", 100001, 5000), 4800);

    // MAGI 150,000 is 50,000 over: 50 steps x 200 = 10,000, which takes the
    // 5,000 of interest to zero.
    assert.equal(car("single", 150000, 5000), 0);

    // MFJ threshold 200,000, MAGI at the threshold: 6,000 of the 10,000 cap.
    assert.equal(car("mfj", 200000, 6000), 6000);
  });

  it("test_car_loan_conditions", () => {
    // Each of these breaks one condition, so nothing is allowed; the work paper
    // names the condition that failed. MAGI 60,000 is under the threshold.
    const cases = [
      { label: "vehicle is not new", carLoan: carLoan({ interest: 5000, isNew: false }) },
      { label: "not assembled in the US", carLoan: carLoan({ interest: 5000, usFinalAssembly: false }) },
      { label: "debt taken before 2025", carLoan: carLoan({ interest: 5000, purchasedAfter2024: false }) },
      {
        label: "VIN absent",
        carLoan: { interest: 5000, isNew: true, usFinalAssembly: true, purchasedAfter2024: true },
      },
      { label: "VIN empty", carLoan: carLoan({ interest: 5000, vin: "" }) },
      {
        label: "eligibility not confirmed",
        carLoan: carLoan({ interest: 5000, eligibilityConfirmed: false }),
      },
    ];

    for (const c of cases) {
      const result = calc(mk({ wages: 60000, schedule1A: { carLoan: c.carLoan } }));
      assert.equal(result.schedule1A.carLoan.amount, 0, c.label);
      const paper = schedule1APaper(result, "schedule1A.carLoan");
      assert.ok(paper, c.label);
      assert.match(paper.explanation, /VIN|new|assembly|2024|first lien|personal use/i, c.label);
    }
  });

  it("test_car_loan_eligibility_not_confirmed", () => {
    // Every flag true and the interest entered, but the person has not confirmed
    // the facts a document cannot show. MAGI 60,000 is under the 100,000
    // threshold, so nothing else would stop the 5,000 from being allowed.
    const notConfirmed = calc(mk({
      wages: 60000,
      schedule1A: { carLoan: carLoan({ interest: 5000, eligibilityConfirmed: false }) },
    }));
    assert.equal(notConfirmed.schedule1A.carLoan.amount, 0);
    const text = schedule1APaper(notConfirmed, "schedule1A.carLoan").explanation;
    assert.match(text, /first lien/i);
    assert.match(text, /personal use/i);

    // With the confirmation, MAGI 60,000 is under the threshold: all 5,000.
    const confirmed = calc(mk({
      wages: 60000,
      schedule1A: { carLoan: carLoan({ interest: 5000 }) },
    }));
    assert.equal(confirmed.schedule1A.carLoan.amount, 5000);
  });
});

describe("Schedule 1-A — W-2 box 12 codes", () => {
  it("test_tips_overtime_from_box12", () => {
    // TY2026 single, wages 60,000, W-2 code TP 4,000 and code TT 2,500 with the
    // occupation flagged: tips 4,000 and overtime 2,500, so 6,500 in total
    // (MAGI 60,000 is under both thresholds).
    const coded = calc(mk({
      year: 2026,
      wages: 60000,
      w2s: [codedW2(60000, [{ code: "TP", amount: 4000 }, { code: "TT", amount: 2500 }])],
      schedule1A: { tipsQualifiedOccupation: true },
    }));
    assert.equal(coded.schedule1A.tips.amount, 4000);
    assert.equal(coded.schedule1A.overtime.amount, 2500);
    assert.equal(coded.schedule1A.total, 6500);

    // The same return without those codes and without any Schedule 1-A entry:
    // AGI is unchanged and taxable income falls by exactly 6,500.
    const plain = calc(mk({ year: 2026, wages: 60000 }));
    assert.equal(plain.schedule1A.total, 0);
    assert.equal(coded.agi, plain.agi);
    assert.equal(coded.taxableIncome, plain.taxableIncome - 6500);

    // A manual 1,000 of tips adds to the code TP 4,000: 5,000.
    const manualPlusCode = calc(mk({
      year: 2026,
      wages: 60000,
      w2s: [codedW2(60000, [{ code: "TP", amount: 4000 }])],
      schedule1A: { tipsQualifiedOccupation: true, tips: 1000 },
    }));
    assert.equal(manualPlusCode.schedule1A.tips.amount, 5000);

    // Without the occupation flag the code TP 4,000 does not count.
    const unqualified = calc(mk({
      year: 2026,
      wages: 60000,
      w2s: [codedW2(60000, [{ code: "TP", amount: 4000 }])],
      schedule1A: { tipsQualifiedOccupation: false },
    }));
    assert.equal(unqualified.schedule1A.tips.amount, 0);
  });

  it("test_ty2025_manual_entry_no_box12_codes", () => {
    // A 2025 W-2 has no TP/TT codes, so the amounts are entered by hand: the
    // codes are ignored and both parts are zero.
    const codesOnly = calc(mk({
      year: 2025,
      wages: 60000,
      w2s: [codedW2(60000, [{ code: "TP", amount: 4000 }, { code: "TT", amount: 2500 }])],
    }));
    assert.equal(codesOnly.schedule1A.tips.amount, 0);
    assert.equal(codesOnly.schedule1A.overtime.amount, 0);

    // The work papers say the codes do not apply to a 2025 W-2 and the amounts
    // are entered by hand.
    const papers = codesOnly.workPapers.filter(w => w.line.startsWith("schedule1A."));
    const text = papers.map(p => p.explanation).join(" ");
    assert.match(text, /2025/);
    assert.match(text, /manual/i);

    // Entered by hand instead: 4,000 of tips and 2,500 of overtime premium,
    // so 6,500 in total.
    const manual = calc(mk({
      year: 2025,
      wages: 60000,
      w2s: [codedW2(60000, [{ code: "TP", amount: 4000 }, { code: "TT", amount: 2500 }])],
      schedule1A: { tipsQualifiedOccupation: true, tips: 4000, overtimePremium: 2500 },
    }));
    assert.equal(manual.schedule1A.tips.amount, 4000);
    assert.equal(manual.schedule1A.overtime.amount, 2500);
    assert.equal(manual.schedule1A.total, 6500);
  });
});

describe("Schedule 1-A — interaction with the rest of the return", () => {
  it("test_sch1a_not_reducing_agi", () => {
    // MAGI 210,000 is 60,000 over 150,000: 60 steps x 100 = 6,000 off the
    // 12,500 of overtime premium, so 6,500 comes off taxable income only.
    const withItem = calc(interestRaw({ overtimePremium: 12500 }));
    const without = calc(interestRaw(null));

    assert.equal(withItem.schedule1A.overtime.amount, 6500);
    assert.equal(withItem.agi, 210000);
    assert.equal(without.agi, 210000);
    assert.equal(withItem.income.totalIncome, without.income.totalIncome);
    assert.deepEqual(withItem.credits, without.credits);
    assert.equal(withItem.taxableIncome, without.taxableIncome - 6500);
  });

  it("test_sch1a_not_reducing_niit_magi", () => {
    // Same two returns: NIIT MAGI is AGI either way. NII is the 20,000 of
    // interest, of which 10,000 is above the 200,000 threshold,
    // so NIIT = 3.8% x 10,000 = 380 in both.
    const withItem = calc(interestRaw({ overtimePremium: 12500 }));
    const without = calc(interestRaw(null));

    assert.equal(withItem.schedule1A.total, 6500);
    assert.equal(withItem.deduction.schedule1A, 6500);
    assert.equal(withItem.niit.magi, withItem.agi);
    assert.equal(withItem.niit.magi, without.niit.magi);
    assert.equal(withItem.niit.nii, without.niit.nii);
    assert.equal(withItem.niit.amount, without.niit.amount);
    assert.equal(withItem.tax.niit, without.tax.niit);
    assert.equal(withItem.niit.amount, 380);
  });
});

describe("W-2 detail fields", () => {
  it("test_w2_owner_spouse", () => {
    // A W-2 with no owner tag belongs to the taxpayer; "spouse" is kept, and any
    // other tag is rejected.
    assert.equal(W2.parse(makeW2({ wages: 1000 })).owner, "taxpayer");
    assert.equal(W2.parse({ ...makeW2({ wages: 1000 }), owner: "spouse" }).owner, "spouse");
    assert.equal(W2.safeParse({ ...makeW2({ wages: 1000 }), owner: "child" }).success, false);

    // A joint return with one W-2 each: 70,000 + 50,000 = 120,000 of wages.
    const result = calc(mk({
      fs: "mfj",
      w2s: [
        makeW2({ wages: 70000 }),
        { ...makeW2({ wages: 50000 }), owner: "spouse" },
      ],
    }));
    assert.equal(result.income.totalWages, 120000);
  });

  it("test_414h_box14a_not_in_box1", () => {
    // Box 14a pension contributions are reported for information only and are
    // already outside Box 1, so wages and AGI stay at 50,000.
    const raw = mk({
      wages: 50000,
      w2s: [{
        ...makeW2({ wages: 50000 }),
        box14a: [{ description: "414(h)", amount: 3000 }],
        box14b: "",
      }],
    });
    const parsed = TaxReturn.parse(raw);
    const result = calc(raw);
    const without = calc(mk({ wages: 50000 }));

    assert.equal(result.income.totalWages, 50000);
    assert.equal(result.agi, without.agi);
    assert.deepEqual(parsed.w2s[0].box14a, [{ description: "414(h)", amount: 3000 }]);
    assert.equal(parsed.w2s[0].box14b, "");
  });

  it("test_roth_403b_BB_no_deduction", () => {
    // Retirement-plan and informational codes on wages 60,000 change nothing:
    // wages, AGI, taxable income and the bracket tax match a W-2 with no box 12.
    const code12 = [
      { code: "BB", amount: 5000 },
      { code: "D", amount: 2000 },
      { code: "E", amount: 1000 },
      { code: "G", amount: 500 },
      { code: "AA", amount: 700 },
      { code: "EE", amount: 300 },
      { code: "DD", amount: 9000 },
      { code: "TA", amount: 100 },
    ];
    const withCodes = calc(mk({ wages: 60000, w2s: [codedW2(60000, code12)] }));
    const without = calc(mk({ wages: 60000 }));

    assert.equal(withCodes.income.totalWages, 60000);
    assert.equal(withCodes.income.totalWages, without.income.totalWages);
    assert.equal(withCodes.agi, without.agi);
    assert.equal(withCodes.taxableIncome, without.taxableIncome);
    assert.equal(withCodes.tax.bracketTax, without.tax.bracketTax);
    // None of them adds a Schedule 1-A item either.
    assert.equal(withCodes.schedule1A.total, 0);
    assert.equal(without.schedule1A.total, 0);
  });
});

describe("Schedule 1-A — year coverage", () => {
  it("test_ty2024_no_schedule1a", () => {
    // The part starts with TY2025: a 2024 return reports it as unavailable and
    // does not throw, even with a 65+ taxpayer and 5,000 of interest.
    const result = calc(mk({
      year: 2024,
      wages: 0,
      taxpayer: OLDER,
      income1099: { int: [{ payer: "Sample Bank", interest: 5000 }] },
    }));
    assert.equal(result.schedule1A.available, false);
    assert.equal(result.schedule1A.total, 0);
  });
});

describe("Schedule 1-A — forms", () => {
  it("test_schedule1a_form_and_1040_lines", () => {
    // Single, wages 60,000, overtime premium 3,000: MAGI is under the 150,000
    // threshold, so the whole 3,000 is deducted after AGI.
    const raw = mk({ wages: 60000, schedule1A: { overtimePremium: 3000 } });
    const parsed = TaxReturn.parse(raw);
    const result = calc(raw);

    const lines = getFormLines("schedule1a", result, parsed);
    // TY2025 reports the printed Schedule 1-A line numbers: 21 is the overtime
    // premium and 38 is the total deducted after AGI.
    assert.equal(lines["21"], 3000);
    assert.equal(lines["38"], 3000);
    assert.equal(lines._fillByHand, true);

    assert.ok(requiredForms(result, parsed).includes("schedule1a"));
    assert.ok("schedule1a" in getAllFormLines(result, parsed));

    // 1040 line 13b takes the Schedule 1-A total and line 14 adds it to the
    // chosen deduction and the QBI deduction; line 13 stays the QBI deduction.
    const f1040 = getFormLines("f1040", result, parsed);
    assert.equal(f1040["13b"], 3000);
    assert.equal(f1040["14"], result.deduction.chosen + result.deduction.qbiDeduction + 3000);
    assert.equal(f1040["13"], result.deduction.qbiDeduction);

    // With no Schedule 1-A item the form is not required and line 13b is zero.
    const plainRaw = mk({ wages: 60000 });
    const plainParsed = TaxReturn.parse(plainRaw);
    const plain = calc(plainRaw);
    assert.equal(requiredForms(plain, plainParsed).includes("schedule1a"), false);
    assert.equal(getFormLines("f1040", plain, plainParsed)["13b"], 0);
  });
});