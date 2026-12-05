/**
 * Crow Tax — Capital gains, the loss limit and the carryover worksheet (TY2025).
 *
 * Run: node --test tests/capital-gains.test.js
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { getFormLines } from "../engine/index.js";
import { TaxReturn } from "../engine/schema.js";
import { mk, calc } from "./helpers/builders.js";

// A return plus its parsed form, so lines can be read without re-parsing per call.
function analyze(raw) {
  return { result: calc(raw), parsed: TaxReturn.parse(raw) };
}

describe("Capital gains — Schedule D and the loss limit", () => {
  // Both transactions are losses: short-term -4,000 (1,000 proceeds - 5,000 basis)
  // and long-term -2,000 (1,000 proceeds - 3,000 basis).
  function bothLosses() {
    return mk({
      wages: 60000,
      capitalGains: [
        { description: "Sample ST lot", dateSold: "2025-03-10", proceeds: 1000, costBasis: 5000, isLongTerm: false },
        { description: "Sample LT lot", dateSold: "2025-05-10", proceeds: 1000, costBasis: 3000, isLongTerm: true },
      ],
    });
  }

  it("test_st_absorbs_3000_first", () => {
    const { result, parsed } = analyze(bothLosses());
    const schD = getFormLines("scheduleD", result, parsed);
    const f1040 = getFormLines("f1040", result, parsed);

    // Schedule D keeps the full net losses: line 7 -4,000, line 15 -2,000,
    // line 16 = -4,000 + -2,000 = -6,000.
    assert.equal(schD["7"], -4000);
    assert.equal(schD["15"], -2000);
    assert.equal(schD["16"], -6000);

    // Line 21 is the loss allowed this year: the smaller of the 6,000 loss and 3,000.
    assert.equal(schD["21"], -3000);
    assert.equal(f1040["7"], -3000);
    assert.equal(result.income.netCapitalGain, -3000);

    // AGI = 60,000 wages - 3,000 allowed loss = 57,000.
    // Unfloored taxable income = 57,000 - 15,750 standard deduction = 41,250.
    assert.equal(result.agi, 57000);
    assert.equal(result.taxableIncome, 41250);

    // Tax Table band 41,250-41,300, midpoint 41,275:
    // 10% x 11,925 = 1,192.50 + 12% x 29,350 = 3,522 -> 4,714.50 -> 4,715.
    assert.equal(result.tax.bracketTax, 4715);

    // Carryover Worksheet:
    //   line 1 41,250; line 2 3,000; line 3 44,250; line 4 min(2, 3) = 3,000.
    //   Short-term: line 5 4,000; line 6 0 (line 15 is not a gain);
    //               line 7 = 3,000 + 0 = 3,000; line 8 = 4,000 - 3,000 = 1,000.
    //   Long-term:  line 9 2,000; line 10 0; line 11 = 3,000 - 4,000 -> 0;
    //               line 12 = 0 + 0 = 0; line 13 = 2,000 - 0 = 2,000.
    assert.deepEqual(result.capitalLossCarryoverOut, { shortTerm: 1000, longTerm: 2000 });
  });

  it("test_carryover_out_split_st_lt", () => {
    const { result } = analyze(bothLosses());

    // The 3,000 allowed loss is used against the short-term loss first, so the
    // short-term carryover is 4,000 - 3,000 = 1,000 and the long-term loss of
    // 2,000 carries forward whole.
    assert.deepEqual(result.capitalLossCarryoverOut, { shortTerm: 1000, longTerm: 2000 });
  });

  it("test_carryover_low_taxable_income", () => {
    // One short-term transaction: 1,000 proceeds - 6,000 basis = -5,000.
    const raw = mk({
      wages: 18000,
      capitalGains: [
        { description: "Sample ST lot", dateSold: "2025-02-10", proceeds: 1000, costBasis: 6000, isLongTerm: false },
      ],
    });
    const { result, parsed } = analyze(raw);
    const schD = getFormLines("scheduleD", result, parsed);

    // Line 16 = -5,000, limited on line 21 to -3,000.
    assert.equal(schD["16"], -5000);
    assert.equal(schD["21"], -3000);
    assert.equal(result.income.netCapitalGain, -3000);

    // AGI = 18,000 - 3,000 = 15,000; taxable income 15,000 - 15,750 = -750,
    // floored at 0 on the return.
    assert.equal(result.agi, 15000);
    assert.equal(result.taxableIncome, 0);

    // Carryover Worksheet on the unfloored line 1 (-750):
    //   line 1 -750; line 2 3,000; line 3 = -750 + 3,000 = 2,250;
    //   line 4 = min(3,000, 2,250) = 2,250; line 5 5,000; line 6 0;
    //   line 7 = 2,250 + 0 = 2,250; line 8 = 5,000 - 2,250 = 2,750.
    // Line 15 is 0, not a loss, so the long-term carryover is 0.
    // (A floored line 1 of 0 would give 3,000 - 0 = 3,000 and a 2,000 carryover.)
    assert.deepEqual(result.capitalLossCarryoverOut, { shortTerm: 2750, longTerm: 0 });
  });

  it("test_carryover_in_absorbed", () => {
    // No transactions this year, only a carry-in: 1,000 short-term, 2,000 long-term.
    const raw = mk({
      wages: 60000,
      capitalLossCarryover: { shortTerm: 1000, longTerm: 2000 },
    });
    const { result, parsed } = analyze(raw);
    const schD = getFormLines("scheduleD", result, parsed);
    const f1040 = getFormLines("f1040", result, parsed);

    // Line 6 -1,000 (short-term carry-in), line 7 -1,000, line 14 -2,000
    // (long-term carry-in), line 15 -2,000, line 16 = -1,000 + -2,000 = -3,000.
    assert.equal(schD["6"], -1000);
    assert.equal(schD["7"], -1000);
    assert.equal(schD["14"], -2000);
    assert.equal(schD["15"], -2000);
    assert.equal(schD["16"], -3000);
    assert.equal(f1040["7"], -3000);

    // Carryover Worksheet: line 1 41,250; line 2 3,000; line 4 3,000;
    //   short-term: line 5 1,000; line 6 0; line 7 3,000; line 8 = 1,000 - 3,000 -> 0.
    //   long-term:  line 9 2,000; line 10 0; line 11 = 3,000 - 1,000 = 2,000;
    //               line 12 = 0 + 2,000 = 2,000; line 13 = 2,000 - 2,000 = 0.
    assert.deepEqual(result.capitalLossCarryoverOut, { shortTerm: 0, longTerm: 0 });
  });
});

describe("Capital gains — preferential rates", () => {
  it("test_st_loss_offsets_lt_gain_before_rates", () => {
    // Short-term 5,000 proceeds - 15,000 basis = -10,000;
    // long-term 16,000 proceeds - 10,000 basis = +6,000.
    // Dividends: 2,000 ordinary, all of it qualified.
    const raw = mk({
      wages: 40000,
      capitalGains: [
        { description: "Sample ST lot", dateSold: "2025-04-01", proceeds: 5000, costBasis: 15000, isLongTerm: false },
        { description: "Sample LT lot", dateSold: "2025-06-01", proceeds: 16000, costBasis: 10000, isLongTerm: true },
      ],
      income1099: {
        div: [{ payer: "Sample Fund", ordinaryDividends: 2000, qualifiedDividends: 2000 }],
      },
    });
    const { result, parsed } = analyze(raw);
    const schD = getFormLines("scheduleD", result, parsed);
    const f1040 = getFormLines("f1040", result, parsed);

    // Line 7 -10,000, line 15 +6,000, line 16 = -4,000 -> allowed loss -3,000.
    assert.equal(schD["7"], -10000);
    assert.equal(schD["15"], 6000);
    assert.equal(schD["16"], -4000);
    assert.equal(schD["21"], -3000);
    assert.equal(f1040["7"], -3000);

    // Total income = 40,000 + 2,000 - 3,000 = 39,000 = AGI;
    // taxable income = 39,000 - 15,750 = 23,250.
    assert.equal(result.agi, 39000);
    assert.equal(result.taxableIncome, 23250);

    // QD&CG worksheet: line 1 23,250; line 2 2,000; line 3 0 (line 16 is a loss);
    // line 4 2,000; line 5 21,250; line 6 48,350; line 7 23,250; line 8 21,250;
    // line 9 2,000 at the 0% rate; lines 10-21 stay 0.
    // Line 22 is the tax on 21,250: band midpoint 21,275 ->
    //   10% x 11,925 = 1,192.50 + 12% x 9,350 = 1,122 -> 2,314.50 -> 2,315.
    // Line 24 is the tax on 23,250: band midpoint 23,275 ->
    //   1,192.50 + 12% x 11,350 = 1,362 -> 2,554.50 -> 2,555.
    // Line 25 takes the smaller: 2,315.
    assert.equal(result.tax.bracketTax, 2315);

    // Carryover Worksheet: line 1 23,250; line 2 3,000; line 3 26,250; line 4 3,000;
    //   short-term: line 5 10,000; line 6 = Sch D line 15 gain 6,000;
    //               line 7 = 3,000 + 6,000 = 9,000; line 8 = 10,000 - 9,000 = 1,000.
    // Line 15 is not a loss, so the long-term carryover is 0.
    assert.deepEqual(result.capitalLossCarryoverOut, { shortTerm: 1000, longTerm: 0 });
  });

  it("test_net_ltcg_capped_by_net_gain", () => {
    // Short-term -5,000, long-term +20,000: the short-term loss absorbs part of
    // the long-term gain before the preferential rate applies.
    const raw = mk({
      wages: 60000,
      capitalGains: [
        { description: "Sample ST lot", dateSold: "2025-04-02", proceeds: 5000, costBasis: 10000, isLongTerm: false },
        { description: "Sample LT lot", dateSold: "2025-06-02", proceeds: 30000, costBasis: 10000, isLongTerm: true },
      ],
    });
    const { result, parsed } = analyze(raw);
    const f1040 = getFormLines("f1040", result, parsed);

    // Line 7 -5,000, line 15 +20,000, line 16 = +15,000 -> 1040 line 7.
    assert.equal(f1040["7"], 15000);
    assert.equal(result.income.netCapitalGain, 15000);

    // Total income = 60,000 + 15,000 = 75,000 = AGI;
    // taxable income = 75,000 - 15,750 = 59,250.
    assert.equal(result.agi, 75000);
    assert.equal(result.taxableIncome, 59250);

    // QD&CG worksheet: line 3 = min(line 15 20,000, line 16 15,000) = 15,000 is
    // the most that can be taxed preferentially.
    //   line 1 59,250; line 4 15,000; line 5 44,250; line 6 48,350; line 7 48,350;
    //   line 8 44,250; line 9 4,100; line 10 15,000; line 11 4,100; line 12 10,900;
    //   line 14 59,250; line 15 48,350; line 16 10,900; line 17 10,900;
    //   line 18 = 15% x 10,900 = 1,635; line 19 15,000; line 20 0; line 21 0.
    // Line 22 tax on 44,250: band midpoint 44,275 ->
    //   10% x 11,925 = 1,192.50 + 12% x 32,350 = 3,882 -> 5,074.50 -> 5,075.
    // Line 23 = 1,635 + 0 + 5,075 = 6,710.
    // Line 24 tax on 59,250: band midpoint 59,275 ->
    //   1,192.50 + 12% x 36,550 = 4,386 + 22% x 10,800 = 2,376 -> 7,954.50 -> 7,955.
    // Line 25 = 6,710.
    assert.equal(result.tax.bracketTax, 6710);

    // Nothing carries forward: this year is a net gain.
    assert.deepEqual(result.capitalLossCarryoverOut, { shortTerm: 0, longTerm: 0 });
  });

  it("test_cg_distributions_line_13", () => {
    // No transactions, only a 1099-DIV: 1,000 ordinary dividends, none qualified,
    // and 800 of capital gain distributions (box 2a).
    const raw = mk({
      wages: 60000,
      income1099: {
        div: [{ payer: "Sample Fund", ordinaryDividends: 1000, qualifiedDividends: 0, capitalGainDistributions: 800 }],
      },
    });
    const { result, parsed } = analyze(raw);
    const schD = getFormLines("scheduleD", result, parsed);
    const f1040 = getFormLines("f1040", result, parsed);

    // Distributions belong on line 13, not line 11 (line 11 is the Form 4797 line).
    assert.equal(schD["13"], 800);
    assert.equal(schD["11"] ?? 0, 0);
    assert.equal(schD["15"], 800);
    assert.equal(schD["16"], 800);
    assert.equal(f1040["7"], 800);

    // Total income = 60,000 + 1,000 + 800 = 61,800;
    // taxable income = 61,800 - 15,750 = 46,050.
    assert.equal(result.income.totalIncome, 61800);
    assert.equal(result.taxableIncome, 46050);

    // QD&CG worksheet: line 1 46,050; line 2 0; line 3 800; line 4 800;
    //   line 5 45,250; line 6 48,350; line 7 46,050; line 8 45,250;
    //   line 9 800 at the 0% rate; lines 10-21 stay 0.
    // Line 22 tax on 45,250: band midpoint 45,275 ->
    //   10% x 11,925 = 1,192.50 + 12% x 33,350 = 4,002 -> 5,194.50 -> 5,195.
    // Line 24 tax on 46,050: band midpoint 46,075 ->
    //   1,192.50 + 12% x 34,150 = 4,098 -> 5,290.50 -> 5,291.
    // Line 25 = 5,195.
    assert.equal(result.tax.bracketTax, 5195);
  });
});

describe("Capital gains — routing", () => {
  it("test_gain_not_on_schedule1", () => {
    // Long-term 8,000 proceeds - 3,000 basis = +5,000.
    const raw = mk({
      wages: 50000,
      capitalGains: [
        { description: "Sample LT lot", dateSold: "2025-08-01", proceeds: 8000, costBasis: 3000, isLongTerm: true },
      ],
    });
    const { result, parsed } = analyze(raw);
    const f1040 = getFormLines("f1040", result, parsed);
    const schedule1 = getFormLines("schedule1", result, parsed);

    // The gain goes on 1040 line 7, never through Schedule 1.
    assert.equal(f1040["7"], 5000);
    assert.equal(result.income.totalIncome, 55000);
    assert.equal(result.income.otherIncomeSchedule1, 0);
    assert.equal(schedule1["8a"], 0);
    assert.equal(schedule1["9"], 0);
    assert.equal(schedule1["10"], 0);
  });
});

describe("Capital gains — married filing separately", () => {
  it("test_mfs_loss_limit_1500", () => {
    // One short-term transaction: 5,000 proceeds - 10,000 basis = -5,000.
    const raw = mk({
      fs: "mfs",
      wages: 60000,
      capitalGains: [
        { description: "Sample ST lot", dateSold: "2025-07-01", proceeds: 5000, costBasis: 10000, isLongTerm: false },
      ],
    });
    const { result, parsed } = analyze(raw);
    const schD = getFormLines("scheduleD", result, parsed);
    const f1040 = getFormLines("f1040", result, parsed);

    // MFS allows 1,500 of the loss this year.
    assert.equal(schD["21"], -1500);
    assert.equal(f1040["7"], -1500);

    // AGI = 60,000 - 1,500 = 58,500;
    // unfloored taxable income = 58,500 - 15,750 = 42,750.
    assert.equal(result.agi, 58500);

    // Carryover Worksheet: line 1 42,750; line 2 1,500; line 3 44,250; line 4 1,500;
    //   short-term: line 5 5,000; line 6 0; line 7 1,500; line 8 = 5,000 - 1,500 = 3,500.
    assert.deepEqual(result.capitalLossCarryoverOut, { shortTerm: 3500, longTerm: 0 });
  });
});

describe("1099-DIV boxes that need the Schedule D Tax Worksheet", () => {
  // Capital gain distributions of 1,000 with one 28%/25%/1202 box set.
  function divWith(field, amount) {
    return mk({
      wages: 60000,
      income1099: {
        div: [{
          payer: "Sample Fund",
          ordinaryDividends: 500,
          capitalGainDistributions: 1000,
          [field]: amount,
        }],
      },
    });
  }

  it("test_box2b_blocks_or_uses_schD_worksheet", () => {
    // Box 2b (unrecaptured section 1250 gain): the 25% rate path is not supported.
    assert.throws(
      () => calc(divWith("unrecapturedSection1250Gain", 100)),
      (err) => {
        assert.match(err.message, /not supported/i);
        assert.match(err.message, /2b/);
        return true;
      }
    );

    // Box 2c (section 1202 gain): not supported.
    assert.throws(
      () => calc(divWith("section1202Gain", 100)),
      (err) => {
        assert.match(err.message, /not supported/i);
        assert.match(err.message, /2c/);
        return true;
      }
    );

    // Box 2d (collectibles gain) on the 28% rate gain line: not supported.
    assert.throws(
      () => calc(divWith("collectiblesGain", 100)),
      (err) => {
        assert.match(err.message, /not supported/i);
        assert.match(err.message, /2d/);
        return true;
      }
    );

    // Boxes 2f, 5 and 7 with 2b/2c/2d at zero do not block the calculation.
    const otherBoxes = mk({
      wages: 60000,
      income1099: {
        div: [{
          payer: "Sample Fund",
          ordinaryDividends: 500,
          capitalGainDistributions: 1000,
          unrecapturedSection1250Gain: 0,
          section1202Gain: 0,
          collectiblesGain: 0,
          section897CapitalGain: 100,
          section199ADividends: 50,
          foreignTaxPaid: 20,
        }],
      },
    });
    assert.doesNotThrow(() => calc(otherBoxes));
  });

  it("test_box5_box7_not_claimed", () => {
    // Box 5 (section 199A dividends) 50 and box 7 (foreign tax paid) 20.
    const plain = mk({
      wages: 60000,
      income1099: { div: [{ payer: "Sample Fund", ordinaryDividends: 500 }] },
    });
    const withBoxes = mk({
      wages: 60000,
      income1099: {
        div: [{ payer: "Sample Fund", ordinaryDividends: 500, section199ADividends: 50, foreignTaxPaid: 20 }],
      },
    });

    const plainResult = calc(plain);
    const result = calc(withBoxes);

    assert.ok(Array.isArray(result.notClaimed), "result.notClaimed should be an array");
    const box5 = result.notClaimed.find(n => n.item === "1099-DIV box 5");
    assert.ok(box5, "missing the box 5 entry");
    assert.equal(box5.amount, 50);
    assert.ok(typeof box5.note === "string" && box5.note.length > 0);

    const box7 = result.notClaimed.find(n => n.item === "1099-DIV box 7");
    assert.ok(box7, "missing the box 7 entry");
    assert.equal(box7.amount, 20);
    assert.ok(typeof box7.note === "string" && box7.note.length > 0);

    // A work paper records that the two boxes were left unclaimed.
    assert.ok(result.workPapers.some(w => /not claimed/i.test(w.explanation)));

    // Neither box changes the tax: box 5 is part of box 1a and box 7 is a credit.
    assert.equal(result.taxableIncome, plainResult.taxableIncome);
    assert.equal(result.result.totalTax, plainResult.result.totalTax);
  });
});