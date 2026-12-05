#!/usr/bin/env node

/**
 * Crow Tax — a sale matched to the lots it came out of (engine/lots/match.js).
 *
 * The engine reads only the ledger's plain records and gives back one row per lot piece:
 * the holding period from the trade dates, fees added to a lot's basis and kept out of a
 * sale's proceeds, a self-transfer keeping the acquired date and the per-unit basis, gift
 * and inherited lots on their own rules, a broker's own figures kept exactly as given, a
 * missing lot blocked instead of invented, stale copies ignored, and a stored wash-sale
 * link applied to the units of the lot it replaced.
 *
 * Every value here is synthetic, and every expected number has its arithmetic in the
 * comment above it.
 *
 * Run: node --test tests/lots-match.test.js
 */

import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { isLongTerm, matchDispositions } from "../engine/lots/match.js";
import { acct, ledger, lot, sale, xfer } from "./helpers/lots-builders.js";
import { createDbClient } from "../server/db.js";
import { initTaxTables } from "../server/init-tables.js";
import { getKeyring } from "../server/at-rest.js";
import { ensureLedgerSchema, readLedger, upsertRecord } from "../server/ledger-db.js";

// Synthetic values only.
const KEY = "test-key-aaaaaaaaaaaaaaaa";

const ROOT = mkdtempSync(join(tmpdir(), "crow-tax-lots-"));
process.env.CROW_HOME = join(ROOT, "home");
mkdirSync(process.env.CROW_HOME, { recursive: true });
// The folder the at-rest sweep looks in for forms an earlier release wrote: a scratch
// folder here, so no test ever looks inside the worktree.

const opened = [];
after(() => {
  for (const db of opened) { try { db.close(); } catch { /* already closed */ } }
  try { rmSync(ROOT, { recursive: true, force: true }); } catch { /* best effort */ }
});

let counted = 0;

/** One scratch database file with the return tables and the ledger's seven tables. */
async function freshDb(name) {
  const db = createDbClient(join(ROOT, `${name}-${++counted}.db`));
  opened.push(db);
  await initTaxTables(db);
  await ensureLedgerSchema(db);
  return db;
}

/** The rows of one disposition, in the order the engine gave them. */
function rowsOf(rows, dispositionId) {
  return rows.filter((row) => row.dispositionId === dispositionId);
}

/** The one row of one disposition: a test that expects one row says so here. */
function onlyRow(rows, dispositionId) {
  const mine = rowsOf(rows, dispositionId);
  assert.equal(mine.length, 1, `${dispositionId} gives exactly one row`);
  return mine[0];
}

