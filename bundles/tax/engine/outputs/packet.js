/**
 * Crow Tax — the filing packet: every output of the year, made from one ledger in one go.
 *
 * The packet is a set of plain-text and CSV files (the caller stores them encrypted and
 * adds the printable statement PDF; nothing here touches a disk). Rows that cannot be filed
 * and checks to make before filing are in every file they matter to, and a packet with a
 * blocked row says so at the top. Each text file says the day it was made and which ledger
 * it was made from; the CSV files carry neither, so a spreadsheet reads them as plain tables.
 *
 * The Exception 2 files are made from the ledger's own transactions: the summary lines as
 * typed on Form 8949, and the statement grouped by Part, box and broker with subtotals that
 * tie to those lines. They are an option for people with many rows: the guide's row-by-row
 * entry stays the main route.
 */

import { buildForm8949 } from "../forms/f8949.js";
import { buildFfffGuide, exceptionTwoSection } from "./ffff-guide.js";
import { buildForm8949Csv } from "./f8949-csv.js";
import { renderPreseasonText } from "./preseason.js";
import { buildStatement, statementCsv, statementTies } from "./statement.js";
import { buildWorksheets, renderWorksheetsText } from "./worksheets.js";

export const PACKET_FILES = Object.freeze({
  guide: "ffff-entry-guide.txt",
  csv: "form-8949.csv",
  worksheets: "worksheets.txt",
  preseason: "preseason-checklist.txt",
  summaryRows: "form-8949-exception-2-lines.csv",
  statement: "exception-2-statement.csv",
  statementPdf: "exception-2-statement.pdf",
});

/** Every file name a packet can contain: the ones a new packet does not rewrite are removed. */
export const ALL_PACKET_FILE_NAMES = Object.freeze(Object.values(PACKET_FILES));

/** Said when the statement's subtotals do not match the summary lines they stand for. */
export const TIE_FAILURE_MESSAGE = "STOP: the Exception 2 statement does not add up to its summary lines on Form 8949. "
  + "Do not use the Exception 2 route until this is fixed: type every row instead, as listed below.";

/** The day and ledger a text file was made from, under its title line. */
function stamped(text, { madeOn, ledgerRef }) {
  const [title, ...rest] = text.split("\n");
  return [title, `Made on ${madeOn}. Made from ledger reference ${ledgerRef}.`, ...rest].join("\n");
}

/**
 * Make the packet.
 * @param {object} args
 * @param {string} [args.madeOn]    the day, YYYY-MM-DD (today when not given)
 * @param {string} [args.ledgerRef] a short reference for the ledger's state
 * @returns {{ ready: boolean, blockedCount: number, files: {name: string, text: string}[], statement: object|null }}
 */
export function buildFilingPacket({ ledger, year, workPapers = null, madeOn = new Date().toISOString().slice(0, 10), ledgerRef = "not recorded", tieCheck = statementTies }) {
  const stamp = { madeOn, ledgerRef };
  const build = buildForm8949(ledger, year, { exception1: true, allowBlocked: true });
  const guide = buildFfffGuide(build);
  const worksheets = buildWorksheets({ build, ledger, workPapers });

  const e2 = buildForm8949(ledger, year, { exception1: true, exception2: true, allowBlocked: true });
  const statement = buildStatement(e2);
  const tied = statement === null || tieCheck(statement) === true;
  const tieWarning = tied ? "" : `${TIE_FAILURE_MESSAGE}\n\n`;
  const guideText = statement
    ? `${guide.text}\n${exceptionTwoSection(e2, PACKET_FILES.statement, PACKET_FILES.statementPdf)}\n`
    : guide.text;

  const files = [
    { name: PACKET_FILES.guide, text: stamped(guideText, stamp).replace("\n\n", `\n\n${tieWarning}`) },
    { name: PACKET_FILES.csv, text: buildForm8949Csv(build) },
    { name: PACKET_FILES.worksheets, text: stamped(renderWorksheetsText(worksheets), stamp) },
    { name: PACKET_FILES.preseason, text: stamped(renderPreseasonText(year), stamp) },
  ];
  if (statement) {
    files.push({ name: PACKET_FILES.summaryRows, text: buildForm8949Csv(e2) });
    files.push({ name: PACKET_FILES.statement, text: statementCsv(statement) });
  }

  return { ready: guide.ready && tied, blockedCount: build.blocked.length, tied, files, statement, build, guide, worksheets, exception2: e2 };
}
