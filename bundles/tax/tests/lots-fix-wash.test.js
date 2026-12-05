#!/usr/bin/env node

/**
 * Crow Tax — the wash-sale pass: replacements it must not take.
 *
 * The pass answers every loss row from the ledger's lots. A lot is only a replacement share
 * when it was actually bought and held: a lot the same sale (or an earlier one) sold out
 * from under the loss is not a replacement, the units a stored link already took are spent,
 * and a broker's basis-unreported row is worked out here even for a repurchase in its own
 * account — the broker did not settle the loss on a basis nobody reported to it.
 *
 * Every value here is synthetic, and every expected number has its arithmetic in the
 * comment above it.
 *
 * Run: node --test tests/lots-fix-wash.test.js
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { matchDispositions } from "../engine/lots/match.js";
import { applyWashSales } from "../engine/lots/wash.js";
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

/** The fields a test states on a link; anything else on the link is left alone. */
function assertLink(link, expected) {
  for (const [field, value] of Object.entries(expected)) {
    assert.equal(link[field], value, `link ${link?.key} ${field}`);
  }
}

/** A year's rows through the matcher, then through the wash pass. */
function washYear(ledgerRecords, year = 2026) {
  const rows = matchDispositions(ledgerRecords, year);
  return { rows, result: applyWashSales(rows, ledgerRecords, { year }) };
}

