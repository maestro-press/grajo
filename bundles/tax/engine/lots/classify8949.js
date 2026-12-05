/**
 * Crow Tax — which box of Form 8949 a row of one year's sales sits in.
 *
 * The matcher and the wash pass hand back one row per piece of a lot a sale came out of
 * (or one row for a broker's own figures). This pass reads those rows and says, for each
 * one, the box of the form it belongs in, the part of the form that box sits in, the codes
 * for column (f) and their net for column (g), the figure for column (h) worked out again
 * from (d), (e) and (g), the text of the acquisition column, and whether the row can be
 * filed at all.
 *
 * The box is read off the form that reported the row and whether that form says the basis
 * went to the IRS: a row on a 1099-B takes boxes A, B, D or E, a row on a 1099-DA takes G,
 * H, J or K, and a row no form reported takes C, F, I or L — the asset class decides which
 * family of no-form boxes, since a digital asset is never reported in box C or F. The
 * holding period picks the short-term or the long-term half. A 1099-B whose box 12 is not
 * checked (or a 1099-DA whose box 2 is not) is box B or E (H or K) even when a basis is
 * shown, because the statement says that basis was not reported to the IRS.
 *
 * A row missing a figure it needs stays a row — in its box whenever the box is known — and
 * is named in the list of what blocks the form, never given a number nobody recorded. A
 * row whose holding period nobody settled (the X/Y case) has no box and no part at all,
 * and blocks the form too. A caller about to put the rows on the form can hand the review
 * to `assertNoBlocking`, which hands it straight back when nothing blocks and otherwise
 * refuses it by naming every row and the reasons it cannot be filed.
 *
 * Nothing is written back: every row handed back is a copy. Every amount is rounded to
 * cents.
 */

import { round2 } from "./match.js";
import { isInformationalReason } from "../informational-notes.js";

/** The boxes of the form in the order the form reads them, and the part each one is in. */
const BOX_ORDER = Object.freeze(["A", "B", "C", "D", "E", "F", "G", "H", "I", "J", "K", "L"]);
const PART_OF_BOX = Object.freeze({
  A: "I", B: "I", C: "I",
  D: "II", E: "II", F: "II",
  G: "I", H: "I", I: "I",
  J: "II", K: "II", L: "II",
});
/** The boxes that say the basis was reported to the IRS. */
const BASIS_REPORTED_BOXES = new Set(["A", "D", "G", "J"]);
/** The asset class that takes the digital-asset boxes when no form reported the row. */
const DIGITAL_ASSET = "digital_asset";
/** The two non-form reported forms a broker's row can name. */
const FORM_1099_B = "1099-B";
const FORM_1099_DA = "1099-DA";

/** The plain reason a row gets when a figure it needs was never recorded. */
const PROCEEDS_MISSING = "the proceeds of this sale are not recorded: it needs review before filing";
const BASIS_MISSING = "the basis of this row is not recorded: it needs review before filing";
const TERM_MISSING = "the holding period of this row is not known, so it has no box on the form: it needs review before filing";

/* ------------------------------------------------------------------- shapes */

