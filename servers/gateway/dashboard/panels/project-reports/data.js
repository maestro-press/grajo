/**
 * The reads behind a project's Reports list and one report's page (Crow Recurring Reports, task 9b).
 *
 * READ ONLY. Nothing here writes a row, starts a run or sends anything: the page's buttons call the
 * owner API (routes/reports-api.js) and come back with a fresh page.
 *
 * WHAT THE PATH PROVES, and nothing else: the slug must be a live project of this instance, and a
 * report id must be one of THAT project's reports (`reports.project_id`). Anything else answers null
 * and the panel renders the project's missing page, so an id from another project is never readable
 * through this path.
 *
 * THE VIEWER KIND DECIDES WHAT IS READ AT ALL. `viewer: "owner"` is this machine's own password sign-in
 * (the panel's viewerOf), and it reads everything the page draws — including the report CARD's own view
 * (reports/card-view.js), which is where the page's pending section comes from: the same answer the Perch
 * card is drawn from, built with the same approvals deps the `GET /dashboard/api/reports/:id/card` route
 * passes, so the page and the card can never disagree about what is waiting. `viewer: "member"` is a
 * reader: the reduced shape, which holds the report's name, its status, its next run and its run history
 * (time, result word, trigger label, version number) and nothing else, and no card is read for it. No pause reason, no run error text, no sender
 * account, no recipient address or count, no step or host list, no recipe settings sits in that answer,
 * because the data must not leave the server for a reader the owner did not allow to see it. A refused
 * request (a peer sign-in, a signed peer call) never reaches this module at all.
 *
 * TIMES are epoch ms in every row here. A next run is formatted in the SCHEDULE's own zone (the zone the
 * cron is read in), with the zone's name beside it, so the time the page shows is the time the report
 * actually runs at. A run's time is formatted in the same zone when the report has one, and in this
 * machine's zone otherwise.
 *
 * A RUN'S ERROR TEXT is re-redacted here, against this instance's secret values, exactly as the run view
 * does (report-run/data.js): a stored row is written redacted, and a page redacts it again because it
 * shows it.
 *
 * A VERSION is found through `report_versions` (run id + report id), never through the report's artifact:
 * a preview's version lives in the report's separate preview artifact. The artifact tables belong to the
 * Artifacts extension, which may not be installed, and retention may have pruned a version: a row that is
 * gone makes the version "expired" (readable, but no document), and a table that cannot be read at all
 * leaves its state unknown rather than calling a version expired.
 *
 * THE BUILDER (owner only) is read here too: the head recipe as stored, the live revision's recipe when the
 * seal verifies (the pending-change review's "start from the last approved version"), the diff against the
 * sealed revision with the digest the owner's save gate wants back, and the column names the field inputs
 * offer. `reports/recipe-diff.js` computes that diff for both this page and the save gate, so the two can
 * never disagree. A recipe carrying a settings value this page must never render (a key no form describes
 * whose name says it holds a secret) answers NO builder: the page keeps its read-only recipe list, which
 * drops exactly those keys.
 */
import { ACTIVE_PROJECT_WHERE } from "../../../../shared/shell-items.js";
import { getSecretValues } from "../../../../shared/secret-values.js";
import { redactSecrets } from "../../../../shared/redact-secrets.js";
import { cronNext, zoneFor } from "../../../../shared/schedule-core.js";
import { instanceZone } from "../../../../shared/schedule-store.js";
import { isLive, listRecipients, DEFAULT_COMMENT_WINDOW_RUNS } from "../../../reports/approvals.js";
import { buildApprovalsDeps } from "../../../reports/approvals-deps.js";
import { blockSchema, formBlocks, advancedOnlyBlocks } from "../../../reports/block-schema.js";
import { buildReportCardView } from "../../../reports/card-view.js";
import { recipeDiffOf, revisionOf } from "../../../reports/recipe-diff.js";
import { listRuns } from "../../../reports/run.js";
import { listSends } from "../../../reports/send-log.js";
import { listHosts, listStepsForPage } from "../../../reports/steps.js";
import { getReport, listReports } from "../../../reports/store.js";
import { listSendReadyAccounts } from "../../../reports/sender-ready.js";
import { getAccount } from "../../../mail/store/accounts.js";

/** How many runs a report page shows. */
export const HISTORY_LIMIT = 30;

/** How many rows of the send log one page reads (the log's own list cap). */
const SENDS_LIMIT = 200;

/** How long one settings value may be on the page. */
const VALUE_MAX = 120;

/** A settings key whose NAME says it carries a secret is not rendered at all. */
const SECRET_KEY_RE = /secret|token|password|key/i;

function text(value) {
  if (value == null) return "";
  return typeof value === "string" ? value : String(value);
}

