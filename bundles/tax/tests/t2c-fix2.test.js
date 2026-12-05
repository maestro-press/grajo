#!/usr/bin/env node

/**
 * Crow Tax — a ledger year that needs Schedule D on its own, the choice between the
 * household's ledger and the return's own capital-gain entries, and collectibles read off
 * the lots a sale drew on rather than only off the sale's own flag.
 *
 * What these tests describe:
 *   - a year whose only ledger rows are Exception-1 rows puts nothing on Form 8949, so
 *     Schedule D is the form the return needs, and its lines 1a and 8a carry the ledger's
 *     figures;
 *   - a ledger with no taxable row dated in the year — a retirement account's sales, a
 *     stale copy of an old form's row, a row with no usable date — leaves the return's own
 *     entries in charge, exactly as a return with no ledger at all;
 *   - when a taxable ledger row in the year and an entry typed in on the return both carry
 *     capital gains, the calculation refuses until the person says which one to use, and
 *     then uses only the one they chose;
 *   - a collectible is a collectible whether the sale says so, its asset class says so, or
 *     a lot the sale drew on says so, and a year with one in it is refused before any
 *     figure is worked out.
 *
 * Every value here is synthetic, and the hand arithmetic for every expected number is in
 * the comment above its assert.
 *
 * Run: node --test tests/t2c-fix2.test.js
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { processReturn, requiredForms } from "../engine/index.js";
import { TaxReturn } from "../engine/schema.js";
import { ledgerHasRowsForYear } from "../engine/forms/f8949.js";
import { mk } from "./helpers/builders.js";
import { acct, ledger, lot, sale } from "./helpers/lots-builders.js";

/**
 * A ledger with one short-term sale the broker reported with the basis on the form
 * (box A): 100 units of ACME bought for 1,000 on 2025-06-01 and sold for 1,300 on
 * 2025-09-01 — 1,300 - 1,000 = +300, short term, so the row is an Exception 1 row and sits
 * on Schedule D line 1a instead of on a page of Form 8949.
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
        basisReported: true,
        acquiredAt: "2025-06-01",
        term: "short",
        matchedLots: [{ lotId: "L1", units: 100 }],
      }),
    ],
  });
}

/**
 * A ledger with one long-term sale the broker reported with the basis on the form
 * (box D): 100 units of ACME bought for 3,000 on 2024-02-01 and sold for 8,000 on
 * 2025-09-01 — 8,000 - 3,000 = +5,000, long term, so the row is an Exception 1 row and sits
 * on Schedule D line 8a instead of on a page of Form 8949.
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
        basisReported: true,
        acquiredAt: "2024-02-01",
        term: "long",
        matchedLots: [{ lotId: "L1", units: 100 }],
      }),
    ],
  });
}

/**
 * A ledger whose only sale of the year is inside an individual retirement account: 1 unit
 * of ACME bought for 100 on 2020-01-01 and sold for 200 on 2025-05-01. Nobody is taxed on
 * the 200 - 100 = +100, and the sale makes no line on any form.
 */
function iraOnlyLedger() {
  return ledger({
    accounts: [acct("IRA", "ira", "taxpayer")],
    lots: [lot("L1", "IRA", "ACME", 1, "2020-01-01", 100)],
    dispositions: [sale("S1", "IRA", "ACME", 1, "2025-05-01", 200)],
  });
}

/** The one capital-gain entry typed in on the return: 5,000 - 1,000 = +4,000, long term. */
function typedInLongTermGain() {
  return {
    description: "Typed-in lot",
    dateSold: "2025-05-01",
    proceeds: 5000,
    costBasis: 1000,
    isLongTerm: true,
  };
}

/** A return carrying that one typed-in entry, and nothing else that touches Schedule D. */
function returnWithTypedInGain(extra = {}) {
  return mk({ wages: 50000, capitalGains: [typedInLongTermGain()], ...extra });
}

