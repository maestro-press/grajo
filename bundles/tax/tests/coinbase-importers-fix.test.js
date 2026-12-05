#!/usr/bin/env node

/**
 * Crow Tax — Coinbase importer fix round (T3a review): no invented basis, no vanished
 * rows, review flags that reach the output rows, and a duplicate check across sources.
 *
 * Every value is synthetic, and every expected number has its arithmetic in the comment
 * above it.
 *
 * Run: node --test tests/coinbase-importers-fix.test.js
 */

import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { importCoinbaseEngineFills } from "../engine/importers/coinbase-engine-fills.js";
import { importCoinbaseHistory, HEADER_LAYOUTS } from "../engine/importers/coinbase-history.js";
import { validateRecord } from "../engine/ledger-schema.js";
import { matchDispositions } from "../engine/lots/match.js";
import { createDbClient } from "../server/db.js";
import { initTaxTables } from "../server/init-tables.js";
import { getKeyring } from "../server/at-rest.js";
import { ensureLedgerSchema, readLedger, upsertRecord, storeImportedRecords } from "../server/ledger-db.js";

const KEY = "test-key-aaaaaaaaaaaaaaaa";
const ROOT = mkdtempSync(join(tmpdir(), "crow-tax-cb-fix-"));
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
    householdId, source: "manual-entry", sourceRowId: "acct-cb", name: "Coinbase", accountType: "taxable", owner: "taxpayer",
  });
  const read = () => readLedger(db, keyring, { householdId });
  const store = (result) => storeImportedRecords(db, keyring, { householdId, records: result.records });
  return { db, keyring, householdId, accountId: account.id, read, store };
}

const fixture = (name) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
const byKey = (result, key) => result.records.find((entry) => entry.record.sourceRowId === key);
const recordOf = (result, key) => {
  const entry = byKey(result, key);
  assert.ok(entry, `a record with the key ${key}`);
  return entry.record;
};
const noRecordFor = (result, rowKey) => assert.ok(
  !result.records.some((entry) => entry.record.sourceRowId.startsWith(`${rowKey}`)),
  `${rowKey} makes no record`,
);

const FILLS_HEADER = "timestamp_utc,product,base_currency,quote_currency,side,trade_type,base_size,price,fee,gross_quote,net_quote,trade_id,order_id,client_order_id,mode";
const fills = (...rows) => [FILLS_HEADER, ...rows].join("\n") + "\n";
const runFills = (text, accountId = "A") => importCoinbaseEngineFills(text, { accountId });
const V4_HEADER = HEADER_LAYOUTS.v4.join(",");
const V4_NO_ID_HEADER = HEADER_LAYOUTS["v4-no-id"].join(",");
function v4Row(id, date, type, asset, qty, { subtotal = "", total = "", fees = "", notes = "", currency = "USD", time = "10:00:00" } = {}) {
  const cells = [id, `${date} ${time} UTC`, type, asset, qty, currency, "", subtotal, total, fees, notes];
  return cells.map((cell) => `"${cell}"`).join(",");
}
const v4Csv = (...rows) => [V4_HEADER, ...rows].join("\n") + "\n";
const runHistory = (text, accountId = "A") => importCoinbaseHistory(text, { accountId });

/** Every row of the CSV must be accounted for: a record, a classification, a review, an ignore, or a skip. */
const classified = (result, rowNumber) => result.needsClassification.find((entry) => entry.rowNumber === rowNumber);

