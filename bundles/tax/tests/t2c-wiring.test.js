#!/usr/bin/env node

/**
 * Crow Tax — the household ledger feeding the calculation (TY2025).
 *
 * A year's live ledger dispositions take the place of the return's own capital-gain
 * entries on Schedule D: the short-term and long-term transaction nets, and so every line
 * below them (the carryover, the preferential amount, net investment income), come from
 * the ledger. A year whose ledger has no live disposition keeps the old path, and a
 * ledger that cannot be read gives no Schedule D figure at all rather than a figure
 * nobody recorded. Form 8949 goes with the ledger result.
 *
 * Every value here is synthetic, and the hand arithmetic for every expected number is in
 * the comment above its assert.
 *
 * Run: node --test tests/t2c-wiring.test.js
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { processReturn, requiredForms, FORM_REGISTRY } from "../engine/index.js";
import { TaxReturn } from "../engine/schema.js";
import { mapForm8949, FORM_8949_ROWS_PER_PAGE } from "../engine/forms/f8949.js";
import { mk } from "./helpers/builders.js";
import { acct, ledger, lot, sale } from "./helpers/lots-builders.js";

/** One work-paper entry by its line name, or null. */
function paperOf(result, line) {
  return result.workPapers.find((entry) => entry.line === line) ?? null;
}

/**
 * A ledger with one short-term sale the broker reported with the basis on the form
 * (box A): 100 units of ACME bought for 1,000 and sold for 1,300 —
 * 1,300 - 1,000 = +300, short term, so the row is an Exception 1 row on Schedule D 1a.
 */
function boxAShortGainLedger() {
  return ledger({
    accounts: [acct("BRK", "taxable", "taxpayer")],
    lots: [lot("L1", "BRK", "ACME", 100, "2025-06-01", 1000)],
    dispositions: [
      sale("S1", "BRK", "ACME", 100, "2025-09-01", 1300, {
        reportedForm: "1099-B",
        box: "A",
        reportedBasis: 1000,
        acquiredAt: "2025-06-01",
        term: "short",
        matchedLots: [{ lotId: "L1", units: 100 }],
      }),
    ],
  });
}

/**
 * A ledger with one short-term sale the broker reported without the basis on the form
 * (box B): 100 units of ACME bought for 1,000 on 2025-02-01 and sold for 1,300 on
 * 2025-09-01 — 1,300 - 1,000 = +300, short term, so box B on Part I. Box B is not an
 * Exception 1 box, so the row itself goes on Form 8949.
 */
function boxBShortGainLedger() {
  return ledger({
    accounts: [acct("TAX", "taxable", "taxpayer")],
    lots: [lot("L1", "TAX", "ACME", 100, "2025-02-01", 1000)],
    dispositions: [
      sale("S1", "TAX", "ACME", 100, "2025-09-01", 1300, {
        reportedForm: "1099-B",
        box: "B",
        basisReported: false,
      }),
    ],
  });
}

/**
 * A ledger with one long-term gain the broker reported with the basis (box D):
 * 100 units of ACME bought for 3,000 on 2024-02-01 and sold for 8,000 on 2025-09-01 —
 * 8,000 - 3,000 = +5,000, long term, so the row is an Exception 1 row on Schedule D 8a.
 */
function boxDLongGainLedger() {
  return ledger({
    accounts: [acct("BRK", "taxable", "taxpayer")],
    lots: [lot("L1", "BRK", "ACME", 100, "2024-02-01", 3000)],
    dispositions: [
      sale("S1", "BRK", "ACME", 100, "2025-09-01", 8000, {
        reportedForm: "1099-B",
        box: "D",
        reportedBasis: 3000,
        acquiredAt: "2024-02-01",
        term: "long",
        matchedLots: [{ lotId: "L1", units: 100 }],
      }),
    ],
  });
}

/** A return whose own capital-gain entry is one long-term gain of 9,999. */
function returnWithManualLongTermGain() {
  // 19,999 proceeds - 10,000 basis = +9,999, long term.
  return mk({
    wages: 60000,
    capitalGains: [{
      description: "Manual LT lot",
      dateSold: "2025-05-01",
      proceeds: 19999,
      costBasis: 10000,
      isLongTerm: true,
    }],
  });
}

