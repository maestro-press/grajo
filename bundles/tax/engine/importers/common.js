/**
 * Crow Tax — helpers the two Coinbase importers share: a small CSV reader, a money
 * reader, the error an importer throws when it will not guess, and the date and number
 * helpers. Nothing here touches a database or the network.
 */

import { isIsoDate } from "../ledger-schema.js";
import { TIME_ZONE_REASON } from "../informational-notes.js";

/**
 * A file the importer will not read. The message is a plain sentence for the person: what
 * happened, that nothing was imported, and what to do next.
 */
export class ImportRefusedError extends Error {
  constructor(message) {
    super(message);
    this.name = "ImportRefusedError";
  }
}

/** The account every imported record is filed under; a missing one is refused. */
export function requireAccountId(accountId) {
  if (typeof accountId !== "string" || accountId.trim() === "") {
    throw new ImportRefusedError(
      "Crow needs to know which account this file belongs to before it can import it. Nothing was imported.",
    );
  }
  return accountId;
}

/** Strip a leading byte order mark. */
export function stripBom(text) {
  return String(text ?? "").replace(/^﻿/, "");
}

/**
 * Parse CSV text into rows of cells. Handles quoted cells with commas, doubled quotes and
 * line breaks inside quotes, and LF or CRLF line ends. Each row carries `rowNumber`, the
 * 1-based line of the file the row starts on (a preamble counts). A final empty line makes
 * no row.
 */
export function parseCsv(text) {
  const input = stripBom(text);
  const rows = [];
  let cells = [];
  let cell = "";
  let inQuotes = false;
  let line = 1;
  let rowStart = 1;
  let touched = false; // anything seen on this row, including an empty quoted cell

  const endCell = () => { cells.push(cell); cell = ""; };
  const endRow = () => {
    endCell();
    rows.push({ rowNumber: rowStart, cells });
    cells = [];
    touched = false;
  };

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') { cell += '"'; i += 1; } else inQuotes = false;
      } else {
        if (ch === "\n") line += 1;
        cell += ch;
      }
      continue;
    }
    if (ch === '"') { inQuotes = true; touched = true; continue; }
    if (ch === ",") { endCell(); touched = true; continue; }
    if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && input[i + 1] === "\n") i += 1;
      if (touched || cell !== "" || cells.length > 0) endRow();
      line += 1;
      rowStart = line;
      continue;
    }
    cell += ch;
    touched = true;
  }
  if (touched || cell !== "" || cells.length > 0) endRow();
  return rows;
}

/** A header cell as compared: trimmed, no byte order mark, lower case. */
export function headerKey(cell) {
  return stripBom(cell).trim().toLowerCase();
}

/**
 * A dollar amount from text: `$`, commas and spaces are dropped, `-$1,234.56` and
 * `($1,234.56)` are negative. Blank or unreadable is null, never zero.
 */
export function parseMoney(text) {
  if (text === null || text === undefined) return null;
  let value = String(text).trim();
  if (value === "") return null;
  let negative = false;
  if (/^\(.*\)$/.test(value)) { negative = true; value = value.slice(1, -1); }
  value = value.replace(/[$,\s]/g, "");
  if (value.startsWith("-")) { negative = !negative; value = value.slice(1); }
  else if (value.startsWith("+")) value = value.slice(1);
  if (!/^(\d+(\.\d*)?|\.\d+)$/.test(value)) return null;
  const number = Number(value);
  if (!Number.isFinite(number)) return null;
  return negative ? -number : number;
}

/** Round to 8 decimals without float noise. */
export function round8(value) {
  return Number(Number(value).toFixed(8));
}

/**
 * The UTC calendar date (YYYY-MM-DD) of a timestamp, or null when it cannot be read.
 * Accepts `2026-03-05T14:22:10Z`, `2026-03-05 14:22:10 UTC` and fractional seconds.
 * The tax date by the owner's own time zone is UNVERIFIED: a late-evening trade in a
 * zone behind UTC can fall on the previous day.
 */
