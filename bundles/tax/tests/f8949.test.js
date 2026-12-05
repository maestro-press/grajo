#!/usr/bin/env node

/**
 * Crow Tax — one year of the ledger on Form 8949, and the Schedule D lines it feeds.
 *
 * The form reads the year's rows the matcher, the wash pass and the classifier hand back and
 * puts them on the pages of the boxes they belong in: one box to a page, at most the rows a
 * printed page holds, page numbers starting again at 1 for every box, and a page's totals the
 * sum of the rows on it. Two exceptions shorten the work: Exception 1 leaves a covered row
 * with nothing to adjust off the pages and onto Schedule D line 1a or 8a, and Exception 2
 * puts one line per broker on the page with the detail on an attached statement.
 *
 * The Schedule D lines are the boxes added up: 1a the short Exception-1 rows, 1b the boxes A
 * and G, 2 the boxes B and H, 3 the boxes C and I, and 8a, 8b, 9 and 10 the same way on the
 * long side. The mapper places those lines on the form and adds the summary lines a net gain
 * or a loss turns on (17, 18, 19, 20, 22) beside the carryover lines 6 and 14.
 *
 * A year with a row nobody can settle produces no figures at all: the builder refuses before
 * any total is worked out, naming the row and the plain reason it cannot be filed.
 *
 * Every value here is synthetic, and every expected number has its arithmetic in the comment
 * above it.
 *
 * Run: node --test tests/f8949.test.js
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  FORM_8949_ROWS_PER_PAGE,
  buildForm8949,
  ledgerHasRowsForYear,
} from "../engine/forms/f8949.js";
import { mapScheduleD } from "../engine/forms/scheduleD.js";
import { digitalAssetAnswer, unlistedAccountsStatement } from "../engine/lots/review.js";
import { acct, ledger, lot, sale } from "./helpers/lots-builders.js";

/** The four money columns of the form, in the order the form prints them. */
const FIGURE_KEYS = Object.freeze(["d", "e", "g", "h"]);

/** The four money columns of a line, a page total or an Exception-1 group. */
function assertFigures(actual, expected, label) {
  assert.ok(actual !== null && typeof actual === "object", `${label} was produced`);
  for (const key of FIGURE_KEYS) {
    assert.equal(actual[key], expected[key], `${label} column (${key})`);
  }
}

/** The four money columns of a list of rows, added up. */
function sumRows(rows) {
  const totals = { d: 0, e: 0, g: 0, h: 0 };
  for (const row of rows) for (const key of FIGURE_KEYS) totals[key] += row[key];
  return totals;
}

/** Every row on the pages, in page order. */
function pageRows(result) {
  return result.pages.flatMap((page) => page.rows);
}

/** The one row with this row id, wherever the pages put it. */
function formRowById(result, rowId) {
  const mine = pageRows(result).filter((row) => row.rowId === rowId);
  assert.equal(mine.length, 1, `${rowId} sits on exactly one page`);
  return mine[0];
}

/** Every row of every page of one box, in page order. */
function rowsOfBox(result, box) {
  return result.pages.filter((page) => page.box === box).flatMap((page) => page.rows);
}

/**
 * The one scenario every page, total and line of this file is read against: a taxable
 * account at a broker, eight sales of 2026, each from its own asset so no replacement
 * purchase of one can reach another. Every figure below is the form's own arithmetic,
 * (d) - (e) + (g) = (h).
 */
function baseLedger() {
  return ledger({
    accounts: [acct("BRK", "taxable", "taxpayer", { custodian: "Acme Brokerage" })],
    lots: [
      lot("L1", "BRK", "ACME", 10, "2026-02-01", 1000),
      lot("L2", "BRK", "ACME2", 10, "2026-02-10", 700),
      lot("L4", "BRK", "ACME4", 10, "2024-01-10", 2000),
      lot("L5", "BRK", "ACME5", 10, "2023-03-01", 600),
      lot("L6", "BRK", "ACME6", 10, "2026-03-01", 400),
      lot("LB1", "BRK", "BTC", 10, "2026-01-15", 3000, { assetClass: "digital_asset" }),
      lot("LB2", "BRK", "BTC2", 10, "2023-01-01", 1000, { assetClass: "digital_asset" }),
    ],
    dispositions: [
      // S1: a covered short sale, straight off the broker's form. 1,300 - 1,000 = 300.
      sale("S1", "BRK", "ACME", 10, "2026-05-01", 1300, {
        assetClass: "stock",
        reportedForm: "1099-B",
        box: "A",
        reportedBasis: 1000,
        basisReported: true,
        acquiredAt: "2026-02-01",
        matchedLots: [{ lotId: "L1", units: 10 }],
      }),
      // S2: the same box with the broker's own selling cost on it. 800 - 700 - 5 = 95.
      sale("S2", "BRK", "ACME2", 10, "2026-05-10", 800, {
        assetClass: "stock",
        reportedForm: "1099-B",
        box: "A",
        reportedBasis: 700,
        basisReported: true,
        acquiredAt: "2026-02-10",
        matchedLots: [{ lotId: "L2", units: 10 }],
        adjustments: [{ code: "E", amount: -5 }],
      }),
      // S3: the basis shown on the form but not reported to the IRS: box B. 450 - 500 = -50.
      sale("S3", "BRK", "ACME3", 10, "2026-06-01", 450, {
        assetClass: "stock",
        reportedForm: "1099-B",
        box: "B",
        reportedBasis: 500,
        basisReported: false,
      }),
      // S4: long-term, covered: box D. 1,500 - 2,000 = -500.
      sale("S4", "BRK", "ACME4", 10, "2026-06-15", 1500, {
        assetClass: "stock",
        reportedForm: "1099-B",
        box: "D",
        reportedBasis: 2000,
        basisReported: true,
        acquiredAt: "2024-01-10",
        matchedLots: [{ lotId: "L4", units: 10 }],
      }),
      // S5: long-term, not reported: box E. 900 - 600 = 300.
      sale("S5", "BRK", "ACME5", 10, "2026-07-01", 900, {
        assetClass: "stock",
        reportedForm: "1099-B",
        box: "E",
        reportedBasis: 600,
        basisReported: false,
        acquiredAt: "2023-03-01",
      }),
      // S6: no form at all, short: box C. 460 - 400 = 60.
      sale("S6", "BRK", "ACME6", 10, "2026-04-01", 460, { assetClass: "stock" }),
      // S7: a digital asset with no form, short: box I. 3,500 - 3,000 = 500.
      sale("S7", "BRK", "BTC", 10, "2026-07-01", 3500, { assetClass: "digital_asset" }),
      // S8: a digital asset with no form, long: box L. 2,000 - 1,000 = 1,000.
      sale("S8", "BRK", "BTC2", 10, "2026-08-01", 2000, { assetClass: "digital_asset" }),
    ],
  });
}