/** A number from a row, or null when it recorded none. */
function num(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/**
 * One row, copied deeply enough that changing it leaves the row that came in alone: only
 * the lists and the objects inside them are rebuilt, since every other field is a scalar.
 */
function copyRow(row) {
  const copy = { ...row };
  copy.adjustments = Array.isArray(row.adjustments)
    ? row.adjustments.map((adjustment) => (adjustment && typeof adjustment === "object" ? { ...adjustment } : adjustment))
    : [];
  copy.needsReview = Array.isArray(row.needsReview) ? row.needsReview.map((reason) => String(reason)) : [];
  copy.notes = Array.isArray(row.notes) ? [...row.notes] : [];
  copy.checkBeforeFiling = Array.isArray(row.checkBeforeFiling) ? [...row.checkBeforeFiling] : [];
  copy.appliedWashLinks = Array.isArray(row.appliedWashLinks) ? [...row.appliedWashLinks] : [];
  return copy;
}

/* ---------------------------------------------------------------------- box */

/** The form that reported the row, or "none" when no form did. */
function formOf(row) {
  const form = typeof row.reportedForm === "string" ? row.reportedForm.trim() : "";
  return form === "" ? "none" : form;
}

/**
 * Whether the row's units are a digital asset: a row a 1099-DA reported always is one, a
 * row a 1099-B reported never is, and a row no form reported is one exactly when its own
 * asset class says so.
 */
function isDigitalRow(row, form) {
  if (form === FORM_1099_DA) return true;
  if (form === FORM_1099_B) return false;
  return String(row.assetClass ?? "") === DIGITAL_ASSET;
}

/** Whether the basis on the row went to the IRS: the row's own flag, else the box it came in. */
function basisWasReported(row) {
  if (typeof row.basisReported === "boolean") return row.basisReported;
  return BASIS_REPORTED_BOXES.has(typeof row.box === "string" ? row.box.trim() : "");
}

/** The box one row sits in, or null when nobody settled its holding period. */
function boxFor(row) {
  const form = formOf(row);
  const digital = isDigitalRow(row, form);
  const reported = basisWasReported(row);
  const longTerm = row.term === "long";
  const shortTerm = row.term === "short";
  if (!longTerm && !shortTerm) return null;

  if (digital) {
    if (form === FORM_1099_DA) return longTerm ? (reported ? "J" : "K") : (reported ? "G" : "H");
    // No form reported these units: box I or L, never C or F.
    return longTerm ? "L" : "I";
  }
  if (form === FORM_1099_B) return longTerm ? (reported ? "D" : "E") : (reported ? "A" : "B");
  return longTerm ? "F" : "C";
}

/* ------------------------------------------------------------------- codes */

/** The column (f) letter of one adjustment, or null when it carries none. */
function adjustmentCode(adjustment) {
  const code = adjustment?.code;
  if (typeof code !== "string") return null;
  const trimmed = code.trim();
  return trimmed === "" ? null : trimmed;
}

function compareCodes(left, right) {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

/** The net of a row's adjustments for column (g), and the codes for column (f). */
function codesAndAdjustment(adjustments) {
  const codes = new Set();
  let total = 0;
  for (const adjustment of adjustments) {
    if (!adjustment || typeof adjustment !== "object") continue;
    const code = adjustmentCode(adjustment);
    if (code !== null) codes.add(code);
    total += num(adjustment.amount) ?? 0;
  }
  return { codes: [...codes].sort(compareCodes).join(""), adjustment: round2(total) ?? 0 };
}

/* ----------------------------------------------------------------- columns */

/**
 * What the acquisition column says: the form's own word for an inherited holding, the
 * broker's "VARIOUS" when it named several lots, the acquisition day otherwise, and
 * "VARIOUS" when no day was recorded at all.
 */
function acquiredColumnOf(row) {
  const label = typeof row.acquiredLabel === "string" ? row.acquiredLabel.trim() : "";
  if (label !== "") return label;
  const acquired = typeof row.acquiredAt === "string" ? row.acquiredAt.trim() : "";
  return acquired === "" ? "VARIOUS" : acquired;
}

/* ----------------------------------------------------------------- reasons */

/**
 * Everything that stops the row being filed: the reasons the matcher gave it, then one
 * plain reason for each figure the row is missing — but only when no reason it already
 * carries names that figure, so a row keeps the matcher's own words instead of two.
 */
function blockingReasonsOf(row, { proceeds, basis, box }) {
  const reasons = [];
  const seen = new Set();
  const add = (reason) => {
    const text = String(reason);
    if (text === "" || seen.has(text)) return;
    seen.add(text);
    reasons.push(text);
  };
  const mentions = (word) => reasons.some((reason) => reason.toLowerCase().includes(word));

  // An informational note (an exact string on the allowlist) does not stop the row; it
  // travels on the row's `notices` instead. Every other reason blocks.
  for (const reason of Array.isArray(row.needsReview) ? row.needsReview : []) {
    if (!isInformationalReason(reason)) add(reason);
  }
  if (proceeds === null && !mentions("proceed")) add(PROCEEDS_MISSING);
  if (basis === null && row.needsBasis !== true && !mentions("basis")) add(BASIS_MISSING);
  if (box === null && !mentions("holding period")) add(TERM_MISSING);
  return reasons;
}

/* --------------------------------------------------------------------- rows */

/** One row as the form reads it: box, part, codes, the net adjustment and the figure again. */
function classifyRow(row) {
  const out = copyRow(row);
  const proceeds = num(row.proceeds);
  const basis = num(row.basis);
  const box = boxFor(row);
  const { codes, adjustment } = codesAndAdjustment(out.adjustments);
  const reasons = blockingReasonsOf(row, { proceeds, basis, box });
  const gainLoss = proceeds === null || basis === null
    ? null
    : round2(proceeds - basis + adjustment);

  out.box = box;
  out.part = box === null ? null : PART_OF_BOX[box];
  out.codes = codes;
  out.adjustment = adjustment;
  out.gainLoss = gainLoss;
  out.acquiredColumn = acquiredColumnOf(row);
  out.blocked = reasons.length > 0;
  out.blockingReasons = [...reasons];
  // The row's own list of what stops it, so a reader of the row sees the same words.
  const notices = (Array.isArray(row.needsReview) ? row.needsReview : []).filter(isInformationalReason);
  out.notices = [...new Set(notices)];
  out.needsReview = [...reasons, ...out.notices];
  return out;
}

/* ----------------------------------------------------------------- ordering */

function boxRank(box) {
  if (typeof box !== "string") return BOX_ORDER.length;
  const index = BOX_ORDER.indexOf(box);
  return index === -1 ? BOX_ORDER.length : index;
}

function compareDay(left, right) {
  const a = typeof left === "string" ? left : "";
  const b = typeof right === "string" ? right : "";
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function compareId(left, right) {
  const a = left === null || left === undefined ? "" : String(left);
  const b = right === null || right === undefined ? "" : String(right);
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/* -------------------------------------------------------------------- entry */

/**
 * One year's rows put on Form 8949: `{ rows, blocking }`.
 *
 * `rows` are the rows handed in, each as a copy, with the box, part, codes, net adjustment,
 * recomputed gain or loss, acquisition column and blocked flag filled in, in form order —
 * by box letter, then sale date, then row id, with a row that has no box last. `blocking`
 * names every blocked row and the reasons it cannot be filed, so a caller can say what is
 * still missing before the form is ready.
 */
export function classify8949(rows) {
  const list = Array.isArray(rows)
    ? rows.filter((row) => row && typeof row === "object").map(classifyRow)
    : [];

  list.sort((a, b) => (
    boxRank(a.box) - boxRank(b.box)
    || compareDay(a.disposedAt, b.disposedAt)
    || compareId(a.rowId, b.rowId)
  ));

  const blocking = list
    .filter((row) => row.blocked)
    .map((row) => ({ rowId: row.rowId ?? null, dispositionId: row.dispositionId ?? null, reasons: [...row.blockingReasons] }));

  return { rows: list, blocking };
}

/* -------------------------------------------------------------------- guard */

/**
 * The guard a caller runs before the rows go on the form: a review with nothing blocking
 * comes back exactly as it was handed in, and a review with blocked rows throws an Error
 * that names every one of them and the reasons it cannot be filed.
 *
 * Reads only `blocking` (the list `classify8949` hands back), so a bare list is refused the
 * same way a whole review is.
 */
export function assertNoBlocking(review) {
  const blocking = Array.isArray(review?.blocking) ? review.blocking : [];
  if (blocking.length === 0) return review;

  const named = blocking.map((row) => {
    const rowId = row?.rowId ?? "a row with no id";
    const reasons = Array.isArray(row?.reasons) ? row.reasons.map((reason) => String(reason)) : [];
    const why = reasons.length === 0 ? "no reason recorded" : reasons.join("; ");
    return `${rowId}: ${why}`;
  });
  const count = blocking.length === 1 ? "one row" : `${blocking.length} rows`;
  throw new Error(`This form cannot be filed: ${count} must be settled first — ${named.join(" | ")}`);
}