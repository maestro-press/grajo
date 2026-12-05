#!/usr/bin/env node

/**
 * Crow Tax — what a sale's proceeds include, the two lots that cannot be settled without
 * a date from somebody else, and the household-level digital-asset allocation flag.
 *
 * A broker's form reports its proceeds net of the sale's fees unless the record says they
 * are gross, and an unreported sale keeps its fees in an E adjustment as before. A gift
 * with no donor acquisition date blocks only when that missing date could change the
 * holding period, and an inherited lot with no date-of-death value blocks instead of
 * falling back to its cost. The allocation flag says that more than one wallet holds
 * digital assets from before 2025 and none of them records a Rev. Proc. 2024-28
 * allocation; it is a review item and never a block.
 *
 * Every value here is synthetic, and every expected number has its arithmetic in the
 * comment above it.
 *
 * Run: node --test tests/lots-fix-misc.test.js
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { matchDispositions } from "../engine/lots/match.js";
import { allocationFlags, allocationNotes } from "../engine/lots/review.js";
import { LedgerValidationError, validateRecord } from "../engine/ledger-schema.js";
import { acct, ledger, lot, sale } from "./helpers/lots-builders.js";

/** The one row of one disposition: a test that expects one row says so here. */
function onlyRow(rows, dispositionId) {
  const mine = rows.filter((row) => row.dispositionId === dispositionId);
  assert.equal(mine.length, 1, `${dispositionId} gives exactly one row`);
  return mine[0];
}

/** The one adjustment carrying this code on a row, or null when the row carries none. */
function adjustmentByCode(row, code) {
  const mine = (row.adjustments ?? []).filter((adjustment) => String(adjustment?.code) === code);
  assert.ok(mine.length <= 1, `at most one ${code} adjustment on ${row.rowId}`);
  return mine.length === 0 ? null : mine[0];
}

/** A row's review reasons as one line, so a test can look for the words in it. */
function reasonsOf(row) {
  return (row.needsReview ?? []).join(" | ");
}

