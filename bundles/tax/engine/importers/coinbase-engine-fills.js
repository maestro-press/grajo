/**
 * Crow Tax — the Coinbase engine's own fills export.
 *
 * This layout is what the Coinbase trading engine writes itself: it is the `COLUMNS` list
 * in `bundles/coinbase/engine/src/crow_coinbase/records.py`, so the header is exact and
 * anything else is refused. The importer is pure: CSV text in, a result out. The caller
 * stores `records` with the ledger's `upsertRecord`.
 *
 * Only live fills become records. A practice (dry-run) fill is skipped. A trade paid in or
 * for a stablecoin makes the second leg too (the stablecoin is spent or received), valued
 * at exactly 1 USD each: an ASSUMPTION, written into the record's description. A trade
 * against any other asset is not valued from the row: the leg that needs a dollar figure
 * is left for the person to classify, and the leg that is paid in such an asset has no
 * dollar cost: the lot asks for its basis and the fee in that asset is not counted as dollars.
 *
 * A row that could carry tax is never only skipped. A practice fill and an exact repeat are
 * skipped; a row that cannot be read (a bad date, size, amount, fee or side, no trade id, the
 * wrong number of columns, or a different row under a repeated trade id) is handed back in
 * `needsClassification` with what can still be read from it.
 */

import {
  ImportRefusedError,
  addRecord,
  emptyResult,
  headerKey,
  isStablecoin,
  parseCsv,
  parseMoney,
  requireAccountId,
  round8,
  sameCells,
  stablecoinNote,
  utcDate,
} from "./common.js";

export { ImportRefusedError };

export const SOURCE = "coinbase-engine-fills";

export const ENGINE_FILLS_COLUMNS = Object.freeze([
  "timestamp_utc", "product", "base_currency", "quote_currency", "side", "trade_type",
  "base_size", "price", "fee", "gross_quote", "net_quote", "trade_id", "order_id",
  "client_order_id", "mode",
]);

const REFUSED_HEADER = "Crow did not recognise the column headings in this file, so nothing was imported. "
  + "It is not a Coinbase engine fills export. Choose the fills file the Coinbase engine wrote, unchanged.";