/** This instance's secret values, or none: a page must render even if the list cannot be read. */
function secretValues() {
  try {
    const values = getSecretValues();
    return Array.isArray(values) ? values : [];
  } catch {
    return [];
  }
}

/** The live project the slug names, or null. Never throws. */
export async function liveProject(db, slug) {
  if (typeof slug !== "string" || !slug) return null;
  try {
    const { rows } = await db.execute({
      sql: `SELECT id, slug, name FROM project_spaces WHERE slug = ? AND ${ACTIVE_PROJECT_WHERE}`,
      args: [slug],
    });
    const row = rows[0];
    return row
      ? { id: Number(row.id), slug: String(row.slug), name: String(row.name || row.slug) }
      : null;
  } catch {
    return null;
  }
}

/* --------------------------------------------------------------------------- times */

/**
 * One moment as the page reads it: the date and the time, and the zone's name. A zone the runtime does
 * not know falls back to this machine's zone rather than failing the page.
 *
 * @param {number|null} ms epoch ms, or null
 * @param {string} lang
 * @param {string|null} tz an IANA zone name from the report's schedule row
 * @returns {string|null}
 */
export function whenText(ms, lang, tz = null) {
  const at = Number(ms);
  if (!Number.isFinite(at)) return null;
  const locale = lang === "es" ? "es" : "en";
  const options = {
    year: "numeric", month: "short", day: "numeric",
    hour: "numeric", minute: "2-digit", timeZoneName: "short",
  };
  try {
    return new Intl.DateTimeFormat(locale, tz ? { ...options, timeZone: tz } : options).format(new Date(at));
  } catch {
    try {
      return new Intl.DateTimeFormat(locale, options).format(new Date(at));
    } catch {
      return null;
    }
  }
}

/* --------------------------------------------------------------------- the schedule */

/** One report's own `schedules` row, or null. A pointer that names no row, or another schedule's
 *  row, is no schedule of this report. Never throws. */
async function scheduleRow(db, report) {
  const id = Number(report?.schedule_id);
  if (!Number.isInteger(id) || id <= 0) return null;
  try {
    const { rows } = await db.execute({
      sql: "SELECT id, task, cron_expression, tz, enabled, next_run FROM schedules WHERE id = ?",
      args: [id],
    });
    const row = rows[0];
    if (!row) return null;
    if (text(row.task) !== `report:${report.id}`) return null;
    return row;
  } catch {
    return null;
  }
}

/**
 * The report's schedule as a page reads it: the cron and the zone, the next run's text when the row is on,
 * the report is approved to run (`running`: live AND its seal verifies) and that window is still ahead
 * of the clock this page reads against, and the next THREE runs the cron itself stands for.
 *
 * An off row, a report whose approval does not verify, or one whose stored window has already passed, has
 * no next run to name. The three runs are read from the CRON and not from the row's window, so a paused
 * report still says when it would run, and they are the same walk `nextRuns` in schedule-catalog.js makes
 * (cronNext over the row's own zone).
 */
function scheduleView(row, { lang, now, running = false, zone = null }) {
  if (!row) return null;
  const cron = text(row.cron_expression);
  const tz = text(row.tz) || null;
  const at = Date.parse(text(row.next_run));
  const enabled = Number(row.enabled) === 1;
  const nextRunAt = Number.isFinite(at) ? at : null;
  const nextRunText = running && enabled && nextRunAt !== null && nextRunAt > now
    ? whenText(nextRunAt, lang, tz)
    : null;
  return { cron, tz, enabled, nextRunAt, nextRunText, nextRuns: nextRunsOf(cron, tz, zone, lang, now) };
}

/** The next `count` occurrences of `cron` in its own zone (the instance zone when the row has none). */
function nextRunsOf(cron, tz, zone, lang, now, count = 3) {
  if (!cron) return [];
  const at = zoneFor(tz, zone);
  const out = [];
  let from = now;
  for (let i = 0; i < count; i++) {
    const next = cronNext(cron, at, from);
    if (next === null) break;
    out.push({ at: next, iso: new Date(next).toISOString(), text: whenText(next, lang, at) });
    from = next;
  }
  return out;
}

/** The instance's own zone (what a schedule with no zone of its own runs in), or null when unreadable. */
async function instanceZoneOf(db) {
  try {
    return await instanceZone(db);
  } catch {
    return null;
  }
}

/* ----------------------------------------------------------------------- versions */