describe("Crow Tax — Schedule D for a ledger year with no Form 8949 page", () => {
  it("test_scheduleD_required_for_exception1_only_short_year", () => {
    const raw = mk({ wages: 50000 });
    const answer = processReturn(raw, { ledger: boxAShortGainLedger() });

    assert.ok(answer.result, answer.errors.join(" | "));
    assert.deepEqual(answer.errors, []);
    // The one short-term row is an Exception 1 row: no page of Form 8949 for it.
    assert.ok(answer.result.form8949, "the ledger year carries Form 8949's own figures");
    assert.deepEqual(answer.result.form8949.pages, [], "no row goes on a page of the form");

    const taxReturn = TaxReturn.parse(raw);
    const needed = requiredForms(answer.result, taxReturn);
    // Nothing on the return carries a capital gain by hand, and the row is on Schedule D
    // line 1a instead of on the form, so Schedule D is the form the year needs.
    assert.ok(needed.includes("scheduleD"), `Schedule D is needed: ${needed.join(", ")}`);
    assert.equal(needed.includes("f8949"), false, "Form 8949 is not needed with no page to fill");

    // The lines travel with the calculation: 1,300 proceeds - 1,000 basis = +300 on line 1a,
    // and nothing at all on 1b, 2 and 3.
    assert.ok(answer.forms, "the form lines were worked out");
    const scheduleD = answer.forms.scheduleD;
    assert.ok(scheduleD, "Schedule D is among the forms");
    assert.equal(scheduleD.lines["1a_proceeds"], 1300);
    assert.equal(scheduleD.lines["1a_cost"], 1000);
    assert.equal(scheduleD.lines["1a_adjustment"], 0);
    assert.equal(scheduleD.lines["1a_gain"], 300);
    assert.equal(scheduleD.lines["1b_gain"], 0);
    assert.equal(scheduleD.lines["2_gain"], 0);
    assert.equal(scheduleD.lines["3_gain"], 0);
    // Line 15 = 0 + 0 - 0 = 0 and line 16 = 300 + 0 = 300.
    assert.equal(scheduleD.lines["15"], 0);
    assert.equal(scheduleD.lines["16"], 300);
    assert.equal(answer.result.income.netCapitalGain, 300);
  });

  it("test_scheduleD_required_for_exception1_only_long_year", () => {
    const raw = mk({ wages: 50000 });
    const answer = processReturn(raw, { ledger: boxDLongGainLedger() });

    assert.ok(answer.result, answer.errors.join(" | "));
    assert.deepEqual(answer.errors, []);
    assert.ok(answer.result.form8949);
    assert.deepEqual(answer.result.form8949.pages, [], "the long Exception-1 row is on no page");

    const needed = requiredForms(answer.result, TaxReturn.parse(raw));
    assert.ok(needed.includes("scheduleD"), `Schedule D is needed: ${needed.join(", ")}`);
    assert.equal(needed.includes("f8949"), false, "no page of Form 8949 means no Form 8949");

    // Line 8a: 8,000 proceeds - 3,000 basis = +5,000; line 7 and line 15's own start are 0,
    // so line 16 = 0 + 5,000 = 5,000.
    const scheduleD = answer.forms.scheduleD;
    assert.ok(scheduleD, "Schedule D is among the forms");
    assert.equal(scheduleD.lines["8a_proceeds"], 8000);
    assert.equal(scheduleD.lines["8a_cost"], 3000);
    assert.equal(scheduleD.lines["8a_adjustment"], 0);
    assert.equal(scheduleD.lines["8a_gain"], 5000);
    assert.equal(scheduleD.lines["8b_gain"], 0);
    assert.equal(scheduleD.lines["9_gain"], 0);
    assert.equal(scheduleD.lines["10_gain"], 0);
    assert.equal(scheduleD.lines["7"], 0);
    assert.equal(scheduleD.lines["15"], 5000);
    assert.equal(scheduleD.lines["16"], 5000);
    assert.equal(answer.result.income.netCapitalGain, 5000);
  });
});

