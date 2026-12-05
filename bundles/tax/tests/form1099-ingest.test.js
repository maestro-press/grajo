#!/usr/bin/env node

/**
 * Crow Tax — T3b: the 1099-B and 1099-DA ingest (field-first, summary-entry fallback,
 * consolidated-statement text behind the totals-tie gate).
 *
 * Every value is synthetic (invented issuers, invented tickers, round figures), and every
 * expected number has its arithmetic in the comment above it. The statement text is a
 * synthetic layout: the layout of a real broker's statement is UNVERIFIED (t0-facts C.4).
 *
 * Run: node --test tests/form1099-ingest.test.js
 */

import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  parse1099B,
  parse1099DA,
  parse1099Summary,
  parse1099Text,
  ingest1099Pdf,
} from "../engine/ingest/form1099-b-da.js";
import { ImportRefusedError } from "../engine/importers/common.js";
import { importCoinbaseHistory, HEADER_LAYOUTS } from "../engine/importers/coinbase-history.js";
import { validateRecord } from "../engine/ledger-schema.js";
import { matchDispositions } from "../engine/lots/match.js";
import { classify8949 } from "../engine/lots/classify8949.js";
import { acct, ledger as book } from "./helpers/lots-builders.js";
import { createDbClient } from "../server/db.js";
import { initTaxTables } from "../server/init-tables.js";
import { getKeyring } from "../server/at-rest.js";
import { ensureLedgerSchema, readLedger, upsertRecord, storeImportedRecords } from "../server/ledger-db.js";

const KEY = "test-key-aaaaaaaaaaaaaaaa";
const ROOT = mkdtempSync(join(tmpdir(), "crow-tax-1099-"));
process.env.CROW_HOME = join(ROOT, "home");
mkdirSync(process.env.CROW_HOME, { recursive: true });

const opened = [];
after(() => {
  for (const db of opened) { try { db.close(); } catch { /* already closed */ } }
  try { rmSync(ROOT, { recursive: true, force: true }); } catch { /* best effort */ }
});

let counted = 0;
async function freshLedger(name) {
  const db = createDbClient(join(ROOT, `${name}-${++counted}.db`));
  opened.push(db);
  await initTaxTables(db);
  await ensureLedgerSchema(db);
  const keyring = await getKeyring(db, { key: KEY });
  const householdId = `${name}-household`;
  const account = await upsertRecord(db, keyring, "accounts", {
    householdId, source: "manual-entry", sourceRowId: "acct-1", name: "Brokerage", accountType: "taxable", owner: "taxpayer",
  });
  return {
    accountId: account.id,
    read: () => readLedger(db, keyring, { householdId }),
    store: (result) => storeImportedRecords(db, keyring, { householdId, records: result.records }),
    upsert: (kind, record) => upsertRecord(db, keyring, kind, { householdId, ...record }),
  };
}

const dispositions = (result) => result.records.filter((entry) => entry.kind === "dispositions").map((entry) => entry.record);
const only = (result) => {
  const list = dispositions(result);
  assert.equal(list.length, 1, "exactly one disposition");
  return list[0];
};
const reasonsOf = (record) => (record.needsReview ?? []).join(" | ");

/** The rows of one year through the matcher and the 8949 classifier, as a filer would see them. */
function filed(records, year = 2026) {
  const rows = records.map((record, index) => ({ id: `d${index}`, accountId: "A", ...record }));
  const matched = matchDispositions(book({ accounts: [acct("A", "taxable", "taxpayer")], dispositions: rows }), year);
  return classify8949(matched).rows;
}

const B_ROW = {
  box1a: "10 sh ACME CORP", symbol: "ACME", quantity: 10,
  box1b: "2026-01-10", box1c: "2026-03-15", box1d: "1,500.00", box1e: "1,200.00",
  box2: "short", box12: true, box5: false, code: "A",
};
const B_ENTRY = (...rows) => ({ taxYear: 2026, payer: "Example Brokerage LLC", rows });
const DA_ROW = {
  box1a: "TKNA", box1b: "Token A", box1c: 2, box1d: "2026-02-01", box1e: "2026-06-01",
  box1f: "5,000.00", box1g: "3,000.00", box2: true, box6: "short", box9: false, code: "G",
};
const DA_ENTRY = (...rows) => ({ taxYear: 2026, payer: "Example Digital Exchange", rows });

describe("1099-B rows: covered, noncovered, wash sale", () => {
  it("test_1099b_covered_noncovered_wash", () => {
    const result = parse1099B(B_ENTRY(
      B_ROW,
      // Noncovered: box 5 checked, basis reported to the IRS unchecked, no basis printed.
      { box1a: "5 sh OLDCO INC", symbol: "OLDCO", quantity: 5, box1b: "2024-05-01", box1c: "2026-04-01", box1d: "800.00", box5: true, box12: false, code: "E" },
      // Wash sale: proceeds 500 - basis 650 + disallowed 150 = 0 gain or loss.
      { box1a: "20 sh WASHCO", symbol: "WASHCO", quantity: 20, box1b: "2026-02-01", box1c: "2026-02-20", box1d: "500.00", box1e: "650.00", box1g: "150.00", box2: "short", box12: true, box5: false, code: "A" },
    ), { accountId: "A" });
    assert.equal(result.records.length, 3);
    assert.deepEqual(result.needsClassification, []);

    const [covered, noncovered, wash] = dispositions(result);
    assert.equal(covered.reportedForm, "1099-B");
    assert.equal(covered.disposedAt, "2026-03-15");
    assert.equal(covered.acquiredAt, "2026-01-10");
    assert.equal(covered.proceeds, 1500);
    assert.equal(covered.reportedBasis, 1200);
    assert.equal(covered.basisReported, true);
    assert.equal(covered.term, "short");
    assert.equal(covered.box, "A");
    assert.equal(covered.units, 10);
    assert.equal(covered.asset, "ACME");
    for (const record of dispositions(result)) validateRecord("dispositions", record);

    // Noncovered: no basis is invented, the term comes from the broker's code E.
    assert.equal(noncovered.box, "E");
    assert.equal(noncovered.term, "long");
    assert.equal(noncovered.basisReported, false);
    assert.equal(noncovered.reportedBasis, undefined);
    assert.equal(noncovered.needsBasis, true);
    assert.match(reasonsOf(noncovered), /basis/i);

    // Wash: code W carries the positive disallowed amount.
    assert.deepEqual(wash.adjustments, [{ code: "W", amount: 150 }]);

    // Through the engine: covered row is box A with gain 1500-1200 = 300; wash row is box A
    // with codes W and gain 500-650+150 = 0; the noncovered row is held for its basis.
    const rows = filed(dispositions(result));
    const a = rows.filter((row) => row.box === "A");
    assert.equal(a.length, 2);
    assert.equal(a.find((row) => row.proceeds === 1500).gainLoss, 300);
    const washRow = a.find((row) => row.proceeds === 500);
    assert.equal(washRow.codes, "W");
    assert.equal(washRow.gainLoss, 0);
    assert.equal(washRow.blocked, false);
    assert.ok(rows.find((row) => row.proceeds === 800).blocked, "no basis: it cannot be filed yet");
    assert.ok(result.needsReview.some((entry) => /basis/i.test(entry.reason)));
  });

  it("box 12 unchecked is box B even when a basis is printed", () => {
    // 1,000 proceeds, 700 basis shown, box 12 unchecked, short: box B (not A).
    const result = parse1099B(B_ENTRY({ ...B_ROW, box1d: "1,000.00", box1e: "700.00", box12: false, code: "B" }), { accountId: "A" });
    const record = only(result);
    assert.equal(record.basisReported, false);
    assert.equal(record.reportedBasis, 700);
    assert.equal(record.box, "B");
    assert.equal(filed([record])[0].box, "B");
  });

  it("an unreadable amount hands the row back and invents nothing", () => {
    const result = parse1099B(B_ENTRY({ ...B_ROW, box1d: "twelve" }), { accountId: "A" });
    assert.equal(result.records.length, 0);
    assert.equal(result.needsClassification.length, 1);
    assert.match(result.needsClassification[0].reason, /proceeds/i);
  });

  it("accrued market discount, a loss the form does not allow and an ordinary box all go to review", () => {
    const result = parse1099B(B_ENTRY(
      { ...B_ROW, box1f: "12.00" },
      { ...B_ROW, box1e: "1,700.00", box7: true, box1a: "1 sh OTHER", symbol: "OTHR" },
      { ...B_ROW, box1a: "1 sh THIRD", symbol: "THRD", box2: "ordinary", code: undefined },
    ), { accountId: "A" });
    const [discount, lossNot, ordinary] = dispositions(result);
    assert.equal(discount.marketDiscount, 12);
    assert.match(reasonsOf(discount), /market discount/i);
    assert.match(reasonsOf(lossNot), /loss/i);
    assert.match(reasonsOf(ordinary), /ordinary/i);
    assert.equal(ordinary.term, undefined);
  });

  it("a 1099-B row whose code and box 2 disagree is not given a term", () => {
    const record = only(parse1099B(B_ENTRY({ ...B_ROW, box2: "long", code: "A" }), { accountId: "A" }));
    assert.equal(record.term, undefined);
    assert.equal(record.box, "unknown");
    assert.match(reasonsOf(record), /disagree|differ/i);
  });
});

