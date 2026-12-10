/**
 * The artifact bridge: a report run writes its document as an artifact version, as the OWNER.
 *
 * WHY A REPORT IS AN ARTIFACT: the report page, the recipient view and a comment thread all render one
 * artifact version, so a report gets versions, anchors, comments and retention for free. What a report
 * must NOT get is a bot identity: a report's bot wrote the recipe, not the document, so the bridge writes
 * as `{kind:"session"}` (the owner). `created_by_bot` therefore stays NULL and no `artifact_bot_access`
 * row is written, which means `store.canAccess` refuses the report's own bot (`store.js`: a bot sees what
 * it created or was granted, and `received` fails closed). The pickup turn reads the owner's comments
 * through its own MCP door, never through the artifact tools.
 *
 * THE RUN-TO-VERSION MAP: every version this module writes gets one `report_versions` row, in the SAME
 * batch as the version (the artifacts store's `addVersion` `extraStatements` seam). It cannot be written
 * from outside that batch: `withWriteLock` is a non-reentrant promise chain that `addVersion` already
 * takes, and writing after it returns leaves a window where a crash orphans the version. The row also
 * lets the dashboard say "Report run" for that version instead of "you" (see `isReportVersion`).
 *
 * ATTRIBUTION: `made_by` is left alone, so the artifact store resolves it to `'user'` for a session
 * actor, which every live CHECK already allows. Nothing here passes `madeBy`.
 *
 * RETENTION: a version that was sent to anyone is held (the artifacts store's `artifact_version_holds`),
 * so retention never deletes something a link in an old mail still points at. Before writing, the bridge
 * checks real storage usage (`instanceUsage`) against `LIMITS.instanceBytes`: at or above 90% the run
 * fails honestly with one sentence the owner can act on, instead of pruning past a hold. Nothing here
 * prunes or releases anything; PR 5/6a own the holds.
 *
 * THE LIVE SET: the artifact id is part of the go-live seal, so a live report's artifact id can never be
 * filled in silently by a run. `ensureReportArtifact` refuses that case with `artifact_unsealed` rather
 * than changing what the owner approved, and `makeWriteVersion` takes the artifact id from the VERIFIED
 * live set (`live.artifactId`), never from a fresh read of the row. The one trigger that never takes
 * that path is a preview, which is not an approved run (see PREVIEWS NEVER TOUCH THE SEAL).
 *
 * THE BUNDLE IS LOADED LAZILY: Crow Artifacts is a bundle installed at runtime, so its modules are
 * imported by PATH from the installed copy (the mcp-mounts precedent) and the runtime is cached per
 * process. `deps.artifacts` lets a test inject the same shape. A gateway with no artifacts bundle fails
 * a run honestly with `artifacts_missing` (the API maps it to 409 with `install: "artifacts"`) instead of
 * failing boot. An installed copy OLDER than this module is the other honest failure: a bundle whose
 * store has no `holdVersion`, or whose `addVersion` ignores `extraStatements`, cannot keep the run to
 * version map, so the write is refused up front (`artifacts_outdated`) or, when the version was written
 * but unmapped, reported as `artifacts_outdated` instead of pretending the run was recorded.
 *
 * THE DESIGN KIT: the artifact renderer draws a fenced vega-lite/mermaid/d2 spec into an SVG only when it
 * is handed the Design kit (`bundles/artifacts/server/render.js` `renderVersion`'s `if (kit)`), so a
 * version written without it shows every chart as a code block. The bridge therefore builds the same
 * seam the artifacts mount builds (`servers/gateway/boot/mcp-mounts.js`): the INSTALLED bundle's own
 * `design.js`, `createDesign({ crowHome: resolveCrowHome(), db })` over the client the store writes
 * through, passed in the version write's options. A seam that cannot be loaded (an older installed copy
 * with no `design.js`, a broken import) logs ONE warning line carrying only an error code and continues
 * with `design: null`: charts stay code, and a run is never failed over it. Nothing else about the render
 * changes here, and no caller of a run can supply a kit; the renderer's own chart cap (12 specs per
 * document) simply applies to a report version now that the kit reaches it.
 *
 * THE CHART CAP IS THE DASHBOARD'S OWN: the renderer refuses more than `LIMITS.specsPerVersion` (12)
 * rendered charts per document, and a version write is that cap's second door. A dashboard's document was
 * allowed `DASHBOARD_SPECS_PER_VERSION` (40) charts by the run's own check (`document.js`
 * `documentLimitsFor`), so this write names that same number as the renderer's `specsLimit` for a
 * dashboard, and names nothing for every other report. The mode is read from the SAME subject the run's
 * check used (`deliveryModeOf`: the verified live set when there is one, else the row being written), so
 * the two doors cannot disagree. No caller of a run supplies it: `specsLimit` is set here, which is why an
 * artifacts MCP tool or a panel route — building `addVersion` without it, through a fixed render-deps
 * list — cannot widen the cap.
 *
 * A DASHBOARD IS NEVER SCHEDULED: a `schedule`-triggered version write for a dashboard is refused with
 * `dashboard_no_schedule` before the artifact is chosen, so no version and no artifact can come of a
 * trigger a dashboard does not have. `startRun` refuses the same trigger one step earlier (`run.js`);
 * this is the same rule at the write's own door.
 *
 * ONE BAD CHART DOES NOT FAIL THE RUN: a renderer that ANSWERS and refuses a chart (a data-driven Vega
 * error, an SVG over the size cap, an SVG the renderer's own output checks refuse) makes `renderVersion`
 * throw the render code rather than fall back to code (it keeps the fences as code only for
 * `render_unavailable`). The Design kit's own front door refuses a spec for its CONTENT the same way
 * (`bad_spec`: a backslash, a `//` URL, a `click`/`link` directive, a Windows path in a node label), and
 * that text comes from the report's own data, not from anything the report chose. A report body is a
 * bot's prose plus whatever its data turned out to be, so one undrawable chart must not cost the owner
 * the whole report: when `addVersion` throws one of `CHART_FALLBACK_RENDER_CODES`, the SAME write is
 * retried ONCE with `design: null`, which is exactly the pre-kit render — every fence stays code — and the
 * run records `CHART_FALLBACK_NOTE` as its advisory note (`run.js` `blockLog.warnings`). Every other
 * render code behaves as before: `too_many_specs` (the renderer's own cap), a store failure and
 * `render_unavailable` (which the renderer already absorbs) fail the run, and nothing is ever retried
 * twice.
 *
 * PREVIEWS NEVER TOUCH THE SEAL: a preview is unapproved text, and a recipient never sees one. Once a
 * report carries a go-live seal (`live_rev` is non-null: live, or paused with the seal kept), a preview
 * writes into its OWN artifact (`<title> (preview)`, owner session actor, untrusted, no bot access),
 * named in `report_state` under `preview_artifact_id` and reused after that. The primary artifact's
 * `current_version` therefore stays on the last approved state, and `preview_into_live` is the backstop
 * that refuses a preview aimed at the sealed artifact itself. A report that was never live has no
 * seal and no recipients, so its preview keeps writing into the primary artifact, which is the one
 * go-live will seal.
 *
 * THE STORED PREVIEW ID IS NOT TRUSTED: `report_state` is a shared key/value store, and a recipe block's
 * `setState` (a bot-authored recipe) can write any key in it, `preview_artifact_id` included. A stored id
 * is therefore reused only after `reusableStoredPreview` clears every check (an owner-made, undeleted
 * artifact that no report claims as its primary one, titled as a preview, whose versions are all preview
 * runs of THIS report); anything else is ignored and replaced with a fresh artifact. The key is also
 * reserved (`RESERVED_STATE_KEYS`): a block's `setState` must refuse it, so the value the bridge reads is
 * one the bridge wrote. The same list covers the approval rails' own keys (`sender_seal`).
 *
 * EVERY RUN RE-READS THE REPORT, AND A PREVIEW'S READ IS GUARDED IN THE BATCH: the engine reads the
 * report row once at run start, so `writeRunVersion` reads it again before it writes anything. That
 * re-read is an existence check for every trigger (a run whose report row is gone fails `not_found`
 * instead of writing a version from the caller's stale snapshot), and for a preview it is also where the
 * seal decision (and the `preview_into_live` backstop) is taken. A non-preview run keeps the row it was
 * handed for choosing its artifact: that artifact is the one the verified live set names, never a fresh
 * read. Between the preview's read and its version batch, go-live can still land, so a preview aimed at
 * the report's PRIMARY artifact writes a `report_versions` row whose `report_id` comes from a subquery
 * that is NULL once the report is sealed: the NOT NULL column aborts the whole batch, and
 * `writeRunVersion` re-reads the report and answers `preview_into_live`.
 *
 * RECIPIENT RENDERS PIN A VERSION: `latestRecipientVersion` / `isRecipientSafeVersion` are the reads a
 * recipient-facing or default render has to use, never the artifact's `current_version`.
 *
 * PRIVACY: every version is written `untrusted: true`, because a report body carries text a source
 * wrote. Serving a preview outside the owner's dashboard is PR 5/6a's rule, not this module's; what this
 * module guarantees is that a preview is not sitting in the artifact a recipient is shown.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createDbClient, resolveDataDir } from "../../db.js";
import { resolveCrowHome } from "../../shared/crow-home.js";
// Lane A (backlog 128): the report ANCHOR in the host record — the positive, out-of-crow.db proof that
// this artifact is a report's and which of its versions a run wrote. Reached through the import-free seam
// (the record holds the MAC key, and this module sits on the run engine's load path): the gateway installs
// it before it listens, so the writes below land there; a process that never installed the record writes
// nothing, and its report artifacts are judged by the rows as before.
import { artifactTrustInstalled, recordReportArtifact, recordReportVersion } from "../../shared/artifact-trust-seam.js";
import { REPORT_LIVE } from "./approvals.js";
import { DASHBOARD_SPECS_PER_VERSION, deliveryModeOf, isDashboardMode } from "./delivery-mode.js";
import { readItemAnchors } from "./item-anchors.js";
import { SENDER_SEAL_KEY } from "./sender-seal.js";
import { getReport, getState, setState, updateReportColumns } from "./store.js";

/** The trigger words a run row may carry (the run engine's own closed set). */
const RUN_TRIGGERS = Object.freeze(["schedule", "manual", "preview"]);

