/**
 * IS THIS ARTIFACT A REPORT'S? The one rule three readers ask (lane A, backlog 128, on lane B's host
 * record): the Artifacts bundle's publish gate and `getPublication` (#366 + #37), and the bot read path
 * (`servers/gateway/reports/layer-privacy.js` `artifactPrivateLayerRefusal`).
 *
 * THE HOLE THIS CLOSES. "This artifact came from a report run" was answerable only from rows in crow.db —
 * `report_versions` (the artifact × n → report × run map) and `reports.artifact_id` (the claim a go-live
 * seal covers) — and crow.db is bound read-write into every contained bot. A bot that DELETED the mapping
 * rows and nulled the claim, or dropped and recreated the reports tables empty, made a report artifact
 * look like an ordinary page: the publish gate opened, a publication shown, and a bot was handed the
 * document. #366 closed the single-row cases from the rows that were left; it could not close "the rows
 * are gone, and so is the migration bookkeeping" (its own `reportsHalfPresent` heuristic reads bot-writable
 * evidence too).
 *
 * THE ANSWER. A report artifact is anchored in the HOST record (`servers/shared/artifact-trust-record.js`:
 * `report_artifacts[<artifact id>] = {report_ids, ranges}`, MAC'd, in `<CROW_HOME>/secrets/`, which is
 * never bound into a bot). A LISTED artifact is a report's whatever crow.db says, so its evidence being
 * gone is DAMAGE and every caller refuses. The recorded version ranges make that per version: a version
 * the anchor names whose mapping row is gone is damage too, and deleting a row a bot added buys nothing.
 *
 * WHAT IS AND IS NOT A FAULT. The record's answer for an artifact is `{listed}`, or `{fault}` when nothing
 * can be proven (the file is missing, unreadable, unsafe or over its cap, the entry does not parse or its
 * MAC fails). Only an explicit "pre-era" marker hands the decision back to crow.db — the suite's scratch
 * home, marked exactly as it is for the bot definition, job and schedule eras; an ABSENT marker, `failed`,
 * `converting` (a boot that began the record writes and has not finished) and an unreadable one all mean
 * the record decides (rev 3, `artifact-trust.js` `hostRecordDecides`). In a pre-era home this module answers `pre-era` and each caller keeps its own previous rule, #366's
 * `reportsHalfPresent` included: that heuristic exists only to tell "this install has a reports half" from
 * "never had one", which is exactly the question an era without anchors cannot answer any other way.
 *
 * A FAULT IS DAMAGED FOR EVERY ARTIFACT (lane B, MED A — rev 4). It used to be refused only for an
 * artifact crow.db still called a report's (any `report_versions` row, or a `reports.artifact_id` claim),
 * and "ordinary" for everything else, so a lost or over-cap record cost hole 1's direction (tainted, not
 * refused). That is the wrong way for the ANCHOR: deleting that evidence IS the attack, and the evidence
 * is exactly what a bot can delete, so a record fault cannot be judged per artifact at all. Post-era a
 * fault therefore answers DAMAGED for every artifact — publish hard-refuses, `getPublication` withholds,
 * and a non-owner read gets nothing — and ONE operator line per process per fault kind says so, naming the
 * file and never an artifact id. Owner reads never ask this module (`layer-privacy.js` asks it only for a
 * non-owner), so an owner keeps reading their own artifacts while the record is broken. An UNINSTALLED
 * seam is still `unavailable` (a process that never held the record is not the judgement's owner), and a
 * pre-era home is still `pre-era`.
 *
 * NOTHING HERE WRITES ANYTHING and nothing here holds a key: the anchor is read through the import-free
 * seam (`servers/shared/artifact-trust-seam.js`), so this module is safe on the Artifacts bundle's
 * load path (a bot's stdio child holds no record and answers `{fault: "uninstalled"}`, which its callers
 * already treat as "cannot judge a report artifact").
 */
import { artifactTrustRecordPath, hostRecordDecides } from "./artifact-trust.js";
import { reportAnchorOf } from "./artifact-trust-seam.js";

