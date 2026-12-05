#!/usr/bin/env node

/**
 * Crow Tax — the two Coinbase importers (engine/importers/coinbase-engine-fills.js and
 * coinbase-history.js).
 *
 * Both importers are pure: text in, records and review lists out. These tests store what
 * they return through the ledger's own upsert, read the ledger back, and run the lot
 * matcher over it, so the figures are the ones a return would use. Missing information
 * stays missing: a sale with no lot behind it has no basis, never a zero.
 *
 * Every value here is synthetic, and every expected number has its arithmetic in the
 * comment above it.
 *
 * Run: node --test tests/coinbase-importers.test.js
 */

import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { importCoinbaseEngineFills, ImportRefusedError as FillsRefused } from "../engine/importers/coinbase-engine-fills.js";
import {
  importCoinbaseHistory,
  parseNotes,
  HEADER_LAYOUTS,
  ImportRefusedError as HistoryRefused,
} from "../engine/importers/coinbase-history.js";
import { validateRecord } from "../engine/ledger-schema.js";
import { matchDispositions } from "../engine/lots/match.js";
import { createDbClient } from "../server/db.js";
import { initTaxTables } from "../server/init-tables.js";
import { getKeyring } from "../server/at-rest.js";
import { ensureLedgerSchema, readLedger, upsertRecord } from "../server/ledger-db.js";

// Synthetic values only.
const KEY = "test-key-aaaaaaaaaaaaaaaa";

const ROOT = mkdtempSync(join(tmpdir(), "crow-tax-cb-import-"));
process.env.CROW_HOME = join(ROOT, "home");
mkdirSync(process.env.CROW_HOME, { recursive: true });

const opened = [];
after(() => {
  for (const db of opened) { try { db.close(); } catch { /* already closed */ } }
  try { rmSync(ROOT, { recursive: true, force: true }); } catch { /* best effort */ }
});

let counted = 0;

/** One scratch database with a household, a keyring and one taxable account. */
async function freshLedger(name) {
  const db = createDbClient(join(ROOT, `${name}-${++counted}.db`));
  opened.push(db);
  await initTaxTables(db);
  await ensureLedgerSchema(db);
  const keyring = await getKeyring(db, { key: KEY });
  const householdId = `${name}-household`;
  const written = (kind, record) => upsertRecord(db, keyring, kind, { householdId, ...record });
  const account = await written("accounts", {
    source: "manual-entry",
    sourceRowId: "acct-cb",
    name: "Coinbase",
    accountType: "taxable",
    owner: "taxpayer",
  });
  return { db, keyring, householdId, written, accountId: account.id };
}

/** Store every record an importer returned; the stored ids by source row id. */
async function store(ledger, result) {
  const stored = new Map();
  for (const { kind, record } of result.records) {
    stored.set(record.sourceRowId, { kind, ...(await ledger.written(kind, record)) });
  }
  return stored;
}

const fixture = (name) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");

const byKey = (result, key) => result.records.find((entry) => entry.record.sourceRowId === key);
const recordOf = (result, key) => {
  const entry = byKey(result, key);
  assert.ok(entry, `a record with the key ${key}`);
  return entry.record;
};

const FILLS_HEADER = "timestamp_utc,product,base_currency,quote_currency,side,trade_type,base_size,price,fee,gross_quote,net_quote,trade_id,order_id,client_order_id,mode";
const V4_HEADER = HEADER_LAYOUTS.v4.join(",");
const V4_NO_ID_HEADER = HEADER_LAYOUTS["v4-no-id"].join(",");

/** One v4 row as CSV text; every cell is quoted so commas are safe. */
function v4Row(id, date, type, asset, qty, { subtotal = "", total = "", fees = "", notes = "", currency = "USD" } = {}) {
  const cells = [id, `${date} 10:00:00 UTC`, type, asset, qty, currency, "", subtotal, total, fees, notes];
  return cells.map((cell) => `"${cell}"`).join(",");
}
const v4Csv = (...rows) => [V4_HEADER, ...rows].join("\n") + "\n";