describe("T2b fix: replacements the wash pass must not take", () => {
  it("test_wash_same_sale_lots_do_not_wash_each_other", () => {
    // One sale of 200 units out of two 100-unit lots. FIFO takes the earlier lot first, so
    // the sale is two rows — L1 (2026-01-02) and then L2 (2026-01-20) — and both lots are
    // sold out by the one sale that disposes of them.
    const book = ledger({
      accounts: [acct("A", "taxable", "taxpayer")],
      lots: [
        lot("L1", "A", "ACME", 100, "2026-01-02", 10000),
        lot("L2", "A", "ACME", 100, "2026-01-20", 10000),
      ],
      dispositions: [sale("S1", "A", "ACME", 200, "2026-01-25", 16000)],
    });
    const run = washYear(book, 2026);
    assert.equal(run.rows.length, 2, "two lots, two rows");

    const first = rowById(run.result.rows, "S1#1");
    assert.equal(first.lotId, "L1", "the earlier lot is the first piece");
    // Proceeds split by units: 16,000 x 100 / 200 = 8,000. Basis 10,000 for the 100 units,
    // so 8,000 - 10,000 = -2,000.
    assert.equal(first.proceeds, 8000);
    assert.equal(first.basis, 10000);
    assert.equal(first.gainLoss, -2000);
    // L2 is the other half of this same sale, not a repurchase of the shares L1 sold.
    assert.deepEqual(first.adjustments, [], "nothing of L1's loss is disallowed");

    const second = rowById(run.result.rows, "S1#2");
    assert.equal(second.lotId, "L2");
    // The other 8,000 of the proceeds against L2's 10,000: 8,000 - 10,000 = -2,000.
    assert.equal(second.proceeds, 8000);
    assert.equal(second.basis, 10000);
    assert.equal(second.gainLoss, -2000);
    assert.deepEqual(second.adjustments, [], "nothing of L2's loss is disallowed either");

    // No link either way: neither lot was bought back.
    assert.deepEqual(run.result.links, []);
    assert.deepEqual(run.result.flags, []);

    // -2,000 + -2,000 = -4,000 of the sale's loss stays allowed.
    const allowed = run.result.rows.reduce((total, row) => total + (row.gainLoss ?? 0), 0);
    assert.equal(allowed, -4000, "the whole loss of the sale is allowed");
  });

  it("test_wash_replacement_already_sold_is_not_a_replacement", () => {
    // L2 is bought 15 days before the loss sale and sold again 5 days before it, so by the
    // time L1's loss is worked out there are no L2 units left to replace anything with.
    const book = ledger({
      accounts: [acct("A", "taxable", "taxpayer")],
      lots: [
        lot("L1", "A", "ACME", 100, "2026-01-02", 10000),
        lot("L2", "A", "ACME", 100, "2026-03-10", 10000),
      ],
      dispositions: [
        // L2 out at 10,000 for 10,000: 10,000 - 10,000 = 0, no gain and no loss.
        sale("S0", "A", "ACME", 100, "2026-03-20", 10000, {
          idMethod: "specific",
          matchedLots: [{ lotId: "L2", units: 100 }],
        }),
        // L1 out at 7,000 against its 10,000: 7,000 - 10,000 = -3,000.
        sale("S1", "A", "ACME", 100, "2026-03-25", 7000, {
          idMethod: "specific",
          matchedLots: [{ lotId: "L1", units: 100 }],
        }),
      ],
    });
    const run = washYear(book, 2026);

    const early = rowById(run.result.rows, "S0#1");
    assert.equal(early.lotId, "L2");
    assert.equal(early.gainLoss, 0);

    const lossRow = rowById(run.result.rows, "S1#1");
    assert.equal(lossRow.lotId, "L1");
    assert.equal(lossRow.basis, 10000);
    // 7,000 - 10,000 = -3,000, and L2 cannot take any of it: its units were gone five days
    // before this sale.
    assert.equal(lossRow.gainLoss, -3000);
    assert.deepEqual(lossRow.adjustments, []);
    assert.deepEqual(run.result.links, []);
    assert.deepEqual(run.result.flags, []);
  });

  it("test_wash_saved_link_units_are_spent", () => {
    // RJ's 100 units were already given to a December 2025 loss: the stored link records
    // 100 units, 500 disallowed and 500 onto RJ's basis. A January loss cannot spend the
    // same units again.
    const withRj = (rjUnits, rjCost, linkUnits) => ledger({
      accounts: [acct("A", "taxable", "taxpayer")],
      lots: [
        lot("RJ", "A", "ACME", rjUnits, "2026-01-05", rjCost),
        lot("L9", "A", "ACME", 100, "2025-06-01", 6000),
      ],
      dispositions: [
        // L9 is the older lot, so FIFO takes it first: 5,000 - 6,000 = -1,000.
        sale("S2", "A", "ACME", 100, "2026-01-15", 5000),
      ],
      washLinks: [{
        lossDispositionId: "S-DEC",
        replacementLotId: "RJ",
        disallowedAmount: 500,
        basisAdjustment: 500,
        units: linkUnits,
        tackedDays: 0,
        taxYear: 2025,
      }],
    });

    // (a) RJ is 100 units and the stored link covers all 100 of them: none is left.
    const spent = withRj(100, 5000, 100);
    const spentRun = washYear(spent, 2026);
    const spentRow = rowById(spentRun.result.rows, "S2#1");
    assert.equal(spentRow.lotId, "L9");
    assert.equal(spentRow.basis, 6000);
    // 5,000 - 6,000 = -1,000, allowed: RJ has no replacement units to offer.
    assert.equal(spentRow.gainLoss, -1000);
    assert.deepEqual(spentRow.adjustments, []);
    assert.deepEqual(spentRun.result.links, [], "no second link onto RJ's spent units");

    // (b) RJ is 200 units and the stored link covers 100: the other 100 are still there to
    // replace the January loss.
    const halfSpent = withRj(200, 10000, 100);
    const halfRun = washYear(halfSpent, 2026);
    const halfRow = rowById(halfRun.result.rows, "S2#1");
    assert.equal(halfRow.lotId, "L9");
    // The whole 1,000 loss over 100 units has 100 replacement units: 1,000 x 100 / 100 =
    // 1,000 disallowed.
    assert.deepEqual(halfRow.adjustments, [{ code: "W", amount: 1000 }]);
    // 5,000 - 6,000 + 1,000 = 0.
    assert.equal(halfRow.gainLoss, 0);
    assert.equal(halfRun.result.links.length, 1, "one link, onto the units that are left");
    assertLink(linkByKey(halfRun.result.links, "S2:RJ"), {
      lossDispositionId: "S2",
      replacementLotId: "RJ",
      disallowedAmount: 1000,
      basisAdjustment: 1000,
      units: 100,
      crossYear: false,
      replacementInRetirement: false,
    });
  });

  it("test_wash_broker_unreported_basis_same_account", () => {
    // A 1099-B row in box B: the broker reports the proceeds and the basis but not the
    // basis to the IRS, so the wash sale on it is worked out here — even for a repurchase
    // in the same account.
    const brokerBook = (box, replacementAccountId) => ledger({
      accounts: [acct("A", "taxable", "taxpayer"), acct("B", "taxable", "spouse")],
      lots: [lot("R", replacementAccountId, "ACME", 100, "2026-01-20", 5200)],
      dispositions: [
        sale("S1", "A", "ACME", 100, "2026-01-15", 5000, {
          // The row states its asset class: a broker's row that records none is not washed.
          assetClass: "stock",
          reportedForm: "1099-B",
          box,
          reportedBasis: 6000,
          acquiredAt: "2025-06-01",
        }),
      ],
    });

    // Box B, repurchase in the same account A: the loss is 5,000 - 6,000 = -1,000 and the
    // 100 units of R bought on 2026-01-20 sit inside the 30 days after the sale.
    const uncovered = brokerBook("B", "A");
    const uncoveredRun = washYear(uncovered, 2026);
    const uncoveredRow = rowById(uncoveredRun.result.rows, "S1");
    assert.equal(uncoveredRow.brokerReported, true, "a 1099-B row is the broker's own row");
    assert.equal(uncoveredRow.basisReported, false, "box B reports no basis to the IRS");
    // The whole 1,000 over 100 units has 100 replacements: 1,000 x 100 / 100 = 1,000.
    assert.deepEqual(uncoveredRow.adjustments, [{ code: "W", amount: 1000 }]);
    // 5,000 - 6,000 + 1,000 = 0.
    assert.equal(uncoveredRow.gainLoss, 0);
    // 2025-06-01 to 2026-01-15: 213 days to 2025-12-31 (29 + 31 + 31 + 30 + 31 + 30 + 31)
    // and 15 more into January = 228.
    assertLink(linkByKey(uncoveredRun.result.links, "S1:R"), {
      lossDispositionId: "S1",
      replacementLotId: "R",
      disallowedAmount: 1000,
      basisAdjustment: 1000,
      units: 100,
      tackedDays: 228,
      crossYear: false,
      replacementInRetirement: false,
    });

    // Box A, the same repurchase in the same account: the broker reported the basis, so the
    // loss it left standing is the loss — nothing is added here.
    const covered = brokerBook("A", "A");
    const coveredRun = washYear(covered, 2026);
    const coveredRow = rowById(coveredRun.result.rows, "S1");
    assert.equal(coveredRow.basisReported, true, "box A reports the basis to the IRS");
    assert.deepEqual(coveredRow.adjustments, []);
    // 5,000 - 6,000 = -1,000, still allowed.
    assert.equal(coveredRow.gainLoss, -1000);
    assert.deepEqual(coveredRun.result.links, []);

    // A repurchase in another taxable account is a replacement either way: the broker of
    // account A never saw account B.
    for (const box of ["B", "A"]) {
      const elsewhere = brokerBook(box, "B");
      const elsewhereRun = washYear(elsewhere, 2026);
      const elsewhereRow = rowById(elsewhereRun.result.rows, "S1");
      assert.deepEqual(
        elsewhereRow.adjustments,
        [{ code: "W", amount: 1000 }],
        `box ${box} with the repurchase in another account`,
      );
      // 5,000 - 6,000 + 1,000 = 0.
      assert.equal(elsewhereRow.gainLoss, 0);
      assertLink(linkByKey(elsewhereRun.result.links, "S1:R"), {
        replacementLotId: "R",
        disallowedAmount: 1000,
        basisAdjustment: 1000,
        units: 100,
      });
    }
  });
});