describe("unknown holding period (code X and Y)", () => {
  it("test_xy_unknown_term_needs_review", () => {
    const b = only(parse1099B(B_ENTRY({ ...B_ROW, box2: undefined, box1b: "", box12: false, box5: true, code: "X" }), { accountId: "A" }));
    assert.equal(b.box, "unknown");
    assert.equal(b.term, undefined);
    assert.equal(b.acquiredAt, undefined);
    assert.match(reasonsOf(b), /holding period/i);
    const rowB = filed([b])[0];
    assert.equal(rowB.box, null);
    assert.equal(rowB.blocked, true);

    const da = only(parse1099DA(DA_ENTRY({ ...DA_ROW, box6: undefined, box1d: "", box2: false, box9: true, code: "Y" }), { accountId: "A" }));
    assert.equal(da.box, "unknown");
    assert.equal(da.term, undefined);
    assert.match(reasonsOf(da), /holding period/i);
    assert.equal(filed([da])[0].blocked, true);
  });
});

describe("VARIOUS acquisition dates", () => {
  it("test_various_goes_to_review_and_is_never_guessed", () => {
    const record = only(parse1099B(B_ENTRY({ ...B_ROW, box1b: "VARIOUS" }), { accountId: "A" }));
    assert.equal(record.acquiredAt, undefined);
    assert.equal(record.term, "short", "the broker's own box 2 is kept");
    assert.match(reasonsOf(record), /various/i);
    const row = filed([record])[0];
    assert.equal(row.blocked, true);
    assert.equal(row.acquiredColumn, "VARIOUS");
  });

  it("with no broker term either, the term is unknown", () => {
    const record = only(parse1099B(B_ENTRY({ ...B_ROW, box1b: "Various", box2: undefined, code: undefined }), { accountId: "A" }));
    assert.equal(record.term, undefined);
    assert.match(reasonsOf(record), /holding period/i);
  });
});

describe("1099-DA rows", () => {
  it("test_1099da_boxes_reported_basis", () => {
    const result = parse1099DA(DA_ENTRY(
      // Box 2 checked, short: G. Gain 5000 - 3000 = 2000.
      DA_ROW,
      // Box 2 checked, long: J.
      { ...DA_ROW, box1a: "TKNB", box1d: "2024-01-01", box6: "long", code: "J" },
      // Box 2 unchecked, basis shown, short: H.
      { ...DA_ROW, box1a: "TKNC", box2: false, code: "H" },
      // Box 2 unchecked, long: K, and box 9 noncovered with no basis printed.
      { ...DA_ROW, box1a: "TKND", box1d: "", box1g: "", box2: false, box9: true, box6: "long", code: "K" },
    ), { accountId: "A" });
    assert.equal(result.records.length, 4);
    const [g, j, h, k] = dispositions(result);
    assert.deepEqual([g.box, j.box, h.box, k.box], ["G", "J", "H", "K"]);
    assert.equal(g.reportedForm, "1099-DA");
    assert.equal(g.assetClass, "digital_asset");
    assert.equal(g.asset, "TKNA");
    assert.equal(g.units, 2);
    assert.equal(g.proceedsAre, "gross", "the form reports gross proceeds");
    assert.equal(g.basisReported, true);
    assert.equal(h.basisReported, false);
    assert.equal(h.reportedBasis, 3000);
    assert.equal(k.reportedBasis, undefined);
    assert.equal(k.needsBasis, true);
    assert.equal(k.acquiredAt, undefined, "a blank acquired date stays blank on a noncovered row");
    for (const record of dispositions(result)) validateRecord("dispositions", record);

    const rows = filed(dispositions(result));
    assert.equal(rows.find((row) => row.box === "G").gainLoss, 2000);
    assert.equal(rows.find((row) => row.box === "H").blocked, false);
    assert.ok(rows.find((row) => row.box === "K").blocked);
  });

  it("wash sale in box 1i becomes code W; accrued market discount in 1h is flagged", () => {
    const record = only(parse1099DA(DA_ENTRY({ ...DA_ROW, box1g: "5,400.00", box1i: "400.00", box1h: "3.50" }), { accountId: "A" }));
    // Proceeds 5000 - basis 5400 + disallowed 400 = 0.
    // The D code (amount 0, nothing invented) keeps the row off Exception 1 until it is settled.
    assert.deepEqual(record.adjustments, [{ code: "W", amount: 400 }, { code: "D", amount: 0 }]);
    assert.equal(record.marketDiscount, 3.5);
    assert.match(reasonsOf(record), /market discount/i);
    assert.equal(classify8949([{ ...matchDispositions(book({ accounts: [acct("A", "taxable", "taxpayer")], dispositions: [{ id: "x", accountId: "A", ...record }] }), 2026)[0] }]).rows[0].gainLoss, 0);
  });

  it("box 2 and box 9 that contradict each other are held for review", () => {
    const record = only(parse1099DA(DA_ENTRY({ ...DA_ROW, box2: true, box9: true }), { accountId: "A" }));
    assert.match(reasonsOf(record), /noncovered/i);
  });

  it("a sale with no proceeds is kept with the proceeds missing, never as zero", () => {
    const record = only(parse1099DA(DA_ENTRY({ ...DA_ROW, box1f: "" }), { accountId: "A" }));
    assert.equal(record.proceeds, null);
    assert.ok(record.needsReview.includes("proceeds_missing"));
    validateRecord("dispositions", record);
  });
});