/**
 * The artifact version one run wrote, as a history row reads it. The owner reads it whole: `state` is
 * "ok" (the version row is there, so the run view can show it), "expired" (a report_versions row exists
 * but the artifact version is gone: retention pruned it, and a hold would have kept it) or "unknown" (the
 * artifact tables cannot be read at all, so nothing is claimed either way), and `href` is the run view's
 * path. A READER gets the number alone: no link, and no word about whether the document is still there.
 *
 * @param {object} db
 * @param {{slug: string}} project
 * @param {string} reportId
 * @param {string} runId
 * @param {"owner"|"member"} viewer
 * @returns {Promise<null|{n: number, state?: "ok"|"expired"|"unknown", href?: string|null}>}
 */
async function versionOf(db, project, reportId, runId, viewer = "member") {
  let mapped;
  try {
    const { rows } = await db.execute({
      sql: "SELECT artifact_id, n FROM report_versions WHERE run_id = ? AND report_id = ? LIMIT 1",
      args: [runId, reportId],
    });
    mapped = rows[0] ?? null;
  } catch {
    return null;
  }
  if (!mapped) return null;
  const n = Number(mapped.n);
  if (!Number.isInteger(n)) return null;
  if (viewer !== "owner") return { n };
  const artifactId = text(mapped.artifact_id);
  let state = "unknown";
  try {
    const { rows } = await db.execute({
      sql: "SELECT 1 FROM artifact_versions WHERE artifact_id = ? AND n = ?",
      args: [artifactId, n],
    });
    state = rows.length ? "ok" : "expired";
  } catch {
    state = "unknown";
  }
  const href = state === "ok"
    ? `/dashboard/project/${encodeURIComponent(project.slug)}/reports/${encodeURIComponent(reportId)}/runs/${encodeURIComponent(runId)}`
    : null;
  return { n, state, href };
}

/* -------------------------------------------------------------------------- runs */

/** One line of error text: redacted, whitespace collapsed, or null when there is none. */
function errorLine(run, secrets) {
  const flat = redactSecrets(text(run == null ? "" : run.errorText), secrets).replace(/\s+/g, " ").trim();
  return flat || null;
}

/** The send log grouped by run: how many of its sends went, are unknown, failed or are still waiting. */
function countsByRun(sends) {
  const byRun = new Map();
  for (const send of sends) {
    const runId = text(send.runId);
    if (!runId) continue;
    let counts = byRun.get(runId);
    if (!counts) {
      counts = { sent: 0, unknown: 0, failed: 0, pending: 0 };
      byRun.set(runId, counts);
    }
    if (send.status === "sent") counts.sent += 1;
    else if (send.status === "unknown") counts.unknown += 1;
    else if (send.status === "failed" || send.status === "refused") counts.failed += 1;
    else counts.pending += 1;
  }
  return byRun;
}

/**
 * One report's runs as its history reads them, newest first. A reader's row carries the time, the result
 * word and the trigger label (and the version's number): no error text (listRuns reads it, and this row
 * does not return it, because it names the owner's sources), no
 * send counts, no link into the run view, and not even the run's own id.
 */
async function historyOf(db, { project, report, viewer, lang, tz }) {
  const owner = viewer === "owner";
  const runs = await listRuns(db, report.id, { limit: HISTORY_LIMIT });
  const secrets = owner ? secretValues() : [];
  let counts = new Map();
  if (owner) {
    try {
      counts = countsByRun(await listSends(db, { reportId: report.id, limit: SENDS_LIMIT }));
    } catch {
      counts = new Map();
    }
  }
  const rows = [];
  for (const run of runs) {
    const version = await versionOf(db, project, report.id, run.id, viewer);
    const runTime = whenText(run.endedAt ?? run.startedAt ?? run.createdAt, lang, tz);
    if (!owner) {
      rows.push({
        trigger: text(run.trigger),
        status: text(run.status),
        late: Number(run.late) === 1,
        timeText: runTime,
        version,
      });
      continue;
    }
    rows.push({
      id: run.id,
      trigger: text(run.trigger),
      status: text(run.status),
      late: Number(run.late) === 1,
      startedAt: run.startedAt ?? null,
      endedAt: run.endedAt ?? null,
      timeText: runTime,
      errorText: errorLine(run, secrets),
      version,
      sends: counts.get(run.id) ?? null,
      // "Send to the rest" is the owner's, and only a run that finished and holds an unknown send has one.
      canSendRest: owner
        && ["ok", "empty", "failed"].includes(text(run.status))
        && (text(run.trigger) === "schedule" || (text(run.trigger) === "manual" && text(run.requestedBy) === "owner"))
        && (counts.get(run.id)?.unknown ?? 0) > 0,
    });
  }
  return rows;
}

/**
 * A usable preview for go-live: the newest run with trigger "preview", status "ok" OR "empty", and the
 * report's CURRENT head revision. A preview of an older revision approves nothing, so it is not one.
 *
 * `empty` is USABLE on purpose: it is exactly what `approveGoLive` accepts (a run with nothing new to
 * send), so the page and the go-live path agree on what a preview is. A failed preview is not usable and
 * says why instead (`previewFailureOf`).
 */