describe("Crow Tax — matching a sale to its lots", () => {
  it("test_fifo_vs_specific", () => {
    // Two lots of the same asset in one account: the older one at $100 a unit, the newer
    // one at $150 a unit.
    const lots = () => [
      lot("La", "A", "ACME", 10, "2025-01-10", 1000),
      lot("Lb", "A", "ACME", 10, "2025-03-01", 1500),
    ];
    const one = () => ledger({ accounts: [acct("A", "taxable", "taxpayer")], lots: lots() });

    // No identification method given: first in, first out, so the whole 10-unit lot La.
    const fifo = one();
    fifo.dispositions = [sale("S1", "A", "ACME", 10, "2026-02-01", 2000)];
    const fifoRow = onlyRow(matchDispositions(fifo, 2026), "S1");
    assert.equal(fifoRow.rowId, "S1#1");
    assert.equal(fifoRow.lotId, "La");
    // La cost $1,000 for all 10 units, and all 10 units are sold: basis 1,000.
    assert.equal(fifoRow.basis, 1000);
    assert.equal(fifoRow.proceeds, 2000);
    // 2,000 proceeds - 1,000 basis = 1,000 gain.
    assert.equal(fifoRow.gainLoss, 1000);
    // La was acquired 2025-01-10; its one-year mark is 2026-01-10, and 2026-02-01 is
    // later, so the holding period is long.
    assert.equal(fifoRow.term, "long");

    // The lots named by the sale: lot Lb, whatever FIFO would have taken.
    const specific = one();
    specific.dispositions = [sale("S1", "A", "ACME", 10, "2026-02-01", 2000, {
      idMethod: "specific",
      matchedLots: [{ lotId: "Lb", units: 10 }],
    })];
    const specificRow = onlyRow(matchDispositions(specific, 2026), "S1");
    assert.equal(specificRow.lotId, "Lb");
    // Lb cost $1,500 for all 10 units: basis 1,500.
    assert.equal(specificRow.basis, 1500);
    // 2,000 proceeds - 1,500 basis = 500 gain.
    assert.equal(specificRow.gainLoss, 500);
    // Lb was acquired 2025-03-01, so its one-year mark is 2026-03-01; 2026-02-01 is
    // earlier than that, so this piece is short.
    assert.equal(specificRow.term, "short");

    // 15 units out of the two 10-unit lots, first in first out: all 10 of La and 5 of Lb.
    const partial = one();
    partial.dispositions = [sale("S", "A", "ACME", 15, "2026-04-01", 3000)];
    const partialRows = matchDispositions(partial, 2026);
    assert.equal(partialRows.length, 2);
    assert.deepEqual(partialRows.map((row) => row.rowId), ["S#1", "S#2"]);
    assert.deepEqual(partialRows.map((row) => row.lotId), ["La", "Lb"]);

    // First piece, all 10 units of La: proceeds 3,000 x 10/15 = 2,000; basis 1,000.
    assert.equal(partialRows[0].units, 10);
    assert.equal(partialRows[0].proceeds, 2000);
    assert.equal(partialRows[0].basis, 1000);
    // 2,000 proceeds - 1,000 basis = 1,000 gain.
    assert.equal(partialRows[0].gainLoss, 1000);

    // Second piece, 5 of the 10 units of Lb: proceeds 3,000 x 5/15 = 1,000; basis
    // 1,500 x 5/10 = 750.
    assert.equal(partialRows[1].units, 5);
    assert.equal(partialRows[1].proceeds, 1000);
    assert.equal(partialRows[1].basis, 750);
    // 1,000 proceeds - 750 basis = 250 gain.
    assert.equal(partialRows[1].gainLoss, 250);

    // A standing order on the account, with the sale naming that method.
    const byStandingOrder = (standingOrder) => {
      const built = ledger({
        accounts: [acct("A", "taxable", "taxpayer", standingOrder === undefined ? {} : { standingOrder })],
        lots: lots(),
        dispositions: [sale("S1", "A", "ACME", 10, "2026-04-01", 1500, { idMethod: "standing_order" })],
      });
      return onlyRow(matchDispositions(built, 2026), "S1");
    };

    // Highest cost first: Lb is $150 a unit against La's $100 a unit.
    const highest = byStandingOrder("hifo");
    assert.equal(highest.lotId, "Lb");
    // All 10 units of Lb: basis 1,500.
    assert.equal(highest.basis, 1500);

    // Last in, first out: Lb was acquired later than La.
    const last = byStandingOrder("lifo");
    assert.equal(last.lotId, "Lb");
    assert.equal(last.basis, 1500);

    // First in, first out named as the standing order: La.
    const first = byStandingOrder("fifo");
    assert.equal(first.lotId, "La");
    // All 10 units of La: basis 1,000.
    assert.equal(first.basis, 1000);

    // The sale names the standing order and the account has none to follow: the row says
    // so instead of picking a lot nobody chose.
    const noOrder = byStandingOrder(undefined);
    assert.ok(Array.isArray(noOrder.needsReview));
    assert.ok(noOrder.needsReview.length > 0, "standing order with no order blocks for review");
  });

  it("test_year_boundary_lots", () => {
    // One lot bought 2021-06-01 for $500: $50 a unit. The 2025 sale takes 4 units before
    // the 2026 sale takes its 6, whatever year is asked for.
    const built = () => ledger({
      accounts: [acct("A", "taxable", "taxpayer")],
      lots: [
        lot("L1", "A", "ACME", 10, "2021-06-01", 500),
        lot("L2", "A", "ZINC", 2, "2021-06-01", 100),
      ],
      dispositions: [
        sale("S2025", "A", "ACME", 4, "2025-05-01", 300),
        sale("S2026", "A", "ACME", 6, "2026-03-01", 600),
        sale("S2027", "A", "ZINC", 1, "2027-05-01", 100),
      ],
    });

    // A 2026 run sees the 2025 sale first, so the 6 units it sells are the last 6 of the
    // lot: basis 500 x 6/10 = 300.
    const rows2026 = matchDispositions(built(), 2026);
    assert.equal(rows2026.length, 1, "only the 2026 sale has a row in a 2026 run");
    const row2026 = rows2026[0];
    assert.equal(row2026.dispositionId, "S2026");
    assert.equal(row2026.basis, 300);
    assert.equal(row2026.proceeds, 600);
    // 600 proceeds - 300 basis = 300 gain.
    assert.equal(row2026.gainLoss, 300);
    // Acquired 2021-06-01; the one-year mark is 2022-06-01, well before 2026-03-01.
    assert.equal(row2026.term, "long");
    // The 2027 sale belongs to a later year and is not in this run.
    assert.deepEqual(rowsOf(rows2026, "S2027"), []);

    // The 2025 run: the 4 units it sells are the first 4 of the lot: basis 500 x 4/10 = 200.
    const rows2025 = matchDispositions(built(), 2025);
    assert.equal(rows2025.length, 1);
    const row2025 = rows2025[0];
    assert.equal(row2025.dispositionId, "S2025");
    assert.equal(row2025.basis, 200);
    assert.equal(row2025.proceeds, 300);
    // 300 proceeds - 200 basis = 100 gain.
    assert.equal(row2025.gainLoss, 100);
    assert.equal(row2025.term, "long");

    // A 2027 run does see the 2027 sale: 1 of the 2 units of L2, basis 100 x 1/2 = 50.
    const rows2027 = rowsOf(matchDispositions(built(), 2027), "S2027");
    assert.equal(rows2027.length, 1);
    assert.equal(rows2027[0].lotId, "L2");
    assert.equal(rows2027[0].basis, 50);
  });

  it("test_term_by_trade_date", () => {
    // A lot acquired 2025-01-10, sold once the day of its one-year mark and once the day
    // after: the mark itself is still short, the next day is long.
    const built = ledger({
      accounts: [acct("A", "taxable", "taxpayer")],
      lots: [lot("L1", "A", "ACME", 10, "2025-01-10", 1000)],
      dispositions: [
        sale("S_short", "A", "ACME", 1, "2026-01-10", 200),
        sale("S_long", "A", "ACME", 1, "2026-01-11", 200),
      ],
    });
    const rows = matchDispositions(built, 2026);

    // One unit of a $1,000 / 10-unit lot: basis 1,000 x 1/10 = 100; 200 - 100 = 100 gain.
    const short = onlyRow(rows, "S_short");
    assert.equal(short.basis, 100);
    assert.equal(short.gainLoss, 100);
    // The one-year mark (2026-01-10) is not later than itself, so the trade on that day
    // is short.
    assert.equal(short.term, "short");

    const long = onlyRow(rows, "S_long");
    assert.equal(long.basis, 100);
    assert.equal(long.gainLoss, 100);
    // 2026-01-11 is later than the mark 2026-01-10.
    assert.equal(long.term, "long");

    // A lot acquired on 29 February: the year it has to clear runs out at the end of
    // 2025-02-28, because 2025 has no 29 February.
    const leap = ledger({
      accounts: [acct("A", "taxable", "taxpayer")],
      lots: [lot("L2", "A", "ACME", 10, "2024-02-29", 2000)],
      dispositions: [
        sale("S_mark", "A", "ACME", 2, "2025-03-01", 500),
        sale("S_after", "A", "ACME", 2, "2025-03-02", 500),
      ],
    });
    const leapRows = matchDispositions(leap, 2025);

    // 2 units of a $2,000 / 10-unit lot: basis 2,000 x 2/10 = 400; 500 - 400 = 100 gain.
    const atMark = onlyRow(leapRows, "S_mark");
    assert.equal(atMark.basis, 400);
    assert.equal(atMark.gainLoss, 100);
    // Held to 2025-02-28 is exactly the one year 2024-02-29 bought, and long needs more
    // than that: 2025-03-01 is the first day past it, so the piece is long.
    assert.equal(atMark.term, "long");

    const afterMark = onlyRow(leapRows, "S_after");
    assert.equal(afterMark.basis, 400);
    assert.equal(afterMark.gainLoss, 100);
    // 2025-03-02 is later still.
    assert.equal(afterMark.term, "long");
  });

  it("test_fees_in_basis_and_proceeds", () => {
    // The lot's own fees are part of its basis; the sale's fees are an adjustment and are
    // not taken off the proceeds.
    const built = ledger({
      accounts: [acct("A", "taxable", "taxpayer")],
      lots: [lot("L1", "A", "ACME", 10, "2025-01-10", 1000, { fees: 20 })],
      dispositions: [sale("S1", "A", "ACME", 10, "2026-02-01", 1500, { fees: 15 })],
    });
    const row = onlyRow(matchDispositions(built, 2026), "S1");

    // 1,000 cost + 20 fees = 1,020 basis for the whole 10-unit lot.
    assert.equal(row.basis, 1020);
    // The proceeds stay 1,500: the 15 of fees sits in the adjustments instead.
    assert.equal(row.proceeds, 1500);
    assert.deepEqual(row.adjustments, [{ code: "E", amount: -15 }]);
    // 1,500 - 1,020 + (-15) = 465.
    assert.equal(row.gainLoss, 465);
    // Acquired 2025-01-10, sold 2026-02-01, past the mark 2026-01-10.
    assert.equal(row.term, "long");
  });

  it("test_transfer_keeps_holding_period", () => {
    // A self-transfer inside the household is not a disposition: the units keep the date
    // they were acquired and the basis they came with.
    const moved = () => ledger({
      accounts: [acct("A", "taxable", "taxpayer"), acct("B", "taxable", "spouse")],
      lots: [lot("L1", "A", "ACME", 10, "2025-01-10", 1000)],
      transfers: [xfer("T1", "A", "B", "ACME", 10, "2025-06-01", { lotIds: ["L1"] })],
    });

    const built = moved();
    built.dispositions = [sale("S1", "B", "ACME", 10, "2026-01-11", 1300)];
    const rows = matchDispositions(built, 2026);
    assert.equal(rows.length, 1, "a transfer makes no row of its own");
    const row = rows[0];
    assert.equal(row.accountId, "B");
    assert.equal(row.lotId, "L1");
    // The lot came over whole, so the basis is the 1,000 it cost in account A.
    assert.equal(row.basis, 1000);
    // 1,300 proceeds - 1,000 basis = 300 gain.
    assert.equal(row.gainLoss, 300);
    // The acquired date crossed with the units: 2025-01-10, not the transfer date.
    assert.equal(row.acquiredAt, "2025-01-10");
    // Its one-year mark is 2026-01-10, and 2026-01-11 is later.
    assert.equal(row.term, "long");

    // One day earlier is the mark itself: short.
    const markBuilt = moved();
    markBuilt.dispositions = [sale("S1", "B", "ACME", 10, "2026-01-10", 1300)];
    const markRow = onlyRow(matchDispositions(markBuilt, 2026), "S1");
    assert.equal(markRow.basis, 1000);
    assert.equal(markRow.term, "short");

    // A sale in the account the units left finds nothing there.
    const emptied = moved();
    emptied.dispositions = [sale("S1", "A", "ACME", 10, "2026-06-01", 1000)];
    const emptyRow = onlyRow(matchDispositions(emptied, 2026), "S1");
    assert.equal(emptyRow.lotId, null);
    assert.equal(emptyRow.basis, null);
    assert.equal(emptyRow.needsBasis, true);
    assert.ok(emptyRow.needsReview.length > 0, "a sale with no lot in its account blocks");

    // A transfer that names no lots moves the oldest units first: 10 of L1 and 2 of L2.
    const oldestFirst = ledger({
      accounts: [acct("A", "taxable", "taxpayer"), acct("B", "taxable", "spouse")],
      lots: [
        lot("L1", "A", "ACME", 10, "2025-01-10", 1000),
        lot("L2", "A", "ACME", 10, "2025-03-01", 1500),
      ],
      transfers: [xfer("T1", "A", "B", "ACME", 12, "2025-06-01")],
      dispositions: [sale("S1", "B", "ACME", 12, "2026-04-01", 2400)],
    });
    const oldestRows = matchDispositions(oldestFirst, 2026);
    assert.equal(oldestRows.length, 2);

    const fromFirst = oldestRows.find((piece) => piece.lotId === "L1");
    assert.ok(fromFirst, "the first lot's 10 units moved");
    assert.equal(fromFirst.accountId, "B");
    assert.equal(fromFirst.units, 10);
    assert.equal(fromFirst.acquiredAt, "2025-01-10");
    // All 10 units of L1: basis 1,000; proceeds 2,400 x 10/12 = 2,000; gain 1,000.
    assert.equal(fromFirst.basis, 1000);
    assert.equal(fromFirst.proceeds, 2000);
    assert.equal(fromFirst.gainLoss, 1000);

    const fromSecond = oldestRows.find((piece) => piece.lotId === "L2");
    assert.ok(fromSecond, "2 units of the second lot moved");
    assert.equal(fromSecond.units, 2);
    assert.equal(fromSecond.acquiredAt, "2025-03-01");
    // 2 of the 10 units of L2: basis 1,500 x 2/10 = 300; proceeds 2,400 x 2/12 = 400;
    // gain 400 - 300 = 100.
    assert.equal(fromSecond.basis, 300);
    assert.equal(fromSecond.proceeds, 400);
    assert.equal(fromSecond.gainLoss, 100);

    // A transfer of more units than the account holds: the units nobody can name are a
    // piece with no basis, unless the transfer itself carries the basis and date.
    const shortUnits = (extra) => {
      const built = ledger({
        accounts: [acct("A", "taxable", "taxpayer"), acct("B", "taxable", "spouse")],
        lots: [lot("L1", "A", "ACME", 10, "2025-01-10", 1000)],
        transfers: [xfer("T1", "A", "B", "ACME", 15, "2025-06-01", extra)],
        dispositions: [sale("S1", "B", "ACME", 15, "2026-06-01", 3000)],
      });
      return built;
    };

    const unknown = matchDispositions(shortUnits({}), 2026);
    assert.equal(unknown.length, 2);
    const knownPiece = unknown.find((piece) => piece.lotId === "L1");
    assert.ok(knownPiece, "the 10 units the account held came from its lot");
    // 10 of the 15 units: proceeds 3,000 x 10/15 = 2,000; basis 1,000.
    assert.equal(knownPiece.proceeds, 2000);
    assert.equal(knownPiece.basis, 1000);
    const unknownPiece = unknown.find((piece) => piece.lotId === null);
    assert.ok(unknownPiece, "the 5 units the account did not hold have their own piece");
    assert.equal(unknownPiece.units, 5);
    // 5 of the 15 units: proceeds 3,000 x 5/15 = 1,000, and no basis to state.
    assert.equal(unknownPiece.proceeds, 1000);
    assert.equal(unknownPiece.basis, null);
    assert.equal(unknownPiece.needsBasis, true);

    const stated = matchDispositions(
      shortUnits({ basis: 600, acquiredAt: "2024-05-01" }),
      2026,
    );
    const statedPiece = stated.find((piece) => piece.lotId === null);
    assert.ok(statedPiece, "the short units are stated by the transfer itself");
    // The transfer gave the 5 short units a basis of 600 and a date of 2024-05-01.
    assert.equal(statedPiece.units, 5);
    assert.equal(statedPiece.basis, 600);
    assert.equal(statedPiece.acquiredAt, "2024-05-01");
    // 1,000 proceeds - 600 basis = 400 gain.
    assert.equal(statedPiece.gainLoss, 400);
    // Acquired 2024-05-01; the mark is 2025-05-01, before 2026-06-01.
    assert.equal(statedPiece.term, "long");
  });

  it("test_gift_dual_basis", () => {
    // A gift lot carries two bases: what the donor paid (1,000 for 10 units) and what it
    // was worth when given (800). Which one applies depends on what the sale brought in.
    const giftLedger = (extraLot) => ledger({
      accounts: [acct("A", "taxable", "taxpayer")],
      lots: [lot("G", "A", "ACME", 10, "2026-01-15", 1000, {
        acquisitionType: "gift",
        donorBasis: 1000,
        donorAcquiredAt: "2024-02-10",
        fmvAtGift: 800,
        ...extraLot,
      })],
    });

    // Net 1,500 is above the donor's 1,000: a gain, so the donor's basis and date apply.
    const gain = giftLedger();
    gain.dispositions = [sale("S1", "A", "ACME", 10, "2026-08-01", 1500)];
    const gainRow = onlyRow(matchDispositions(gain, 2026), "S1");
    assert.equal(gainRow.basis, 1000);
    assert.equal(gainRow.acquiredAt, "2024-02-10");
    // 1,500 - 1,000 = 500 gain.
    assert.equal(gainRow.gainLoss, 500);
    // 2024-02-10's mark is 2025-02-10, before 2026-08-01.
    assert.equal(gainRow.term, "long");

    // Net 600 is below the 800 it was worth when given: a loss, so the value at the gift
    // and the gift date apply.
    const loss = giftLedger();
    loss.dispositions = [sale("S1", "A", "ACME", 10, "2026-08-01", 600)];
    const lossRow = onlyRow(matchDispositions(loss, 2026), "S1");
    assert.equal(lossRow.basis, 800);
    assert.equal(lossRow.acquiredAt, "2026-01-15");
    // 600 - 800 = -200.
    assert.equal(lossRow.gainLoss, -200);
    // 2026-01-15's mark is 2027-01-15, after 2026-08-01.
    assert.equal(lossRow.term, "short");

    // Net 900 sits between the two bases: no gain and no loss, basis = the proceeds.
    const between = giftLedger();
    between.dispositions = [sale("S1", "A", "ACME", 10, "2026-08-01", 900)];
    const betweenRow = onlyRow(matchDispositions(between, 2026), "S1");
    assert.equal(betweenRow.basis, 900);
    // 900 - 900 = 0.
    assert.equal(betweenRow.gainLoss, 0);
    assert.ok(
      betweenRow.notes.some((note) => String(note).includes("no gain or loss")),
      "the row says why there is neither a gain nor a loss",
    );

    // A donor who paid less than the value at the gift: the donor's basis always applies.
    const cheapDonor = giftLedger({ donorBasis: 700, fmvAtGift: 800, cost: 700 });
    cheapDonor.dispositions = [sale("S1", "A", "ACME", 10, "2026-08-01", 600)];
    const cheapRow = onlyRow(matchDispositions(cheapDonor, 2026), "S1");
    assert.equal(cheapRow.basis, 700);
    assert.equal(cheapRow.acquiredAt, "2024-02-10");
    // 600 - 700 = -100.
    assert.equal(cheapRow.gainLoss, -100);

    // Half the units sold: the donor's half is 1,000 x 5/10 = 500, and 750 is above it,
    // so the gain side applies to that piece.
    const partial = giftLedger();
    partial.dispositions = [sale("S1", "A", "ACME", 5, "2026-08-01", 750)];
    const partialRow = onlyRow(matchDispositions(partial, 2026), "S1");
    assert.equal(partialRow.basis, 500);
    assert.equal(partialRow.acquiredAt, "2024-02-10");
    // 750 - 500 = 250 gain.
    assert.equal(partialRow.gainLoss, 250);

    // No donor basis recorded: the row blocks instead of guessing one.
    const unknownDonor = ledger({
      accounts: [acct("A", "taxable", "taxpayer")],
      lots: [lot("G", "A", "ACME", 10, "2026-01-15", undefined, {
        acquisitionType: "gift",
        donorAcquiredAt: "2024-02-10",
        fmvAtGift: 800,
      })],
      dispositions: [sale("S1", "A", "ACME", 10, "2026-08-01", 900)],
    });
    const unknownRow = onlyRow(matchDispositions(unknownDonor, 2026), "S1");
    assert.equal(unknownRow.basis, null);
    assert.equal(unknownRow.needsBasis, true);
  });

  it("test_inherited_long_term_label", () => {
    // An inherited lot is long-term however soon it is sold, and its basis is the value
    // at the date of death.
    const built = (extraLot) => ledger({
      accounts: [acct("A", "taxable", "taxpayer")],
      lots: [lot("I1", "A", "ACME", 10, "2026-03-01", 2000, {
        acquisitionType: "inheritance",
        ...extraLot,
      })],
      dispositions: [sale("S1", "A", "ACME", 10, "2026-04-01", 2500)],
    });

    const plain = onlyRow(matchDispositions(built({}), 2026), "S1");
    // T2b fix: an inherited lot's basis is the value at the date of death and nothing else,
    // so a lot with no date-of-death value has no basis at all — this test used to read the
    // 2,000 cost as the basis, and the brief changes that behaviour.
    assert.equal(plain.basis, null);
    assert.equal(plain.gainLoss, null);
    assert.equal(plain.needsBasis, true);
    assert.ok(
      (plain.needsReview ?? []).some((reason) => /date of death/i.test(String(reason))),
      "the row asks for the value at the date of death",
    );
    // The acquired date 2026-03-01 is only a month before the sale, and it is still long.
    assert.equal(plain.term, "long");
    assert.equal(plain.acquiredLabel, "INHERITED");

    // The value at the date of death, 2,000 — the figure the cost happens to be here:
    // all 10 units, basis 2,000; 2,500 - 2,000 = 500 gain.
    const valued = onlyRow(matchDispositions(built({ fmvAtDeath: 2000 }), 2026), "S1");
    assert.equal(valued.basis, 2000);
    assert.equal(valued.term, "long");
    assert.equal(valued.acquiredLabel, "INHERITED");
    assert.equal(valued.gainLoss, 500);

    // The value at the date of death wins over the cost on the same record.
    const atDeath = onlyRow(matchDispositions(built({ fmvAtDeath: 2100 }), 2026), "S1");
    assert.equal(atDeath.basis, 2100);
    assert.equal(atDeath.term, "long");
    assert.equal(atDeath.acquiredLabel, "INHERITED");
    // 2,500 - 2,100 = 400 gain.
    assert.equal(atDeath.gainLoss, 400);
  });

  it("test_broker_reported_row_keeps_broker_figures", () => {
    // A broker reported the basis on the form: one row, the broker's figures, even though
    // the household's own lot says something else.
    const built = ledger({
      accounts: [acct("A", "taxable", "taxpayer")],
      lots: [lot("L1", "A", "ACME", 10, "2025-06-01", 1200)],
      dispositions: [sale("S1", "A", "ACME", 10, "2026-08-01", 1000, {
        reportedForm: "1099-B",
        box: "A",
        reportedBasis: 900,
        basisReported: true,
        acquiredAt: "2026-01-02",
        adjustments: [{ code: "W", amount: 50 }],
      })],
    });
    const rows = matchDispositions(built, 2026);
    assert.equal(rows.length, 1, "a broker-reported row is one row, not one per lot");
    const row = rows[0];
    // The row is the disposition itself, not a piece of it.
    assert.equal(row.rowId, "S1");
    assert.equal(row.basis, 900);
    assert.equal(row.proceeds, 1000);
    assert.equal(row.brokerReported, true);
    assert.equal(row.basisReported, true);
    assert.equal(row.reportedForm, "1099-B");
    assert.equal(row.acquiredAt, "2026-01-02");
    assert.deepEqual(row.adjustments, [{ code: "W", amount: 50 }]);
    // 1,000 - 900 + 50 = 150.
    assert.equal(row.gainLoss, 150);
    // Box A is short-term.
    assert.equal(row.term, "short");

    // A 1099-DA row with no basis on it is matched from the lots, and still says it came
    // from a broker and that no basis was reported.
    const fromLots = ledger({
      accounts: [acct("A", "taxable", "taxpayer")],
      lots: [lot("L1", "A", "ACME", 10, "2025-02-01", 1200)],
      dispositions: [sale("S2", "A", "ACME", 10, "2026-08-01", 1400, {
        reportedForm: "1099-DA",
        box: "K",
      })],
    });
    const fromLotRow = onlyRow(matchDispositions(fromLots, 2026), "S2");
    // All 10 units of the 1,200 lot: basis 1,200.
    assert.equal(fromLotRow.basis, 1200);
    assert.equal(fromLotRow.reportedForm, "1099-DA");
    assert.equal(fromLotRow.basisReported, false);
    assert.equal(fromLotRow.brokerReported, true);
    // Box K is long-term; the lot's own date (2025-02-01, mark 2026-02-01) agrees.
    assert.equal(fromLotRow.term, "long");
    // 1,400 - 1,200 = 200 gain.
    assert.equal(fromLotRow.gainLoss, 200);
  });

  it("test_missing_lots_needs_basis", () => {
    // Two units of a digital asset sold, and only one of them has a lot behind it: the
    // second unit is its own piece with no basis at all, never a zero.
    const half = ledger({
      accounts: [acct("W", "taxable", "taxpayer")],
      lots: [lot("C1", "W", "BTC", 1, "2024-01-10", 20000, { assetClass: "digital_asset" })],
      dispositions: [sale("S1", "W", "BTC", 2, "2026-04-01", 100000, { assetClass: "digital_asset" })],
    });
    const rows = matchDispositions(half, 2026);
    assert.equal(rows.length, 2);

    const covered = rows.find((row) => row.lotId === "C1");
    assert.ok(covered, "the unit with a lot behind it uses that lot");
    // 1 of the 2 units: proceeds 100,000 x 1/2 = 50,000; basis 20,000; gain 30,000.
    assert.equal(covered.proceeds, 50000);
    assert.equal(covered.basis, 20000);
    assert.equal(covered.gainLoss, 30000);

    const missing = rows.find((row) => row.lotId === null);
    assert.ok(missing, "the unit with no lot is a piece of its own");
    // The other unit: proceeds 100,000 x 1/2 = 50,000, and no basis to state.
    assert.equal(missing.units, 1);
    assert.equal(missing.proceeds, 50000);
    assert.equal(missing.basis, null);
    assert.notEqual(missing.basis, 0);
    assert.equal(missing.gainLoss, null);
    assert.equal(missing.needsBasis, true);
    assert.ok(missing.needsReview.length > 0, "the missing basis blocks the row for review");

    // A sale the ledger has no lots for at all: one row, no invented basis.
    const noLots = ledger({
      accounts: [acct("W", "taxable", "taxpayer")],
      dispositions: [sale("S1", "W", "BTC", 3, "2026-04-01", 1000, { assetClass: "digital_asset" })],
    });
    const noLotRows = matchDispositions(noLots, 2026);
    assert.equal(noLotRows.length, 1);
    const bare = noLotRows[0];
    assert.equal(bare.assetClass, "digital_asset");
    assert.equal(bare.basis, null);
    // A basis nobody knows stays missing: never a zero.
    assert.notEqual(bare.basis, 0);
    assert.equal(bare.gainLoss, null);
    assert.equal(bare.needsBasis, true);
    assert.equal(bare.proceeds, 1000);

    // A lot that says its basis is not known yet, with no cost on it: the same block.
    const unknownLot = ledger({
      accounts: [acct("A", "taxable", "taxpayer")],
      lots: [lot("L1", "A", "ACME", 10, "2025-01-10", undefined, { needsBasis: true })],
      dispositions: [sale("S1", "A", "ACME", 10, "2026-02-01", 1200)],
    });
    const unknownRow = onlyRow(matchDispositions(unknownLot, 2026), "S1");
    assert.equal(unknownRow.basis, null);
    assert.equal(unknownRow.gainLoss, null);
    assert.equal(unknownRow.needsBasis, true);
  });

  it("test_stale_source_ignored", () => {
    // A row copied from an old form is a reference, not a live figure: it makes no row
    // and takes no units away from the sale that does.
    const built = ledger({
      accounts: [acct("A", "taxable", "taxpayer")],
      lots: [
        // The stale lot is the older and cheaper one, so FIFO would take it first.
        lot("L_stale", "A", "ACME", 10, "2024-01-01", 500, { stale_source: true }),
        lot("L_live", "A", "ACME", 10, "2025-01-10", 1000),
      ],
      dispositions: [
        // Dated before the live sale: counting it would change which units the live sale
        // reaches, so its absence shows it took none.
        sale("S_stale", "A", "ACME", 5, "2026-01-05", 500, { stale_source: true }),
        sale("S_live", "A", "ACME", 10, "2026-02-01", 2000),
      ],
    });
    const rows = matchDispositions(built, 2026);
    assert.equal(rows.length, 1, "the stale disposition makes no row");
    assert.deepEqual(rowsOf(rows, "S_stale"), []);
    const row = rows[0];
    assert.equal(row.dispositionId, "S_live");
    // The live 10-unit lot, not the stale one that FIFO would otherwise reach first.
    assert.equal(row.lotId, "L_live");
    assert.equal(row.units, 10);
    // All 10 units of the live 1,000 lot: basis 1,000; 2,000 - 1,000 = 1,000 gain.
    assert.equal(row.basis, 1000);
    assert.equal(row.gainLoss, 1000);
    assert.equal(row.term, "long");
  });

  it("test_applies_stored_wash_links", () => {
    // A replacement lot already carries the loss that was disallowed on it: 1,000 more
    // basis over the whole 100 units, and 156 days added to its holding period.
    const whole = ledger({
      accounts: [acct("A", "taxable", "taxpayer")],
      lots: [lot("R", "A", "ACME", 100, "2026-06-20", 4100)],
      dispositions: [sale("S2", "A", "ACME", 100, "2027-02-01", 6000)],
      washLinks: [{
        lossDispositionId: "S1",
        replacementLotId: "R",
        disallowedAmount: 1000,
        basisAdjustment: 1000,
        units: 100,
        tackedDays: 156,
      }],
    });
    const row = onlyRow(matchDispositions(whole, 2027), "S2");
    // 4,100 cost + 1,000 of the disallowed loss taken onto this lot = 5,100 basis.
    assert.equal(row.basis, 5100);
    // 6,000 - 5,100 = 900 gain.
    assert.equal(row.gainLoss, 900);
    // The acquired date moves back 156 days: 2026-06-20 minus 20 days is 2026-05-31,
    // minus the 31 of May is 2026-04-30 (51), minus the 30 of April is 2026-03-31 (81),
    // minus the 31 of March is 2026-02-28 (112), minus 28 of February is 2026-01-31 (140),
    // minus the 16 more lands on 2026-01-15 (156).
    // Its one-year mark is 2027-01-15, and 2027-02-01 is later, so the piece is long.
    assert.equal(row.term, "long");
    assert.deepEqual(row.appliedWashLinks, ["S1:R"]);

    // The same link covering only 40 of the 100 units: those 40 units come out first,
    // with the extra basis and the tacked days, and the other 60 come out plain.
    const tranche = ledger({
      accounts: [acct("A", "taxable", "taxpayer")],
      lots: [lot("R", "A", "ACME", 100, "2026-06-20", 4100)],
      dispositions: [sale("S2", "A", "ACME", 100, "2027-02-01", 6000)],
      washLinks: [{
        lossDispositionId: "S1",
        replacementLotId: "R",
        disallowedAmount: 400,
        basisAdjustment: 400,
        units: 40,
        tackedDays: 156,
      }],
    });
    const pieces = matchDispositions(tranche, 2027);
    assert.equal(pieces.length, 2);
    assert.deepEqual(pieces.map((piece) => piece.units), [40, 60]);

    // The 40 linked units: 4,100 x 40/100 = 1,640, plus the 400 of disallowed loss =
    // 2,040 basis; proceeds 6,000 x 40/100 = 2,400; gain 2,400 - 2,040 = 360.
    assert.equal(pieces[0].proceeds, 2400);
    assert.equal(pieces[0].basis, 2040);
    assert.equal(pieces[0].gainLoss, 360);
    assert.deepEqual(pieces[0].appliedWashLinks, ["S1:R"]);
    // Those 40 units are tacked back to 2026-01-15, past its 2027-01-15 mark.
    assert.equal(pieces[0].term, "long");

    // The other 60 units: 4,100 x 60/100 = 2,460 basis; proceeds 6,000 x 60/100 = 3,600;
    // gain 3,600 - 2,460 = 1,140.
    assert.equal(pieces[1].proceeds, 3600);
    assert.equal(pieces[1].basis, 2460);
    assert.equal(pieces[1].gainLoss, 1140);
  });

  it("test_matches_a_real_ledger_read", async () => {
    // The engine reads what the ledger's own read gives back: a lot moved between two
    // accounts, a live sale in the second one, a stale copy that is left out, and a wash
    // link stored beside them.
    const db = await freshDb("lots-match");
    const keyring = await getKeyring(db, { key: KEY });
    const householdId = "lots-match-household";
    const written = (kind, record) => upsertRecord(db, keyring, kind, { householdId, ...record });

    const accountA = await written("accounts", {
      source: "manual-entry",
      sourceRowId: "acct-a",
      name: "Acct A",
      accountType: "taxable",
      owner: "taxpayer",
    });
    const accountB = await written("accounts", {
      source: "manual-entry",
      sourceRowId: "acct-b",
      name: "Acct B",
      accountType: "taxable",
      owner: "spouse",
    });
    const boughtAtA = await written("lots", {
      source: "csv-import",
      sourceRowId: "lot-moved",
      accountId: accountA.id,
      asset: "ACME",
      assetClass: "stock",
      units: 10,
      acquiredAt: "2025-01-10",
      cost: 1000,
      fees: 0,
      acquisitionType: "buy",
      covered: false,
    });
    const keptAtA = await written("lots", {
      source: "csv-import",
      sourceRowId: "lot-kept",
      accountId: accountA.id,
      asset: "ACME",
      assetClass: "stock",
      units: 5,
      acquiredAt: "2026-06-01",
      cost: 500,
      fees: 0,
      acquisitionType: "buy",
      covered: false,
    });
    const moved = await written("transfers", {
      source: "manual-entry",
      sourceRowId: "xfer-1",
      fromAccountId: accountA.id,
      toAccountId: accountB.id,
      asset: "ACME",
      units: 10,
      transferredAt: "2025-06-01",
      lotIds: [boughtAtA.id],
    });
    const live = await written("dispositions", {
      source: "csv-import",
      sourceRowId: "disp-live",
      disposedAt: "2026-02-01",
      proceeds: 2000,
      box: "unknown",
      accountId: accountB.id,
      asset: "ACME",
      units: 10,
    });
    const stale = await written("dispositions", {
      source: "legacy-return:demo-return",
      sourceRowId: "disp-stale",
      disposedAt: "2026-01-05",
      proceeds: 500,
      box: "unknown",
      accountId: accountA.id,
      asset: "ACME",
      units: 5,
      stale_source: true,
    });
    const link = await written("wash_links", {
      source: "csv-import",
      sourceRowId: "wash-1",
      lossDispositionId: live.id,
      replacementLotId: keptAtA.id,
      disallowedAmount: 100,
      basisAdjustment: 100,
      units: 5,
      tackedDays: 30,
      taxYear: 2026,
    });

    const read = await readLedger(db, keyring, { householdId });

    // The ledger's own shape, with the stale copy already gone.
    assert.deepEqual(
      read.accounts.map((account) => account.id).sort(),
      [accountA.id, accountB.id].sort(),
    );
    assert.deepEqual(read.lots.map((record) => record.id).sort(), [boughtAtA.id, keptAtA.id].sort());
    assert.deepEqual(read.dispositions.map((record) => record.id), [live.id]);
    assert.ok(!read.dispositions.some((record) => record.id === stale.id), "the stale copy is left out");
    assert.deepEqual(read.transfers.map((record) => record.id), [moved.id]);
    assert.deepEqual(read.washLinks.map((record) => record.id), [link.id]);
    assert.equal(read.washLinks[0].replacementLotId, keptAtA.id);
    assert.deepEqual(read.incomeItems, []);
    assert.deepEqual(read.carryovers, []);

    const rows = matchDispositions(read, 2026);
    assert.equal(rows.length, 1);
    const row = rows[0];
    assert.equal(row.dispositionId, live.id);
    assert.equal(row.rowId, `${live.id}#1`);
    assert.equal(row.accountId, accountB.id);
    // The units came over from account A with their own lot's id and date.
    assert.equal(row.lotId, boughtAtA.id);
    assert.equal(row.acquiredAt, "2025-01-10");
    assert.equal(row.units, 10);
    // All 10 units of the 1,000 lot: basis 1,000; 2,000 - 1,000 = 1,000 gain.
    assert.equal(row.proceeds, 2000);
    assert.equal(row.basis, 1000);
    assert.equal(row.gainLoss, 1000);
    // 2025-01-10's mark is 2026-01-10, before 2026-02-01.
    assert.equal(row.term, "long");
  });
});

