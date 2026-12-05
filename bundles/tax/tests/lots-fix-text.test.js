#!/usr/bin/env node

/**
 * Crow Tax — what the engine says when it does not know an asset class, and the plain
 * words that go beside the form.
 *
 * Five things a reader of a return has to be told:
 *   - a sale of an asset whose class nobody recorded is a "Needs review" for the
 *     digital-asset question rather than a "No", while a stated stock sale stays "No", a
 *     stated digital-asset sale stays "Yes" and a Yes elsewhere still wins;
 *   - a loss row whose asset class nobody recorded is not washed by a same-asset purchase
 *     in another account, and asks for review instead, while a stated stock row is washed;
 *   - the list of accounts the cross-account check looked at also says what the check left
 *     out: gift tax paid, options and substantially identical securities;
 *   - a wallet's allocation notes say the books-and-records relief covers standing orders
 *     as well as specific identification, that it matters only for a broker-held wallet,
 *     and that a self-custody wallet's own records decide;
 *   - a form whose rows are all fileable hands its review back, and a blocked row makes
 *     the caller say which row cannot be filed and why.
 *
 * Every value here is synthetic, and every expected number has its arithmetic in the
 * comment above it.
 *
 * Run: node --test tests/lots-fix-text.test.js
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { allocationNotes, digitalAssetAnswer, unlistedAccountsStatement } from "../engine/lots/review.js";
import { matchDispositions } from "../engine/lots/match.js";
import { applyWashSales } from "../engine/lots/wash.js";
import { classify8949 } from "../engine/lots/classify8949.js";
import { acct, ledger, lot, sale } from "./helpers/lots-builders.js";

/** The reasons of an answer as one line, so a test can look for the words in it. */
function reasonsOf(answer) {
  return (Array.isArray(answer?.reasons) ? answer.reasons : []).join(" ");
}

/** The notes of an entry as one line. */
function said(notes) {
  return (Array.isArray(notes) ? notes : []).join(" ");
}

/** One row as the matcher and the wash pass hand it back, for a row built by hand. */
function row(overrides = {}) {
  const rowId = overrides.rowId ?? "R1";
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
    // 1,000 in - 800 of basis = 200 gain.
    gainLoss: 200,
    ...overrides,
    rowId,
  };
}

