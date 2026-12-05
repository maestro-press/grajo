/**
 * Crow Tax — Form 1099-B and Form 1099-DA ingest.
 *
 * Field-first: a row is read from the IRS-defined boxes by box number (t0-facts B.11), so
 * the figures come from what the form says, not from a guess at a table. Three doors lead
 * in, and all three make the same kind of ledger record (a disposition the matcher and the
 * Form 8949 classifier already read):
 *
 *   parse1099B / parse1099DA   one entry per form, one row per sale, keyed by box number
 *   parse1099Summary           the "1099 summary entry": one line of box totals per 8949 box,
 *                              what the guided entry produces when the detail is not at hand
 *   parse1099Text / ingest1099Pdf   a consolidated statement's text, a STRETCH item behind the
 *                              totals-tie gate: the detail rows are accepted only when their
 *                              sums equal the statement's own per-box totals, to the cent.
 *                              Otherwise nothing is imported and the person is told to use the
 *                              summary entry instead.
 *
 * Nothing here touches a database or the network, and nothing is guessed:
 * - a figure that is not on the form stays missing (never zero) and the row says so;
 * - a holding period the broker did not settle (code X or Y), a "VARIOUS" acquisition date, a
 *   box that contradicts its own code, accrued market discount, a loss the form does not allow
 *   and an "ordinary" box 2 all go to review and keep the row from being filed until settled;
 * - a wash sale the form disallowed becomes a code W adjustment (a positive amount);
 * - a 1099-DA reports gross proceeds, so its rows say so.
 *
 * UNVERIFIED: the layout of any one broker's statement (t0-facts C.4), and the field names
 * inside any one broker's fillable PDF. The text layout read here is the existing positional
 * extraction's " | " cells, and the tests use a synthetic one.
 */

import { createHash } from "node:crypto";

import { ImportRefusedError, parseMoney, requireAccountId } from "../importers/common.js";
import { isIsoDate, PROCEEDS_MISSING } from "../ledger-schema.js";
import { isLongTerm } from "../lots/match.js";

export { ImportRefusedError };

const FORM_B = "1099-B";
const FORM_DA = "1099-DA";

/** One form's boxes, by the key a structured entry uses, and the codes its 8949 field takes. */
const FORMS = Object.freeze({
  [FORM_B]: {
    source: "1099-b",
    summarySource: "1099-b-summary",
    codes: ["A", "B", "D", "E", "X"],
    boxes: {
      description: "box1a", acquired: "box1b", sold: "box1c", proceeds: "box1d", basis: "box1e",
      marketDiscount: "box1f", wash: "box1g", term: "box2", noncovered: "box5", lossNot: "box7",
      basisReported: "box12", units: "quantity",
    },
  },
  [FORM_DA]: {
    source: "1099-da",
    summarySource: "1099-da-summary",
    codes: ["G", "H", "J", "K", "Y"],
    boxes: {
      description: "box1b", acquired: "box1d", sold: "box1e", proceeds: "box1f", basis: "box1g",
      marketDiscount: "box1h", wash: "box1i", term: "box6", noncovered: "box9", lossNot: "box5",
      basisReported: "box2", units: "box1c",
    },
  },
});

/** What each 8949 code on the form says: its holding period and whether basis was reported. */
const CODE_FACTS = Object.freeze({
  A: { term: "short", reported: true }, B: { term: "short", reported: false },
  D: { term: "long", reported: true }, E: { term: "long", reported: false },
  X: { term: null, reported: false },
  G: { term: "short", reported: true }, H: { term: "short", reported: false },
  J: { term: "long", reported: true }, K: { term: "long", reported: false },
  Y: { term: null, reported: false },
});

/** The box a row sits in once its term and basis-reported answers are settled. */
const BOX_OF = Object.freeze({
  [FORM_B]: { short: { true: "A", false: "B" }, long: { true: "D", false: "E" } },
  [FORM_DA]: { short: { true: "G", false: "H" }, long: { true: "J", false: "K" } },
});

/** The box keys each form's reader understands; a box with a value that is not here blocks the row. */
const READ_BOXES = Object.freeze({
  [FORM_B]: new Set(["box1a", "box1b", "box1c", "box1d", "box1e", "box1f", "box1g", "box2", "box5", "box6", "box7", "box12",
    "box3", "box3collectibles", "box3qof", "box4"]),
  [FORM_DA]: new Set(["box1a", "box1b", "box1c", "box1d", "box1e", "box1f", "box1g", "box1h", "box1i", "box2", "box5", "box6", "box9",
    "box3a", "box3b", "box4"]),
});

