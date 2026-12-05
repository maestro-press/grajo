/**
 * Test helpers for reports harnesses that FABRICATE their runs (rows inserted by hand instead of a run
 * through the engine). The run engine signs each run's mail seal right before its own delivery
 * (servers/gateway/reports/mail-seal.js), and the send door, a resend, a link mint and the public page
 * all refuse a run with no seal that verifies. These helpers write that seal from the rows the test
 * itself wrote, the way the engine would have at the time, and record the owner's "Send to the rest"
 * tap for `pending` rows a test inserted directly.
 *
 * `sealRunFromRows` is only for a test that set up a run's rows itself: it seals whatever those rows say,
 * so it must be called BEFORE any tamper the test means to check.
 */
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { recordSendToRest, sealRunMail } from "../../servers/gateway/reports/mail-seal.js";

const text = (v) => (v == null ? "" : String(v));

async function rowsOf(db, sql, args = []) {
  return (await db.execute({ sql, args })).rows;
}

/**
 * Seal one fabricated run from its rows: the run's trigger, requester, status, error text and late flag,
 * the report's title, delivery mode and default tier, and the newest non-preview version mapped to the
 * run (its markdown, its files manifest and its allowed links). Returns whether the seal was written.
 *
 * @param {object} db
 * @param {string} runId
 * @param {{now?: number, overrides?: object}} [opts]
 */
export async function sealRunFromRows(db, runId, { now = Date.now(), overrides = {} } = {}) {
  const [run] = await rowsOf(db, `SELECT report_id, "trigger", requested_by, status, error_text, late
                                   FROM report_runs WHERE id = ?`, [runId]);
  if (!run) throw new Error(`sealRunFromRows: no run ${runId}`);
  const [report] = await rowsOf(db, "SELECT title, project_id, delivery_mode, comment_tier_default FROM reports WHERE id = ?",
    [run.report_id]);
  const [version] = await rowsOf(db, `SELECT artifact_id, n, allowed_links_json FROM report_versions
                                       WHERE run_id = ? AND "trigger" <> 'preview' ORDER BY n DESC LIMIT 1`, [runId]);
  let markdown = null;
  let filesJson = null;
  if (version) {
    const [stored] = await rowsOf(db, "SELECT source_json, files_json FROM artifact_versions WHERE artifact_id = ? AND n = ?",
      [version.artifact_id, version.n]);
    if (stored) {
      const source = JSON.parse(text(stored.source_json) || "null");
      markdown = source != null && typeof source.markdown === "string" ? source.markdown : null;
      filesJson = text(stored.files_json);
    }
  }
  return sealRunMail(db, {
    reportId: text(run.report_id),
    runId,
    trigger: text(run.trigger),
    requestedBy: text(run.requested_by),
    title: text(report?.title),
    projectId: report?.project_id ?? null,
    deliveryMode: text(report?.delivery_mode),
    commentTierDefault: text(report?.comment_tier_default),
    status: text(run.status),
    errorText: run.error_text,
    late: run.late,
    artifactId: version ? text(version.artifact_id) : null,
    n: version ? Number(version.n) : null,
    markdown,
    filesJson,
    allowedLinksJson: version ? text(version.allowed_links_json) : null,
    now,
    ...overrides,
  });
}

/** Seal every fabricated non-preview run of the database (a harness that built several). */
export async function sealAllRuns(db, opts = {}) {
  const runs = await rowsOf(db, `SELECT id FROM report_runs WHERE "trigger" <> 'preview'`);
  for (const { id } of runs) await sealRunFromRows(db, text(id), opts);
}

/**
 * Record the owner's "Send to the rest" tap for the `pending` rows a test inserted directly (the owner's
 * own `createSendToRest` records it itself), each bound to the row's recipient and attempt as they are
 * now. With `rowIds` omitted, every `pending` row of the run.
 */
export async function tapPendingRows(db, runId, { rowIds = null, now = Date.now() } = {}) {
  const pending = await rowsOf(db,
    "SELECT id, report_id, recipient_id, attempt FROM report_sends WHERE run_id = ? AND status = 'pending'", [runId]);
  const wanted = rowIds == null ? null : new Set(rowIds.map(text));
  const rows = pending.filter((r) => wanted == null || wanted.has(text(r.id)));
  if (!rows.length) return;
  await recordSendToRest(db, {
    reportId: text(rows[0].report_id),
    runId,
    rows: rows.map((r) => ({ id: text(r.id), recipientId: text(r.recipient_id), attempt: Number(r.attempt) })),
    now,
  });
}

/**
 * Write (value given) or remove (null) the owner's public report origin file in `<CROW_HOME>/secrets`,
 * the way `scripts/cli/reports-public-origin.mjs set` writes it.
 */
export function setOwnerPublicOrigin(value, { home = process.env.CROW_HOME } = {}) {
  const dir = join(home, "secrets");
  const path = join(dir, "reports-public-origin.json");
  if (value == null) {
    rmSync(path, { force: true });
    return;
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  rmSync(path, { force: true });
  writeFileSync(path, JSON.stringify({ origin: value }), { mode: 0o600 });
  chmodSync(path, 0o600);
}