describe("1099 summary entry (the guided-entry fallback)", () => {
  it("test_summary_entry_fallback", () => {
    const result = parse1099Summary({
      form: "1099-B", taxYear: 2026, payer: "Example Brokerage LLC",
      boxes: [
        { code: "A", proceeds: "10,000.00", basis: "8,000.00", washDisallowed: "100.00", transactions: 12 },
        { code: "E", proceeds: "4,000.00" },
        { code: "X", proceeds: "250.00", basis: "200.00" },
      ],
    }, { accountId: "A" });
    const [a, e, x] = dispositions(result);
    assert.equal(a.box, "A");
    assert.equal(a.term, "short");
    assert.equal(a.proceeds, 10000);
    assert.equal(a.reportedBasis, 8000);
    assert.deepEqual(a.adjustments, [{ code: "W", amount: 100 }, { code: "M", amount: 0 }]);
    assert.equal(a.isSummary, true);
    assert.equal(a.disposedAt, "2026-12-31");
    assert.ok(a.checkBeforeFiling.some((note) => /twice|double/i.test(note)));
    assert.ok(a.checkBeforeFiling.some((note) => /no sale date/i.test(note)));
    assert.equal(e.box, "E");
    assert.equal(e.reportedBasis, undefined);
    assert.match(reasonsOf(e), /basis/i);
    assert.equal(x.box, "unknown");
    assert.match(reasonsOf(x), /holding period/i);
    for (const record of dispositions(result)) validateRecord("dispositions", record);
    // 10000 - 8000 + 100 = 2100.
    assert.equal(filed([a])[0].gainLoss, 2100);
  });

  it("a 1099-DA summary maps G/H/J/K/Y and refuses a code of the other form", () => {
    const ok = parse1099Summary({ form: "1099-DA", taxYear: 2026, boxes: [{ code: "H", proceeds: "900.00", basis: "500.00" }, { code: "Y", proceeds: "10.00" }] }, { accountId: "A" });
    const [h, y] = dispositions(ok);
    assert.equal(h.box, "H");
    assert.equal(h.reportedForm, "1099-DA");
    assert.equal(y.box, "unknown");
    const bad = parse1099Summary({ form: "1099-DA", taxYear: 2026, boxes: [{ code: "A", proceeds: "5.00" }] }, { accountId: "A" });
    assert.equal(bad.records.length, 0);
    assert.equal(bad.needsClassification.length, 1);
  });

  it("a summary with no year or no account is refused in plain words", () => {
    assert.throws(() => parse1099Summary({ form: "1099-B", boxes: [] }, { accountId: "A" }), ImportRefusedError);
    assert.throws(() => parse1099Summary({ form: "1099-B", taxYear: 2026, boxes: [] }, {}), ImportRefusedError);
  });
});

// A synthetic consolidated-statement layout, the way the existing positional extraction
// writes it (cells joined by " | "). A real broker's layout is UNVERIFIED.
const STATEMENT = [
  "Example Brokerage LLC | Form 1099-B | Tax year 2026",
  "Short-term transactions for covered tax lots (Box A)",
  "Description | Quantity | Acquired | Sold | Proceeds | Basis | Market discount | Wash sale | Gain/loss",
  "ACME CORP | 10 | 01/10/2026 | 03/15/2026 | 1,500.00 | 1,200.00 | 0.00 | 0.00 | 300.00",
  "WASHCO | 20 | 02/01/2026 | 02/20/2026 | 500.00 | 650.00 | 0.00 | 150.00 | 0.00",
  "Box A total | 2,000.00 | 1,850.00 | 0.00 | 150.00 | 300.00",
  "Long-term transactions for noncovered tax lots (Box E)",
  "OLDCO | 5 | 05/01/2024 | 04/01/2026 | 800.00 | 0.00 | 0.00 | 0.00 | 0.00",
  "Box E total | 800.00 | 0.00 | 0.00 | 0.00 | 0.00",
  "Box X / undetermined term",
  "MYSTERY | 1 | VARIOUS | 05/05/2026 | 100.00 | 60.00 | 0.00 | 0.00 | 40.00",
  "Box X total | 100.00 | 60.00 | 0.00 | 0.00 | 40.00",
].join("\n");

describe("consolidated statement text behind the totals-tie gate", () => {
  it("accepts detail rows whose sums tie to every box total", () => {
    const result = parse1099Text(STATEMENT, { accountId: "A" });
    assert.equal(result.refused, undefined);
    assert.equal(result.records.length, 4);
    assert.deepEqual(result.tie.map((entry) => [entry.box, entry.ok]), [["A", true], ["E", true], ["X", true]]);
    const list = dispositions(result);
    const acme = list.find((record) => record.proceeds === 1500);
    assert.equal(acme.box, "A");
    assert.equal(acme.acquiredAt, "2026-01-10");
    assert.equal(acme.disposedAt, "2026-03-15");
    assert.deepEqual(list.find((record) => record.proceeds === 500).adjustments, [{ code: "W", amount: 150 }]);
    // Box E is noncovered: the 0.00 printed in the basis column is not taken as a basis.
    const old = list.find((record) => record.proceeds === 800);
    assert.equal(old.box, "E");
    assert.equal(old.reportedBasis, undefined);
    assert.equal(old.needsBasis, true);
    // Box X: unknown term, VARIOUS, both go to review.
    const mystery = list.find((record) => record.proceeds === 100);
    assert.equal(mystery.box, "unknown");
    assert.equal(mystery.acquiredAt, undefined);
    assert.match(reasonsOf(mystery), /holding period/i);
    assert.match(reasonsOf(mystery), /various/i);
  });

  it("test_totals_tie_refusal: a detail row that does not add up refuses the detail", () => {
    const broken = STATEMENT.replace("1,500.00 | 1,200.00 | 0.00 | 0.00 | 300.00", "1,400.00 | 1,200.00 | 0.00 | 0.00 | 200.00");
    const result = parse1099Text(broken, { accountId: "A" });
    assert.equal(result.refused, true);
    assert.equal(result.records.length, 0, "nothing is imported");
    assert.match(result.message, /summary/i);
    assert.match(result.message, /Box A/);
    assert.match(result.message, /did not add up|do not add up|does not add up|did not match/i);
    const a = result.tie.find((entry) => entry.box === "A");
    assert.equal(a.ok, false);
    assert.equal(a.mismatches[0].field, "proceeds");
    assert.deepEqual([a.mismatches[0].rows, a.mismatches[0].statement], [1900, 2000]);
  });

  it("a statement with detail rows but no box total is refused", () => {
    const noTotal = STATEMENT.split("\n").filter((line) => !line.startsWith("Box E total")).join("\n");
    const result = parse1099Text(noTotal, { accountId: "A" });
    assert.equal(result.refused, true);
    assert.equal(result.records.length, 0);
    assert.match(result.message, /Box E/);
  });

  it("a box total with no detail rows under it is refused", () => {
    const noRows = STATEMENT.split("\n").filter((line) => !line.startsWith("OLDCO")).join("\n");
    const result = parse1099Text(noRows, { accountId: "A" });
    assert.equal(result.refused, true);
    assert.match(result.message, /Box E/);
  });

  it("text with no recognisable transactions is refused, not imported empty", () => {
    const result = parse1099Text("Nothing here\nJust words", { accountId: "A" });
    assert.equal(result.refused, true);
    assert.equal(result.records.length, 0);
  });

  it("a refusal offers the printed box totals for the summary entry instead of importing them", () => {
    const broken = STATEMENT.replace("WASHCO | 20", "WASHCO | 21").replace("500.00 | 650.00 | 0.00 | 150.00 | 0.00", "400.00 | 650.00 | 0.00 | 150.00 | 0.00");
    const result = parse1099Text(broken, { accountId: "A" });
    assert.equal(result.refused, true);
    assert.equal(result.records.length, 0);
    const a = result.statementTotals.find((entry) => entry.code === "A");
    assert.deepEqual([a.proceeds, a.basis, a.washDisallowed], [2000, 1850, 150]);
  });

  it("ingest1099Pdf reads text with the existing extractor and applies the same gate", async () => {
    const ok = await ingest1099Pdf(Buffer.from("pdf"), { accountId: "A", extractText: async () => STATEMENT });
    assert.equal(ok.records.length, 4);
    const unreadable = await ingest1099Pdf(Buffer.from("pdf"), { accountId: "A", extractText: async () => { throw new Error("no pdf reader"); } });
    assert.equal(unreadable.refused, true);
    assert.match(unreadable.message, /summary/i);
    assert.equal(unreadable.records.length, 0);
  });
});

