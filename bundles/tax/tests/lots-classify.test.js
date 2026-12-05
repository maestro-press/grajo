#!/usr/bin/env node

/**
 * Crow Tax — one year's sale rows put on Form 8949 (engine/lots/classify8949.js).
 *
 * The classifier reads the rows the matcher and the wash pass hand back and says, for each
 * one, which box of the form it belongs in (A to L), which part of the form that box sits
 * in, the codes for column (f) and the net figure for column (g), the figure for column
 * (h) worked out again from them, the text of the acquisition column, and whether the row
 * can be filed at all. A row missing a figure it needs is kept as a row — in its box when
 * the box is known — and named in the list of what blocks the form, never given a number
 * nobody recorded.
 *
 * The box comes from the asset, the form that reported the row and whether the basis was
 * reported to the IRS: stock on a 1099-B with the basis reported is A (short) or D (long),
 * stock on a 1099-B without it is B or E — including a 1099-B whose box 12 is unchecked
 * even when a basis is shown — stock with no form at all is C or F, and a digital asset is
 * G or J, H or K, I or L the same way.
 *
 * Every value here is synthetic, and every expected number has its arithmetic in the
 * comment above it.
 *
 * Run: node --test tests/lots-classify.test.js
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { classify8949 } from "../engine/lots/classify8949.js";
import { matchDispositions } from "../engine/lots/match.js";
import { applyWashSales } from "../engine/lots/wash.js";
import { acct, ledger, lot, sale } from "./helpers/lots-builders.js";

let nextRow = 0;

/**
 * One row as the matcher and the wash pass hand it back, with every field stated so a test
 * overrides only what it is about. The plain figures are a $1,000 sale of a $800 holding,
 * so a row nobody changed is a $200 gain: 1,000 - 800 = 200.
 */
function row(overrides = {}) {
  nextRow += 1;
  const rowId = overrides.rowId ?? `R${String(nextRow).padStart(2, "0")}`;
  return {
    rowId,
    dispositionId: overrides.dispositionId ?? rowId,
    accountId: "T",
    asset: "SMPLQ",
    assetClass: "stock",
    description: null,
    units: 10,
    acquiredAt: "2025-01-02",
    acquiredLabel: null,
    disposedAt: "2026-06-01",
    term: "short",
    proceeds: 1000,
    basis: 800,
    adjustments: [],
    reportedForm: "none",
    basisReported: false,
    brokerReported: false,
    lotId: "L1",
    needsBasis: false,
    needsReview: [],
    notes: [],
    checkBeforeFiling: [],
    appliedWashLinks: [],
    gainLoss: 200,
    ...overrides,
    rowId,
  };
}

/** One row out of one row in: a test that expects exactly one says so here. */
function onlyRow(rows) {
  assert.equal(rows.length, 1, `one row in, one row out, not ${rows.length}`);
  return rows[0];
}

