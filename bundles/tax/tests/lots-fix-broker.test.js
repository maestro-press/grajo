#!/usr/bin/env node

/**
 * Crow Tax — retirement accounts, and a wash that lands on a broker's own row.
 *
 * An account nobody is taxed on has no line on Form 8949: a sale inside an IRA, a Roth or
 * an employer plan makes no row at all, even though a purchase there still replaces the
 * units a taxable sale let go of. When a wash lands on a lot a broker reported with the
 * basis on the form, the broker's own figures stand and the basis the broker does not know
 * is a code B adjustment of its own; when the tacked days would move the row into the
 * other box, the row says so instead of moving. A broker's own partial disallowance keeps
 * its W, and a purchase the broker could not see is named for review.
 *
 * Every value here is synthetic, and every expected number has its arithmetic in the
 * comment above it.
 *
 * Run: node --test tests/lots-fix-broker.test.js
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { matchDispositions } from "../engine/lots/match.js";
import { applyWashSales } from "../engine/lots/wash.js";
import { classify8949 } from "../engine/lots/classify8949.js";
import { acct, ledger, lot, sale } from "./helpers/lots-builders.js";

/** The one row with this row id. */
function rowById(rows, rowId) {
  const mine = rows.filter((row) => row.rowId === rowId);
  assert.equal(mine.length, 1, `${rowId} appears once`);
  return mine[0];
}

/** The one link with this key. */
function linkByKey(links, key) {
  const mine = (links ?? []).filter((link) => link?.key === key);
  assert.equal(mine.length, 1, `one link keyed ${key}`);
  return mine[0];
}

/** The one adjustment carrying this code on a row, or null when the row carries none. */
function adjustmentByCode(row, code) {
  const mine = (row.adjustments ?? []).filter((adjustment) => String(adjustment?.code) === code);
  assert.ok(mine.length <= 1, `at most one ${code} adjustment on ${row.rowId}`);
  return mine.length === 0 ? null : mine[0];
}

/** A year's rows through the matcher, then through the wash pass. */
function washYear(ledgerRecords, year = 2026) {
  const rows = matchDispositions(ledgerRecords, year);
  return { rows, result: applyWashSales(rows, ledgerRecords, { year }) };
}

/** A 1099-B row in box A with the broker's own basis on it. */
function brokerSale(id, accountId, extra = {}) {
  return sale(id, accountId, "ACME", 100, "2026-09-01", 6000, {
    reportedForm: "1099-B",
    box: "A",
    reportedBasis: 4000,
    acquiredAt: "2026-06-20",
    matchedLots: [{ lotId: "R", units: 100 }],
    term: "short",
    ...extra,
  });
}

