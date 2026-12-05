/**
 * Crow Tax — the Coinbase transaction history CSV (the consumer "Transaction history"
 * report). The importer is pure: CSV text in, a result out; the caller stores `records`
 * with the ledger's `upsertRecord`.
 *
 * Nothing is guessed. A header that is not one of the known layouts is refused in a plain
 * sentence. A row that is not a trade, a conversion or a reward (a send, a receive, a
 * donation, anything unfamiliar) is handed back for the person to classify and makes no
 * tax figure. A figure that is not on the row stays missing: a lot with no cost asks for
 * its basis, a sale with no proceeds is flagged, a reward with no market value is handed back.
 * A row that could carry tax is never only skipped: it makes records, or it is handed back in
 * `needsClassification` with what can be read of it. Only an exact repeat of an earlier row
 * is skipped, and only a row with every cell empty is ignored.
 *
 * UNVERIFIED: the column layouts, the list of transaction types and the Convert notes
 * below come from public parser sources, not from a Coinbase specification. Confirm them
 * against one real header row in tax season.
 */

import { createHash } from "node:crypto";
import {
  ImportRefusedError,
  addRecord,
  emptyResult,
  headerKey,
  isFiat,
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

export const SOURCE = "coinbase-history";

export const FORMAT_SOURCE = "The column layouts, the transaction types and the Convert notes in this importer come "
  + "from public parser sources (BittyTax's Coinbase parser and a public GitLab issue), not from a Coinbase "
  + "specification. They are UNVERIFIED: confirm them against one real header row from an actual Coinbase "
  + "export in tax season (t0-facts D8) before relying on this importer. "
  + "Also confirm against a real export how the Notes cell is quoted: the width check rejects a row whose "
  + "Notes are not quoted when they contain commas (re-review N6).";

// UNVERIFIED (see FORMAT_SOURCE): confirm against a real header in tax season.
const V4_COLUMNS = [
  "ID", "Timestamp", "Transaction Type", "Asset", "Quantity Transacted", "Price Currency",
  "Price at Transaction", "Subtotal", "Total (inclusive of fees and/or spread)",
  "Fees and/or Spread", "Notes",
];
export const HEADER_LAYOUTS = Object.freeze({
  v4: V4_COLUMNS,
  "v4-no-id": V4_COLUMNS.slice(1),
  v3: [
    "Timestamp", "Transaction Type", "Asset", "Quantity Transacted", "Spot Price Currency",
    "Spot Price at Transaction", "Subtotal", "Total (inclusive of fees and/or spread)",
    "Fees and/or Spread", "Notes",
  ],
  v2: [
    "Timestamp", "Transaction Type", "Asset", "Quantity Transacted", "Spot Price Currency",
    "Spot Price at Transaction", "Subtotal", "Total (inclusive of fees)", "Fees", "Notes",
  ],
  // v1 has no currency column: every amount is in US dollars.
  v1: [
    "Timestamp", "Transaction Type", "Asset", "Quantity Transacted",
    "USD Spot Price at Transaction", "USD Subtotal", "USD Total (inclusive of fees)",
    "USD Fees", "Notes",
  ],
});

/** Which role each column plays, by position, for every layout. */
const ROLES = {
  v4: ["id", "timestamp", "type", "asset", "quantity", "priceCurrency", "price", "subtotal", "total", "fees", "notes"],
  "v4-no-id": ["timestamp", "type", "asset", "quantity", "priceCurrency", "price", "subtotal", "total", "fees", "notes"],
  v3: ["timestamp", "type", "asset", "quantity", "priceCurrency", "price", "subtotal", "total", "fees", "notes"],
  v2: ["timestamp", "type", "asset", "quantity", "priceCurrency", "price", "subtotal", "total", "fees", "notes"],
  v1: ["timestamp", "type", "asset", "quantity", "price", "subtotal", "total", "fees", "notes"],
};

const HELP = "Please send the first lines of the file's header row (the column names only, not any amounts) "
  + "to support so the layout can be added.";

function refuse(unknownLayout) {
  const what = unknownLayout
    ? "It looks like a Coinbase transaction history, but in a layout Crow does not know."
    : "No header row was found in it.";
  return new ImportRefusedError(
    `Crow did not recognise the column headings in this file. ${what} Nothing was imported. ${HELP}`,
  );
}

/** The layout a row of cells is the header of, or null. */
function layoutOf(cells) {
  const keys = cells.map(headerKey);
  for (const [name, columns] of Object.entries(HEADER_LAYOUTS)) {
    if (keys.length === columns.length && columns.every((column, i) => headerKey(column) === keys[i])) return name;
  }
  return null;
}

const NUMBER = String.raw`(\d[\d,]*(?:\.\d+)?|\.\d+)`;
const TRADE_NOTES = new RegExp(
  String.raw`^(Bought|Sold)\s+${NUMBER}\s+([A-Za-z0-9]+)\s+for\s+\$?${NUMBER}\s+([A-Za-z0-9]+)`
  + String.raw`(?:\s+on\s+(\S+)\s+at\s+\$?${NUMBER}\s+\S+)?\s*\.?\s*$`,
  "i",
);
const CONVERT_NOTES = new RegExp(
  String.raw`^Converted\s+${NUMBER}\s+([A-Za-z0-9]+)\s+to\s+${NUMBER}\s+([A-Za-z0-9]+)\s*\.?\s*$`,
  "i",
);
const toNumber = (text) => Number(String(text).replace(/,/g, ""));

/**
 * What a Notes cell says about the other side of a trade or a conversion, or null when it
 * says nothing Crow can read.
 */
export function parseNotes(notes) {
  if (typeof notes !== "string") return null;
  const text = notes.trim();
  const trade = TRADE_NOTES.exec(text);
  if (trade) {
    return {
      kind: "trade",
      verb: trade[1].toLowerCase(),
      quantity: toNumber(trade[2]),
      asset: trade[3].toUpperCase(),
      amount: toNumber(trade[4]),
      quote: trade[5].toUpperCase(),
      pair: trade[6] ?? null,
      price: trade[7] === undefined ? null : toNumber(trade[7]),
    };
  }
  const convert = CONVERT_NOTES.exec(text);
  if (convert) {
    return {
      kind: "convert",
      fromQuantity: toNumber(convert[1]),
      fromAsset: convert[2].toUpperCase(),
      toQuantity: toNumber(convert[3]),
      toAsset: convert[4].toUpperCase(),
    };
  }
  return null;
}

const norm = (text) => String(text ?? "").trim().toLowerCase();
const BUYS = new Set(["buy", "advanced trade buy"]);
const SELLS = new Set(["sell", "advanced trade sell"]);
const INCOME = new Set(["rewards income", "reward income", "staking income", "inflation reward", "coinbase earn", "learning reward"]);
const STAKING = new Set(["staking income", "inflation reward"]);
// UNVERIFIED: the directions these types move an asset in come from the same public sources.
const KNOWN_OTHER = {
  "exchange deposit": ["in", "an exchange deposit"],
  "exchange withdrawal": ["out", "an exchange withdrawal"],
  "pro deposit": ["in", "a deposit from Coinbase Pro"],
  "pro withdrawal": ["out", "a withdrawal to Coinbase Pro"],
  "vault withdrawal": ["out", "a vault withdrawal"],
  donation: ["out", "a donation"],
  "admin debit": ["out", "an administrative debit"],
  "subscription rebate": ["in", "a subscription rebate"],
};

const absMoney = (value) => (value === null ? null : Math.abs(value));
const near = (a, b, tolerance = 0.01) => Math.abs(a - b) <= tolerance;

/** @returns {{source: string, format: string, records: object[], needsClassification: object[], ignored: object[], skipped: object[]}} */
export function importCoinbaseHistory(csvText, { accountId } = {}) {
  requireAccountId(accountId);
  const rows = parseCsv(csvText);

  // The header is the first row, on any line, that is exactly one known layout. Rows above
  // it are a preamble (a title line, a user line) and are ignored.
  let headerIndex = -1;
  let format = null;
  for (let i = 0; i < rows.length; i += 1) {
    format = layoutOf(rows[i].cells);
    if (format) { headerIndex = i; break; }
  }
  if (!format) {
    const looksLikeHeader = rows.some((row) => {
      const keys = row.cells.map(headerKey);
      return keys.includes("timestamp") && keys.includes("transaction type");
    });
    throw refuse(looksLikeHeader);
  }

  const roles = ROLES[format];
  const result = emptyResult(SOURCE, format);
  const occurrences = new Map();
  const seenIds = new Map(); // ID -> the cells of the row that used it first

  for (const row of rows.slice(headerIndex + 1)) {
    // A row with nothing in any cell is blank. A row with anything in it is never ignored.
    if (row.cells.every((cell) => cell.trim() === "")) {
      result.ignored.push({ rowNumber: row.rowNumber, type: "", reason: "A blank row, so there was nothing to read." });
      continue;
    }
    const col = Object.fromEntries(roles.map((role, i) => [role, (row.cells[i] ?? "").trim()]));
    const type = col.type;
    const skip = (reason) => result.skipped.push({ rowNumber: row.rowNumber, reason });
    const t = norm(type);

    const date = utcDate(col.timestamp);
    const asset = col.asset.toUpperCase();
    const qtyRaw = parseMoney(col.quantity);
    const qty = qtyRaw === null ? null : Math.abs(qtyRaw);
    const subtotalSigned = parseMoney(col.subtotal);
    const subtotal = absMoney(subtotalSigned);
    const totalSigned = parseMoney(col.total);
    const total = absMoney(totalSigned);
    const feesBlank = col.fees === "";
    const feesParsed = absMoney(parseMoney(col.fees));
    const fees = feesBlank ? 0 : feesParsed;

    // The row's key: its own ID, or a hash of its text plus its place among identical rows.
    const hasId = Boolean(col.id);
    const canonical = [col.timestamp, type, col.asset, col.quantity, col.subtotal, col.total, col.fees, col.notes].join("|");
    let key;
    if (hasId) {
      key = col.id;
    } else {
      const n = (occurrences.get(canonical) ?? 0) + 1;
      occurrences.set(canonical, n);
      key = `h-${createHash("sha256").update(canonical).digest("hex").slice(0, 16)}-${n}`;
    }

    // Hand a row back to the person, with what can still be read of it.
    const classify = (reason, direction, units = qty, id = key) => result.needsClassification.push({
      sourceRowId: id,
      rowNumber: row.rowNumber,
      date,
      type: type === "" ? "(no type)" : type,
      asset: asset === "" ? null : asset,
      units,
      direction,
      value: subtotalSigned ?? totalSigned,
      notes: col.notes,
      reason,
    });
    const flowOf = () => {
      if (BUYS.has(t) || INCOME.has(t)) return "in";
      if (SELLS.has(t)) return "out";
      return null;
    };

    // A row with the wrong number of cells has had its columns shifted (an unquoted amount
    // with a comma, for example): nothing on it can be trusted. Extra cells that are all
    // empty are only a trailing comma.
    const widthOk = row.cells.length === roles.length
      || (row.cells.length > roles.length && row.cells.slice(roles.length).every((cell) => cell.trim() === ""));
    if (!widthOk) {
      classify(`This row has ${row.cells.length} columns where ${roles.length} were expected (an amount with a comma may have been split), so it was not read. Crow made no tax figure from it.`, flowOf());
      continue;
    }
    if (t === "") {
      classify("This row has no transaction type, so Crow cannot say what it was and made no tax figure from it.", null);
      continue;
    }
    if (hasId) {
      if (seenIds.has(key)) {
        if (sameCells(seenIds.get(key), row.cells)) {
          skip(`The ID ${key} appears more than once in this file with the same content; only the first was used.`);
        } else {
          classify(`The ID ${key} is used again here by a different row, so this one was not imported. Check whether it is a separate transaction.`, flowOf(), qty, `${key}@line-${row.rowNumber}`);
        }
        continue;
      }
      seenIds.set(key, row.cells);
    }
    if (date === null) {
      classify("The date on this row could not be read, so Crow made no tax figure from it.", flowOf());
      continue;
    }

    const ctx = { rowNumber: row.rowNumber, date, type, asset, units: qty };
    const common = { accountId, assetClass: "digital_asset" };
    const push = (kind, suffix, fields) => addRecord(result, SOURCE, ctx, kind, `${key}:${suffix}`, fields);

    // ---- trades, conversions and rewards: these need dollars, a quantity and readable fees
    const isBuy = BUYS.has(t);
    const isSell = SELLS.has(t);
    const isConvert = t === "convert";
    const isIncome = INCOME.has(t);
    if (isBuy || isSell || isConvert || isIncome) {
      // Amounts in another currency are not read as dollars.
      const currency = (col.priceCurrency ?? "").toUpperCase();
      if (currency !== "" && currency !== "USD") {
        classify(`The amounts on this row are in ${currency}, not US dollars, so Crow made no tax figure from it.`, flowOf());
        continue;
      }
      if (qty === null || !(qty > 0)) { classify("The quantity on this row could not be read, or is zero, so Crow made no tax figure from it.", flowOf()); continue; }
      if (fees === null) { classify("The fees on this row could not be read, so Crow made no tax figure from it.", flowOf()); continue; }
      if (asset === "") { classify("This row does not name its asset, so Crow made no tax figure from it.", flowOf()); continue; }
    }

    // An Advanced Trade row is paid in whatever the pair's quote is, and only the Notes
    // say which: without readable Notes the quote is not assumed to be dollars.
    if ((isBuy || isSell) && t.startsWith("advanced trade")) {
      const parsed = parseNotes(col.notes);
      const verb = isBuy ? "bought" : "sold";
      if (!parsed || parsed.kind !== "trade" || parsed.verb !== verb) {
        classify("This Advanced Trade row does not say in its Notes what the other side of the trade was (the currency it was paid in or received in), so Crow made no tax figure from it.", flowOf());
        continue;
      }
      // The Notes are read for the other side only if they describe this row's own trade.
      if (parsed.asset !== asset || !near(parsed.quantity, qty, 1e-8 + Math.abs(qty) * 1e-6)) {
        classify(`The Notes say ${parsed.quantity} ${parsed.asset} was ${verb}, but the row says ${qty} ${asset}. They do not agree, so Crow made no tax figure from it.`, flowOf());
        continue;
      }
    }

    if (isBuy) {
      const review = [];
      // Subtotal + Fees should equal the total.
      if (subtotal !== null && total !== null && !near(subtotal + fees, total)) {
        review.push("the total on this row does not match its subtotal and fees");
      }
      const lot = {
        ...common,
        asset,
        units: qty,
        acquiredAt: date,
        fees: round8(fees),
        acquisitionType: "buy",
        covered: false,
      };
      if (subtotal === null) lot.needsBasis = true; else lot.cost = round8(subtotal);
      if (review.length > 0) lot.needsReview = review;
      push("lots", "lot", lot);

      const notes = parseNotes(col.notes);
      if (notes && notes.kind === "trade" && notes.verb === "bought" && notes.quote !== "USD") {
        if (isStablecoin(notes.quote)) {
          // The stablecoin paid out is a disposal at 1 USD each (ASSUMPTION): the amount in
          // the Notes plus the fee, the same as the engine importer (gross plus fee).
          const spent = round8(notes.amount + fees);
          push("dispositions", "quote", {
            ...common,
            asset: notes.quote,
            units: spent,
            disposedAt: date,
            proceeds: spent,
            box: "unknown",
            reportedForm: "none",
            type: "crypto_to_crypto",
            description: stablecoinNote(notes.quote),
          });
        } else {
          classify(`This purchase was paid for with ${notes.quote}. Crow does not value ${notes.quote} in dollars from this row, so the ${notes.quote} that was spent still needs to be recorded as a disposal.`, null);
        }
      }
      continue;
    }

    if (isSell) {
      const review = [];
      // Subtotal - Fees should equal the total.
      if (subtotal !== null && total !== null && !near(subtotal - fees, total)) {
        review.push("the total on this row does not match its subtotal and fees");
      }
      const disposition = {
        ...common,
        asset,
        units: qty,
        disposedAt: date,
        fees: round8(fees),
        proceedsAre: "gross",
        box: "unknown",
        reportedForm: "none",
        type: isStablecoin(asset) ? "stablecoin_redemption" : "sale",
      };
      if (subtotal === null) {
        disposition.proceeds = null;
        review.push("proceeds_missing");
      } else {
        disposition.proceeds = round8(subtotal);
      }
      if (review.length > 0) disposition.needsReview = review;
      push("dispositions", "disp", disposition);

      const notes = parseNotes(col.notes);
      if (notes && notes.kind === "trade" && notes.verb === "sold" && notes.quote !== "USD") {
        if (isStablecoin(notes.quote)) {
          push("lots", "quote", {
            ...common,
            asset: notes.quote,
            units: notes.amount,
            acquiredAt: date,
            cost: notes.amount,
            fees: 0,
            acquisitionType: "buy",
            covered: false,
            description: stablecoinNote(notes.quote),
          });
        } else {
          classify(`This sale was paid in ${notes.quote}. Crow does not value ${notes.quote} in dollars from this row, so the ${notes.quote} that was received still needs to be recorded.`, "in", notes.amount);
        }
      }
      continue;
    }

    if (isConvert) {
      // UNVERIFIED: the received side is read only from the Notes text. When the Notes say a
      // different asset or a different amount went in than the row does, the row and its
      // Notes disagree and neither is trusted.
      const notes = parseNotes(col.notes);
      if (notes && notes.kind === "convert"
        && (notes.fromAsset !== asset || !near(notes.fromQuantity, qty, 1e-8 + Math.abs(qty) * 1e-6))) {
        classify(`The Notes say ${notes.fromQuantity} ${notes.fromAsset} was converted, but the row says ${qty} ${asset}. They do not agree, so Crow made no tax figure from it.`, null);
        continue;
      }
      const disposition = {
        ...common,
        asset,
        units: qty,
        disposedAt: date,
        fees: round8(fees),
        proceedsAre: "gross",
        box: "unknown",
        reportedForm: "none",
        type: "crypto_to_crypto",
      };
      if (subtotal === null) {
        disposition.proceeds = null;
        disposition.needsReview = ["proceeds_missing"];
      } else {
        disposition.proceeds = round8(subtotal);
      }
      push("dispositions", "disp", disposition);

      if (notes && notes.kind === "convert" && notes.toQuantity > 0) {
        const lot = {
          ...common,
          asset: notes.toAsset,
          units: notes.toQuantity,
          acquiredAt: date,
          fees: 0,
          acquisitionType: "buy",
          covered: false,
        };
        if (subtotal === null) lot.needsBasis = true; else lot.cost = round8(Math.max(subtotal - fees, 0));
        push("lots", "in-lot", lot);
      } else {
        classify("This conversion was recorded as a disposal, but the asset received could not be read from the Notes, so what you got in return still needs to be recorded.", "in");
      }
      continue;
    }

    if (isIncome) {
      // Market value at receipt: Subtotal, else Total, else quantity x price, all in USD.
      const price = parseMoney(col.price);
      const candidates = [subtotal, total, price !== null && price > 0 ? round8(qty * Math.abs(price)) : null];
      const fmv = candidates.find((value) => value !== null && value > 0) ?? null;
      if (fmv === null) {
        classify("The market value is zero or not on this row, so a value is needed before it can be counted as income. Crow made no tax figure from it.", "in");
        continue;
      }
      push("income_items", "income", {
        kind: STAKING.has(t) ? "staking" : "reward",
        receivedAt: date,
        amount: round8(fmv),
        accountId,
        asset,
      });
      push("lots", "lot", {
        ...common,
        asset,
        units: qty,
        acquiredAt: date,
        cost: round8(fmv),
        fees: 0,
        acquisitionType: "reward",
        covered: false,
      });
      continue;
    }

    // ---- everything below makes no record: it is ignored or handed back
    if (t === "send" || t === "receive") {
      classify(
        `Only you can say whether this ${t === "send" ? "send" : "receive"} was a move between your own accounts, a payment, a gift, income or a purchase. Crow made no tax figure from it.`,
        t === "send" ? "out" : "in",
      );
      continue;
    }
    if (t === "deposit" || t === "withdrawal") {
      if (isFiat(asset)) {
        result.ignored.push({ rowNumber: row.rowNumber, type, reason: "A cash movement is not a taxable event." });
      } else {
        classify(
          `This ${t} of ${asset || "an asset"} may be a move between your own accounts or something else. Only you can say which, so Crow made no tax figure from it.`,
          t === "deposit" ? "in" : "out",
        );
      }
      continue;
    }
    const other = KNOWN_OTHER[t];
    if (other) {
      classify(`This is ${other[1]}. Crow does not know how to treat this kind of row without your say-so, so it made no tax figure from it.`, other[0]);
      continue;
    }
    classify("Crow does not know how to treat this kind of row, so it made no tax figure from it.", null);
  }
  return result;
}
