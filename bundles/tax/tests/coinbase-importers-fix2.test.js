#!/usr/bin/env node

/**
 * Crow Tax — Coinbase importer fix round (T3a re-review): a re-import keeps real repeats, informational
 * notes do not block a wash sale, a tighter duplicate match, Notes that must agree with the row.
 *
 * Every value is synthetic, and every expected number has its arithmetic in the comment
 * above it.
 *
 * Run: node --test tests/coinbase-importers-fix2.test.js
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
import { applyWashSales, INFORMATIONAL_REASONS } from "../engine/lots/wash.js";
import { buildForm8949 } from "../engine/forms/f8949.js";
import { TIME_ZONE_REASON } from "../engine/importers/common.js";
import { acct, ledger as book, lot as bookLot, sale as bookSale } from "./helpers/lots-builders.js";
import { createDbClient } from "../server/db.js";
import { initTaxTables } from "../server/init-tables.js";
import { getKeyring } from "../server/at-rest.js";
import { ensureLedgerSchema, readLedger, upsertRecord, storeImportedRecords } from "../server/ledger-db.js";

const KEY = "test-key-aaaaaaaaaaaaaaaa";
const ROOT = mkdtempSync(join(tmpdir(), "crow-tax-cb-fix2-"));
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

describe("Crow Tax: Coinbase importers, T3a re-review fixes", () => {
  it("test_n1_quarter_then_full_year_keeps_two_real_identical_buys", async () => {
    const ledger = await freshLedger("n1");
    const one = v4Row("b-1", "2026-03-01", "Buy", "BTC", "0.1", { subtotal: "100.00", total: "100.00", fees: "0.00" });
    const two = v4Row("b-2", "2026-03-01", "Buy", "BTC", "0.1", { subtotal: "100.00", total: "100.00", fees: "0.00" });
    const quarter = await ledger.store(runHistory(v4Csv(one), ledger.accountId));
    assert.equal(quarter.written.length, 1);
    const year = await ledger.store(runHistory(v4Csv(one, two), ledger.accountId));
    assert.deepEqual(year.duplicates, [], "the second buy is a real event, not a copy of the first");
    assert.equal((await ledger.read()).lots.length, 2, "both identical buys are kept");
  });

  it("test_n2_informational_note_does_not_stop_the_wash_sale", () => {
    // 100 ACME bought 2026-01-02 for 1,000, sold 2026-03-01 for 500 (loss 500), and 100
    // bought back 2026-03-10: the whole 500 loss is disallowed (W of 500), gain 0.
    const build = (note) => {
      const s = bookSale("S1", "A", "ACME", 100, "2026-03-01", 500);
      if (note) s.needsReview = [note];
      const data = book({
        accounts: [acct("A", "taxable", "taxpayer")],
        lots: [bookLot("L1", "A", "ACME", 100, "2026-01-02", 1000), bookLot("L2", "A", "ACME", 100, "2026-03-10", 600)],
        dispositions: [s],
      });
      const rows = matchDispositions(data, 2026);
      return applyWashSales(rows, data, { year: 2026 }).rows.find((row) => String(row.rowId).startsWith("S1"));
    };
    const plain = build(null);
    assert.equal(plain.adjustments.find((a) => a.code === "W")?.amount, 500, "control: a W of 500");
    const noted = build(TIME_ZONE_REASON);
    assert.equal(noted.adjustments.find((a) => a.code === "W")?.amount, 500, "an informational note still gets the W");
    assert.equal(noted.gainLoss, 0);
    assert.ok(noted.needsReview.some((text) => /New Year/.test(text)), "and the note is still shown");
  });

  it("test_n2_blocked_rows_still_skip_the_wash_pass", () => {
    // A sale with no known proceeds cannot have a loss worked out, so no W.
    const s = bookSale("S1", "A", "ACME", 100, "2026-03-01", null);
    const data = book({
      accounts: [acct("A", "taxable", "taxpayer")],
      lots: [bookLot("L1", "A", "ACME", 100, "2026-01-02", 1000), bookLot("L2", "A", "ACME", 100, "2026-03-10", 600)],
      dispositions: [s],
    });
    const rows = matchDispositions(data, 2026);
    const row = applyWashSales(rows, data, { year: 2026 }).rows.find((r) => String(r.rowId).startsWith("S1"));
    assert.deepEqual(row.adjustments, []);
    assert.equal(row.gainLoss, null);
  });

  it("test_n3_small_same_day_rewards_with_different_units_are_not_duplicates", async () => {
    const ledger = await freshLedger("n3a");
    await ledger.store(runHistory(v4Csv(
      v4Row("r-1", "2026-03-04", "Staking Income", "ETH", "0.00001", { subtotal: "0.03", total: "0.03", fees: "0.00" }),
    ), ledger.accountId));
    // 0.03 vs 0.07 is within 5 cents, but 0.00001 vs 0.00002 ETH is not the same reward.
    const out = await ledger.store(runHistory(v4Csv(
      v4Row("r-2", "2026-03-04", "Staking Income", "ETH", "0.00002", { subtotal: "0.07", total: "0.07", fees: "0.00" }),
    ), ledger.accountId));
    assert.deepEqual(out.duplicates, []);
    const data = await ledger.read();
    assert.equal(data.incomeItems.length, 2);
    assert.equal(data.lots.length, 2);
  });

  it("test_n3_a_purchase_and_a_reward_of_one_day_are_not_each_others_duplicates", async () => {
    const ledger = await freshLedger("n3b");
    await ledger.store(runHistory(v4Csv(
      v4Row("b-1", "2026-03-04", "Buy", "ETH", "0.5", { subtotal: "100.00", total: "100.00", fees: "0.00" }),
    ), ledger.accountId));
    const out = await ledger.store(runHistory(v4Csv(
      v4Row("r-1", "2026-03-04", "Staking Income", "ETH", "0.5", { subtotal: "100.00", total: "100.00", fees: "0.00" }),
    ), ledger.accountId));
    assert.deepEqual(out.duplicates, [], "a reward lot is not the same event as a buy");
  });

  it("test_n3_the_duplicate_reason_says_when_the_history_row_carries_a_cost", async () => {
    const ledger = await freshLedger("n3c");
    // The engine's ETH-BTC buy has no dollar cost; the history's row for the same trade does.
    await ledger.store(runFills(fills(
      "2026-03-02T10:00:00Z,ETH-BTC,ETH,BTC,BUY,FILL,1,0.05,0.0001,0.05,-0.0501,t-1,o,c,live",
    ), ledger.accountId));
    const out = await ledger.store(runHistory(v4Csv(
      v4Row("h-1", "2026-03-02", "Advanced Trade Buy", "ETH", "1", {
        subtotal: "3000.00", total: "3003.00", fees: "3.00", notes: "Bought 1 ETH for 0.05 BTC on ETH-BTC at 0.05 BTC/ETH",
      }),
    ), ledger.accountId));
    const lotDup = out.duplicates.find((entry) => entry.sourceRowId === "h-1:lot");
    assert.ok(lotDup, "the history lot is held as a duplicate");
    assert.match(lotDup.reason, /no cost/i, "the reason says the stored one has no cost");
    assert.match(lotDup.reason, /3,?000/, "and names the cost this one carries");
  });

  it("test_n5_advanced_trade_notes_must_agree_with_the_row", () => {
    const result = runHistory(v4Csv(
      // Row says 1 ETH; Notes say 5 SOL.
      v4Row("a-1", "2026-03-10", "Advanced Trade Buy", "ETH", "1", { subtotal: "3000.00", total: "3003.00", fees: "3.00", notes: "Bought 5 SOL for 3000 USDC on SOL-USDC at 600 USDC/SOL" }),
      // Row says 1 ETH; Notes say 2 ETH.
      v4Row("a-2", "2026-03-11", "Advanced Trade Buy", "ETH", "1", { subtotal: "3000.00", total: "3003.00", fees: "3.00", notes: "Bought 2 ETH for 6000 USDC on ETH-USDC at 3000 USDC/ETH" }),
      // Agrees.
      v4Row("a-3", "2026-03-12", "Advanced Trade Buy", "ETH", "1", { subtotal: "3000.00", total: "3003.00", fees: "3.00", notes: "Bought 1 ETH for 3000 USDC on ETH-USDC at 3000 USDC/ETH" }),
      v4Row("a-4", "2026-03-13", "Advanced Trade Sell", "ETH", "1", { subtotal: "3000.00", total: "2997.00", fees: "3.00", notes: "Sold 7 BTC for 3000 USDC on BTC-USDC at 428 USDC/BTC" }),
    ));
    noRecordFor(result, "a-1");
    noRecordFor(result, "a-2");
    noRecordFor(result, "a-4");
    assert.ok(byKey(result, "a-3:lot"));
    assert.match(classified(result, 2).reason, /notes/i);
    assert.ok(classified(result, 3));
    assert.ok(classified(result, 5));
  });
  it("test_q1_two_same_size_engine_fills_in_separate_calls_are_both_written", async () => {
    const ledger = await freshLedger("q1a");
    const f1 = "2026-03-02T10:00:00Z,XRP-USD,XRP,USD,BUY,FILL,100,0.5,0.05,50,-50.05,t-1,o1,c1,live";
    const f2 = "2026-03-02T14:00:00Z,XRP-USD,XRP,USD,BUY,FILL,100,0.5,0.05,50,-50.05,t-2,o2,c2,live";
    await ledger.store(runFills(fills(f1), ledger.accountId));
    const out = await ledger.store(runFills(fills(f2), ledger.accountId));
    assert.deepEqual(out.duplicates, [], "a second fill from the same source is a real event");
    assert.equal((await ledger.read()).lots.length, 2);
  });

  it("test_q1_two_same_size_history_rows_in_separate_calls_are_both_written", async () => {
    const ledger = await freshLedger("q1b");
    const row = (id) => v4Row(id, "2026-03-07", "Buy", "BTC", "0.1", { subtotal: "100.00", total: "100.00", fees: "0.00" });
    await ledger.store(runHistory(v4Csv(row("h-9")), ledger.accountId));
    const out = await ledger.store(runHistory(v4Csv(row("h-10")), ledger.accountId));
    assert.deepEqual(out.duplicates, []);
    assert.equal((await ledger.read()).lots.length, 2);
  });

  it("test_q1_same_source_native_ids_a_cent_apart_are_both_written", async () => {
    const ledger = await freshLedger("q1c");
    const row = (id, amount) => v4Row(id, "2026-03-07", "Buy", "BTC", "0.1", { subtotal: amount, total: amount, fees: "0.00" });
    await ledger.store(runHistory(v4Csv(row("h-1", "100.00")), ledger.accountId));
    const out = await ledger.store(runHistory(v4Csv(row("h-2", "100.01")), ledger.accountId));
    assert.deepEqual(out.duplicates, []);
    assert.equal((await ledger.read()).lots.length, 2);
  });

  const noIdRow = (ts, amount, notes = "") => `"${ts}","Buy","BTC","0.1","USD","","${amount}","${amount}","0.00","${notes}"`;
  const noIdCsv = (...rows) => [V4_NO_ID_HEADER, ...rows].join("\n") + "\n";

  it("test_f1_one_no_id_row_formatted_with_a_dollar_sign_is_held", async () => {
    const ledger = await freshLedger("f1a");
    await ledger.store(runHistory(noIdCsv(noIdRow("2026-05-01 10:00:00 UTC", "100.00")), ledger.accountId));
    const out = await ledger.store(runHistory(noIdCsv(noIdRow("2026-05-01 10:00:00 UTC", "$100.00")), ledger.accountId));
    assert.equal(out.duplicates.length, 1, "the same trade in another format is held, not written twice");
    assert.equal((await ledger.read()).lots.length, 1);
  });

  it("test_f1_one_no_id_row_with_an_iso_timestamp_is_held", async () => {
    const ledger = await freshLedger("f1b");
    await ledger.store(runHistory(noIdCsv(noIdRow("2026-05-01 10:00:00 UTC", "100.00")), ledger.accountId));
    const out = await ledger.store(runHistory(noIdCsv(noIdRow("2026-05-01T10:00:00Z", "100.00")), ledger.accountId));
    assert.equal(out.duplicates.length, 1);
    assert.equal((await ledger.read()).lots.length, 1);
  });

  it("test_f1_two_hash_keyed_rows_go_through_the_tolerance_check", async () => {
    const ledger = await freshLedger("f1c");
    await ledger.store(runHistory(noIdCsv(noIdRow("2026-05-01 10:00:00 UTC", "100.00")), ledger.accountId));
    const near = await ledger.store(runHistory(noIdCsv(noIdRow("2026-05-01 10:00:00 UTC", "100.01")), ledger.accountId));
    assert.equal(near.duplicates.length, 1, "a cent apart is held");
    const far = await ledger.store(runHistory(noIdCsv(noIdRow("2026-05-01 10:00:00 UTC", "105.00")), ledger.accountId));
    assert.equal(far.duplicates.length, 0, "five dollars apart is written");
    assert.equal(far.written.length, 1);
  });

  const lossBook = (sale, lotOverrides) => book({
    accounts: [acct("A", "taxable", "taxpayer")],
    lots: [lotOverrides ?? bookLot("L1", "A", "ACME", 100, "2026-01-02", 1000), bookLot("L2", "A", "ACME", 100, "2026-03-10", 600)],
    dispositions: [sale],
  });

  it("test_q2_a_gift_row_with_no_donor_date_is_still_blocked_in_wash", () => {
    const gift = bookLot("G1", "A", "ACME", 100, "2026-01-02", null, { acquisitionType: "gift", donorBasis: 1000, fmvAtGift: 1200 });
    const data = lossBook(bookSale("S1", "A", "ACME", 100, "2026-03-01", 500), gift);
    const rows = matchDispositions(data, 2026);
    const raw = rows.find((r) => String(r.rowId).startsWith("S1"));
    assert.ok(raw.needsReview.length > 0, "control: the matcher flags the gift for review");
    const row = applyWashSales(rows, data, { year: 2026 }).rows.find((r) => String(r.rowId).startsWith("S1"));
    assert.equal(row.adjustments.find((a) => a.code === "W"), undefined, "a row waiting on review gets no W");
  });

  it("test_q2_any_non_allowlisted_needs_review_makes_the_form_throw", () => {
    const s = bookSale("S1", "A", "ACME", 100, "2026-03-01", 500, { needsReview: ["units may be wrong: this was a 1:10 split"] });
    const data = lossBook(s);
    assert.throws(() => buildForm8949(data, 2026), /cannot be filed/);
    const row = applyWashSales(matchDispositions(data, 2026), data, { year: 2026 }).rows.find((r) => String(r.rowId).startsWith("S1"));
    assert.equal(row.adjustments.find((a) => a.code === "W"), undefined, "and it is not washed");
  });

  it("test_q2_the_allowlist_is_exact_and_is_the_importers_own_string", () => {
    assert.deepEqual([...INFORMATIONAL_REASONS], [TIME_ZONE_REASON]);
    const s = bookSale("S1", "A", "ACME", 100, "2026-03-01", 500, { needsReview: ["this happened within a day of New Year's Day in UTC"] });
    assert.throws(() => buildForm8949(lossBook(s), 2026), /cannot be filed/, "a near-miss string blocks");
  });

  it("test_q2_the_time_zone_note_alone_does_not_stop_the_form_but_still_shows", () => {
    const s = bookSale("S1", "A", "ACME", 100, "2026-03-01", 500, { needsReview: [TIME_ZONE_REASON] });
    const form = buildForm8949(lossBook(s), 2026);
    assert.ok(form, "the form builds");
    assert.ok(Array.isArray(form.checkBeforeFiling), "the form returns a check-before-filing list");
    assert.ok(
      form.checkBeforeFiling.some((item) => item.text === TIME_ZONE_REASON && String(item.rowId).startsWith("S1")),
      "and the time-zone note is on it, with the row it belongs to",
    );
  });
});