/** How many allowed links one version may record. */
export const MAX_ALLOWED_LINKS = 2000;

/** The longest URL one version may record. A link longer than this is dropped rather than stored: the
 *  recorded set exists so a recipient render can decide what becomes clickable, and no real link needs
 *  the room. Nothing counts the drops. */
export const MAX_ALLOWED_LINK_CHARS = 2048;

/** The sentence a run is failed with when artifact storage is at or above 90% of its cap. */
export const STORAGE_NEARLY_FULL_TEXT =
  "Report storage is nearly full. Older report links will expire sooner.";

/** The sentence a run is failed with when the installed artifacts bundle is older than this module. */
export const ARTIFACTS_OUTDATED_TEXT =
  "The artifacts add-on needs to be updated before reports can run.";

/** The sentence a run is failed with when a preview would have become a version of the sealed artifact. */
export const PREVIEW_INTO_LIVE_TEXT = "A preview never writes into the report's sealed artifact.";

/**
 * The render codes that mean "one chart in this document could not be drawn", never "this document cannot
 * be written": a renderer that answered and refused the chart (`render_failed`, which `render.js` also
 * uses for an unsafe or a not-well-formed SVG), output over its size cap (`render_too_large`), and a spec
 * the Design kit's own front door refused for its content (`bad_spec`: a backslash, a `//` URL, a
 * `click`/`link` directive). `bad_spec` belongs here and not in the failing set because the refused text
 * is a property of the run's DATA: a report builds its fences from item text, so a URL or a Windows path
 * inside a node label is a value a source wrote, not a mistake in the report.
 *
 * FROZEN ON PURPOSE, and only these three: `render_unavailable` never reaches here (`renderVersion` keeps
 * the fences as code and adds its own note), `too_many_specs` is the renderer's own cap on what a document
 * may hold (a document that asks for 13 charts is not one chart failing), and a store failure is not a
 * render at all. Each of those behaves exactly as it did before this list existed.
 */
export const CHART_FALLBACK_RENDER_CODES = Object.freeze(["render_failed", "render_too_large", "bad_spec"]);

/**
 * The sentence a run carries when a chart could not be drawn and the version kept every fence as code
 * (fixed text, operator-visible: it is recorded on the run, never in the document).
 */
export const CHART_FALLBACK_NOTE =
  "A chart in this report could not be drawn, so this version shows its charts as code.";

/** The run-log entry that note is recorded as (`run.js` `blockLog.warnings`). */
const CHART_FALLBACK_WARNING = Object.freeze({ source: "charts", message: CHART_FALLBACK_NOTE });

/** The `report_state` key a report's own preview artifact id lives under. */
export const PREVIEW_ARTIFACT_STATE_KEY = "preview_artifact_id";

