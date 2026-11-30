/**
 * The run's mail seal: what a later "Send to the rest" may mail for one run, under a key no bot holds.
 *
 * WHY. A resend (`delivery.js` `deliverPending`) builds its mail from stored rows: the document from
 * `artifact_versions.source_json`, the clickable links from `report_versions.allowed_links_json`, the
 * subject from `reports.title` and the honest line from `report_runs.status` / `error_text`. A contained
 * bot has crow.db read-write, so without a seal it could rewrite any of those and the owner's tap would
 * mail the bot's text and links to the approved recipients from the owner's own account. The recipient
 * and live seals (`seal.js`) say WHO may be mailed and WHAT the report was approved to do; this seal says
 * WHAT THIS RUN SAID.
 *
 * THE MECHANISM. Right before its own delivery, the run engine (`run.js`, gateway process only) signs one
 * record per run with a keyed MAC under `<CROW_HOME>/secrets/token-hmac.key`, family `report:mail`
 * (`servers/shared/token-mac.js` `macToken`): an `h1.` value over the canonical JSON of the report id,
 * the run id, the run's trigger and requester, the title the run started with, its final status, its
 * error text and late flag, the artifact version it wrote (`artifactId`, `n`), the sha256 of that
 * version's markdown and the sha256 of the exact `allowed_links_json` text the bridge stored. The record
 * lives in `report_state` under the RESERVED prefix `mail_seal:` (`artifact-bridge.js`
 * `RESERVED_STATE_PREFIXES`, so no recipe block may write it; a direct SQL writer can, but cannot make
 * a MAC verify). The report id and run id are inside the MAC, so a record copied to another run or
 * report never verifies.
 *
 * WHAT A RESEND USES. `verifyRunMail` answers the SEALED title, status, error text and late flag (a
 * report the owner renamed since still resends under the title its recipients already saw), and the
 * document and links read from the sealed version only after their digests match. A version row a bot
 * added for the run is never read: the sealed `(artifactId, n)` is. Any mismatch, a missing record (a
 * run from before this seal existed) or a key that cannot be loaded is a refusal: nothing is mailed.
 *
 * The first delivery does not need it: `run.js` hands `deliver` the run's own in-memory result, so the
 * mail a run sends never reads these rows back.
 *
 * HOST-ONLY. This module holds the MAC key through token-mac; no bot-reachable file may import it
 * (`tests/bot-seed-import-guard.test.js`).
 */
import { createHash } from "node:crypto";
import { macToken, verifyMacValue } from "../../shared/token-mac.js";
import { ensureReportLinkKey } from "./link-token.js";
import { canonicalJson } from "./recipe-hash.js";

/** The token-mac family (MAC domain) of a run's mail seal. */
export const REPORT_MAIL_FAMILY = "report:mail";

/** The reserved `report_state` key prefix a run's mail seal lives under. */
export const MAIL_SEAL_PREFIX = "mail_seal:";

/** The record's own version, inside the MAC. */
export const MAIL_SEAL_VERSION = 1;

/** The fixed reason a resend row is settled with when the seal does not verify. */
export const MAIL_SEAL_REFUSED = "content_unverified";

/** The `report_state` key one run's seal lives under. */
export function mailSealKey(runId) {
  return MAIL_SEAL_PREFIX + String(runId);
}

function text(value) {
  if (value == null) return "";
  return typeof value === "string" ? value : String(value);
}

function sha256Hex(value) {
  return createHash("sha256").update(String(value), "utf8").digest("hex");
}

/** The sealed fields, in one shape, from whatever the caller handed in. */
function fieldsOf(input) {
  const n = Number(input.n);
  const hasVersion = Number.isInteger(n) && n > 0 && text(input.artifactId) !== "";
  return {
    v: MAIL_SEAL_VERSION,
    reportId: text(input.reportId),
    runId: text(input.runId),
    trigger: text(input.trigger),
    requestedBy: text(input.requestedBy),
    title: text(input.title),
    status: text(input.status),
    errorText: text(input.errorText),
    late: input.late === true || Number(input.late) === 1 ? 1 : 0,
    artifactId: hasVersion ? text(input.artifactId) : null,
    n: hasVersion ? n : null,
    docSha256: typeof input.docSha256 === "string" ? input.docSha256 : null,
    linksSha256: typeof input.linksSha256 === "string" ? input.linksSha256 : null,
  };
}

/**
 * Sign and store one run's mail seal. Never throws: a seal that cannot be made (a lost key, a write the
 * database refused) leaves the run unsealed, which only means a later resend of it is refused. The run's
 * own delivery does not depend on it.
 *
 * `markdown` and `allowedLinksJson` are exactly what the bridge wrote for this run's version (the
 * document's markdown, and the `allowed_links_json` text). A version given without them is sealed with
 * null digests, which a resend refuses.
 *
 * @param {object} db
 * @param {{reportId: string, runId: string, trigger: string, requestedBy: string, title: string,
 *   status: string, errorText?: string|null, late?: number|boolean, artifactId?: string|null,
 *   n?: number|null, markdown?: string|null, allowedLinksJson?: string|null, now?: number}} input
 * @returns {Promise<boolean>} whether a seal was stored
 */