/** The verdicts `reportArtifactAnchor` answers with. */
export const ANCHOR_REPORT = "report";
export const ANCHOR_DAMAGED = "damaged";
export const ANCHOR_ORDINARY = "ordinary";
export const ANCHOR_UNLISTED = "unlisted";
export const ANCHOR_PRE_ERA = "pre-era";
/**
 * This PROCESS holds no host record (a bot's stdio child, a bundle's own harness). Nothing about the
 * artifact can be proven here, and that is not damage: the process already fails closed for a report
 * artifact through its own rule (`private-release-seam.js`'s installed check, `reportsHalfPresent` in a
 * pre-era home), while the gateway — the one process that decides a publish, a publication and a bot's
 * grant, and which installs the record before it listens — always has the anchor. Callers treat this
 * exactly like `pre-era`: their own previous rule. `uninstalled` is the seam's word for it.
 */
export const ANCHOR_UNAVAILABLE = "unavailable";

function text(value) {
  if (value == null) return "";
  return typeof value === "string" ? value : String(value);
}

/** The fault kinds this process has already complained about: ONE operator line each (a read happens on
 *  every artifact read, and a broken record must not flood the log). A courtesy line only — it decides
 *  nothing. */
const reportedFaults = new Set();

/** Test seam: forget the once-per-process fault lines. */
export function forgetReportAnchorFaultWarnings() { reportedFaults.clear(); }

/**
 * ONE operator line per process per fault kind (lane B, MED A): an unusable record is an OPERATOR problem
 * (restore the file), not a dashboard string, so it goes to the log with the file's path and never an
 * artifact id. Never throws.
 */
function reportRecordFault(fault) {
  const kind = text(fault) || "fault";
  if (reportedFaults.has(kind)) return;
  reportedFaults.add(kind);
  try {
    console.error(`[artifact-trust] the artifact trust record (${artifactTrustRecordPath()}) cannot be used (${kind}): publishing and non-owner artifact reads are refused until it is readable again`);
  } catch { /* a logging failure never changes the answer */ }
}

function isMissingTable(err) {
  return /no such table/i.test(String(err == null ? "" : (err.message ?? err)));
}

/**
 * One evidence read: `{rows}`, `{rows: [], missing: true}` for a table that is not there, `{rows: [],
 * error: true}` for any other fault (which a caller refuses on: a table nothing can read is never
 * "ordinary").
 */
async function read(db, sql, args) {
  try {
    const result = await db.execute({ sql, args });
    return { rows: Array.isArray(result?.rows) ? result.rows : [] };
  } catch (err) {
    return isMissingTable(err) ? { rows: [], missing: true } : { rows: [], error: true };
  }
}

/** The artifact's mapping rows (`report_versions`): one question each, never an answer. */
async function mappingRows(db, artifactId) {
  return read(db,
    "SELECT report_id, run_id, n FROM report_versions WHERE artifact_id = ?", [text(artifactId)]);
}

/** Does any report still claim this artifact as its own primary one (`reports.artifact_id`)? */
async function claimedByReport(db, artifactId) {
  return read(db, "SELECT id FROM reports WHERE artifact_id = ? LIMIT 1", [text(artifactId)]);
}

/** The versions a listed anchor names, as numbers (its range list, expanded only for the checks). */
function anchoredVersions(anchor) {
  const out = [];
  for (const entry of Array.isArray(anchor?.ranges) ? anchor.ranges : []) {
    const from = Number(entry?.[0]);
    const to = Number(entry?.[1]);
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || to < from) continue;
    // A range is at most 2^40 wide in principle; expand only what a real artifact can hold in rows, and
    // answer "damaged" for anything past that (a mapping-row table that cannot have that many rows is
    // itself the damage).
    if (to - from > 1_000_000) return null;
    for (let n = from; n <= to; n += 1) out.push(n);
  }
  return out;
}

/**
 * THE ONE DECISION. Never throws.
 *
 * @param {object} db a libsql-shaped client
 * @param {string} artifactId
 * @returns {Promise<{decision: string, reportIds?: string[], versions?: (n: *) => boolean,
 *   reason?: string}>}
 *   `report`    — the host anchor names it: a report's, whatever crow.db says. `reportIds` are the reports
 *                 the anchor names; `versions(n)` answers whether that version was anchored to a run.
 *   `damaged`   — it is (or the DB still says it is) a report's, and its evidence is gone: the anchor is
 *                 listed with no mapping rows, or with a mapping row missing for an anchored version; or
 *                 a reports table cannot be read at all; or — post-era — the RECORD ITSELF cannot be used
 *                 (`{fault}`: missing, unreadable, over cap, a bad MAC), which answers `damaged` for
 *                 EVERY artifact, anchored or not, because deleting crow.db's evidence is the attack.
 *                 Every caller REFUSES on it.
 *   `ordinary`  — the record is readable and neither it nor the DB names this artifact a report's: an
 *                 ordinary artifact, with no report judgement to make.
 *   `unlisted`  — the record is readable and holds no anchor, but the DB still carries mapping rows or a
 *                 claim: the row-driven judgement runs exactly as it did before, on seals that verify.
 *   `pre-era`   — this home predates the record: each caller keeps its own previous rule.
 *   `unavailable` — this process holds no host record at all (see `ANCHOR_UNAVAILABLE`): the same
 *                 "keep your own rule" answer, because a process that never installed the record is not
 *                 the judgement's owner and its callers already fail closed for report artifacts.
 */