/**
 * The `report_state` keys the bridge and the approval rails own and write themselves.
 *
 * A recipe block's `setState` (a bot-authored recipe) MUST refuse every key in this list: the bridge
 * trusts what it finds under `preview_artifact_id` to decide where a run writes, the approval rails
 * trust `sender_seal` to say which mail account the owner chose for the report, and the recipient
 * comments module trusts `recipient_comments_notice_day` to say the owner was already told that readers
 * cannot start a new thread (and `pickup_budget_notice_day` to say the owner was already told the day's
 * comment-answering time is spent), so a bot must not be able to name any of them. The block write path reads
 * this list and `RESERVED_STATE_PREFIXES` (below); a new reserved key is added here, once.
 */
export const RESERVED_STATE_KEYS = Object.freeze([
  PREVIEW_ARTIFACT_STATE_KEY, SENDER_SEAL_KEY, "recipient_comments_notice_day", "pickup_budget_notice_day",
]);

/**
 * The `report_state` key prefixes the approval rails own, so no recipe block may write under them.
 *
 * `source_approval:` is where an owner's approval of a draft source's settings is stored, keyed by block
 * and settings hash, and `revision_author:` is where one recipe revision's owner-author seal is stored
 * (revision-author.js), keyed by revision number. A bot-authored recipe that could write either could try
 * to look approved or to look owner-written, so the block write path refuses the whole prefix rather than
 * one key name. `step_state:` is a custom step's own stored state, keyed by block id (step-state.js): only
 * the run executor's own `writeStepState` may write it, so no other block or bot can forge it.
 * `mail_seal:` is one run's mail seal (mail-seal.js), written only by the run engine right before its
 * delivery, and `send_rest:` is the owner's "Send to the rest" tap record for one run (same module).
 */
export const RESERVED_STATE_PREFIXES = Object.freeze([
  "source_approval:", "revision_author:", "step_state:", "mail_seal:", "send_rest:", "link_bind:", "run_request:",
  // A private map layer's RELEASE (`private-release.js`): the owner's own yes for one destination at one
  // recipe revision, MAC'd under the token-mac key. No recipe block may write one.
  "private_release:",
]);

/**
 * Is this `report_state` key one the bridge owns?
 *
 * A block's `setState` must refuse a key this answers true for; nothing else may write it.
 *
 * @param {*} key
 * @returns {boolean}
 */
export function isReservedStateKey(key) {
  if (typeof key !== "string") return false;
  if (RESERVED_STATE_KEYS.includes(key)) return true;
  return RESERVED_STATE_PREFIXES.some((prefix) => key.startsWith(prefix));
}

/** The map row a run writes in its version's own batch (the plain path: live runs, previews on the
 *  separate preview artifact). */
const REPORT_VERSION_INSERT = `INSERT INTO report_versions
              (artifact_id, n, report_id, run_id, "trigger", allowed_links_json, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)`;

/** The suffix that makes a preview artifact recognisable in the artifacts list. */
const PREVIEW_TITLE_SUFFIX = " (preview)";

/** The fraction of `LIMITS.instanceBytes` above which the bridge refuses to write a version. */
const STORAGE_LIMIT_FRACTION = 0.9;

function fail(code, message) {
  const err = new Error(message || code);
  err.code = code;
  return err;
}

/**
 * Does this error read as a constraint refusal (the guard row's NOT NULL, a unique key)? Used only to
 * decide whether a failed version batch is worth re-reading the report for, never as the answer itself.
 */
function isConstraintFailure(err) {
  return /constraint/i.test(text(err == null ? "" : err.message));
}

function text(value) {
  if (value == null) return "";
  return typeof value === "string" ? value : String(value);
}

/** Epoch ms from the injected clock (`deps.now`), so a test's fake clock moves the row's time too. */
function clockOf(deps) {
  const value = Number(deps == null || deps.now == null ? NaN : deps.now());
  return Number.isFinite(value) ? value : Date.now();
}

/** A report's title as a one-line label: never empty, so an artifact always has one. */
function titleOf(report) {
  const flat = text(report?.title).replace(/\s+/g, " ").trim();
  return flat || "Report";
}

/**
 * The preview artifact's title: the report's own title plus ` (preview)`, so a preview is never mistaken
 * for the report in the artifacts list. A title that already ends that way is left alone.
 */
function previewTitleOf(report) {
  const title = titleOf(report);
  return title.endsWith(PREVIEW_TITLE_SUFFIX) ? title : title + PREVIEW_TITLE_SUFFIX;
}

/**
 * Does this report carry a go-live seal? `live_rev` is set by go-live and is kept through a pause (the
 * seal stays so a resume can prove nothing moved), and it is null on a report nobody ever took live.
 * A value the module cannot read as a revision still counts as a seal: the preview is routed away from
 * the primary artifact, which is the safe side to be wrong on.
 */
function hasSeal(report) {
  const rev = report == null ? null : report.live_rev;
  if (rev == null) return false;
  return !(typeof rev === "string" && rev.trim() === "");
}

/* ---------------------------------------------------------------- the bundle runtime */

/** The runtime this process loaded from the installed bundle, or null. */
let cachedRuntime = null;

/**
 * The Design kit seam the artifacts mount builds, or null.
 *
 * `servers/gateway/boot/mcp-mounts.js` builds it as
 * `createDesign({ crowHome: resolveCrowHome(), db: artDb })` from the INSTALLED copy's `design.js`; this
 * is that same call over the client this loader resolved, so a report version renders its charts exactly
 * as the artifacts page does. The kit itself is still used only when it is installed on this instance:
 * `design.kit()` answers null otherwise, and the renderer then keeps every fence as code.
 *
 * A copy too old to carry `design.js`, or one whose import throws, is NOT a run failure: one warning
 * line carries only the error code (never the error's own text, which can hold a path) and the caller
 * continues with null.
 *
 * @param {string} dir the installed bundle's `server/` directory
 * @param {object} db the client the artifact store writes through
 * @param {(file: string) => Promise<object>} imp imports one module from `dir`
 * @returns {Promise<object|null>} `{ kit, houseStyleFor }`, or null when the seam cannot be loaded
 */
async function loadDesignSeam(dir, db, imp) {
  try {
    const mod = await imp("design.js");
    return await mod.createDesign({ crowHome: resolveCrowHome(), db });
  } catch (e) {
    console.warn(`[reports] the Design kit seam could not be loaded (${(e && e.code) || "error"}); charts stay code`);
    return null;
  }
}

