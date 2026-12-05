/**
 * Crow Tax — the Form 8949 rows as a CSV file, one line per row in the order they are
 * entered, in dollars and cents.
 *
 * A row that cannot be filed yet is still a line in the file, marked BLOCKED, with the
 * reasons in the notes column and no figures: it is never left out. A note a row carries
 * (for example a time-zone check) goes in the notes column of its line.
 */

import { checksOfRow, csvCell, pageRowsOf, plainAmount, reasonsText } from "./shared.js";

export const F8949_CSV_COLUMNS = Object.freeze([
  "part", "box", "page", "row",
  "description", "date_acquired", "date_sold",
  "proceeds", "cost_basis", "codes", "adjustment", "gain_or_loss",
  "status", "notes",
]);

/** The CSV text (with a header line). `build` is a buildForm8949 result made with allowBlocked. */
export function buildForm8949Csv(build) {
  const lines = [F8949_CSV_COLUMNS.join(",")];
  for (const { box, part, page, line, row } of pageRowsOf(build)) {
    const cells = [
      csvCell(part), csvCell(box), page, line,
      csvCell(row.a), csvCell(row.b), csvCell(row.c),
      plainAmount(row.d), plainAmount(row.e), csvCell(row.f), plainAmount(row.g), plainAmount(row.h),
      "READY",
      csvCell(checksOfRow(build, row.rowId).join(" | ")),
    ];
    lines.push(cells.join(","));
  }
  for (const entry of Array.isArray(build?.blocked) ? build.blocked : []) {
    const notes = [`This row cannot be filed yet: ${reasonsText(entry)}`, ...checksOfRow(build, entry.rowId)];
    const cells = [
      "", "", "", "",
      csvCell(entry.label ?? "A row"), "", "",
      "", "", "", "", "",
      "BLOCKED",
      csvCell(notes.join(" | ")),
    ];
    lines.push(cells.join(","));
  }
  return `${lines.join("\r\n")}\r\n`;
}