describe("Crow Tax: Coinbase importers, T3a fixes", () => {
  /* ---------------------------------------------------------------- C1 */
  it("test_engine_non_usd_quote_buy_has_no_invented_cost", async () => {
    const ledger = await freshLedger("c1");
    // Bought 2 ETH paying 0.1 BTC plus a 0.001 BTC fee. Those are bitcoin units, not dollars.
    const result = runFills(
      fills(
        "2026-02-01T10:00:00Z,ETH-BTC,ETH,BTC,BUY,FILL,2,0.05,0.001,0.1,-0.101,t-20,o-20,c-20,live",
        "2026-03-01T10:00:00Z,ETH-USD,ETH,USD,SELL,FILL,1,3000,0,3000,3000,t-21,o-21,c-21,live",
      ),
      ledger.accountId,
    );
    const lot = recordOf(result, "t-20:lot");
    assert.equal(lot.needsBasis, true);
    assert.ok(!("cost" in lot), "the 0.1 BTC is not a dollar cost");
    assert.equal(lot.fees, 0, "a fee in BTC is not a dollar fee");
    assert.ok(lot.needsReview.some((text) => /BTC/.test(text)), "the review note names the quote asset");
    assert.doesNotThrow(() => validateRecord("lots", lot));
    assert.ok(classified(result, 2), "the BTC spent is still handed back for classification");
    assert.ok(result.needsReview.some((entry) => entry.sourceRowId === "t-20:lot"));

    await ledger.store(result);
    const rows = matchDispositions(await ledger.read(), 2026);
    // 1 ETH sold from a lot with no known cost: no basis, and the lot's own review note shows.
    assert.equal(rows.length, 1);
    assert.equal(rows[0].needsBasis, true);
    assert.equal(rows[0].basis, null);
    assert.equal(rows[0].gainLoss, null);
    assert.ok(rows[0].needsReview.some((text) => /BTC/.test(text)));
  });

  it("test_engine_non_usd_quote_sell_fee_is_not_dollars", () => {
    const result = runFills(fills("2026-02-01T10:00:00Z,ETH-BTC,ETH,BTC,SELL,FILL,2,0.05,0.001,0.1,0.099,t-22,o,c,live"));
    const sale = recordOf(result, "t-22");
    assert.equal(sale.proceeds, null);
    assert.equal(sale.fees, 0);
    assert.ok(sale.needsReview.includes("proceeds_missing"));
    assert.ok(classified(result, 2));
  });

  /* ---------------------------------------------------------------- H1 / M2 / M5 (engine) */
  it("test_engine_unusable_rows_reach_the_user", () => {
    const result = runFills(fills(
      "2026-02-01T10:00:00Z,XRP-USD,XRP,USD,BUY,FILL,abc,2,1,200,-201,t-30,o,c,live",
      "yesterday,XRP-USD,XRP,USD,SELL,FILL,10,2,0,20,20,t-31,o,c,live",
      "2026-02-03T10:00:00Z,XRP-USD,XRP,USD,SELL,FILL,10,2,oops,20,20,t-32,o,c,live",
      "2026-02-04T10:00:00Z,XRP-USD,XRP,USD,BUY,FILL,10,2,0,20,-20,,o,c,live",
      "2026-02-05T10:00:00Z,XRP-USD,XRP,USD,HOLD,FILL,10,2,0,20,-20,t-34,o,c,live",
    ));
    assert.equal(result.records.length, 0);
    assert.equal(result.skipped.length, 0, "nothing that could carry tax is only skipped");
    assert.equal(result.needsClassification.length, 5);
    const sell = classified(result, 3);
    assert.equal(sell.date, null);
    assert.equal(sell.asset, "XRP");
    assert.equal(sell.units, 10);
    assert.match(sell.type, /SELL/);
    assert.ok(sell.reason.length > 20);
    const badFee = classified(result, 4);
    assert.equal(badFee.date, "2026-02-03");
    assert.equal(badFee.asset, "XRP");
    const badSize = classified(result, 2);
    assert.equal(badSize.units, null);
    assert.equal(badSize.date, "2026-02-01");
    assert.ok(classified(result, 5), "a fill with no trade id still reaches the user");
    assert.ok(classified(result, 6));
  });

  it("test_engine_wrong_width_row_is_classified", () => {
    // An unquoted thousands separator turns gross_quote 1,200.00 into two cells.
    const result = runFills(fills("2026-02-01T10:00:00Z,XRP-USD,XRP,USD,BUY,FILL,600,2,1,1,200.00,-1201,t-40,o,c,live"));
    assert.equal(result.records.length, 0);
    const entry = classified(result, 2);
    assert.ok(entry);
    assert.match(entry.reason, /column/i);
    assert.equal(result.skipped.length, 0);
  });

  it("test_engine_duplicate_trade_id", () => {
    const row = "2026-02-01T10:00:00Z,XRP-USD,XRP,USD,BUY,FILL,100,2,1,200,-201,t-50,o,c,live";
    const other = "2026-02-02T10:00:00Z,XRP-USD,XRP,USD,BUY,FILL,7,2,0,14,-14,t-50,o,c,live";
    const exact = runFills(fills(row, row));
    assert.equal(exact.records.length, 1);
    assert.equal(exact.skipped.length, 1, "an exact repeat is skipped");
    assert.equal(exact.needsClassification.length, 0);
    const clash = runFills(fills(row, other));
    assert.equal(clash.records.length, 1, "the first row is kept");
    assert.equal(clash.skipped.length, 0);
    const entry = classified(clash, 3);
    assert.ok(entry, "a different row under the same id reaches the user");
    assert.equal(entry.units, 7);
  });

  /* ---------------------------------------------------------------- H1 / M1 / M2 / M3 / M4 / M5 (history) */
  it("test_history_unusable_rows_reach_the_user", () => {
    const text = v4Csv(
      v4Row("h-1", "2026-02-01", "Buy", "BTC", "0.1", { subtotal: "100.00", total: "100.00", fees: "0", currency: "EUR" }),
      '"h-2","not a date","Sell","BTC","0.2","USD","","50.00","50.00","0",""',
      v4Row("h-3", "2026-02-03", "Sell", "BTC", "0.3", { subtotal: "60.00", total: "60.00", fees: "oops" }),
      v4Row("h-4", "2026-02-04", "Buy", "BTC", "0", { subtotal: "60.00", total: "60.00", fees: "0" }),
      v4Row("h-5", "2026-02-05", "Convert", "BTC", "0.4", { subtotal: "10.00", total: "10.00", fees: "0", currency: "GBP", notes: "Converted 0.4 BTC to 5 ETH" }),
    );
    const result = runHistory(text);
    assert.equal(result.records.length, 0);
    assert.equal(result.skipped.length, 0, "nothing that could carry tax is only skipped");
    assert.equal(result.needsClassification.length, 5);
    const euro = classified(result, 2);
    assert.equal(euro.date, "2026-02-01");
    assert.equal(euro.asset, "BTC");
    assert.equal(euro.units, 0.1);
    assert.equal(euro.type, "Buy");
    assert.match(euro.reason, /EUR/);
    const noDate = classified(result, 3);
    assert.equal(noDate.date, null);
    assert.equal(noDate.units, 0.2);
    assert.equal(noDate.type, "Sell");
    assert.equal(classified(result, 4).units, 0.3);
    assert.equal(classified(result, 5).units, 0);
    assert.match(classified(result, 6).reason, /GBP/);
  });

  it("test_history_row_with_blank_type_is_not_ignored", () => {
    const text = [
      V4_HEADER,
      '"h-1","2026-02-01 10:00:00 UTC","","BTC","0.1","USD","","100.00","100.00","0",""',
      ",,,,,,,,,,",
    ].join("\n") + "\n";
    const result = runHistory(text);
    assert.ok(classified(result, 2), "a row with an empty type but other cells is handed back");
    assert.equal(classified(result, 2).asset, "BTC");
    assert.equal(result.ignored.length, 1, "only the all-empty row is ignored");
    assert.equal(result.ignored[0].rowNumber, 3);
  });

  it("test_history_wrong_width_row_is_classified", () => {
    // An unquoted $4,000.00 makes the row one cell too wide and shifts every column after it.
    const text = [
      V4_HEADER,
      "h-1,2026-02-01 10:00:00 UTC,Buy,BTC,0.1,USD,,$4,000.00,$4,040.00,$40.00,note",
    ].join("\n") + "\n";
    const result = runHistory(text);
    assert.equal(result.records.length, 0);
    const entry = classified(result, 2);
    assert.ok(entry);
    assert.match(entry.reason, /column/i);
    assert.equal(entry.date, "2026-02-01");
  });

  it("test_history_zero_value_reward_needs_a_value", () => {
    const result = runHistory(v4Csv(
      v4Row("r-1", "2026-04-01", "Rewards Income", "ETH", "0.001", { subtotal: "$0.00", total: "$0.00", fees: "0" }),
    ));
    assert.equal(result.records.length, 0);
    assert.equal(result.skipped.length, 0);
    const entry = classified(result, 2);
    assert.ok(entry);
    assert.match(entry.reason, /value/i);
    assert.equal(entry.asset, "ETH");
    assert.equal(entry.units, 0.001);
  });

  it("test_history_advanced_trade_without_readable_notes_is_classified", () => {
    const result = runHistory(v4Csv(
      v4Row("a-1", "2026-04-01", "Advanced Trade Buy", "ETH", "1", { subtotal: "2000.00", total: "2010.00", fees: "10.00", notes: "garbled" }),
      v4Row("a-2", "2026-04-02", "Advanced Trade Sell", "ETH", "1", { subtotal: "2000.00", total: "1990.00", fees: "10.00", notes: "" }),
      // A plain Buy with no notes is still a dollar purchase.
      v4Row("a-3", "2026-04-03", "Buy", "ETH", "1", { subtotal: "2000.00", total: "2010.00", fees: "10.00", notes: "" }),
    ));
    noRecordFor(result, "a-1");
    noRecordFor(result, "a-2");
    assert.ok(byKey(result, "a-3:lot"));
    assert.match(classified(result, 2).reason, /quote|paid|currency/i);
    assert.ok(classified(result, 3));
  });

  it("test_history_duplicate_id", () => {
    const one = v4Row("d-1", "2026-04-01", "Buy", "BTC", "0.1", { subtotal: "100.00", total: "100.00", fees: "0" });
    const two = v4Row("d-1", "2026-04-02", "Buy", "BTC", "0.2", { subtotal: "300.00", total: "300.00", fees: "0" });
    const exact = runHistory(v4Csv(one, one));
    assert.equal(exact.records.length, 1);
    assert.equal(exact.skipped.length, 1);
    const clash = runHistory(v4Csv(one, two));
    assert.equal(clash.records.length, 1);
    assert.equal(clash.skipped.length, 0);
    const entry = classified(clash, 3);
    assert.ok(entry, "a different row under the same ID reaches the user");
    assert.equal(entry.units, 0.2);
  });

  it("test_history_convert_notes_must_match_the_row", () => {
    const result = runHistory(v4Csv(
      // Row says BTC 0.02; the notes say ETH went in.
      v4Row("c-1", "2026-03-10", "Convert", "BTC", "0.02", { subtotal: "1200.00", total: "1200.00", fees: "12.00", notes: "Converted 0.02 ETH to 3 SOL" }),
      // Row says 0.02; the notes say 0.03 went in.
      v4Row("c-2", "2026-03-11", "Convert", "BTC", "0.02", { subtotal: "1200.00", total: "1200.00", fees: "12.00", notes: "Converted 0.03 BTC to 0.5 ETH" }),
      v4Row("c-3", "2026-03-12", "Convert", "BTC", "0.02", { subtotal: "1200.00", total: "1200.00", fees: "12.00", notes: "Converted 0.02 BTC to 0.5 ETH" }),
    ));
    noRecordFor(result, "c-1");
    noRecordFor(result, "c-2");
    assert.ok(byKey(result, "c-3:disp") && byKey(result, "c-3:in-lot"));
    assert.match(classified(result, 2).reason, /notes/i);
    assert.ok(classified(result, 3));
  });

  /* ---------------------------------------------------------------- L2 */
  it("test_history_stablecoin_buy_disposes_amount_plus_fee", () => {
    const result = runHistory(v4Csv(
      v4Row("s-1", "2026-04-04", "Advanced Trade Buy", "ETH", "1", {
        subtotal: "2000.00", total: "2010.00", fees: "10.00",
        notes: "Bought 1 ETH for 2,000 USDC on ETH-USDC at 2000 USDC/ETH",
      }),
    ));
    // 2,000 of USDC for the ETH plus the 10 fee also paid in USDC: 2,000 + 10 = 2,010 given up.
    const spent = recordOf(result, "s-1:quote");
    assert.equal(spent.units, 2010);
    assert.equal(spent.proceeds, 2010);
  });

  /* ---------------------------------------------------------------- L3 */
  it("test_year_boundary_rows_are_flagged", () => {
    const result = runHistory(v4Csv(
      v4Row("b-1", "2025-12-31", "Buy", "BTC", "0.1", { subtotal: "100.00", total: "100.00", fees: "0", time: "23:30:00" }),
      v4Row("b-2", "2026-01-01", "Sell", "BTC", "0.05", { subtotal: "60.00", total: "60.00", fees: "0", time: "00:30:00" }),
      v4Row("b-3", "2026-06-01", "Buy", "BTC", "0.1", { subtotal: "100.00", total: "100.00", fees: "0" }),
    ));
    assert.ok(recordOf(result, "b-1:lot").needsReview.some((text) => /time zone/i.test(text)));
    assert.ok(recordOf(result, "b-2:disp").needsReview.some((text) => /time zone/i.test(text)));
    assert.equal(recordOf(result, "b-3:lot").needsReview, undefined);
    assert.equal(result.needsReview.filter((entry) => /time zone/i.test(entry.reason)).length, 2);
    // The same for the engine's own file.
    const fill = runFills(fills("2026-12-31T23:59:00Z,XRP-USD,XRP,USD,BUY,FILL,1,2,0,2,-2,t-60,o,c,live"));
    assert.ok(recordOf(fill, "t-60:lot").needsReview.some((text) => /time zone/i.test(text)));
  });

  /* ---------------------------------------------------------------- H2 */
  it("test_review_flags_survive_matching", async () => {
    const ledger = await freshLedger("h2");
    const result = runHistory(v4Csv(
      // Subtotal 100 + fees 5 = 105, but the total says 200: the lot is flagged.
      v4Row("m-1", "2025-06-01", "Buy", "BTC", "0.1", { subtotal: "100.00", total: "200.00", fees: "5.00" }),
      // Subtotal 60 - fees 0 = 60, but the total says 70: the sale is flagged.
      v4Row("m-2", "2026-06-01", "Sell", "BTC", "0.05", { subtotal: "60.00", total: "70.00", fees: "0.00" }),
    ));
    assert.ok(recordOf(result, "m-1:lot").needsReview.length > 0);
    assert.ok(recordOf(result, "m-2:disp").needsReview.length > 0);
    await ledger.store(result);
    const rows = matchDispositions(await ledger.read(), 2026);
    assert.equal(rows.length, 1);
    // One reason from the sale's own record and one from the lot it came out of.
    const mismatches = rows[0].needsReview.filter((text) => /total on this row/.test(text));
    assert.equal(mismatches.length, 1, "the same words are not repeated");
    assert.ok(rows[0].needsReview.length >= 1);
    // Basis is still worked out: 0.05/0.1 x (100 + 5) = 52.50.
    assert.equal(rows[0].basis, 52.5);
  });

  it("test_sale_and_lot_review_reasons_both_reach_the_row", async () => {
    const ledger = await freshLedger("h2b");
    const result = runHistory(v4Csv(
      v4Row("n-1", "2025-06-01", "Buy", "BTC", "0.1", { subtotal: "100.00", total: "200.00", fees: "5.00" }),
      v4Row("n-2", "2026-06-01", "Sell", "BTC", "0.05", { subtotal: "60.00", total: "60.00", fees: "0.00", notes: "" }),
      v4Row("n-3", "2026-06-02", "Sell", "BTC", "0.01", { subtotal: "10.00", total: "99.00", fees: "0.00" }),
    ));
    await ledger.store(result);
    const rows = matchDispositions(await ledger.read(), 2026);
    const lotOnly = rows.find((row) => row.disposedAt === "2026-06-01");
    assert.ok(lotOnly.needsReview.some((text) => /total on this row/.test(text)), "the lot's flag reaches the sale's row");
    const both = rows.find((row) => row.disposedAt === "2026-06-02");
    assert.ok(both.needsReview.length >= 1);
  });

  /* ---------------------------------------------------------------- M6 */
  it("test_2026_lots_not_marked_noncovered_and_sales_say_check_the_1099da", async () => {
    const ledger = await freshLedger("m6");
    const result = runFills(
      fills(
        "2025-02-10T15:00:00Z,XRP-USD,XRP,USD,BUY,FILL,100,2,1,200,-201,t-70,o,c,live",
        "2026-02-10T15:00:00Z,XRP-USD,XRP,USD,BUY,FILL,100,2,1,200,-201,t-71,o,c,live",
        "2026-03-10T15:00:00Z,XRP-USD,XRP,USD,SELL,FILL,150,3,0,450,450,t-72,o,c,live",
      ),
      ledger.accountId,
    );
    assert.equal(recordOf(result, "t-70:lot").covered, false, "an older lot is still noncovered");
    assert.ok(!("covered" in recordOf(result, "t-71:lot")), "a 2026 lot is not called noncovered");
    const sale = recordOf(result, "t-72");
    assert.ok(sale.checkBeforeFiling.some((text) => /1099-DA/.test(text)));
    await ledger.store(result);
    const stored = (await ledger.read()).lots.find((lot) => lot.sourceRowId === "t-71:lot");
    assert.notEqual(stored.covered, false);
    const rows = matchDispositions(await ledger.read(), 2026);
    assert.ok(rows.every((row) => row.checkBeforeFiling.some((text) => /1099-DA/.test(text))));
  });

  /* ---------------------------------------------------------------- H3 */
  it("test_same_trade_from_engine_and_history_is_not_counted_twice", async () => {
    const ledger = await freshLedger("h3a");
    const engine = runFills(fills(
      "2026-02-01T10:00:00Z,XRP-USD,XRP,USD,BUY,FILL,100,2.00,1.00,200.00,-201.00,t-80,o,c,live",
      "2026-03-01T10:00:00Z,XRP-USD,XRP,USD,SELL,FILL,40,3.00,0.50,120.00,119.50,t-81,o,c,live",
    ), ledger.accountId);
    const history = runHistory(v4Csv(
      v4Row("x-1", "2026-02-01", "Advanced Trade Buy", "XRP", "100", { subtotal: "200.004", total: "201.004", fees: "1.00", notes: "Bought 100 XRP for $200.00 USD on XRP-USD at $2 USD/XRP" }),
      v4Row("x-2", "2026-03-01", "Advanced Trade Sell", "XRP", "40", { subtotal: "120.00", total: "119.50", fees: "0.50", notes: "Sold 40 XRP for $120.00 USD on XRP-USD at $3 USD/XRP" }),
    ), ledger.accountId);

    const first = await ledger.store(engine);
    assert.equal(first.written.length, 2);
    assert.deepEqual(first.duplicates, []);
    const second = await ledger.store(history);
    assert.equal(second.written.length, 0, "the history copy of the same trades is not added");
    assert.equal(second.duplicates.length, 2);
    for (const duplicate of second.duplicates) {
      assert.equal(duplicate.matchedSource, "coinbase-engine-fills");
      assert.match(duplicate.reason, /already|same/i);
    }
    const read = await ledger.read();
    assert.equal(read.lots.length, 1);
    assert.equal(read.dispositions.length, 1);

    // The other way round gives the same answer.
    const other = await freshLedger("h3b");
    await other.store(history);
    const back = await other.store(engine);
    assert.equal(back.written.length, 0);
    assert.equal(back.duplicates.length, 2);
    assert.equal((await other.read()).lots.length, 1);
  });

  it("test_one_period_in_two_history_layouts_is_not_counted_twice", async () => {
    const ledger = await freshLedger("h3c");
    const v3 = runHistory(fixture("coinbase-history-v3.csv"), ledger.accountId);
    const v4 = runHistory(fixture("coinbase-history-v4.csv"), ledger.accountId);
    const first = await ledger.store(v3);
    assert.equal(first.written.length, 2);
    const second = await ledger.store(v4);
    assert.equal(second.written.length, 0);
    assert.equal(second.duplicates.length, 2);
    const read = await ledger.read();
    assert.equal(read.lots.length, 1);
    assert.equal(read.dispositions.length, 1);
  });

  it("test_duplicate_check_keeps_genuine_repeats_and_reimports", async () => {
    const ledger = await freshLedger("h3d");
    const twin = [
      V4_NO_ID_HEADER,
      '"2026-01-05 10:00:00 UTC","Buy","BTC","0.1","USD","","100.00","100.00","0.00",""',
      '"2026-01-05 10:00:00 UTC","Buy","BTC","0.1","USD","","100.00","100.00","0.00",""',
    ].join("\n") + "\n";
    const result = runHistory(twin, ledger.accountId);
    const first = await ledger.store(result);
    assert.equal(first.written.length, 2, "two identical rows in one file are two events");
    assert.deepEqual(first.duplicates, []);
    const again = await ledger.store(result);
    assert.equal(again.written.length, 2);
    assert.ok(again.written.every((entry) => entry.created === false), "re-importing the same file adds nothing");
    assert.deepEqual(again.duplicates, []);
    assert.equal((await ledger.read()).lots.length, 2);

    // A trade of a different size on the same day is a different trade.
    const different = runHistory(v4Csv(
      v4Row("y-1", "2026-01-05", "Buy", "BTC", "0.2", { subtotal: "100.00", total: "100.00", fees: "0.00" }),
      v4Row("y-2", "2026-01-05", "Buy", "BTC", "0.1", { subtotal: "250.00", total: "250.00", fees: "0.00" }),
      v4Row("y-3", "2026-01-06", "Buy", "BTC", "0.1", { subtotal: "100.00", total: "100.00", fees: "0.00" }),
    ), ledger.accountId);
    const third = await ledger.store(different);
    assert.equal(third.written.length, 3);
    assert.deepEqual(third.duplicates, []);
  });

  it("test_duplicate_check_holds_the_whole_trade_and_names_it", async () => {
    const ledger = await freshLedger("h3e");
    const engine = runFills(fills(
      "2026-04-01T09:00:00Z,XRP-USDC,XRP,USDC,BUY,FILL,50,2.5,0.25,125,-125.25,t-90,o,c,live",
    ), ledger.accountId);
    await ledger.store(engine);
    const history = runHistory(v4Csv(
      v4Row("z-1", "2026-04-01", "Advanced Trade Buy", "XRP", "50", { subtotal: "125.00", total: "125.25", fees: "0.25", notes: "Bought 50 XRP for 125 USDC on XRP-USDC at 2.5 USDC/XRP" }),
    ), ledger.accountId);
    // Lot 50 XRP / 125.00 and USDC disposition 125.25 both match what the engine wrote.
    const out = await ledger.store(history);
    assert.equal(out.written.length, 0);
    assert.equal(out.duplicates.length, 2);
    const entry = out.duplicates.find((item) => item.sourceRowId === "z-1:lot");
    assert.equal(entry.asset, "XRP");
    assert.equal(entry.date, "2026-04-01");
    assert.equal(entry.units, 50);
    assert.equal(entry.matchedSourceRowId, "t-90:lot");
  });

  it("test_duplicate_check_tolerance", async () => {
    const ledger = await freshLedger("h3f");
    // Native-ID history row first; the later rows come from a file with no IDs (hash keys),
    // the layout switch, so the same-source rule does not apply and the tolerance does.
    await ledger.store(runHistory(v4Csv(
      v4Row("p-1", "2026-05-01", "Buy", "BTC", "0.1", { subtotal: "100.00", total: "100.00", fees: "0.00" }),
    ), ledger.accountId));
    const noId = (amount) => [
      V4_NO_ID_HEADER,
      `"2026-05-01 10:00:00 UTC","Buy","BTC","0.1","USD","","${amount}","${amount}","0.00",""`,
    ].join("\n") + "\n";
    // 100.00 vs 100.02 is within the tolerance; 100.00 vs 105.00 is not.
    const near = await ledger.store(runHistory(noId("100.02"), ledger.accountId));
    assert.equal(near.duplicates.length, 1);
    const far = await ledger.store(runHistory(noId("105.00"), ledger.accountId));
    assert.equal(far.duplicates.length, 0);
    assert.equal(far.written.length, 1);
    // A different account is never a duplicate.
    const elsewhere = await ledger.store(runHistory(noId("100.00"), "another-account"));
    assert.equal(elsewhere.duplicates.length, 0);
  });
});