describe("Crow Tax: Coinbase importers", () => {
  it("test_engine_fills_to_dispositions", async () => {
    const ledger = await freshLedger("fills");
    const result = importCoinbaseEngineFills(fixture("coinbase-engine-fills.csv"), { accountId: ledger.accountId });
    assert.equal(result.source, "coinbase-engine-fills");
    assert.equal(result.format, "engine-fills");
    // t-001 lot, t-002 disposition, t-003 lot + USDC disposition, t-004 disposition + USDC lot.
    assert.equal(result.records.length, 6);
    assert.equal(result.skipped.length, 1);
    assert.match(result.skipped[0].reason, /practice|dry/i);
    assert.equal(result.skipped[0].rowNumber, 6);

    for (const { kind, record } of result.records) {
      assert.doesNotThrow(() => validateRecord(kind, record), `${record.sourceRowId} is a valid ${kind} record`);
      assert.equal(record.source, "coinbase-engine-fills");
    }

    const lot1 = byKey(result, "t-001:lot");
    assert.equal(lot1.kind, "lots");
    assert.deepEqual(
      { ...lot1.record },
      {
        source: "coinbase-engine-fills",
        sourceRowId: "t-001:lot",
        accountId: ledger.accountId,
        asset: "XRP",
        assetClass: "digital_asset",
        units: 100,
        acquiredAt: "2025-02-10",
        cost: 200,
        fees: 1,
        acquisitionType: "buy",
        covered: false,
      },
    );

    const sale = byKey(result, "t-002");
    assert.equal(sale.kind, "dispositions");
    assert.equal(sale.record.asset, "XRP");
    assert.equal(sale.record.units, 40);
    assert.equal(sale.record.disposedAt, "2026-03-05");
    assert.equal(sale.record.proceeds, 120);
    assert.equal(sale.record.fees, 0.5);
    assert.equal(sale.record.proceedsAre, "gross");
    assert.equal(sale.record.type, "sale");
    assert.equal(sale.record.box, "unknown");
    assert.equal(sale.record.reportedForm, "none");

    // t-003 bought 50 XRP for 125.00 + 0.25 fee, paid in USDC: the XRP lot and a USDC
    // disposition of 125.00 + 0.25 = 125.25 USDC.
    const lot3 = recordOf(result, "t-003:lot");
    assert.equal(lot3.units, 50);
    assert.equal(lot3.cost, 125);
    assert.equal(lot3.fees, 0.25);
    const spent = byKey(result, "t-003:quote");
    assert.equal(spent.kind, "dispositions");
    assert.equal(spent.record.asset, "USDC");
    assert.equal(spent.record.units, 125.25);
    assert.equal(spent.record.proceeds, 125.25);
    assert.equal(spent.record.type, "crypto_to_crypto");
    assert.match(spent.record.description, /USDC valued at 1 USD each/);

    // t-004 sold 10 XRP for 30.00 USDC with a 0.10 fee: the XRP disposition, and a USDC lot
    // of 30.00 - 0.10 = 29.90.
    const sale4 = recordOf(result, "t-004");
    assert.equal(sale4.type, "crypto_to_crypto");
    assert.equal(sale4.proceeds, 30);
    assert.equal(sale4.fees, 0.1);
    const got = byKey(result, "t-004:quote");
    assert.equal(got.kind, "lots");
    assert.equal(got.record.asset, "USDC");
    assert.equal(got.record.units, 29.9);
    assert.equal(got.record.cost, 29.9);
    assert.equal(got.record.acquiredAt, "2026-05-02");

    const stored = await store(ledger, result);
    const read = await readLedger(ledger.db, ledger.keyring, { householdId: ledger.householdId });
    const rows = matchDispositions(read, 2026);

    // t-002: 40 of the 100 units; the lot's basis is 200 + 1 fee = 201, so 40/100 x 201 = 80.40.
    // Fees on a gross sale come off as an adjustment: 120 - 80.40 - 0.50 = 39.10. Bought
    // 2025-02-10, sold 2026-03-05: more than a year, so long.
    const row = rows.find((r) => r.dispositionId === stored.get("t-002").id);
    assert.ok(row);
    assert.equal(row.basis, 80.4);
    assert.equal(row.needsBasis, false);
    assert.equal(row.term, "long");
    assert.equal(row.gainLoss, 39.1);

    // t-003's USDC disposition is on 2026-04-01 and the first USDC lot arrives 2026-05-02,
    // so nothing stands behind it: no basis, and no number made up.
    const usdc = rows.find((r) => r.dispositionId === stored.get("t-003:quote").id);
    assert.ok(usdc);
    assert.equal(usdc.needsBasis, true);
    assert.equal(usdc.basis, null);
  });

  it("test_engine_fills_rejects_non_live", () => {
    const text = [
      FILLS_HEADER,
      "2026-01-02T00:00:00Z,XRP-USD,XRP,USD,BUY,FILL,5,3.00,0.01,15.00000000,-15.01000000,t-9,o-9,c-9,dry",
      "2026-01-03T00:00:00Z,XRP-USD,XRP,USD,BUY,FILL,5,3.00,0.01,15.00000000,-15.01000000,t-10,o-10,c-10,paper",
      "",
    ].join("\n");
    const result = importCoinbaseEngineFills(text, { accountId: "A" });
    assert.equal(result.records.length, 0);
    assert.equal(result.skipped.length, 2);
    for (const skipped of result.skipped) assert.match(skipped.reason, /practice/i);
  });

  it("test_engine_fills_header", () => {
    const empty = importCoinbaseEngineFills(`${FILLS_HEADER}\n`, { accountId: "A" });
    assert.deepEqual(empty.records, []);
    assert.deepEqual(empty.skipped, []);

    // The same columns in another order are not guessed at.
    const reordered = "product,timestamp_utc,base_currency,quote_currency,side,trade_type,base_size,price,fee,gross_quote,net_quote,trade_id,order_id,client_order_id,mode\n";
    for (const text of [reordered, "Date,Kind,Coin\n1,2,3\n"]) {
      assert.throws(
        () => importCoinbaseEngineFills(text, { accountId: "A" }),
        (err) => {
          assert.equal(err.name, "ImportRefusedError");
          assert.ok(err instanceof FillsRefused);
          assert.match(err.message, /nothing was imported/i);
          assert.doesNotMatch(err.message, /undefined|\bat \S+:\d+/);
          return true;
        },
      );
    }
    assert.equal(FillsRefused, HistoryRefused, "one error class for both importers");

    for (const accountId of [undefined, "", "  "]) {
      assert.throws(
        () => importCoinbaseEngineFills(`${FILLS_HEADER}\n`, { accountId }),
        (err) => err.name === "ImportRefusedError" && /account/i.test(err.message),
      );
    }
  });

  it("test_history_buys_sends_rewards_spends", async () => {
    const ledger = await freshLedger("full");
    const result = importCoinbaseHistory(fixture("coinbase-history-v4-full.csv"), { accountId: ledger.accountId });
    assert.equal(result.source, "coinbase-history");
    assert.equal(result.format, "v4");
    // Records: Buy lot (1), Sell (1), Convert disposition + ETH lot (2), staking income +
    // lot (2), Earn income + lot (2), Advanced Trade Buy lot + USDC disposition (2) = 10.
    assert.equal(result.records.length, 10);
    // Rows 4 (Send), 5 (Receive), 10 (Donation), 11 (Admin Debit); line 1 is the header.
    assert.deepEqual(result.needsClassification.map((entry) => entry.rowNumber), [5, 6, 11, 12]);
    assert.equal(result.ignored.length, 1);
    assert.equal(result.skipped.length, 0);
    for (const { kind, record } of result.records) {
      assert.doesNotThrow(() => validateRecord(kind, record));
    }

    const buy = recordOf(result, "row-0001:lot");
    assert.equal(buy.units, 0.1);
    assert.equal(buy.cost, 4000);
    assert.equal(buy.fees, 40);
    assert.equal(buy.acquiredAt, "2025-01-15");
    assert.equal(buy.acquisitionType, "buy");
    assert.equal(buy.assetClass, "digital_asset");
    assert.equal(buy.accountId, ledger.accountId);

    const sell = recordOf(result, "row-0002:disp");
    assert.equal(sell.units, 0.04);
    assert.equal(sell.proceeds, 2400);
    assert.equal(sell.fees, 24);
    assert.equal(sell.proceedsAre, "gross");
    assert.equal(sell.type, "sale");
    assert.equal(sell.box, "unknown");
    assert.equal(sell.reportedForm, "none");

    const convert = recordOf(result, "row-0003:disp");
    assert.equal(convert.units, 0.02);
    assert.equal(convert.proceeds, 1200);
    assert.equal(convert.fees, 12);
    assert.equal(convert.type, "crypto_to_crypto");
    // The ETH received: its cost is the 1,200 given up less the 12 fee, 1,200 - 12 = 1,188.
    const got = byKey(result, "row-0003:in-lot");
    assert.equal(got.kind, "lots");
    assert.equal(got.record.asset, "ETH");
    assert.equal(got.record.units, 0.5);
    assert.equal(got.record.cost, 1188);

    const send = result.needsClassification.find((entry) => entry.rowNumber === 5);
    assert.equal(send.direction, "out");
    assert.equal(send.value, -300);
    assert.equal(send.asset, "ETH");
    assert.ok(send.reason.length > 20);
    const receive = result.needsClassification.find((entry) => entry.rowNumber === 6);
    assert.equal(receive.direction, "in");
    assert.equal(receive.asset, "SOL");
    for (const id of ["row-0004", "row-0005", "row-0010", "row-0011"]) {
      assert.ok(
        !result.records.some((entry) => entry.record.sourceRowId.startsWith(`${id}:`)),
        `${id} makes no record`,
      );
    }
    for (const entry of result.needsClassification) assert.ok(entry.reason && entry.reason.length > 10);
    assert.deepEqual(
      result.needsClassification.filter((e) => e.rowNumber >= 11).map((e) => e.type),
      ["Donation", "Admin Debit"],
    );
    assert.match(result.ignored[0].reason, /cash movement/);

    // Advanced Trade Buy of 1 ETH for 2,000 USDC with a 10 fee: the ETH lot at 2,000 plus
    // 10 fees, and a USDC disposition of the amount plus the fee, 2,000 + 10 = 2,010, at
    // 1 USD each (the same as the engine importer: gross plus fee).
    const atb = recordOf(result, "row-0009:lot");
    assert.equal(atb.asset, "ETH");
    assert.equal(atb.cost, 2000);
    assert.equal(atb.fees, 10);
    const usdc = byKey(result, "row-0009:quote");
    assert.equal(usdc.kind, "dispositions");
    assert.equal(usdc.record.asset, "USDC");
    assert.equal(usdc.record.units, 2010);
    assert.equal(usdc.record.proceeds, 2010);
    assert.equal(usdc.record.type, "crypto_to_crypto");

    const stored = await store(ledger, result);
    const read = await readLedger(ledger.db, ledger.keyring, { householdId: ledger.householdId });
    const rows = matchDispositions(read, 2026);
    // The sale used 0.04 of the 0.1 BTC lot: 0.04/0.1 x (4,000 + 40) = 0.4 x 4,040 = 1,616.00.
    // Bought 2025-01-15, sold 2026-02-20: long.
    const row = rows.find((r) => r.dispositionId === stored.get("row-0002:disp").id);
    assert.equal(row.basis, 1616);
    assert.equal(row.term, "long");
    assert.equal(row.needsBasis, false);
  });

  it("test_staking_income_fmv_basis", async () => {
    const result = importCoinbaseHistory(fixture("coinbase-history-v4-full.csv"), { accountId: "A" });
    const staking = byKey(result, "row-0006:income");
    assert.equal(staking.kind, "income_items");
    assert.equal(staking.record.kind, "staking");
    assert.equal(staking.record.amount, 3);
    assert.equal(staking.record.receivedAt, "2026-04-01");
    assert.equal(staking.record.asset, "ETH");
    const stakedLot = recordOf(result, "row-0006:lot");
    assert.equal(stakedLot.cost, 3);
    assert.equal(stakedLot.units, 0.001);
    assert.equal(stakedLot.acquisitionType, "reward");
    assert.equal(stakedLot.acquiredAt, "2026-04-01");
    const earn = recordOf(result, "row-0007:income");
    assert.equal(earn.kind, "reward");
    assert.equal(earn.amount, 1.5);

    // Receive the staking reward at 3.00, then sell the same 0.001 ETH for 5.00 with no
    // fee: the basis is the 3.00 counted as income, and the gain is 5.00 - 3.00 = 2.00.
    const ledger = await freshLedger("staking");
    const text = v4Csv(
      v4Row("s-1", "2026-04-01", "Staking Income", "ETH", "0.001", { subtotal: "3.00", total: "3.00", fees: "0.00" }),
      v4Row("s-2", "2026-06-01", "Sell", "ETH", "0.001", { subtotal: "5.00", total: "5.00", fees: "0.00" }),
    );
    const imported = importCoinbaseHistory(text, { accountId: ledger.accountId });
    const stored = await store(ledger, imported);
    const read = await readLedger(ledger.db, ledger.keyring, { householdId: ledger.householdId });
    const row = matchDispositions(read, 2026).find((r) => r.dispositionId === stored.get("s-2:disp").id);
    assert.equal(row.basis, 3);
    assert.equal(row.gainLoss, 2);
    assert.equal(row.needsBasis, false);

    // No subtotal, no total and no price: no value to count, so nothing is made up.
    const blank = importCoinbaseHistory(
      v4Csv(v4Row("b-1", "2026-04-01", "Rewards Income", "ETH", "0.001")),
      { accountId: "A" },
    );
    assert.equal(blank.records.length, 0);
    assert.equal(blank.skipped.length, 0, "income that could carry tax is handed back, not only skipped");
    assert.equal(blank.needsClassification.length, 1);
    assert.match(blank.needsClassification[0].reason, /market value/);
  });

  it("test_usdc_disposition", async () => {
    const ledger = await freshLedger("usdc");
    const text = v4Csv(
      v4Row("u-1", "2026-01-05", "Buy", "USDC", "500", { subtotal: "500.00", total: "500.00", fees: "0.00", notes: "Bought 500 USDC for $500.00 USD" }),
      v4Row("u-2", "2026-02-01", "Sell", "USDC", "200", { subtotal: "200.00", total: "200.00", fees: "0.00", notes: "Sold 200 USDC for $200.00 USD" }),
    );
    const result = importCoinbaseHistory(text, { accountId: ledger.accountId });
    const sale = byKey(result, "u-2:disp");
    assert.equal(sale.kind, "dispositions");
    assert.equal(sale.record.asset, "USDC");
    assert.equal(sale.record.type, "stablecoin_redemption");
    const stored = await store(ledger, result);
    const read = await readLedger(ledger.db, ledger.keyring, { householdId: ledger.householdId });
    const row = matchDispositions(read, 2026).find((r) => r.dispositionId === stored.get("u-2:disp").id);
    // 200 of the 500 USDC lot that cost 500: 200/500 x 500 = 200, so 200 - 200 = 0.
    assert.equal(row.basis, 200);
    assert.equal(row.gainLoss, 0);
    assert.equal(row.needsBasis, false);
  });

  it("test_reimport_idempotent", async () => {
    const counts = (read) => [read.lots.length, read.dispositions.length, read.incomeItems.length];

    const fills = await freshLedger("again-fills");
    const fillsText = fixture("coinbase-engine-fills.csv");
    const first = await store(fills, importCoinbaseEngineFills(fillsText, { accountId: fills.accountId }));
    assert.ok([...first.values()].every((entry) => entry.created === true));
    const before = counts(await readLedger(fills.db, fills.keyring, { householdId: fills.householdId }));
    const second = await store(fills, importCoinbaseEngineFills(fillsText, { accountId: fills.accountId }));
    assert.ok([...second.values()].every((entry) => entry.created === false));
    assert.deepEqual(counts(await readLedger(fills.db, fills.keyring, { householdId: fills.householdId })), before);

    const history = await freshLedger("again-history");
    const historyText = fixture("coinbase-history-v4-full.csv");
    const one = await store(history, importCoinbaseHistory(historyText, { accountId: history.accountId }));
    assert.ok([...one.values()].every((entry) => entry.created === true));
    const beforeHistory = counts(await readLedger(history.db, history.keyring, { householdId: history.householdId }));
    const two = await store(history, importCoinbaseHistory(historyText, { accountId: history.accountId }));
    assert.ok([...two.values()].every((entry) => entry.created === false));
    assert.deepEqual(counts(await readLedger(history.db, history.keyring, { householdId: history.householdId })), beforeHistory);

    // Without an ID column the key is a hash of the row's own text plus its occurrence.
    const v3a = importCoinbaseHistory(fixture("coinbase-history-v3.csv"), { accountId: "A" });
    const v3b = importCoinbaseHistory(fixture("coinbase-history-v3.csv"), { accountId: "A" });
    const keys = v3a.records.map((entry) => entry.record.sourceRowId);
    assert.equal(keys.length, 2);
    for (const key of keys) assert.match(key, /^h-[0-9a-f]{16}-1:(lot|disp)$/);
    assert.deepEqual(v3b.records.map((entry) => entry.record.sourceRowId), keys);

    // A preamble in front changes no key.
    const plain = importCoinbaseHistory(fixture("coinbase-history-v4.csv"), { accountId: "A" });
    const withPreamble = importCoinbaseHistory(fixture("coinbase-history-v4-preamble.csv"), { accountId: "A" });
    assert.deepEqual(
      withPreamble.records.map((entry) => entry.record.sourceRowId),
      plain.records.map((entry) => entry.record.sourceRowId),
    );

    // Two genuinely identical rows are two events.
    const twin = [
      V4_NO_ID_HEADER,
      '"2026-01-05 10:00:00 UTC","Buy","BTC","0.1","USD","","100.00","100.00","0.00",""',
      '"2026-01-05 10:00:00 UTC","Buy","BTC","0.1","USD","","100.00","100.00","0.00",""',
    ].join("\n") + "\n";
    const ledger = await freshLedger("twins");
    const result = importCoinbaseHistory(twin, { accountId: ledger.accountId });
    const twinKeys = result.records.map((entry) => entry.record.sourceRowId);
    assert.equal(twinKeys.length, 2);
    assert.match(twinKeys[0], /^h-[0-9a-f]{16}-1:lot$/);
    assert.match(twinKeys[1], /^h-[0-9a-f]{16}-2:lot$/);
    await store(ledger, result);
    assert.equal((await readLedger(ledger.db, ledger.keyring, { householdId: ledger.householdId })).lots.length, 2);
  });

  it("test_missing_lots_needs_basis", async () => {
    const lone = await freshLedger("lone-sale");
    const sold = importCoinbaseHistory(
      v4Csv(v4Row("m-1", "2026-03-01", "Sell", "BTC", "0.05", { subtotal: "3000.00", total: "2985.00", fees: "15.00" })),
      { accountId: lone.accountId },
    );
    const storedSale = await store(lone, sold);
    const readLone = await readLedger(lone.db, lone.keyring, { householdId: lone.householdId });
    const row = matchDispositions(readLone, 2026).find((r) => r.dispositionId === storedSale.get("m-1:disp").id);
    assert.equal(row.needsBasis, true);
    assert.equal(row.basis, null);
    assert.ok(row.needsReview.some((text) => /no lots found/.test(text)));

    // A purchase with no subtotal: a lot that asks for its cost, and no cost field at all.
    const blank = await freshLedger("blank-buy");
    const bought = importCoinbaseHistory(
      v4Csv(
        v4Row("m-2", "2025-01-05", "Buy", "BTC", "0.1"),
        v4Row("m-3", "2026-03-01", "Sell", "BTC", "0.05", { subtotal: "3000.00", total: "3000.00", fees: "0.00" }),
      ),
      { accountId: blank.accountId },
    );
    const lot = recordOf(bought, "m-2:lot");
    assert.equal(lot.needsBasis, true);
    assert.ok(!("cost" in lot), "no cost is invented");
    const stored = await store(blank, bought);
    const read = await readLedger(blank.db, blank.keyring, { householdId: blank.householdId });
    const out = matchDispositions(read, 2026).find((r) => r.dispositionId === stored.get("m-3:disp").id);
    assert.equal(out.needsBasis, true);
    assert.equal(out.basis, null);
  });

  it("test_notes_parse", () => {
    assert.deepEqual(
      parseNotes("Bought 0.5 BTC for $20,000.00 USD on BTC-USD at $40,000 USD/BTC"),
      { kind: "trade", verb: "bought", quantity: 0.5, asset: "BTC", amount: 20000, quote: "USD", pair: "BTC-USD", price: 40000 },
    );
    assert.deepEqual(
      parseNotes("Sold 10 ETH for 30,000 USDC on ETH-USDC at 3000 USDC/ETH"),
      { kind: "trade", verb: "sold", quantity: 10, asset: "ETH", amount: 30000, quote: "USDC", pair: "ETH-USDC", price: 3000 },
    );
    assert.deepEqual(
      parseNotes("Bought 1 BTC for 100 USD"),
      { kind: "trade", verb: "bought", quantity: 1, asset: "BTC", amount: 100, quote: "USD", pair: null, price: null },
    );
    assert.deepEqual(
      parseNotes("Converted 0.1 BTC to 1,500.5 ETH"),
      { kind: "convert", fromQuantity: 0.1, fromAsset: "BTC", toQuantity: 1500.5, toAsset: "ETH" },
    );
    assert.deepEqual(
      parseNotes("Converted 1,000 USDC to 0.4 ETH"),
      { kind: "convert", fromQuantity: 1000, fromAsset: "USDC", toQuantity: 0.4, toAsset: "ETH" },
    );
    for (const notes of ["", "Received 5 XLM from Coinbase Earn", null, undefined]) {
      assert.equal(parseNotes(notes), null);
    }
  });
});