describe("T2b fix: unit precision", () => {
  it("test_fractional_lot_units_carry_their_basis", () => {
    // Two lots of BTC in one account: 0.004 units for $150 (2025-01-10) and 0.01 units
    // for $600 (2025-02-10).
    const built = () => ledger({
      accounts: [acct("A", "taxable", "taxpayer")],
      lots: [
        lot("L1", "A", "BTC", 0.004, "2025-01-10", 150, { assetClass: "digital_asset" }),
        lot("L2", "A", "BTC", 0.01, "2025-02-10", 600, { assetClass: "digital_asset" }),
      ],
      dispositions: [
        sale("S1", "A", "BTC", 0.003, "2025-06-01", 300, { assetClass: "digital_asset" }),
        sale("S2", "A", "BTC", 0.001, "2025-06-02", 100, { assetClass: "digital_asset" }),
      ],
    });
    const rows = matchDispositions(built(), 2025);
    // Two sales, each out of one lot: two rows.
    assert.equal(rows.length, 2);
    assert.equal(rows.filter((row) => row.lotId === null).length, 0, "no unsourced piece");

    // 0.003 of L1's 0.004 units: basis 150 x 0.003/0.004 = 112.5.
    const first = onlyRow(rows, "S1");
    assert.equal(first.lotId, "L1");
    assert.equal(first.units, 0.003);
    assert.equal(first.proceeds, 300);
    assert.equal(first.basis, 112.5);
    // 300 - 112.5 = 187.5.
    assert.equal(first.gainLoss, 187.5);

    // The 0.001 units L1 has left: basis 150 x 0.001/0.004 = 37.5.
    const second = onlyRow(rows, "S2");
    assert.equal(second.lotId, "L1");
    assert.equal(second.units, 0.001);
    assert.equal(second.proceeds, 100);
    assert.equal(second.basis, 37.5);
    // 100 - 37.5 = 62.5.
    assert.equal(second.gainLoss, 62.5);
  });

  it("test_eight_decimal_and_odd_lot_units", () => {
    // A lot of 0.12345678 units bought for $1,000 and sold in full.
    const eight = ledger({
      accounts: [acct("W", "taxable", "taxpayer")],
      lots: [lot("C1", "W", "BTC", 0.12345678, "2024-03-01", 1000, { assetClass: "digital_asset" })],
      dispositions: [
        sale("S1", "W", "BTC", 0.12345678, "2026-01-15", 1200, { assetClass: "digital_asset" }),
      ],
    });
    const eightRows = matchDispositions(eight, 2026);
    assert.equal(eightRows.length, 1, "the whole of one lot is one row, with no piece left over");
    const row = eightRows[0];
    assert.equal(row.lotId, "C1");
    assert.equal(row.units, 0.12345678);
    // The whole lot: basis 1,000.
    assert.equal(row.basis, 1000);
    // 1,200 - 1,000 = 200 gain.
    assert.equal(row.gainLoss, 200);

    // 0.497 units bought for $500 and sold in full: 0.497, not 0.5 and not 0.49.
    const odd = ledger({
      accounts: [acct("W", "taxable", "taxpayer")],
      lots: [lot("C2", "W", "BTC", 0.497, "2024-03-01", 500, { assetClass: "digital_asset" })],
      dispositions: [
        sale("S1", "W", "BTC", 0.497, "2026-01-15", 600, { assetClass: "digital_asset" }),
      ],
    });
    const oddRows = matchDispositions(odd, 2026);
    assert.equal(oddRows.length, 1);
    const oddRow = oddRows[0];
    assert.equal(oddRow.lotId, "C2");
    assert.equal(oddRow.units, 0.497);
    assert.notEqual(oddRow.units, 0.5);
    assert.notEqual(oddRow.units, 0.49);
    // The whole lot: basis 500.
    assert.equal(oddRow.basis, 500);
    // 600 - 500 = 100 gain.
    assert.equal(oddRow.gainLoss, 100);
  });

  it("test_crumb_units_stay_on_the_lot", () => {
    // One unit bought for $100, sold in two pieces: 0.333333 and the 0.666667 left.
    const built = ledger({
      accounts: [acct("A", "taxable", "taxpayer")],
      lots: [lot("L1", "A", "ACME", 1, "2025-01-10", 100)],
      dispositions: [
        sale("S1", "A", "ACME", 0.333333, "2025-06-01", 40),
        sale("S2", "A", "ACME", 0.666667, "2025-06-02", 80),
      ],
    });
    const rows = matchDispositions(built, 2025);
    assert.equal(rows.length, 2);
    assert.equal(rows.filter((row) => row.lotId === null).length, 0, "no phantom piece nobody can source");

    // 0.333333 of the 1 unit: basis 100 x 0.333333 = 33.3333, to cents 33.33.
    const first = onlyRow(rows, "S1");
    assert.equal(first.units, 0.333333);
    assert.equal(first.basis, 33.33);
    // 40 - 33.33 = 6.67.
    assert.equal(first.gainLoss, 6.67);

    // The rest comes out of the same lot: basis 100 x 0.666667 = 66.6667, to cents 66.67.
    const second = onlyRow(rows, "S2");
    assert.equal(second.lotId, "L1");
    assert.equal(second.units, 0.666667);
    assert.equal(second.basis, 66.67);
    // 80 - 66.67 = 13.33.
    assert.equal(second.gainLoss, 13.33);

    // A lot of 0.333333 units sold whole is one row of exactly those units.
    const small = ledger({
      accounts: [acct("W", "taxable", "taxpayer")],
      lots: [lot("C1", "W", "BTC", 0.333333, "2024-03-01", 33.3333, { assetClass: "digital_asset" })],
      dispositions: [
        sale("S1", "W", "BTC", 0.333333, "2026-01-15", 40, { assetClass: "digital_asset" }),
      ],
    });
    const smallRows = matchDispositions(small, 2026);
    assert.equal(smallRows.length, 1, "no unsourced piece beside the whole lot");
    assert.equal(smallRows[0].lotId, "C1");
    assert.equal(smallRows[0].units, 0.333333);
    // The whole lot: basis 33.3333, to cents 33.33.
    assert.equal(smallRows[0].basis, 33.33);
    // 40 - 33.33 = 6.67.
    assert.equal(smallRows[0].gainLoss, 6.67);
  });

  it("test_long_term_starts_the_day_after_acquisition", () => {
    // Long-term means held MORE than one year, and the year starts the day after the
    // acquisition: the anniversary day itself is still short.
    assert.equal(isLongTerm("2024-02-29", "2025-03-01"), true, "2025 has no 29 February: the year runs out at the end of 2025-02-28");
    assert.equal(isLongTerm("2024-02-29", "2025-02-28"), false);
    assert.equal(isLongTerm("2024-02-28", "2025-02-28"), false);
    assert.equal(isLongTerm("2024-02-28", "2025-03-01"), true);
    assert.equal(isLongTerm("2025-01-10", "2026-01-10"), false);
    assert.equal(isLongTerm("2025-01-10", "2026-01-11"), true);
    // A date that is not a real calendar date is no holding period at all.
    assert.equal(isLongTerm("VARIOUS", "2025-03-01"), null);

    // The same dates read off a matched row: one unit of a $100 lot, sold for $150.
    const termOf = (acquiredAt, disposedAt) => {
      const built = ledger({
        accounts: [acct("A", "taxable", "taxpayer")],
        lots: [lot("L1", "A", "ACME", 1, acquiredAt, 100)],
        dispositions: [sale("S1", "A", "ACME", 1, disposedAt, 150)],
      });
      const row = onlyRow(matchDispositions(built, Number(disposedAt.slice(0, 4))), "S1");
      // The whole unit: basis 100; 150 - 100 = 50 gain.
      assert.equal(row.basis, 100);
      assert.equal(row.gainLoss, 50);
      return row.term;
    };

    // Acquired 2024-02-29: the year runs out at the end of 2025-02-28.
    assert.equal(termOf("2024-02-29", "2025-02-28"), "short");
    assert.equal(termOf("2024-02-29", "2025-03-01"), "long");
    // Acquired 2024-02-28: the anniversary day 2025-02-28 is not enough.
    assert.equal(termOf("2024-02-28", "2025-02-28"), "short");
    assert.equal(termOf("2024-02-28", "2025-03-01"), "long");
    // Acquired 2025-01-10: the anniversary day is short, the day after is long.
    assert.equal(termOf("2025-01-10", "2026-01-10"), "short");
    assert.equal(termOf("2025-01-10", "2026-01-11"), "long");
  });
});