describe("Crow Tax — the Form 8949 rows of one year", () => {
  it("test_boxes_A_to_L", () => {
    // Twelve rows, one for every box: the asset, the form that reported it, whether that
    // form says the basis went to the IRS, and the holding period.
    const CASES = [
      { rowId: "A", assetClass: "stock", reportedForm: "1099-B", basisReported: true, term: "short", box: "A", part: "I" },
      { rowId: "B", assetClass: "stock", reportedForm: "1099-B", basisReported: false, term: "short", box: "B", part: "I" },
      { rowId: "C", assetClass: "stock", reportedForm: "none", basisReported: false, term: "short", box: "C", part: "I" },
      { rowId: "D", assetClass: "stock", reportedForm: "1099-B", basisReported: true, term: "long", box: "D", part: "II" },
      { rowId: "E", assetClass: "stock", reportedForm: "1099-B", basisReported: false, term: "long", box: "E", part: "II" },
      { rowId: "F", assetClass: "stock", reportedForm: "none", basisReported: false, term: "long", box: "F", part: "II" },
      { rowId: "G", assetClass: "digital_asset", reportedForm: "1099-DA", basisReported: true, term: "short", box: "G", part: "I" },
      { rowId: "H", assetClass: "digital_asset", reportedForm: "1099-DA", basisReported: false, term: "short", box: "H", part: "I" },
      { rowId: "I", assetClass: "digital_asset", reportedForm: "none", basisReported: false, term: "short", box: "I", part: "I" },
      { rowId: "J", assetClass: "digital_asset", reportedForm: "1099-DA", basisReported: true, term: "long", box: "J", part: "II" },
      { rowId: "K", assetClass: "digital_asset", reportedForm: "1099-DA", basisReported: false, term: "long", box: "K", part: "II" },
      { rowId: "L", assetClass: "digital_asset", reportedForm: "none", basisReported: false, term: "long", box: "L", part: "II" },
    ];

    // Only the fields that choose a box go onto the row handed in — the asset, the form
    // that reported it (and the broker's own flag for that form), whether the basis went
    // to the IRS, and the holding period. No box is stated on the way in, so the one that
    // comes back is the classifier's own.
    const inputs = CASES.map((spec) => row({
      rowId: spec.rowId,
      assetClass: spec.assetClass,
      reportedForm: spec.reportedForm,
      brokerReported: spec.reportedForm !== "none",
      basisReported: spec.basisReported,
      term: spec.term,
    }));
    const result = classify8949(inputs);
    assert.equal(result.rows.length, 12, "twelve rows in, twelve rows out");

    // The rows come back in form order: the box letter, A to L.
    assert.deepEqual(
      result.rows.map((out) => out.box),
      ["A", "B", "C", "D", "E", "F", "G", "H", "I", "J", "K", "L"],
    );
    // Part I holds the short-term boxes A, B, C, G, H, I; part II the long-term ones.
    assert.deepEqual(
      result.rows.map((out) => out.part),
      ["I", "I", "I", "II", "II", "II", "I", "I", "I", "II", "II", "II"],
    );

    for (let index = 0; index < CASES.length; index++) {
      const spec = CASES[index];
      const out = result.rows[index];
      const label = `${spec.assetClass} on ${spec.reportedForm} basisReported=${spec.basisReported} ${spec.term}`;
      assert.equal(out.box, spec.box, `${label} is box ${spec.box}`);
      assert.equal(out.part, spec.part, `box ${spec.box} sits in part ${spec.part}`);
      // Nothing is missing from any of these rows: 1,000 - 800 = 200 gain, all known.
      assert.equal(out.blocked, false, `box ${spec.box} has every figure it needs`);
    }
    assert.deepEqual(result.blocking, [], "no row blocks the form");

    // A 1099-B that shows a basis but whose box 12 is not checked is box B, not box A:
    // the statement says the basis it shows was not reported to the IRS.
    const unchecked = onlyRow(classify8949([
      row({ rowId: "B12", reportedForm: "1099-B", basisReported: false, basis: 800 }),
    ]).rows);
    assert.equal(unchecked.box, "B", "a 1099-B with box 12 unchecked is box B even with a basis shown");
    assert.equal(unchecked.part, "I", "box B is short-term");
    // 1,000 - 800 = 200 gain, still reported in the row.
    assert.equal(unchecked.gainLoss, 200);
  });

  it("test_codes_alphabetical_and_net_adjustment", () => {
    // Three adjustments: W +300 (a disallowed wash-sale loss), E -20 (selling expenses),
    // B +50 (a basis correction). The codes go in alphabetical order with nothing between
    // them, and column (g) carries their net: 300 - 20 + 50 = 330.
    const input = row({
      rowId: "R-adj",
      adjustments: [
        { code: "W", amount: 300 },
        { code: "E", amount: -20 },
        { code: "B", amount: 50 },
      ],
    });
    const out = onlyRow(classify8949([input]).rows);
    assert.equal(out.codes, "BEW", "the codes are alphabetical, with no separator");
    // 300 - 20 + 50 = 330
    assert.equal(out.adjustment, 330);
    // 1,000 proceeds - 800 basis + 330 adjustment = 530
    assert.equal(out.gainLoss, 530);

    // The row handed in is left exactly as it came in: the classifier works on a copy.
    assert.notEqual(out, input, "the output row is its own object");
    assert.equal("box" in input, false, "no box was written onto the input row");
    assert.equal("codes" in input, false, "no codes were written onto the input row");
    // The input row's own figure, 1,000 - 800 = 200, is unchanged.
    assert.equal(input.gainLoss, 200);
    assert.equal(input.adjustments.length, 3, "the input row's adjustments were not touched");

    // The same code twice is one letter in column (f), and the amounts still add up:
    // 100 + 50 = 150.
    const twice = onlyRow(classify8949([
      row({ rowId: "R-dup", adjustments: [{ code: "W", amount: 100 }, { code: "W", amount: 50 }] }),
    ]).rows);
    assert.equal(twice.codes, "W", "a code that appears twice is listed once");
    // 100 + 50 = 150
    assert.equal(twice.adjustment, 150);
    // 1,000 - 800 + 150 = 350
    assert.equal(twice.gainLoss, 350);

    // No adjustments at all: no codes, a zero adjustment, and the plain gain.
    const plain = onlyRow(classify8949([row({ rowId: "R-plain" })]).rows);
    assert.equal(plain.codes, "", "no adjustments, no codes");
    assert.equal(plain.adjustment, 0, "no adjustments, a zero in column (g)");
    // 1,000 - 800 + 0 = 200
    assert.equal(plain.gainLoss, 200);
  });

  it("test_needs_basis_blocks", () => {
    // A digital-asset row whose units no lot stands behind: no basis, so no figure at all,
    // and the reason the matcher gave. The box is still known — a long holding period and
    // no form make it L — and the gain is not invented.
    const needsBasis = row({
      rowId: "RB",
      assetClass: "digital_asset",
      reportedForm: "none",
      term: "long",
      proceeds: 1500,
      basis: null,
      needsBasis: true,
      gainLoss: null,
      needsReview: ["no lots found for 1 units: basis needed"],
    });

    // A row with no proceeds figure cannot state a gain either, and it is blocked.
    const noProceeds = row({
      rowId: "RP",
      proceeds: null,
      gainLoss: null,
    });

    // A row whose holding period nobody could settle (the X/Y case) has no box and no part
    // of the form to sit in.
    const noTerm = row({
      rowId: "RT",
      term: null,
      reportedForm: "1099-B",
      brokerReported: true,
      basisReported: true,
    });

    // A row with everything known: not blocked at all.
    const whole = row({ rowId: "RC" });

    const result = classify8949([needsBasis, noProceeds, noTerm, whole]);
    const byId = new Map(result.rows.map((out) => [out.rowId, out]));

    const basisRow = byId.get("RB");
    assert.equal(basisRow.blocked, true, "a row with no basis is blocked");
    assert.equal(basisRow.box, "L", "the box is still worked out: a digital asset, no form, long");
    assert.equal(basisRow.part, "II", "box L is long-term");
    // No number is invented where the basis is missing.
    assert.equal(basisRow.gainLoss, null, "no gain is stated without a basis");
    assert.ok(
      basisRow.blockingReasons.includes("no lots found for 1 units: basis needed"),
      `the row keeps the reason it was given: ${JSON.stringify(basisRow.blockingReasons)}`,
    );

    const proceedsRow = byId.get("RP");
    assert.equal(proceedsRow.blocked, true, "a row with no proceeds is blocked");
    assert.equal(proceedsRow.box, "C", "the box is still worked out: stock, no form, short");
    // 1,000 proceeds were never recorded, so no gain can be stated.
    assert.equal(proceedsRow.gainLoss, null, "no gain is stated without proceeds");
    assert.ok(proceedsRow.blockingReasons.length > 0, "the row says what it is waiting for");

    const termRow = byId.get("RT");
    assert.equal(termRow.blocked, true, "a row whose holding period is unknown is blocked");
    assert.equal(termRow.box, null, "an unknown holding period leaves no box");
    assert.equal(termRow.part, null, "an unknown holding period leaves no part of the form");
    assert.ok(termRow.blockingReasons.length > 0, "the row says what it is waiting for");

    assert.equal(byId.get("RC").blocked, false, "a row with every figure is not blocked");

    // The list of what blocks the form names the blocked rows and their reasons, and only
    // those rows.
    assert.equal(result.blocking.length, 3, "three of the four rows block the form");
    assert.deepEqual(
      result.blocking.map((entry) => entry.rowId).sort(),
      ["RB", "RP", "RT"],
      "exactly the blocked rows are listed",
    );
    const basisEntry = result.blocking.find((entry) => entry.rowId === "RB");
    assert.deepEqual(
      basisEntry.reasons,
      ["no lots found for 1 units: basis needed"],
      "the blocking list carries the row's own reason",
    );
  });

  it("test_acquired_column", () => {
    // An inherited lot shows the word the form asks for, not its date of death.
    const inherited = row({
      rowId: "R-inherited",
      acquiredLabel: "INHERITED",
      acquiredAt: "2026-03-01",
      term: "long",
    });
    // An ordinary lot shows the day it was acquired.
    const normal = row({ rowId: "R-normal", acquiredAt: "2025-02-02" });
    // A broker's row may say the units came from several lots.
    const various = row({
      rowId: "R-various",
      acquiredAt: "VARIOUS",
      reportedForm: "1099-B",
      basisReported: true,
      brokerReported: true,
    });
    // A row with no acquisition date at all.
    const undated = row({
      rowId: "R-undated",
      acquiredAt: null,
      assetClass: "digital_asset",
      reportedForm: "none",
    });

    const result = classify8949([inherited, normal, various, undated]);
    const byId = new Map(result.rows.map((out) => [out.rowId, out]));

    assert.equal(byId.get("R-inherited").acquiredColumn, "INHERITED", "an inherited lot's column says so");
    assert.equal(byId.get("R-inherited").box, "F", "inherited stock with no form and a long period is box F");
    assert.equal(byId.get("R-normal").acquiredColumn, "2025-02-02", "an ordinary lot shows its acquisition date");
    assert.equal(byId.get("R-various").acquiredColumn, "VARIOUS", "a broker's several-lot row shows VARIOUS");
    assert.equal(byId.get("R-various").box, "A", "a 1099-B with the basis reported and a short period is box A");
    assert.equal(byId.get("R-undated").acquiredColumn, "VARIOUS", "no acquisition date shown reads VARIOUS");
    assert.equal(byId.get("R-undated").box, "I", "a digital asset with no form and a short period is box I");
  });

  it("test_end_to_end_classify", () => {
    // The household's ledger: a taxable account, and an IRA held by the spouse.
    const built = ledger({
      accounts: [
        acct("T", "taxable", "taxpayer"),
        acct("R", "ira", "spouse"),
      ],
      lots: [
        // 10 ACME at $100 a unit: $1,000 basis, acquired 2024-01-15.
        lot("L-ACME", "T", "ACME", 10, "2024-01-15", 1000),
        // 10 BETA at $200 a unit: $2,000 basis, acquired 2026-05-01.
        lot("L-BETA", "T", "BETA", 10, "2026-05-01", 2000),
        // 5 COINX units for $500, acquired 2024-03-01: $100 a unit.
        lot("L-COIN", "T", "COINX", 5, "2024-03-01", 500, { assetClass: "digital_asset" }),
        // The spouse's IRA buys 10 BETA on 2026-05-25, inside the 30 days after the loss.
        lot("L-IRA", "R", "BETA", 10, "2026-05-25", 1100),
      ],
      dispositions: [
        // Long-term gain: 1,500 proceeds - 1,000 basis = 500 gain, no form.
        sale("S1", "T", "ACME", 10, "2026-06-01", 1500),
        // Short-term loss: 1,000 proceeds - 2,000 basis = -1,000 loss, no form.
        sale("S2", "T", "BETA", 10, "2026-05-20", 1000),
        // A digital sale of 8 units for 1,600 from a 5-unit lot: the 3 units no lot covers
        // are a row of their own with no basis.
        sale("S3", "T", "COINX", 8, "2026-06-10", 1600, { assetClass: "digital_asset", term: "long" }),
        // A broker's own covered row: 1,200 proceeds, 900 basis reported to the IRS.
        sale("S4", "T", "DELTA", 6, "2026-02-10", 1200, {
          reportedForm: "1099-B",
          reportedBasis: 900,
          basisReported: true,
          box: "A",
          term: "short",
        }),
      ],
    });

    const matched = matchDispositions(built, 2026);
    const wash = applyWashSales(matched, built, { year: 2026 });
    const result = classify8949(wash.rows);

    // The BETA loss is washed by the spouse's IRA purchase: the whole 10 units are replaced,
    // so the whole 1,000 loss is disallowed, and the IRA gets no basis for it.
    assert.equal(wash.links.length, 1, "one replacement purchase takes the loss");
    assert.equal(wash.links[0].disallowedAmount, 1000, "the whole loss is disallowed");
    assert.equal(wash.links[0].replacementInRetirement, true, "the replacement sits in a retirement account");

    // Five rows: one per sale, plus the digital sale's second piece.
    assert.equal(result.rows.length, 5, "five rows of the form");
    assert.deepEqual(
      result.rows.map((out) => out.box),
      ["A", "C", "F", "L", "L"],
      "the rows come back in box order",
    );
    assert.deepEqual(
      result.rows.map((out) => out.part),
      ["I", "I", "II", "II", "II"],
      "and each box in its own part of the form",
    );
    const byId = new Map(result.rows.map((out) => [out.rowId, out]));

    // The ACME sale: no form, held long, so box F. 1,500 - 1,000 = 500 gain, no codes.
    const acme = byId.get("S1#1");
    assert.equal(acme.box, "F");
    assert.equal(acme.codes, "");
    assert.equal(acme.adjustment, 0);
    assert.equal(acme.gainLoss, 500);

    // The BETA sale: no form, held short, so box C. The disallowed loss is a positive W of
    // 1,000: 1,000 proceeds - 2,000 basis + 1,000 = 0.
    const beta = byId.get("S2#1");
    assert.equal(beta.box, "C");
    assert.equal(beta.codes, "W");
    assert.equal(beta.adjustment, 1000);
    assert.equal(beta.gainLoss, 0);
    assert.equal(beta.blocked, false, "a washed row is still fileable");

    // The covered piece of the digital sale: no form, held long, so box L. Proceeds are
    // 1,600 x 5/8 = 1,000; basis is the whole 500 for the 5 units: 1,000 - 500 = 500 gain.
    const covered = byId.get("S3#1");
    assert.equal(covered.box, "L");
    assert.equal(covered.codes, "");
    assert.equal(covered.gainLoss, 500);

    // The piece no lot covers: 1,600 x 3/8 = 600 of proceeds, no basis, so no gain, and the
    // row blocks the form. Its box is still known: a digital asset, no form, long.
    const missing = byId.get("S3#2");
    assert.equal(missing.box, "L");
    assert.equal(missing.codes, "");
    assert.equal(missing.adjustment, 0);
    assert.equal(missing.gainLoss, null, "no gain is stated for the units with no basis");
    assert.equal(missing.blocked, true);

    // The broker's covered row: 1,200 - 900 = 300 gain, box A, no codes.
    const broker = byId.get("S4");
    assert.equal(broker.box, "A");
    assert.equal(broker.codes, "");
    assert.equal(broker.adjustment, 0);
    assert.equal(broker.gainLoss, 300);

    // The only row that blocks the form is the digital sale's missing piece.
    assert.equal(result.blocking.length, 1, "one row blocks the form");
    assert.equal(result.blocking[0].rowId, "S3#2");
    assert.deepEqual(
      result.blocking[0].reasons,
      ["no lots found for 3 units: basis needed"],
      "the blocking list carries the reason the matcher gave: 8 units - 5 covered = 3",
    );
  });
});