function previewOf(runs, report) {
  const head = Number(report.recipe_rev);
  for (const run of runs) {
    if (text(run.trigger) !== "preview") continue;
    const status = text(run.status);
    if (status !== "ok" && status !== "empty") continue;
    if (Number(run.recipeRev) !== head) continue;
    return { runId: run.id, status };
  }
  return null;
}

/**
 * The newest preview of the head revision that FAILED, as the page words it: a fixed reason code (the run
 * could not run at all, or a source could not be read) and the run's own redacted line.
 *
 * The code is derived from the run's block log, never from the error text: a source error is the one thing
 * the log records structurally (`sourceErrors`), and everything else is the run itself not finishing. The
 * text is redacted here exactly as a history row's is, because it names the owner's sources.
 */
function previewFailureOf(runs, report, secrets) {
  const head = Number(report.recipe_rev);
  for (const run of runs) {
    if (text(run.trigger) !== "preview") continue;
    if (Number(run.recipeRev) !== head) continue;
    if (text(run.status) !== "failed") continue;
    const errors = Array.isArray(run.blockLog && run.blockLog.sourceErrors) ? run.blockLog.sourceErrors : [];
    return { code: errors.length ? "sources" : "run_failed", text: errorLine(run, secrets) };
  }
  return null;
}

/* --------------------------------------------------------------- the pending change */

/**
 * One settings value as the report card prints it: a string as it is, a number or a boolean as its own
 * text, anything else as its JSON. NOTHING is shortened and no key is dropped: this is the settings the
 * owner's approval would put under the seal, so the page has to show all of it (the same flattening
 * `perch-hub/report-card.js` prints, `rcardValue`).
 */
function cardValue(value) {
  if (value == null) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  try {
    const json = JSON.stringify(value);
    return typeof json === "string" ? json : String(value);
  } catch {
    return String(value);
  }
}

/** One settings object as the card's `key: value` pairs, in the object's own key order. */
function cardSettingLines(settings) {
  if (settings == null || typeof settings !== "object" || Array.isArray(settings)) return [];
  return Object.keys(settings).map((key) => ({ key, value: cardValue(settings[key]) }));
}

/**
 * What is saved on a live or paused report and waiting for the owner's approval, read from the report
 * CARD's own view (reports/card-view.js) — the same answer the Perch card is drawn from, so the page
 * and the card can never disagree about what is waiting. Null when nothing is.
 *
 * WAITING IS TWO THINGS, and the card carries both: a saved recipe ahead of the sealed revision
 * (`report.recipeRev > report.liveRev` on a live or paused report that has a live revision), and a
 * source the card lists (`card.sources` holds only the head revision's source-shaped blocks whose
 * approval does not verify, each with its FULL head settings and the `settingsHash` an approval hands
 * back). A source too large for the card to carry is `truncated`: its settings are the card's marker,
 * not the block's, so the page shows the too-large line and offers no button.
 *
 * @param {object|null} card `buildReportCardView`'s answer, or null when it could not be read
 * @returns {null|{sources: object[], previewCurrent: boolean}} the page's pending section, or null
 */
function pendingOf(card) {
  if (card == null || typeof card !== "object") return null;
  const report = card.report != null && typeof card.report === "object" ? card.report : {};
  const status = text(report.status);
  const headRev = Number(report.recipeRev);
  const liveRev = report.liveRev == null ? null : Number(report.liveRev);
  const revisionAhead = (status === "live" || status === "paused")
    && Number.isInteger(liveRev) && liveRev > 0
    && Number.isInteger(headRev) && headRev > liveRev;
  const listed = Array.isArray(card.sources) ? card.sources : [];
  const sources = [];
  for (const source of listed) {
    if (source == null || typeof source !== "object") continue;
    const truncated = source.truncated === true;
    sources.push({
      blockId: text(source.blockId),
      type: text(source.type),
      settingsHash: source.settingsHash == null ? "" : text(source.settingsHash),
      truncated,
      settings: truncated ? [] : cardSettingLines(source.settings),
    });
  }
  if (!revisionAhead && sources.length === 0) return null;
  const preview = card.preview != null && typeof card.preview === "object" ? card.preview : null;
  return { sources, previewCurrent: preview != null && preview.current === true };
}

/**
 * The card view of one report, or null when it cannot be read. A page must render even when the card's
 * read fails: nothing is claimed as waiting then, which is the safe side to be wrong on.
 */
