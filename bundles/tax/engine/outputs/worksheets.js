/**
 * Crow Tax — worksheets with an audit trail.
 *
 * Every figure on the Form 8949 and Schedule D worksheets is listed with the ledger rows
 * it comes from: the sale, the lot it came out of, the account, the wash-sale links that
 * moved it, and the import (source and source row) each of those records was read from.
 * Nothing here works a figure out again: the amounts are the ones the form builder
 * produced, and a row that cannot be filed stays on the page as a blocked row with its
 * reasons, never as a figure.
 */

import { dollars, pageRowsOf, reasonsText } from "./shared.js";

/** The Schedule D lines in the order the form prints them. */
const LINE_ORDER = Object.freeze(["1a", "1b", "2", "3", "8a", "8b", "9", "10"]);

const LINE_BOXES = Object.freeze({
  "1b": ["A", "G"], "2": ["B", "H"], "3": ["C", "I"],
  "8b": ["D", "J"], "9": ["E", "K"], "10": ["F", "L"],
});

function liveById(list) {
  const byId = new Map();
  for (const record of Array.isArray(list) ? list : []) {
    if (!record || typeof record !== "object" || record.stale_source === true) continue;
    if (record.id === null || record.id === undefined) continue;
    byId.set(String(record.id), record);
  }
  return byId;
}

/** Where one ledger record was read from. */
function sourceOf(record) {
  if (!record) return null;
  const source = record.source ?? null;
  const sourceRowId = record.sourceRowId ?? null;
  if (source === null && sourceRowId === null) return null;
  return { source, sourceRowId };
}

/**
 * The audit trail of one form row: ledger ids and the import each came from.
 * `rowId` is the form row's own id.
 */
function trailOf(traceEntry, ledger) {
  if (!traceEntry) return { dispositionId: null, lotId: null, accountId: null, washLinkIds: [], washedBy: [], label: "", sale: null, lot: null, lotText: "" };
  const dispositions = liveById(ledger?.dispositions);
  const lots = liveById(ledger?.lots);
  const sale = traceEntry.dispositionId === null ? null : dispositions.get(String(traceEntry.dispositionId)) ?? null;
  const lot = traceEntry.lotId === null ? null : lots.get(String(traceEntry.lotId)) ?? null;
  return {
    dispositionId: traceEntry.dispositionId,
    lotId: traceEntry.lotId,
    accountId: traceEntry.accountId,
    label: traceEntry.label ?? "",
    washLinkIds: [...traceEntry.appliedWashLinks],
    washedBy: (traceEntry.washedBy ?? []).map((w) => ({ ...w })),
    sale: sourceOf(sale),
    lot: sourceOf(lot),
    lotText: lot ? `${lot.units ?? ""} ${lot.asset ?? ""} bought ${lot.acquiredAt ?? "(date not recorded)"}`.replace(/\s+/g, " ").trim() : "",
  };
}

/**
 * The worksheets for one year.
 *
 * @param {object} args
 * @param {object} args.build     a buildForm8949 result made with `allowBlocked: true`
 * @param {object} args.ledger    the ledger the build was made from
 * @param {Array}  [args.workPapers] the stored return's own audit lines, when it has them
 */
export function buildWorksheets({ build, ledger, workPapers = null }) {
  const traceById = new Map((build.trace ?? []).map((entry) => [String(entry.rowId), entry]));
  const entered = pageRowsOf(build);
  const rows = entered.map(({ box, part, page, line, row }) => ({
    rowId: row.rowId,
    box, part, page, line,
    description: row.a, dateAcquired: row.b, dateSold: row.c,
    proceeds: row.d, basis: row.e, codes: row.f, adjustment: row.g, gainLoss: row.h,
    trail: trailOf(traceById.get(String(row.rowId)), ledger),
  }));

  const boxOf = new Map(rows.map((row) => [String(row.rowId), row.box]));
  const lines = LINE_ORDER.filter((line) => build.scheduleDLines?.[line]).map((line) => {
    const figures = build.scheduleDLines[line];
    let rowIds;
    if (line === "1a") rowIds = [...(build.exception1?.short?.rowIds ?? [])];
    else if (line === "8a") rowIds = [...(build.exception1?.long?.rowIds ?? [])];
    else rowIds = rows.filter((row) => LINE_BOXES[line]?.includes(boxOf.get(String(row.rowId)))).map((row) => row.rowId);
    return {
      line,
      proceeds: figures.d, basis: figures.e, adjustment: figures.g, gainLoss: figures.h,
      rowIds,
      labels: rowIds.map((id) => traceById.get(String(id))?.label ?? "a row"),
      trails: rowIds.map((id) => trailOf(traceById.get(String(id)), ledger)),
    };
  });

  const blocked = (build.blocked ?? []).map((entry) => ({
    rowId: entry.rowId,
    dispositionId: entry.dispositionId ?? null,
    label: entry.label ?? "A row",
    reasons: [...entry.reasons],
    trail: trailOf(traceById.get(String(entry.rowId)), ledger),
  }));

  return {
    year: build.year,
    ready: blocked.length === 0,
    rows,
    scheduleDLines: lines,
    shortTermNet: build.shortTermNet,
    longTermNet: build.longTermNet,
    blocked,
    checkBeforeFiling: (build.checkBeforeFiling ?? []).map((entry) => ({ ...entry })),
    returnFigures: Array.isArray(workPapers)
      ? workPapers.map((wp) => ({ line: wp.line, value: wp.value, explanation: wp.explanation }))
      : null,
  };
}