/** Digital-asset names a statement may print instead of the ticker (box 1a is the code). */
const TICKER_OF_NAME = Object.freeze({
  bitcoin: "BTC", ethereum: "ETH", ether: "ETH", litecoin: "LTC", solana: "SOL", dogecoin: "DOGE",
  cardano: "ADA", ripple: "XRP", "usd coin": "USDC", tether: "USDT",
});
const TICKER = /^[A-Z0-9]{2,10}$/;

const formOfCode = (code) => (FORMS[FORM_B].codes.includes(code) ? FORM_B : (FORMS[FORM_DA].codes.includes(code) ? FORM_DA : null));
const cents = (value) => Math.round(value * 100);
const dollars = (value) => `$${value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/* ------------------------------------------------------------------ readers */

const blank = (value) => value === undefined || value === null || String(value).trim() === "";

/** A checkbox: true, false, or undefined when it says nothing. `null` marks an unreadable one. */
function checkbox(value) {
  if (value === true || value === false) return value;
  if (blank(value)) return undefined;
  const text = String(value).trim().toLowerCase();
  if (["x", "yes", "true", "checked", "1", "y"].includes(text)) return true;
  if (["no", "false", "unchecked", "0", "n"].includes(text)) return false;
  return null;
}

/** A dollar figure: { missing } when blank, { bad } when unreadable, else { value }. */
function money(value) {
  if (typeof value === "number") return Number.isFinite(value) ? { value } : { bad: true };
  if (blank(value)) return { missing: true };
  const parsed = parseMoney(value);
  return parsed === null ? { bad: true } : { value: parsed };
}

/** A day: ISO or MM/DD/YYYY. { missing }, { various }, { bad } or { value }. */
function day(value) {
  if (blank(value)) return { missing: true };
  const text = String(value).trim();
  if (/^various$/i.test(text)) return { various: true };
  if (isIsoDate(text)) return { value: text };
  const us = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(text);
  if (us) {
    const iso = `${us[3]}-${us[1].padStart(2, "0")}-${us[2].padStart(2, "0")}`;
    if (isIsoDate(iso)) return { value: iso };
  }
  return { bad: true };
}

/** Box 2 / box 6: short, long, ordinary; undefined when blank; null when unreadable. */
function termBox(value) {
  if (blank(value)) return undefined;
  const text = String(value).trim().toLowerCase();
  if (/^(s|st|short)/.test(text)) return "short";
  if (/^(l|lt|long)/.test(text)) return "long";
  if (/^o/.test(text)) return "ordinary";
  return null;
}

function unitsOf(value) {
  if (blank(value)) return { missing: true };
  const number = typeof value === "number" ? value : Number(String(value).replace(/,/g, "").trim());
  return Number.isFinite(number) && number > 0 ? { value: number } : { bad: true };
}

/* ------------------------------------------------------------------- result */

function emptyResult(form, format) {
  return { source: FORMS[form].source, format, records: [], needsClassification: [], needsReview: [], ignored: [], skipped: [] };
}

const REASON_TEXT = { [PROCEEDS_MISSING]: "the proceeds of this sale are not on the row" };

function listReviews(result, record, index) {
  for (const reason of record.needsReview ?? []) {
    result.needsReview.push({
      sourceRowId: record.sourceRowId,
      rowNumber: index + 1,
      date: record.disposedAt ?? null,
      type: record.isSummary ? "box total" : "sale",
      asset: record.asset ?? null,
      units: record.units ?? null,
      reason: REASON_TEXT[reason] ?? reason,
    });
  }
}

/** A stable id for a row with no id of its own: a hash of its content plus an occurrence index. */
function rowIdFor(seen, parts) {
  const hash = createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 16);
  const occurrence = (seen.get(hash) ?? 0) + 1;
  seen.set(hash, occurrence);
  return `h-${hash}-${occurrence}`;
}


/** The asset a row is about: a 1099-DA's box 1a is its code, a 1099-B's is its description. */
function assetOf(form, row) {
  const raw = String(row.symbol ?? row.box1a ?? row.description ?? "").trim();
  if (form !== FORM_DA) return { asset: raw, flagged: false };
  if (TICKER.test(raw)) return { asset: raw, flagged: false };
  const mapped = TICKER_OF_NAME[raw.toLowerCase()];
  return mapped ? { asset: mapped, flagged: false } : { asset: raw, flagged: raw !== "" };
}

/** Whether a box has something in it: a checked box or a nonzero amount. */
function boxIsSet(value) {
  if (value === false || blank(value)) return false;
  if (value === true) return true;
  if (typeof value === "number") return value !== 0;
  const amount = money(value);
  if (amount.value !== undefined) return amount.value !== 0;
  const check = checkbox(value);
  return check === null ? true : check === true;
}

/** The sources a 1099 ingest writes under. */
export const FORM_1099_SOURCES = Object.freeze(["1099-b", "1099-da", "1099-b-summary", "1099-da-summary"]);

/** Said when a box total was read without the ledger to check it against; storing it checks. */
export const UNCHECKED_REASON = "Whether these sales were also entered one by one was not checked when this box total was read. Crow checks again when it is stored.";

const yearOfDay = (value) => (isIsoDate(value) ? Number(value.slice(0, 4)) : null);

/** The two notes a clash makes; the store recomputes them, so it needs to know their exact text. */
const SUMMARY_CLASH = "This account already holds sales for this year that were entered one by one. A box total stands for all of them, so keeping both would count the same sales twice: keep the one-by-one sales or this box total, not both.";
const ROWS_CLASH = "A box total for this statement is already entered. It stands for all of its sales, so keeping this row as well would count the sale twice: keep the box total or the rows, not both.";
export const CLASH_REASONS = Object.freeze([SUMMARY_CLASH, ROWS_CLASH]);

/** A payer name as compared: trimmed and lower case. */
const payerKey = (value) => String(value ?? "").trim().toLowerCase();

/** A box total beside the sales it stands for, or a sale beside the box total that covers it. */
export function conflictReason(existing, { accountId, taxYear, payer, form, summary }) {
  const list = Array.isArray(existing) ? existing : [];
  const same = (e) => String(e?.accountId) === String(accountId) && yearOfDay(e?.disposedAt) === taxYear;
  if (summary) {
    const clash = list.some((e) => same(e) && !e.isSummary
      && ((e.reportedForm ?? "none") === "none" || (e.reportedForm === form && payerKey(e.payer) === payerKey(payer))));
    return clash ? SUMMARY_CLASH : null;
  }
  const clash = list.some((e) => same(e) && e.isSummary === true && e.reportedForm === form && payerKey(e.payer) === payerKey(payer));
  return clash ? ROWS_CLASH : null;
}

/* ---------------------------------------------------------------- one record */

/**
 * One 1099 row (or one box total, when `summary` is set) as a disposition.
 * Returns { record } or { handBack: reason }.
 */
function buildDisposition(form, row, { accountId, taxYear, payer, summary = false, rowId, seen = new Map(), existing, corrected = false }) {
  const spec = FORMS[form];
  const k = spec.boxes;
  const reasons = [];
  const checks = [];
  const handBack = (reason) => ({ handBack: reason });

  // The code the broker printed in the "applicable checkbox on Form 8949" field.
  let code = blank(row.code) ? undefined : String(row.code).trim().toUpperCase();
  if (code !== undefined && !spec.codes.includes(code)) {
    return handBack(`The code "${row.code}" is not one a ${form} uses (${spec.codes.join(", ")}), so nothing was imported from this row.`);
  }

  const proceeds = money(row[k.proceeds] ?? row.proceeds);
  const basis = money(row[k.basis] ?? row.basis);
  const marketDiscount = money(row[k.marketDiscount] ?? row.marketDiscount);
  const wash = money(row[k.wash] ?? row.washDisallowed);
  if (proceeds.bad) return handBack("The proceeds on this row could not be read as a dollar amount, so nothing was imported from it.");
  if (basis.bad) return handBack("The cost basis on this row could not be read as a dollar amount, so nothing was imported from it.");
  if (marketDiscount.bad) return handBack("The accrued market discount on this row could not be read as a dollar amount, so nothing was imported from it.");
  if (wash.bad || (wash.value ?? 0) < 0) return handBack("The wash-sale loss disallowed on this row could not be read as a dollar amount, so nothing was imported from it.");

  let disposedAt;
  let acquired = { missing: true };
  let units = { missing: true };
  if (summary) {
    disposedAt = `${taxYear}-12-31`;
  } else {
    const sold = day(row[k.sold] ?? row.sold);
    if (sold.value === undefined) return handBack("The sale date on this row could not be read, so nothing was imported from it.");
    disposedAt = sold.value;
    acquired = day(row[k.acquired] ?? row.acquired);
    if (acquired.bad) return handBack("The acquisition date on this row could not be read, so nothing was imported from it.");
    units = unitsOf(row[k.units] ?? row.units);
    if (units.bad) return handBack("The quantity on this row could not be read, so nothing was imported from it.");
  }

  const flag = checkbox(row[k.basisReported] ?? row.basisReported);
  const noncovered = checkbox(row[k.noncovered] ?? row.noncovered);
  const lossNot = checkbox(row[k.lossNot] ?? row.lossNotAllowed);
  const boxTerm = termBox(row[k.term] ?? row.term);
  if (flag === null || noncovered === null || lossNot === null || boxTerm === null) {
    return handBack("A checkbox or the short/long box on this row could not be read, so nothing was imported from it.");
  }

  // ---- holding period
  const facts = code ? CODE_FACTS[code] : undefined;
  let term;
  if (code === "X" || code === "Y") {
    term = undefined;
    reasons.push("The broker could not determine the holding period (code " + code + "), so Crow cannot pick the short-term or long-term box. Settle the holding period from your own records before filing.");
  } else {
    const fromCode = facts?.term ?? undefined;
    const fromBox = boxTerm === "ordinary" ? undefined : boxTerm;
    if (boxTerm === "ordinary") {
      reasons.push("The form marks this as ordinary (not capital) gain or loss, so it does not belong in a capital gains box as it stands. Check how it is reported before filing.");
    }
    if (fromCode && fromBox && fromCode !== fromBox) {
      reasons.push(`The broker's code ${code} and its short/long box disagree about the holding period, so Crow did not choose one. Check the form.`);
    } else {
      term = fromCode ?? fromBox;
      if (!term && boxTerm !== "ordinary" && acquired.value && !summary) {
        const long = isLongTerm(acquired.value, disposedAt);
        if (long !== null) term = long ? "long" : "short";
      }
      if (!term && boxTerm !== "ordinary") {
        reasons.push("The holding period of this sale is not on the form, so it has no short-term or long-term box. Settle the holding period before filing.");
      }
    }
  }
  if (acquired.various) {
    reasons.push("The acquisition date is VARIOUS (the sale used several lots). Crow does not guess a date: settle the lots, or the holding period, before filing.");
  }

  // ---- basis reported to the IRS
  let reported;
  if (noncovered === true && flag === true) {
    reasons.push("The form marks this sale noncovered and also says its basis was reported to the IRS. Those disagree, so Crow did not choose one. Check the form.");
  } else if (flag !== undefined) {
    reported = flag;
    if (facts && code !== "X" && code !== "Y" && facts.reported !== flag) {
      reasons.push(`The broker's code ${code} and its "basis reported to the IRS" box disagree. Crow followed the box; check the form before filing.`);
    }
    if ((code === "X" || code === "Y") && flag === true) {
      reasons.push(`The broker's code ${code} (holding period unknown, basis not reported) and its "basis reported to the IRS" box disagree. Crow followed the box; check the form before filing.`);
    }
  } else if (noncovered === true) {
    reported = false;
    if (facts?.reported === true) {
      reasons.push(`The broker's code ${code} says basis was reported, but the form marks this sale noncovered. They disagree: Crow followed the noncovered box; check the form before filing.`);
    }
  } else if (facts) {
    reported = facts.reported;
  } else {
    reasons.push("The form does not say whether the basis was reported to the IRS, so Crow cannot pick the box. Check the form.");
  }

  const box = term && reported !== undefined ? BOX_OF[form][term][String(reported)] : "unknown";

  // ---- figures
  // One rule for both doors: a printed 0.00 where the basis was not reported to the IRS is
  // "not given" (a broker prints it as a blank), never a $0 basis. On a covered row it is real.
  const hasBasis = basis.value !== undefined && !(reported !== true && basis.value === 0);
  const hasProceeds = proceeds.value !== undefined;
  if (!hasProceeds) reasons.push(PROCEEDS_MISSING);
  let needsBasis = false;
  if (!hasBasis) {
    needsBasis = true;
    reasons.push(reported === true
      ? "The form reports basis to the IRS but no basis is on this row. Enter the basis from the statement."
      : "No cost basis is on the form for this sale, as is usual for a sale the broker does not report basis on. Crow did not guess it: enter the basis from your own records.");
  }
  if ((marketDiscount.value ?? 0) > 0) {
    reasons.push(`The form reports ${dollars(marketDiscount.value)} of accrued market discount. It may be taxed differently from the gain, so check it before filing. Crow did not change the figures.`);
  }
  if (lossNot === true) {
    reasons.push("The form says part of the loss on this sale is not allowed. Check what the form says about it before filing.");
  }
  if (units.missing && !summary) {
    checks.push("This row has no quantity, so Crow could not compare it with sales already entered. If the same sale came from a broker file, one of them would be counted twice.");
  }
  if (summary) {
    checks.push("This is a box total with no sale date of its own: December 31 of the tax year is used only to place it in the year.");
    checks.push("A box total stands for all the sales in that box. If the same sales were also entered one by one (for example from a broker file), they would be counted twice: keep one or the other.");
  }

  // ---- boxes the reader does not map never pass quietly
  let isCollectible = false;
  let withheld;
  if (!summary) {
    if (form === FORM_B && checkbox(row.box3collectibles) === true) {
      isCollectible = true;
      reasons.push("The form marks the proceeds as from collectibles. Collectibles are taxed at a different rate and Crow's return cannot work them out yet, so this row cannot be filed here.");
    }
    if (form === FORM_B && boxIsSet(row.box3)) {
      reasons.push("Box 3 is checked (collectibles or a qualified opportunity fund) and Crow cannot tell which. Check the form before filing.");
    }
    if ((form === FORM_B && boxIsSet(row.box3qof)) || (form === FORM_DA && (boxIsSet(row.box3a) || boxIsSet(row.box3b)))) {
      reasons.push("The form marks a qualified opportunity fund (QOF) deferral, which Crow does not work out. Check the form before filing.");
    }
    if (boxIsSet(row.box4)) {
      const amount = money(row.box4);
      if (amount.value !== undefined) withheld = amount.value;
      reasons.push(`The form shows federal income tax withheld${amount.value !== undefined ? ` (${dollars(amount.value)})` : ""} in box 4. Crow's return does not take withholding from a ${form} yet: enter it by hand with the tax already paid, or the amount owed will be wrong.`);
    }
    for (const key of Object.keys(row)) {
      if (/^box\d+[a-z]?$/.test(key) && !READ_BOXES[form].has(key) && boxIsSet(row[key])) {
        reasons.push(`Box ${key.slice(3)} on this form has a value that Crow does not read (for example a section 1256 contract, cash-only proceeds, or an optional-method total). Check the form before filing.`);
      }
    }
  }
  const adjustments = [];
  if ((wash.value ?? 0) > 0) adjustments.push({ code: "W", amount: wash.value });
  // Zero-amount codes keep a row off Form 8949's Exception 1 until the figure behind it is settled;
  // no amount is invented.
  if ((marketDiscount.value ?? 0) > 0) adjustments.push({ code: "D", amount: 0 });
  if (lossNot === true) adjustments.push({ code: "L", amount: 0 });
  if (isCollectible) adjustments.push({ code: "C", amount: 0 });
  if (summary) {
    adjustments.push({ code: "M", amount: 0 });
    if (["A", "D", "G", "J"].includes(box) && adjustments.length === 1 && !isCollectible) {
      reasons.push("This box total has nothing to adjust, so the form allows it to go straight onto Schedule D (line 1a for short-term, line 8a for long-term) with no attached statement. Crow does not enter a box total that way yet: enter the individual transactions from the broker's statement instead. Until then this row cannot be filed.");
    } else {
      reasons.push("A box total can only be filed with an attached statement of the detail (Form 8949, Exception 2), and a box total carries no transactions to attach. Enter the individual transactions from the broker's statement instead; until then this row cannot be filed.");
    }
  }

  const conflict = conflictReason(existing, { accountId, taxYear, payer, form, summary });
  if (conflict) reasons.push(conflict);
  else if (summary && !Array.isArray(existing)) reasons.push(UNCHECKED_REASON);
  const { asset, flagged } = summary ? { asset: "", flagged: false } : assetOf(form, row);
  if (flagged) {
    reasons.push(`The asset "${asset}" is a name, not a ticker. Check that it matches the asset in your own records.`);
  }
  if (!summary) {
    const sold = day(row[k.sold] ?? row.sold);
    rowId = rowIdFor(seen, [form, taxYear ?? null, payer ?? null, sold.value ?? null, asset.toUpperCase(), units.value ?? null]);
  }

  const record = {
    source: summary ? spec.summarySource : spec.source,
    sourceRowId: rowId,
    accountId,
    asset: asset || undefined,
    description: blank(row[k.description]) ? undefined : String(row[k.description]).trim(),
    disposedAt,
    proceeds: hasProceeds ? proceeds.value : null,
    reportedForm: form,
    box,
    basisReported: reported,
    taxYear,
    payer,
  };
  if (form === FORM_DA) record.assetClass = "digital_asset";
  if (units.value !== undefined) record.units = units.value;
  if (acquired.value !== undefined) record.acquiredAt = acquired.value;
  if (hasBasis) record.reportedBasis = basis.value;
  if (needsBasis) record.needsBasis = true;
  if (term) record.term = term;
  if (code) record.form8949Code = code;
  if (adjustments.length > 0) record.adjustments = adjustments;
  if (isCollectible) record.isCollectible = true;
  // An instruction to the store, not data: this entry corrects a row already stored.
  if (corrected) record.corrected = true;
  if (withheld !== undefined) record.federalWithheld = withheld;
  if ((marketDiscount.value ?? 0) > 0) record.marketDiscount = marketDiscount.value;
  if (lossNot === true) record.lossNotAllowed = true;
  if (summary) {
    record.isSummary = true;
    if (Number.isInteger(row.transactions) && row.transactions > 0) record.transactions = row.transactions;
  }
  // A 1099-DA reports gross proceeds; a 1099-B says so in its own box 6.
  // UNVERIFIED: that a 1099-DA's proceeds are gross of fees is an assumption, not read from the form.
  if (form === FORM_DA) { record.proceedsAre = "gross"; record.proceedsAreAssumed = true; }
  else if (!blank(row.box6)) {
    const text = String(row.box6).trim().toLowerCase();
    if (text.startsWith("gross")) record.proceedsAre = "gross";
    else if (text.startsWith("net")) record.proceedsAre = "net";
  }
  if (reasons.length > 0) record.needsReview = [...new Set(reasons)];
  if (checks.length > 0) record.checkBeforeFiling = checks;
  for (const key of Object.keys(record)) if (record[key] === undefined) delete record[key];
  return { record };
}