// A history CSV row for a sale of the same coin the 1099-DA reports.
const V4_HEADER = HEADER_LAYOUTS.v4.join(",");
const historyCsv = (...rows) => [V4_HEADER, ...rows.map((cells) => cells.map((cell) => `"${cell}"`).join(","))].join("\n") + "\n";

describe("a 1099 and a broker CSV for the same sales", () => {
  // The 1099-DA row: 2 TKNA sold 2026-06-01 for 5,000.00. The history CSV: the same sale.
  const csv = () => importCoinbaseHistory(
    historyCsv(
      ["h-1", "2026-01-05 10:00:00 UTC", "Buy", "TKNA", "2", "USD", "1500", "3000.00", "3010.00", "10.00", "Bought 2 TKNA for $3,000.00 USD"],
      ["h-2", "2026-06-01 10:00:00 UTC", "Sell", "TKNA", "2", "USD", "2500", "5000.00", "4990.00", "10.00", "Sold 2 TKNA for $5,000.00 USD"],
    ),
    { accountId: "ACCT" },
  );
  const form = (accountId) => parse1099DA(DA_ENTRY({ ...DA_ROW, box1f: "5,000.00" }), { accountId });

  it("test_pdf_and_csv_same_sales_not_doubled (CSV first)", async () => {
    const lg = await freshLedger("csv-first");
    await lg.store({ records: csv().records.map((entry) => ({ ...entry, record: { ...entry.record, accountId: lg.accountId } })) });
    const before = (await lg.read()).dispositions.length;
    assert.equal(before, 1);
    const stored = await lg.store(parse1099DA(DA_ENTRY({ ...DA_ROW, box1f: "5,000.00", box1g: "3,200.00" }), { accountId: lg.accountId }));
    assert.equal(stored.duplicates.length, 0, "the form wins: nothing is held");
    assert.equal(stored.replaced.length, 1);
    const sales = (await lg.read()).dispositions;
    assert.equal(sales.length, 1, "one sale, not two");
    // The survivor is the broker's record: box G, the form's basis (not the CSV's 3,010).
    assert.equal(sales[0].reportedForm, "1099-DA");
    assert.equal(sales[0].box, "G");
    assert.equal(sales[0].basisReported, true);
    assert.equal(sales[0].reportedBasis, 3200);
  });

  it("test_pdf_and_csv_same_sales_not_doubled (1099 first)", async () => {
    const lg = await freshLedger("form-first");
    await lg.store(form(lg.accountId));
    const stored = await lg.store({ records: csv().records.map((entry) => ({ ...entry, record: { ...entry.record, accountId: lg.accountId } })) });
    assert.equal(stored.duplicates.filter((entry) => entry.kind === "dispositions").length, 1);
    const after = await lg.read();
    assert.equal(after.dispositions.length, 1);
    assert.equal(after.dispositions[0].reportedForm, "1099-DA", "the form's record is the one kept");
  });

  it("re-importing the same 1099 updates in place and does not double", async () => {
    const lg = await freshLedger("reimport");
    await lg.store(form(lg.accountId));
    const again = await lg.store(form(lg.accountId));
    assert.equal(again.duplicates.length, 0);
    assert.equal((await lg.read()).dispositions.length, 1);
  });

  it("two identical rows on one statement are two sales", async () => {
    const lg = await freshLedger("twins");
    const stored = await lg.store(parse1099DA(DA_ENTRY(DA_ROW, DA_ROW), { accountId: lg.accountId }));
    assert.equal(stored.written.length, 2);
    assert.equal((await lg.read()).dispositions.length, 2);
  });
});


/* ================= T3b review fixes (Opus BLOCK at bc7e9a48d) ================= */

const mini = (...lines) => ["Example | Form 1099-B | Tax year 2026", ...lines].join("\n");
const ACME = "ACME | 10 | 01/10/2026 | 03/15/2026 | 1,500.00 | 1,200.00 | 0.00 | 0.00 | 300.00";
const OLDCO = "OLDCO | 5 | 05/01/2025 | 04/01/2026 | 9,800.00 | 100.00 | 0.00 | 0.00 | 9,700.00";

describe("C1/M5: the tie gate cannot be passed by dropping a section", () => {
  it("rows under a heading with no box letter are refused, not dropped", () => {
    const text = mini("Short-term covered (Box A)", ACME, "Box A total | 1,500.00 | 1,200.00 | 0.00 | 0.00 | 300.00",
      "Short-term transactions for noncovered tax lots", OLDCO,
      "Total short-term noncovered | 9,800.00 | 100.00 | 0.00 | 0.00 | 9,700.00");
    const result = parse1099Text(text, { accountId: "A" });
    assert.equal(result.refused, true);
    assert.equal(result.records.length, 0);
  });

  it("a heading with no box letter ends the section above it", () => {
    const text = mini("Short-term covered (Box A)", ACME,
      "Short-term transactions for noncovered tax lots", OLDCO,
      "Box A total | 1,500.00 | 1,200.00 | 0.00 | 0.00 | 300.00");
    const result = parse1099Text(text, { accountId: "A" });
    assert.equal(result.refused, true);
    assert.equal(result.records.length, 0);
  });

  it("a detail-shaped row after a box total, outside any section, is refused", () => {
    const text = mini("Short-term covered (Box A)", ACME, "Box A total | 1,500.00 | 1,200.00 | 0.00 | 0.00 | 300.00", OLDCO);
    assert.equal(parse1099Text(text, { accountId: "A" }).refused, true);
  });

  it("a total line the parser does not recognise is refused", () => {
    const text = mini("Short-term covered (Box A)", ACME, "Box A total | 1,500.00 | 1,200.00 | 0.00 | 0.00 | 300.00",
      "Total short-term noncovered | 9,800.00 | 100.00 | 0.00 | 0.00 | 9,700.00");
    assert.equal(parse1099Text(text, { accountId: "A" }).refused, true);
  });

  it("a box total with blank proceeds or basis ties nothing and is refused", () => {
    for (const total of ["Box A total |  | 1,200.00 | 0.00 | 0.00 | 300.00", "Box A total | 1,500.00 |  | 0.00 | 0.00 | 300.00"]) {
      const result = parse1099Text(mini("Short-term covered (Box A)", ACME, total), { accountId: "A" });
      assert.equal(result.refused, true, total);
      assert.equal(result.records.length, 0);
    }
  });
});

