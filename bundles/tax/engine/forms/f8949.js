/**
 * Form 8949 — Sales and Other Dispositions of Capital Assets
 *
 * One year of the household's ledger put on the pages of the form, and the Schedule D lines
 * the pages feed.
 *
 * The builder reads the ledger only: the matcher turns the year's sales into one row per
 * piece of a lot they came out of (or one row for a broker's own figures), the wash pass
 * disallows the losses a replacement purchase washes away, and the classifier says which box
 * each row sits in, which part that box is in, the codes for column (f), their net for column
 * (g) and the figure for column (h). Only then is a figure worked out — and never when a row
 * cannot be settled: a row missing its basis, its proceeds or its holding period, or a year
 * the digital-asset question cannot answer, refuses the whole form in plain words naming the
 * row and the reason.
 *
 * A page holds one box and at most the rows a printed page carries; a box's page numbers
 * start again at 1, and the pages come in the form's own order, box A to box L. Two
 * exceptions shorten the work. Exception 1 leaves a covered row with nothing to adjust —
 * boxes A, D, G or J, never a collectible — off the pages and adds it up on Schedule D line
 * 1a (short) or 8a (long) instead. Exception 2 puts one line per broker on the page and the
 * transactions themselves on an attached statement, the way the form allows when enough
 * detail is attached; Exception 2 applies after Exception 1, so a row already added up on
 * line 1a or 8a stays there.
 *
 * The Schedule D lines are the boxes added up: 1a the short Exception-1 rows, 1b the boxes A
 * and G, 2 the boxes B and H, 3 the boxes C and I, and 8a, 8b, 9 and 10 the same way on the
 * long side. The two nets are the short-term lines and the long-term lines added up.
 *
 * Every amount is in cents, as the ledger holds them.
 */

import { addDays, cleanUnits, matchDispositions, round2 } from "../lots/match.js";
import { applyWashSales } from "../lots/wash.js";
import { assertNoBlocking, classify8949 } from "../lots/classify8949.js";
import { digitalAssetAnswer, unlistedAccountsStatement } from "../lots/review.js";

/**
 * The number of rows one printed page of the form holds.
 *
 * 2025 Form 8949 (f8949.pdf, rev. Dec 2025) has 11 rows per part (Row1–Row11).
 */
export const FORM_8949_ROWS_PER_PAGE = 11;

/** The boxes of the form in the order the form reads them. */
const BOX_ORDER = Object.freeze(["A", "B", "C", "D", "E", "F", "G", "H", "I", "J", "K", "L"]);

/** The part of the form each box sits in. */
const PART_OF_BOX = Object.freeze({
  A: "I", B: "I", C: "I",
  D: "II", E: "II", F: "II",
  G: "I", H: "I", I: "I",
  J: "II", K: "II", L: "II",
});

/** The four money columns of the form, in the order the form prints them. */
const FIGURE_KEYS = Object.freeze(["d", "e", "g", "h"]);

/**
 * The boxes Exception 1 may take a row off, and the Schedule D line group the row joins:
 * the short-term half of the form on line 1a, the long-term half on line 8a.
 */
const EXCEPTION_1_GROUPS = Object.freeze({ A: "short", G: "short", D: "long", J: "long" });

/** The Schedule D lines that are a sum of boxes, in the order the form prints them. */
const LINE_BOXES = Object.freeze({
  "1b": Object.freeze(["A", "G"]),
  "2": Object.freeze(["B", "H"]),
  "3": Object.freeze(["C", "I"]),
  "8b": Object.freeze(["D", "J"]),
  "9": Object.freeze(["E", "K"]),
  "10": Object.freeze(["F", "L"]),
});

/** The Schedule D lines the short-term net is made of, and the long-term ones. */
const SHORT_LINES = Object.freeze(["1a", "1b", "2", "3"]);
const LONG_LINES = Object.freeze(["8a", "8b", "9", "10"]);

/** The columns of a form row, in the form's own letter order. */
const COLUMNS = Object.freeze(["a", "b", "c", "d", "e", "f", "g", "h"]);

/** The collectibles code: a row carrying it is never taken off the pages by Exception 1. */
const COLLECTIBLE_CODE = "C";

/** The code a summary row carries for "several transactions on one row". */
const SUMMARY_CODE = "M";

/** The account types nobody is taxed on: a sale there makes no row of the year's own. */
const RETIREMENT_ACCOUNT_TYPES = Object.freeze(["ira", "roth_ira", "employer_plan"]);