/* ------------------------------------------------------------ structured door */

function parseRows(form, entry, { accountId, existing } = {}) {
  requireAccountId(accountId);
  const result = emptyResult(form, "box-entry");
  const rows = Array.isArray(entry?.rows) ? entry.rows : [];
  const taxYear = Number.isInteger(Number(entry?.taxYear)) ? Number(entry.taxYear) : undefined;
  const payer = blank(entry?.payer) ? undefined : String(entry.payer).trim();
  const seen = new Map();
  rows.forEach((row, index) => {
    const built = buildDisposition(form, row ?? {}, { accountId, taxYear, payer, seen, existing, corrected: entry?.corrected === true });
    if (built.handBack) {
      result.needsClassification.push({ rowNumber: index + 1, reason: built.handBack });
      return;
    }
    result.records.push({ kind: "dispositions", record: built.record });
    listReviews(result, built.record, index);
  });
  return result;
}

/** Rows of one Form 1099-B, each keyed by its box number: `{ taxYear, payer, rows }`. */
export const parse1099B = (entry, options) => parseRows(FORM_B, entry, options);
/** Rows of one Form 1099-DA, each keyed by its box number: `{ taxYear, payer, rows }`. */
export const parse1099DA = (entry, options) => parseRows(FORM_DA, entry, options);

