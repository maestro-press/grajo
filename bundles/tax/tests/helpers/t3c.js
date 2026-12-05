/**
 * Crow Tax — T3c test helpers: a scratch household with accounts, and synthetic files.
 * Every value is synthetic.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createDbClient } from "../../server/db.js";
import { initTaxTables } from "../../server/init-tables.js";
import { getKeyring } from "../../server/at-rest.js";
import { ensureLedgerSchema, readLedger, upsertRecord } from "../../server/ledger-db.js";

export const KEY = "test-key-aaaaaaaaaaaaaaaa";

let counted = 0;

/** A database with the ledger tables, a household with a taxpayer account, a spouse account
 * and an IRA, and a second household with its own account. */
export async function scratchHousehold(root, name, opened = []) {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  const db = createDbClient(join(dir, `tax-${++counted}.db`));
  opened.push(db);
  await initTaxTables(db);
  await ensureLedgerSchema(db);
  const keyring = await getKeyring(db, { key: KEY });
  const householdId = `${name}-home`;
  const make = async (hh, sourceRowId, fields) => (await upsertRecord(db, keyring, "accounts", {
    householdId: hh, source: "manual-entry", sourceRowId, custodian: "Example Exchange", ...fields,
  })).id;
  const accountId = await make(householdId, "a1", { name: "Main exchange", accountType: "taxable", owner: "taxpayer" });
  const spouseAccountId = await make(householdId, "a2", { name: "Spouse exchange", accountType: "taxable", owner: "spouse" });
  const walletId = await make(householdId, "a3", { name: "My own wallet", accountType: "taxable", owner: "taxpayer" });
  const otherHousehold = `${name}-other`;
  const strangerAccountId = await make(otherHousehold, "b1", { name: "Someone else's account", accountType: "taxable", owner: "taxpayer" });
  return {
    db, keyring, householdId, otherHousehold, accountId, spouseAccountId, walletId, strangerAccountId,
    read: (hh = householdId) => readLedger(db, keyring, { householdId: hh }),
  };
}

/** How many records of each kind a household holds, to compare before and after. */
export async function countsOf(hh) {
  const ledger = await hh.read();
  return Object.fromEntries(Object.entries(ledger).map(([kind, rows]) => [kind, rows.length]));
}

const HISTORY_HEADER = "ID,Timestamp,Transaction Type,Asset,Quantity Transacted,Price Currency,Price at Transaction,Subtotal,Total (inclusive of fees and/or spread),Fees and/or Spread,Notes";

/** A synthetic Coinbase history file: a buy, a buy with no cost, a Send and a Receive. */
export const HISTORY_CSV = [
  HISTORY_HEADER,
  'h-1,2026-01-15 10:00:00 UTC,Buy,BTC,0.1,USD,,"$4,000.00","$4,040.00",$40.00,"Bought 0.1 BTC for $4,000.00 USD"',
  "h-2,2026-02-01 10:00:00 UTC,Buy,ETH,2,USD,,,,$0.00,Bought 2 ETH",
  "h-3,2026-03-15 10:00:00 UTC,Send,ETH,0.1,USD,,-$300.00,-$300.00,$0.00,Sent 0.1 ETH to 0x1111111111111111111111111111111111111111",
  "h-4,2026-03-16 10:00:00 UTC,Receive,SOL,2,USD,,$200.00,$200.00,$0.00,Received 2 SOL from 0x2222222222222222222222222222222222222222",
].join("\n") + "\n";

/** A history file with one buy only (to be read as a repeat of the engine's fill). */
export const HISTORY_ONE_BUY = [
  HISTORY_HEADER,
  'x-1,2025-02-10 15:00:00 UTC,Buy,XRP,100,USD,,"$200.00","$201.00",$1.00,"Bought 100 XRP for $200.00 USD"',
].join("\n") + "\n";

export const ENGINE_CSV = [
  "timestamp_utc,product,base_currency,quote_currency,side,trade_type,base_size,price,fee,gross_quote,net_quote,trade_id,order_id,client_order_id,mode",
  "2025-02-10T15:00:00Z,XRP-USD,XRP,USD,BUY,FILL,100,2.00,1.00,200.00000000,-201.00000000,t-001,ord-001,cl-001,live",
].join("\n") + "\n";

export const B_ROW = {
  box1a: "10 sh ACME CORP", symbol: "ACME", quantity: 10,
  box1b: "2026-01-10", box1c: "2026-03-15", box1d: "1,500.00", box1e: "1,200.00",
  box2: "short", box12: true, box5: false, code: "A",
};
export const B_ENTRY = (...rows) => ({ taxYear: 2026, payer: "Example Brokerage LLC", rows });

/** The visible words of an HTML page or a text answer: tags and their attributes removed. */
export function visibleText(html) {
  return String(html).replace(/<script[\s\S]*?<\/script>/g, " ").replace(/<[^>]*>/g, " ").replace(/&amp;/g, "&").replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, " ");
}

/** What a non-technical person must never see in a screen or an answer. */
export const RAW_LEAKS = [
  /\{\s*"/, /"\s*:\s*[\["{\d]/, /\bundefined\b/, /\bNaN\b/, /\[object /, /\bnull\b/,
  /sourceRowId/, /needsBasis/, /reportedBasis/, /\b1099-b-summary\b/, /\bcoinbase-history\b/,
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/, /\bh-[0-9a-f]{16}-\d/,
];
