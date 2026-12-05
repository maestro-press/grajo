#!/usr/bin/env node

/**
 * Crow Tax — a row a broker reported without naming its lot, a broker row with no
 * acquisition date of its own, and a replacement lot a retirement account has sold.
 *
 * Three separate things are read here. A broker's row that names no lot, in an account
 * where a lot of the same asset carries basis a wash sale put on it, cannot have that basis
 * placed on it — the row asks for review instead of losing the figure. A broker's row whose
 * acquisition date reads "VARIOUS" or is missing takes its date from the lot behind it, so
 * the days a wash sale tacked on can still be read against the box the broker used; when no
 * date can be had at all, the row asks for review. And a replacement lot the retirement
 * account has already sold is not holding shares for a loss to land on, so the units a
 * retirement sale took out of the inventory count as sold.
 *
 * Every value here is synthetic, and every expected number has its arithmetic in the
 * comment above it.
 *
 * Run: node --test tests/lots-fix-rereview.test.js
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

/** Everything the row asks a person to look at, as one string. */
function reasonsOf(row) {
  return (Array.isArray(row.needsReview) ? row.needsReview : []).join(" | ");
}

/** A year's rows through the matcher, then through the wash pass. */
function washYear(ledgerRecords, year = 2026) {
  const rows = matchDispositions(ledgerRecords, year);
  return { rows, result: applyWashSales(rows, ledgerRecords, { year }) };
}

/** A 1099-B row in box A whose basis the broker reported. */
function brokerSale(id, accountId, extra = {}) {
  return sale(id, accountId, "ACME", 100, "2026-07-01", 6000, {
    reportedForm: "1099-B",
    box: "A",
    reportedBasis: 4000,
    ...extra,
  });
}