describe("T2b fix: retirement accounts and broker rows", () => {
  it("test_retirement_accounts_never_reach_8949", () => {
    // One lot in each of an IRA, a Roth and an employer plan, and one in a taxable account:
    // 100 units of ACME bought for 1,000 and sold for 2,000 — 2,000 - 1,000 = 1,000 gain.
    // The Roth also sells a second lot at a loss: 100 units bought for 5,000, sold for
    // 4,000 — 4,000 - 5,000 = -1,000.
    const book = ledger({
      accounts: [
        acct("IRA", "ira", "taxpayer"),
        acct("ROTH", "roth_ira", "taxpayer"),
        acct("PLAN", "employer_plan", "taxpayer"),
        acct("TAX", "taxable", "taxpayer"),
      ],
      lots: [
        lot("LI", "IRA", "ACME", 100, "2025-03-01", 1000),
        lot("LR", "ROTH", "ACME", 100, "2025-03-01", 1000),
        lot("LR2", "ROTH", "ACME", 100, "2025-08-01", 5000),
        lot("LP", "PLAN", "ACME", 100, "2025-03-01", 1000),
        lot("LT", "TAX", "ACME", 100, "2025-03-01", 1000),
      ],
      dispositions: [
        sale("SI", "IRA", "ACME", 100, "2026-06-01", 2000),
        sale("SR", "ROTH", "ACME", 100, "2026-06-01", 2000),
        sale("SR2", "ROTH", "ACME", 100, "2026-07-15", 4000),
        sale("SP", "PLAN", "ACME", 100, "2026-06-01", 2000),
        sale("ST", "TAX", "ACME", 100, "2026-06-01", 2000),
      ],
    });

    const rows = matchDispositions(book, 2026);
    assert.equal(rows.length, 1, "only the taxable sale makes a row");
    assert.deepEqual(rows.map((row) => row.rowId), ["ST#1"]);
    assert.equal(rows[0].accountId, "TAX");
    // 2,000 - 1,000 = 1,000 gain.
    assert.equal(rows[0].gainLoss, 1000);

    // The form gets that one line and nothing from an account nobody is taxed on, gain or
    // loss.
    const classified = classify8949(rows);
    assert.equal(classified.rows.length, 1, "one line on Form 8949");
    assert.equal(
      classified.rows.filter((row) => row.accountId === "IRA").length,
      0,
      "no IRA row reaches the form",
    );
    assert.deepEqual(classified.rows.map((row) => row.accountId), ["TAX"]);

    // A purchase in a retirement account is still a replacement for a taxable loss: the
    // loss is disallowed, and the retirement units take neither the basis nor the days.
    const lossBook = ledger({
      accounts: [acct("TAX", "taxable", "taxpayer"), acct("IRA", "ira", "taxpayer")],
      lots: [
        lot("LOSS", "TAX", "ACME", 100, "2026-01-05", 5000),
        lot("REP", "IRA", "ACME", 100, "2026-06-20", 3900),
      ],
      dispositions: [sale("S1", "TAX", "ACME", 100, "2026-06-10", 4000)],
    });
    const lossRun = washYear(lossBook, 2026);
    const lossRow = rowById(lossRun.result.rows, "S1#1");
    // All 100 units of the 5,000 lot: 4,000 - 5,000 = -1,000, and the whole of it is
    // disallowed by the 100 units bought on 2026-06-20, ten days after the sale.
    assert.equal(lossRow.basis, 5000);
    assert.deepEqual(lossRow.adjustments, [{ code: "W", amount: 1000 }]);
    // 4,000 - 5,000 + 1,000 = 0.
    assert.equal(lossRow.gainLoss, 0);

    const retirementLink = linkByKey(lossRun.result.links, "S1:REP");
    assert.equal(retirementLink.disallowedAmount, 1000);
    assert.equal(retirementLink.units, 100);
    assert.equal(retirementLink.replacementInRetirement, true);
    // The retirement account's shares take no basis out of the loss and no holding period.
    assert.equal(retirementLink.basisAdjustment, 0);
    assert.equal(retirementLink.tackedDays, 0);
  });

  it("test_wash_cross_account_onto_broker_row", () => {
    // TAX1 loses on L1: 100 units bought 2026-01-05 for 5,000, sold 2026-06-10 for 4,500 —
    // 4,500 - 5,000 = -500. BRK buys 100 units of the same stock on 2026-06-20 for 4,000,
    // and a broker reports their sale on 2026-09-01 for 6,000 with the 4,000 basis on the
    // form.
    const book = ledger({
      accounts: [acct("TAX1", "taxable", "taxpayer"), acct("BRK", "taxable", "taxpayer")],
      lots: [
        lot("L1", "TAX1", "ACME", 100, "2026-01-05", 5000),
        lot("R", "BRK", "ACME", 100, "2026-06-20", 4000),
      ],
      dispositions: [
        sale("S1", "TAX1", "ACME", 100, "2026-06-10", 4500),
        brokerSale("S2", "BRK"),
      ],
    });
    const run = washYear(book, 2026);
    assert.equal(run.rows.length, 2, "the loss and the broker's row");

    // The whole 500 loss is disallowed: all 100 of its units were bought back ten days
    // later, in the other account.
    const lossRow = rowById(run.result.rows, "S1#1");
    assert.equal(lossRow.basis, 5000);
    assert.deepEqual(lossRow.adjustments, [{ code: "W", amount: 500 }]);
    // 4,500 - 5,000 + 500 = 0.
    assert.equal(lossRow.gainLoss, 0);

    const link = linkByKey(run.result.links, "S1:R");
    assert.equal(link.disallowedAmount, 500);
    assert.equal(link.basisAdjustment, 500);
    assert.equal(link.units, 100);
    assert.equal(link.replacementInRetirement, false);

    // The broker's row keeps the figures the broker reported: 6,000 in, 4,000 of basis.
    const broker = rowById(run.result.rows, "S2");
    assert.equal(broker.proceeds, 6000);
    assert.equal(broker.basis, 4000);
    // The 500 of basis the broker does not know about is a code B adjustment, not a W and
    // not a change to the broker's own basis.
    const basisAdjustment = adjustmentByCode(broker, "B");
    assert.ok(basisAdjustment !== null, "the broker row carries a code B adjustment");
    assert.equal(basisAdjustment.amount, -500);
    assert.equal(adjustmentByCode(broker, "W"), null, "the broker's row is not given a W");
    // 6,000 - 4,000 - 500 = 1,500.
    assert.equal(broker.gainLoss, 1500);
  });

  it("test_wash_stored_link_onto_broker_row", () => {
    // The pair of lots of the previous test, with the loss already washed by an earlier
    // run: the link is stored, and the loss sale is in 2025, so a 2026 run has the broker's
    // row alone. L1: 100 units bought 2025-01-05 for 5,000, sold 2025-06-10 for 4,500 —
    // 4,500 - 5,000 = -500, of which the whole 500 was disallowed.
    const book = ledger({
      accounts: [acct("TAX1", "taxable", "taxpayer"), acct("BRK", "taxable", "taxpayer")],
      lots: [
        lot("L1", "TAX1", "ACME", 100, "2025-01-05", 5000),
        lot("R", "BRK", "ACME", 100, "2026-06-20", 4000),
      ],
      dispositions: [
        sale("S1", "TAX1", "ACME", 100, "2025-06-10", 4500),
        brokerSale("S2", "BRK"),
      ],
      washLinks: [{
        lossDispositionId: "S1",
        replacementLotId: "R",
        disallowedAmount: 500,
        basisAdjustment: 500,
        units: 100,
        // 2025-01-05 to 2025-06-10: 26 days left in January + 28 February + 31 March +
        // 30 April + 31 May + 10 June = 156.
        tackedDays: 156,
        taxYear: 2025,
      }],
    });

    const run = washYear(book, 2026);
    assert.equal(run.rows.length, 1, "only the broker's row is in the year asked for");
    // The 2025 loss is not in this run, so nothing is matched for it.
    assert.deepEqual(run.rows.filter((row) => row.dispositionId === "S1"), []);

    const broker = rowById(run.result.rows, "S2");
    // The broker's own figures stand: 6,000 in, 4,000 of basis.
    assert.equal(broker.proceeds, 6000);
    assert.equal(broker.basis, 4000);
    // The stored link's 500 of basis is the 500 the broker does not know about.
    const basisAdjustment = adjustmentByCode(broker, "B");
    assert.ok(basisAdjustment !== null, "the stored link puts a code B adjustment on the row");
    assert.equal(basisAdjustment.amount, -500);
    // 6,000 - 4,000 - 500 = 1,500.
    assert.equal(broker.gainLoss, 1500);
  });

  it("test_broker_row_tacked_holding_period_blocks_box_change", () => {
    // L1 was held from 2025-01-05 and sold on 2026-06-10 for 4,500 against its 5,000:
    // 4,500 - 5,000 = -500. R was bought on 2026-06-20 for 4,000 and the broker reports
    // its sale on 2026-07-01 for 6,000 in box A — short-term, basis reported.
    const book = ledger({
      accounts: [acct("TAX1", "taxable", "taxpayer"), acct("BRK", "taxable", "taxpayer")],
      lots: [
        lot("L1", "TAX1", "ACME", 100, "2025-01-05", 5000),
        lot("R", "BRK", "ACME", 100, "2026-06-20", 4000),
      ],
      dispositions: [
        sale("S1", "TAX1", "ACME", 100, "2026-06-10", 4500),
        brokerSale("S2", "BRK", { disposedAt: "2026-07-01" }),
      ],
    });
    const run = washYear(book, 2026);

    // The whole 500 loss is disallowed, over the 100 units bought back ten days later.
    const lossRow = rowById(run.result.rows, "S1#1");
    assert.deepEqual(lossRow.adjustments, [{ code: "W", amount: 500 }]);
    // 4,500 - 5,000 + 500 = 0.
    assert.equal(lossRow.gainLoss, 0);

    // The days the washed units were held: 2025-01-05 to 2026-06-10 is 365 days to
    // 2026-01-05, then 26 + 28 + 31 + 30 + 31 + 10 = 156 more = 521.
    assert.equal(linkByKey(run.result.links, "S1:R").tackedDays, 521);
    // R's effective acquisition would be 2026-06-20 less 521 days = 2025-01-15, which held
    // to 2026-07-01 is long — the row would leave box A for box D. The engine must say so
    // rather than move it.
    const broker = rowById(run.result.rows, "S2");
    const reasons = (broker.needsReview ?? []).join(" | ");
    assert.ok(reasons.length > 0, "the row asks for review");
    assert.match(reasons, /holding period|box/i, "the row names the holding period or the box");

    // The broker's own figures are still the broker's, and the 500 is on the row or stated
    // in the reason: 6,000 - 4,000 - 500 = 1,500.
    assert.equal(broker.proceeds, 6000);
    assert.equal(broker.basis, 4000);
    const basisAdjustment = adjustmentByCode(broker, "B");
    const statesAmount = /500/.test(reasons);
    assert.ok(
      (basisAdjustment !== null && basisAdjustment.amount === -500) || statesAmount,
      "the 500 of basis the broker does not know is on the row or stated in the reason",
    );

    // The box is not moved on its own: the form keeps box A and blocks the row.
    const classified = classify8949(run.result.rows).rows.find((row) => row.rowId === "S2");
    assert.ok(classified, "the broker's row reaches the form");
    assert.equal(classified.box, "A", "the row keeps the box the broker reported");
    assert.equal(classified.blocked, true, "the row blocks the form instead of moving boxes");
  });

  it("test_broker_partial_wash_other_account_replacement", () => {
    // A broker's 1099-B box A row: 100 units of ACME bought 2025-06-01, sold 2026-01-15 for
    // 4,000 against the 5,000 basis the broker reported, with the broker's own W of 300 —
    // 4,000 - 5,000 + 300 = -700, the loss the broker left standing.
    const brokerRowBook = (lots, accounts) => ledger({
      accounts: [acct("BRK", "taxable", "taxpayer"), ...accounts],
      lots,
      dispositions: [sale("S1", "BRK", "ACME", 100, "2026-01-15", 4000, {
        // The row states its asset class: a broker's row that records none is not washed.
        assetClass: "stock",
        reportedForm: "1099-B",
        box: "A",
        reportedBasis: 5000,
        acquiredAt: "2025-06-01",
        adjustments: [{ code: "W", amount: 300 }],
      })],
    });

    // Only a purchase in the broker's own account, ten days after the sale: the broker saw
    // that account, so the wash pass adds nothing and the broker's W stands.
    const sameAccount = brokerRowBook([lot("S", "BRK", "ACME", 100, "2026-01-20", 4200)], []);
    const sameRun = washYear(sameAccount, 2026);
    const sameRow = rowById(sameRun.result.rows, "S1");
    assert.deepEqual(sameRow.adjustments, [{ code: "W", amount: 300 }], "the broker's own W stands");
    // 4,000 - 5,000 + 300 = -700.
    assert.equal(sameRow.gainLoss, -700);
    assert.deepEqual(sameRow.needsReview, [], "nothing is added for a purchase the broker saw");

    // A purchase the broker could not see — 100 units in an IRA on 2026-01-25 — replaces the
    // units of a loss the broker disallowed only 300 of: the row cannot be filed without
    // somebody looking at the other account.
    const withOther = brokerRowBook(
      [
        lot("S", "BRK", "ACME", 100, "2026-01-20", 4200),
        lot("R", "IRA", "ACME", 100, "2026-01-25", 4100),
      ],
      [acct("IRA", "ira", "taxpayer")],
    );
    const otherRun = washYear(withOther, 2026);
    const otherRow = rowById(otherRun.result.rows, "S1");
    const reasons = (otherRow.needsReview ?? []).join(" | ");
    assert.ok(reasons.length > 0, "the row asks for review");
    assert.match(reasons, /part/i, "the row says the broker disallowed only part of the loss");
    assert.match(
      reasons,
      /other account|another account/i,
      "the row names the purchase in another account",
    );

    // The broker's figures and its own W are kept: 4,000 - 5,000 + 300 = -700.
    assert.equal(otherRow.proceeds, 4000);
    assert.equal(otherRow.basis, 5000);
    assert.deepEqual(otherRow.adjustments, [{ code: "W", amount: 300 }]);
    assert.equal(otherRow.gainLoss, -700);
  });
});