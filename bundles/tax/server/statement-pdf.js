/**
 * Crow Tax — the Exception 2 statement as a printable PDF, the attachment mailed with
 * Form 8453. The caller stores the bytes through writeEncryptedOutput; nothing is written
 * to a disk here.
 *
 * The page names the filer and the Social Security number only when the return already
 * holds them (the caller passes them from the sealed return); otherwise the lines are
 * left blank to fill in by hand before mailing.
 */

import { PDFDocument, StandardFonts } from "pdf-lib";

const W = 792;
const H = 612;
const MARGIN = 36;
const SIZE = 8;
const LEADING = 11;
const COLS = [
  ["Description", 36, 210], ["Acquired", 250, 56], ["Sold", 308, 56],
  ["Proceeds (d)", 366, 78], ["Basis (e)", 446, 78], ["Code (f)", 526, 44], ["Adjust. (g)", 572, 78], ["Gain/loss (h)", 652, 80],
];

const money = (value) => {
  const n = typeof value === "number" ? value : 0;
  return `${n < 0 ? "-" : ""}$${Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
};
/** Standard PDF fonts hold plain Latin only; anything else prints as "?". */
const safe = (text) => String(text ?? "").replace(/[^\x20-\x7E]/g, "?");

/**
 * @param {object} statement from buildStatement
 * @param {{ name?: string, ssn?: string, madeOn: string, ledgerRef: string }} who
 * @returns {Promise<Uint8Array>}
 */
export async function renderStatementPdf(statement, { name = "", ssn = "", spouse = null, madeOn, ledgerRef }) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  let page;
  let y;

  const newPage = () => {
    page = doc.addPage([W, H]);
    y = H - MARGIN;
    page.drawText(safe(`Statement attached to Form 8949, tax year ${statement.year} (Exception 2)`), { x: MARGIN, y, size: 11, font: bold });
    y -= 16;
    const who = name !== "" || ssn !== "" ? "taken from your return" : "fill in by hand before mailing";
    page.drawText(safe(`Name: ${name || "______________________________"}     SSN: ${ssn ? `${ssn.slice(0, 3)}-${ssn.slice(3, 5)}-${ssn.slice(5)}` : "___-__-____"}     (${who})`), { x: MARGIN, y, size: SIZE, font });
    y -= LEADING;
    if (spouse) {
      const spouseSsn = spouse.ssn ? `${spouse.ssn.slice(0, 3)}-${spouse.ssn.slice(3, 5)}-${spouse.ssn.slice(5)}` : "___-__-____";
      page.drawText(safe(`Spouse: ${spouse.name}     SSN: ${spouseSsn}`), { x: MARGIN, y, size: SIZE, font });
      y -= LEADING;
    }
    page.drawText(safe(`Made on ${madeOn}. Ledger reference ${ledgerRef}. Mail with Form 8453; Free File Fillable Forms accepts no attachments.`), { x: MARGIN, y, size: SIZE - 1, font });
    y -= 16;
    COLS.forEach(([title, x]) => page.drawText(title, { x, y, size: SIZE, font: bold }));
    y -= LEADING;
  };
  const ensure = () => { if (!page || y < MARGIN + LEADING) newPage(); };
  const heading = (text) => { ensure(); y -= 4; page.drawText(safe(text), { x: MARGIN, y, size: 9, font: bold }); y -= LEADING; };
  const widthOf = (i) => (i < COLS.length - 1 ? COLS[i + 1][1] - COLS[i][1] - 4 : 80);
  const row = (cells, f = font) => {
    ensure();
    cells.forEach((cell, i) => {
      let text = safe(cell);
      while (text.length > 1 && f.widthOfTextAtSize(text, SIZE) > widthOf(i)) text = text.slice(0, -1);
      page.drawText(text, { x: COLS[i][1], y, size: SIZE, font: f });
    });
    y -= LEADING;
  };
  const totals = (label, t) => row([label, "", "", money(t.d), money(t.e), "", money(t.g), money(t.h)], bold);

  newPage();
  for (const { part, boxes } of statement.parts) {
    heading(`PART ${part}`);
    for (const { box, brokers, totals: boxTotals } of boxes) {
      heading(`Box ${box}`);
      for (const { broker, rows, totals: sub } of brokers) {
        heading(`${broker}`);
        for (const r of rows) row([r.a, r.b, r.c, money(r.d), money(r.e), r.f, money(r.g), money(r.h)]);
        totals(`Subtotal: ${broker}`, sub);
      }
      totals(`Total for box ${box}`, boxTotals);
    }
  }
  return doc.save();
}