describe("H1/M1: a box total never stands beside the sales it stands for", () => {
  const summary = (existing) => parse1099Summary(
    { form: "1099-DA", taxYear: 2026, payer: "Example Digital Exchange", boxes: [{ code: "G", proceeds: "5000", basis: "3010" }] },
    { accountId: "A", existing },
  );
  it("blocks while the account holds unreported sales in that year", () => {
    const [row] = dispositions(summary([{ accountId: "A", disposedAt: "2026-06-01", reportedForm: "none", proceeds: 5000 }]));
    assert.match(reasonsOf(row), /one by one|twice|already/i);
    assert.equal(filed([row])[0].blocked, true);
  });
  it("blocks while per-row 1099 rows from the same payer are held", () => {
    const [row] = dispositions(summary([{ accountId: "A", disposedAt: "2026-06-01", reportedForm: "1099-DA", payer: "Example Digital Exchange", proceeds: 5000 }]));
    assert.match(reasonsOf(row), /one by one|twice|already/i);
  });
  it("another account or another year does not trigger it", () => {
    const [row] = dispositions(summary([{ accountId: "Z", disposedAt: "2026-06-01", reportedForm: "none" }, { accountId: "A", disposedAt: "2025-06-01", reportedForm: "none" }]));
    assert.doesNotMatch(reasonsOf(row), /one by one|twice|already/i);
  });
  it("per-row rows are blocked when a summary for the same payer and year is already held", () => {
    const stored = dispositions(summary())[0];
    const result = parse1099DA(DA_ENTRY(DA_ROW), { accountId: "A", existing: [{ ...stored, accountId: "A" }] });
    assert.match(reasonsOf(only(result)), /box total|summary/i);
  });
  it("a box total always needs its attached statement (code M, Exception 2) and is blocked until then", () => {
    const [row] = dispositions(summary());
    assert.ok(row.adjustments.some((a) => a.code === "M" && a.amount === 0));
    assert.match(reasonsOf(row), /attached statement|Exception 2/i);
    const out = filed([row])[0];
    assert.equal(out.blocked, true);
    assert.match(out.codes, /M/);
  });
});

describe("H2/M4: the broker's form wins over a CSV for the same sale, keeping the sale's links", () => {
  const csvSales = (accountId, day = "2026-06-01") => importCoinbaseHistory(
    historyCsv(
      ["h-1", "2026-01-05 10:00:00 UTC", "Buy", "TKNA", "2", "USD", "1500", "3000.00", "3010.00", "10.00", "Bought"],
      ["h-2", `${day} 10:00:00 UTC`, "Sell", "TKNA", "2", "USD", "2500", "5000.00", "4990.00", "10.00", "Sold"],
    ), { accountId },
  );
  const form = (accountId, extra = {}) => parse1099DA(DA_ENTRY({ ...DA_ROW, box1g: "3,200.00", ...extra }), { accountId });

  it("the replaced row keeps its id, so a wash link and the named lots stay attached", async () => {
    const lg = await freshLedger("replace-links");
    await lg.store(csvSales(lg.accountId));
    const [before] = (await lg.read()).dispositions;
    await lg.upsert("dispositions", { ...before, matchedLots: [{ lotId: "lot-1", units: 2 }], idMethod: "specific" });
    await lg.upsert("wash_links", { source: "manual-entry", sourceRowId: "wl", lossDispositionId: before.id, replacementLotId: "lot-9", disallowedAmount: 1, basisAdjustment: 1, taxYear: 2026 });
    const stored = await lg.store(form(lg.accountId));
    assert.equal(stored.replaced.length, 1);
    assert.equal(stored.replaced[0].id, before.id);
    const after = await lg.read();
    assert.equal(after.dispositions.length, 1);
    assert.equal(after.dispositions[0].id, before.id);
    assert.deepEqual(after.dispositions[0].matchedLots, [{ lotId: "lot-1", units: 2 }]);
    assert.equal(after.dispositions[0].idMethod, "specific");
    assert.equal(after.washLinks.length, 1);
    assert.equal(after.washLinks[0].lossDispositionId, before.id);
  });

  it("a sale dated a day apart (UTC against the broker's own day) is still the same sale", async () => {
    const lg = await freshLedger("replace-day");
    await lg.store(csvSales(lg.accountId, "2026-06-02"));
    const stored = await lg.store(form(lg.accountId));
    assert.equal(stored.replaced.length, 1);
    const sales = (await lg.read()).dispositions;
    assert.equal(sales.length, 1);
    assert.equal(sales[0].disposedAt, "2026-06-01", "the form's day is the one kept");
  });

  it("two days apart are two sales", async () => {
    const lg = await freshLedger("replace-far");
    await lg.store(csvSales(lg.accountId, "2026-06-03"));
    await lg.store(form(lg.accountId));
    assert.equal((await lg.read()).dispositions.length, 2);
  });

  it("a CSV imported after the form is held, the form's record stays", async () => {
    const lg = await freshLedger("form-wins-late");
    await lg.store(form(lg.accountId));
    const stored = await lg.store(csvSales(lg.accountId, "2026-06-02"));
    assert.equal(stored.duplicates.filter((d) => d.kind === "dispositions").length, 1);
    assert.equal((await lg.read()).dispositions[0].reportedForm, "1099-DA");
  });
});

describe("H4: a corrected 1099 updates its row in place", () => {
  const entry = (extra) => parse1099B(B_ENTRY({ ...B_ROW, ...extra }), { accountId: "A" });
  it("same sale, corrected basis: same row id", () => {
    const first = only(entry({}));
    const fixed = only(entry({ box1e: "1,100.00" }));
    assert.equal(first.sourceRowId, fixed.sourceRowId);
    assert.equal(fixed.reportedBasis, 1100);
  });
  it("same sale, corrected proceeds far outside the tolerance: still one row", async () => {
    const lg = await freshLedger("corrected");
    await lg.store(parse1099B(B_ENTRY(B_ROW), { accountId: lg.accountId }));
    // An unmarked entry with different figures is held (N1); marked CORRECTED it updates in place.
    const again = await lg.store(parse1099B({ ...B_ENTRY({ ...B_ROW, box1d: "2,600.00", box1e: "1,100.00" }), corrected: true }, { accountId: lg.accountId }));
    assert.equal(again.duplicates.length, 0);
    const sales = (await lg.read()).dispositions;
    assert.equal(sales.length, 1);
    assert.equal(sales[0].proceeds, 2600);
    assert.equal(sales[0].reportedBasis, 1100);
  });
  it("two real identical sales stay two rows", () => {
    const result = parse1099B(B_ENTRY(B_ROW, B_ROW), { accountId: "A" });
    const [a, b] = dispositions(result);
    assert.notEqual(a.sourceRowId, b.sourceRowId);
  });
});