describe("T2b re-review: a wash sale's basis with nowhere to land", () => {
  it("test_broker_row_naming_no_lot_blocks_on_this_run_wash", () => {
    // Account x loses on lot o: 10 units bought 2025-01-01 for 1,000 — 100 a unit — and sold
    // 2026-03-01 for 500, so 500 - 1,000 = -500. Account rh buys 10 units of the same stock
    // on 2026-03-10 for 500, which replaces them: the whole 500 is disallowed, and the 500 of
    // basis goes onto the rh lot. A broker then reports the rh lot's sale on 2026-06-01 for
    // 600 with the 500 basis the broker saw, and names no lot at all.
    const book = ledger({
      accounts: [acct("x", "taxable", "taxpayer"), acct("rh", "taxable", "taxpayer")],
      lots: [
        lot("o", "x", "ACME", 10, "2025-01-01", 1000),
        lot("n", "rh", "ACME", 10, "2026-03-10", 500),
      ],
      dispositions: [
        sale("d", "x", "ACME", 10, "2026-03-01", 500),
        sale("d2", "rh", "ACME", 10, "2026-06-01", 600, {
          reportedForm: "1099-B",
          box: "A",
          reportedBasis: 500,
          basisReported: true,
        }),
      ],
    });

    const rows = matchDispositions(book, 2026);
    assert.deepEqual(rows.map((row) => row.rowId), ["d#1", "d2"], "the loss and the broker's row");

    const run = washYear(book, 2026);
    const lossRow = rowById(run.result.rows, "d#1");
    // 10 units at 1,000 / 10 = 100 a unit gives a basis of 1,000; 500 - 1,000 = -500, and all
    // 500 of it is disallowed: 500 - 1,000 + 500 = 0.
    assert.equal(lossRow.basis, 1000);
    assert.deepEqual(lossRow.adjustments, [{ code: "W", amount: 500 }]);
    assert.equal(lossRow.gainLoss, 0);

    // 2025-01-01 to 2026-01-01 is 365 days, then 31 + 28 = 59 more to 2026-03-01: 424.
    const link = linkByKey(run.result.links, "d:n");
    assert.equal(link.disallowedAmount, 500);
    assert.equal(link.basisAdjustment, 500);
    assert.equal(link.tackedDays, 424);
    assert.equal(link.replacementInRetirement, false);

    // The broker's row names no lot, so the 500 the wash sale put on the rh lot has nowhere
    // to go: the row asks for review rather than dropping the figure.
    const broker = rowById(run.result.rows, "d2");
    assert.equal(broker.lotId, null, "the broker's row names no lot");
    assert.equal(broker.proceeds, 600, "the broker's own proceeds stand");
    assert.equal(broker.basis, 500, "the broker's own basis stands");
    const reasons = reasonsOf(broker);
    assert.ok(reasons.length > 0, "the row asks for review");
    assert.match(reasons, /no lot/i, "the reason says the row names no lot");
    assert.match(reasons, /wash/i, "the reason names the wash sale behind the basis");
    assert.match(reasons, /basis/i, "the reason says the basis cannot be placed");

    // The blocked row is on the list of what stops the form.
    const classified = classify8949(run.result.rows);
    assert.deepEqual(
      classified.blocking.map((row) => row.rowId),
      ["d2"],
      "the broker's row is the one that stops the form",
    );
    assert.equal(rowById(classified.rows, "d2").blocked, true);
  });

  it("test_broker_row_naming_no_lot_blocks_on_a_stored_wash_link", () => {
    // The same shape a year on: the 500 of basis is already on the rh lot as a stored link
    // from a 2025 loss, and a 2026 broker row names no lot. The link states 340 tacked
    // days, the days the 2025 loss's own units were held.
    const book = ledger({
      accounts: [acct("rh", "taxable", "taxpayer")],
      lots: [lot("n", "rh", "ACME", 10, "2026-03-10", 500)],
      washLinks: [{
        lossDispositionId: "dStored",
        replacementLotId: "n",
        units: 10,
        basisAdjustment: 500,
        tackedDays: 340,
        taxYear: 2025,
      }],
      dispositions: [
        sale("d2", "rh", "ACME", 10, "2026-06-01", 600, {
          reportedForm: "1099-B",
          box: "A",
          reportedBasis: 500,
          basisReported: true,
        }),
      ],
    });

    const run = washYear(book, 2026);
    assert.equal(run.result.rows.length, 1, "only the broker's row is in the year asked for");

    const broker = rowById(run.result.rows, "d2");
    assert.equal(broker.lotId, null, "the broker's row names no lot");
    assert.equal(broker.proceeds, 600);
    assert.equal(broker.basis, 500);
    const reasons = reasonsOf(broker);
    assert.ok(reasons.length > 0, "the stored link's basis has nowhere to go, so the row asks");
    assert.match(reasons, /no lot/i, "the reason says the row names no lot");
    assert.match(reasons, /wash/i, "the reason names the wash sale behind the basis");
    assert.match(reasons, /basis/i, "the reason says the basis cannot be placed");

    const classified = classify8949(run.result.rows);
    assert.deepEqual(classified.blocking.map((row) => row.rowId), ["d2"]);
  });

  it("test_broker_row_naming_its_lot_keeps_the_basis_adjustment", () => {
    // The same pair of lots, with the broker's row naming the rh lot: the 500 the wash sale
    // put on it is a code B adjustment of its own, and the row needs no review for that.
    const book = ledger({
      accounts: [acct("x", "taxable", "taxpayer"), acct("rh", "taxable", "taxpayer")],
      lots: [
        lot("o", "x", "ACME", 10, "2025-01-01", 1000),
        lot("n", "rh", "ACME", 10, "2026-03-10", 500),
      ],
      dispositions: [
        sale("d", "x", "ACME", 10, "2026-03-01", 500),
        sale("d2", "rh", "ACME", 10, "2026-06-01", 600, {
          reportedForm: "1099-B",
          box: "A",
          reportedBasis: 500,
          basisReported: true,
          matchedLots: [{ lotId: "n", units: 10 }],
        }),
      ],
    });

    const run = washYear(book, 2026);
    const lossRow = rowById(run.result.rows, "d#1");
    // 500 - 1,000 + 500 = 0.
    assert.deepEqual(lossRow.adjustments, [{ code: "W", amount: 500 }]);
    assert.equal(lossRow.gainLoss, 0);
    assert.equal(linkByKey(run.result.links, "d:n").basisAdjustment, 500);

    const broker = rowById(run.result.rows, "d2");
    assert.equal(broker.lotId, "n", "the broker's row names its lot");
    assert.equal(broker.proceeds, 600);
    assert.equal(broker.basis, 500, "the basis the broker reported is untouched");
    const basisAdjustment = adjustmentByCode(broker, "B");
    assert.ok(basisAdjustment !== null, "the washed basis is a code B adjustment");
    assert.equal(basisAdjustment.amount, -500);
    // 600 - 500 - 500 = -400.
    assert.equal(broker.gainLoss, -400);
    // The basis is placed on the row, so the row does not say it names no lot. (Other
    // reasons, such as the tacked days against the broker's box, are a separate question.)
    assert.doesNotMatch(reasonsOf(broker), /no lot/i);
  });

  it("test_broker_row_with_no_wash_link_is_not_blocked", () => {
    // The same rh lot and broker row, with no loss for a wash sale to come from: nothing
    // carried by the account, so nothing for the row to ask about.
    const book = ledger({
      accounts: [acct("rh", "taxable", "taxpayer")],
      lots: [lot("n", "rh", "ACME", 10, "2026-03-10", 500)],
      dispositions: [
        sale("d2", "rh", "ACME", 10, "2026-06-01", 600, {
          reportedForm: "1099-B",
          box: "A",
          reportedBasis: 500,
          basisReported: true,
          acquiredAt: "2026-03-10",
        }),
      ],
    });

    const run = washYear(book, 2026);
    const broker = rowById(run.result.rows, "d2");
    assert.equal(broker.lotId, null);
    assert.deepEqual(broker.needsReview, [], "nothing is added to a row with no washed basis");
    assert.equal(broker.gainLoss, 100, "600 - 500 = 100");
    assert.deepEqual(classify8949(run.result.rows).blocking, [], "the row files as it stands");
  });
});