/* ------------------------------------------------------------- summary entry */

/**
 * The 1099 summary entry: `{ form, taxYear, payer, boxes: [{ code, proceeds, basis,
 * marketDiscount, washDisallowed, transactions }] }`, one line per Form 8949 box.
 */
export function parse1099Summary(entry, { accountId, existing } = {}) {
  requireAccountId(accountId);
  const form = entry?.form === FORM_DA ? FORM_DA : (entry?.form === FORM_B ? FORM_B : null);
  if (!form) {
    throw new ImportRefusedError("Crow needs to know whether this summary is for a Form 1099-B or a Form 1099-DA. Nothing was imported.");
  }
  const taxYear = Number(entry?.taxYear);
  if (!Number.isInteger(taxYear) || taxYear < 2000 || taxYear > 2200) {
    throw new ImportRefusedError("Crow needs the tax year this summary is for. Nothing was imported.");
  }
  const payer = blank(entry?.payer) ? undefined : String(entry.payer).trim();
  const result = emptyResult(form, "summary-entry");
  result.source = FORMS[form].summarySource;
  (Array.isArray(entry?.boxes) ? entry.boxes : []).forEach((line, index) => {
    const code = String(line?.code ?? "").trim().toUpperCase();
    if (!FORMS[form].codes.includes(code)) {
      result.needsClassification.push({
        sourceRowId: `summary:${code || index + 1}`,
        rowNumber: index + 1,
        reason: `The box "${line?.code ?? ""}" is not one a ${form} summary uses (${FORMS[form].codes.join(", ")}), so nothing was imported from this line.`,
      });
      return;
    }
    // A box total carries the box's own code, so its term and basis-reported answers follow.
    const row = {
      code,
      proceeds: line.proceeds, basis: line.basis, marketDiscount: line.marketDiscount,
      washDisallowed: line.washDisallowed, transactions: line.transactions,
      description: `Summary of Box ${code} transactions`,
    };
    const spec = FORMS[form].boxes;
    const keyed = { ...row, [spec.proceeds]: row.proceeds, [spec.basis]: row.basis, [spec.marketDiscount]: row.marketDiscount, [spec.wash]: row.washDisallowed, [spec.description]: row.description };
    const built = buildDisposition(form, keyed, {
      accountId, taxYear, payer, summary: true, existing, corrected: entry?.corrected === true,
      rowId: `summary:${form}:${taxYear}:${(payer ?? "").toLowerCase()}:${code}`,
    });
    if (built.handBack) {
      result.needsClassification.push({ sourceRowId: `summary:${code}`, rowNumber: index + 1, reason: built.handBack });
      return;
    }
    result.records.push({ kind: "dispositions", record: built.record });
    listReviews(result, built.record, index);
  });
  return result;
}