describe("H3: boxes the ingest does not map block the row", () => {
  it("1099-B box 3 collectibles is a collectible: no Exception 1, and the return will not calculate", () => {
    const record = only(parse1099B(B_ENTRY({ ...B_ROW, box3collectibles: true }), { accountId: "A" }));
    assert.equal(record.isCollectible, true);
    assert.match(reasonsOf(record), /collectible/i);
    assert.ok(record.adjustments.some((a) => a.code === "C"));
    assert.equal(filed([record])[0].blocked, true);
  });
  it("a QOF box (1099-B box 3, 1099-DA 3a/3b) blocks", () => {
    assert.match(reasonsOf(only(parse1099B(B_ENTRY({ ...B_ROW, box3qof: true }), { accountId: "A" }))), /qualified opportunity|QOF/i);
    assert.match(reasonsOf(only(parse1099DA(DA_ENTRY({ ...DA_ROW, box3a: true }), { accountId: "A" }))), /qualified opportunity|QOF/i);
  });
  it("federal tax withheld (box 4, both forms) blocks and says to enter it by hand", () => {
    for (const record of [
      only(parse1099B(B_ENTRY({ ...B_ROW, box4: "192.00" }), { accountId: "A" })),
      only(parse1099DA(DA_ENTRY({ ...DA_ROW, box4: "50.00" }), { accountId: "A" })),
    ]) {
      assert.match(reasonsOf(record), /withheld/i);
      assert.match(reasonsOf(record), /by hand/i);
      assert.equal(typeof record.federalWithheld, "number");
      assert.equal(filed([record])[0].blocked, true);
    }
  });
  it("a zero or blank box 4 does not block", () => {
    assert.doesNotMatch(reasonsOf(only(parse1099B(B_ENTRY({ ...B_ROW, box4: "0.00" }), { accountId: "A" }))), /withheld/i);
  });
  it("any other box that carries a value (1099-DA 11a, 1099-B 10, 1099-DA 7) blocks as unread", () => {
    assert.match(reasonsOf(only(parse1099DA(DA_ENTRY({ ...DA_ROW, box11a: "10.00" }), { accountId: "A" }))), /box 11a/i);
    assert.match(reasonsOf(only(parse1099B(B_ENTRY({ ...B_ROW, box10: "5.00" }), { accountId: "A" }))), /box 10/i);
    assert.match(reasonsOf(only(parse1099DA(DA_ENTRY({ ...DA_ROW, box7: "5.00" }), { accountId: "A" }))), /box 7/i);
  });
});

describe("M2/M3: one basis rule, and codes that keep a row off Exception 1", () => {
  it("a printed 0.00 basis where basis is not reported is missing, in the structured door too", () => {
    const record = only(parse1099B(B_ENTRY({ ...B_ROW, box1e: "0.00", box12: false, box5: true, code: "E", box2: "long" }), { accountId: "A" }));
    assert.equal(record.reportedBasis, undefined);
    assert.equal(record.needsBasis, true);
  });
  it("a printed 0.00 basis on a covered row is a real zero basis", () => {
    const record = only(parse1099B(B_ENTRY({ ...B_ROW, box1e: "0.00" }), { accountId: "A" }));
    assert.equal(record.reportedBasis, 0);
    assert.equal(record.needsBasis, undefined);
  });
  it("market discount adds code D and a disallowed loss adds code L, so neither takes Exception 1", () => {
    const d = only(parse1099B(B_ENTRY({ ...B_ROW, box1f: "12.00" }), { accountId: "A" }));
    assert.ok(d.adjustments.some((a) => a.code === "D" && a.amount === 0));
    assert.match(filed([d])[0].codes, /D/);
    const l = only(parse1099B(B_ENTRY({ ...B_ROW, box7: true }), { accountId: "A" }));
    assert.ok(l.adjustments.some((a) => a.code === "L" && a.amount === 0));
    assert.match(filed([l])[0].codes, /L/);
  });
});

describe("L1-L3", () => {
  it("L1: 1099-DA gross proceeds is marked as assumed, not as read from the form", () => {
    const record = only(parse1099DA(DA_ENTRY(DA_ROW), { accountId: "A" }));
    assert.equal(record.proceedsAreAssumed, true);
  });
  it("L2: contradictions between the code and the boxes are flagged", () => {
    assert.match(reasonsOf(only(parse1099B(B_ENTRY({ ...B_ROW, code: "D", box5: true, box12: undefined }), { accountId: "A" }))), /noncovered|disagree/i);
    assert.match(reasonsOf(only(parse1099B(B_ENTRY({ ...B_ROW, box2: undefined, code: "X", box12: true }), { accountId: "A" }))), /disagree/i);
  });
  it("L3: a 1099-DA statement asset written as a name becomes its ticker, or is flagged", () => {
    const row = (name) => `${name} | 2 | 02/01/2026 | 06/01/2026 | 5,000.00 | 3,000.00 | 0.00 | 0.00 | 2,000.00`;
    const stmt = (name) => ["Example | Form 1099-DA | Tax year 2026", "Short-term covered (Box G)", row(name), "Box G total | 5,000.00 | 3,000.00 | 0.00 | 0.00 | 2,000.00"].join("\n");
    assert.equal(only(parse1099Text(stmt("Bitcoin"), { accountId: "A" })).asset, "BTC");
    assert.match(reasonsOf(only(parse1099Text(stmt("Mystery Coin"), { accountId: "A" }))), /ticker|asset name/i);
  });
});

/* ================= T3b re-review (Opus BLOCK at 8be42a579): N1-N4 and the H1 fail-open ================= */

const buy = (id, date, qty, total) => ["h-" + id, `${date} 10:00:00 UTC`, "Buy", "TKNA", qty, "USD", "1", total, total, "0.00", "Bought"];
const sell = (id, date, qty, total) => ["h-" + id, `${date} 10:00:00 UTC`, "Sell", "TKNA", qty, "USD", "1", total, total, "0.00", "Sold"];
const csvOf = (accountId, ...rows) => importCoinbaseHistory(historyCsv(...rows), { accountId });
const daEntry = (rows, extra = {}) => ({ taxYear: 2026, payer: "Example Digital Exchange", rows, ...extra });
const DA2 = { box1a: "TKNA", box1c: 2, box1d: "2026-01-05", box1e: "2026-06-01", box1f: "5,000.00", box1g: "1,000.00", box2: true, box6: "short", box9: false, code: "G" };