describe("Crow Tax — which side the capital gains come from", () => {
  it("test_retirement_only_ledger_keeps_the_typed_in_entries", () => {
    const answer = processReturn(returnWithTypedInGain(), { ledger: iraOnlyLedger() });

    assert.ok(answer.result, answer.errors.join(" | "));
    assert.deepEqual(answer.errors, [], "the two-sources refusal does not fire on a retirement-only ledger");
    // The typed-in entry: line 7 = 0, line 15 = 4,000 + 0 - 0 = 4,000,
    // line 16 = 0 + 4,000 = 4,000.
    assert.equal(answer.result.scheduleD.line7, 0);
    assert.equal(answer.result.scheduleD.line15, 4000);
    assert.equal(answer.result.scheduleD.line16, 4000);
    assert.equal(answer.result.income.netCapitalGain, 4000);
    assert.equal(answer.result.form8949, undefined, "the typed-in path carries no Form 8949");
  });

  it("test_two_sources_need_a_choice", () => {
    // A taxable ledger row of the year (1,300 - 1,000 = +300) and a typed-in entry of
    // 5,000 - 1,000 = +4,000, with nobody having said which one the year's figures are.
    const answer = processReturn(returnWithTypedInGain(), { ledger: boxAShortGainLedger() });

    assert.equal(answer.result, null, "nothing is worked out while the source is open");
    assert.equal(answer.forms, null, "no form lines either");
    assert.deepEqual(answer.warnings, []);
    assert.equal(answer.errors.length, 1, answer.errors.join(" | "));
    assert.ok(
      answer.errors[0].startsWith(
        "Your capital gains come from two places: imported transactions and entries you typed in. Choose one.",
      ),
      answer.errors[0],
    );
    assert.match(answer.errors[0], /crow_tax_set_capital_gains_source/, "the error names the way to choose");
  });

  it("test_the_choice_uses_one_side_only", () => {
    // The ledger's side: the box A row is 1,300 - 1,000 = +300 short term on line 1a, so
    // line 7 = 300 - 0 = 300, line 15 = 0 and line 16 = 300. The typed-in 4,000 is not read.
    const fromLedger = processReturn(
      returnWithTypedInGain({ capitalGainsSource: "ledger" }),
      { ledger: boxAShortGainLedger() },
    );
    assert.ok(fromLedger.result, fromLedger.errors.join(" | "));
    assert.deepEqual(fromLedger.errors, []);
    assert.equal(fromLedger.result.scheduleD.line7, 300);
    assert.equal(fromLedger.result.scheduleD.line15, 0);
    assert.equal(fromLedger.result.scheduleD.line16, 300);
    assert.equal(fromLedger.result.income.netCapitalGain, 300);
    assert.ok(fromLedger.result.form8949, "the ledger's side is the one Form 8949 goes with");

    // The typed-in side: line 7 = 0, line 15 = 4,000 + 0 - 0 = 4,000, line 16 = 4,000,
    // and the ledger is not read at all.
    const fromTypedIn = processReturn(
      returnWithTypedInGain({ capitalGainsSource: "manual" }),
      { ledger: boxAShortGainLedger() },
    );
    assert.ok(fromTypedIn.result, fromTypedIn.errors.join(" | "));
    assert.deepEqual(fromTypedIn.errors, []);
    assert.equal(fromTypedIn.result.scheduleD.line7, 0);
    assert.equal(fromTypedIn.result.scheduleD.line15, 4000);
    assert.equal(fromTypedIn.result.scheduleD.line16, 4000);
    assert.equal(fromTypedIn.result.income.netCapitalGain, 4000);
    assert.equal(fromTypedIn.result.form8949, undefined, "the typed-in side carries no Form 8949");
  });

  it("test_stale_and_badly_dated_ledgers_have_no_taxable_row", () => {
    // A copy of an old form's own row: 1,500 - 1,000 = +500, and none of it is live.
    const stale = sale("S1", "BRK", "ACME", 100, "2025-09-01", 1500, {
      stale_source: true,
      reportedForm: "1099-B",
      box: "A",
      reportedBasis: 1000,
      basisReported: true,
      acquiredAt: "2025-06-01",
      term: "short",
    });
    // A row with no real date on it: nobody can put it in a year.
    const badlyDated = sale("S2", "BRK", "ACME", 100, "2025-13-45", 2000, {
      reportedForm: "1099-B",
      box: "A",
      reportedBasis: 1000,
      basisReported: true,
      acquiredAt: "2025-06-01",
      term: "short",
    });

    assert.equal(ledgerHasRowsForYear(iraOnlyLedger(), 2025), false, "a retirement account's sale is not a taxable row");
    assert.equal(
      ledgerHasRowsForYear(ledger({ accounts: [acct("BRK", "taxable", "taxpayer")], dispositions: [stale] }), 2025),
      false,
      "a stale copy is not a row of the year",
    );
    assert.equal(
      ledgerHasRowsForYear(ledger({ accounts: [acct("BRK", "taxable", "taxpayer")], dispositions: [badlyDated] }), 2025),
      false,
      "a row with no real date is not a row of the year",
    );
    assert.equal(ledgerHasRowsForYear(boxAShortGainLedger(), 2025), true, "a live taxable sale is a row of the year");

    // A year whose only rows are those two keeps the typed-in entries in charge.
    const book = ledger({
      accounts: [acct("BRK", "taxable", "taxpayer")],
      dispositions: [stale, badlyDated],
    });
    const answer = processReturn(returnWithTypedInGain(), { ledger: book });
    assert.ok(answer.result, answer.errors.join(" | "));
    assert.deepEqual(answer.errors, []);
    // line 7 = 0, line 15 = 4,000 + 0 - 0 = 4,000, line 16 = 0 + 4,000 = 4,000.
    assert.equal(answer.result.scheduleD.line7, 0);
    assert.equal(answer.result.scheduleD.line15, 4000);
    assert.equal(answer.result.scheduleD.line16, 4000);
    assert.equal(answer.result.form8949, undefined, "neither row reaches a form");
  });
});

