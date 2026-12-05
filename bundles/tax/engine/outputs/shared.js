/**
 * Crow Tax — small helpers the filing outputs share: money and dates as people read them,
 * and the one place a CSV cell is made safe.
 */

/** Money as dollars and cents, "-" in front of a loss: 1234.5 becomes "$1,234.50". */
export function dollars(value) {
  const amount = typeof value === "number" && Number.isFinite(value) ? value : 0;
  const text = Math.abs(amount).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `${amount < 0 ? "-" : ""}$${text}`;
}

/** A plain number with two decimals, for a CSV cell. */
export function plainAmount(value) {
  const amount = typeof value === "number" && Number.isFinite(value) ? value : 0;
  return (amount === 0 ? 0 : amount).toFixed(2);
}

/**
 * One CSV cell. Text that a spreadsheet could read as a formula is given a leading quote,
 * and anything with a comma, quote or line break is quoted.
 */
export function csvCell(value, { text = true } = {}) {
  let cell = value === null || value === undefined ? "" : String(value);
  if (text && /^[=+\-@\t\r]/.test(cell)) cell = `'${cell}`;
  if (/[",\r\n]/.test(cell)) cell = `"${cell.replace(/"/g, '""')}"`;
  return cell;
}

/** Every row of every page of a Form 8949 build, flat, in the order the form is entered. */
export function pageRowsOf(build) {
  const out = [];
  for (const page of Array.isArray(build?.pages) ? build.pages : []) {
    page.rows.forEach((row, index) => out.push({ box: page.box, part: page.part, page: page.page, line: index + 1, row }));
  }
  return out;
}

/** The reasons a row cannot be filed, as one sentence. */
export function reasonsText(entry) {
  const reasons = Array.isArray(entry?.reasons) ? entry.reasons.map(String).filter((r) => r !== "") : [];
  return reasons.length === 0 ? "no reason recorded" : reasons.join("; ");
}

/** Part and box order of the form: Part I boxes, then Part II boxes, each in letter order. */
export const PART_BOXES = Object.freeze({ I: ["A", "B", "C", "G", "H", "I"], II: ["D", "E", "F", "J", "K", "L"] });

/** The checks that belong to one row id, as an array of sentences. */
export function checksOfRow(build, rowId) {
  return (Array.isArray(build?.checkBeforeFiling) ? build.checkBeforeFiling : [])
    .filter((entry) => (entry.rowId ?? null) === (rowId ?? null))
    .map((entry) => entry.text);
}

/** One line for a blocked row or a check: what the row is, in words, then the text. */
export function labelled(entry) {
  return `${entry.label ?? "A row"}: `;
}