export async function sealRunMail(db, input = {}) {
  try {
    const fields = fieldsOf({
      ...input,
      docSha256: typeof input.markdown === "string" ? sha256Hex(input.markdown) : null,
      linksSha256: typeof input.allowedLinksJson === "string" ? sha256Hex(input.allowedLinksJson) : null,
    });
    if (!fields.reportId || !fields.runId) return false;
    await ensureReportLinkKey(db);
    const mac = macToken(REPORT_MAIL_FAMILY, canonicalJson(fields));
    const at = Number.isFinite(Number(input.now)) ? Number(input.now) : Date.now();
    await db.execute({
      sql: `INSERT INTO report_state (report_id, key, value_json, updated_at) VALUES (?, ?, ?, ?)
            ON CONFLICT(report_id, key) DO UPDATE SET value_json = excluded.value_json,
              updated_at = excluded.updated_at`,
      args: [fields.reportId, mailSealKey(fields.runId), canonicalJson({ ...fields, mac }), at],
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * The verified content one run may be resent with, or a refusal.
 *
 * @param {object} db
 * @param {{reportId: string, runId: string, run: object}} input `run` is the run row as `getRun` maps it
 * @returns {Promise<{ok: true, title: string, status: string, errorText: string, late: number,
 *   artifactId: string|null, pinned: number|null, document: {markdown: string}|null,
 *   allowedLinks: string[]} | {ok: false, reason: string}>}
 */
export async function verifyRunMail(db, { reportId, runId, run } = {}) {
  const refuse = (reason) => ({ ok: false, reason });
  try {
    const { rows } = await db.execute({
      sql: "SELECT value_json FROM report_state WHERE report_id = ? AND key = ?",
      args: [text(reportId), mailSealKey(runId)],
    });
    if (!rows[0]) return refuse("unsealed");
    const record = JSON.parse(text(rows[0].value_json));
    if (record == null || typeof record !== "object" || Array.isArray(record)) return refuse("unsealed");
    const fields = fieldsOf(record);
    // The ids the caller asked about are what is checked, never the ones the record names.
    if (fields.reportId !== text(reportId) || fields.runId !== text(runId)) return refuse("seal_mismatch");
    if (record.v !== MAIL_SEAL_VERSION) return refuse("seal_mismatch");
    const verdict = verifyMacValue(REPORT_MAIL_FAMILY, canonicalJson(fields), record.mac);
    if (!verdict.ok) return refuse("seal_mismatch");

    // The run row the send door reads must still say what was sealed: who asked and why.
    const trigger = text(run == null ? "" : run.trigger);
    const requestedBy = text(run == null ? "" : (run.requestedBy ?? run.requested_by));
    if (trigger !== fields.trigger || requestedBy !== fields.requestedBy) return refuse("run_changed");

    let document = null;
    let allowedLinks = [];
    if (fields.n != null) {
      if (fields.docSha256 == null || fields.linksSha256 == null) return refuse("version_unsealed");
      const mapped = (await db.execute({
        sql: `SELECT allowed_links_json FROM report_versions
               WHERE artifact_id = ? AND n = ? AND report_id = ? AND "trigger" <> 'preview'`,
        args: [fields.artifactId, fields.n, fields.reportId],
      })).rows[0];
      if (!mapped) return refuse("version_changed");
      const linksText = text(mapped.allowed_links_json);
      if (sha256Hex(linksText) !== fields.linksSha256) return refuse("links_changed");
      const parsedLinks = JSON.parse(linksText || "[]");
      if (!Array.isArray(parsedLinks)) return refuse("links_changed");
      allowedLinks = parsedLinks.filter((url) => typeof url === "string");
      const stored = (await db.execute({
        sql: "SELECT source_json FROM artifact_versions WHERE artifact_id = ? AND n = ?",
        args: [fields.artifactId, fields.n],
      })).rows[0];
      const source = stored == null ? null : JSON.parse(text(stored.source_json) || "null");
      const markdown = source != null && typeof source === "object" && typeof source.markdown === "string"
        ? source.markdown
        : null;
      if (markdown == null || sha256Hex(markdown) !== fields.docSha256) return refuse("document_changed");
      document = { markdown };
    }
    return {
      ok: true,
      title: fields.title,
      status: fields.status,
      errorText: fields.errorText,
      late: fields.late,
      artifactId: fields.artifactId,
      pinned: fields.n,
      document,
      allowedLinks,
    };
  } catch {
    return refuse("unreadable");
  }
}