async function cardOf(db, deps, report) {
  try {
    return await buildReportCardView(db, deps, report);
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------------- the recipe */

/** One settings value as short text: a string as it is, anything else as its JSON, cut at VALUE_MAX. */
function shortValue(value) {
  let out;
  try {
    out = typeof value === "string" ? value : JSON.stringify(value);
  } catch {
    out = "";
  }
  const flat = text(out).replace(/\s+/g, " ").trim();
  return flat.length > VALUE_MAX ? `${flat.slice(0, VALUE_MAX)}…` : flat;
}

/**
 * A recipe read-only: every block's type, id and its settings as "key: value" pairs. A key whose NAME
 * says it carries a secret is dropped, and no value ever leaves with more than VALUE_MAX characters.
 */
export function recipeBlocks(report) {
  let recipe;
  try {
    recipe = JSON.parse(text(report.recipe_json));
  } catch {
    return [];
  }
  const blocks = recipe != null && Array.isArray(recipe.blocks) ? recipe.blocks : [];
  const out = [];
  for (const block of blocks) {
    if (block == null || typeof block !== "object") continue;
    const settings = block.settings != null && typeof block.settings === "object" && !Array.isArray(block.settings)
      ? block.settings
      : {};
    const pairs = [];
    for (const [key, value] of Object.entries(settings)) {
      if (SECRET_KEY_RE.test(key)) continue;
      pairs.push({ key, value: shortValue(value) });
    }
    out.push({ id: text(block.id), type: text(block.type), settings: pairs });
  }
  return out;
}

/* ------------------------------------------------------------------------- the builder */

/** The three groups the builder shows, in run order (`block-schema.js` GROUP_OF_KIND). */
export const BUILDER_GROUPS = Object.freeze(["data", "shape", "show"]);

/** How many column names the builder suggests (and how long one may be). */
const DATA_FIELD_MAX = 200;
const DATA_FIELD_CHARS = 200;

/**
 * The field schema every form block has, as the client needs it: group, `advancedOnly`, the block-level
 * `oneOf` when it has one, and the fields in their order. Both languages of a label ride along (the
 * schema's copy table is language-keyed), and the client picks the page's own. Advanced-only types are
 * included because a read-only card still shows its settings and its `oneOf`-less fields.
 */
function formSchemas() {
  const out = {};
  for (const type of [...formBlocks(), ...advancedOnlyBlocks()]) {
    const schema = blockSchema(type);
    if (!schema.ok) continue;
    out[type] = {
      group: schema.group,
      advancedOnly: schema.advancedOnly,
      oneOf: schema.oneOf ? schema.oneOf.map((group) => [...group]) : null,
      fields: schema.fields.map((field) => ({ ...field })),
    };
  }
  return out;
}

/** The form block types per group, in the schema's own order: what "Add a block" offers. */
function builderGroups() {
  const byGroup = new Map(BUILDER_GROUPS.map((key) => [key, []]));
  for (const type of formBlocks()) {
    const schema = blockSchema(type);
    if (!schema.ok) continue;
    const list = byGroup.get(schema.group) ?? byGroup.get("data");
    list.push(type);
  }
  return BUILDER_GROUPS.map((key) => ({ key, types: byGroup.get(key) ?? [] }));
}

/**
 * The column names the last stored preview of the head revision showed: the header cells of every markdown
 * table in the document that preview wrote (`artifact_versions.source_json` carries the run's own
 * `{markdown}` source, so this reads crow.db and never the artifact store's blobs). Suggestions only: a
 * `data_field` input still accepts a typed name, because a column cannot be known before a run.
 *
 * Every read is best effort: an instance without the Artifacts extension's tables, a preview that was
 * pruned, and a document with no table all answer no suggestion rather than failing the page.
 */
async function previewColumnsOf(db, report) {
  const head = Number(report.recipe_rev);
  if (!Number.isInteger(head) || head < 1) return [];
  let markdown = "";
  try {
    const { rows } = await db.execute({
      sql: `SELECT av.source_json AS source_json
              FROM report_runs r
              JOIN report_versions rv ON rv.run_id = r.id
              JOIN artifact_versions av ON av.artifact_id = rv.artifact_id AND av.n = rv.n
             WHERE r.report_id = ? AND r."trigger" = 'preview' AND r.recipe_rev = ?
             ORDER BY r.created_at DESC LIMIT 1`,
      args: [report.id, head],
    });
    const source = rows[0] == null ? null : rows[0].source_json;
    const parsed = typeof source === "string" ? JSON.parse(source) : null;
    markdown = parsed != null && typeof parsed.markdown === "string" ? parsed.markdown : "";
  } catch {
    return [];
  }
  const names = [];
  const lines = markdown.split(/\r?\n/);
  for (let i = 0; i + 1 < lines.length; i += 1) {
    const header = tableCellsOf(lines[i]);
    if (!header.length) continue;
    if (!/^\s*\|?[\s:-]*-[\s:|-]*$/.test(lines[i + 1])) continue;
    for (const cell of header) {
      const name = cell.replace(/\\\|/g, "|").trim();
      if (!name || name.length > DATA_FIELD_CHARS) continue;
      // The layered map's own marker fields are never the run's data (`isMapMarkerField`, document.js).
      if (name.startsWith("_map_")) continue;
      if (names.includes(name)) continue;
      names.push(name);
      if (names.length >= DATA_FIELD_MAX) return names;
    }
  }
  return names;
}

/** The cells of one markdown table header line (`| a | b |`), or [] when the line is not one. */
function tableCellsOf(line) {
  const trimmed = String(line).trim();
  if (!trimmed.startsWith("|")) return [];
  const inner = trimmed.replace(/^\|/, "").replace(/\|$/, "");
  if (!inner.includes("|") && inner.trim() === "") return [];
  return inner.split(/(?<!\\)\|/).map((cell) => cell.trim());
}

/**
 * Every column name the recipe itself uses, in recipe order: the fallback suggestion list before the first
 * preview (a `filter` on `title` says `title` is a column the report has).
 */
function recipeFieldNames(recipe) {
  const out = [];
  const add = (value) => {
    if (typeof value !== "string" || !value || value.length > DATA_FIELD_CHARS) return;
    if (out.includes(value)) return;
    out.push(value);
  };
  for (const block of Array.isArray(recipe?.blocks) ? recipe.blocks : []) {
    const settings = block != null && typeof block.settings === "object" && !Array.isArray(block.settings)
      ? block.settings
      : {};
    const schema = blockSchema(block?.type);
    if (!schema.ok) continue;
    for (const field of schema.fields) {
      if (field.kind === "data_field") add(settings[field.name]);
      if (field.kind === "list" && field.items?.kind === "data_field") {
        for (const entry of Array.isArray(settings[field.name]) ? settings[field.name] : []) add(entry);
      }
    }
  }
  return out;
}

/**
 * Does the recipe carry a settings value the page must never render? A key NO form describes whose own name
 * says it holds a secret (data.js's SECRET_KEY_RE, the rule the read-only recipe list already applies) is
 * exactly that: the builder would have to print it to edit it, and the Advanced JSON would carry it
 * verbatim, so such a report keeps the read-only recipe list instead of the builder. A key the schema DOES
 * describe is the recipe's own model and is shown (`keyField` names a field to compare, not a secret).
 */
function carriesSecretSetting(recipe) {
  for (const block of Array.isArray(recipe?.blocks) ? recipe.blocks : []) {
    if (block == null || typeof block !== "object") continue;
    const settings = block.settings != null && typeof block.settings === "object" && !Array.isArray(block.settings)
      ? block.settings
      : {};
    const schema = blockSchema(block.type);
    const known = new Set(schema.ok ? schema.fields.map((field) => field.name) : []);
    for (const key of Object.keys(settings)) {
      if (!known.has(key) && SECRET_KEY_RE.test(key)) return true;
    }
  }
  return false;
}

/**
 * The builder's whole read, owner only. It is a view of the SAME head recipe the save writes and the SAME
 * diff the owner's save gate decides on (`recipe-diff.js`):
 *   - `recipe`: the head recipe exactly as stored (the page's model, and the Advanced JSON);
 *   - `sealedRecipe`: the live revision's recipe when the seal still verifies, which is what the pending
 *     view's "start from the last approved version" choice edits down to;
 *   - `pending`: the diff between the head and the sealed revision when the report is live and they differ
 *     (or a change is flagged), with the digest the save gate wants back as `acceptChangesHash`. It is
 *     computed WITHOUT the `pending_free_change` flag, because a bot can write a revision straight into
 *     the database without setting any column;
 *   - `fields`: the column-name suggestions, from the last stored preview and then the recipe itself.
 *
 * NULL when the recipe carries a setting the page must never render (`carriesSecretSetting`): the page
 * then keeps its read-only recipe list, which already drops those keys.
 */
async function builderOf(db, deps, report, { live }) {
  const rev = Number(report.recipe_rev) || 0;
  const head = rev > 0 ? await revisionOf(db, report.id, rev) : null;
  const recipe = head == null ? { blocks: [] } : head.recipe;
  if (carriesSecretSetting(recipe)) return null;
  let pending = null;
  let sealedRecipe = null;
  if (live) {
    const diff = await recipeDiffOf(db, report, deps.registry);
    const flagged = Number(report.pending_free_change) === 1;
    if (diff.unreadable || diff.changes.length > 0 || flagged) pending = diff;
    const liveRevision = await revisionOf(db, report.id, report.live_rev);
    sealedRecipe = liveRevision == null ? null : liveRevision.recipe;
  }
  const columns = await previewColumnsOf(db, report);
  const fields = [...columns];
  for (const name of recipeFieldNames(recipe)) {
    if (!fields.includes(name)) fields.push(name);
  }
  return {
    rev,
    recipe,
    sealedRecipe,
    pending,
    fields,
    schemas: formSchemas(),
    groups: builderGroups(),
  };
}

/* ------------------------------------------------------------------------- the list */

/**
 * Every report of one project, newest first, as the list page reads them.
 *
 * A reader's row is the reduced shape: the name, the status, the next run's text and the last result.
 * Nothing else is read for that row — no recipient list, no version, no schedule cron or zone — so an
 * address or a settings value cannot be in the answer at all.
 *
 * @param {object} db
 * @param {{project: {id: number, slug: string, name: string}, viewer?: "owner"|"member", lang?: string,
 *   now?: number}} input
 * @returns {Promise<{project: object, owner: boolean, reports: object[]}>}
 */
export async function loadReportsList(db, { project, viewer = "member", lang = "en", now = Date.now() } = {}) {
  const owner = viewer === "owner";
  const clock = Number.isFinite(now) ? Number(now) : Date.now();
  const deps = buildApprovalsDeps();
  const instanceTz = await instanceZoneOf(db);
  const rows = await listReports(db, { projectId: project.id });
  const reports = [];
  for (const report of rows) {
    const live = await isLive(db, deps, report);
    const schedule = scheduleView(await scheduleRow(db, report), {
      lang, now: clock, running: text(report.status) === "live" && live, zone: instanceTz,
    });
    const runs = await listRuns(db, report.id, { limit: 1 });
    const latest = runs[0] ?? null;
    if (!owner) {
      reports.push({
        id: report.id,
        title: text(report.title),
        status: text(report.status),
        live,
        pauseReason: null,
        nextRunText: schedule ? schedule.nextRunText : null,
        lastRun: latest
          ? {
            status: text(latest.status),
            late: Number(latest.late) === 1,
            endedText: whenText(latest.endedAt ?? latest.startedAt ?? latest.createdAt, lang, schedule ? schedule.tz : null),
          }
          : null,
      });
      continue;
    }
    const latestVersion = latest ? await versionOf(db, project, report.id, latest.id, viewer) : null;
    let recipientCount = null;
    try {
      const recipients = await listRecipients(db, report.id, deps);
      recipientCount = recipients.filter((row) => row.state === "approved").length;
    } catch {
      recipientCount = null;
    }
    reports.push({
      id: report.id,
      title: text(report.title),
      status: text(report.status),
      live,
      pauseReason: text(report.pause_reason) || null,
      schedule,
      nextRunText: schedule ? schedule.nextRunText : null,
      lastRun: latest
        ? {
          status: text(latest.status),
          late: Number(latest.late) === 1,
          endedAt: latest.endedAt ?? null,
          endedText: whenText(latest.endedAt ?? latest.startedAt ?? latest.createdAt, lang, schedule ? schedule.tz : null),
        }
        : null,
      latestRun: latest ? { id: latest.id, href: latestVersion && latestVersion.href ? latestVersion.href : null } : null,
      recipientCount,
    });
  }
  return { project, owner, reports };
}

/* ------------------------------------------------------------------- the report page */

/**
 * One report of one project, as its page reads it, or null when the id is not a report of this project.
 *
 * A reader's page is the reduced shape: the name, the status, the next run's text and the history rows
 * historyOf builds for a reader. The schedule's cron and zone, the delivery and comment settings, the
 * recipe, the sender, the recipient list, the steps and the hosts are not read for it, and the preview a
 * go-live would use is the owner's, so it is not looked for.
 *
 * @param {object} db
 * @param {{project: {id: number, slug: string, name: string}, reportId?: string,
 *   viewer?: "owner"|"member", lang?: string, now?: number}} input
 * @returns {Promise<null|{project: object, owner: boolean, report: object}>}
 */
export async function loadReportPage(db, { project, reportId, viewer = "member", lang = "en", now = Date.now() } = {}) {
  const owner = viewer === "owner";
  if (typeof reportId !== "string" || !reportId) return null;
  const clock = Number.isFinite(now) ? Number(now) : Date.now();
  let report;
  try {
    report = await getReport(db, reportId);
  } catch {
    return null;
  }
  if (!report) return null;
  if (Number(report.project_id) !== Number(project.id)) return null;

  const deps = buildApprovalsDeps();
  const live = await isLive(db, deps, report);
  const instanceTz = await instanceZoneOf(db);
  const schedule = scheduleView(await scheduleRow(db, report), {
    lang, now: clock, running: text(report.status) === "live" && live, zone: instanceTz,
  });
  const tz = schedule ? schedule.tz : null;

  if (!owner) {
    return {
      project,
      owner: false,
      report: {
        id: report.id,
        title: text(report.title),
        status: text(report.status),
        live,
        pauseReason: null,
        nextRunText: schedule ? schedule.nextRunText : null,
        runs: await historyOf(db, { project, report, viewer, lang, tz }),
      },
    };
  }

  const runs = await historyOf(db, { project, report, viewer, lang, tz });
  // The preview the page's go-live would use, and — when the newest one of the head revision did not
  // finish — why. One read feeds both, and the go-live path takes exactly what previewOf accepts.
  const runRows = await listRuns(db, report.id, { limit: HISTORY_LIMIT });
  const usablePreview = previewOf(runRows, report);
  const previewFailure = previewFailureOf(runRows, report, secretValues());
  // What a saved change is waiting for (the report card's own view). An OWNER read only: a reader's page
  // carries no card, no source and no settings at all.
  const pending = pendingOf(await cardOf(db, deps, report));

  const view = {
    id: report.id,
    title: text(report.title),
    status: text(report.status),
    live,
    pauseReason: text(report.pause_reason) || null,
    nextRunText: schedule ? schedule.nextRunText : null,
    schedule: schedule
      ? { cron: schedule.cron, tz: schedule.tz, nextRunText: schedule.nextRunText, nextRuns: schedule.nextRuns }
      : null,
    // The zone a schedule with none of its own runs in: the picker's default, and the city name the
    // page shows before the owner changes it.
    instanceZone: instanceTz || null,
    deliveryMode: text(report.delivery_mode),
    commentTierDefault: text(report.comment_tier_default),
    commentVisibility: text(report.comment_visibility),
    commentWindowRuns: Number(report.comment_window_runs) || DEFAULT_COMMENT_WINDOW_RUNS,
    aiCommentary: Number(report.ai_commentary) === 1,
    recipe: recipeBlocks(report),
    sender: await senderOf(db, report),
    // The accounts the settings form's sender menu offers (owner only): the ones that can send right
    // now, in the order the owner added them. A reader's page carries no such list.
    senderOptions: await senderOptionsOf(db),
    // The sender account id the page showed, exactly as the go-live route compares it: the row's own
    // column, the empty string when it has none. The client sends it back with a go-live.
    senderAccountId: text(report.sender_account_id),
    recipients: await recipientsOf(db, report, deps),
    steps: await stepsOf(db, report, deps),
    hosts: await hostsOf(db, report, deps),
    runs,
    preview: usablePreview ? { runId: usablePreview.runId, status: usablePreview.status } : null,
    previewFailure,
    // `null` when nothing waits: the page then draws no pending section and no extra go-live.
    pending,
    // The builder's model, the diff the owner's save gate decides on, and the column suggestions. An
    // OWNER read only, like everything else on this view that names a recipe.
    builder: await builderOf(db, deps, report, { live }),
  };
  return { project, owner, report: view };
}

/** The accounts the sender menu offers: `{id, address}` for each one that can send right now, or none. */
async function senderOptionsOf(db) {
  try {
    const rows = await listSendReadyAccounts(db);
    return Array.isArray(rows) ? rows : [];
  } catch {
    return [];
  }
}

/** The account the report sends from, as an address, or null. A missing or unreadable row is null. */
async function senderOf(db, report) {
  const accountId = text(report.sender_account_id);
  if (!accountId) return null;
  try {
    const account = await getAccount(db, accountId);
    if (!account || !account.address) return null;
    return { address: text(account.address) };
  } catch {
    return null;
  }
}

/**
 * The report's recipient list, addresses and all (owner only). `displayName` rides along because the
 * owner's own controls name a person by it when they have one (the "Revoke links" confirmation), and an
 * empty name stays null so the page falls back to the address.
 */
async function recipientsOf(db, report, deps) {
  try {
    const rows = await listRecipients(db, report.id, deps);
    return rows.map((row) => ({
      id: row.id,
      address: text(row.address),
      displayName: row.displayName == null ? null : text(row.displayName),
      state: text(row.state),
      tier: row.commentTier == null ? null : text(row.commentTier),
    }));
  } catch {
    return [];
  }
}

/** The report's custom steps at their newest revision, as keys, revisions and approval state. */
async function stepsOf(db, report, deps) {
  try {
    const rows = await listStepsForPage(db, report.id, deps);
    return rows.map((row) => ({ key: text(row.stepKey), rev: Number(row.rev), state: text(row.state) }));
  } catch {
    return [];
  }
}

/** The report's host list, as hosts and approval state. */
async function hostsOf(db, report, deps) {
  try {
    const rows = await listHosts(db, report.id, deps);
    return rows.map((row) => ({ host: text(row.host), state: text(row.state) }));
  } catch {
    return [];
  }
}