describe("The ledger feeding the calculation", () => {
  it("test_ledger_replaces_capitalGains_when_rows", () => {
    // Both sides carry a gain, so the return has to say which one its figures come from:
    // this return chose the ledger.
    const raw = { ...returnWithManualLongTermGain(), capitalGainsSource: "ledger" };
    const { result, forms } = processReturn(raw, { ledger: boxAShortGainLedger() });

    assert.ok(result, "the return calculated");
    // The ledger's one short-term row is +300: 1,300 proceeds - 1,000 basis.
    // Line 6 is 0 (no carry-in), so line 7 = 300 - 0 = 300.
    assert.equal(result.scheduleD.line6, 0);
    assert.equal(result.scheduleD.line7, 300);
    // No long-term transaction and no distribution: line 15 = 0 + 0 - 0 = 0.
    assert.equal(result.scheduleD.line15, 0);
    // Line 16 = 300 + 0 = 300, and 1040 line 7 takes it whole.
    assert.equal(result.scheduleD.line16, 300);
    assert.equal(result.income.netCapitalGain, 300);
    assert.notEqual(result.income.netCapitalGain, 10299, "the manual 9,999 gain is not in the figure");

    // The Schedule D lines the ledger worked out are kept on the result.
    // Exception 1, so the box A row is on line 1a: 1,300 proceeds, 1,000 basis, +300.
    assert.equal(result.scheduleD.ledgerLines["1a"].d, 1300);
    assert.equal(result.scheduleD.ledgerLines["1a"].e, 1000);
    assert.equal(result.scheduleD.ledgerLines["1a"].h, 300);
    assert.equal(result.scheduleD.ledgerLines["1b"].h, 0);

    // The form travels with the result, and the one row is on its Exception 1 total.
    assert.ok(result.form8949, "the result carries Form 8949");
    assert.equal(result.form8949.exception1.short.count, 1);
    assert.equal(result.form8949.exception1.short.d, 1300);
    assert.equal(result.form8949.exception1.short.h, 300);
    assert.ok(forms, "the form lines were worked out");

    // The work paper says which way the figures were read — the return chose the ledger, so
    // its own entries are the ones put aside — and how many manual entries there are (one).
    const source = paperOf(result, "scheduleD.source");
    assert.ok(source, "a work paper states where the Schedule D figures came from");
    assert.match(source.explanation, /ledger/i);
    assert.match(source.explanation, /manual/i);
    assert.match(source.explanation, /ignor/i);
    assert.match(source.explanation, /\b(1|one)\b/i);
    assert.match(source.explanation, /2025/);
  });

  it("test_old_path_when_no_ledger_rows", () => {
    const raw = returnWithManualLongTermGain();

    // A sale in another year: no live disposition dated in 2025.
    const otherYear = ledger({
      accounts: [acct("TAX", "taxable", "taxpayer")],
      lots: [lot("L1", "TAX", "ACME", 100, "2024-01-05", 1000)],
      dispositions: [sale("S1", "TAX", "ACME", 100, "2024-09-01", 1300)],
    });

    // The only sale dated in the year is a copy of an old form's own row.
    const onlyStale = ledger({
      accounts: [acct("TAX", "taxable", "taxpayer")],
      lots: [lot("L1", "TAX", "ACME", 100, "2025-01-05", 1000)],
      dispositions: [
        sale("S1", "TAX", "ACME", 100, "2025-09-01", 1300, { stale_source: true }),
      ],
    });

    const cases = [
      ["no ledger option", processReturn(raw)],
      ["no disposition in the year", processReturn(raw, { ledger: otherYear })],
      ["only a stale disposition in the year", processReturn(raw, { ledger: onlyStale })],
    ];

    for (const [label, answer] of cases) {
      assert.ok(answer.result, label);
      // The return's own entry: line 7 = 0, line 15 = 9,999 + 0 - 0 = 9,999,
      // line 16 = 0 + 9,999 = 9,999.
      assert.equal(answer.result.scheduleD.line7, 0, label);
      assert.equal(answer.result.scheduleD.line15, 9999, label);
      assert.equal(answer.result.scheduleD.line16, 9999, label);
      assert.equal(answer.result.income.netCapitalGain, 9999, label);
      assert.equal(answer.result.form8949, undefined, label);

      const source = paperOf(answer.result, "scheduleD.source");
      assert.ok(source, `${label}: a work paper states where the figures came from`);
      assert.match(source.explanation, /return/i, label);
    }
  });

  it("test_blocked_ledger_gives_no_schedule_d", () => {
    // A sale of 100 units of ACME that no lot stands behind: no basis is recorded for it.
    const book = ledger({
      accounts: [acct("TAX", "taxable", "taxpayer")],
      dispositions: [sale("S-NOBASIS", "TAX", "ACME", 100, "2025-06-01", 2000)],
    });

    // Both sides carry a gain and the return chose the ledger, so the ledger is the side read
    // — and its blocked row stops the return before any figure is worked out.
    const answer = processReturn(
      { ...returnWithManualLongTermGain(), capitalGainsSource: "ledger" },
      { ledger: book },
    );

    // Nothing was calculated: no result, no forms, no warnings, and the one error names
    // the blocked row (its row id starts with the sale's own id).
    assert.equal(answer.result, null, "no result is handed back");
    assert.equal(answer.forms, null, "no forms are handed back");
    assert.deepEqual(answer.warnings, []);
    assert.equal(answer.errors.length, 1, answer.errors.join(" | "));
    assert.match(answer.errors[0], /S-NOBASIS/);
    assert.match(answer.errors[0], /basis/i);
  });

  it("test_ledger_loss_carryover_flows", () => {
    // Two short-term losses the broker reported with the basis (box A):
    //   ACME 3,000 proceeds - 5,000 basis = -2,000; BETA 3,000 - 5,000 = -2,000,
    //   so the short-term net is -4,000.
    // One long-term gain (box D): GAMMA 6,000 - 5,000 = +1,000, so line 15 is +1,000.
    const book = ledger({
      accounts: [acct("BRK", "taxable", "taxpayer")],
      lots: [
        lot("L1", "BRK", "ACME", 100, "2025-02-01", 5000),
        lot("L2", "BRK", "BETA", 100, "2025-02-01", 5000),
        lot("L3", "BRK", "GAMMA", 100, "2024-02-01", 5000),
      ],
      dispositions: [
        sale("S1", "BRK", "ACME", 100, "2025-09-01", 3000, {
          reportedForm: "1099-B",
          box: "A",
          reportedBasis: 5000,
          acquiredAt: "2025-02-01",
          term: "short",
          matchedLots: [{ lotId: "L1", units: 100 }],
        }),
        sale("S2", "BRK", "BETA", 100, "2025-10-01", 3000, {
          reportedForm: "1099-B",
          box: "A",
          reportedBasis: 5000,
          acquiredAt: "2025-02-01",
          term: "short",
          matchedLots: [{ lotId: "L2", units: 100 }],
        }),
        sale("S3", "BRK", "GAMMA", 100, "2025-11-01", 6000, {
          reportedForm: "1099-B",
          box: "D",
          reportedBasis: 5000,
          acquiredAt: "2024-02-01",
          term: "long",
          matchedLots: [{ lotId: "L3", units: 100 }],
        }),
      ],
    });

    // The carry-in is 500 short-term, and no long-term carry-in.
    const raw = mk({ wages: 60000, capitalLossCarryover: { shortTerm: 500, longTerm: 0 } });
    const { result } = processReturn(raw, { ledger: book });

    assert.ok(result);
    // Line 6 = -500; line 7 = -4,000 - 500 = -4,500.
    assert.equal(result.scheduleD.line6, -500);
    assert.equal(result.scheduleD.line7, -4500);
    // Line 13 = 0, line 14 = 0, line 15 = 1,000 + 0 - 0 = 1,000.
    assert.equal(result.scheduleD.line15, 1000);
    // Line 16 = -4,500 + 1,000 = -3,500, limited on line 21 to the 3,000 annual limit.
    assert.equal(result.scheduleD.line16, -3500);
    assert.equal(result.scheduleD.line21, -3000);
    assert.equal(result.income.netCapitalGain, -3000);

    // The ledger's own lines: line 1a carries the two Exception 1 short-term rows
    // (3,000 + 3,000 = 6,000 proceeds, 5,000 + 5,000 = 10,000 basis, -4,000), and
    // line 8a the box D row — Exception 1 too, since the broker reported the basis and
    // there is nothing to adjust (6,000 proceeds, 5,000 basis, +1,000). Line 8b carries
    // Form 8949 box D and J rows, and an Exception 1 row never goes on the form.
    assert.equal(result.scheduleD.ledgerLines["1a"].d, 6000);
    assert.equal(result.scheduleD.ledgerLines["1a"].e, 10000);
    assert.equal(result.scheduleD.ledgerLines["1a"].h, -4000);
    assert.equal(result.scheduleD.ledgerLines["8a"].d, 6000);
    assert.equal(result.scheduleD.ledgerLines["8a"].h, 1000);
    assert.equal(result.scheduleD.ledgerLines["8b"].d, 0);

    // Carryover Worksheet: AGI = 60,000 - 3,000 = 57,000; unfloored taxable income
    // 57,000 - 15,750 = 41,250; allowed loss 3,000; line 4 = 3,000;
    //   short-term: line 5 4,500; line 6 = Sch D line 15 gain 1,000;
    //               line 7 = 3,000 + 1,000 = 4,000; line 8 = 4,500 - 4,000 = 500.
    // Line 15 is not a loss, so the long-term carryover is 0.
    assert.deepEqual(result.capitalLossCarryoverOut, { shortTerm: 500, longTerm: 0 });
    // 500 + 0 = 500 carried forward: line 16's 3,500 loss less the 3,000 allowed.
    assert.equal(
      result.capitalLossCarryoverOut.shortTerm + result.capitalLossCarryoverOut.longTerm,
      500,
    );
  });

  it("test_ledger_gain_in_qdcg_and_niit", () => {
    // Single, wages 20,000, and the ledger's long-term gain of +5,000
    // (8,000 proceeds - 3,000 basis), so line 15 = 5,000 and line 16 = 5,000.
    const single = processReturn(mk({ wages: 20000 }), { ledger: boxDLongGainLedger() });
    assert.ok(single.result);
    assert.equal(single.result.scheduleD.line15, 5000);
    assert.equal(single.result.scheduleD.line16, 5000);

    // AGI = 20,000 + 5,000 = 25,000; taxable income = 25,000 - 15,750 = 9,250.
    assert.equal(single.result.agi, 25000);
    assert.equal(single.result.taxableIncome, 9250);

    // The Qualified Dividends and Capital Gain Tax Worksheet takes the gain as its line 3:
    // preferential income = 0 qualified dividends + 5,000 = 5,000.
    //   line 5 = 9,250 - 5,000 = 4,250; line 6 48,350; line 7 9,250; line 8 4,250;
    //   line 9 = 9,250 - 4,250 = 5,000 at the 0% rate; lines 12-21 stay 0.
    //   line 22 = tax on 4,250: band midpoint 4,275 -> 10% x 4,275 = 427.50 -> 428.
    //   line 24 = tax on 9,250: band midpoint 9,275 -> 10% x 9,275 = 927.50 -> 928.
    //   line 25 takes the smaller = 428.
    const qdcg = paperOf(single.result, "1040.16");
    assert.ok(qdcg);
    assert.match(qdcg.explanation, /preferential income \$5000\b/);
    assert.equal(single.result.tax.bracketTax, 428);

    // MFJ over the 250,000 threshold: wages 260,000 and the same +5,000 gain.
    // AGI = 265,000; excess over the threshold = 265,000 - 250,000 = 15,000;
    // net investment income = the 1040 line 7 gain, 5,000; the smaller is 5,000;
    // NIIT = 3.8% x 5,000 = 190.
    const mfj = mk({ fs: "mfj", wages: 260000 });
    const withLedger = processReturn(mfj, { ledger: boxDLongGainLedger() });
    assert.ok(withLedger.result);
    assert.equal(withLedger.result.agi, 265000);
    assert.equal(withLedger.result.niit.threshold, 250000);
    assert.equal(withLedger.result.niit.nii, 5000);
    assert.equal(withLedger.result.niit.amount, 190);
    assert.equal(withLedger.result.tax.niit, 190);

    // The same return without the ledger gain: AGI = 260,000, excess 10,000, and no
    // capital gain in net investment income, so NII = 0 and NIIT = 0.
    const withoutLedger = processReturn(mfj);
    assert.ok(withoutLedger.result);
    assert.equal(withoutLedger.result.agi, 260000);
    assert.equal(withoutLedger.result.niit.nii, 0);
    assert.equal(withoutLedger.result.niit.amount, 0);
    assert.equal(withoutLedger.result.tax.niit, 0);
  });
});