/**
 * The artifacts runtime the bridge writes through.
 *
 * `deps.artifacts` (a test, or a caller that already mounted the bundle) wins and is used as given. Else
 * the bundle's own modules are imported by PATH from the installed copy, exactly as the artifacts mount
 * does, and the result is cached for the life of the process: the blob store is a per-process backend
 * decision (the bundle pins it in `artifact_store_meta`), so a second instance would only re-resolve it.
 *
 * A bundle that is not installed throws `code: "artifacts_missing"` and nothing is cached: a later run
 * after the owner installs the bundle must be able to succeed in the same process.
 *
 * The Design kit seam rides along (`design`): the same `createDesign(...)` the artifacts mount builds,
 * from this installed copy, or null when it cannot be loaded.
 *
 * @param {{artifacts?: object, db?: object}} [deps]
 * @returns {Promise<{store: object, initArtifactsTables: Function, blobs: object,
 *   markdownBlocks: Function, limits: object, design: object|null}>}
 * @throws {Error} `artifacts_missing` when the installed bundle has no `store.js`
 */
export async function loadArtifactsRuntime(deps = {}) {
  const injected = deps == null ? null : deps.artifacts;
  if (injected) return injected;
  if (cachedRuntime) return cachedRuntime;
  const dir = join(resolveCrowHome(), "bundles", "artifacts", "server");
  if (!existsSync(join(dir, "store.js"))) {
    throw fail("artifacts_missing", "The Artifacts bundle is not installed.");
  }
  const imp = (f) => import(pathToFileURL(join(dir, f)).href);
  const [{ initArtifactsTables }, { createBlobStore }, store, limits, { markdownBlocks }] =
    await Promise.all([
      imp("init-tables.js"), imp("blob-store-minio.js"), imp("store.js"), imp("limits.js"),
      import("../../blog/renderer.js"),
    ]);
  // The bundle's tables are created by its mount, but reports may run before (or without) that mount
  // having touched this database, and the blob store refuses to resolve a kind without a store_id.
  const client = (deps && deps.db) || createDbClient();
  await initArtifactsTables(client);
  const blobs = await createBlobStore(client, resolveDataDir());
  // Built once per runtime, like the mount's own seam: the kit is re-read from the installed copy by
  // `design.js` itself (its manifest mtime), so caching the seam never pins an old kit.
  const design = await loadDesignSeam(dir, client, imp);
  cachedRuntime = { store, initArtifactsTables, blobs, markdownBlocks, limits: limits.LIMITS, design };
  return cachedRuntime;
}

/** Test seam: forget the runtime this process cached. */
export function _resetArtifactsRuntimeForTest() {
  cachedRuntime = null;
}

/* --------------------------------------------------------------- the report's artifact */

/**
 * The artifact a report renders into, created once.
 *
 * The stored id is reused whenever the artifact still exists. A live report is the case that must not
 * move silently: its `artifact_id` is part of the go-live seal (`approvals.js`), so a live report with
 * no artifact id - or one whose artifact is gone - throws `code: "artifact_unsealed"` instead of
 * exchanging the approved artifact for a new one. Go live again to approve a different artifact.
 *
 * @param {object} db the run's libsql-shaped client
 * @param {object} deps
 * @param {object} report a report row (the caller may pin `artifact_id` from the verified live set)
 * @returns {Promise<string>} the artifact id
 * @throws {Error} `artifacts_missing`, `artifact_unsealed`, or whatever the artifact store refuses
 */
export async function ensureReportArtifact(db, deps, report) {
  if (!report || typeof report !== "object") throw fail("bad_input", "report");
  const rt = await loadArtifactsRuntime(deps);
  const stored = text(report.artifact_id).trim();
  if (stored) {
    const art = await rt.store.getArtifact(db, stored);
    if (art) return art.id;
    if (report.status === REPORT_LIVE) {
      throw fail("artifact_unsealed", "This report was approved with an artifact that is gone. Go live again.");
    }
  } else if (report.status === REPORT_LIVE) {
    throw fail("artifact_unsealed", "This report is live without an artifact. Go live again.");
  }
  const title = titleOf(report);
  const { id } = await rt.store.createArtifact(db, rt.blobs, {
    title,
    type: "document",
    source: { markdown: `# ${title}\n\nNo run yet.`, title },
    actor: { kind: "session" },
    untrusted: true,
  }, { markdownBlocks: rt.markdownBlocks });
  // The report points at the artifact from now on. On a draft or paused report that is a settings write
  // the owner has not sealed yet; the live case was refused above.
  await updateReportColumns(db, report.id, { artifact_id: id });
  return id;
}

/**
 * May a stored preview artifact id be reused?
 *
 * `report_state` is shared with recipe blocks (a bot-authored recipe can write it through a block's
 * `setState`), so an id found under `preview_artifact_id` is UNTRUSTED input. Writing a preview into the
 * wrong artifact is the one thing that would show unapproved text where an approved version is rendered,
 * so every check below has to pass, and a single failure means the id is ignored:
 *
 *   1. it names an artifact that exists, is not deleted, and was not created by a bot
 *      (`created_by_bot IS NULL`: the owner's session made it, so the report's bot neither made it nor
 *      can reach it);
 *   2. no report claims it as its primary artifact (`reports.artifact_id`), so it can never be an
 *      artifact a go-live seal or a recipient render covers;
 *   3. every `report_versions` row for it names THIS report and the `preview` trigger;
 *   4. its versions are only its seed version 1 plus versions that have such a `report_versions` row, so
 *      a version someone added by hand (or for another purpose) makes the artifact unusable as a preview;
 *   5. its title ends with ` (preview)`, the shape `previewTitleOf` gives it.
 *
 * @param {object} db
 * @param {object} rt the artifacts runtime
 * @param {object} report the report the preview is for
 * @param {string} artifactId the stored id
 * @returns {Promise<boolean>} true only when the id may be written to
 */
async function reusableStoredPreview(db, rt, report, artifactId) {
  const art = await rt.store.getArtifact(db, artifactId);
  if (!art) return false;
  if (art.created_by_bot != null) return false;
  const claimed = await db.execute({
    sql: "SELECT 1 FROM reports WHERE artifact_id = ? LIMIT 1",
    args: [artifactId],
  });
  if (claimed.rows.length) return false;
  if (!text(art.title).trimEnd().endsWith(PREVIEW_TITLE_SUFFIX)) return false;
  const mapped = await db.execute({
    sql: `SELECT COUNT(*) AS total,
                 SUM(CASE WHEN report_id = ? AND "trigger" = 'preview' THEN 1 ELSE 0 END) AS ours
            FROM report_versions WHERE artifact_id = ?`,
    args: [report.id, artifactId],
  });
  const total = Number(mapped.rows[0]?.total ?? 0);
  const ours = Number(mapped.rows[0]?.ours ?? 0);
  if (total !== ours) return false;
  const strays = await db.execute({
    sql: `SELECT COUNT(*) AS n FROM artifact_versions av
           WHERE av.artifact_id = ? AND av.n > 1
             AND NOT EXISTS (SELECT 1 FROM report_versions rv
                              WHERE rv.artifact_id = av.artifact_id AND rv.n = av.n)`,
    args: [artifactId],
  });
  return Number(strays.rows[0]?.n ?? 0) === 0;
}

