/**
 * Crow Tax — the Exception 2 statement: the transactions behind the summary rows on Form
 * 8949, grouped the way the form is: Part, then box, then broker, with a subtotal for each
 * broker and a total for each box. A broker's subtotal is the figure on that broker's
 * summary row ("<broker> see attached statement"), to the cent, so the two can be tied.
 */

import { csvCell, PART_BOXES, plainAmount } from "./shared.js";

const KEYS = ["d", "e", "g", "h"];

function sum(rows) {
  const totals = { d: 0, e: 0, g: 0, h: 0 };
  for (const row of rows) for (const key of KEYS) totals[key] = Math.round((totals[key] + (row[key] ?? 0)) * 100) / 100;
  return totals;
}

/** Whether a summary row (from a build made with exception2) exists for a broker and box. */
function summaryFor(build, box, broker) {
  for (const page of build.pages) {
    if (page.box !== box) continue;
    const found = page.rows.find((row) => row.rowId === `summary:${box}:${broker}`);
    if (found) return found;
  }
  return null;
}

/**
 * The statement of one build made with `exception2: true`, or null when it has no
 * transactions to attach.
 */
export function buildStatement(build) {
  const attachment = build?.statement?.attachment ?? [];
  if (attachment.length === 0) return null;
  const parts = [];
  for (const [part, boxLetters] of Object.entries(PART_BOXES)) {
    const boxes = [];
    for (const box of boxLetters) {
      const inBox = attachment.filter((row) => row.box === box);
      if (inBox.length === 0) continue;
      const brokerNames = [...new Set(inBox.map((row) => row.broker))];
      const brokers = brokerNames.map((broker) => {
        const rows = inBox.filter((row) => row.broker === broker);
        return { broker, rows, totals: sum(rows), summaryRow: summaryFor(build, box, broker) };
      });
      boxes.push({ box, brokers, totals: sum(inBox) });
    }
    if (boxes.length > 0) parts.push({ part, boxes, totals: sum(boxes.flatMap((b) => b.brokers.flatMap((x) => x.rows))) });
  }
  return { year: build.year, parts };
}

/** Whether every broker subtotal ties to its summary row on the form. */
export function statementTies(statement) {
  return statement.parts.every((part) => part.boxes.every((box) => box.brokers.every((b) => (
    b.summaryRow !== null && KEYS.every((key) => b.summaryRow[key] === b.totals[key])
  ))));
}

export const STATEMENT_CSV_COLUMNS = Object.freeze([
  "part", "box", "broker", "line_type", "description", "date_acquired", "date_sold",
  "proceeds", "cost_basis", "codes", "adjustment", "gain_or_loss",
]);

/** The statement as CSV: DETAIL lines, a BROKER SUBTOTAL after each broker, a BOX TOTAL after each box. */
export function statementCsv(statement) {
  const lines = [STATEMENT_CSV_COLUMNS.join(",")];
  const money = (t) => [plainAmount(t.d), plainAmount(t.e), "", plainAmount(t.g), plainAmount(t.h)];
  for (const { part, boxes } of statement.parts) {
    for (const { box, brokers, totals } of boxes) {
      for (const { broker, rows, totals: sub } of brokers) {
        for (const row of rows) {
          lines.push([csvCell(part), csvCell(box), csvCell(broker), "DETAIL", csvCell(row.a), csvCell(row.b), csvCell(row.c),
            plainAmount(row.d), plainAmount(row.e), csvCell(row.f), plainAmount(row.g), plainAmount(row.h)].join(","));
        }
        lines.push([csvCell(part), csvCell(box), csvCell(broker), "BROKER SUBTOTAL", csvCell(`Subtotal for ${broker}`), "", "", ...money(sub)].join(","));
      }
      lines.push([csvCell(part), csvCell(box), "", "BOX TOTAL", csvCell(`Total for box ${box}`), "", "", ...money(totals)].join(","));
    }
  }
  return `${lines.join("\r\n")}\r\n`;
}