describe("Form 8949 with a ledger result", () => {
  it("test_f8949_registered_and_mapped", () => {
    const raw = mk({ wages: 60000 });

    // Without a ledger the return has no Form 8949 and does not need one.
    const withoutLedger = processReturn(raw);
    assert.ok(withoutLedger.result);
    assert.equal(withoutLedger.result.form8949, undefined);
    assert.equal(
      requiredForms(withoutLedger.result, TaxReturn.parse(raw)).includes("f8949"),
      false,
    );

    const withLedger = processReturn(raw, { ledger: boxBShortGainLedger() });
    assert.ok(withLedger.result);

    // A box B row is not an Exception 1 row, so the form has at least one page, and the
    // form is needed.
    assert.ok(withLedger.result.form8949);
    assert.ok(withLedger.result.form8949.pages.length >= 1);
    assert.equal(
      requiredForms(withLedger.result, TaxReturn.parse(raw)).includes("f8949"),
      true,
    );

    // The form is copied onto the official Form 8949 by hand: no fillable map yet.
    assert.equal(FORM_REGISTRY.f8949.fillByHand, true);
    assert.equal(FORM_REGISTRY.f8949.name, "Form 8949");

    // One box B page with one row: 100 ACME bought 2025-02-01 for 1,000, sold
    // 2025-09-01 for 1,300 — column (d) 1,300, (e) 1,000, (g) 0, (h) = 1,300 - 1,000 = 300.
    const pages = withLedger.result.form8949.pages;
    const page = pages[0];
    assert.equal(page.box, "B");
    assert.equal(page.page, 1);
    assert.equal(page.pageCount, 1);
    assert.ok(page.rows.length <= FORM_8949_ROWS_PER_PAGE);

    const lines = mapForm8949(withLedger.result);
    assert.equal(lines.boxB_p1_r1_a, "100 ACME");
    assert.equal(lines.boxB_p1_r1_b, "02/01/2025");
    assert.equal(lines.boxB_p1_r1_c, "09/01/2025");
    assert.equal(lines.boxB_p1_r1_d, 1300);
    assert.equal(lines.boxB_p1_r1_e, 1000);
    assert.equal(lines.boxB_p1_r1_f, "");
    assert.equal(lines.boxB_p1_r1_g, 0);
    assert.equal(lines.boxB_p1_r1_h, 300);
    assert.equal(lines.boxB_p1_total_d, 1300);
    assert.equal(lines.boxB_p1_total_e, 1000);
    assert.equal(lines.boxB_p1_total_g, 0);
    assert.equal(lines.boxB_p1_total_h, 300);

    // The registry mapper reads the same pages, so the form lines travel with the result.
    assert.ok(withLedger.forms.f8949, "the form lines include Form 8949");
    assert.equal(withLedger.forms.f8949.lines.boxB_p1_r1_h, 300);

    // A result with no Form 8949 maps to no lines at all.
    assert.deepEqual(mapForm8949(withoutLedger.result), {});
  });
});