/**
 * The artifact a SEALED report's previews render into, created once and reused after that.
 *
 * A preview is unapproved text written before the owner looks at it, so it must not be a version of the
 * artifact the go-live seal covers: `addVersion` moves `current_version`, and anything that renders the
 * sealed artifact from its current version would then show the preview. This artifact is a plain
 * `document`, owned by the owner's session (so `created_by_bot` stays NULL and the report's bot has no
 * access), marked untrusted because a report body carries text a source wrote, and titled
 * `<report title> (preview)` so it is recognisable in the artifacts list.
 *
 * The id lives in `report_state` under `preview_artifact_id` as `{artifactId}`, and that value is NOT
 * trusted: any writer of `report_state` (a recipe block's `setState`, a stale or hand-edited row) can put
 * anything there. A stored id is reused only when `reusableStoredPreview` clears every one of its checks;
 * a failed check means the stored id is ignored, a fresh preview artifact is made and the key is
 * overwritten.
 *
 * @param {object} db
 * @param {object} deps
 * @param {object} report a report row
 * @returns {Promise<string>} the preview artifact id
 */
async function ensurePreviewArtifact(db, deps, report) {
  const rt = await loadArtifactsRuntime(deps);
  const state = await getState(db, report.id, PREVIEW_ARTIFACT_STATE_KEY);
  const stored = text(state == null ? "" : state.artifactId).trim();
  if (stored && (await reusableStoredPreview(db, rt, report, stored))) return stored;
  const title = previewTitleOf(report);
  const { id } = await rt.store.createArtifact(db, rt.blobs, {
    title,
    type: "document",
    source: { markdown: `# ${title}\n\nNo preview yet.`, title },
    actor: { kind: "session" },
    untrusted: true,
  }, { markdownBlocks: rt.markdownBlocks });
  await setState(db, report.id, PREVIEW_ARTIFACT_STATE_KEY, { artifactId: id });
  return id;
}

/* --------------------------------------------------------------------- the run's version */

/** The run's own day, as the change note spells it (UTC, so the note never depends on the host zone). */
function runDay(run) {
  const at = Number(run?.startedAt ?? run?.createdAt);
  const ms = Number.isFinite(at) ? at : Date.now();
  return new Date(ms).toISOString().slice(0, 10);
}

/** `Run <date>`, plus ` (late)` and ` (preview)` the way the run itself knows them. */
function changeNoteFor(run) {
  let note = `Run ${runDay(run)}`;
  if (run?.late === true || Number(run?.late) === 1) note += " (late)";
  if (run?.trigger === "preview") note += " (preview)";
  return note;
}

/**
 * The links a version may show: http(s) only, de-duplicated, capped.
 *
 * This is the recorded copy of the run's link set, so the recipient view can decide which links become
 * clickable without trusting the rendered document. Anything that is not an http or https URL, anything
 * that is not a string, and any URL longer than `MAX_ALLOWED_LINK_CHARS` is dropped rather than repaired
 * (and dropped silently: nothing counts or reports the ones left out).
 *
 * @param {*} links
 * @param {() => void} [onTruncated] called once if a further valid distinct link was cut at the cap
 * @returns {string[]}
 */