describe("N1: a same-key sale with different figures is never silently overwritten", () => {
  it("two real same-day, same-asset, same-size sales in separate entries are not merged into one", async () => {
    const lg = await freshLedger("n1-two");
    await lg.store(parse1099B(B_ENTRY(B_ROW), { accountId: lg.accountId }));
    const second = await lg.store(parse1099B(B_ENTRY({ ...B_ROW, box1d: "1,800.00", box1e: "1,300.00" }), { accountId: lg.accountId }));
    const sales = (await lg.read()).dispositions;
    // Either both are kept, or the second is held for the person; the first is never overwritten.
    const kept = sales.map((sale) => sale.proceeds).sort();
    const heldCount = second.duplicates.filter((entry) => entry.kind === "dispositions").length;
    assert.ok(kept.length === 2 || heldCount === 1, "both kept, or the second one held");
    assert.ok(kept.includes(1500), "the first sale's figures are still there");
    if (heldCount === 1) assert.match(second.duplicates[0].reason, /correction|separate sale/i);
  });

  it("an exact re-import of the same entry is still a no-op", async () => {
    const lg = await freshLedger("n1-same");
    await lg.store(parse1099B(B_ENTRY(B_ROW), { accountId: lg.accountId }));
    const again = await lg.store(parse1099B(B_ENTRY(B_ROW), { accountId: lg.accountId }));
    assert.equal(again.duplicates.length, 0);
    assert.equal((await lg.read()).dispositions.length, 1);
  });

  it("an entry marked CORRECTED updates the row in place and keeps matchedLots and idMethod (N4)", async () => {
    const lg = await freshLedger("n1-corrected");
    await lg.store(parse1099B(B_ENTRY(B_ROW), { accountId: lg.accountId }));
    const [before] = (await lg.read()).dispositions;
    await lg.upsert("dispositions", { ...before, matchedLots: [{ lotId: "lot-1", units: 10 }], idMethod: "specific" });
    const fixed = await lg.store(parse1099B({ ...B_ENTRY({ ...B_ROW, box1d: "2,600.00", box1e: "1,100.00" }), corrected: true }, { accountId: lg.accountId }));
    assert.equal(fixed.duplicates.length, 0);
    const sales = (await lg.read()).dispositions;
    assert.equal(sales.length, 1);
    assert.equal(sales[0].id, before.id);
    assert.equal(sales[0].proceeds, 2600);
    assert.equal(sales[0].reportedBasis, 1100);
    assert.deepEqual(sales[0].matchedLots, [{ lotId: "lot-1", units: 10 }]);
    assert.equal(sales[0].idMethod, "specific");
    assert.equal(sales[0].corrected, undefined, "the flag is an instruction, not stored data");
  });

  it("test_corrected_flag_is_read_from_the_entry", () => {
    const record = only(parse1099B({ ...B_ENTRY(B_ROW), corrected: true }, { accountId: "A" }));
    assert.equal(record.corrected, true);
    assert.equal(only(parse1099B(B_ENTRY(B_ROW), { accountId: "A" })).corrected, undefined);
  });
});

describe("N2: a broker row with no named lots still uses up the lots", () => {
  it("after a 1099 replaces a CSV sale, the next sale's basis is the next lot's", async () => {
    const lg = await freshLedger("n2-fifo");
    // 2 units at 1,000 (Jan) and 2 at 4,000 (Mar); two sales of 2 units each.
    await lg.store(csvOf(lg.accountId, buy(1, "2026-01-05", "2", "1000.00"), buy(2, "2026-03-05", "2", "4000.00"), sell(3, "2026-06-01", "2", "5000.00"), sell(4, "2026-08-01", "2", "5000.00")));
    const form = await lg.store(parse1099DA(daEntry([DA2]), { accountId: lg.accountId }));
    assert.equal(form.replaced.length, 1);
    const rows = classify8949(matchDispositions(await lg.read(), 2026)).rows;
    const june = rows.find((row) => row.disposedAt === "2026-06-01");
    const august = rows.find((row) => row.disposedAt === "2026-08-01");
    assert.equal(june.basis, 1000, "the broker's own basis");
    assert.equal(august.basis, 4000, "the second lot, not the first one used twice");
  });

  it("a broker row naming no lots takes its units out of the account's lots first in, first out", () => {
    const lots = [
      { id: "l1", accountId: "A", asset: "TKNA", units: 2, acquiredAt: "2026-01-05", cost: 1000, fees: 0, acquisitionType: "buy" },
      { id: "l2", accountId: "A", asset: "TKNA", units: 2, acquiredAt: "2026-03-05", cost: 4000, fees: 0, acquisitionType: "buy" },
    ];
    const brokerSale = { id: "s1", accountId: "A", asset: "TKNA", units: 2, disposedAt: "2026-06-01", proceeds: 5000, reportedBasis: 1000, reportedForm: "1099-DA", box: "G", basisReported: true, term: "short" };
    const later = { id: "s2", accountId: "A", asset: "TKNA", units: 2, disposedAt: "2026-08-01", proceeds: 5000, box: "unknown", reportedForm: "none" };
    const rows = matchDispositions(book({ accounts: [acct("A", "taxable", "taxpayer")], lots, dispositions: [brokerSale, later] }), 2026);
    assert.equal(rows.find((row) => row.disposedAt === "2026-08-01").basis, 4000);
  });
});

describe("N3: the exact-date match comes before a one-day match", () => {
  const sells = (accountId) => csvOf(accountId, buy(1, "2026-01-05", "4", "2000.00"), sell(3, "2026-06-01", "2", "5000.00"), sell(4, "2026-06-02", "2", "5001.00"));
  it("sales on consecutive days keep their own rows, whatever order the form lists them in", async () => {
    for (const order of [[0, 1], [1, 0]]) {
      const lg = await freshLedger(`n3-${order.join("")}`);
      await lg.store(sells(lg.accountId));
      const before = Object.fromEntries((await lg.read()).dispositions.map((row) => [row.id, row.disposedAt]));
      const rows = [DA2, { ...DA2, box1e: "2026-06-02", box1f: "5,001.00" }];
      const result = await lg.store(parse1099DA(daEntry(order.map((i) => rows[i])), { accountId: lg.accountId }));
      assert.equal(result.replaced.length, 2);
      const after = (await lg.read()).dispositions;
      assert.equal(after.length, 2);
      for (const row of after) assert.equal(row.disposedAt, before[row.id], "each row keeps its own day");
    }
  });
  it("when the CSV missed one day, the exact-day form row takes the CSV row and the other is added", async () => {
    const lg = await freshLedger("n3-missed");
    await lg.store(csvOf(lg.accountId, buy(1, "2026-01-05", "4", "2000.00"), sell(3, "2026-06-02", "2", "5001.00")));
    const [before] = (await lg.read()).dispositions;
    await lg.store(parse1099DA(daEntry([DA2, { ...DA2, box1e: "2026-06-02", box1f: "5,001.00" }]), { accountId: lg.accountId }));
    const after = (await lg.read()).dispositions;
    assert.equal(after.length, 2);
    assert.equal(after.find((row) => row.id === before.id).disposedAt, "2026-06-02");
  });
});

