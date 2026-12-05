/**
 * Crow Tax — the Free File Fillable Forms (FFFF) entry guide for Form 8949.
 *
 * Every 8949 row is listed in the order it is typed in (box A to box L, page by page, line
 * by line), with its box, its columns and its codes, exactly as the form builder made it.
 * Rows that cannot be filed yet and the things to check before filing come first, so they
 * can never be missed. The program's limits are stated, and support for boxes G to L is
 * said plainly to be UNVERIFIED.
 */

import { dollars, pageRowsOf, reasonsText } from "./shared.js";

/** One row of the form as the guide lists it, with all eight columns. */
function formRowLines(title, e) {
  return [
    title,
    `  (a) Description: ${e.a}`,
    `  (b) Date acquired: ${e.b || "(leave blank)"}`,
    `  (c) Date sold: ${e.c || "(leave blank)"}`,
    `  (d) Proceeds: ${dollars(e.d)}`,
    `  (e) Cost or other basis: ${dollars(e.e)}`,
    `  (f) Code(s): ${e.f || "none"}`,
    `  (g) Adjustment: ${dollars(e.g)}`,
    `  (h) Gain or loss: ${dollars(e.h)}`,
    "",
  ];
}

export const FFFF_LIMITS = Object.freeze([
  "As of the program's tax year 2025 limitations page (reviewed 11 Sep 2026), Free File Fillable Forms accepts no attachments, other than the program's own forms.",
  "As of that same page, Form 8453 cannot be sent electronically there: it must be mailed in. This matters only if you use an Exception 2 statement.",
  "Click \"Do the Math\" on every form after you enter it, and read any error it shows.",
  "These limits are from last season's page. Re-check the 2026 page when the program opens (pre-season checklist item D2).",
]);

export const FFFF_BOXES_G_L_NOTICE = "UNVERIFIED: it is not known whether Free File Fillable Forms accepts Form 8949 boxes G, H, I, J, K and L "
  + "(the digital-asset boxes). Check the program's limitations page for tax year 2026 when it opens in January 2027, "
  + "before you start typing these rows. This is on the pre-season checklist.";

const DIGITAL_BOXES = new Set(["G", "H", "I", "J", "K", "L"]);

/**
 * The guide.
 * @param {object} build a buildForm8949 result made with `allowBlocked: true`
 * @returns {{ rows: object[], text: string, ready: boolean }}
 */
export function buildFfffGuide(build) {
  const entered = pageRowsOf(build);
  const rows = entered.map((e, index) => ({
    order: index + 1,
    box: e.box, part: e.part, page: e.page, line: e.line,
    rowId: e.row.rowId,
    description: e.row.a, dateAcquired: e.row.b, dateSold: e.row.c,
    proceeds: e.row.d, basis: e.row.e, codes: e.row.f, adjustment: e.row.g, gainLoss: e.row.h,
  }));
  const blocked = Array.isArray(build.blocked) ? build.blocked : [];
  const checks = Array.isArray(build.checkBeforeFiling) ? build.checkBeforeFiling : [];
  const ready = blocked.length === 0;

  const out = [`FREE FILE FILLABLE FORMS: ENTRY GUIDE FOR FORM 8949, TAX YEAR ${build.year}`, ""];

  if (!ready) {
    out.push(
      `STOP: ${blocked.length} ${blocked.length === 1 ? "row cannot" : "rows cannot"} be filed yet. Do not file until each is settled.`,
      "",
    );
    for (const entry of blocked) out.push(`  - ${entry.label ?? "A row"}: ${reasonsText(entry)}`);
    out.push("");
  }

  out.push("CHECK BEFORE FILING", "");
  if (checks.length === 0) out.push("  (nothing to check)");
  for (const entry of checks) out.push(`  - ${entry.label ?? "The return"}: ${entry.text}`);
  out.push("");

  out.push("WHAT THE PROGRAM CANNOT DO", "");
  for (const limit of FFFF_LIMITS) out.push(`  - ${limit}`);
  out.push(`  - ${FFFF_BOXES_G_L_NOTICE}`, "");
  if (rows.some((row) => DIGITAL_BOXES.has(row.box))) {
    out.push("  Some of your rows are in boxes G to L, so the check above applies to your return.", "");
  }

  const e1 = build.exception1 ?? {};
  const e1Count = (e1.short?.count ?? 0) + (e1.long?.count ?? 0);
  if (e1Count > 0) {
    out.push("ROWS ADDED UP ON SCHEDULE D (NOT TYPED ON FORM 8949)", "");
    if (e1.short?.count > 0) out.push(`  Line 1a: ${e1.short.count} covered sale(s) with nothing to adjust: proceeds ${dollars(e1.short.d)}, basis ${dollars(e1.short.e)}, gain or loss ${dollars(e1.short.h)}.`);
    if (e1.long?.count > 0) out.push(`  Line 8a: ${e1.long.count} covered sale(s) with nothing to adjust: proceeds ${dollars(e1.long.d)}, basis ${dollars(e1.long.e)}, gain or loss ${dollars(e1.long.h)}.`);
    out.push("");
  }

  out.push(`FORM 8949 ROWS: ${rows.length} to type, in this order`, "");
  if (rows.length === 0) out.push("  (no rows are typed on Form 8949)", "");
  for (const row of rows) {
    out.push(...formRowLines(
      `Row ${row.order} of ${rows.length}: Box ${row.box} (Part ${row.part}), page ${row.page}, line ${row.line}`,
      { a: row.description, b: row.dateAcquired, c: row.dateSold, d: row.proceeds, e: row.basis, f: row.codes, g: row.adjustment, h: row.gainLoss },
    ));
  }
  out.push(
    "ABOUT THE CSV FILES",
    "",
    "  A cell that starts with =, +, - or @ has a ' put in front of it, so a spreadsheet does not run it as a formula. Leave the ' out when you type the value.",
    "",
  );

  out.push("NOTES ON THE RETURN", "");
  for (const line of build.statement?.lines ?? []) out.push(`  - ${line}`);
  out.push("");
  return { rows, text: out.join("\n"), ready };
}

/**
 * The guide's Exception 2 section: the summary rows as they are typed on Form 8949 (one
 * line per broker per box, the transactions on the attached statement), with all eight
 * columns, and where the statement is.
 * @param {object} e2 a buildForm8949 result made with exception2
 */
export function exceptionTwoSection(e2, statementName, statementPdfName) {
  const entered = pageRowsOf(e2);
  const out = [
    "OPTION: EXCEPTION 2 (FEWER ROWS TO TYPE)",
    "",
    "  Instead of typing every row, you may type one line per broker per box on Form 8949 and attach a statement of the transactions.",
    `  The statement is in ${statementPdfName} (print it) and ${statementName} (a spreadsheet). Each broker's subtotal on the statement is the amount on that broker's line below.`,
    "  Free File Fillable Forms accepts no attachments, so with that program the statement and Form 8453 must be mailed to the IRS. Writing \"Available upon request\" instead of the details is not allowed.",
    "",
    `  The ${entered.length} summary ${entered.length === 1 ? "line" : "lines"} to type, in this order:`,
    "",
  ];
  entered.forEach((e, index) => {
    out.push(...formRowLines(`Summary line ${index + 1} of ${entered.length}: Box ${e.box} (Part ${e.part}), page ${e.page}, line ${e.line}`, e.row));
  });
  return out.join("\n");
}