export function normalizeAllowedLinks(links, onTruncated) {
  const out = [];
  if (!Array.isArray(links)) return out;
  const seen = new Set();
  for (const raw of links) {
    if (typeof raw !== "string") continue;
    if (raw.length > MAX_ALLOWED_LINK_CHARS) continue;
    let url;
    try {
      url = new URL(raw);
    } catch {
      continue;
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") continue;
    if (seen.has(raw)) continue;
    if (out.length >= MAX_ALLOWED_LINKS) {
      // A further valid, distinct link exists: the list is cut here, and the caller may say so.
      if (typeof onTruncated === "function") onTruncated();
      break;
    }
    seen.add(raw);
    out.push(raw);
  }
  return out;
}

/**
 * Write one artifact version for one run, as the owner, and record the run-to-version row with it.
 *
 * The storage check runs FIRST and writes nothing when it refuses: the run is failed with
 * `storage_nearly_full` and the owner's sentence, and no version, no artifact and no report row moves.
 * The cap is the runtime's own `limits` (the installed bundle's `limits.js`), the same numbers the store
 * enforces; a hand-built runtime that carries none skips the pre-check and only the store's own quota
 * applies.
 *
 * WHERE A PREVIEW WRITES: a preview of a report that carries a seal goes to the report's own preview
 * artifact (`ensurePreviewArtifact`), so the sealed artifact's `current_version` never moves for a run
 * the owner has not approved and no recipient has received. A preview of a report that was never live
 * keeps writing into the primary artifact, which is the one go-live will seal. The `preview_into_live`
 * backstop refuses a preview whose target is the sealed artifact itself and writes nothing.
 *
 * WHICH DECISION IS TAKEN: the report row is read AGAIN here, just before the target is chosen, because
 * the run engine read the row once at run start. That read is the existence check for every trigger (a
 * report row that is gone is `not_found`, never a version written from the caller's snapshot), and for a
 * preview it is also where the decision is taken: a preview that started before go-live would otherwise
 * be aimed at the artifact the seal now covers, so the seal, the primary artifact id and the backstop are
 * all applied to the fresh row instead. A non-preview run keeps the row it was handed for choosing its
 * artifact: that artifact is the one the verified live set names (`makeWriteVersion`), never a fresh read.
 *
 * THE GO-LIVE RACE IS CLOSED IN THE BATCH: go-live can land between that read and the version batch, and
 * a preview then holds an unsealed verdict for a report that is now sealed. On the one path where that
 * matters (a preview aimed at the report's primary artifact) the `report_versions` row is written from a
 * subquery that is NULL once the report is sealed, so the NOT NULL column aborts the batch, the version
 * rolls back with it, and the re-read answers `preview_into_live`. The same abort describes the other
 * thing that re-read can find: a report row deleted between the read and the batch is `not_found`, never
 * a raw database constraint message.
 *
 * AN OLD BUNDLE IS AN HONEST FAILURE: the run to version map rides `addVersion`'s `extraStatements`
 * batch, and that seam arrives with `holdVersion` in the same store release. A store without
 * `holdVersion` is refused before anything is written (`artifacts_outdated`), and a write whose map row
 * did not appear afterwards is reported as `artifacts_outdated` too: the version exists but no run
 * claims it, which a reader must be told rather than be shown a run with an unrecorded version.
 *
 * @param {object} db
 * @param {object} deps
 * @param {{report: object, run: object, source: object, allowedLinks?: string[], live?: object}} input
 *   `live` is the verified live set when the run has one: it is the subject the chart cap is decided from
 * @returns {Promise<number>} the version number
 * @throws {Error} `artifacts_missing`, `artifacts_outdated`, `artifact_unsealed`, `preview_into_live`,
 *   `storage_nearly_full`, `dashboard_no_schedule` (a dashboard never runs on a schedule), `not_found`,
 *   `bad_input`, `seal_failed` (the host anchor could not be recorded, so no version is written)
 */
export async function writeRunVersion(db, deps, input = {}) {
  return (await writeRunVersionWithNote(db, deps, input)).n;
}

/**
 * The write `writeRunVersion` performs, plus the two things its callers need to know about it: whether the
 * version fell back to code because a chart could not be drawn (`chartFallback`), and the EXACT
 * `files_json` text the store inserted for the version (the artifacts store hands it back from the write
 * itself), or null when the installed store does not. The run engine seals that value: a re-read of the
 * row could return what a bot wrote a moment later.
 *
 * @param {object} db
 * @param {object} deps
 * @param {{report: object, run: object, source: object, allowedLinks?: string[], live?: object}} input
 *   `live` names the delivery mode when the run has a verified live set (the draft's own row decides
 *   otherwise); the preview branch replaces `report` with the fresh row and reads the mode from that
 * @returns {Promise<{n: number, chartFallback: boolean, filesJson: string|null, artifactId: string}>}
 *   `artifactId` is the artifact THIS write resolved and wrote into: the live set's for an approved run,
 *   and for a preview whichever artifact its own write chose (`ensurePreviewArtifact` for a sealed report,
 *   else the report's primary one). The caller seals it, so a preview's seal names its version too.
 */
async function writeRunVersionWithNote(db, deps, { report, run, source, allowedLinks = [], live = null } = {}) {
  if (!report || typeof report !== "object" || !report.id) throw fail("bad_input", "report");
  if (!run || typeof run !== "object" || !run.id) throw fail("bad_input", "run");
  const trigger = text(run.trigger);
  if (!RUN_TRIGGERS.includes(trigger)) throw fail("bad_input", "trigger");
  const rt = await loadArtifactsRuntime(deps);
  // The seam this module needs: a version and the report_versions row that names its run go in ONE
  // batch, and that batch seam and `holdVersion` ship together. Runs before anything is written, so an
  // outdated installed bundle cannot leave a version (or an artifact) behind.
  if (typeof rt.store?.holdVersion !== "function") {
    throw fail("artifacts_outdated", ARTIFACTS_OUTDATED_TEXT);
  }

  const cap = Number(rt.limits?.instanceBytes);
  if (Number.isFinite(cap) && cap > 0) {
    const used = Number(await rt.store.instanceUsage(db, rt.blobs));
    if (used >= cap * STORAGE_LIMIT_FRACTION) {
      throw fail("storage_nearly_full", STORAGE_NEARLY_FULL_TEXT);
    }
  }

  // The report row is read AGAIN for every trigger, before anything is written: a run whose report row
  // has since been deleted has no artifact to write to and no row to record, and its caller's snapshot
  // must not stand in for the report. A non-preview run keeps that snapshot for everything else.
  const fresh = await getReport(db, report.id);
  if (!fresh) throw fail("not_found", "report");
  // A DASHBOARD IS NEVER SCHEDULED: a `schedule`-triggered version write for one is refused before the
  // artifact is even chosen, so no version and no artifact can come of a trigger a dashboard does not have.
  // (`startRun` refuses the same trigger one step earlier; this is the same rule at the write's own door.)
  if (trigger === "schedule" && isDashboardMode(text(fresh.delivery_mode))) {
    throw fail("dashboard_no_schedule");
  }
  // The seal that decides where a preview writes is read from the ROW, not from the caller's snapshot
  // (the engine read it at run start, and a report can go live between then and now). A non-preview run
  // keeps its row: its artifact comes from the verified live set, never from a fresh read.
  const target = trigger === "preview" ? fresh : report;
  const sealed = hasSeal(target);
  const artifactId = trigger === "preview" && sealed
    ? await ensurePreviewArtifact(db, deps, target)
    : await ensureReportArtifact(db, deps, target);
  // The backstop: a preview is never a version of the sealed artifact, whatever named that target.
  if (trigger === "preview" && sealed && artifactId === text(target.artifact_id).trim()) {
    throw fail("preview_into_live", PREVIEW_INTO_LIVE_TEXT);
  }
  // The one path where go-live can still overtake this write: a preview of a report that was unsealed a
  // moment ago writes into the artifact a go-live will seal (see the guard in `extraStatements`).
  const previewOnPrimary = trigger === "preview" && !sealed;
  const links = normalizeAllowedLinks(allowedLinks, () => {
    if (deps != null && typeof deps.log === "function") deps.log("allowed_links_truncated", { runId: run.id, max: MAX_ALLOWED_LINKS });
  });
  const design = rt.design ?? null;
  // LANE A (BACKLOG 128): ANCHOR THE ARTIFACT IN THE HOST RECORD BEFORE ITS VERSION BATCH. The anchor says
  // "this artifact is a report's" outside bot-writable crow.db, so deleting the `report_versions` rows (or
  // dropping and recreating the reports tables) can no longer make it look like an ordinary page. Before
  // the batch, never after: an anchor on its own never hurts (once a report's, always a report's) while a
  // version row with no anchor is a row a bot could delete unnoticed.
  //
  // A WRITE THAT FAILS FAILS THE RUN (lane B, MED B), the way a mail seal that cannot be written mails
  // nothing: a lock timeout, a record at its cap, a corrupt or missing record — the anchor is the proof
  // this whole path exists for, so a run that could not make one writes NO version and NO `report_versions`
  // row. The fixed internal code `seal_failed` is reused (the run settles `failed` with that word, like
  // `state_write_failed` above: never owner wording). A process with no record installed (the seam absent)
  // is not this rule's: it cannot write one at all, and the rows keep deciding exactly as before.
  //
  // The VERSION anchor after the batch stays best-effort (see below): a missed version record is only
  // stricter. KNOWN LIMIT (lane A LOW, accepted): a fake `report_versions` row can still EXTEND a real
  // anchor with a range or a report id, which makes that artifact unavailable (its rows must account for
  // every anchored version). It fails closed: nothing a bot writes makes an anchored artifact ordinary.
  if (artifactTrustInstalled() && !recordReportArtifact(artifactId, report.id)) {
    throw fail("seal_failed");
  }
  // The chart cap, from the mode the run's own document check was judged by (`documentLimitsFor`,
  // `blocks/run-recipe.js`): the verified live set's word when there is one, else the row being written.
  // A dashboard alone names its number to the renderer; every other mode leaves the renderer's twelve.
  const specsLimit = isDashboardMode(deliveryModeOf(live && typeof live === "object" ? live : target))
    ? DASHBOARD_SPECS_PER_VERSION
    : null;
  // The same write, twice at most: the second attempt is the SAME batch and the SAME map row with the
  // Design kit dropped, so every fence stays code (the exact pre-kit render).
  const add = (attemptDesign) => rt.store.addVersion(db, rt.blobs, {
    artifactId,
    source,
    actor: { kind: "session" },
    untrusted: true,
    changeNote: changeNoteFor(run),
    specsLimit,
    extraStatements: (n) => {
      const args = [artifactId, n, report.id, run.id, trigger, JSON.stringify(links), clockOf(deps)];
      if (!previewOnPrimary) {
        return [{ sql: REPORT_VERSION_INSERT, args }];
      }
      // The map row IS the race guard here: its report_id comes from a subquery that answers NULL once
      // the report carries a seal, so the NOT NULL column aborts the batch and the version rolls back
      // with it. No second insert: on this path this row is the version's only `report_versions` row.
      return [{
        sql: `INSERT INTO report_versions
                (artifact_id, n, report_id, run_id, "trigger", allowed_links_json, created_at)
              VALUES (?, ?, (SELECT id FROM reports WHERE id = ? AND live_seal IS NULL AND live_rev IS NULL),
                      ?, ?, ?, ?)`,
        args,
      }];
    },
  }, { markdownBlocks: rt.markdownBlocks, design: attemptDesign });
  let written;
  let chartFallback = false;
  try {
    written = await add(design);
  } catch (err) {
    // Only a constraint refusal that a re-read explains is the race; every other failure, and a report
    // that reads back unsealed (or gone), is rethrown exactly as the store threw it.
    if (previewOnPrimary && isConstraintFailure(err)) {
      let now = null;
      try { now = await getReport(db, report.id); } catch { now = null; }
      if (hasSeal(now)) throw fail("preview_into_live", PREVIEW_INTO_LIVE_TEXT);
      // The guard subquery answers NULL for a report row that is gone, so the NOT NULL column refuses the
      // map row and the version rolls back with it. The report is not sealed: it is not there at all, and
      // the caller is told that instead of a database constraint's own message.
      if (now == null) throw fail("not_found", "report");
    }
    // ONE BAD CHART DOES NOT FAIL THE RUN (see the header): the chart could not be drawn, so the run is
    // written WITHOUT the kit — every fence a code block, exactly as before the kit existed — and the run
    // carries `CHART_FALLBACK_NOTE`. Retried ONCE, and only when a kit was there to drop: a document the
    // renderer will refuse whatever it is handed, and every other code, is rethrown as the store threw it.
    if (design == null || !CHART_FALLBACK_RENDER_CODES.includes(text(err == null ? "" : err.code))) throw err;
    written = await add(null);
    chartFallback = true;
  }
  const n = Number(written.n);
  // The map row is written by the batch; a store that ignored `extraStatements` wrote the version
  // without it, and a run whose version no row claims is reported instead of silently recorded.
  if (!(await reportVersionFor(db, artifactId, n))) {
    throw fail("artifacts_outdated", ARTIFACTS_OUTDATED_TEXT);
  }
  // ...and only NOW is the version anchored (lane A): the row is committed, so a crash between the two
  // leaves a row with no record (harmless — the row is stricter, and the row-driven judgement still runs),
  // while a recorded n whose row is gone is the damage the readers refuse on.
  recordReportVersion(artifactId, report.id, n);
  return {
    n,
    chartFallback,
    filesJson: typeof written.filesJson === "string" ? written.filesJson : null,
    artifactId,
  };
}

/* ------------------------------------------------------------------------ the seam */

/**
 * The document a run's result carries: `{markdown, title?, assets?}`, a markdown string, or nothing. A
 * document that brings its own assets (a map block's SVG plot) keeps them, so the version carries the
 * files its markdown refers to; nothing else about the document is touched here.
 */
function sourceFromResult(report, result) {
  const fallbackTitle = titleOf(report);
  const doc = result == null ? null : result.document;
  const titleOfDoc = (value) => text(value).replace(/\s+/g, " ").trim();
  if (typeof doc === "string" && doc.trim()) return { markdown: doc, title: fallbackTitle };
  if (doc && typeof doc === "object" && typeof doc.markdown === "string" && doc.markdown.trim()) {
    const source = { markdown: doc.markdown, title: titleOfDoc(doc.title) || fallbackTitle };
    if (Array.isArray(doc.assets) && doc.assets.length) source.assets = doc.assets;
    const itemAnchors = readItemAnchors(doc.itemAnchors);
    if (itemAnchors.length) source.itemAnchors = itemAnchors;
    return source;
  }
  return { markdown: `# ${fallbackTitle}\n\nNo new items this run.`, title: fallbackTitle };
}

/**
 * The `writeVersion` seam the run engine takes (`servers/gateway/reports/run.js` step 5).
 *
 * It answers `{artifactVersion: n}`, which the run row stores, and it takes the artifact from the
 * VERIFIED live set when there is one: a scheduled or manual run executes what the owner approved, so its
 * version belongs to the approved artifact. A live set with no artifact id is `artifact_unsealed`, never
 * a fresh artifact. A PREVIEW never takes the live set's artifact, even when a caller hands one in: the
 * bridge routes it to the report's preview artifact (`ensurePreviewArtifact`), and the row's own
 * primary artifact when nothing is sealed. Whichever artifact the write chose, its id rides back in the
 * answer, because the run engine seals it: a preview seal names the version it wrote exactly as a real
 * run's does, so the owner's run page can verify that version's manifest and inline its drawings.
 *
 * `warnings` is what the run engine records beside the blocks' own advisory notes (it fails no run and is
 * recorded as `blockLog.warnings` on the run row): one `{source, message}` entry carrying
 * `CHART_FALLBACK_NOTE` when the version fell back to code because a chart could not be drawn, and an
 * empty list otherwise.
 *
 * @param {object} [deps] the bridge deps (`artifacts` in a test, `db` for the loader's own client)
 * @returns {Function} `(db, {report, run, live, result}) => Promise<{artifactVersion: number,
 *   artifactId: string|null, markdown: string, itemAnchors: {anchor: string, label: string}[],
 *   allowedLinksJson: string, warnings: {source: string, message: string}[]}>` (`artifactId` is the
 *   artifact the version was written into, for a preview too)
 */
export function makeWriteVersion(deps = {}) {
  return async function writeVersion(db, { report, run, live, result } = {}) {
    const preview = text(run == null ? "" : run.trigger) === "preview";
    let target = report;
    if (live && !preview) {
      const liveArtifactId = text(live.artifactId).trim();
      if (!liveArtifactId) {
        throw fail("artifact_unsealed", "This report is live without an artifact. Go live again.");
      }
      target = { ...report, artifact_id: liveArtifactId };
    }
    const source = sourceFromResult(report, result);
    const allowedLinks = result == null ? [] : result.allowedLinks;
    // The live set rides down with the write because the version's chart cap is decided from it
    // (`writeRunVersion`: `documentLimitsFor`'s own subject). A preview has no approved mode to read, so it
    // names none and the row it writes for decides.
    const {
      n, chartFallback, filesJson: writtenFiles, artifactId: wroteTo,
    } = await writeRunVersionWithNote(db, deps, {
      report: target, run, source, allowedLinks, live: preview ? null : live,
    });
    // The artifact id is the live set's for an approved run (never a fresh read of the row). A PREVIEW is
    // never sealed, but its version still lives in ONE artifact — the report's own preview artifact when
    // the report carries a go-live seal, else its primary one — and the write answered which: the seal
    // names it, so the owner's run page can verify the version's manifest and inline its drawings.
    const artifactId = live && !preview ? text(target.artifact_id).trim() : text(wroteTo).trim();
    // What was written, as the run engine seals it for a later resend (`mail-seal.js`): the version's
    // markdown, its per-item anchors (`source.itemAnchors`, the list `sourceFromResult` already re-checked)
    // and the exact `allowed_links_json` text the map row stored. `warnings` rides along so the
    // engine records the fallback on the run, where the owner's run history counts it.
    // The manifest is the exact text the store inserted, handed back by the write itself: never a
    // re-read of the row, which a bot could rewrite right after the batch. An installed store that does
    // not hand it back leaves it null, and the seal then refuses this version (fail closed).
    const filesJson = artifactId ? writtenFiles : null;
    return {
      artifactVersion: n,
      artifactId,
      markdown: source.markdown,
      // The anchors the version was written WITH, sealed by the engine from these very values: a resend
      // lists them only when the sealed digest still matches the stored `source_json`.
      itemAnchors: readItemAnchors(source.itemAnchors),
      filesJson,
      allowedLinksJson: JSON.stringify(normalizeAllowedLinks(allowedLinks)),
      warnings: chartFallback ? [CHART_FALLBACK_WARNING] : [],
    };
  };
}

/* -------------------------------------------------------------------- attribution reads */

/**
 * The `report_versions` row for one artifact version, or null when the owner made that version.
 *
 * The dashboard and the report page show "Report run" for a version this answers for, never "you".
 *
 * @param {object} db
 * @param {string} artifactId
 * @param {number} n
 * @returns {Promise<object|null>}
 */
export async function reportVersionFor(db, artifactId, n) {
  if (typeof artifactId !== "string" || !artifactId) return null;
  const version = Number(n);
  if (!Number.isInteger(version)) return null;
  const { rows } = await db.execute({
    sql: `SELECT artifact_id, n, report_id, run_id, "trigger", allowed_links_json, created_at
            FROM report_versions WHERE artifact_id = ? AND n = ?`,
    args: [artifactId, version],
  });
  return rows[0] ?? null;
}

/**
 * Whether a version was written by a report run.
 *
 * A read that fails answers false: attribution falls back to the artifact store's own answer, and a
 * caller rendering a page is never taken down by this lookup.
 *
 * @param {object} db
 * @param {string} artifactId
 * @param {number} n
 * @returns {Promise<boolean>}
 */
export async function isReportVersion(db, artifactId, n) {
  try {
    return (await reportVersionFor(db, artifactId, n)) !== null;
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------ recipient version pinning */

/**
 * The newest version of a report artifact that a recipient may be shown, or null.
 *
 * It is the highest `report_versions` row for the artifact whose trigger is not `preview` AND whose
 * version still exists in `artifact_versions`: a preview must never be handed to a recipient, and a real
 * run whose version retention has since pruned is skipped rather than named.
 *
 * THE PINNING RULE: every recipient-facing or default render of a report artifact (PR 5/6a: the
 * recipient view, the daily link, a link in a mail) MUST pin `latestRecipientVersion` or the exact
 * version that was sent, and NEVER the artifact's `current_version`. On a report that was live before a
 * preview ran, the primary artifact can hold a draft-time preview at current (a preview written before
 * the report was ever sealed), and `current_version` is also not a promise: retention, a proposed
 * version or an owner edit can move it. A read that fails throws rather than answering null-as-current;
 * a caller with nothing to pin shows no report instead of guessing.
 *
 * @param {object} db
 * @param {string} artifactId
 * @returns {Promise<number|null>}
 */
export async function latestRecipientVersion(db, artifactId) {
  if (typeof artifactId !== "string" || !artifactId) return null;
  const { rows } = await db.execute({
    sql: `SELECT MAX(rv.n) AS n
            FROM report_versions rv
            JOIN artifact_versions av ON av.artifact_id = rv.artifact_id AND av.n = rv.n
           WHERE rv.artifact_id = ? AND rv."trigger" <> 'preview'`,
    args: [artifactId],
  });
  const n = rows[0] == null ? null : rows[0].n;
  return n == null ? null : Number(n);
}

/**
 * May a recipient be shown this version of this report artifact?
 *
 * True only for a version a report run wrote under a trigger that is not `preview`. A version the owner
 * made, a version with no `report_versions` row, and a preview all answer false: the first two were
 * never run content a report sent, and a preview was never sent at all. The pinning rule in
 * `latestRecipientVersion` says which version to render; this is the check that the version a caller
 * already holds is one a recipient may see.
 *
 * @param {object} db
 * @param {string} artifactId
 * @param {number} n
 * @returns {Promise<boolean>}
 */
export async function isRecipientSafeVersion(db, artifactId, n) {
  const mapped = await reportVersionFor(db, artifactId, n);
  if (!mapped) return false;
  return text(mapped.trigger) !== "preview";
}