/** The account name used when nothing names the account a row came from. */
const UNNAMED_ACCOUNT = "Unnamed account";

/* ------------------------------------------------------------------- shapes */

/** A number from a record, or null when it recorded none. */
function num(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/** Money to cents, and 0 for a figure nobody recorded. */
function money(value) {
  const amount = num(value);
  if (amount === null) return 0;
  return round2(amount) ?? 0;
}

/** Every non-stale record of one kind, as a plain list. */
function liveRecords(list) {
  if (!Array.isArray(list)) return [];
  return list.filter((record) => record && typeof record === "object" && record.stale_source !== true);
}

/** The ledger's accounts by id, for the broker a row's summary line is named after. */
function accountsByIdOf(ledger) {
  const byId = new Map();
  for (const account of liveRecords(ledger?.accounts)) {
    const id = account.id === null || account.id === undefined ? null : String(account.id);
    if (id === null || byId.has(id)) continue;
    byId.set(id, account);
  }
  return byId;
}

/* --------------------------------------------------------------------- dates */

/** A real calendar date written as YYYY-MM-DD, or null. */
function isoDay(value) {
  return addDays(value, 0);
}

/** A calendar date the form prints as MM/DD/YYYY. */
function printedDate(iso) {
  return `${iso.slice(5, 7)}/${iso.slice(8, 10)}/${iso.slice(0, 4)}`;
}

/**
 * A date column of the form: a real date printed MM/DD/YYYY, and anything else — the
 * broker's "VARIOUS", the form's own "INHERITED" — passed through as it was written.
 */
function dateColumn(value) {
  const iso = isoDay(value);
  if (iso !== null) return printedDate(iso);
  return typeof value === "string" ? value.trim() : "";
}

/** Units written the way the form's description reads them. */
function unitsText(units) {
  const value = num(units);
  if (value === null) return "0";
  return String(cleanUnits(value));
}

/* ---------------------------------------------------------------- form rows */

/** The four money columns of a list of form rows, added up. */
function figuresOf(rows) {
  const totals = { d: 0, e: 0, g: 0, h: 0 };
  for (const row of rows) {
    for (const key of FIGURE_KEYS) totals[key] = round2(totals[key] + money(row[key])) ?? 0;
  }
  return totals;
}

/** A line of four figures, zeros when the line has nothing on it. */
function zeroFigures() {
  return { d: 0, e: 0, g: 0, h: 0 };
}

/** The four figures of a form row, a page total or a group, as a line's own object. */
function figuresOfLine(source) {
  const line = zeroFigures();
  for (const key of FIGURE_KEYS) line[key] = money(source?.[key]);
  return line;
}

/** Two sets of four figures added together. */
function addFigures(left, right) {
  const sum = zeroFigures();
  for (const key of FIGURE_KEYS) sum[key] = round2(left[key] + right[key]) ?? 0;
  return sum;
}

/** The description column: the row's own, or the units and the asset it sold. */
function descriptionOf(row) {
  const own = typeof row.description === "string" ? row.description.trim() : "";
  if (own !== "") return own;
  const asset = typeof row.asset === "string" ? row.asset.trim() : "";
  const units = unitsText(row.units);
  return asset === "" ? units : `${units} ${asset}`;
}

/**
 * One classified row as the form reads it: columns (a) to (h), and the account the row was
 * made in, which is what names the broker a summary line is written for.
 *
 * The row id is the classified row's own: the matcher names a broker's row by the sale's id
 * and a row it works out from the lots as `<saleId>#<n>`, so the rows one sale made stay
 * apart and each one can be pointed at by the id it came with.
 */
function formRowOf(row) {
  return {
    rowId: row.rowId ?? null,
    accountId: row.accountId ?? null,
    a: descriptionOf(row),
    b: dateColumn(row.acquiredColumn),
    c: dateColumn(row.disposedAt),
    d: money(row.proceeds),
    e: money(row.basis),
    f: typeof row.codes === "string" ? row.codes : "",
    g: money(row.adjustment),
    h: money(row.gainLoss),
  };
}

/** Whether Exception 1 may take this row off the pages. */
function isException1Row(row) {
  if (!EXCEPTION_1_GROUPS[row.box]) return false;
  if (row.codes !== "") return false;
  if (row.isCollectible === true) return false;
  return !String(row.codes ?? "").includes(COLLECTIBLE_CODE);
}

/* --------------------------------------------------------------------- pages */

/** One box's rows cut into pages of at most the rows a printed page holds. */
function pagesOfBox(box, rows) {
  const sheets = [];
  for (let start = 0; start < rows.length; start += FORM_8949_ROWS_PER_PAGE) {
    sheets.push(rows.slice(start, start + FORM_8949_ROWS_PER_PAGE));
  }
  return sheets.map((sheet, index) => ({
    box,
    part: PART_OF_BOX[box],
    page: index + 1,
    pageCount: sheets.length,
    rows: sheet,
    totals: figuresOf(sheet),
  }));
}

/* ----------------------------------------------------------------- exception 2 */

/**
 * The one rule for naming an account in words, everywhere (a summary line's broker, the
 * statement, a row's label in the guide and the worksheets): the custodian, else the
 * account's own name, else "Unnamed account".
 */
function accountNameOf(accountsById, accountId) {
  const id = accountId === null || accountId === undefined ? null : String(accountId);
  const account = id === null ? null : (accountsById.get(id) ?? null);
  const custodian = typeof account?.custodian === "string" ? account.custodian.trim() : "";
  if (custodian !== "") return custodian;
  const name = typeof account?.name === "string" ? account.name.trim() : "";
  return name !== "" ? name : UNNAMED_ACCOUNT;
}

/** The broker a row is summarised under. */
function brokerOf(row, accountsById) {
  return accountNameOf(accountsById, row.accountId);
}

/**
 * The codes of a group of rows: "M" and every other code once, every letter in
 * alphabetical order together — the 2025 instructions for column (f), so B and E give
 * "BEM" and B and W give "BMW".
 */
function summaryCodesOf(rows) {
  const codes = new Set([SUMMARY_CODE]);
  for (const row of rows) {
    for (const letter of String(row.f ?? "")) {
      if (letter.trim() === "") continue;
      codes.add(letter);
    }
  }
  return [...codes].sort().join("");
}

/** One broker's summary row for one box: the transactions are on the attached statement. */
function summaryRowOf(box, broker, rows) {
  const totals = figuresOf(rows);
  return {
    rowId: `summary:${box}:${broker}`,
    a: `${broker} see attached statement`,
    b: "",
    c: "",
    d: totals.d,
    e: totals.e,
    f: summaryCodesOf(rows),
    g: totals.g,
    h: totals.h,
  };
}

/** A row in words: what was sold, when, and where: never an internal id. */
function labelOf(row, accountsById) {
  const sold = isoDay(row.disposedAt);
  const when = sold === null ? "" : ` sold ${printedDate(sold)}`;
  return `${descriptionOf(row)}${when} in ${accountNameOf(accountsById, row.accountId)}`;
}

/* ----------------------------------------------------------------- statement */

/** The sentence the digital-asset question is answered in, with the reasons it gave. */
function digitalSentence(answer) {
  const reasons = Array.isArray(answer.reasons) ? answer.reasons.map((reason) => String(reason)) : [];
  const why = reasons.length === 0 ? "" : ` ${reasons.join(" ")}`;
  return `The digital-asset question on this return is answered ${answer.answer}.${why}`;
}

/** The sentence Exception 1 is described in. */
const EXCEPTION_1_SENTENCE = "The covered rows with nothing to adjust are added up on Schedule D lines 1a and 8a "
  + "instead of on a page of their own, so they need no attached statement and no Form 8453 for those rows.";

/** The sentence Exception 2 is described in. */
const EXCEPTION_2_SENTENCE = "The rows on Form 8949 are one line per broker, and the transactions behind them are "
  + "on the attached statement. If you e-file, the statement goes in with Form 8453 and that form is mailed "
  + "in; if you file on paper, attach the statement to the return. Writing \"Available upon request\" in "
  + "place of the details is not allowed.";

/* ------------------------------------------------------------- the year's rows */

/**
 * One year of the ledger on Form 8949.
 *
 * `options.exception1` (true unless it is turned off) adds a covered row with nothing to
 * adjust up on Schedule D lines 1a and 8a instead of giving it a page of its own, and
 * `options.exception2` (off unless it is asked for) puts one summary row per broker on
 * the page with the transactions on `statement.attachment`.
 *
 * A year a row cannot be settled in throws before any figure is worked out, naming every
 * blocked row and the plain reason it cannot be filed.
 */
export function buildForm8949(ledger, year, options = {}) {
  const useException1 = options?.exception1 !== false;
  const useException2 = options?.exception2 === true;
  // A packet shows what cannot be filed instead of refusing: the blocked rows come back on
  // `blocked` with their reasons and stay off the pages and out of every total.
  const allowBlocked = options?.allowBlocked === true;

  const matched = matchDispositions(ledger, year);
  const washed = applyWashSales(matched, ledger, { year });
  const classified = classify8949(washed.rows);

  const answer = digitalAssetAnswer(ledger, year);
  const blocking = [...classified.blocking];
  if (answer.answer === "Needs review") {
    blocking.push({ rowId: "digital-asset-question", reasons: [...answer.reasons] });
  }
  if (!allowBlocked) assertNoBlocking({ blocking });

  const accountsById = accountsByIdOf(ledger);
  const lotsById = new Map(liveRecords(ledger?.lots).filter((lot) => lot.id !== null && lot.id !== undefined).map((lot) => [String(lot.id), lot]));
  const blockedLabels = new Map(classified.rows.filter((row) => row.blocked === true).map((row) => [String(row.rowId), labelOf(row, accountsById)]));

  /** The rows Exception 1 took off the pages, added up for line 1a and line 8a. */
  const exception1 = {
    short: { count: 0, d: 0, e: 0, g: 0, h: 0, rowIds: [] },
    long: { count: 0, d: 0, e: 0, g: 0, h: 0, rowIds: [] },
  };

  /** The rows that go on the form, box by box, in the classifier's own order. */
  const byBox = new Map();
  const place = (box, row) => {
    if (!byBox.has(box)) byBox.set(box, []);
    byBox.get(box).push(row);
  };

  for (const row of classified.rows) {
    if (row.blocked === true) continue;
    const formRow = formRowOf(row);
    if (useException1 && isException1Row(row)) {
      const group = exception1[EXCEPTION_1_GROUPS[row.box]];
      group.count += 1;
      group.rowIds.push(formRow.rowId ?? null);
      for (const key of FIGURE_KEYS) group[key] = round2(group[key] + formRow[key]) ?? 0;
      continue;
    }
    place(row.box, formRow);
  }

  const attachment = [];
  if (useException2) {
    // One summary row per broker for each box, and the transactions themselves beside it.
    const summarised = new Map();
    for (const box of BOX_ORDER) {
      const rows = byBox.get(box);
      if (!rows || rows.length === 0) continue;
      const byBroker = new Map();
      for (const row of rows) {
        const broker = brokerOf(row, accountsById);
        if (!byBroker.has(broker)) byBroker.set(broker, []);
        byBroker.get(broker).push(row);
      }
      const summaries = [];
      for (const [broker, detail] of byBroker) {
        summaries.push(summaryRowOf(box, broker, detail));
        for (const row of detail) attachment.push({ ...row, box, broker });
      }
      summarised.set(box, summaries);
    }
    byBox.clear();
    for (const [box, rows] of summarised) byBox.set(box, rows);
  }

  /** The box totals: the rows that ended up on a page or a summary line, added up. */
  const boxTotals = {};
  for (const box of BOX_ORDER) {
    const rows = byBox.get(box);
    if (!rows || rows.length === 0) continue;
    boxTotals[box] = { count: rows.length, ...figuresOf(rows) };
  }

  const scheduleDLines = {
    "1a": figuresOfLine(exception1.short),
    "1b": zeroFigures(),
    "2": zeroFigures(),
    "3": zeroFigures(),
    "8a": figuresOfLine(exception1.long),
    "8b": zeroFigures(),
    "9": zeroFigures(),
    "10": zeroFigures(),
  };
  for (const [line, boxes] of Object.entries(LINE_BOXES)) {
    let sum = zeroFigures();
    for (const box of boxes) {
      if (boxTotals[box]) sum = addFigures(sum, boxTotals[box]);
    }
    scheduleDLines[line] = sum;
  }

  let shortTermNet = 0;
  for (const line of SHORT_LINES) shortTermNet = round2(shortTermNet + scheduleDLines[line].h) ?? 0;
  let longTermNet = 0;
  for (const line of LONG_LINES) longTermNet = round2(longTermNet + scheduleDLines[line].h) ?? 0;

  const lines = [unlistedAccountsStatement(ledger), digitalSentence(answer)];
  if (exception1.short.count + exception1.long.count > 0) lines.push(EXCEPTION_1_SENTENCE);
  if (attachment.length > 0) lines.push(EXCEPTION_2_SENTENCE);

  // What the person should look at before filing, row by row: the informational notes and
  // the checks a row carries. They never stop the form.
  const checkBeforeFiling = [];
  for (const row of classified.rows) {
    const seen = new Set();
    for (const text of [...(row.notices ?? []), ...(row.checkBeforeFiling ?? [])]) {
      if (typeof text !== "string" || text === "" || seen.has(text)) continue;
      seen.add(text);
      checkBeforeFiling.push({ rowId: row.rowId ?? null, label: labelOf(row, accountsById), text });
    }
  }

  return {
    year: num(year),
    blocked: blocking.map((entry) => ({
      rowId: entry.rowId ?? null,
      dispositionId: entry.dispositionId ?? null,
      label: blockedLabels.get(String(entry.rowId)) ?? "The digital-asset question on this return",
      reasons: [...entry.reasons],
    })),
    // Where each row came from, so a figure can be followed back to the ledger records.
    trace: classified.rows.map((row) => ({
      rowId: row.rowId ?? null,
      dispositionId: row.dispositionId ?? null,
      lotId: row.lotId ?? null,
      accountId: row.accountId ?? null,
      label: labelOf(row, accountsById),
      appliedWashLinks: [...(row.appliedWashLinks ?? [])],
      // The wash sales that took this row's loss: the amount, the units, and the day the
      // replacement units were bought.
      washedBy: washed.links
        .filter((link) => row.dispositionId !== null && row.dispositionId !== undefined
          && String(link.lossDispositionId) === String(row.dispositionId))
        .map((link) => ({
          amount: money(link.disallowedAmount),
          units: num(link.units),
          boughtOn: isoDay(lotsById.get(String(link.replacementLotId))?.acquiredAt),
        })),
    })),
    checkBeforeFiling,
    hasRows: ledgerHasRowsForYear(ledger, year),
    digitalAssetAnswer: { answer: answer.answer, reasons: [...answer.reasons] },
    pages: BOX_ORDER.flatMap((box) => {
      const rows = byBox.get(box);
      return rows && rows.length > 0 ? pagesOfBox(box, rows) : [];
    }),
    boxTotals,
    exception1,
    scheduleDLines,
    shortTermNet,
    longTermNet,
    statement: { lines, attachment },
  };
}

/**
 * Whether the year has a taxable sale in it at all: a live disposition — never the copy of
 * an old form's row — dated in that calendar year, in an account somebody is taxed on. A
 * sale inside a retirement account makes no line on the form, so a year whose only sales
 * are there has nothing of its own to report. A sale whose account the ledger does not
 * list is read as an ordinary one.
 */
export function ledgerHasRowsForYear(ledger, year) {
  const askedYear = num(year);
  if (askedYear === null) return false;
  const accountsById = accountsByIdOf(ledger);
  return liveRecords(ledger?.dispositions).some((disposition) => {
    const day = isoDay(disposition.disposedAt);
    if (day === null) return false;
    if (Number(day.slice(0, 4)) !== askedYear) return false;
    const accountId = disposition.accountId === null || disposition.accountId === undefined
      ? null
      : String(disposition.accountId);
    const account = accountId === null ? null : (accountsById.get(accountId) ?? null);
    const accountType = String(account?.accountType ?? "");
    if (RETIREMENT_ACCOUNT_TYPES.includes(accountType)) return false;
    return true;
  });
}

/* ------------------------------------------------------------------- mapping */

/**
 * The flat lines of Form 8949 from a result that carries one: every row of every page under
 * the box, page and row it sits at (columns a to h), and the page's totals for columns d, e,
 * g and h. A result with no Form 8949 has no lines.
 */
export function mapForm8949(result) {
  const pages = result?.form8949?.pages;
  if (!Array.isArray(pages)) return {};

  const lines = {};
  for (const page of pages) {
    const box = page?.box;
    const onPage = page?.page;
    if (box === undefined || box === null || onPage === undefined || onPage === null) continue;
    const rows = Array.isArray(page.rows) ? page.rows : [];
    rows.forEach((row, index) => {
      const n = index + 1;
      for (const column of COLUMNS) {
        lines[`box${box}_p${onPage}_r${n}_${column}`] = row?.[column] ?? "";
      }
    });
    const totals = page.totals ?? {};
    for (const key of FIGURE_KEYS) {
      lines[`box${box}_p${onPage}_total_${key}`] = money(totals[key]);
    }
  }
  return lines;
}