describe("T2b fix: an unknown asset class, the statement text and blocking", () => {
  it("test_unknown_asset_class_needs_review", () => {
    // A sale of XYZ in the year whose record states no asset class, and no lot of XYZ
    // anywhere in the household: nothing in the ledger says whether the units were a
    // security or a digital asset, so the answer is a review, not a "No".
    const noLotAtAll = ledger({
      accounts: [acct("A", "taxable", "taxpayer")],
      dispositions: [sale("D1", "A", "XYZ", 1, "2026-05-05", 300)],
    });
    const unknown = digitalAssetAnswer(noLotAtAll, 2026);
    assert.equal(unknown.answer, "Needs review", "a sale whose asset class nobody recorded needs review");
    assert.match(reasonsOf(unknown), /asset class/i, "the reason says the asset class is what is not known");
    assert.ok(reasonsOf(unknown).length > 0, "the review carries a plain sentence");

    // The same sale where the household holds lots of other assets only — a stock and a
    // digital asset — and none of XYZ: still nothing says what XYZ is.
    const onlyOtherAssets = ledger({
      accounts: [acct("A", "taxable", "taxpayer")],
      lots: [
        lot("LSTK", "A", "STK", 10, "2025-01-01", 1000),
        lot("LCOIN", "A", "COINY", 2, "2025-01-01", 200, { assetClass: "digital_asset" }),
      ],
      dispositions: [sale("D1", "A", "XYZ", 1, "2026-05-05", 300)],
    });
    const unknownWithOtherLots = digitalAssetAnswer(onlyOtherAssets, 2026);
    assert.equal(
      unknownWithOtherLots.answer,
      "Needs review",
      "lots of other assets do not say what this one is",
    );
    assert.match(
      reasonsOf(unknownWithOtherLots),
      /asset class/i,
      "the reason names the asset class it is waiting for",
    );

    // A sale that states its class as stock, with nothing digital in the ledger: "No".
    const stockSale = ledger({
      accounts: [acct("A", "taxable", "taxpayer")],
      lots: [lot("L1", "A", "STK", 10, "2025-01-01", 1000)],
      dispositions: [sale("D1", "A", "STK", 10, "2026-05-05", 1500, { assetClass: "stock" })],
    });
    assert.equal(digitalAssetAnswer(stockSale, 2026).answer, "No", "a stated stock sale is still a No");

    // A sale that states its class as a digital asset: "Yes", and the reasons say what
    // was sold.
    const digitalSale = ledger({
      accounts: [acct("A", "taxable", "taxpayer")],
      dispositions: [sale("D1", "A", "COINX", 1, "2026-05-05", 300, { assetClass: "digital_asset" })],
    });
    const digital = digitalAssetAnswer(digitalSale, 2026);
    assert.equal(digital.answer, "Yes", "a stated digital-asset sale is still a Yes");
    assert.match(reasonsOf(digital), /coinx|digital/i, "the reasons say which asset it was");

    // An unknown sale beside a digital-asset sale in the same year: the Yes wins, so the
    // return answers the digital-asset question yes.
    const mixed = ledger({
      accounts: [acct("A", "taxable", "taxpayer")],
      dispositions: [
        sale("D1", "A", "XYZ", 1, "2026-05-05", 300),
        sale("D2", "A", "COINX", 1, "2026-06-06", 400, { assetClass: "digital_asset" }),
      ],
    });
    const mixedAnswer = digitalAssetAnswer(mixed, 2026);
    assert.equal(mixedAnswer.answer, "Yes", "one yes settles the question even beside an unknown sale");
    assert.match(reasonsOf(mixedAnswer), /coinx/i, "the yes still names what made it one");
  });

  it("test_wash_unknown_asset_class_needs_review", () => {
    // A broker's 1099-B box A row, ten days before a purchase of the same asset in another
    // account: 4,000 in less the 5,000 basis the broker reported is a 1,000 loss, and the
    // 100 units bought on 2026-06-20 fall inside the window that runs from 2026-05-11 to
    // 2026-07-10. The row states no asset class and no lot stands behind it, so nobody can
    // say whether the same-asset purchase reaches it.
    const book = (assetClass) => ledger({
      accounts: [acct("BRK", "taxable", "taxpayer"), acct("OTHER", "taxable", "taxpayer")],
      lots: [lot("R", "OTHER", "XYZ", 100, "2026-06-20", 4000)],
      dispositions: [sale("B1", "BRK", "XYZ", 100, "2026-06-10", 4000, {
        reportedForm: "1099-B",
        box: "A",
        reportedBasis: 5000,
        acquiredAt: "2026-01-05",
        term: "short",
        ...(assetClass === null ? {} : { assetClass }),
      })],
    });

    // With no asset class anywhere on the row: the row asks for review and keeps its loss,
    // 4,000 - 5,000 = -1,000, with no W of 1,000 added.
    const unknownBook = book(null);
    const unknownRows = matchDispositions(unknownBook, 2026);
    assert.equal(unknownRows.length, 1, "the broker's sale is one row");
    assert.equal(unknownRows[0].assetClass, null, "the row states no asset class");
    const unknownRun = applyWashSales(unknownRows, unknownBook, { year: 2026 });
    const unknownRow = unknownRun.rows.find((out) => out.rowId === "B1");
    assert.ok(unknownRow, "the broker's row comes back");
    const unknownReasons = (unknownRow.needsReview ?? []).join(" ");
    assert.match(unknownReasons, /asset class/i, "the row says the asset class is what is not known");
    assert.deepEqual(
      (unknownRow.adjustments ?? []).filter((adjustment) => String(adjustment?.code) === "W"),
      [],
      "an unknown asset class is not washed",
    );
    // Unchanged: 4,000 - 5,000 = -1,000.
    assert.equal(unknownRow.gainLoss, -1000, "the loss the broker reported stands");

    // The same row stating its class as stock is washed as before: the whole 1,000 is
    // disallowed by the 100 units bought back, 4,000 - 5,000 + 1,000 = 0.
    const stockBook = book("stock");
    const stockRun = applyWashSales(matchDispositions(stockBook, 2026), stockBook, { year: 2026 });
    const stockRow = stockRun.rows.find((out) => out.rowId === "B1");
    assert.ok(stockRow, "the stock row comes back");
    assert.deepEqual(stockRow.adjustments, [{ code: "W", amount: 1000 }], "a stated stock row is washed");
    assert.equal(stockRow.gainLoss, 0, "4,000 - 5,000 + 1,000 = 0");
    assert.doesNotMatch(
      (stockRow.needsReview ?? []).join(" "),
      /asset class/i,
      "a stated stock row is not sent to review for its asset class",
    );
  });

  it("test_unlisted_accounts_statement_limits", () => {
    // A statement about a household with accounts, and one about a household with none:
    // both have to say what the check left out, because neither the gift rule nor the
    // substance of the instrument is something the check looked at.
    const withAccount = unlistedAccountsStatement(ledger({
      accounts: [acct("A", "taxable", "taxpayer")],
    }));
    const empty = unlistedAccountsStatement(ledger());

    for (const [label, statement] of [["with an account", withAccount], ["with none", empty]]) {
      assert.equal(typeof statement, "string", `the statement ${label} is words`);
      assert.match(
        statement,
        /1015\(d\)/i,
        `the statement ${label} says gift tax paid is not added to a gift's basis`,
      );
      assert.match(
        statement,
        /substantially identical/i,
        `the statement ${label} says substantially identical securities were not looked at`,
      );
      assert.match(
        statement,
        /options/i,
        `the statement ${label} says options were not looked at`,
      );
    }
  });

  it("test_allocation_note_relief_wording", () => {
    // One wallet holding a digital asset, once with no allocation recorded and once with
    // one recorded: both notes have to carry the same plain words about the relief.
    const wallet = (extraAccount = {}) => ledger({
      accounts: [acct("W1", "taxable", "taxpayer", extraAccount)],
      lots: [lot("LW1", "W1", "COINW", 2, "2024-01-01", 100, { assetClass: "digital_asset" })],
    });

    const cases = [
      ["no allocation recorded", wallet()],
      ["an allocation recorded", wallet({ revProc202428Method: "specific_unit" })],
    ];

    for (const [label, built] of cases) {
      const entries = allocationNotes(built, 2026);
      assert.equal(entries.length, 1, `one wallet holding a digital asset gives one entry (${label})`);
      const words = said(entries[0].notes);
      assert.match(
        words,
        /standing order/i,
        `the notes say the relief covers standing orders as well as specific identification (${label}): ${words}`,
      );
      assert.match(
        words,
        /broker/i,
        `the notes say the relief matters only for a broker-held wallet (${label}): ${words}`,
      );
      assert.match(
        words,
        /self-custody/i,
        `the notes name a self-custody wallet (${label}): ${words}`,
      );
      assert.match(
        words,
        /own records/i,
        `the notes say the taxpayer's own records decide in a self-custody wallet (${label}): ${words}`,
      );
    }
  });

  it("test_assert_no_blocking", async () => {
    // The refusal comes with the classifier, so it is read inside the test: a missing one
    // fails this test alone and the tests above still run.
    const { assertNoBlocking } = await import("../engine/lots/classify8949.js");
    assert.equal(typeof assertNoBlocking, "function", "the classifier hands back a guard for its blocking list");

    // A clean row from a normal sale: 10 units bought for 800 and sold for 1,000, no form,
    // so 1,000 - 800 = 200 gain, a long holding period and box F.
    const book = ledger({
      accounts: [acct("T", "taxable", "taxpayer")],
      lots: [lot("L1", "T", "ACME", 10, "2025-01-02", 800)],
      dispositions: [sale("S1", "T", "ACME", 10, "2026-06-01", 1000)],
    });
    const clean = classify8949(matchDispositions(book, 2026));
    assert.deepEqual(clean.blocking, [], "the clean sale blocks nothing");
    assert.deepEqual(clean.rows.map((out) => out.blocked), [false], "and its row is fileable");
    assert.equal(
      assertNoBlocking(clean),
      clean,
      "a review with nothing blocking comes back as it was handed in",
    );

    // A row with no basis, and the reason it carries: 2 units of SMPLQ in, no basis to
    // state, so no gain or loss either.
    const noBasis = row({
      rowId: "RB",
      proceeds: 1500,
      basis: null,
      gainLoss: null,
      needsBasis: true,
      needsReview: ["no lots found for 2 units: basis needed"],
    });
    const blocked = classify8949([...clean.rows, noBasis]);
    assert.equal(blocked.blocking.length, 1, "the row with no basis blocks the form");
    assert.equal(blocked.blocking[0].rowId, "RB", "and the blocking list names it");

    assert.throws(
      () => assertNoBlocking(blocked),
      (error) => {
        assert.ok(error instanceof Error, "a blocked review throws an Error");
        assert.match(error.message, /RB/, `the message names the row: ${error.message}`);
        assert.ok(
          error.message.includes("no lots found for 2 units: basis needed"),
          `the message names the first reason: ${error.message}`,
        );
        return true;
      },
      "a blocked row is refused by name and reason",
    );

    // A blocking list handed in on its own is refused the same way.
    assert.throws(
      () => assertNoBlocking({ blocking: [{ rowId: "X", reasons: ["why"] }] }),
      (error) => {
        assert.ok(error instanceof Error, "a blocking list on its own throws an Error");
        assert.match(error.message, /X/, `the message names the row: ${error.message}`);
        assert.ok(error.message.includes("why"), `the message names the first reason: ${error.message}`);
        return true;
      },
      "a bare blocking list is refused by name and reason",
    );
  });
});