/** Where a row's figures come from, in words: the sale, the lot, and any wash sale. */
function trailText(trail) {
  const parts = [];
  if (trail.lotText) parts.push(`the lot is ${trail.lotText}`);
  else parts.push("no lot is on record, so the figures are the broker's own or are missing");
  for (const w of trail.washedBy) {
    parts.push(`wash sale: ${dollars(w.amount)} of the loss is not allowed because ${w.units ?? ""} replacement ${w.units === 1 ? "unit was" : "units were"} bought ${w.boughtOn ?? "(date not recorded)"}`);
  }
  return parts.join("; ");
}

/** The ids behind a row, for support only: they go at the end, never in the text above. */
function referenceText(trail) {
  const parts = [];
  if (trail.dispositionId !== null) parts.push(`sale ${trail.dispositionId}${trail.sale ? ` (${trail.sale.source ?? "entry"}, row ${trail.sale.sourceRowId ?? "?"})` : ""}`);
  if (trail.lotId !== null) parts.push(`lot ${trail.lotId}${trail.lot ? ` (${trail.lot.source ?? "entry"}, row ${trail.lot.sourceRowId ?? "?"})` : ""}`);
  if (trail.accountId !== null) parts.push(`account ${trail.accountId}`);
  return parts.join("; ");
}

export const WORKSHEETS_APPENDIX_MARKER = "APPENDIX: RECORD REFERENCES (FOR SUPPORT ONLY)";

/** The worksheets as a plain-text document. */
export function renderWorksheetsText(ws) {
  const out = [`WORKSHEETS FOR TAX YEAR ${ws.year}`, ""];
  if (!ws.ready) {
    out.push(
      `NOT READY TO FILE: ${ws.blocked.length} ${ws.blocked.length === 1 ? "row" : "rows"} below cannot be filed yet. `
      + "The totals on these worksheets leave them out, so they are not the final figures.",
      "",
    );
  }
  out.push("1. FORM 8949 ROWS (numbered as in the entry guide)", "");
  if (ws.rows.length === 0) out.push("  (no rows are entered on Form 8949)");
  ws.rows.forEach((row, index) => {
    out.push(
      `  Row ${index + 1}: Box ${row.box}, page ${row.page}, line ${row.line}: ${row.description}`,
      `    sold ${row.dateSold}, acquired ${row.dateAcquired || "(blank)"}`,
      `    proceeds ${dollars(row.proceeds)}, basis ${dollars(row.basis)}, codes ${row.codes || "none"}, adjustment ${dollars(row.adjustment)}, gain or loss ${dollars(row.gainLoss)}`,
      `    comes from: ${trailText(row.trail)}`,
    );
  });
  out.push("", "2. SCHEDULE D LINES", "");
  for (const line of ws.scheduleDLines) {
    out.push(`  Line ${line.line}: proceeds ${dollars(line.proceeds)}, basis ${dollars(line.basis)}, adjustment ${dollars(line.adjustment)}, gain or loss ${dollars(line.gainLoss)}`);
    out.push(`    made of: ${line.labels.length === 0 ? "nothing" : line.labels.join("; ")}`);
  }
  out.push(`  Short-term total: ${dollars(ws.shortTermNet)}`, `  Long-term total: ${dollars(ws.longTermNet)}`);
  out.push("", "3. ROWS THAT CANNOT BE FILED YET", "");
  if (ws.blocked.length === 0) out.push("  (none)");
  for (const entry of ws.blocked) out.push(`  ${entry.label}: ${reasonsText(entry)}`);
  out.push("", "4. CHECK BEFORE FILING", "");
  if (ws.checkBeforeFiling.length === 0) out.push("  (none)");
  for (const entry of ws.checkBeforeFiling) out.push(`  ${entry.label ?? "The return"}: ${entry.text}`);
  if (ws.returnFigures) {
    out.push("", "5. THE RETURN'S OWN FIGURES", "");
    for (const wp of ws.returnFigures) {
      out.push(`  ${wp.line}: ${typeof wp.value === "number" ? dollars(wp.value) : wp.value} - ${wp.explanation}`);
    }
  }
  out.push("", WORKSHEETS_APPENDIX_MARKER, "");
  ws.rows.forEach((row, index) => out.push(`  Row ${index + 1}: ${referenceText(row.trail) || "none"}`));
  for (const entry of ws.blocked) out.push(`  ${entry.label}: ${referenceText(entry.trail) || "none"}`);
  return `${out.join("\n")}\n`;
}