describe("T2b re-review: the acquisition date behind a broker's row", () => {
  it("test_broker_row_acquired_various_reads_the_lot_date", () => {
    // TAX1 loses on L1: 100 units bought 2025-01-05 for 5,000, sold 2026-06-10 for 4,500 —
    // 4,500 - 5,000 = -500. BRK buys 100 units of the same stock on 2026-06-20 for 4,000,
    // and the broker reports that lot's sale on 2026-07-01 for 6,000 with the 4,000 basis on
    // the form, the acquisition column reading VARIOUS and the term short.
    const book = ledger({
      accounts: [acct("TAX1", "taxable", "taxpayer"), acct("BRK", "taxable", "taxpayer")],
      lots: [
        lot("L1", "TAX1", "ACME", 100, "2025-01-05", 5000),
        lot("R", "BRK", "ACME", 100, "2026-06-20", 4000),
      ],
      dispositions: [
        sale("S1", "TAX1", "ACME", 100, "2026-06-10", 4500),
        brokerSale("S2", "BRK", {
          acquiredAt: "VARIOUS",
          term: "short",
          matchedLots: [{ lotId: "R", units: 100 }],
        }),
      ],
    });

    const run = washYear(book, 2026);
    // 4,500 - 5,000 + 500 = 0.
    assert.deepEqual(rowById(run.result.rows, "S1#1").adjustments, [{ code: "W", amount: 500 }]);
    assert.equal(rowById(run.result.rows, "S1#1").gainLoss, 0);
    // The days the washed units were held: 2025-01-05 to 2026-01-05 is 365, then
    // 26 + 28 + 31 + 30 + 31 + 10 = 156 more to 2026-06-10: 521.
    assert.equal(linkByKey(run.result.links, "S1:R").tackedDays, 521);

    // The lot behind the row was bought 2026-06-20; 521 days before that is 2025-01-15,
    // which held to 2026-07-01 is long, while the broker called the row short. The row says
    // so instead of moving itself.
    const broker = rowById(run.result.rows, "S2");
    const reasons = reasonsOf(broker);
    assert.ok(reasons.length > 0, "the row asks for review");
    assert.match(reasons, /holding period|box/i, "the reason names the holding period or box");
    assert.equal(broker.proceeds, 6000);
    assert.equal(broker.basis, 4000);

    const classified = rowById(classify8949(run.result.rows).rows, "S2");
    assert.equal(classified.box, "A", "the row keeps the box the broker reported");
    assert.equal(classified.blocked, true);
  });

  it("test_broker_row_with_no_acquired_date_reads_the_lot_date", () => {
    // The same two lots and the same broker row, with no acquisition date recorded at all.
    const book = ledger({
      accounts: [acct("TAX1", "taxable", "taxpayer"), acct("BRK", "taxable", "taxpayer")],
      lots: [
        lot("L1", "TAX1", "ACME", 100, "2025-01-05", 5000),
        lot("R", "BRK", "ACME", 100, "2026-06-20", 4000),
      ],
      dispositions: [
        sale("S1", "TAX1", "ACME", 100, "2026-06-10", 4500),
        brokerSale("S2", "BRK", {
          term: "short",
          matchedLots: [{ lotId: "R", units: 100 }],
        }),
      ],
    });

    const run = washYear(book, 2026);
    // 4,500 - 5,000 + 500 = 0.
    assert.equal(rowById(run.result.rows, "S1#1").gainLoss, 0);
    // 2025-01-05 to 2026-01-05 is 365, then 26 + 28 + 31 + 30 + 31 + 10 = 156: 521 days.
    assert.equal(linkByKey(run.result.links, "S1:R").tackedDays, 521);

    const broker = rowById(run.result.rows, "S2");
    assert.equal(broker.acquiredAt, null, "the broker's row records no acquisition date");
    const reasons = reasonsOf(broker);
    assert.ok(reasons.length > 0, "the row asks for review");
    assert.match(reasons, /holding period|box/i, "the reason names the holding period or box");
    assert.equal(broker.proceeds, 6000);
    assert.equal(broker.basis, 4000);
    assert.equal(rowById(classify8949(run.result.rows).rows, "S2").box, "A");
  });

  it("test_broker_row_with_no_date_anywhere_blocks", () => {
    // A stored link carries 500 of basis and 521 tacked days onto lot R2, whose acquisition
    // date nothing records — the lot is the whole 100 units, 4,000 of basis — and the broker
    // reports its sale on 2026-07-01 for 6,000 against that 4,000, with no acquisition date
    // on the row either. Nobody can say which box the tacked days put the row in.
    const book = ledger({
      accounts: [acct("BRK", "taxable", "taxpayer")],
      lots: [lot("R2", "BRK", "ACME", 100, null, 4000)],
      washLinks: [{
        lossDispositionId: "S0",
        replacementLotId: "R2",
        units: 100,
        basisAdjustment: 500,
        tackedDays: 521,
        taxYear: 2025,
      }],
      dispositions: [
        brokerSale("S2", "BRK", {
          term: "short",
          matchedLots: [{ lotId: "R2", units: 100 }],
        }),
      ],
    });

    const run = washYear(book, 2026);
    assert.equal(run.result.rows.length, 1, "the broker's row alone");

    const broker = rowById(run.result.rows, "S2");
    assert.equal(broker.acquiredAt, null);
    const reasons = reasonsOf(broker);
    assert.ok(reasons.length > 0, "with no date to read, the row asks for review");
    assert.match(reasons, /holding period|acquisition date/i, "the reason names the question");
    assert.match(
      reasons,
      /not known|unknown|missing|no date|cannot/i,
      "the reason says the date is not there",
    );
    assert.equal(broker.proceeds, 6000, "the broker's own proceeds stand");
    assert.equal(broker.basis, 4000, "the broker's own basis stands");

    const classified = rowById(classify8949(run.result.rows).rows, "S2");
    assert.equal(classified.blocked, true, "the row stops the form instead of guessing a box");
    assert.equal(classified.box, "A", "the row keeps the box the broker reported");
  });
});

