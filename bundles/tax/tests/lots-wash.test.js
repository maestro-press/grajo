#!/usr/bin/env node

/**
 * Crow Tax — the wash-sale pass over the matched rows (engine/lots/wash.js).
 *
 * The matcher gives one row per piece of a lot a sale came out of. The wash pass reads
 * those rows and the ledger's lots and answers them: a loss inside the replacement window
 * is disallowed and the replacement share takes the loss onto its own basis, a partial
 * replacement takes only its share of the loss, each replacement unit is used once, a
 * chained replacement carries the added basis and the tacked days into its own sale, a
 * replacement bought in a retirement account disallows the loss without giving the
 * retirement lot any basis, a broker's own row is not washed twice and its own account is
 * not a replacement for it, a loss near the year's end says to check before filing, a loss
 * whose replacement turned up in the next year is washed when the year is worked out
 * again, a stored link is not taken onto a lot twice, and a row with no basis is left
 * alone.
 *
 * Every value here is synthetic, and every expected number has its arithmetic in the
 * comment above it.
 *
 * Run: node --test tests/lots-wash.test.js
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
function washYear(ledgerRecords, year) {
  const rows = matchDispositions(ledgerRecords, year);
  return { rows, result: applyWashSales(rows, ledgerRecords, { year }) };
}

describe("Crow Tax — wash sales", () => {
  it("test_wash_basic_same_account", () => {
    // 100 units bought for 5,000 (50 a unit) and sold for 4,000, and 100 more units of the
    // same asset bought back 10 days later for 4,200.
    const built = () => ledger({
      accounts: [acct("A", "taxable", "taxpayer")],
      lots: [
        lot("L1", "A", "ACME", 100, "2026-01-05", 5000),
        lot("R", "A", "ACME", 100, "2026-06-20", 4200),
      ],
      dispositions: [sale("S1", "A", "ACME", 100, "2026-06-10", 4000)],
    });

    const book = built();
    const rows = matchDispositions(book, 2026);
    // What the matcher gave is kept, so the wash pass can be checked for changing it.
    const before = structuredClone(rows);

    const result = applyWashSales(rows, book, { year: 2026 });
    assert.deepEqual(rows, before, "the rows handed in are left as they were");

    const row = rowById(result.rows, "S1#1");
    // All 100 units of the 5,000 lot: basis 5,000; proceeds 4,000 → 4,000 - 5,000 = -1,000.
    assert.equal(row.basis, 5000);
    // The whole 1,000 loss is disallowed, as a positive W adjustment.
    assert.deepEqual(row.adjustments, [{ code: "W", amount: 1000 }]);
    // 4,000 - 5,000 + 1,000 = 0.
    assert.equal(row.gainLoss, 0);

    assert.equal(result.links.length, 1);
    const link = result.links[0];
    // Days the washed units were held, 2026-01-05 to 2026-06-10:
    // 26 days left in January + 28 February + 31 March + 30 April + 31 May + 10 June = 156.
    assertLink(link, {
      lossDispositionId: "S1",
      replacementLotId: "R",
      disallowedAmount: 1000,
      basisAdjustment: 1000,
      units: 100,
      tackedDays: 156,
      taxYear: 2026,
      crossYear: false,
      replacementInRetirement: false,
      key: "S1:R",
    });

    // Nothing to check before filing: the replacement is already in the ledger, in the
    // same year, and it was applied.
    assert.deepEqual(result.flags, []);
  });

  it("test_wash_tacking_holding_period", () => {
    // The lot of test 1 as it stood after the wash (4,200 cost plus the 1,000 disallowed
    // loss, 156 days tacked on), sold on 2027-02-01 for 6,000.
    const carried = {
      lossDispositionId: "S1",
      replacementLotId: "R",
      disallowedAmount: 1000,
      basisAdjustment: 1000,
      units: 100,
      tackedDays: 156,
      taxYear: 2026,
    };
    const build = (washLinks) => ledger({
      accounts: [acct("A", "taxable", "taxpayer")],
      lots: [
        lot("L1", "A", "ACME", 100, "2026-01-05", 5000),
        lot("R", "A", "ACME", 100, "2026-06-20", 4200),
      ],
      dispositions: [
        sale("S1", "A", "ACME", 100, "2026-06-10", 4000),
        sale("S2", "A", "ACME", 100, "2027-02-01", 6000, {
          idMethod: "specific",
          matchedLots: [{ lotId: "R", units: 100 }],
        }),
      ],
      washLinks,
    });

    // (a) With the link stored against R.
    const withLink = build([carried]);
    const rowsWithLink = matchDispositions(withLink, 2027);
    const tackedRowById = rowById(rowsWithLink, "S2#1");
    // 4,200 cost + 1,000 of the disallowed loss = 5,200 basis; 6,000 - 5,200 = 800 gain.
    assert.equal(tackedRowById.basis, 5200);
    assert.equal(tackedRowById.gainLoss, 800);
    // R's own date 2026-06-20 less the 156 tacked days: 20 days back to 2026-05-31, then
    // the 31 of May (51), 30 of April (81), 31 of March (112), 28 of February (140) and
    // 16 more = 156, landing on 2026-01-15. Its one-year mark is 2027-01-15, and
    // 2027-02-01 is later.
    assert.equal(tackedRowById.acquiredAt, "2026-01-15");
    assert.equal(tackedRowById.term, "long");
    assert.deepEqual(tackedRowById.appliedWashLinks, ["S1:R"]);
    // The sale is a gain, so the wash pass has nothing of its own to add.
    const quiet = applyWashSales(rowsWithLink, withLink, { year: 2027 });
    assert.deepEqual(quiet.links, []);
    assert.equal(rowById(quiet.rows, "S2#1").gainLoss, 800);

    // (b) The same sale with no link stored: R is still on its own 4,200 and on its own
    // 2026-06-20.
    const bare = build([]);
    const bareRow = rowById(matchDispositions(bare, 2027), "S2#1");
    // 6,000 - 4,200 = 1,800 gain.
    assert.equal(bareRow.basis, 4200);
    assert.equal(bareRow.gainLoss, 1800);
    assert.equal(bareRow.acquiredAt, "2026-06-20");
    // Its one-year mark is 2027-06-20, and 2027-02-01 is earlier, so the piece is short —
    // the 156 tacked days are what make the same sale long above.
    assert.equal(bareRow.term, "short");
    assert.deepEqual(bareRow.appliedWashLinks, []);
  });

  it("test_wash_partial_pro_rata", () => {
    // A 1,000 loss over 100 units, but only 40 units were bought back inside the window.
    const book = ledger({
      accounts: [acct("A", "taxable", "taxpayer")],
      lots: [
        lot("L1", "A", "ACME", 100, "2026-01-05", 10000),
        lot("R", "A", "ACME", 40, "2026-06-15", 3600),
      ],
      dispositions: [sale("S1", "A", "ACME", 100, "2026-06-10", 9000)],
    });
    const result = applyWashSales(matchDispositions(book, 2026), book, { year: 2026 });
    const row = rowById(result.rows, "S1#1");

    // All 100 units of the 10,000 lot: basis 10,000; 9,000 - 10,000 = -1,000.
    assert.equal(row.basis, 10000);
    // Only 40 of the 100 loss units have a replacement: 1,000 x 40 / 100 = 400 disallowed.
    assert.deepEqual(row.adjustments, [{ code: "W", amount: 400 }]);
    // 9,000 - 10,000 + 400 = -600.
    assert.equal(row.gainLoss, -600);

    assert.equal(result.links.length, 1);
    // 2026-01-05 to 2026-06-10 = 26 + 28 + 31 + 30 + 31 + 10 = 156 days held.
    assertLink(result.links[0], {
      lossDispositionId: "S1",
      replacementLotId: "R",
      disallowedAmount: 400,
      basisAdjustment: 400,
      units: 40,
      tackedDays: 156,
      taxYear: 2026,
      crossYear: false,
      key: "S1:R",
    });
  });

  it("test_wash_each_replacement_share_used_once", () => {
    // Two 50-unit losses three days apart, and one 60-unit lot bought back inside both
    // windows: the earlier loss takes 50 of those units, the later one only 10.
    const book = ledger({
      accounts: [acct("A", "taxable", "taxpayer")],
      lots: [
        lot("L1", "A", "ACME", 100, "2026-01-02", 10000),
        lot("R", "A", "ACME", 60, "2026-06-20", 6000),
      ],
      dispositions: [
        sale("S1", "A", "ACME", 50, "2026-06-10", 4500),
        sale("S2", "A", "ACME", 50, "2026-06-15", 4700),
      ],
    });
    const result = applyWashSales(matchDispositions(book, 2026), book, { year: 2026 });

    // S1: 50 of the 100 units of the 10,000 lot: basis 5,000; 4,500 - 5,000 = -500.
    const first = rowById(result.rows, "S1#1");
    assert.equal(first.basis, 5000);
    // The whole 500 is disallowed: all 50 units have replacements.
    assert.deepEqual(first.adjustments, [{ code: "W", amount: 500 }]);
    // 4,500 - 5,000 + 500 = 0.
    assert.equal(first.gainLoss, 0);

    // S2: the other 50 units — 5,000 basis; 4,700 - 5,000 = -300.
    const second = rowById(result.rows, "S2#1");
    assert.equal(second.basis, 5000);
    // R had 60 units and S1 used 50 of them, so 10 are left for S2:
    // 300 x 10 / 50 = 60 disallowed.
    assert.deepEqual(second.adjustments, [{ code: "W", amount: 60 }]);
    // 4,700 - 5,000 + 60 = -240.
    assert.equal(second.gainLoss, -240);

    assert.equal(result.links.length, 2);
    const toFirst = linkByKey(result.links, "S1:R");
    assertLink(toFirst, {
      disallowedAmount: 500,
      basisAdjustment: 500,
      units: 50,
      taxYear: 2026,
      crossYear: false,
    });
    const toSecond = linkByKey(result.links, "S2:R");
    assertLink(toSecond, {
      disallowedAmount: 60,
      basisAdjustment: 60,
      units: 10,
      taxYear: 2026,
      crossYear: false,
    });
    // Every replacement unit is used once: 50 + 10 = 60, which is all of R.
    assert.equal(toFirst.units + toSecond.units, 60);
  });

  it("test_wash_chained", () => {
    // The replacement is sold again, at a loss, and itself replaced: the first disallowed
    // loss has to reach the second sale's basis before that sale can be worked out.
    const book = ledger({
      accounts: [acct("A", "taxable", "taxpayer")],
      lots: [
        lot("L1", "A", "ACME", 100, "2026-01-05", 5000),
        lot("R1", "A", "ACME", 100, "2026-03-10", 4100),
        lot("R2", "A", "ACME", 100, "2026-04-05", 4400),
      ],
      dispositions: [
        sale("S1", "A", "ACME", 100, "2026-03-01", 4000),
        sale("S2", "A", "ACME", 100, "2026-03-25", 4300, {
          idMethod: "specific",
          matchedLots: [{ lotId: "R1", units: 100 }],
        }),
      ],
    });
    const result = applyWashSales(matchDispositions(book, 2026), book, { year: 2026 });

    // S1: all 100 units of the 5,000 lot; 4,000 - 5,000 = -1,000, washed by R1.
    const first = rowById(result.rows, "S1#1");
    assert.equal(first.basis, 5000);
    assert.deepEqual(first.adjustments, [{ code: "W", amount: 1000 }]);
    assert.equal(first.gainLoss, 0);

    // S2 sells R1's 100 units. R1 now carries 4,100 + 1,000 = 5,100 of basis, so
    // 4,300 - 5,100 = -800.
    const second = rowById(result.rows, "S2#1");
    assert.equal(second.basis, 5100);
    // R2 (bought 11 days later, inside the window) takes all 100 of those units:
    // the whole 800 is disallowed.
    assert.deepEqual(second.adjustments, [{ code: "W", amount: 800 }]);
    // 4,300 - 5,100 + 800 = 0.
    assert.equal(second.gainLoss, 0);
    // R1's own date 2026-03-10 less the 55 days S1's units were held → 2026-01-14.
    assert.equal(second.acquiredAt, "2026-01-14");

    // 2026-01-05 to 2026-03-01 = 26 days left in January + 28 February + 1 March = 55.
    assertLink(linkByKey(result.links, "S1:R1"), {
      lossDispositionId: "S1",
      replacementLotId: "R1",
      disallowedAmount: 1000,
      basisAdjustment: 1000,
      units: 100,
      tackedDays: 55,
      taxYear: 2026,
      crossYear: false,
      replacementInRetirement: false,
    });
    // S2's units held from R1's effective 2026-01-14 to 2026-03-25:
    // 17 days left in January + 28 February + 1 March + 24 more March days = 70.
    assertLink(linkByKey(result.links, "S2:R2"), {
      lossDispositionId: "S2",
      replacementLotId: "R2",
      disallowedAmount: 800,
      basisAdjustment: 800,
      units: 100,
      tackedDays: 70,
      taxYear: 2026,
      crossYear: false,
      replacementInRetirement: false,
    });
    assert.equal(result.links.length, 2);
  });

  it("test_wash_cross_account_and_ira", () => {
    // The loss is always in the taxable account A; the replacement is wherever the family
    // bought it.
    const withReplacement = (replacement, accounts = []) => {
      const book = ledger({
        accounts: [acct("A", "taxable", "taxpayer"), ...accounts],
        lots: [lot("L1", "A", "ACME", 100, "2026-01-05", 5000), ...replacement],
        dispositions: [sale("S1", "A", "ACME", 100, "2026-06-10", 4000)],
      });
      return applyWashSales(matchDispositions(book, 2026), book, { year: 2026 });
    };

    // A replacement in an IRA: the loss is still disallowed, but the retirement account's
    // unit gets no basis and no tacked days out of it.
    const inIra = withReplacement(
      [lot("R", "IRA1", "ACME", 100, "2026-06-20", 4200)],
      [acct("IRA1", "ira", "taxpayer")],
    );
    const iraRow = rowById(inIra.rows, "S1#1");
    // 4,000 - 5,000 + 1,000 = 0.
    assert.deepEqual(iraRow.adjustments, [{ code: "W", amount: 1000 }]);
    assert.equal(iraRow.gainLoss, 0);
    assertLink(linkByKey(inIra.links, "S1:R"), {
      disallowedAmount: 1000,
      basisAdjustment: 0,
      units: 100,
      tackedDays: 0,
      replacementInRetirement: true,
      taxYear: 2026,
      crossYear: false,
    });

    // A replacement in the spouse's own taxable account: the household's loss follows it.
    const inSpouse = withReplacement(
      [lot("R", "SP", "ACME", 100, "2026-06-20", 4200)],
      [acct("SP", "taxable", "spouse")],
    );
    assert.deepEqual(rowById(inSpouse.rows, "S1#1").adjustments, [{ code: "W", amount: 1000 }]);
    assert.equal(rowById(inSpouse.rows, "S1#1").gainLoss, 0);
    // The 156 days are 2026-01-05 to 2026-06-10: 26 + 28 + 31 + 30 + 31 + 10.
    assertLink(linkByKey(inSpouse.links, "S1:R"), {
      disallowedAmount: 1000,
      basisAdjustment: 1000,
      units: 100,
      tackedDays: 156,
      replacementInRetirement: false,
    });

    // A Roth IRA and an employer plan behave the same way as the IRA.
    for (const [index, accountType] of ["roth_ira", "employer_plan"].entries()) {
      const accountId = `RET${index}`;
      const result = withReplacement(
        [lot("R", accountId, "ACME", 100, "2026-06-20", 4200)],
        [acct(accountId, accountType, "taxpayer")],
      );
      const row = rowById(result.rows, "S1#1");
      assert.deepEqual(row.adjustments, [{ code: "W", amount: 1000 }], `${accountType} disallows the loss`);
      assert.equal(row.gainLoss, 0);
      assertLink(linkByKey(result.links, "S1:R"), {
        basisAdjustment: 0,
        tackedDays: 0,
        replacementInRetirement: true,
      });
    }

    // Units of a different asset are not replacement shares.
    const otherAsset = withReplacement([lot("Z", "A", "ZINC", 100, "2026-06-20", 4200)]);
    const otherRow = rowById(otherAsset.rows, "S1#1");
    assert.deepEqual(otherRow.adjustments, []);
    // 4,000 - 5,000 = -1,000, still allowed.
    assert.equal(otherRow.gainLoss, -1000);
    assert.deepEqual(otherAsset.links, []);

    // A gift lot and a reward lot are not shares bought for this purpose: neither washes.
    for (const acquisitionType of ["gift", "reward"]) {
      const result = withReplacement([
        lot("R", "A", "ACME", 100, "2026-06-20", 4200, { acquisitionType }),
      ]);
      const row = rowById(result.rows, "S1#1");
      assert.deepEqual(row.adjustments, [], `a ${acquisitionType} lot is not a replacement`);
      // 4,000 - 5,000 = -1,000.
      assert.equal(row.gainLoss, -1000);
      assert.deepEqual(result.links, []);
    }

    // The window is 30 days either side of the sale, both ends included. The units sold
    // come out of their own lot, so the lot bought before the sale is a real replacement.
    const windowCase = (replacementAcquiredAt) => {
      const book = ledger({
        accounts: [acct("A", "taxable", "taxpayer")],
        lots: [
          lot("SOLD", "A", "ACME", 100, "2025-01-06", 5000),
          lot("R", "A", "ACME", 100, replacementAcquiredAt, 4200),
        ],
        dispositions: [sale("S1", "A", "ACME", 100, "2026-06-10", 4000)],
      });
      return applyWashSales(matchDispositions(book, 2026), book, { year: 2026 });
    };

    // 30 days after 2026-06-10 is 2026-07-10 (20 days to the end of June, 10 into July).
    const after30 = windowCase("2026-07-10");
    const after30Row = rowById(after30.rows, "S1#1");
    assert.equal(after30Row.lotId, "SOLD", "the sold units came out of their own lot");
    assert.deepEqual(after30Row.adjustments, [{ code: "W", amount: 1000 }]);
    // 4,000 - 5,000 + 1,000 = 0.
    assert.equal(after30Row.gainLoss, 0);
    assert.equal(linkByKey(after30.links, "S1:R").units, 100);

    // One day further out is outside the window.
    const after31 = windowCase("2026-07-11");
    const after31Row = rowById(after31.rows, "S1#1");
    assert.deepEqual(after31Row.adjustments, []);
    // 4,000 - 5,000 = -1,000.
    assert.equal(after31Row.gainLoss, -1000);
    assert.deepEqual(after31.links, []);

    // 30 days before 2026-06-10 is 2026-05-11 (20 days to the end of May, 10 into June).
    const before30 = windowCase("2026-05-11");
    const before30Row = rowById(before30.rows, "S1#1");
    assert.equal(before30Row.lotId, "SOLD");
    assert.deepEqual(before30Row.adjustments, [{ code: "W", amount: 1000 }]);
    assert.equal(before30Row.gainLoss, 0);

    // One day earlier is outside the window.
    const before31 = windowCase("2026-05-10");
    const before31Row = rowById(before31.rows, "S1#1");
    assert.deepEqual(before31Row.adjustments, []);
    assert.equal(before31Row.gainLoss, -1000);
    assert.deepEqual(before31.links, []);
  });

  it("test_crypto_no_wash", () => {
    // One coin bought for 50,000 and sold for 40,000, with another coin bought back 10
    // days later for 42,000 — the same shape as an ordinary share loss.
    const digital = (extraLot = {}) => {
      const book = ledger({
        accounts: [acct("A", "taxable", "taxpayer")],
        lots: [
          lot("C1", "A", "BTC", 1, "2026-01-05", 50000, { assetClass: "digital_asset", ...extraLot }),
          lot("C2", "A", "BTC", 1, "2026-06-20", 42000, { assetClass: "digital_asset", ...extraLot }),
        ],
        dispositions: [
          sale("S1", "A", "BTC", 1, "2026-06-10", 40000, { assetClass: "digital_asset" }),
        ],
      });
      return applyWashSales(matchDispositions(book, 2026), book, { year: 2026 });
    };

    // A plain digital asset: the same-asset repurchase buys nothing back for tax purposes.
    const plain = digital();
    const plainRow = rowById(plain.rows, "S1#1");
    // 40,000 - 50,000 = -10,000, untouched.
    assert.equal(plainRow.gainLoss, -10000);
    assert.deepEqual(plainRow.adjustments, []);
    assert.deepEqual(plain.links, []);
    assert.deepEqual(plain.flags, []);

    // A tokenized security held as a digital asset is a share for this purpose, so the
    // same repurchase washes the loss.
    const tokenized = digital({ tokenizedSecurity: true });
    const tokenizedRow = rowById(tokenized.rows, "S1#1");
    // 40,000 - 50,000 + 10,000 = 0.
    assert.deepEqual(tokenizedRow.adjustments, [{ code: "W", amount: 10000 }]);
    assert.equal(tokenizedRow.gainLoss, 0);
    // The one coin was held 2026-01-05 to 2026-06-10: 26 + 28 + 31 + 30 + 31 + 10 = 156.
    assertLink(linkByKey(tokenized.links, "S1:C2"), {
      lossDispositionId: "S1",
      replacementLotId: "C2",
      disallowedAmount: 10000,
      basisAdjustment: 10000,
      units: 1,
      tackedDays: 156,
      taxYear: 2026,
      crossYear: false,
      replacementInRetirement: false,
    });
  });

  it("test_broker_reported_wash_not_doubled", () => {
    // A 1099-B row for the same loss, with the broker's basis on it.
    const brokerBook = (adjustments, replacementAccountId) => ledger({
      accounts: [acct("A", "taxable", "taxpayer"), acct("SP", "taxable", "spouse")],
      lots: [lot("R", replacementAccountId, "ACME", 100, "2026-06-20", 4200)],
      dispositions: [sale("S1", "A", "ACME", 100, "2026-06-10", 4000, {
        // The row states its asset class: a broker's row that records none is not washed.
        assetClass: "stock",
        reportedForm: "1099-B",
        box: "A",
        reportedBasis: 5000,
        basisReported: true,
        acquiredAt: "2026-01-05",
        adjustments,
      })],
    });

    // The broker already disallowed 600 of the loss, and the replacement is in the
    // spouse's account: the broker's own figure stands, nothing is added and no link is
    // written.
    const brokerDid = brokerBook([{ code: "W", amount: 600 }], "SP");
    const brokerDidResult = applyWashSales(
      matchDispositions(brokerDid, 2026),
      brokerDid,
      { year: 2026 },
    );
    const brokerDidRow = rowById(brokerDidResult.rows, "S1");
    assert.deepEqual(brokerDidRow.adjustments, [{ code: "W", amount: 600 }]);
    // 4,000 - 5,000 + 600 = -400.
    assert.equal(brokerDidRow.gainLoss, -400);
    assert.deepEqual(brokerDidResult.links, []);

    // A broker row with no W, and a replacement in another account: the broker cannot see
    // that account, so the loss is washed here.
    const brokerLeft = brokerBook([], "SP");
    const brokerLeftResult = applyWashSales(
      matchDispositions(brokerLeft, 2026),
      brokerLeft,
      { year: 2026 },
    );
    const brokerLeftRow = rowById(brokerLeftResult.rows, "S1");
    // All 100 loss units have a replacement: the whole 1,000 is disallowed.
    assert.deepEqual(brokerLeftRow.adjustments, [{ code: "W", amount: 1000 }]);
    // 4,000 - 5,000 + 1,000 = 0.
    assert.equal(brokerLeftRow.gainLoss, 0);
    assertLink(linkByKey(brokerLeftResult.links, "S1:R"), {
      lossDispositionId: "S1",
      replacementLotId: "R",
      disallowedAmount: 1000,
      basisAdjustment: 1000,
      units: 100,
      tackedDays: 156,
      taxYear: 2026,
      crossYear: false,
      replacementInRetirement: false,
    });

    // A broker row with no W whose only replacement is in the same account: the broker
    // already saw that account, so nothing is added here.
    const brokerSawIt = brokerBook([], "A");
    const brokerSawItResult = applyWashSales(
      matchDispositions(brokerSawIt, 2026),
      brokerSawIt,
      { year: 2026 },
    );
    const brokerSawItRow = rowById(brokerSawItResult.rows, "S1");
    assert.deepEqual(brokerSawItRow.adjustments, []);
    // 4,000 - 5,000 = -1,000.
    assert.equal(brokerSawItRow.gainLoss, -1000);
    assert.deepEqual(brokerSawItResult.links, []);
  });

  it("test_dec_loss_jan_repurchase_flag", () => {
    // A 1,000 loss on 2026-12-15, with nothing bought around it yet.
    const decemberBook = ledger({
      accounts: [acct("A", "taxable", "taxpayer")],
      lots: [lot("L1", "A", "ACME", 100, "2026-03-01", 5000)],
      dispositions: [sale("S1", "A", "ACME", 100, "2026-12-15", 4000)],
    });
    const december = washYear(decemberBook, 2026);
    const decemberRow = rowById(december.result.rows, "S1#1");

    // 4,000 - 5,000 = -1,000, and there is nothing to wash it with.
    assert.equal(decemberRow.gainLoss, -1000);
    assert.deepEqual(decemberRow.adjustments, []);

    // The sale's 30-day window runs into the next year, so the row says to check before
    // filing, and the same text is listed in the flags.
    assert.ok(decemberRow.checkBeforeFiling.length > 0, "the row says to check before filing");
    // The window closes 30 days after 2026-12-15: 16 more days of December lands on
    // 2026-12-31, and 14 more into January lands on 2027-01-14.
    assert.equal(december.result.flags.length, 1);
    const flag = december.result.flags[0];
    assert.equal(flag.type, "december_loss_january_repurchase");
    assert.equal(flag.rowId, "S1#1");
    assert.equal(flag.windowEnd, "2027-01-14");
    assert.equal(typeof flag.message, "string");
    assert.ok(flag.message.length > 0, "the flag says something");
    // The row's own text names the date the window closes.
    assert.ok(
      decemberRow.checkBeforeFiling.some((text) => String(text).includes("2027-01-14")),
      "the row names the date its window closes",
    );
    assert.deepEqual(december.result.links, []);

    // The same loss in the middle of the year closes its window in the same year: no flag.
    const juneBook = ledger({
      accounts: [acct("A", "taxable", "taxpayer")],
      lots: [lot("L1", "A", "ACME", 100, "2026-01-05", 5000)],
      dispositions: [sale("S1", "A", "ACME", 100, "2026-06-10", 4000)],
    });
    const june = washYear(juneBook, 2026);
    assert.equal(rowById(june.result.rows, "S1#1").gainLoss, -1000);
    assert.deepEqual(june.result.flags, []);

    // A gain late in the year is nobody's disallowed loss: no flag either.
    const gainBook = ledger({
      accounts: [acct("A", "taxable", "taxpayer")],
      lots: [lot("L1", "A", "ACME", 100, "2026-03-01", 5000)],
      dispositions: [sale("S1", "A", "ACME", 100, "2026-12-15", 5500)],
    });
    const gain = washYear(gainBook, 2026);
    // 5,500 - 5,000 = 500 gain.
    assert.equal(rowById(gain.result.rows, "S1#1").gainLoss, 500);
    assert.deepEqual(gain.result.flags, []);
  });

  it("test_post_jan30_recalculation", () => {
    // The December loss of the previous test, worked out once before the replacement was
    // in the ledger and once after it was added.
    const book = ledger({
      accounts: [acct("A", "taxable", "taxpayer")],
      lots: [lot("L1", "A", "ACME", 100, "2026-03-01", 5000)],
      dispositions: [sale("S1", "A", "ACME", 100, "2026-12-15", 4000)],
    });

    // First run: 4,000 - 5,000 = -1,000, no W, and the window is still open.
    const first = washYear(book, 2026);
    const firstRow = rowById(first.result.rows, "S1#1");
    assert.equal(firstRow.gainLoss, -1000);
    assert.deepEqual(firstRow.adjustments, []);
    assert.equal(first.result.flags.length, 1);
    assert.equal(first.result.flags[0].windowEnd, "2027-01-14");

    // The replacement is bought in the next year, inside that window, and the year is
    // worked out again.
    book.lots.push(lot("R", "A", "ACME", 100, "2027-01-05", 4100));
    const second = washYear(book, 2026);
    const secondRow = rowById(second.result.rows, "S1#1");

    // 4,000 - 5,000 + 1,000 = 0.
    assert.deepEqual(secondRow.adjustments, [{ code: "W", amount: 1000 }]);
    assert.equal(secondRow.gainLoss, 0);

    // The day count the loss units were held, 2026-03-01 to 2026-12-15: 31 days to April,
    // 30 to May (61), 31 to June (92), 30 to July (122), 31 to August (153), 31 to
    // September (184), 30 to October (214), 31 to November (245), 30 to December (275),
    // and 14 more = 289.
    const link = linkByKey(second.result.links, "S1:R");
    assertLink(link, {
      lossDispositionId: "S1",
      replacementLotId: "R",
      disallowedAmount: 1000,
      basisAdjustment: 1000,
      units: 100,
      tackedDays: 289,
      taxYear: 2026,
      crossYear: true,
      replacementInRetirement: false,
    });

    // Nothing is left open to check: the purchase that would have made it a wash sale is
    // the one that was applied.
    assert.deepEqual(
      secondRow.checkBeforeFiling.filter((text) => /would make it a wash sale/i.test(String(text))),
      [],
      "the row no longer warns about a purchase that has not happened",
    );
    assert.ok(
      /applied|taken into account|already in the ledger/i.test(secondRow.checkBeforeFiling.join(" ")),
      "the row says the later-year purchase was applied",
    );
    assert.equal(
      second.result.flags.filter((entry) => /would make it a wash sale/i.test(String(entry.message))).length,
      0,
      "the flag list carries no open warning",
    );

    // The replacement is sold the next year: its basis carries the disallowed loss and its
    // holding period carries the 289 days.
    book.dispositions.push(sale("S2", "A", "ACME", 100, "2027-04-01", 4500, {
      idMethod: "specific",
      matchedLots: [{ lotId: "R", units: 100 }],
    }));
    book.washLinks = second.result.links.map((record) => ({ ...record }));
    const nextYear = matchDispositions(book, 2027);
    const sold = rowById(nextYear, "S2#1");
    // 4,100 + 1,000 = 5,100 basis; 4,500 - 5,100 = -600.
    assert.equal(sold.basis, 5100);
    assert.equal(sold.gainLoss, -600);
    // 2027-01-05 less the 289 tacked days lands 21 days before 2026-12-15, on 2026-03-22.
    // Its one-year mark is 2027-03-22, and 2027-04-01 is later, so the piece is long.
    assert.equal(sold.acquiredAt, "2026-03-22");
    assert.equal(sold.term, "long");
    assert.deepEqual(sold.appliedWashLinks, ["S1:R"]);
    // With nothing bought around that sale, the wash pass has nothing to add.
    const late = applyWashSales(nextYear, book, { year: 2027 });
    assert.equal(rowById(late.rows, "S2#1").gainLoss, -600);
    assert.deepEqual(late.links, []);
  });

  it("test_no_double_apply_with_stored_links", () => {
    // The chained ledger of test 5, with the first link already stored: the matcher has
    // already put its 1,000 onto R1 before the wash pass sees anything.
    const book = ledger({
      accounts: [acct("A", "taxable", "taxpayer")],
      lots: [
        lot("L1", "A", "ACME", 100, "2026-01-05", 5000),
        lot("R1", "A", "ACME", 100, "2026-03-10", 4100),
        lot("R2", "A", "ACME", 100, "2026-04-05", 4400),
      ],
      dispositions: [
        sale("S1", "A", "ACME", 100, "2026-03-01", 4000),
        sale("S2", "A", "ACME", 100, "2026-03-25", 4300, {
          idMethod: "specific",
          matchedLots: [{ lotId: "R1", units: 100 }],
        }),
      ],
      washLinks: [{
        lossDispositionId: "S1",
        replacementLotId: "R1",
        disallowedAmount: 1000,
        basisAdjustment: 1000,
        units: 100,
        tackedDays: 55,
        taxYear: 2026,
      }],
    });

    const rows = matchDispositions(book, 2026);
    const matched = rowById(rows, "S2#1");
    // The stored link is already on the row: 4,100 + 1,000 = 5,100; 4,300 - 5,100 = -800.
    assert.equal(matched.basis, 5100);
    assert.equal(matched.gainLoss, -800);
    assert.deepEqual(matched.appliedWashLinks, ["S1:R1"]);

    const result = applyWashSales(rows, book, { year: 2026 });

    // S1's loss is still disallowed — the stored link is what took it onto R1.
    const first = rowById(result.rows, "S1#1");
    assert.deepEqual(first.adjustments, [{ code: "W", amount: 1000 }]);
    assert.equal(first.gainLoss, 0);

    // S2 keeps the 5,100 it was matched with, not 6,100: the stored link is not added to
    // the row a second time. Its own loss is washed as usual.
    const second = rowById(result.rows, "S2#1");
    assert.equal(second.basis, 5100);
    assert.deepEqual(second.adjustments, [{ code: "W", amount: 800 }]);
    // 4,300 - 5,100 + 800 = 0.
    assert.equal(second.gainLoss, 0);
    assert.deepEqual(second.appliedWashLinks, ["S1:R1"]);

    // The link is still reported, recomputed from the ledger, as a link record only.
    assert.equal(result.links.length, 2);
    // 2026-01-05 to 2026-03-01 = 26 + 28 + 1 = 55 days.
    assertLink(linkByKey(result.links, "S1:R1"), {
      disallowedAmount: 1000,
      basisAdjustment: 1000,
      units: 100,
      tackedDays: 55,
      taxYear: 2026,
      crossYear: false,
    });
    // 2026-01-14 to 2026-03-25 = 17 + 28 + 1 + 24 = 70 days.
    assertLink(linkByKey(result.links, "S2:R2"), {
      disallowedAmount: 800,
      basisAdjustment: 800,
      units: 100,
      tackedDays: 70,
      taxYear: 2026,
      crossYear: false,
    });
  });

  it("test_wash_blocked_rows_untouched", () => {
    // The sold lot's basis was never recorded, so the row asks for it: there is no loss to
    // disallow on a figure nobody has.
    const book = ledger({
      accounts: [acct("A", "taxable", "taxpayer")],
      lots: [
        lot("L1", "A", "ACME", 100, "2026-01-05", undefined, { needsBasis: true }),
        lot("R", "A", "ACME", 100, "2026-06-20", 4200),
      ],
      dispositions: [sale("S1", "A", "ACME", 100, "2026-06-10", 4000)],
    });
    const run = washYear(book, 2026);
    const row = rowById(run.result.rows, "S1#1");

    // No basis, so no gain or loss and nothing to wash.
    assert.equal(row.basis, null);
    assert.equal(row.gainLoss, null);
    assert.equal(row.needsBasis, true);
    assert.ok(row.needsReview.length > 0, "the row still asks for its basis");
    assert.deepEqual(row.adjustments, []);
    assert.deepEqual(run.result.links, []);
    assert.deepEqual(run.result.flags, []);
    // The proceeds the sale did record are untouched.
    assert.equal(row.proceeds, 4000);
  });
});

describe("T2b fix: unit precision", () => {
  it("test_wash_fractional_units", () => {
    // 0.004 units of ACME bought for $150 on 2025-01-05 and sold on 2025-06-10 for $100,
    // with 0.002 units of the same asset bought back on 2025-06-20 for $40.
    const book = ledger({
      accounts: [acct("A", "taxable", "taxpayer")],
      lots: [
        lot("L1", "A", "ACME", 0.004, "2025-01-05", 150),
        lot("R", "A", "ACME", 0.002, "2025-06-20", 40),
      ],
      dispositions: [sale("S1", "A", "ACME", 0.004, "2025-06-10", 100)],
    });
    const run = washYear(book, 2025);
    assert.equal(run.rows.length, 1, "the sale is one row of the one lot");

    const row = rowById(run.result.rows, "S1#1");
    // The whole 0.004 units of the $150 lot: basis 150; 100 - 150 = -50.
    assert.equal(row.units, 0.004);
    assert.equal(row.basis, 150);
    // 0.002 of the 0.004 loss units have a replacement: 50 x 0.002/0.004 = 25 disallowed.
    assert.deepEqual(row.adjustments, [{ code: "W", amount: 25 }]);
    // 100 - 150 + 25 = -25.
    assert.equal(row.gainLoss, -25);

    assert.equal(run.result.links.length, 1);
    const link = linkByKey(run.result.links, "S1:R");
    // 2025-01-05 to 2025-06-10: day 5 of the year to day 31+28+31+30+31+10 = 161,
    // which is 156 days held.
    assertLink(link, {
      lossDispositionId: "S1",
      replacementLotId: "R",
      disallowedAmount: 25,
      basisAdjustment: 25,
      units: 0.002,
      tackedDays: 156,
      taxYear: 2025,
      crossYear: false,
      replacementInRetirement: false,
    });
    assert.notEqual(link.units, 0, "the replaced units are not rounded away");
  });
});