describe("Crow Tax — Form 8949 and Schedule D from the ledger", () => {
  it("test_exception1_totals_on_1a_8a", () => {
    const result = buildForm8949(baseLedger(), 2026);

    // Line 1a is the covered short row with nothing to adjust: S1 alone. 1,300 in, 1,000 of
    // basis, no adjustment, 1,300 - 1,000 = 300.
    assertFigures(result.scheduleDLines["1a"], { d: 1300, e: 1000, g: 0, h: 300 }, "line 1a");
    assert.equal(result.exception1.short.count, 1, "one short row sits on line 1a");
    assert.deepEqual(result.exception1.short.rowIds, ["S1"]);

    // Line 1b is boxes A and G with the Exception-1 row taken off: S2 alone. 800 in, 700 of
    // basis and the broker's own -5 selling cost: 800 - 700 - 5 = 95.
    assertFigures(result.scheduleDLines["1b"], { d: 800, e: 700, g: -5, h: 95 }, "line 1b");

    // Line 2 is boxes B and H: S3, 450 in and 500 of basis, 450 - 500 = -50.
    assertFigures(result.scheduleDLines["2"], { d: 450, e: 500, g: 0, h: -50 }, "line 2");

    // Line 3 is boxes C and I: S6 (460 - 400 = 60) and S7 (3,500 - 3,000 = 500) —
    // 460 + 3,500 = 3,960 in, 400 + 3,000 = 3,400 of basis, 60 + 500 = 560 of gain.
    assertFigures(result.scheduleDLines["3"], { d: 3960, e: 3400, g: 0, h: 560 }, "line 3");

    // Line 8a is the covered long row with nothing to adjust: S4. 1,500 in, 2,000 of basis,
    // 1,500 - 2,000 = -500.
    assertFigures(result.scheduleDLines["8a"], { d: 1500, e: 2000, g: 0, h: -500 }, "line 8a");
    assert.equal(result.exception1.long.count, 1, "one long row sits on line 8a");
    assert.deepEqual(result.exception1.long.rowIds, ["S4"]);

    // S4 was the only box D row, so line 8b has nothing left: 0 in, 0 of basis, 0 of gain.
    assertFigures(result.scheduleDLines["8b"], { d: 0, e: 0, g: 0, h: 0 }, "line 8b");

    // Line 9 is boxes E and K: S5, 900 in and 600 of basis, 900 - 600 = 300.
    assertFigures(result.scheduleDLines["9"], { d: 900, e: 600, g: 0, h: 300 }, "line 9");

    // Line 10 is boxes F and L: S8 alone. 2,000 in, 1,000 of basis, 2,000 - 1,000 = 1,000.
    assertFigures(result.scheduleDLines["10"], { d: 2000, e: 1000, g: 0, h: 1000 }, "line 10");

    // Net short-term: 300 (1a) + 95 (1b) - 50 (2) + 560 (3) = 905.
    assert.equal(result.shortTermNet, 905, "net short-term gain");
    // Net long-term: -500 (8a) + 0 (8b) + 300 (9) + 1,000 (10) = 800.
    assert.equal(result.longTermNet, 800, "net long-term gain");

    // The Exception-1 rows are on no page at all: the pages carry S2, S3, S5, S6, S7 and S8.
    // The broker's own rows are named by their sale id, and the rows worked out from a lot —
    // S6, S7 and S8, which have no form at all — by the sale id and their place on it.
    assert.deepEqual(
      pageRows(result).map((row) => row.rowId).sort(),
      ["S2", "S3", "S5", "S6#1", "S7#1", "S8#1"],
    );
    // Box A is one row covered by a page — S2 — so S1 is not in the box's totals either.
    assert.equal(result.boxTotals.A?.count, 1, "box A holds S2 and not S1");
    assertFigures(result.boxTotals.A, { d: 800, e: 700, g: -5, h: 95 }, "box A totals");
    // Nothing went onto an attached statement.
    assert.deepEqual(result.statement.attachment, []);

    // With Exception 1 turned off every covered row is on a page and 1a and 8a are empty.
    const plain = buildForm8949(baseLedger(), 2026, { exception1: false });
    assertFigures(plain.scheduleDLines["1a"], { d: 0, e: 0, g: 0, h: 0 }, "line 1a, Exception 1 off");
    assertFigures(plain.scheduleDLines["8a"], { d: 0, e: 0, g: 0, h: 0 }, "line 8a, Exception 1 off");
    assert.equal(plain.exception1.short.count, 0, "no short Exception-1 row");
    assert.equal(plain.exception1.long.count, 0, "no long Exception-1 row");
    assertFigures(plain.exception1.short, { d: 0, e: 0, g: 0, h: 0 }, "Exception 1 short off");
    assertFigures(plain.exception1.long, { d: 0, e: 0, g: 0, h: 0 }, "Exception 1 long off");

    // Line 1b is then S1 and S2 both: 1,300 + 800 = 2,100 in, 1,000 + 700 = 1,700 of basis,
    // the -5 of selling cost, 300 + 95 = 395 of gain.
    assertFigures(plain.scheduleDLines["1b"], { d: 2100, e: 1700, g: -5, h: 395 }, "line 1b, Exception 1 off");
    // Line 8b is then box D: S4, 1,500 in and 2,000 of basis, -500.
    assertFigures(plain.scheduleDLines["8b"], { d: 1500, e: 2000, g: 0, h: -500 }, "line 8b, Exception 1 off");
    // The nets come out the same: 905 short-term and 800 long-term.
    assert.equal(plain.shortTermNet, 905, "the short-term net does not move");
    assert.equal(plain.longTermNet, 800, "the long-term net does not move");
    // Eight rows, each on a page.
    assert.equal(pageRows(plain).length, 8, "every row of the year is on a page");

    // Exception 1 reaches a 1099-DA row with the basis reported — box G short, box J long —
    // and leaves a collectible on its page.
    const daBook = ledger({
      accounts: [acct("BRK", "taxable", "taxpayer", { custodian: "Acme Brokerage" })],
      dispositions: [
        // DA1: box G, 2,500 in and 2,000 of basis: 2,500 - 2,000 = 500.
        sale("DA1", "BRK", "DAONE", 1, "2026-05-01", 2500, {
          assetClass: "digital_asset",
          reportedForm: "1099-DA",
          box: "G",
          reportedBasis: 2000,
          basisReported: true,
          acquiredAt: "2026-02-01",
        }),
        // DA2: box J, 2,000 in and 3,000 of basis: 2,000 - 3,000 = -1,000.
        sale("DA2", "BRK", "DATWO", 1, "2026-05-02", 2000, {
          assetClass: "digital_asset",
          reportedForm: "1099-DA",
          box: "J",
          reportedBasis: 3000,
          basisReported: true,
          acquiredAt: "2024-02-01",
        }),
        // COLL: a box A row carrying the collectibles code, 900 in and 800 of basis:
        // 900 - 800 + 0 = 100. A code in column (f) keeps it off Exception 1.
        sale("COLL", "BRK", "COINY", 1, "2026-05-03", 900, {
          assetClass: "stock",
          reportedForm: "1099-B",
          box: "A",
          reportedBasis: 800,
          basisReported: true,
          acquiredAt: "2026-01-02",
          adjustments: [{ code: "C", amount: 0 }],
        }),
      ],
    });
    const da = buildForm8949(daBook, 2026);
    assertFigures(da.exception1.short, { d: 2500, e: 2000, g: 0, h: 500 }, "a box G row on line 1a");
    assert.deepEqual(da.exception1.short.rowIds, ["DA1"]);
    assertFigures(da.scheduleDLines["1a"], { d: 2500, e: 2000, g: 0, h: 500 }, "line 1a of the 1099-DA year");
    assertFigures(da.exception1.long, { d: 2000, e: 3000, g: 0, h: -1000 }, "a box J row on line 8a");
    assert.deepEqual(da.exception1.long.rowIds, ["DA2"]);
    assertFigures(da.scheduleDLines["8a"], { d: 2000, e: 3000, g: 0, h: -1000 }, "line 8a of the 1099-DA year");
    // The collectible is on the box A page, with its code in column (f).
    assert.deepEqual(rowsOfBox(da, "A").map((row) => row.rowId), ["COLL"]);
    const collectible = formRowById(da, "COLL");
    assert.equal(collectible.f, "C", "the collectibles code stays in column (f)");
    // 900 - 800 + 0 = 100.
    assert.equal(collectible.h, 100);
    // No G or J page was made: both 1099-DA rows are on Schedule D.
    assert.equal(da.pages.filter((page) => page.box === "G" || page.box === "J").length, 0);
  });

  it("test_8949_pages_per_box", () => {
    const rowsPerPage = FORM_8949_ROWS_PER_PAGE;
    const coveredCount = 2 * rowsPerPage + 3;
    const uncoveredCount = 3;

    const covered = [];
    for (let i = 1; i <= coveredCount; i++) {
      const tag = String(i).padStart(2, "0");
      // A 1099-B row with the basis shown and not reported to the IRS: box B, short-term.
      // 1,000 + i in and 900 of basis is 100 + i of gain.
      covered.push(sale(`B${tag}`, "BRK", `AST${tag}`, 1, "2026-05-01", 1000 + i, {
        assetClass: "stock",
        reportedForm: "1099-B",
        box: "B",
        reportedBasis: 900,
        basisReported: false,
      }));
    }

    const uncoveredLots = [];
    const uncovered = [];
    for (let i = 1; i <= uncoveredCount; i++) {
      const tag = String(i).padStart(2, "0");
      // Bought 2026-01-05 for 100 and sold 2026-04-01 for 100 + 5i on no form at all:
      // 5i of short-term gain in box C.
      uncoveredLots.push(lot(`LC${tag}`, "BRK", `CASH${tag}`, 1, "2026-01-05", 100));
      uncovered.push(sale(`C${tag}`, "BRK", `CASH${tag}`, 1, "2026-04-01", 100 + 5 * i, {
        assetClass: "stock",
      }));
    }

    const book = ledger({
      accounts: [acct("BRK", "taxable", "taxpayer")],
      lots: uncoveredLots,
      dispositions: [...covered, ...uncovered],
    });
    const result = buildForm8949(book, 2026);

    // Box B fills page after page: pages of rowsPerPage, rowsPerPage and 3 rows.
    const coveredPages = result.pages.filter((page) => page.box === "B");
    assert.equal(coveredPages.length, 3, "three pages of box B");
    assert.deepEqual(
      coveredPages.map((page) => page.rows.length),
      [rowsPerPage, rowsPerPage, 3],
      "a full page, a full page and the rest",
    );
    assert.deepEqual(coveredPages.map((page) => page.page), [1, 2, 3], "page numbers run 1, 2, 3");
    assert.deepEqual(coveredPages.map((page) => page.pageCount), [3, 3, 3], "every page knows there are three");
    assert.deepEqual(coveredPages.map((page) => page.part), ["I", "I", "I"], "box B sits in Part I");

    // A page's totals are the rows on it, column by column.
    for (const page of result.pages) {
      assertFigures(page.totals, sumRows(page.rows), `totals of page ${page.box} ${page.page}`);
    }

    // No page mixes two boxes: the box B pages hold each box B row once and nothing else,
    // and the box C pages hold each box C row once and nothing else.
    assert.deepEqual(
      rowsOfBox(result, "B").map((row) => row.rowId).sort(),
      covered.map((record) => record.id).sort(),
      "the box B pages hold the box B rows and no others",
    );
    // The box C rows have no form behind them, so each is named by its sale id and its place
    // on the sale: one lot bought, one row, `<saleId>#1`.
    assert.deepEqual(
      rowsOfBox(result, "C").map((row) => row.rowId).sort(),
      uncovered.map((record) => `${record.id}#1`).sort(),
      "the box C pages hold the box C rows and no others",
    );

    // Box C is small enough for one page, and its pages are numbered from 1 on their own.
    const uncoveredPages = result.pages.filter((page) => page.box === "C");
    assert.equal(uncoveredPages.length, 1, "one page of box C");
    assert.equal(uncoveredPages[0].rows.length, uncoveredCount, "the three box C rows are on it");
    assert.equal(uncoveredPages[0].page, 1, "box C starts its own page count at 1");
    assert.equal(uncoveredPages[0].pageCount, 1, "one page of box C in all");

    // The pages come in the form's own order, box A to box L: box B before box C.
    assert.deepEqual(result.pages.map((page) => page.box), ["B", "B", "B", "C"]);

    // 100 + i of gain over the box B rows: (1,000 + 1 ... 1,000 + 25) = 25,325 in against
    // 25 × 900 = 22,500 of basis = 2,825 of gain.
    assert.equal(result.boxTotals.B?.count, coveredCount, "every box B row is counted");
    assertFigures(result.boxTotals.B, { d: 25325, e: 22500, g: 0, h: 2825 }, "box B totals");
  });

  it("test_scheduleD_ties_to_8949", () => {
    const result = buildForm8949(baseLedger(), 2026);

    // Column (h) over every page is 95 - 50 + 60 + 500 + 300 + 1,000 = 1,905, and the
    // Exception-1 rows are 300 - 500 = -200: together 1,705, which is the short-term net of
    // 905 plus the long-term net of 800.
    const pageH = result.pages.reduce((sum, page) => sum + page.totals.h, 0);
    const exceptionH = result.exception1.short.h + result.exception1.long.h;
    assert.equal(pageH, 1905, "column (h) over every page");
    assert.equal(exceptionH, -200, "column (h) over the Exception-1 rows");
    assert.equal(pageH + exceptionH, result.shortTermNet + result.longTermNet, "the pages and the nets agree");
    assert.equal(result.shortTermNet + result.longTermNet, 1705, "905 + 800");

    // Each Schedule D line is the sum of the boxes the line map names for it: 1a the short
    // Exception-1 rows, 1b the boxes A and G, 2 the boxes B and H, 3 the boxes C and I, 8a
    // the long Exception-1 rows, 8b the boxes D and J, 9 the boxes E and K, 10 the boxes F
    // and L.
    const LINE_BOXES = [
      { line: "1a", exception: "short" },
      { line: "1b", boxes: ["A", "G"] },
      { line: "2", boxes: ["B", "H"] },
      { line: "3", boxes: ["C", "I"] },
      { line: "8a", exception: "long" },
      { line: "8b", boxes: ["D", "J"] },
      { line: "9", boxes: ["E", "K"] },
      { line: "10", boxes: ["F", "L"] },
    ];
    for (const { line, boxes, exception } of LINE_BOXES) {
      const summed = { d: 0, e: 0, g: 0, h: 0 };
      if (exception) {
        for (const key of FIGURE_KEYS) summed[key] = result.exception1[exception][key];
      }
      for (const box of boxes ?? []) {
        const totals = result.boxTotals[box];
        if (!totals) continue;
        for (const key of FIGURE_KEYS) summed[key] += totals[key];
      }
      assertFigures(result.scheduleDLines[line], summed, `line ${line}`);
    }

    // The nets are the two halves of those lines: 300 + 95 - 50 + 560 = 905 short-term and
    // -500 + 0 + 300 + 1,000 = 800 long-term.
    const shortLines = ["1a", "1b", "2", "3"];
    const longLines = ["8a", "8b", "9", "10"];
    assert.equal(
      shortLines.reduce((sum, line) => sum + result.scheduleDLines[line].h, 0),
      result.shortTermNet,
      "the short-term lines add up to the short-term net",
    );
    assert.equal(
      longLines.reduce((sum, line) => sum + result.scheduleDLines[line].h, 0),
      result.longTermNet,
      "the long-term lines add up to the long-term net",
    );

    // The mapper places those lines on the form's own keys.
    const mapped = mapScheduleD(
      { scheduleD: { ledgerLines: result.scheduleDLines }, income: { qualifiedDividends: 0 } },
      {},
    );
    assert.equal(mapped["1a_proceeds"], 1300, "line 1a in");
    assert.equal(mapped["1a_cost"], 1000, "line 1a basis");
    assert.equal(mapped["1a_gain"], 300, "line 1a gain");
    assert.equal(mapped["1b_proceeds"], 800, "line 1b in");
    assert.equal(mapped["1b_cost"], 700, "line 1b basis");
    assert.equal(mapped["1b_adjustment"], -5, "line 1b adjustment");
    assert.equal(mapped["1b_gain"], 95, "line 1b gain");
    assert.equal(mapped["2_gain"], -50, "line 2 gain");
    assert.equal(mapped["3_gain"], 560, "line 3 gain");
    assert.equal(mapped["8a_gain"], -500, "line 8a gain");
    assert.equal(mapped["8b_gain"], 0, "line 8b gain");
    assert.equal(mapped["9_proceeds"], 900, "line 9 in");
    assert.equal(mapped["10_proceeds"], 2000, "line 10 in");
    assert.equal(mapped["10_gain"], 1000, "line 10 gain");

    // A return with no ledger is mapped from its own transaction list: 500 in against 200 of
    // basis is 300 of short-term gain on line 1a.
    const withoutLedger = mapScheduleD({ scheduleD: {}, income: {} }, {
      capitalGains: [{ description: "OLD", proceeds: 500, costBasis: 200, isLongTerm: false }],
    });
    assert.equal(withoutLedger["1a_proceeds"], 500, "line 1a from the transaction list");
    assert.equal(withoutLedger["1a_gain"], 300, "line 1a gain from the transaction list");
  });

  it("test_carryover_lines", () => {
    // Carryovers of 1,200 short-term and 300 long-term, shown in parentheses as -1,200 and
    // -300, with the nets and the line 16 total carried through as given.
    const carried = mapScheduleD({
      scheduleD: {
        line6: -1200,
        line7: 905,
        line13: 0,
        line14: -300,
        line15: 800,
        line16: 1705,
        line21: 0,
      },
      income: { qualifiedDividends: 0 },
    }, {});
    assert.equal(carried["6"], -1200, "line 6 is the short-term carryover, in parentheses");
    assert.equal(carried["14"], -300, "line 14 is the long-term carryover, in parentheses");
    assert.equal(carried["7"], 905, "line 7 passes through");
    assert.equal(carried["15"], 800, "line 15 passes through");
    assert.equal(carried["16"], 1705, "line 16 passes through");
    assert.equal(carried["21"], 0, "line 21 passes through");

    // Lines 15 and 16 are both gains, so 17 asks yes; neither the 28% worksheet nor the
    // unrecaptured section 1250 worksheet is used (18 and 19 are zero), so 20 answers yes
    // and 22 is left blank.
    assert.equal(carried["17"], "Yes", "both lines 15 and 16 are gains");
    assert.equal(carried["18"], 0, "no 28% rate gain worksheet amount");
    assert.equal(carried["19"], 0, "no unrecaptured section 1250 amount");
    assert.equal(carried["20"], "Yes", "the qualified dividends and capital gain worksheet applies");
    assert.equal(carried["22"], "", "line 22 is blank when line 17 is yes");

    // Line 15 is a 400 loss while line 16 is a 505 gain, so 17 answers no; with 1,200 of
    // qualified dividends line 22 answers yes, and 20 is left blank.
    const longLoss = mapScheduleD({
      scheduleD: { line6: 0, line7: 905, line13: 0, line14: 0, line15: -400, line16: 505, line21: 0 },
      income: { qualifiedDividends: 1200 },
    }, {});
    assert.equal(longLoss["17"], "No", "line 15 is not a gain");
    assert.equal(longLoss["20"], "", "the worksheet line is not used when 17 is no");
    assert.equal(longLoss["22"], "Yes", "qualified dividends take the worksheet instead");

    // Line 16 is a 3,000 loss: line 21 carries the 3,000 the year's limit allowed, and with
    // no qualified dividends line 22 answers no.
    const netLoss = mapScheduleD({
      scheduleD: { line6: 0, line7: -2800, line13: 0, line14: 0, line15: -200, line16: -3000, line21: -3000 },
      income: { qualifiedDividends: 0 },
    }, {});
    assert.equal(netLoss["21"], -3000, "line 21 is the loss the limit allowed");
    assert.equal(netLoss["17"], "No", "line 15 is not a gain");
    assert.equal(netLoss["22"], "No", "no qualified dividends to send to the worksheet");
  });

  it("test_blocked_stops_all_output", () => {
    const book = baseLedger();
    // Five units of ZZZ with no lot anywhere behind them: nobody can say what they cost.
    book.dispositions.push(sale("NB1", "BRK", "ZZZ", 5, "2026-09-01", 500, { assetClass: "stock" }));

    let returned = null;
    let thrown = null;
    try {
      returned = buildForm8949(book, 2026);
    } catch (caught) {
      thrown = caught;
    }

    // The form is refused, and nothing was handed back: no page, no total, no line.
    assert.ok(thrown instanceof Error, "the builder refuses the year");
    assert.equal(returned, null, "no figures came back");
    // The refusal names the row and the plain reason it cannot be filed.
    assert.ok(thrown.message.includes("NB1#1"), "the blocked row is named by its id");
    assert.match(thrown.message, /no lots found for 5 units: basis needed/, "the reason is in plain words");
  });

  it("test_digital_asset_needs_review_blocks", () => {
    // A disposal whose asset class nothing records — the sale states none and its lot states
    // none — cannot be placed on the digital-asset question either way.
    const unclassed = ledger({
      accounts: [acct("BRK", "taxable", "taxpayer")],
      lots: [lot("LQ", "BRK", "QQQ", 10, "2026-01-05", 1000, { assetClass: "" })],
      dispositions: [sale("U1", "BRK", "QQQ", 10, "2026-06-01", 1200)],
    });
    assert.equal(
      digitalAssetAnswer(unclassed, 2026).answer,
      "Needs review",
      "a disposal nobody classed is a review, not a no",
    );

    // The builder refuses that year, and the refusal says why in the words the answer gave.
    let thrown = null;
    try {
      buildForm8949(unclassed, 2026);
    } catch (caught) {
      thrown = caught;
    }
    assert.ok(thrown instanceof Error, "the builder refuses a year the digital question cannot answer");
    assert.match(thrown.message, /digital/i, "the refusal names the digital-asset question");

    // A year whose only digital sale is a clear sale of BTC answers yes, on the form as well
    // as in the answer itself.
    const digitalYear = buildForm8949(baseLedger(), 2026);
    assert.equal(digitalYear.digitalAssetAnswer.answer, "Yes", "a BTC sale is a yes");
    assert.ok(
      digitalYear.statement.lines.some((line) => /digital/i.test(line) && /\byes\b/i.test(line)),
      "the statement answers the digital-asset question yes",
    );
    assert.ok(
      !digitalYear.statement.lines.join(" ").includes("Needs review"),
      "a settled year is not left for review",
    );

    // A year of stock sales only, with nothing digital in it, answers no.
    const stockOnly = ledger({
      accounts: [acct("BRK", "taxable", "taxpayer")],
      lots: [lot("LS", "BRK", "SHRX", 10, "2026-01-05", 1000)],
      dispositions: [sale("N1", "BRK", "SHRX", 10, "2026-05-01", 1200, { assetClass: "stock" })],
    });
    const stockYear = buildForm8949(stockOnly, 2026);
    assert.equal(stockYear.digitalAssetAnswer.answer, "No", "stock alone is a no");
    assert.ok(
      stockYear.statement.lines.some((line) => /digital/i.test(line) && /\bno\b/i.test(line)),
      "the statement answers the digital-asset question no",
    );
    assert.ok(
      !stockYear.statement.lines.join(" ").includes("Needs review"),
      "a settled year is not left for review",
    );
  });

  it("test_stale_and_retirement_excluded", () => {
    const book = ledger({
      accounts: [acct("BRK", "taxable", "taxpayer"), acct("IRA", "ira", "taxpayer")],
      lots: [
        lot("LS", "BRK", "OLD", 10, "2025-12-01", 1000),
        lot("LI", "IRA", "RET", 10, "2025-12-01", 1000),
      ],
      dispositions: [
        // A copy of an old form's own row: 1,500 in and 1,000 of basis would be 500 of gain,
        // and none of it is live.
        sale("ST1", "BRK", "OLD", 10, "2026-03-01", 1500, {
          assetClass: "stock",
          stale_source: true,
          reportedForm: "1099-B",
          box: "A",
          reportedBasis: 1000,
          basisReported: true,
          acquiredAt: "2025-12-01",
        }),
        // A sale inside an account nobody is taxed on: 1,500 - 1,000 = 500, in an IRA.
        sale("SI", "IRA", "RET", 10, "2026-04-01", 1500, { assetClass: "stock" }),
      ],
    });

    const result = buildForm8949(book, 2026);
    // No row reaches the form from either sale, so there is no page and no box total.
    assert.deepEqual(result.pages, [], "no pages for a stale row or an IRA sale");
    assert.equal(Object.keys(result.boxTotals ?? {}).length, 0, "no box carries a total");
    assertFigures(result.exception1.short, { d: 0, e: 0, g: 0, h: 0 }, "Exception 1 short");
    assertFigures(result.exception1.long, { d: 0, e: 0, g: 0, h: 0 }, "Exception 1 long");
    for (const line of ["1a", "1b", "2", "3", "8a", "8b", "9", "10"]) {
      assertFigures(result.scheduleDLines[line], { d: 0, e: 0, g: 0, h: 0 }, `line ${line}`);
    }
    assert.equal(result.shortTermNet, 0, "no short-term net");
    assert.equal(result.longTermNet, 0, "no long-term net");

    // The year's only live sale is in an IRA, an account nobody is taxed on, so it is no
    // row of the form either: a year whose sales are all inside retirement accounts has
    // nothing to report.
    assert.equal(result.hasRows, false, "an IRA sale alone is not a row of the form");
    assert.equal(ledgerHasRowsForYear(book, 2026), false, "the year's only live sale is in a retirement account");
    // A year with no disposition at all has nothing.
    assert.equal(ledgerHasRowsForYear(book, 2025), false, "no live disposition was made in 2025");
    assert.equal(ledgerHasRowsForYear(ledger({}), 2026), false, "a ledger with no sales has nothing");
    const emptyYear = buildForm8949(book, 2025);
    assert.equal(emptyYear.hasRows, false, "a year with no sale has no rows");
    assert.deepEqual(emptyYear.pages, [], "and no pages");
  });

  it("test_exception2_summary_rows", () => {
    const book = ledger({
      accounts: [
        acct("BRK", "taxable", "taxpayer", { custodian: "Acme Brokerage" }),
        acct("BRK2", "taxable", "taxpayer", { custodian: "Other Broker" }),
      ],
      dispositions: [
        // E1 at Acme: 1,000 in, 700 of basis, nothing to adjust: 1,000 - 700 = 300.
        sale("E1", "BRK", "ACME7", 10, "2026-05-01", 1000, {
          assetClass: "stock",
          reportedForm: "1099-B",
          box: "A",
          reportedBasis: 700,
          basisReported: true,
          acquiredAt: "2026-01-05",
        }),
        // E2 at Acme: 500 in, 400 of basis, the broker's own +100 wash adjustment:
        // 500 - 400 + 100 = 200.
        sale("E2", "BRK", "ACME8", 10, "2026-05-02", 500, {
          assetClass: "stock",
          reportedForm: "1099-B",
          box: "A",
          reportedBasis: 400,
          basisReported: true,
          acquiredAt: "2026-01-06",
          adjustments: [{ code: "W", amount: 100 }],
        }),
        // E3 at Acme: 800 in, 900 of basis, a -50 basis correction: 800 - 900 - 50 = -150.
        sale("E3", "BRK", "ACME9", 10, "2026-05-03", 800, {
          assetClass: "stock",
          reportedForm: "1099-B",
          box: "A",
          reportedBasis: 900,
          basisReported: true,
          acquiredAt: "2026-01-07",
          adjustments: [{ code: "B", amount: -50 }],
        }),
        // E4 at the other broker: 600 in, 610 of basis: 600 - 610 = -10.
        sale("E4", "BRK2", "OTHR1", 10, "2026-05-04", 600, {
          assetClass: "stock",
          reportedForm: "1099-B",
          box: "A",
          reportedBasis: 610,
          basisReported: true,
          acquiredAt: "2026-01-08",
        }),
      ],
    });

    // Exception 1 is off so the covered rows stay on the page and are then summarised.
    const result = buildForm8949(book, 2026, { exception1: false, exception2: true });

    const boxAPages = result.pages.filter((page) => page.box === "A");
    assert.equal(boxAPages.length, 1, "one page of box A");
    assert.equal(boxAPages[0].pageCount, 1, "and only one");
    assert.equal(boxAPages[0].rows.length, 2, "one summary row per broker");
    const summaryOf = (broker) => {
      const mine = boxAPages[0].rows.filter((row) => row.a === `${broker} see attached statement`);
      assert.equal(mine.length, 1, `one summary row for ${broker}`);
      return mine[0];
    };

    // Acme Brokerage's three rows: 1,000 + 500 + 800 = 2,300 in, 700 + 400 + 900 = 2,000 of
    // basis, 0 + 100 - 50 = 50 of adjustment, 300 + 200 - 150 = 350 of gain.
    const acme = summaryOf("Acme Brokerage");
    assert.equal(acme.b, "", "column (b) is blank on a summary row");
    assert.equal(acme.c, "", "column (c) is blank on a summary row");
    // The summary column is M with the group's other codes B and W, every letter in
    // alphabetical order together: BMW.
    assert.equal(acme.f, "BMW", "M and the group's codes B and W, all in alphabetical order");
    assertFigures(acme, { d: 2300, e: 2000, g: 50, h: 350 }, "Acme Brokerage's summary row");

    // Other Broker's one row: 600 in, 610 of basis, nothing to adjust, 600 - 610 = -10.
    const other = summaryOf("Other Broker");
    assert.equal(other.b, "", "column (b) is blank on a summary row");
    assert.equal(other.c, "", "column (c) is blank on a summary row");
    assert.equal(other.f, "M", "M alone when the group carries no other code");
    assertFigures(other, { d: 600, e: 610, g: 0, h: -10 }, "Other Broker's summary row");

    // The box keeps the whole of both groups: 2,300 + 600 = 2,900 in, 2,000 + 610 = 2,610 of
    // basis, 50 + 0 = 50 of adjustment, 350 - 10 = 340 of gain.
    assertFigures(result.boxTotals.A, { d: 2900, e: 2610, g: 50, h: 340 }, "box A totals");

    // The detail sits on the attached statement, one row per transaction, all of it in box A.
    const attachment = result.statement.attachment;
    assert.equal(attachment.length, 4, "four detail rows on the statement");
    for (const row of attachment) assert.equal(row.box, "A", "every attached row says its box");
    assert.deepEqual(
      attachment.map((row) => row.a).sort(),
      ["10 ACME7", "10 ACME8", "10 ACME9", "10 OTHR1"],
      "the attached rows are the transactions the summary rows stand for",
    );
    // The attached rows carry the figures that were added up: 1,000 - 700 = 300 for ACME7.
    const detail = attachment.find((row) => row.a === "10 ACME7");
    assert.ok(detail, "the first row is on the statement");
    assertFigures(detail, { d: 1000, e: 700, g: 0, h: 300 }, "the first attached row");
    assert.equal(
      attachment.reduce((sum, row) => sum + row.h, 0),
      340,
      "the attached rows add up to the box",
    );

    // The statement says where the detail goes and how it travels.
    const said = result.statement.lines.join(" ");
    assert.match(said, /8453/, "the statement says the forms go with Form 8453");
    assert.match(said, /mail/i, "the statement says the forms are mailed in");
  });

  it("test_exception2_summary_codes_order", () => {
    // Three groups of one broker's rows, one in each box, so each summary line's column (f)
    // can be read on its own. Exception 1 is off and Exception 2 is on, so every row is
    // summarised.
    const book = ledger({
      accounts: [acct("BRK", "taxable", "taxpayer", { custodian: "Acme Brokerage" })],
      lots: [lot("LNOFORM", "BRK", "CASHY", 1, "2026-01-05", 100)],
      dispositions: [
        // CB1, box A, code B: 1,000 - 900 - 50 = 50. CE1, box A, code E:
        // 600 - 500 - 5 = 95. The group's codes together are B and E.
        sale("CB1", "BRK", "ACMEB", 10, "2026-05-01", 1000, {
          assetClass: "stock",
          reportedForm: "1099-B",
          box: "A",
          reportedBasis: 900,
          basisReported: true,
          acquiredAt: "2026-01-05",
          adjustments: [{ code: "B", amount: -50 }],
        }),
        sale("CE1", "BRK", "ACMEE", 10, "2026-05-02", 600, {
          assetClass: "stock",
          reportedForm: "1099-B",
          box: "A",
          reportedBasis: 500,
          basisReported: true,
          acquiredAt: "2026-01-06",
          adjustments: [{ code: "E", amount: -5 }],
        }),
        // BB1, box B, code B: 800 - 400 - 20 = 380. BW1, box B, code W:
        // 900 - 300 + 100 = 700. The group's codes together are B and W.
        sale("BB1", "BRK", "ACMEBB", 10, "2026-05-03", 800, {
          assetClass: "stock",
          reportedForm: "1099-B",
          box: "B",
          reportedBasis: 400,
          basisReported: false,
          acquiredAt: "2026-01-07",
          adjustments: [{ code: "B", amount: -20 }],
        }),
        sale("BW1", "BRK", "ACMEBW", 10, "2026-05-04", 900, {
          assetClass: "stock",
          reportedForm: "1099-B",
          box: "B",
          reportedBasis: 300,
          basisReported: false,
          acquiredAt: "2026-01-08",
          adjustments: [{ code: "W", amount: 100 }],
        }),
        // CN1, box C, no code at all: 120 - 100 = 20.
        sale("CN1", "BRK", "CASHY", 1, "2026-05-05", 120, { assetClass: "stock" }),
      ],
    });

    const result = buildForm8949(book, 2026, { exception1: false, exception2: true });
    const summaryOf = (box) => {
      const pages = result.pages.filter((page) => page.box === box);
      assert.equal(pages.length, 1, `one page of box ${box}`);
      assert.equal(pages[0].rows.length, 1, `one summary row in box ${box}`);
      return pages[0].rows[0];
    };

    // M with the other codes of the group, every letter in alphabetical order together:
    // B and E give BEM.
    assert.equal(summaryOf("A").f, "BEM", "M with the codes B and E, alphabetically");
    // B and W give BMW, M sitting between them.
    assert.equal(summaryOf("B").f, "BMW", "M with the codes B and W, alphabetically");
    // No other code at all gives M on its own.
    assert.equal(summaryOf("C").f, "M", "M alone when the group carries no other code");
  });

  it("test_exception2_statement_wording", () => {
    // One box B row, so the page carries a summary line and the statement describes what
    // happens to the detail behind it.
    const book = ledger({
      accounts: [acct("BRK", "taxable", "taxpayer", { custodian: "Acme Brokerage" })],
      dispositions: [
        // 1,000 - 900 = 100, on the page under box B.
        sale("SB1", "BRK", "ACMES", 10, "2026-05-01", 1000, {
          assetClass: "stock",
          reportedForm: "1099-B",
          box: "B",
          reportedBasis: 900,
          basisReported: false,
          acquiredAt: "2026-01-05",
        }),
      ],
    });

    const result = buildForm8949(book, 2026, { exception1: false, exception2: true });
    assert.equal(result.pages.length, 1, "one page of one summary row");
    const said = result.statement.lines.join(" ");

    // The statement says where the transactions are, and how they travel with an
    // electronic return as against a paper one.
    assert.match(said, /e-fil/i, "the statement says what happens when the return is e-filed");
    assert.match(said, /8453/, "the statement names Form 8453");
    assert.match(said, /paper/i, "the statement says what happens on paper");
    // Summary totals in place of the details are still refused in so many words.
    assert.match(said, /Available upon request/i, "the statement quotes the words that are not allowed");
    assert.match(said, /not allowed/i, "the statement says those words are not allowed");
  });

  it("test_column_b_and_codes", () => {
    const book = ledger({
      accounts: [acct("BRK", "taxable", "taxpayer", { custodian: "Acme Brokerage" })],
      lots: [
        // An inherited lot: its basis is the value at the date of death, not what it cost.
        lot("LIN", "BRK", "INH", 10, "2015-06-01", 1000, {
          acquisitionType: "inheritance",
          fmvAtDeath: 1500,
        }),
        lot("LDT", "BRK", "DATED", 10, "2026-02-01", 1000),
      ],
      dispositions: [
        // IN1: 1,800 in against the 1,500 inherited basis: 1,800 - 1,500 = 300.
        sale("IN1", "BRK", "INH", 10, "2026-06-01", 1800, { assetClass: "stock" }),
        // VA1: the broker named several lots and wrote VARIOUS: 1,200 - 1,000 = 200.
        sale("VA1", "BRK", "VARS", 10, "2026-06-02", 1200, {
          assetClass: "stock",
          reportedForm: "1099-B",
          box: "D",
          reportedBasis: 1000,
          basisReported: true,
          acquiredAt: "VARIOUS",
        }),
        // RD1: one real acquisition date, 1,200 - 1,000 = 200.
        sale("RD1", "BRK", "DATED", 10, "2026-06-03", 1200, {
          assetClass: "stock",
          reportedForm: "1099-B",
          box: "A",
          reportedBasis: 1000,
          basisReported: true,
          acquiredAt: "2026-02-01",
          matchedLots: [{ lotId: "LDT", units: 10 }],
        }),
        // WBE: three codes on one row: 100 - 50 - 5 = 45 of adjustment, and
        // 1,000 - 900 + 45 = 145.
        sale("WBE", "BRK", "CODED", 10, "2026-06-04", 1000, {
          assetClass: "stock",
          reportedForm: "1099-B",
          box: "A",
          reportedBasis: 900,
          basisReported: true,
          acquiredAt: "2026-01-05",
          adjustments: [
            { code: "W", amount: 100 },
            { code: "B", amount: -50 },
            { code: "E", amount: -5 },
          ],
        }),
      ],
    });

    const result = buildForm8949(book, 2026, { exception1: false });

    // An inherited holding prints the form's own word in column (b).
    const inherited = formRowById(result, "IN1#1");
    assert.equal(inherited.b, "INHERITED", "column (b) says INHERITED");
    // 1,800 - 1,500 = 300.
    assert.equal(inherited.h, 300, "the inherited basis is the value at the date of death");

    // A broker that held several lots writes VARIOUS, and it is passed through as written.
    assert.equal(formRowById(result, "VA1").b, "VARIOUS", "column (b) says VARIOUS");

    // A real acquisition date is printed MM/DD/YYYY, and so is the sale date.
    const dated = formRowById(result, "RD1");
    assert.equal(dated.b, "02/01/2026", "column (b) is the acquisition date");
    assert.equal(dated.c, "06/03/2026", "column (c) is the sale date");

    // Codes B, E and W in alphabetical order with no separator, and column (g) their net:
    // 100 - 50 - 5 = 45.
    const coded = formRowById(result, "WBE");
    assert.equal(coded.f, "BEW", "column (f) lists the codes alphabetically");
    assert.equal(coded.g, 45, "column (g) is the net of the codes");
    // 1,000 - 900 + 45 = 145.
    assert.equal(coded.h, 145, "column (h) = (d) - (e) + (g)");
  });

  it("test_statement_carries_limits_text", () => {
    const book = baseLedger();
    const result = buildForm8949(book, 2026);
    const said = result.statement.lines.join(" ");

    // What the cross-account check left out: the gift tax on a gift is not added to its
    // basis, and an instrument's substance is outside what a purchase check can answer.
    assert.ok(said.includes("section 1015(d)"), "the statement names the gift-tax basis rule");
    assert.ok(said.includes("substantially identical"), "the statement names the substance limit");
    // The accounts the check looked at are named, and so is everything it did not look at.
    assert.ok(
      result.statement.lines.includes(unlistedAccountsStatement(book)),
      "the statement carries the unlisted-accounts text itself",
    );
    assert.ok(said.includes("Acct BRK"), "the account that was looked at is named");
    assert.match(said, /not on that list/i, "the statement says what was not looked at");
  });
});