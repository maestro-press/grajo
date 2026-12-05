/**
 * Crow Tax — the pre-season checklist: the facts that could not be settled when this was
 * written, because the IRS had not yet published them. Each item says what to check,
 * why, and where. Nothing on this list is coded as a fact anywhere else.
 *
 * Source: the T0 facts file (section D). Items D1 to D9 keep that file's numbers.
 */

export const PRESEASON_ITEMS = Object.freeze([
  {
    id: "D1-final-forms", status: "OPEN",
    title: "Final 2026 forms and their field maps",
    what: "Form 8949, Schedule D, Schedule 1-A, Form 8960, Form 8959, Schedule 2, Schedule B and Form 1040 are still drafts, and the 2026 instructions for 8949 and Schedule D are not posted. Crow's form fields can only be mapped from the final forms.",
    where: "IRS.gov, Draft Forms then Latest Forms (usually December to January). Recheck 2027-01-05 and 2027-01-20.",
  },
  {
    id: "D2-ffff-boxes-g-l", status: "UNVERIFIED",
    title: "Free File Fillable Forms support for Form 8949 boxes G to L",
    what: "UNVERIFIED: it is not known whether Free File Fillable Forms accepts boxes G, H, I, J, K and L (the digital-asset boxes). The last published limits page lists only column-entry limits for Form 8949 and never mentions digital assets. Do not rely on boxes G to L being enterable until you have checked.",
    where: "The Free File Fillable Forms limitations page for tax year 2026, once the program opens in January 2027.",
  },
  {
    id: "D3-crypto-wash-sale", status: "OPEN",
    title: "Whether a wash-sale law now covers crypto",
    what: "Crow treats crypto as not subject to the wash-sale rule, because the law (section 1091) covers only stock or securities and no new law was found. Congress.gov has not been checked.",
    where: "Congress.gov search before 2027-01-15, and again just before filing.",
  },
  {
    id: "D4-notice-2026-20", status: "PINNED",
    title: "Notice 2026-20 (how to name which crypto units you sold)",
    what: "Notice 2026-20 extends the relief for broker-held digital assets through 2026-12-31: your own records of which units you sold (or a recorded standing order) govern, even where the broker's report differs. The one thing left to check is whether a further notice extends the relief into 2027, which matters for tax year 2027 only.",
    where: "IRS.gov notices page; check before the 2027 tax year starts.",
  },
  {
    id: "D5-schedule-a-instructions", status: "OPEN",
    title: "2026 Schedule A instructions (state and local tax worksheet)",
    what: "The law's figures are known, but the worksheet layout for the 2026 limit is not posted.",
    where: "IRS.gov, January 2027.",
  },
  {
    id: "D6-1040-instructions", status: "OPEN",
    title: "2026 Form 1040 instructions: Tax Table, worksheets and line numbers",
    what: "Line numbers moved from 2025 in the draft Form 1040. The Tax Table's printed values should be spot-checked against the rule Crow uses.",
    where: "IRS.gov, January 2027.",
  },
  {
    id: "D7-tipped-occupations", status: "OPEN",
    title: "Tipped-occupation list and the 2026 W-2 codes for tips and overtime",
    what: "Final rules for the tips and overtime deductions and the 2026 W-2 box 12 codes are not final.",
    where: "Treasury and the final 2026 W-2 instructions, January 2027.",
  },
  {
    id: "D8-real-file-layouts", status: "OPEN",
    title: "Real file layouts from Coinbase and Robinhood",
    what: "The exact columns of the Coinbase history and gain/loss files and the Robinhood realized gain/loss file are not publicly documented, and no consolidated 1099 PDF has been compared. Crow's readers were built on assumed layouts and must be tried on your own files.",
    where: "Your own downloads (columns only; values can be blanked before sharing).",
  },
  {
    id: "D9-staking-niit", status: "OPEN",
    title: "Staking income and the net investment income tax",
    what: "No IRS instruction was found saying whether staking income belongs on Form 8960 line 7.",
    where: "The 2026 Form 8960 instructions when posted.",
  },
  {
    id: "G1-box-totals", status: "OPEN",
    title: "Box totals from a broker summary cannot be filed",
    what: "A single total for a whole box can only be filed with an attached statement listing every transaction (Form 8949, Exception 2). A total carries no transactions, so Crow has nothing to attach. Any such row stays blocked and shows in the packet. To clear it, enter the individual transactions from the broker's statement.",
    where: "Your broker's 1099 detail pages.",
  },
  {
    id: "G2-form-8453-mail", status: "OPEN",
    title: "Form 8453 must be mailed if you use the Exception 2 statement",
    what: "Free File Fillable Forms accepts no attachments, so an Exception 2 statement cannot be sent with the return. If you e-file and use the statement, Form 8453 and the statement are mailed to the IRS.",
    where: "The Free File Fillable Forms limitations page and the Form 8949 instructions.",
  },
]);

/** The checklist items, each a copy. */
export function preseasonChecklist() {
  return PRESEASON_ITEMS.map((item) => ({ ...item }));
}

/** The checklist as plain text. */
export function renderPreseasonText(year) {
  const out = [
    `PRE-SEASON CHECKLIST FOR TAX YEAR ${year}`,
    "",
    "These could not be settled when your packet was made. Check each one before you file.",
    "",
  ];
  PRESEASON_ITEMS.forEach((item, index) => {
    out.push(
      `${index + 1}. [${item.status}] ${item.title}  (${item.id.split("-")[0]})`,
      `   ${item.what}`,
      `   Where to check: ${item.where}`,
      "",
    );
  });
  return out.join("\n");
}
