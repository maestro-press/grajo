/**
 * Crow Tax — "Get my filing packet": make the year's filing outputs from the household's
 * ledger and store each one encrypted at rest.
 *
 * Every file goes through writeEncryptedOutput, so the plain text exists only in memory and
 * never on a disk. The files are stored under the return's own folder, beside its forms,
 * and are downloaded through the panel.
 */

import { ALL_PACKET_FILE_NAMES, buildFilingPacket, PACKET_FILES } from "../engine/outputs/packet.js";
import { deleteOutput, listOutputs, writeEncryptedOutput } from "./at-rest.js";
import { ledgerDigest, readLedger, recalculateNeeded } from "./ledger-db.js";
import { openJson, openReturnResult, aadFor, readVerifiedReturn } from "./at-rest.js";

// The printable statement is the only part of this module that draws a PDF, so its own module
// (the one that imports pdf-lib, a package this bundle installs for itself) is loaded on first
// use, never when this module is imported. A load that fails clears the memo so the next
// attempt tries again, and the original error is thrown to the caller.
let statementPdfModule;
const loadStatementPdf = () => (statementPdfModule ??= import("./statement-pdf.js").catch((err) => {
  statementPdfModule = null;
  throw err;
}));

/**
 * Whether a nine-digit string can be a real Social Security number. The placeholder the
 * return stores when it has none (000000000) and every number the SSA never issues (area
 * 000, 666 or 900 to 999, group 00, serial 0000) count as absent.
 */
export function isUsableSsn(value) {
  const text = String(value ?? "");
  if (!/^\d{9}$/.test(text)) return false;
  const area = Number(text.slice(0, 3));
  return area !== 0 && area !== 666 && area < 900 && text.slice(3, 5) !== "00" && text.slice(5) !== "0000";
}

/**
 * Make and store the packet for one return.
 * Returns { ok: true, names, ready, blockedCount } or { ok: false, message }. A return whose
 * status or household was changed by hand throws the plain "does not match its record" error:
 * the household decides whose ledger is read into the packet, so it is never taken off a row
 * nothing checked.
 */
export async function makeFilingPacket(db, keyring, { returnId, dir, key }) {
  const verified = await readVerifiedReturn(db, keyring, returnId, ["tax_year", "result", "data"]);
  if (!verified) return { ok: false, message: `Return ${returnId} not found.` };
  const row = verified.row;

  const householdId = verified.householdId;
  const year = Number(row.tax_year);
  const ledger = await readLedger(db, keyring, { householdId });

  // The return's own audit lines go on the worksheets only when the saved result matches
  // the ledger and the data saved beside it; a stale result is left off rather than shown as
  // if it were current, and a result of another version of the data stops the packet.
  let workPapers = null;
  let result = null;
  try {
    result = await openReturnResult(keyring, row);
  } catch (err) {
    return { ok: false, message: err.message };
  }
  if (result && Array.isArray(result.workPapers)) {
    const digest = await ledgerDigest(db, keyring, householdId, year);
    if (recalculateNeeded(result, digest) === false) workPapers = result.workPapers;
  }

  const madeOn = new Date().toISOString().slice(0, 10);
  const ledgerRef = String(await ledgerDigest(db, keyring, householdId, year)).slice(0, 12);

  let packet;
  let pdf = null;
  // The name and Social Security number go on the printable statement only when the
  // return already holds them (sealed). Otherwise the lines are left blank to fill in.
  let identity = "blank";
  try {
    packet = buildFilingPacket({ ledger, year, workPapers, madeOn, ledgerRef });
    if (packet.statement) {
      const data = await openJson(keyring, row.data, aadFor("tax_returns", "data", row.id));
      const ssn = isUsableSsn(data?.taxpayer?.ssn) ? String(data.taxpayer.ssn) : "";
      const name = typeof data?.taxpayer?.name === "string" ? data.taxpayer.name.trim() : "";
      if (ssn !== "" && name !== "") identity = "return";
      // On a joint return the spouse is named too, when the return holds the name.
      const spouseName = typeof data?.spouse?.name === "string" ? data.spouse.name.trim() : "";
      const spouseSsn = isUsableSsn(data?.spouse?.ssn) ? String(data.spouse.ssn) : "";
      const spouse = spouseName !== "" ? { name: spouseName, ssn: spouseSsn } : null;
      const { renderStatementPdf } = await loadStatementPdf();
      pdf = await renderStatementPdf(packet.statement, identity === "return"
        ? { name, ssn, spouse, madeOn, ledgerRef }
        : { spouse, madeOn, ledgerRef });
    }
  } catch (err) {
    // Only the kind of failure is logged: the message could carry the household's own text.
    console.warn(`[tax] filing packet failed (${err?.name ?? "Error"})`);
    return { ok: false, message: "The filing packet could not be made, and nothing was stored. Please try again." };
  }

  const names = [];
  for (const file of packet.files) {
    await writeEncryptedOutput({ dir, returnId, name: file.name, bytes: Buffer.from(file.text, "utf8"), key });
    names.push(file.name);
  }
  if (pdf) {
    await writeEncryptedOutput({ dir, returnId, name: PACKET_FILES.statementPdf, bytes: Buffer.from(pdf), key });
    names.push(PACKET_FILES.statementPdf);
  }
  // A file from an earlier packet that this one did not make (the statement, once the rows
  // behind it are gone) is removed, so no old figure stays downloadable.
  for (const stored of await listOutputs(dir, returnId)) {
    if (ALL_PACKET_FILE_NAMES.includes(stored) && !names.includes(stored)) await deleteOutput({ dir, returnId, name: stored });
  }
  return { ok: true, names, ready: packet.ready, tied: packet.tied, blockedCount: packet.blockedCount, identity: packet.statement ? identity : null };
}

/** The sentence that says what a packet came to, in plain words. */
export function packetSummaryText(made) {
  const files = made.names.map((n) => `  - ${n}`).join("\n");
  const tieNote = made.tied === false
    ? "NOT READY TO USE EXCEPTION 2: the statement does not add up to its summary lines on Form 8949. The entry guide says so at the top; type every row instead until it is fixed."
    : "";
  const blockedNote = made.blockedCount > 0
    ? `NOT READY TO FILE: ${made.blockedCount} ${made.blockedCount === 1 ? "row cannot" : "rows cannot"} be filed yet. They are listed at the top of the entry guide.`
    : "";
  const state = made.ready
    ? "Everything in the packet can be filed. Still read the pre-season checklist before you file."
    : [blockedNote, tieNote].filter((note) => note !== "").join("\n\n");
  const who = made.identity === "return"
    ? "\n\nThe printable statement has your name and Social Security number from your return."
    : made.identity === "blank"
      ? "\n\nThe printable statement has blank lines for your name and Social Security number, because they were not on your return: fill them in by hand before you mail it."
      : "";
  return `Your filing packet is ready (stored encrypted):\n${files}\n\n${state}${who}\n\nDownload the files from the Tax Filing panel (Returns tab), under "Download my forms".`;
}