describe("T2b re-review: a retirement lot already sold", () => {
  it("test_retirement_lot_already_sold_is_not_a_replacement", () => {
    // TAX loses on LOSS: 100 units of ACME bought 2026-01-05 for 5,000, sold 2026-03-20 for
    // 4,000 — 4,000 - 5,000 = -1,000. The IRA bought 100 units of ACME on 2026-03-10 for
    // 3,900 and sold them again on 2026-03-12: the units were gone before the loss sale, so
    // they are no replacement for it.
    const book = ledger({
      accounts: [acct("TAX", "taxable", "taxpayer"), acct("IRA", "ira", "taxpayer")],
      lots: [
        lot("LOSS", "TAX", "ACME", 100, "2026-01-05", 5000),
        lot("IRA1", "IRA", "ACME", 100, "2026-03-10", 3900),
      ],
      dispositions: [
        sale("S1", "TAX", "ACME", 100, "2026-03-20", 4000),
        sale("SIRA", "IRA", "ACME", 100, "2026-03-12", 4100),
      ],
    });

    const rows = matchDispositions(book, 2026);
    assert.equal(rows.length, 1, "the IRA sale makes no row of its own");
    assert.deepEqual(rows.map((row) => row.rowId), ["S1#1"]);

    // The IRA sale is still on the list the wash pass reads, off to the side of the rows so
    // a plain list comparison is unaffected.
    const sold = rows.retirementSales;
    assert.ok(Array.isArray(sold), "the retirement sales travel with the rows");
    assert.equal(Object.keys(rows).includes("retirementSales"), false, "and out of the list itself");
    assert.equal(sold.length, 1, "the one IRA sale");
    assert.equal(sold[0].lotId, "IRA1");
    assert.equal(sold[0].units, 100);
    assert.equal(sold[0].disposedAt, "2026-03-12");

    // The IRA lot holds none of its 100 units at the loss sale: no replacement, no W, no
    // link. 4,000 - 5,000 = -1,000 stands.
    const result = applyWashSales(rows, book, { year: 2026 });
    const lossRow = rowById(result.rows, "S1#1");
    assert.deepEqual(lossRow.adjustments, [], "no loss is disallowed");
    assert.deepEqual(result.links, [], "nothing is taken onto the IRA lot");
    assert.equal(lossRow.gainLoss, -1000);
  });

  it("test_retirement_lot_still_held_is_a_replacement", () => {
    // The same loss and the same IRA purchase, with the IRA still holding those units: the
    // whole 1,000 is disallowed, and the retirement account takes no basis and no days.
    const book = ledger({
      accounts: [acct("TAX", "taxable", "taxpayer"), acct("IRA", "ira", "taxpayer")],
      lots: [
        lot("LOSS", "TAX", "ACME", 100, "2026-01-05", 5000),
        lot("IRA1", "IRA", "ACME", 100, "2026-03-10", 3900),
      ],
      dispositions: [sale("S1", "TAX", "ACME", 100, "2026-03-20", 4000)],
    });

    const rows = matchDispositions(book, 2026);
    assert.deepEqual(rows.retirementSales, [], "no retirement account sold anything in this year");

    const result = applyWashSales(rows, book, { year: 2026 });
    const link = linkByKey(result.links, "S1:IRA1");
    assert.equal(link.disallowedAmount, 1000);
    assert.equal(link.units, 100);
    assert.equal(link.replacementInRetirement, true);
    assert.equal(link.basisAdjustment, 0, "the retirement shares take no basis");
    assert.equal(link.tackedDays, 0, "and no holding period");

    const lossRow = rowById(result.rows, "S1#1");
    assert.deepEqual(lossRow.adjustments, [{ code: "W", amount: 1000 }]);
    // 4,000 - 5,000 + 1,000 = 0.
    assert.equal(lossRow.gainLoss, 0);
  });
});