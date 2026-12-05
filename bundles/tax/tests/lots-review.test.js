#!/usr/bin/env node

/**
 * Crow Tax — the plain-answer statements that go with a year's 8949 rows
 * (engine/lots/review.js).
 *
 * Four things a person has to be told, in words, next to the rows:
 *   - which accounts the cross-account wash-sale check looked at, and that purchases
 *     anywhere else were not looked at — including the closed accounts, which still hold
 *     the household's history, and the answer for a household with nothing recorded;
 *   - the answer to the digital-asset question on the return, and which sale, reward or
 *     lot made it a yes — a cash buy, a move between the household's own accounts and
 *     holding are not a yes, and neither is a sale in another year or a stale copy of an
 *     old form's row;
 *   - the qualified dividends whose holding period inside the 121-day window around the
 *     ex-dividend date was too short, and what was flagged on each;
 *   - the per-wallet digital-asset allocation: whether a Rev. Proc. 2024-28 allocation is
 *     recorded at all, the method, date and place when it is, and the books-and-records
 *     identification relief a specific or standing-order sale brings into it.
 *
 * Every value here is synthetic, and every expected number has its arithmetic in the
 * comment above it.
 *
 * Run: node --test tests/lots-review.test.js
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  allocationNotes,
  digitalAssetAnswer,
  qualifiedDividendFlags,
  unlistedAccountsStatement,
} from "../engine/lots/review.js";
import { acct, ledger, lot, sale, xfer } from "./helpers/lots-builders.js";

/** A list of notes as one line, so a test can look for the words in it. */
function said(notes) {
  return (Array.isArray(notes) ? notes : []).join(" ");
}

/** One account with a lot in it, and nothing else: a household's plain holding. */
function holding(parts = {}) {
  return ledger({
    accounts: [acct("A", "taxable", "taxpayer")],
    ...parts,
  });
}