describe("H1 fail-open: the clash check does not depend on the caller passing `existing`", () => {
  const summary = (accountId) => parse1099Summary({ form: "1099-DA", taxYear: 2026, payer: "Example Digital Exchange", boxes: [{ code: "G", proceeds: "5000", basis: "3010" }] }, { accountId });
  it("a summary parsed without `existing` says it was not checked", () => {
    assert.match(reasonsOf(only(summary("A"))), /not checked/i);
  });
  it("storing it beside one-by-one sales marks the clash, and the 'not checked' note is gone", async () => {
    const lg = await freshLedger("h1-store");
    await lg.store(csvOf(lg.accountId, buy(1, "2026-01-05", "2", "3000.00"), sell(2, "2026-06-01", "2", "5000.00")));
    await lg.store(summary(lg.accountId));
    const stored = (await lg.read()).dispositions.find((row) => row.isSummary);
    assert.match((stored.needsReview ?? []).join(" | "), /one by one|twice/i);
    assert.doesNotMatch((stored.needsReview ?? []).join(" | "), /not checked/i);
  });
  it("storing a summary alone leaves no 'not checked' note and no clash", async () => {
    const lg = await freshLedger("h1-alone");
    await lg.store(summary(lg.accountId));
    const stored = (await lg.read()).dispositions.find((row) => row.isSummary);
    assert.doesNotMatch((stored.needsReview ?? []).join(" | "), /not checked|twice/i);
  });
  it("per-row 1099 rows stored beside a held box total are marked, with no `existing` passed", async () => {
    const lg = await freshLedger("h1-rows");
    await lg.store(summary(lg.accountId));
    await lg.store(parse1099DA(daEntry([DA2]), { accountId: lg.accountId }));
    const row = (await lg.read()).dispositions.find((entry) => !entry.isSummary);
    assert.match((row.needsReview ?? []).join(" | "), /box total/i);
  });
  it("a summary and rows sent in one batch are checked against each other", async () => {
    const lg = await freshLedger("h1-batch");
    const records = [...summary(lg.accountId).records, ...parse1099DA(daEntry([DA2]), { accountId: lg.accountId }).records];
    await lg.store({ records });
    const sales = (await lg.read()).dispositions;
    for (const sale of sales) assert.match((sale.needsReview ?? []).join(" | "), /twice/i);
  });
});

/* ================= T3b re-review 2 (Opus APPROVE WITH FIXES at f1e79e01e): N5-N9 ================= */

describe("N5: a broker row naming no lots takes the lots acquired on its own date first", () => {
  const lotsL1L2 = () => [
    { id: "l1", accountId: "A", asset: "TKNA", units: 2, acquiredAt: "2026-01-05", cost: 1000, fees: 0, acquisitionType: "buy" },
    { id: "l2", accountId: "A", asset: "TKNA", units: 2, acquiredAt: "2026-03-05", cost: 4000, fees: 0, acquisitionType: "buy" },
  ];
  const brokerSale = (extra = {}) => ({ id: "s1", accountId: "A", asset: "TKNA", units: 2, disposedAt: "2026-06-01", proceeds: 5000, reportedBasis: 4000, reportedForm: "1099-DA", box: "G", basisReported: true, term: "short", acquiredAt: "2026-03-05", ...extra });
  const later = { id: "s2", accountId: "A", asset: "TKNA", units: 2, disposedAt: "2026-08-01", proceeds: 5000, box: "unknown", reportedForm: "none" };
  const run = (dispositions) => matchDispositions(book({ accounts: [acct("A", "taxable", "taxpayer")], lots: lotsL1L2(), dispositions }), 2026);
  const augustOf = (rows) => rows.find((row) => row.disposedAt === "2026-08-01");

  it("the l1/l2 case: the 1099 says acquired 03-05 at 4,000, so the later CSV sale gets l1 at 1,000", () => {
    const rows = run([brokerSale(), later]);
    assert.equal(augustOf(rows).basis, 1000);
    assert.deepEqual(augustOf(rows).needsReview ?? [], [], "the lots it took match the form, so no note");
  });

  it("with no acquired date the oldest lot is taken, and a later sale is told the basis drifted", () => {
    const rows = run([brokerSale({ acquiredAt: undefined }), later]);
    assert.match((augustOf(rows).needsReview ?? []).join(" | "), /basis/i);
    const june = rows.find((row) => row.disposedAt === "2026-06-01");
    assert.doesNotMatch((june.needsReview ?? []).join(" | "), /drift|differs from the lots/i, "the note goes on later sales, not on the broker row");
  });

  it("an acquired date that matches no lot falls back to the account's order", () => {
    const rows = run([brokerSale({ acquiredAt: "2026-02-02", reportedBasis: 1000 }), later]);
    assert.equal(augustOf(rows).basis, 4000);
  });
});

describe("N7: an identical repeat is reported, not silent", () => {
  it("storing the same 1099 entry again lists the rows as already stored", async () => {
    const lg = await freshLedger("n7");
    const first = await lg.store(parse1099B(B_ENTRY(B_ROW), { accountId: lg.accountId }));
    assert.deepEqual(first.alreadyStored, []);
    const again = await lg.store(parse1099B(B_ENTRY(B_ROW), { accountId: lg.accountId }));
    assert.equal(again.alreadyStored.length, 1);
    assert.match(again.alreadyStored[0].reason, /already/i);
    assert.equal((await lg.read()).dispositions.length, 1);
  });
});

describe("N8: payer names are compared trimmed and lower case", () => {
  it("a payer that differs only in case or spacing still clashes", () => {
    const [row] = dispositions(parse1099Summary(
      { form: "1099-DA", taxYear: 2026, payer: "Example Digital Exchange", boxes: [{ code: "G", proceeds: "5000", basis: "3010" }] },
      { accountId: "A", existing: [{ accountId: "A", disposedAt: "2026-06-01", reportedForm: "1099-DA", payer: "  EXAMPLE DIGITAL exchange " }] },
    ));
    assert.match(reasonsOf(row), /twice/i);
  });
});

describe("N9: the clash note is recomputed, and checked whenever a sale is stored", () => {
  const summary = (accountId, payer = "Example Digital Exchange") => parse1099Summary({ form: "1099-DA", taxYear: 2026, payer, boxes: [{ code: "G", proceeds: "5000", basis: "3010" }] }, { accountId });
  const boxTotal = async (lg) => (await lg.read()).dispositions.find((row) => row.isSummary);

  it("a CSV stored after a box total adds the note to the box total", async () => {
    const lg = await freshLedger("n9-csv-after");
    await lg.store(summary(lg.accountId));
    assert.doesNotMatch(((await boxTotal(lg)).needsReview ?? []).join(" | "), /twice/i);
    await lg.store(csvOf(lg.accountId, buy(1, "2026-01-05", "2", "3000.00"), sell(2, "2026-06-01", "2", "5000.00")));
    assert.match(((await boxTotal(lg)).needsReview ?? []).join(" | "), /twice/i);
  });

  it("a stale clash note is removed, not kept, when the next sale for that account and year is stored", async () => {
    const lg = await freshLedger("n9-stale");
    const [entry] = summary(lg.accountId).records;
    const stale = "This account already holds sales for this year that were entered one by one. A box total stands for all of them, so keeping both would count the same sales twice: keep the one-by-one sales or this box total, not both.";
    await lg.upsert("dispositions", { ...entry.record, needsReview: [...entry.record.needsReview, stale] });
    await lg.store(parse1099DA(daEntry([DA2], { payer: "Another Exchange" }), { accountId: lg.accountId }));
    const row = await boxTotal(lg);
    assert.doesNotMatch((row.needsReview ?? []).join(" | "), /twice/i);
    assert.ok((row.needsReview ?? []).length > 0, "its other reasons stay");
  });

  it("the note is never added twice", async () => {
    const lg = await freshLedger("n9-once");
    await lg.store(csvOf(lg.accountId, buy(1, "2026-01-05", "2", "3000.00"), sell(2, "2026-06-01", "2", "5000.00")));
    await lg.store(summary(lg.accountId));
    await lg.store(summary(lg.accountId));
    const notes = ((await boxTotal(lg)).needsReview ?? []).filter((reason) => /twice/i.test(reason));
    assert.equal(notes.length, 1);
  });
});