export function utcDate(text) {
  const match = /^(\d{4}-\d{2}-\d{2})[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?\s*(?:Z|UTC)$/i.exec(String(text ?? "").trim());
  if (!match) return null;
  return isIsoDate(match[1]) ? match[1] : null;
}

/**
 * Stablecoins treated as exactly 1 US dollar each. This is an ASSUMPTION: a coin that
 * trades off its peg on the day would need its own market value.
 */
export const STABLECOINS = Object.freeze(["USDC", "USDT", "DAI", "PYUSD", "USDP", "GUSD"]);
export const isStablecoin = (asset) => STABLECOINS.includes(String(asset ?? "").trim().toUpperCase());
export const stablecoinNote = (asset) => `${String(asset).toUpperCase()} valued at 1 USD each`;

/** Fiat currencies a cash deposit or withdrawal can be in. */
export const FIAT_CURRENCIES = Object.freeze(["USD", "EUR", "GBP", "CAD", "AUD"]);
export const isFiat = (asset) => FIAT_CURRENCIES.includes(String(asset ?? "").trim().toUpperCase());

/**
 * An empty importer result, to be filled in. `needsReview` lists every stored record that
 * carries a review note or a missing basis, so the person sees each one without reading
 * the records themselves.
 */
export function emptyResult(source, format) {
  return { source, format, records: [], needsClassification: [], needsReview: [], ignored: [], skipped: [] };
}

/** The date field each kind of record keeps its day in. */
const DATE_FIELD = Object.freeze({ lots: "acquiredAt", dispositions: "disposedAt", income_items: "receivedAt" });

export { TIME_ZONE_REASON };
export const FORM_1099_DA_NOTE = "Coinbase may have sent a Form 1099-DA for this sale. Crow filed it as if no form "
  + "reported it (box I or L). If you received a 1099-DA, the box depends on that form, so check it before filing";
const PROCEEDS_TEXT = "the proceeds of this sale are not on the row";
const BASIS_TEXT = "the cost of this purchase is not on the row: basis needed";

/** Whether a day is the last or the first of a calendar year (a time-zone edge for a UTC date). */
export const isYearBoundary = (date) => typeof date === "string" && /-(12-31|01-01)$/.test(date);

/**
 * Whether two lists of cells are the same row. An exact repeat can be left out; a row that
 * only shares an id with another cannot.
 */
export const sameCells = (a, b) => a.length === b.length && a.every((cell, i) => String(cell).trim() === String(b[i]).trim());

/**
 * Add one record to a result, the same way for both importers:
 * - a record on the last or first day of a year is flagged for review (the owner's own time
 *   zone may put it on the other side of the tax year);
 * - a lot acquired in 2026 or later is not called noncovered (whether it was covered is the
 *   broker form's to say), and a sale from 2025 on carries a check-before-filing note about
 *   the 1099-DA;
 * - every review note and every missing basis is also listed in `result.needsReview`.
 * `ctx` is { rowNumber, date, type, asset, units } of the CSV row it came from.
 */
export function addRecord(result, source, ctx, kind, sourceRowId, fields) {
  const record = { source, sourceRowId, ...fields };
  const date = record[DATE_FIELD[kind]];
  const reasons = Array.isArray(record.needsReview) ? [...record.needsReview] : [];
  if (isYearBoundary(date)) reasons.push(TIME_ZONE_REASON);
  if (reasons.length > 0) record.needsReview = reasons;
  if (kind === "lots" && typeof date === "string" && date >= "2026-01-01") delete record.covered;
  if (kind === "dispositions" && typeof date === "string" && date >= "2025-01-01"
    && (record.reportedForm ?? "none") === "none") {
    record.checkBeforeFiling = [FORM_1099_DA_NOTE];
  }
  result.records.push({ kind, record });

  const listed = reasons.map((reason) => (reason === "proceeds_missing" ? PROCEEDS_TEXT : reason));
  if (kind === "lots" && record.needsBasis === true && !reasons.some((reason) => /basis/i.test(reason))) {
    listed.push(BASIS_TEXT);
  }
  for (const reason of listed) {
    result.needsReview.push({
      sourceRowId,
      rowNumber: ctx.rowNumber,
      date: ctx.date ?? null,
      type: ctx.type,
      asset: record.asset ?? ctx.asset ?? null,
      units: record.units ?? ctx.units ?? null,
      reason,
    });
  }
  return record;
}