describe("T2b fix: proceeds, gifts, inheritance and the allocation flag", () => {
  it("test_proceeds_are_gross_or_net", () => {
    // A sale out of one lot of 100 units that cost 1,000, sold for 2,000 with 20 of fees.
    const crowSale = (extra = {}) => ledger({
      accounts: [acct("A", "taxable", "taxpayer")],
      lots: [lot("L1", "A", "ACME", 100, "2024-01-10", 1000)],
      dispositions: [sale("S1", "A", "ACME", 100, "2026-06-01", 2000, { fees: 20, ...extra })],
    });

    // A broker form's proceeds are net of the sale's fees unless the record says they are
    // gross: 2,000 - 1,000 = 1,000, and no E adjustment.
    const netB = onlyRow(matchDispositions(crowSale({ reportedForm: "1099-B" }), 2026), "S1");
    assert.equal(adjustmentByCode(netB, "E"), null, "a net 1099-B row carries no E");
    assert.equal(netB.gainLoss, 1000);

    // The same on a 1099-DA that says its proceeds are net: 2,000 - 1,000 = 1,000.
    const netDA = onlyRow(
      matchDispositions(crowSale({ reportedForm: "1099-DA", proceedsAre: "net" }), 2026),
      "S1",
    );
    assert.equal(adjustmentByCode(netDA, "E"), null, "a net 1099-DA row carries no E");
    assert.equal(netDA.gainLoss, 1000);

    // Proceeds stated as gross: the 20 of fees is an E adjustment,
    // 2,000 - 1,000 - 20 = 980.
    const gross = onlyRow(
      matchDispositions(crowSale({ reportedForm: "1099-B", proceedsAre: "gross" }), 2026),
      "S1",
    );
    const grossE = adjustmentByCode(gross, "E");
    assert.ok(grossE !== null, "a gross 1099-B row carries an E");
    assert.equal(grossE.amount, -20);
    assert.equal(gross.gainLoss, 980);

    // No form at all: the fee stays out of the proceeds, as an E adjustment,
    // 2,000 - 1,000 - 20 = 980.
    const none = onlyRow(matchDispositions(crowSale({ reportedForm: "none" }), 2026), "S1");
    const noneE = adjustmentByCode(none, "E");
    assert.ok(noneE !== null, "an unreported row carries the fee as an E");
    assert.equal(noneE.amount, -20);
    assert.equal(none.gainLoss, 980);

    // A broker row with the basis on it: 100 units cost 1,000, sold for 2,000, fees 20.
    const brokerRowOf = (extra) => onlyRow(matchDispositions(ledger({
      accounts: [acct("A", "taxable", "taxpayer")],
      lots: [lot("L1", "A", "ACME", 100, "2024-01-10", 1000)],
      dispositions: [sale("S2", "A", "ACME", 100, "2026-06-01", 2000, {
        reportedForm: "1099-B",
        box: "A",
        reportedBasis: 1000,
        fees: 20,
        ...extra,
      })],
    }), 2026), "S2");

    // Gross: the 20 of fees is an E adjustment, 2,000 - 1,000 - 20 = 980.
    const brokerGross = brokerRowOf({ proceedsAre: "gross" });
    const brokerGrossE = adjustmentByCode(brokerGross, "E");
    assert.ok(brokerGrossE !== null, "a gross broker row carries an E");
    assert.equal(brokerGrossE.amount, -20);
    assert.equal(brokerGross.gainLoss, 980);

    // Net (stated, or the default for a broker form): no E, 2,000 - 1,000 = 1,000.
    for (const extra of [{}, { proceedsAre: "net" }]) {
      const brokerNet = brokerRowOf(extra);
      assert.equal(
        adjustmentByCode(brokerNet, "E"),
        null,
        `a net broker row carries no E: ${JSON.stringify(extra)}`,
      );
      assert.equal(brokerNet.gainLoss, 1000);
    }
  });

  it("test_proceeds_are_schema_values", () => {
    // A sale may say whether its proceeds are gross or net.
    const base = { disposedAt: "2026-06-01", proceeds: 2000, fees: 20 };
    for (const proceedsAre of ["gross", "net"]) {
      const record = validateRecord("dispositions", { ...base, proceedsAre });
      assert.equal(record.proceedsAre, proceedsAre);
    }

    // Any other answer is refused in the schema's own plain words.
    assert.throws(
      () => validateRecord("dispositions", { ...base, proceedsAre: "after_fees" }),
      (err) => err instanceof LedgerValidationError
        && err.message.length > 0
        && !/zod|invalid_enum|expected one of|[{}]/i.test(err.message),
      "another proceeds answer is refused",
    );
  });

  it("test_gift_without_donor_date_blocks_only_when_the_term_turns_on_it", () => {
    // A gift of 100 units: the donor paid 1,000 and the value at the gift was 2,000, so
    // the donor's basis is the one a sale above 1,000 uses.
    const giftBook = ({ acquiredAt, donorAcquiredAt, proceeds = 3000 }) => ledger({
      accounts: [acct("A", "taxable", "taxpayer")],
      lots: [lot("G", "A", "ACME", 100, acquiredAt, 2000, {
        acquisitionType: "gift",
        donorBasis: 1000,
        fmvAtGift: 2000,
        ...(donorAcquiredAt === undefined ? {} : { donorAcquiredAt }),
      })],
      dispositions: [sale("S1", "A", "ACME", 100, "2026-08-01", proceeds)],
    });

    // Gift on 2026-03-01 with no donor date, sold 2026-08-01 for 3,000:
    // 3,000 - 1,000 = 2,000 on the donor's basis. The gift date alone is short (its mark
    // is 2027-03-01), while an earlier donor date could make the row long, so it blocks.
    const unknown = onlyRow(matchDispositions(giftBook({ acquiredAt: "2026-03-01" }), 2026), "S1");
    assert.equal(unknown.basis, 1000);
    assert.equal(unknown.gainLoss, 2000);
    assert.ok((unknown.needsReview ?? []).length > 0, "the row blocks for review");
    assert.match(reasonsOf(unknown), /donor/i);

    // Gift on 2024-03-01 with no donor date, sold 2026-08-01: long from the gift date
    // alone (its mark is 2025-03-01), and an earlier donor date cannot shorten it.
    // 3,000 - 1,000 = 2,000.
    const settled = onlyRow(matchDispositions(giftBook({ acquiredAt: "2024-03-01" }), 2026), "S1");
    assert.equal(settled.basis, 1000);
    assert.equal(settled.gainLoss, 2000);
    assert.deepEqual(settled.needsReview, [], "a long gift date settles the row");
    assert.equal(settled.term, "long");
    assert.ok(
      (settled.notes ?? []).some((note) => /donor/i.test(String(note))),
      "the note saying the gift date was used is kept",
    );

    // A donor date of 2025-01-01 has its mark at 2026-01-01, before 2026-08-01, so the
    // row is long and is not blocked: 3,000 - 1,000 = 2,000.
    const dated = onlyRow(
      matchDispositions(
        giftBook({ acquiredAt: "2026-03-01", donorAcquiredAt: "2025-01-01" }),
        2026,
      ),
      "S1",
    );
    assert.equal(dated.basis, 1000);
    assert.equal(dated.gainLoss, 2000);
    assert.deepEqual(dated.needsReview, [], "a recorded donor date settles the row");
    assert.equal(dated.term, "long");
  });

  it("test_inherited_lot_without_date_of_death_value_blocks", () => {
    // An inherited lot of 100 units recorded at a cost of 1,000, half of it sold for
    // 1,000. The basis is the value at the date of death, not the cost.
    const inheritedBook = (extraLot = {}) => ledger({
      accounts: [acct("A", "taxable", "taxpayer")],
      lots: [lot("I1", "A", "ACME", 100, "2026-01-10", 1000, {
        acquisitionType: "inheritance",
        ...extraLot,
      })],
      dispositions: [sale("S1", "A", "ACME", 50, "2026-06-01", 1000)],
    });

    // No date-of-death value: the row blocks instead of falling back to the 1,000 cost.
    const unknown = onlyRow(matchDispositions(inheritedBook(), 2026), "S1");
    assert.equal(unknown.basis, null);
    assert.equal(unknown.gainLoss, null);
    assert.equal(unknown.needsBasis, true);
    assert.ok((unknown.needsReview ?? []).length > 0, "the row blocks for review");
    assert.match(reasonsOf(unknown), /date of death/i);

    // A date-of-death value of 1,500: the 50 units sold carry 1,500 x 50/100 = 750.
    const atDeath = onlyRow(
      matchDispositions(inheritedBook({ fmvAtDeath: 1500 }), 2026),
      "S1",
    );
    assert.equal(atDeath.basis, 750);
    assert.equal(atDeath.needsBasis, false);
    assert.deepEqual(atDeath.needsReview, []);
    // 1,000 - 750 = 250 gain.
    assert.equal(atDeath.gainLoss, 250);
    // Inherited units are long-term however soon they are sold.
    assert.equal(atDeath.term, "long");
  });

  it("test_allocation_flag_for_more_than_one_wallet", () => {
    // Two wallets of digital assets, a digital sale before 2025 and one in 2025, and no
    // allocation recorded on either account.
    const twoWallets = ({ w1Method, w2Method } = {}) => ledger({
      accounts: [
        acct("W1", "wallet", "taxpayer", w1Method === undefined ? {} : { revProc202428Method: w1Method }),
        acct("W2", "exchange", "taxpayer", w2Method === undefined ? {} : { revProc202428Method: w2Method }),
      ],
      lots: [
        lot("LW1", "W1", "COINW", 10, "2024-01-01", 100, { assetClass: "digital_asset" }),
        lot("LW2", "W2", "COINZ", 10, "2024-02-02", 300, { assetClass: "digital_asset" }),
      ],
      dispositions: [
        sale("D2024", "W1", "COINW", 1, "2024-06-01", 200, { assetClass: "digital_asset" }),
        sale("D2025", "W2", "COINZ", 1, "2025-06-01", 150, { assetClass: "digital_asset" }),
      ],
    });

    const both = twoWallets();
    const flags = allocationFlags(both, 2025);
    assert.ok(Array.isArray(flags), "the flags are a list");
    assert.equal(flags.length, 1, "one household-level allocation flag");
    const [flag] = flags;
    assert.equal(flag.type, "rev_proc_2024_28_allocation_missing");
    assert.equal(flag.needsReview, true);
    assert.equal(flag.blocking, undefined, "a review item does not block the form");
    assert.match(flag.message, /rev\. proc\. 2024-28/i);
    assert.match(
      flag.message,
      /more than one account|both accounts|two accounts|multiple accounts/i,
    );
    // The per-wallet notes beside it still describe both wallets.
    assert.equal(allocationNotes(both, 2025).length, 2);

    // Only one account holds digital assets: there is no allocation across accounts to
    // ask about, so nothing is flagged.
    const oneWallet = ledger({
      accounts: [acct("W1", "wallet", "taxpayer"), acct("W2", "exchange", "taxpayer")],
      lots: [
        lot("LW1", "W1", "COINW", 10, "2024-01-01", 100, { assetClass: "digital_asset" }),
        lot("LS2", "W2", "STK", 10, "2024-02-02", 300),
      ],
      dispositions: [
        sale("D2024", "W1", "COINW", 1, "2024-06-01", 200, { assetClass: "digital_asset" }),
      ],
    });
    assert.deepEqual(allocationFlags(oneWallet, 2025), []);

    // No digital disposal before 2025 (a 2024 stock sale is not one): nothing is flagged.
    const only2025 = ledger({
      accounts: [acct("W1", "wallet", "taxpayer"), acct("W2", "exchange", "taxpayer")],
      lots: [
        lot("LW1", "W1", "COINW", 10, "2024-01-01", 100, { assetClass: "digital_asset" }),
        lot("LW2", "W2", "COINZ", 10, "2024-02-02", 300, { assetClass: "digital_asset" }),
        lot("LS1", "W1", "STK", 10, "2024-03-03", 500),
      ],
      dispositions: [
        sale("D2025", "W1", "COINW", 1, "2025-06-01", 200, { assetClass: "digital_asset" }),
        sale("S2024", "W1", "STK", 1, "2024-06-01", 100, { assetClass: "stock" }),
      ],
    });
    assert.deepEqual(allocationFlags(only2025, 2025), []);

    // Any one account recording an allocation settles the household-level flag.
    for (const methods of [
      { w1Method: "specific_unit" },
      { w2Method: "specific_unit" },
    ]) {
      assert.deepEqual(
        allocationFlags(twoWallets(methods), 2025),
        [],
        `a recorded allocation on ${JSON.stringify(methods)} settles the flag`,
      );
    }
  });
});