/** @returns {{source: string, format: string, records: object[], needsClassification: object[], ignored: object[], skipped: object[]}} */
export function importCoinbaseEngineFills(csvText, { accountId } = {}) {
  requireAccountId(accountId);
  const rows = parseCsv(csvText);
  const header = rows[0];
  const expected = ENGINE_FILLS_COLUMNS;
  if (
    !header
    || header.cells.length !== expected.length
    || !header.cells.every((cell, i) => headerKey(cell) === expected[i])
  ) {
    throw new ImportRefusedError(REFUSED_HEADER);
  }

  const result = emptyResult(SOURCE, "engine-fills");
  const firstSeen = new Map(); // trade id -> the cells of the row that used it first
  for (const row of rows.slice(1)) {
    if (row.cells.every((cell) => cell.trim() === "")) continue;
    const col = Object.fromEntries(expected.map((name, i) => [name, (row.cells[i] ?? "").trim()]));
    const skip = (reason) => result.skipped.push({ rowNumber: row.rowNumber, reason });

    // What can be read of the row, for a classification entry. Date, size and asset are read
    // by position even when the row is damaged, so a damaged row is still named.
    const sideText = col.side.toUpperCase();
    const date = utcDate(col.timestamp_utc);
    const sizeRead = parseMoney(col.base_size);
    const base = col.base_currency.toUpperCase();
    const quote = col.quote_currency.toUpperCase();
    const tradeId = col.trade_id;
    const rowId = tradeId === "" ? `line-${row.rowNumber}` : tradeId;
    const handBack = (reason, { id = rowId, direction } = {}) => result.needsClassification.push({
      sourceRowId: id,
      rowNumber: row.rowNumber,
      date,
      type: `${sideText || "unknown"} fill`,
      asset: base === "" ? null : base,
      units: sizeRead !== null && sizeRead > 0 ? sizeRead : null,
      direction: direction !== undefined ? direction : (sideText === "BUY" ? "in" : (sideText === "SELL" ? "out" : null)),
      value: null,
      notes: "",
      reason,
    });

    if (row.cells.length !== expected.length) {
      handBack(`This row has ${row.cells.length} columns where ${expected.length} were expected (an amount with a comma may have been split), so it was not read. Nothing was imported from it.`);
      continue;
    }
    if (col.mode.toLowerCase() !== "live") {
      skip("This is a practice (dry-run) fill, not a real trade, so it was left out.");
      continue;
    }
    if (tradeId === "") { handBack("This fill has no trade id, so it cannot be kept safely. Nothing was imported from it."); continue; }
    if (firstSeen.has(tradeId)) {
      if (sameCells(firstSeen.get(tradeId), row.cells)) {
        skip(`The trade id ${tradeId} appears more than once in this file with the same content; only the first was used.`);
      } else {
        handBack(`The trade id ${tradeId} is used again here by a different fill, so this one was not imported. Check whether it is a separate trade.`, { id: `${tradeId}@line-${row.rowNumber}` });
      }
      continue;
    }
    firstSeen.set(tradeId, row.cells);

    const size = sizeRead;
    const gross = parseMoney(col.gross_quote);
    const fee = parseMoney(col.fee);
    if (date === null) { handBack("The date on this fill could not be read, so nothing was imported from it."); continue; }
    if (size === null || !(size > 0)) { handBack("The size of this fill could not be read, so nothing was imported from it."); continue; }
    if (gross === null || gross < 0) { handBack("The dollar amount of this fill could not be read, so nothing was imported from it."); continue; }
    if (fee === null || fee < 0) { handBack("The fee on this fill could not be read, so nothing was imported from it."); continue; }
    if (sideText !== "BUY" && sideText !== "SELL") { handBack(`The side "${col.side}" is not a buy or a sell, so nothing was imported from it.`); continue; }
    if (base === "" || quote === "") { handBack("This fill does not name both of its currencies, so nothing was imported from it."); continue; }

    const side = sideText;
    const common = { accountId, assetClass: "digital_asset" };
    const ctx = { rowNumber: row.rowNumber, date, type: `${side} fill`, asset: base, units: size };
    const push = (kind, id, fields) => addRecord(result, SOURCE, ctx, kind, id, fields);
    const classify = (reason, direction) => handBack(reason, { id: tradeId, direction });

    if (side === "BUY") {
      if (quote === "USD" || isStablecoin(quote)) {
        push("lots", `${tradeId}:lot`, {
          ...common,
          asset: base,
          units: size,
          acquiredAt: date,
          cost: round8(gross),
          fees: round8(fee),
          acquisitionType: "buy",
          covered: false,
        });
      } else {
        // Paid in some other asset: the cost and the fee are amounts of that asset, not dollars,
        // and the dollar value of it is not on the row. No cost is written.
        push("lots", `${tradeId}:lot`, {
          ...common,
          asset: base,
          units: size,
          acquiredAt: date,
          fees: 0,
          needsBasis: true,
          needsReview: [`this was paid for with ${quote}, so its cost in dollars is not on the row (the fee was also paid in ${quote} and is not counted): basis needed`],
          acquisitionType: "buy",
          covered: false,
        });
      }
      if (isStablecoin(quote)) {
        // The stablecoin that paid for it was disposed of: the amount plus the fee.
        const spent = round8(gross + fee);
        push("dispositions", `${tradeId}:quote`, {
          ...common,
          asset: quote,
          units: spent,
          disposedAt: date,
          proceeds: spent,
          box: "unknown",
          reportedForm: "none",
          type: "crypto_to_crypto",
          description: stablecoinNote(quote),
        });
      } else if (quote !== "USD") {
        classify(`This purchase was paid for with ${quote}. Crow does not value ${quote} in dollars from this row, so the ${quote} that was spent still needs to be recorded as a disposal.`, null);
      }
      continue;
    }

    // SELL
    if (quote === "USD" || isStablecoin(quote)) {
      push("dispositions", tradeId, {
        ...common,
        asset: base,
        units: size,
        disposedAt: date,
        proceeds: round8(gross),
        fees: round8(fee),
        proceedsAre: "gross",
        box: "unknown",
        reportedForm: "none",
        type: quote === "USD" ? "sale" : "crypto_to_crypto",
      });
      if (isStablecoin(quote)) {
        const received = round8(gross - fee);
        if (received > 0) {
          push("lots", `${tradeId}:quote`, {
            ...common,
            asset: quote,
            units: received,
            acquiredAt: date,
            cost: received,
            fees: 0,
            acquisitionType: "buy",
            covered: false,
            description: stablecoinNote(quote),
          });
        } else {
          classify(`The ${quote} received on this sale could not be worked out from the row.`, "in");
        }
      }
    } else {
      // The dollar value of what was received is not on the row: keep the sale, flag it. The
      // fee is an amount of the quote asset, not dollars, so it is not counted.
      push("dispositions", tradeId, {
        ...common,
        asset: base,
        units: size,
        disposedAt: date,
        proceeds: null,
        fees: 0,
        proceedsAre: "gross",
        box: "unknown",
        reportedForm: "none",
        type: "crypto_to_crypto",
        needsReview: ["proceeds_missing", `the fee was paid in ${quote}, not dollars, so it is not counted`],
      });
      classify(`This sale was paid in ${quote}, and the dollar value of the ${quote} is not on the row, so the proceeds are missing.`, "out");
    }
  }
  return result;
}