/* ---------------------------------------------------- statement text + tie gate */

const SECTION = /\bBox\s+([ABDEGHJKXY])\b/i;
const TOTAL_LINE = /^\s*Box\s+([ABDEGHJKXY])\s+total\b/i;
const DATE_CELL = /^(\d{1,2}\/\d{1,2}\/\d{4}|\d{4}-\d{2}-\d{2}|various)$/i;

const REFUSED_NO_ROWS = "Crow could not find any transaction rows it could read in this statement, so nothing was imported. "
  + "Enter the box totals from your statement with the summary entry instead.";

function refusal(format, message, extra = {}) {
  return {
    source: "1099-statement", format, refused: true, message,
    records: [], needsClassification: [], needsReview: [], ignored: [], skipped: [], tie: [], statementTotals: [],
    ...extra,
  };
}

/**
 * A consolidated statement's text (cells joined by " | ", as the existing positional PDF
 * extraction writes them) as dispositions, accepted only when every box's detail rows add up
 * to that box's own printed totals (proceeds, basis, market discount, wash sale and, when both
 * print it, gain or loss), to the cent. A refusal imports nothing and carries the printed box
 * totals so the summary entry can be pre-filled by the person, not by Crow.
 */
export function parse1099Text(text, { accountId, existing } = {}) {
  requireAccountId(accountId);
  const detail = []; // { code, cells, line }
  const totals = new Map(); // code -> { proceeds, basis, marketDiscount, washDisallowed, gain }
  const stray = []; // lines that look like rows or totals but could not be placed in a box
  let section = null;
  let payer;
  let taxYear;
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const cells = line.split("|").map((cell) => cell.trim());
    const total = TOTAL_LINE.exec(cells[0]);
    if (total) {
      const nums = cells.slice(1).map((cell) => money(cell));
      // Proceeds and basis must both be printed, or the total ties nothing.
      if (nums.length >= 4 && nums[0].value !== undefined && nums[1].value !== undefined
        && nums.every((n) => n.value !== undefined || n.missing)) {
        totals.set(total[1].toUpperCase(), {
          proceeds: nums[0].value, basis: nums[1].value, marketDiscount: nums[2].value, washDisallowed: nums[3].value, gain: nums[4]?.value,
        });
      } else {
        stray.push(line.trim());
      }
      section = null;
      continue;
    }
    if (cells.length >= 9 && DATE_CELL.test(cells[3] ?? "")) {
      // A detail row outside any recognised box section is never dropped quietly.
      if (section) detail.push({ code: section, cells }); else stray.push(line.trim());
      continue;
    }
    // Any other line that looks like a total (a label with amounts) cannot be matched to a box.
    if (/\btotal\b/i.test(cells[0]) && cells.slice(1).filter((cell) => money(cell).value !== undefined).length >= 3) {
      stray.push(line.trim());
      continue;
    }
    const header = SECTION.exec(line);
    if (header && cells.length < 4) { section = header[1].toUpperCase(); continue; }
    // A heading with no box letter ends the section above it: its rows are not that box's.
    if (cells.length < 4 && /(short|long)[- ]?term|covered|undetermined|unknown term/i.test(line)) { section = null; continue; }
    const year = /Tax year\s+(\d{4})/i.exec(line);
    if (year) taxYear = Number(year[1]);
    if (!payer && cells.length >= 2 && /Form\s+1099/i.test(line)) payer = cells[0] || undefined;
  }

  const statementTotals = [...totals.entries()].map(([code, value]) => ({ code, ...value }));
  if (stray.length > 0) {
    return refusal("statement-text", `Crow found ${stray.length === 1 ? "a line" : `${stray.length} lines`} in this statement that look like transactions or totals but it could not place in a Form 8949 box (for example "${stray[0].slice(0, 60)}"), `
      + "so none of the detail was imported. Enter the box totals from your statement with the summary entry instead.", { statementTotals });
  }
  if (detail.length === 0 && totals.size === 0) return refusal("statement-text", REFUSED_NO_ROWS);

  // ---- the tie, box by box
  const sums = new Map();
  for (const { code, cells } of detail) {
    const parsed = [4, 5, 6, 7, 8].map((i) => money(cells[i]));
    if (parsed.some((n) => n.bad)) continue; // surfaces below as a failed tie
    const sum = sums.get(code) ?? { proceeds: 0, basis: 0, marketDiscount: 0, washDisallowed: 0, gain: 0, rows: 0 };
    sum.proceeds += cents(parsed[0].value ?? 0);
    sum.basis += cents(parsed[1].value ?? 0);
    sum.marketDiscount += cents(parsed[2].value ?? 0);
    sum.washDisallowed += cents(parsed[3].value ?? 0);
    sum.gain += cents(parsed[4].value ?? 0);
    sum.rows += 1;
    sums.set(code, sum);
  }
  const tie = [];
  for (const code of [...new Set([...sums.keys(), ...totals.keys()])].sort()) {
    const rowSum = sums.get(code);
    const printed = totals.get(code);
    const mismatches = [];
    if (!printed) {
      mismatches.push({ field: "total", note: `the statement has no total for Box ${code} to check its ${rowSum.rows} row(s) against` });
    } else {
      for (const field of ["proceeds", "basis", "marketDiscount", "washDisallowed", "gain"]) {
        if (printed[field] === undefined) continue;
        if (field === "gain" && !rowSum) continue;
        const have = (rowSum?.[field] ?? 0) / 100;
        if (cents(printed[field]) !== (rowSum?.[field] ?? 0)) mismatches.push({ field, rows: have, statement: printed[field] });
      }
    }
    tie.push({ box: code, ok: mismatches.length === 0, mismatches });
  }
  const failed = tie.filter((entry) => !entry.ok);
  if (failed.length > 0) {
    const words = failed.map((entry) => `Box ${entry.box}: ${entry.mismatches.map((m) => (m.note ?? `${m.field} rows ${dollars(m.rows)}, statement ${dollars(m.statement)}`)).join("; ")}`);
    return refusal("statement-text", "Crow read this statement's detail rows, but they did not add up to the statement's own box totals ("
      + `${words.join(" | ")}), so none of the detail was imported. Enter the box totals from your statement with the summary entry instead.`, { tie, statementTotals });
  }

  // ---- the rows, through the same builder as a structured entry
  const result = { source: "1099-statement", format: "statement-text", records: [], needsClassification: [], needsReview: [], ignored: [], skipped: [], tie, statementTotals };
  const seen = new Map();
  for (const [index, { code, cells }] of detail.entries()) {
    const form = formOfCode(code);
    const isDa = form === FORM_DA;
    const row = {
      code,
      description: cells[0],
      quantity: cells[1], units: cells[1], acquired: cells[2], sold: cells[3],
      proceeds: cells[4],
      basis: cells[5],
      marketDiscount: cells[6], washDisallowed: cells[7],
    };
    if (isDa) { row.box1a = cells[0]; row.symbol = cells[0]; }
    const built = buildDisposition(form, { ...row, [FORMS[form].boxes.description]: cells[0] }, { accountId, taxYear, payer, seen, existing });
    if (built.handBack) {
      return refusal("statement-text", `Crow could not read one row of this statement (${built.handBack}) so none of the detail was imported. `
        + "Enter the box totals from your statement with the summary entry instead.", { tie, statementTotals });
    }
    result.records.push({ kind: "dispositions", record: built.record });
    listReviews(result, built.record, index);
  }
  return result;
}

/**
 * A consolidated statement PDF: its text is read with the tax bundle's existing extraction
 * (positional first, then plain; no new package) and goes through the same gate. A PDF whose
 * text cannot be read is refused in plain words, never half imported.
 */
export async function ingest1099Pdf(pdfBuffer, { accountId, extractText = null, existing } = {}) {
  requireAccountId(accountId);
  let text = "";
  try {
    if (extractText) {
      text = await extractText(pdfBuffer);
    } else {
      const ocr = await import("./ocr.js");
      try { text = await ocr.extractTextPositional(pdfBuffer); } catch { text = ""; }
      if (!text || text.trim().length < 50) text = await ocr.extractText(pdfBuffer);
    }
  } catch {
    return refusal("statement-pdf", "Crow could not read the text of this PDF (it may be a scan or a picture), so nothing was imported. "
      + "Enter the box totals from your statement with the summary entry instead.");
  }
  return parse1099Text(text, { accountId, existing });
}