describe("Crow Tax — the statements that go with the form", () => {
  it("test_unlisted_accounts_statement", () => {
    // The accounts the cross-account wash-sale check covers: a taxable account and an IRA,
    // and a closed account, which is still part of the household's history.
    const built = ledger({
      accounts: [
        acct("A", "taxable", "taxpayer"),
        acct("IRA1", "ira", "taxpayer", { name: "Acct IRA1" }),
        acct("OLD1", "taxable", "spouse", { name: "Acct Closed", closed: true }),
      ],
    });
    const statement = unlistedAccountsStatement(built);
    assert.equal(typeof statement, "string", "the statement is words");
    assert.ok(statement.length > 0, "the statement is not empty");
    for (const name of ["Acct A", "Acct IRA1", "Acct Closed"]) {
      assert.ok(statement.includes(name), `the statement names ${name}: ${statement}`);
    }
    // It says what was not looked at: a purchase anywhere not on the list.
    assert.match(statement.toLowerCase(), /not checked/, "the statement says what was not checked");

    // A household with nothing recorded: there is no list, and no cross-account check.
    const empty = unlistedAccountsStatement(ledger());
    assert.equal(typeof empty, "string", "the statement for an empty household is words too");
    assert.match(empty.toLowerCase(), /no accounts/, "it says no accounts are listed");
    assert.match(empty.toLowerCase(), /check/, "it says no cross-account check was made");
  });

  it("test_digital_asset_answer", () => {
    /** The answer, checked for its shape: Yes or No, and a list of reasons in words. */
    const answerOf = (built, year = 2026) => {
      const answer = digitalAssetAnswer(built, year);
      assert.ok(answer && typeof answer === "object", "the answer is an object");
      assert.ok(
        answer.answer === "Yes" || answer.answer === "No",
        `the answer is Yes or No, not ${String(answer.answer)}`,
      );
      assert.ok(Array.isArray(answer.reasons), "the reasons are a list");
      for (const reason of answer.reasons) {
        assert.equal(typeof reason, "string", "a reason is words");
        assert.ok(reason.length > 0, "a reason is not empty");
      }
      return answer;
    };
    const reasonsOf = (answer) => answer.reasons.join(" ").toLowerCase();

    /** One wallet holding two units, and one sale out of it on the date given. */
    const digitalSale = ({ type = "sale", stale = false, year = 2026 } = {}) => {
      const disposition = sale("D1", "A", "COINX", 1, `${year}-05-05`, 300, { type, assetClass: "digital_asset" });
      if (stale) disposition.stale_source = true;
      return holding({
        lots: [lot("L1", "A", "COINX", 2, "2025-01-01", 200, { assetClass: "digital_asset" })],
        dispositions: [disposition],
      });
    };

    // A digital asset sold, swapped, spent, used to pay a fee or a stablecoin redeemed in
    // the year is a yes, and the answer says which.
    for (const type of ["sale", "crypto_to_crypto", "spend", "fee_payment", "stablecoin_redemption"]) {
      const answer = answerOf(digitalSale({ type }));
      assert.equal(answer.answer, "Yes", `a ${type} of a digital asset in the year is a yes`);
      assert.match(
        reasonsOf(answer),
        /digital|coinx|sold|sale|swap|spend|fee|stablecoin|dispos/,
        `the answer says what the ${type} was`,
      );
    }

    // Staking, a reward or an airdrop received in the year is a yes.
    for (const kind of ["staking", "reward", "airdrop"]) {
      const answer = answerOf(holding({
        incomeItems: [{ id: "INC1", kind, receivedAt: "2026-04-04", amount: 12.5, accountId: "A", asset: "COINX" }],
      }));
      assert.equal(answer.answer, "Yes", `a ${kind} received in the year is a yes`);
      assert.match(reasonsOf(answer), /staking|reward|airdrop|income/, "the answer says which income it was");
    }

    // A lot that arrived as a reward or an airdrop in the year is a yes as well.
    for (const acquisitionType of ["reward", "airdrop"]) {
      const answer = answerOf(holding({
        lots: [lot("L1", "A", "COINX", 1, "2026-07-07", 100, { assetClass: "digital_asset", acquisitionType })],
      }));
      assert.equal(answer.answer, "Yes", `a ${acquisitionType} lot acquired in the year is a yes`);
      assert.match(reasonsOf(answer), /reward|airdrop|acquired|received|lot/, "the answer says which lot it was");
    }

    // A sale that names no asset class is read as the class of the account's lot for that
    // asset: this lot is a digital asset, so the sale is one too.
    const withoutClass = holding({
      lots: [lot("L1", "A", "COINX", 2, "2025-01-01", 200, { assetClass: "digital_asset" })],
      dispositions: [sale("D1", "A", "COINX", 1, "2026-05-05", 300, { type: "sale" })],
    });
    assert.equal(answerOf(withoutClass).answer, "Yes", "the lot's class answers for a sale that names none");

    // A cash buy of a digital asset in the year, with nothing disposed of: no.
    const boughtOnly = holding({
      lots: [lot("L1", "A", "COINX", 1, "2026-04-04", 300, { assetClass: "digital_asset" })],
    });
    assert.equal(answerOf(boughtOnly).answer, "No", "buying with cash is not receiving or disposing of one");

    // Moving units between the household's own accounts: no.
    const transferred = ledger({
      accounts: [acct("A", "taxable", "taxpayer"), acct("B", "ira", "taxpayer")],
      lots: [lot("L1", "A", "COINX", 2, "2025-01-01", 200, { assetClass: "digital_asset" })],
      transfers: [xfer("X1", "A", "B", "COINX", 2, "2026-04-04")],
    });
    assert.equal(answerOf(transferred).answer, "No", "a self-transfer is not a disposal");

    // Holding only: no.
    const held = holding({
      lots: [lot("L1", "A", "COINX", 2, "2025-01-01", 200, { assetClass: "digital_asset" })],
    });
    assert.equal(answerOf(held).answer, "No", "holding a digital asset is not a yes");

    // A stock sale on its own: no.
    const stockSale = holding({
      lots: [lot("L1", "A", "STK", 10, "2025-01-01", 1000)],
      dispositions: [sale("D1", "A", "STK", 10, "2026-05-05", 1500, { type: "sale", assetClass: "stock" })],
    });
    assert.equal(answerOf(stockSale).answer, "No", "a stock sale is not a digital-asset transaction");

    // A digital sale in another year: no, whichever year is asked about.
    assert.equal(
      answerOf(digitalSale({ year: 2025 }), 2026).answer,
      "No",
      "a sale in a year the return does not cover does not count",
    );
    assert.equal(
      answerOf(digitalSale({ year: 2026 }), 2025).answer,
      "No",
      "the sale has to fall in the year asked about",
    );

    // A stale copy of an old form's row is not a live figure: no.
    assert.equal(
      answerOf(digitalSale({ stale: true })).answer,
      "No",
      "a stale copy of an old form's row is ignored",
    );
  });

  it("test_qd_holding_period_flag", () => {
    /**
     * One qualified dividend and one lot of the asset it was paid on. The ex-dividend date
     * is 2026-03-10, so the 121-day window runs from 2026-01-09 (60 days before) to
     * 2026-05-09 (60 days after), both ends included.
     */
    const dividendLedger = ({
      acquiredAt = "2026-02-01",
      soldOn = null,
      includeExDate = true,
      exDividendDate = "2026-03-10",
      qualified = true,
      kind = "dividend",
      receivedAt = "2026-03-15",
    } = {}) => holding({
      lots: [lot("L1", "A", "DIVQ", 10, acquiredAt, 1000)],
      dispositions: soldOn === null ? [] : [sale("S1", "A", "DIVQ", 10, soldOn, 1200)],
      incomeItems: [{
        id: "INC1",
        kind,
        receivedAt,
        amount: 25,
        accountId: "A",
        asset: "DIVQ",
        qualified,
        ...(includeExDate ? { exDividendDate } : {}),
      }],
    });

    const flagsOf = (built, year = 2026) => {
      const flags = qualifiedDividendFlags(built, year);
      assert.ok(Array.isArray(flags), "the flags are a list");
      return flags;
    };

    // Bought 2026-02-01 and sold 2026-03-20. The day of acquisition is not counted and the
    // day of the sale is: Feb 2-28 is 27 days, Mar 1-20 is 20 days, so 27 + 20 = 47 days
    // held inside the window. 47 is not more than 60, so the dividend is flagged.
    const short = flagsOf(dividendLedger({ soldOn: "2026-03-20" }));
    assert.equal(short.length, 1, "one dividend, one flag");
    assert.equal(short[0].incomeItemId, "INC1", "the flag names the income item");
    assert.equal(short[0].asset, "DIVQ", "the flag names the asset");
    assert.equal(short[0].daysHeld, 47, "47 days inside the window");
    assert.equal(typeof short[0].message, "string", "the flag says why in words");
    assert.ok(short[0].message.length > 0, "the message is not empty");
    assert.match(short[0].message, /47|60/, "the message says which day count it is about");

    // The same lot sold 2026-05-09, the last day of the window: Feb 2-28 is 27 days,
    // Mar 31, Apr 30, May 1-9 is 9, so 27 + 31 + 30 + 9 = 97 days. More than 60, no flag.
    assert.deepEqual(
      flagsOf(dividendLedger({ soldOn: "2026-05-09" })),
      [],
      "97 days is more than 60, so nothing is flagged",
    );

    // Held from 2025-06-01 with no sale at all: the lot is held on every one of the
    // window's 121 days (2026-01-09 to 2026-05-09, both ends included), so no flag.
    assert.deepEqual(
      flagsOf(dividendLedger({ acquiredAt: "2025-06-01" })),
      [],
      "121 days is more than 60, so nothing is flagged",
    );

    // Bought 2026-02-01 and sold 2026-02-20: Feb 2-20 is 19 days, before the ex-dividend
    // date even matters. 19 is not more than 60, so it is flagged.
    const early = flagsOf(dividendLedger({ soldOn: "2026-02-20" }));
    assert.equal(early.length, 1, "19 days is not more than 60, so it is flagged");
    assert.equal(early[0].daysHeld, 19, "19 days inside the window");

    // No ex-dividend date on the income item: the window cannot be worked out, so the
    // flag says the date is needed and states no day count.
    const undated = flagsOf(dividendLedger({ includeExDate: false }));
    assert.equal(undated.length, 1, "a dividend with no ex-dividend date is flagged");
    assert.equal(undated[0].daysHeld, null, "no day count is invented without the date");
    assert.match(undated[0].message.toLowerCase(), /date/, "the message says the date is what is missing");
    assert.match(
      undated[0].message.toLowerCase(),
      /need|record|not known|missing|unknown|required/,
      "the message says the date is needed to check",
    );

    // A dividend that is not qualified, another kind of income, and a qualified dividend
    // received in another year are all left out.
    assert.deepEqual(flagsOf(dividendLedger({ qualified: false })), [], "a non-qualified dividend is not checked");
    assert.deepEqual(flagsOf(dividendLedger({ kind: "interest" })), [], "interest is not a qualified dividend");
    assert.deepEqual(
      flagsOf(dividendLedger({ receivedAt: "2025-03-15" })),
      [],
      "a dividend received in another year is not this year's",
    );
  });

  it("test_allocation_note_per_wallet", () => {
    // Two wallets holding digital assets, and a third account holding only stock. The first
    // wallet records no allocation; the second records a specific-unit allocation, when it
    // was made and where it is written down.
    const built = ledger({
      accounts: [
        acct("W1", "taxable", "taxpayer", { revProc202428Method: "unspecified" }),
        acct("W2", "taxable", "taxpayer", {
          revProc202428Method: "specific_unit",
          allocationDate: "2024-12-20",
          allocationRecordLocation: "binder p.3",
        }),
        acct("S1", "taxable", "taxpayer", { name: "Acct Stock Only" }),
      ],
      lots: [
        lot("LW1", "W1", "COINW", 2, "2024-01-01", 100, { assetClass: "digital_asset" }),
        lot("LW2", "W2", "COINZ", 3, "2024-02-02", 300, { assetClass: "digital_asset" }),
        lot("LS1", "S1", "STK", 10, "2024-03-03", 1000),
      ],
      dispositions: [
        // The first wallet identified its units specifically, twice in the year.
        sale("DW1a", "W1", "COINW", 1, "2026-03-03", 200, { assetClass: "digital_asset", idMethod: "specific" }),
        sale("DW1b", "W1", "COINW", 1, "2026-04-04", 220, { assetClass: "digital_asset", idMethod: "specific" }),
        // The second wallet sold by its standing order.
        sale("DW2", "W2", "COINZ", 1, "2026-05-05", 150, { assetClass: "digital_asset", idMethod: "standing_order" }),
      ],
    });

    const entries = allocationNotes(built, 2026);
    assert.ok(Array.isArray(entries), "the notes are a list");
    // One entry per wallet that holds digital assets, and none for the stock-only account.
    assert.deepEqual(
      entries.map((entry) => entry.accountId).sort(),
      ["W1", "W2"],
      "two wallets give two entries, and the stock-only account gives none",
    );

    const byAccount = new Map(entries.map((entry) => [entry.accountId, entry]));
    const unrecorded = byAccount.get("W1");
    const recorded = byAccount.get("W2");

    // The wallet with no allocation recorded is flagged for review, and its note says so.
    assert.equal(unrecorded.accountName, "Acct W1", "the entry names the wallet");
    assert.equal(unrecorded.method, "unspecified", "the wallet's method is the default one");
    assert.equal(unrecorded.needsReview, true, "an unspecified allocation needs review");
    assert.equal(unrecorded.allocationDate ?? null, null, "no allocation date is recorded");
    assert.equal(unrecorded.recordLocation ?? null, null, "no place the allocation is written down");
    // Both of the wallet's digital sales named specific units, so one method comes back.
    assert.deepEqual(unrecorded.idMethods, ["specific"], "the identification method the sales used");
    const unrecordedWords = said(unrecorded.notes).toLowerCase();
    assert.match(unrecordedWords, /2024-28/, "the note names the allocation the wallet has not recorded");
    assert.match(unrecordedWords, /no .*allocation/, "the note says no allocation is recorded for this wallet");
    // The books-and-records relief that comes with identifying units specifically.
    assert.match(unrecordedWords, /notice 2025-7/, "the note names the books-and-records relief");
    assert.match(unrecordedWords, /notice 2026-20/, "the note names the notice that extends the relief");
    assert.match(unrecordedWords, /2026-12-31/, "the note names the date the relief runs to");

    // The wallet with an allocation recorded needs no review, and its note repeats the
    // method, the date and the place.
    assert.equal(recorded.accountName, "Acct W2", "the entry names the second wallet");
    assert.equal(recorded.method, "specific_unit", "the recorded method comes back");
    assert.equal(recorded.allocationDate, "2024-12-20", "the recorded allocation date comes back");
    assert.equal(recorded.recordLocation, "binder p.3", "the recorded place comes back");
    assert.equal(recorded.needsReview, false, "a recorded allocation needs no review");
    assert.deepEqual(recorded.idMethods, ["standing_order"], "the identification method its sale used");
    const recordedWords = said(recorded.notes).toLowerCase();
    assert.match(recordedWords, /specific.unit/, "the note repeats the method");
    assert.match(recordedWords, /2024-12-20/, "the note repeats the date");
    assert.match(recordedWords, /binder p\.3/, "the note repeats where it is written down");
    assert.match(recordedWords, /notice 2025-7/, "the note names the books-and-records relief");
    assert.match(recordedWords, /notice 2026-20/, "the note names the notice that extends the relief");
    assert.match(recordedWords, /2026-12-31/, "the note names the date the relief runs to");
  });
});