describe("Crow Tax — collectibles found through the ledger", () => {
  it("test_collectible_through_the_lot_the_sale_matched", () => {
    const book = ledger({
      accounts: [acct("BRK", "taxable", "taxpayer")],
      lots: [lot("L1", "BRK", "GLD", 1, "2020-06-01", 1000, { isCollectible: true })],
      dispositions: [
        sale("S1", "BRK", "GLD", 1, "2025-09-01", 1300, {
          reportedForm: "1099-B",
          box: "D",
          reportedBasis: 1000,
          basisReported: true,
          acquiredAt: "2020-06-01",
          term: "long",
          matchedLots: [{ lotId: "L1", units: 1 }],
        }),
      ],
    });

    const answer = processReturn(mk({ wages: 50000 }), { ledger: book });
    assert.equal(answer.result, null, "a collectible stops the return before any figure");
    assert.equal(answer.errors.length, 1, answer.errors.join(" | "));
    assert.match(answer.errors[0], /collectibles/i, answer.errors[0]);

    // The same sale with a plain lot is an ordinary long-term gain: 1,300 - 1,000 = +300,
    // line 15 = 300 and line 16 = 300.
    const plain = ledger({
      accounts: [acct("BRK", "taxable", "taxpayer")],
      lots: [lot("L1", "BRK", "GLD", 1, "2020-06-01", 1000)],
      dispositions: book.dispositions,
    });
    const control = processReturn(mk({ wages: 50000 }), { ledger: plain });
    assert.ok(control.result, control.errors.join(" | "));
    assert.equal(control.result.scheduleD.line15, 300);
    assert.equal(control.result.income.netCapitalGain, 300);
  });

  it("test_collectible_through_the_lot_of_the_same_account_and_asset", () => {
    // The sale names no lot, so the lots it could have drawn on are the live ones in its
    // own account holding its own asset.
    const book = ledger({
      accounts: [acct("BRK", "taxable", "taxpayer")],
      lots: [lot("L1", "BRK", "GLD", 1, "2020-06-01", 1000, { isCollectible: true })],
      dispositions: [
        sale("S1", "BRK", "GLD", 1, "2025-09-01", 1300, {
          reportedForm: "1099-B",
          box: "D",
          reportedBasis: 1000,
          basisReported: true,
          acquiredAt: "2020-06-01",
          term: "long",
        }),
      ],
    });

    const answer = processReturn(mk({ wages: 50000 }), { ledger: book });
    assert.equal(answer.result, null, "the lot's own flag is enough");
    assert.equal(answer.errors.length, 1, answer.errors.join(" | "));
    assert.match(answer.errors[0], /collectibles/i, answer.errors[0]);

    // The same sale with a plain lot: 1,300 - 1,000 = +300 long term, line 15 = 300.
    const plain = ledger({
      accounts: [acct("BRK", "taxable", "taxpayer")],
      lots: [lot("L1", "BRK", "GLD", 1, "2020-06-01", 1000)],
      dispositions: book.dispositions,
    });
    const control = processReturn(mk({ wages: 50000 }), { ledger: plain });
    assert.ok(control.result, control.errors.join(" | "));
    assert.equal(control.result.scheduleD.line15, 300);
  });

  it("test_collectible_from_the_sale_asset_class", () => {
    const book = ledger({
      accounts: [acct("BRK", "taxable", "taxpayer")],
      dispositions: [
        sale("S1", "BRK", "GLD", 1, "2025-09-01", 1300, {
          assetClass: " Collectibles ",
          reportedForm: "1099-B",
          box: "D",
          reportedBasis: 1000,
          basisReported: true,
          acquiredAt: "2020-06-01",
          term: "long",
        }),
      ],
    });

    const answer = processReturn(mk({ wages: 50000 }), { ledger: book });
    assert.equal(answer.result, null, "the sale's own asset class makes it a collectible");
    assert.equal(answer.errors.length, 1, answer.errors.join(" | "));
    assert.match(answer.errors[0], /collectibles/i, answer.errors[0]);

    // The same sale classed as stock: 1,300 - 1,000 = +300 long term, line 15 = 300.
    const plain = ledger({
      accounts: [acct("BRK", "taxable", "taxpayer")],
      dispositions: [
        sale("S1", "BRK", "GLD", 1, "2025-09-01", 1300, {
          assetClass: "stock",
          reportedForm: "1099-B",
          box: "D",
          reportedBasis: 1000,
          basisReported: true,
          acquiredAt: "2020-06-01",
          term: "long",
        }),
      ],
    });
    const control = processReturn(mk({ wages: 50000 }), { ledger: plain });
    assert.ok(control.result, control.errors.join(" | "));
    assert.equal(control.result.scheduleD.line15, 300);
  });
});