export async function reportArtifactAnchor(db, artifactId) {
  const id = text(artifactId);
  if (!id) return { decision: ANCHOR_ORDINARY };
  try {
    // ONLY an explicit "pre-era" home lets crow.db decide. "converting" — the boot converter's
    // in-progress mark — is NOT pre-era: the host record decides there exactly as it does for
    // "converted", "failed", an absent or an unreadable marker, so a converting home whose records
    // cannot prove the artifact refuses a report artifact the DB still claims (`ANCHOR_DAMAGED` below).
    if (!hostRecordDecides()) return { decision: ANCHOR_PRE_ERA };
    const anchor = reportAnchorOf(id);
    if (anchor && anchor.fault === "uninstalled") return { decision: ANCHOR_UNAVAILABLE };
    const rows = await mappingRows(db, id);
    if (anchor && anchor.listed === true) {
      const reportIds = Array.isArray(anchor.reportIds) ? [...anchor.reportIds] : [];
      // LISTED: the artifact is a report's, so the rows are what must account for it — never the other
      // way round. No row at all means the artifact's mapping rows were deleted (or its first batch
      // never committed, which is only stricter).
      if (rows.error) return { decision: ANCHOR_DAMAGED, reportIds, reason: "rows_unreadable" };
      if (rows.missing) return { decision: ANCHOR_DAMAGED, reportIds, reason: "rows_table_gone" };
      if (!rows.rows.length) return { decision: ANCHOR_DAMAGED, reportIds, reason: "no_rows" };
      const have = new Set(rows.rows.map((row) => Number(row.n)));
      const anchored = anchoredVersions(anchor);
      if (!anchored) return { decision: ANCHOR_DAMAGED, reportIds, reason: "version_range" };
      for (const n of anchored) {
        if (!have.has(n)) return { decision: ANCHOR_DAMAGED, reportIds, reason: "version_row_gone" };
      }
      return {
        decision: ANCHOR_REPORT,
        reportIds,
        versions: typeof anchor.versions === "function" ? anchor.versions : () => false,
      };
    }
    // NOT LISTED (or nothing can be proven). Does the DB still say this artifact is a report's?
    // A RECORD FAULT IS NEVER ORDINARY (lane B, MED A — rev 4): post-era the record is the only positive
    // proof there is, and the rows that could still say "this one is a report's" are rows a bot can
    // DELETE. So a fault cannot be judged per artifact: EVERY artifact reads DAMAGED while the record
    // cannot be used (a lost record then refuses publishes and non-owner reads, which is hole 1's
    // fail-closed direction), and the operator hears it ONCE per fault kind with the file to restore.
    // Asked before any evidence read, because no evidence read could change this answer.
    if (anchor && typeof anchor.fault === "string") {
      reportRecordFault(anchor.fault);
      return { decision: ANCHOR_DAMAGED, reason: `record_${anchor.fault}` };
    }
    // The claim is asked only when there are no mapping rows (one query saved, and the same order the
    // bundle's own membership read uses).
    const claim = rows.rows.length ? { rows: [] } : await claimedByReport(db, id);
    const evidence = rows.rows.length > 0 || claim.rows.length > 0;
    if (claim.error || rows.error) return { decision: ANCHOR_DAMAGED, reason: "table_unavailable" };
    if (evidence) return { decision: ANCHOR_UNLISTED };
    return { decision: ANCHOR_ORDINARY };
  } catch {
    // Nothing could be judged at all: refuse rather than call an artifact ordinary on a fault.
    return { decision: ANCHOR_DAMAGED, reason: "judgement_failed" };
  }
}

export default reportArtifactAnchor;