/**
 * Private boundary layers, RE-JUDGED: the one place that answers "does this report — or the run whose version
 * an artifact carries — name a boundary set whose receipt says its audience is private, judged against the
 * receipts as they stand NOW?".
 *
 * WHY THIS EXISTS. `reports/private-layers.js` decides at RUN TIME whether a private set may be drawn (the
 * block refuses it unless the delivery could never mint a public link) and records the answer in the run's
 * mail seal (`privateLayers`, `mail-seal.js`). That answer is a fact about one moment. A receipt can change
 * afterwards: `node scripts/cli/boundary-set.mjs add … --private --replace` over a set that was ordinary until
 * then turns every run that already drew it into a run whose map may not be handed out. Three surfaces read a
 * stored artifact or a stored recipe long after the run, and each has to re-ask the question rather than
 * trust a flag written earlier:
 *
 *   - a public report link (`reports/links.js` `mintLinkToken`/`resolveLinkToken`, and the public door): a run
 *     sealed before its set became private must stop opening a page, exactly like a run sealed with
 *     `privateLayers: true`;
 *   - the Artifacts bundle (the owner's grant of a report artifact to a bot, a feedback round, a delivery,
 *     and a connected session's read): a report artifact carries the drawn map, so it may not reach a bot or
 *     a session either;
 *   - the owner's own boundary-set CLI, which names the published blog posts whose dashboards draw the set the
 *     owner has just marked private.
 *
 * WHAT IS JUDGED, IN THIS ORDER — SEALED DATA FIRST. One run is judged by what it SAID it did, under the MAC:
 *
 *   1. its sealed `privateLayers: true` is a refusal, full stop;
 *   2. otherwise its sealed `boundarySets` (every set the run DREW, private or not) is judged against the
 *      receipts as they are NOW — a set the receipt now calls private, a receipt that cannot be read, a
 *      TOMBSTONED id (`private-layers.js`) and an id nothing can account for are all refusals, and a run
 *      whose every sealed set is still ordinary is allowed on that evidence alone;
 *   3. otherwise (a record sealed before `boundarySets` existed, or a run that drew no map at all) the run is
 *      judged the old way: the report's CURRENT recipe and EVERY stored `report_recipe_revisions` row of that
 *      report, each judged against the current receipts, plus the run's own `recipe_rev` having to exist.
 *
 * THE RESIDUAL, SAID OUT LOUD. Step 3 reads rows a contained bot can write — `report_runs.recipe_rev`,
 * `report_recipe_revisions.recipe_json`, `reports.recipe_json` — which is the known limit of this design: a
 * bot with crow.db write access can make a step-3 judgement CLEANER than the truth (it can repoint a run at a
 * revision that draws nothing). It cannot do that to a run whose seal carries `boundarySets` (step 2), because
 * that list is inside the MAC: that is exactly why new runs seal it. Sealing the boundary sets of runs from
 * before this key existed is not possible — the record is a fact about a run that has already finished.
 *
 * The RELEASE question (`nonOwnerReleaseRefusal`, backlog 142) no longer reads `report_runs.recipe_rev` at all:
 * the revision a release is scoped to comes from the run's VERIFIED seal (a seal naming none is
 * `RECIPE_UNREADABLE`), so the residual above is now only step 3's drawing judgement, never the revision a
 * bot or a session is judged against.
 *
 * FAIL CLOSED, in the only direction that matters: a set whose receipt is present and cannot be read, a
 * tombstone file that cannot be read (EVERY set is then private), a recipe revision row that is gone or does
 * not parse, a report row that is gone, and a report with no project at all (there is then no folder to read a
 * receipt from, so every set its recipe names counts as private) are all REFUSALS. A record that is THERE and
 * cannot be verified is a refusal too, for every reader: a record a bot edited is not a fact to fall back
 * from. A report whose recipe names no set is never refused — that is the ordinary case, and most reports
 * draw no map at all.
 *
 * HOW THE SEAL IS READ HERE. Through `servers/shared/reports-seal-seam.js`, never by parsing the record: this
 * module is on the artifacts bundle's load path, and `mail-seal.js` holds the MAC key
 * (`servers/shared/token-mac.js`, host-only, `tests/bot-seed-import-guard.test.js`). The seam's verifier is
 * the real `readSealedRun`, installed by `mail-seal.js` when the gateway loads it; in a process where it is
 * not installed nothing here can verify a seal, and a NON-OWNER reader is refused (an owner read is not).
 *
 * A NON-OWNER READER (`{nonOwner: true}` — a bot's access, a connected session, a list, a find, a round, a
 * delivery) is held to one more rule: every report artifact VERSION it can reach must be accounted for by a
 * seal that verifies and names that exact version. A version with no `report_versions` row, a missing seal
 * row, or a seal whose MAC fails is a REFUSAL there — a bot that deletes the map row must not turn a report
 * artifact into an ordinary one. The owner's own reads take the same judgements but not that rule: the owner
 * made the artifact, and a report half that cannot be read must not lock the owner out of it.
 *
 * NOTHING HERE WRITES ANYTHING, and nothing here holds a key.
 */
import { boundaryDirFor } from "../../shared/boundary-sets.js";
import {
  REPORTS_LINKS_TABLES, REPORTS_PICKUP_TABLES, REPORTS_RUNS_TABLES, REPORTS_SEND_TABLES, REPORTS_STEPS_TABLES,
  REPORTS_TABLES, REPORTS_VERSIONS_TABLES,
} from "../../shared/reports-schema.js";
import { readVerifiedRunSeal } from "../../shared/reports-seal-seam.js";
import { notePrivateLayerAsk, releaseCovers } from "../../shared/private-release-seam.js";
// Lane A (backlog 128): the host ANCHOR that says this artifact is a report's, whatever bot-writable
// crow.db says. Reached through the import-free seam, like every other host proof here.
import { ANCHOR_DAMAGED, ANCHOR_ORDINARY, ANCHOR_REPORT, ANCHOR_UNLISTED, reportArtifactAnchor } from "../../shared/report-anchor.js";
import { PRIVATE_LAYER, boundarySetReceipt, privateSetInRecipe, sealedSetAudience } from "./private-layers.js";
import { reportIsPrivate } from "./private-only.js";

/**
 * The reason a surface refuses: a private boundary layer, as the send log and the reports block already name
 * it. Re-exported here so a refusal reads the same word everywhere.
 */
export { PRIVATE_LAYER };

/** A recipe that is not there or does not parse: this module cannot prove the run drew no private set. */
export const RECIPE_UNREADABLE = "recipe_unreadable";

/** A run's sealed record is there and cannot be read: nothing here can say what the run drew. */
export const SEAL_UNREADABLE = "seal_unreadable";

/** One report artifact version no seal accounts for (its mapping row is gone, or the seal names another). */
export const VERSION_UNSEALED = "version_unsealed";

/** The report belongs to a private-reports-only project: nothing may leave Crow from it, at any destination. */
export const PRIVATE_ONLY_PROJECT = "private_only_project";

/**
 * The AI-facing refusal a bot or a connected session is answered with (approved string 6). Static: error text
 * reaches a caller's wire ungated, so it may never carry a value from a row.
 */
export const PRIVATE_LAYER_BOT_TEXT =
  "The owner has to allow this report's private map layers for you first; they have been asked.";

/** The AI-facing refusal for a private-reports-only project (approved string 10). Static, for the same reason. */
export const PRIVATE_ONLY_PROJECT_TEXT = "This project is private-only, so its reports can't leave Crow.";

/** The report (or the run) a caller named is gone: a decision about a row that is not there is a refusal. */
export const REPORT_GONE = "report_gone";

/**
 * The one sentence an owner-facing refusal carries (the code word is `PRIVATE_LAYER`; the panels translate it
 * for their own language, so this is the English fallback a JSON client reads).
 */
export const PRIVATE_LAYER_OWNER_TEXT =
  "This artifact comes from a report that draws a private map layer, so it can't be sent to a bot.";

/**
 * The `report_state` key prefix a run's mail seal lives under (`reports/mail-seal.js` `mailSealKey`). Spelled
 * out rather than imported: mail-seal.js holds the MAC key, and the artifacts bundle (which reads this
 * module) may never load it. A test pins the two spellings together.
 */
export const MAIL_SEAL_KEY_PREFIX = "mail_seal:";

/** The `report_state` key one run's sealed record lives under. */
export function mailSealKeyOf(runId) {
  return MAIL_SEAL_KEY_PREFIX + text(runId);
}

function text(value) {
  if (value == null) return "";
  return typeof value === "string" ? value : String(value);
}

/** A report's project id as a boundaries folder needs it: a positive whole number, else null. */
function projectIdOf(value) {
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function isMissingTable(err) {
  return /no such table/i.test(String(err == null ? "" : (err.message ?? err)));
}

/** Every table `servers/shared/reports-schema.js` creates: the reports half of crow.db, named once. */
const REPORTS_HALF_TABLES = Object.freeze([
  ...REPORTS_TABLES, ...REPORTS_RUNS_TABLES, ...REPORTS_VERSIONS_TABLES, ...REPORTS_SEND_TABLES,
  ...REPORTS_STEPS_TABLES, ...REPORTS_LINKS_TABLES, ...REPORTS_PICKUP_TABLES,
]);

/**
 * The migration ids that CREATE the reports half (`scripts/migrations/003[1-5]-reports-*.mjs` and
 * `0042-reports-pickup.mjs`). The runner's bookkeeping row for any one of them still says this install HAS a
 * reports half after a bot has dropped every one of its tables.
 */
const REPORTS_HALF_MIGRATIONS = Object.freeze([
  "0031-reports-core", "0032-reports-runs", "0033-reports-versions", "0034-reports-send",
  "0035-reports-steps", "0042-reports-pickup",
]);

/**
 * DOES THIS INSTALL HAVE A REPORTS HALF AT ALL? One table of it still there (`sqlite_master`), or a reports
 * migration on file in the runner's bookkeeping, is a yes.
 *
 * This is what makes a MISSING reports table mean something (#366 R4): an instance whose crow.db was built
 * with the reports half and then had a table dropped from it is refusing a non-owner reader on evidence a bot
 * destroyed, while an instance that never had the reports half at all — an artifacts-only database — keeps the
 * ordinary answer its own ordinary artifacts have always had. One marker is not enough on its own:
 * `report_versions` missing is exactly what an artifacts-only store answers too.
 *
 * Never throws, and answers TRUE (the refusing reading) on any read it did not expect: a catalogue nobody can
 * read says nothing, so a non-owner is never handed an artifact on it. The one read that answers FALSE is the
 * bookkeeping table not being there — the migration runner creates it lazily, so its absence means no
 * migration ever ran here.
 */
async function reportsHalfPresent(db) {
  try {
    const tables = await db.execute({
      sql: `SELECT 1 AS n FROM sqlite_master
             WHERE type = 'table' AND name IN (${REPORTS_HALF_TABLES.map(() => "?").join(", ")})
             LIMIT 1`,
      args: [...REPORTS_HALF_TABLES],
    });
    if (Array.isArray(tables?.rows) && tables.rows.length) return true;
  } catch {
    return true;
  }
  try {
    const migrated = await db.execute({
      sql: `SELECT 1 AS n FROM schema_migrations
             WHERE id IN (${REPORTS_HALF_MIGRATIONS.map(() => "?").join(", ")})
             LIMIT 1`,
      args: [...REPORTS_HALF_MIGRATIONS],
    });
    return Array.isArray(migrated?.rows) && migrated.rows.length > 0;
  } catch (err) {
    return !isMissingTable(err);
  }
}

/**
 * What a MISSING reports table means to a NON-OWNER reader: a refusal (`VERSION_UNSEALED`) when this install
 * has a reports half, and nothing (`null`, the ordinary-artifact answer) when it never had one.
 *
 * THE ANCHOR DECIDES FIRST (lane A, backlog 128). Post-era (and with the marker absent, which fails
 * closed) a NON-OWNER reader is answered by the host anchor: an artifact it calls ordinary is ordinary —
 * nothing names it a report's, so there is no reports half to miss — and every other answer here is a
 * refusal, because a table no one can read must never hand an artifact out. `reportsHalfPresent` is the
 * PRE-ERA fallback only: it reads bot-writable tables and bookkeeping, so it can answer nothing about a
 * home whose record has converted (`servers/shared/report-anchor.js`).
 */
async function missingReportsTableRefusal(db, anchor = null) {
  const decided = anchor
    && [ANCHOR_REPORT, ANCHOR_DAMAGED, ANCHOR_ORDINARY, ANCHOR_UNLISTED].includes(anchor.decision);
  if (decided) return anchor.decision === ANCHOR_ORDINARY ? null : VERSION_UNSEALED;
  return (await reportsHalfPresent(db)) ? VERSION_UNSEALED : null;
}

/**
 * One read, saying which kind of failure it was: `{rows}` for an answer, `{missing: true}` when the TABLE is
 * not there (`DROP TABLE` on bot-writable crow.db — a database that never had a reports half at all answers the
 * same way), `{error: true}` for anything else, which every caller treats as a refusal. What a missing TABLE
 * means is the caller's rule: an ordinary artifact to the OWNER's own reads, and to a NON-OWNER reader a
 * refusal (`reportsHalfPresent`) when this install has a reports half at all (#366).
 */
async function read(db, sql, args) {
  try {
    const result = await db.execute({ sql, args });
    return { rows: Array.isArray(result?.rows) ? result.rows : [] };
  } catch (err) {
    return isMissingTable(err) ? { missing: true } : { error: true };
  }
}

/** A parsed recipe object, or null when the text is not one (an unreadable recipe, never "no blocks"). */
function parseRecipe(recipeText) {
  if (typeof recipeText !== "string" || !recipeText) return null;
  let parsed;
  try {
    parsed = JSON.parse(recipeText);
  } catch {
    return null;
  }
  if (parsed == null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  return parsed;
}

/** The boundaries folder of a report's project, or null when the row names none (every set then private). */
export function boundariesDirOf(projectId) {
  const id = projectIdOf(projectId);
  return id == null ? null : boundaryDirFor(id);
}

/**
 * One recipe TEXT, judged against the receipts as they are now: the private set it names, or null.
 *
 * @param {string} recipeText a parsed-then-stored recipe (`reports.recipe_json`)
 * @param {*} projectId the report's own project
 * @returns {{refusal: string}|{set: string|null}} `refusal` when the recipe cannot be read at all
 */
export function judgeRecipeText(recipeText, projectId) {
  const recipe = parseRecipe(recipeText);
  if (!recipe) return { refusal: RECIPE_UNREADABLE };
  return { set: privateSetInRecipe(recipe, boundariesDirOf(projectId)) };
}

/** The report's own row as this module needs it: its id, project and current recipe. */
async function reportRow(db, reportId) {
  const found = await read(db,
    "SELECT id, project_id, recipe_json, title FROM reports WHERE id = ?", [text(reportId)]);
  if (found.missing) return { refusal: REPORT_GONE };
  if (found.error) return { refusal: RECIPE_UNREADABLE };
  const row = found.rows[0];
  if (!row) return { refusal: REPORT_GONE };
  return { row };
}

/**
 * THE REPORT'S CURRENT RECIPE, against the receipts as they are now. This is the rule for a surface that
 * reads a report rather than a run: a report whose recipe draws a private set may not be handed to a bot, a
 * session or a blog page, whatever an older run said.
 *
 * @param {object} db a libsql-shaped client
 * @param {string} reportId
 * @returns {Promise<string|null>} a refusal code, or null when the report names no private set
 */
export async function reportRecipeRefusal(db, reportId) {
  const id = text(reportId);
  if (!id) return REPORT_GONE;
  const found = await reportRow(db, id);
  if (found.refusal) return found.refusal;
  const { set, refusal } = judgeRecipeText(found.row.recipe_json, found.row.project_id);
  return refusal || (set ? PRIVATE_LAYER : null);
}

/**
 * STEP 3, the residual one: the report's current recipe AND every stored revision of it, plus the run's own
 * revision having to exist. Used for a run whose seal carries no `boundarySets` (sealed before the key
 * existed, or a run that drew no map), and for a run with no sealed record at all — a preview run sealed
 * before a preview's seal carried its version, and an older run that may predate the seal.
 *
 * The rows this reads are bot-writable — that is the known limit, written down in this module's header. The
 * direction is still fail closed: an unreadable recipe, a missing revision row and a missing report are all
 * refusals; only a bot that can write crow.db AND steer every one of these rows can make a run look cleaner
 * than it is.
 *
 * @param {object} db
 * @param {{reportId: string, projectId: *, recipeText: *, recipeRev: *, revisions: object[]}} input
 * @returns {string|null}
 */
async function residualRefusal({ projectId, recipeText, recipeRev, revisions }) {
  const current = judgeRecipeText(recipeText, projectId);
  if (current.refusal) return current.refusal;
  if (current.set) return PRIVATE_LAYER;

  const rev = Number(recipeRev);
  if (Number.isSafeInteger(rev) && rev > 0) {
    // A run that names a revision nothing can show is refused: this module will not assume an unknown
    // recipe drew nothing.
    if (!revisions.some((row) => Number(row.rev) === rev)) return RECIPE_UNREADABLE;
  }
  for (const row of revisions) {
    const judged = judgeRecipeText(row.recipe_json, projectId);
    if (judged.refusal) return judged.refusal;
    if (judged.set) return PRIVATE_LAYER;
  }
  return null;
}

/**
 * ONE RUN, judged by what it SEALED and then (only when there is nothing sealed to judge) by its recipe rows.
 *
 * @param {object} db a libsql-shaped client
 * @param {{reportId: string, runId: string, nonOwner?: boolean}} input `nonOwner` makes a run whose seal
 *   cannot be verified a refusal even when no record is there at all
 * @returns {Promise<string|null>} a refusal code, or null when nothing private is named
 */
export async function runPrivateLayerRefusal(db, { reportId, runId, nonOwner = false } = {}) {
  const id = text(reportId);
  const run = text(runId);
  if (!id || !run) return REPORT_GONE;
  const found = await read(db,
    `SELECT recipe_rev FROM report_runs WHERE id = ? AND report_id = ?`, [run, id]);
  if (found.missing) return REPORT_GONE;
  if (found.error) return RECIPE_UNREADABLE;
  const runRow = found.rows[0];
  if (!runRow) return REPORT_GONE;
  const report = await reportRow(db, id);
  if (report.refusal) return report.refusal;
  const dir = boundariesDirOf(report.row.project_id);

  // ── 1 and 2: WHAT THE RUN SAID IT DREW, under the MAC.
  const sealed = await readVerifiedRunSeal(db, { reportId: id, runId: run });
  if (sealed.ok) {
    const fields = sealed.fields;
    if (fields.privateLayers === true) return PRIVATE_LAYER;
    const sets = Array.isArray(fields.boundarySets) ? fields.boundarySets : [];
    if (sets.length) {
      // Judged by the sets it DREW and by nothing a bot can rewrite: an ordinary set the recipe also names
      // today is not a reason to refuse, and a sealed set that is private now is a reason even when every
      // recipe row has been repointed.
      for (const setId of sets) {
        if (sealedSetAudience(dir, setId)) return PRIVATE_LAYER;
      }
      return null;
    }
  } else if (sealed.reason !== "unsealed" || nonOwner) {
    // A record that is there and does not verify is a refusal for everyone (a bot edited it, so it is not a
    // fact to fall back from), and a NON-OWNER reader is refused even when there is no record at all.
    return SEAL_UNREADABLE;
  }

  // ── 3: THE RESIDUAL — the recipe rows (see the header: bot-writable, and the known limit of this design).
  const revisions = await read(db,
    "SELECT rev, recipe_json FROM report_recipe_revisions WHERE report_id = ?", [id]);
  if (revisions.missing || revisions.error) return RECIPE_UNREADABLE;
  return residualRefusal({
    projectId: report.row.project_id,
    recipeText: report.row.recipe_json,
    recipeRev: runRow.recipe_rev,
    revisions: revisions.rows,
  });
}

/**
 * THE RECIPE REVISION ONE RUN USED, against the receipts as they are now — the name the report surfaces
 * (a link mint, a link resolve, the public door) have always called. It is `runPrivateLayerRefusal`: the
 * sealed `boundarySets` when the run has them, the recipe rows only for an older record.
 *
 * @param {object} db a libsql-shaped client
 * @param {{reportId: string, runId: string}} input
 * @returns {Promise<string|null>} a refusal code, or null when nothing private is named
 */
export async function runRecipeRefusal(db, { reportId, runId } = {}) {
  return runPrivateLayerRefusal(db, { reportId, runId });
}

/**
 * DOES THIS RUN'S SEALED RECORD SAY IT DREW A PRIVATE LAYER? Answered from the VERIFIED record: a record
 * that is there and does not verify is `SEAL_UNREADABLE` (never "no"), and a record that is simply not there
 * says nothing (a preview run sealed before a preview's seal carried its version, and a version written before
 * the seal existed, have nothing to say — the run judgement above is the check that covers those).
 *
 * @param {object} db a libsql-shaped client
 * @param {{reportId: string, runId: string}} input
 * @returns {Promise<string|null>} a refusal code, or null
 */
export async function sealedPrivateLayerRefusal(db, { reportId, runId } = {}) {
  const id = text(reportId);
  const run = text(runId);
  if (!id || !run) return null;
  const sealed = await readVerifiedRunSeal(db, { reportId: id, runId: run });
  if (sealed.ok) return sealed.fields.privateLayers === true ? PRIVATE_LAYER : null;
  return sealed.reason === "unsealed" ? null : SEAL_UNREADABLE;
}

/**
 * Tell the owner a bot or a session asked, and remember the question for the owner's page. Never throws, and
 * never carries a value from the request: the destination came from the actor the artifacts bundle verified,
 * the artifact version is the one the run's VERIFIED seal names, and the layer titles are the receipts' own,
 * through `safeText` in the notices module.
 */
async function askOwnerForPrivateLayer(db, {
  report, runId, destination, recipeRev, drawn, artifactId, n,
}) {
  try {
    await notePrivateLayerAsk({
      db,
      report,
      runId: text(runId),
      destination: text(destination),
      recipeRev,
      artifactId: text(artifactId),
      n: Number.isInteger(Number(n)) ? Number(n) : null,
      layers: (Array.isArray(drawn) ? drawn : []).map((set) => ({ id: set.id, title: set.title })),
      title: text(report && report.title),
      actionUrl: `/dashboard/reports/${encodeURIComponent(text(report && report.id))}/private-layers`,
    });
  } catch {
    // The refusal stands whether or not the owner could be told.
  }
}

/**
 * THE ONE CHECK that says a run's seal NAMES one report artifact version: the record verifies (its MAC, its
 * report and its run) and its sealed `artifactId`/`n` are this version's. Nothing else about a version comes
 * from a row a bot can write (`report_versions` is bot-writable), so both the read path here and the owner's
 * release write (`private-release.js` `writeReleaseForArtifact`) ask exactly this.
 *
 * @param {object} db
 * @param {{reportId: string, runId: string, artifactId: string, n: *}} input
 * @returns {Promise<{sealed: object, names: boolean}>} `sealed` is the seam's answer (never throws)
 */
export async function sealOfVersion(db, { reportId, runId, artifactId, n } = {}) {
  const run = text(runId);
  const sealed = run
    ? await readVerifiedRunSeal(db, { reportId: text(reportId), runId: run })
    : { ok: false, reason: "unsealed" };
  const names = sealed.ok === true
    && text(sealed.fields.artifactId) === text(artifactId)
    && Number(sealed.fields.n) === Number(n);
  return { sealed, names };
}

/**
 * THE RELEASE QUESTION for a NON-OWNER reader: the run drew a private set, so may it reach `destination` at
 * the revision the run's VERIFIED SEAL names? `null` when the owner's sealed release covers it, a refusal code
 * otherwise.
 *
 * The drawn sets come from the run's VERIFIED seal (never from a bot-writable recipe row), and each one's
 * digest is the receipt as it stands NOW, so a changed receipt is not covered. A private-reports-only project
 * is refused with its own code and NO ask: nothing may leave Crow from it, so there is no choice to offer.
 *
 * SO IS THE REVISION (backlog 142): `sealed.fields.recipeRev`, never `report_runs.recipe_rev` — a bot with
 * crow.db write access could otherwise repoint the row at a revision the owner already released. A seal that
 * names no revision is `RECIPE_UNREADABLE` (and no ask is recorded: there is no revision to name).
 *
 * A record sealed before `boundarySets` existed names no set, and nothing bot-writable may stand in for it, so
 * such a version is never covered for a non-owner (see below).
 *
 * `quiet` skips the ask and the owner's notice. The OWNER's own page uses it: the question is being answered
 * there, in front of them, so nobody has to be told a bot asked — and the allow/withdraw page is where a
 * missing answer is shown.
 */
async function nonOwnerReleaseRefusal(db, { reportId, runId, destination, quiet = false } = {}) {
  const refused = await runPrivateLayerRefusal(db, { reportId, runId });
  if (!refused) return null;
  if (refused !== PRIVATE_LAYER) return refused;
  // Nobody was named: nothing can be covered for a reader this judgement cannot name.
  if (!text(destination)) return PRIVATE_LAYER;
  const report = await reportRow(db, reportId);
  if (report.refusal) return report.refusal;
  if (await reportIsPrivate(db, report.row)) return PRIVATE_ONLY_PROJECT;
  // Backlog 142: the seal is read FIRST, and the revision comes from it — never from the run's row, which a
  // contained bot can rewrite. A record that cannot be verified is the same refusal it always was.
  const sealed = await readVerifiedRunSeal(db, { reportId: text(reportId), runId: text(runId) });
  if (!sealed.ok) return SEAL_UNREADABLE;
  // The row is read ONLY to answer REPORT_GONE: a decision about a run that is not there is a refusal.
  const runFound = await read(db,
    "SELECT 1 AS present FROM report_runs WHERE id = ? AND report_id = ?", [text(runId), text(reportId)]);
  if (runFound.missing || runFound.error || !runFound.rows[0]) return REPORT_GONE;
  const recipeRev = Number(sealed.fields.recipeRev);
  if (!Number.isSafeInteger(recipeRev) || recipeRev < 1) return RECIPE_UNREADABLE;
  const dir = boundariesDirOf(report.row.project_id);
  const ids = Array.isArray(sealed.fields.boundarySets) ? sealed.fields.boundarySets : [];
  const drawn = [];
  for (const setOfRun of ids) {
    if (sealedSetAudience(dir, setOfRun) !== "private") continue;
    const receipt = boundarySetReceipt(dir, setOfRun);
    drawn.push({ id: setOfRun, title: receipt && receipt.title ? receipt.title : null,
      digest: receipt && receipt.digest ? receipt.digest : null });
  }
  // A RECORD SEALED BEFORE `boundarySets` EXISTED names no set at all, and the rows that could stand in for it
  // (`report_runs.recipe_rev` → `report_recipe_revisions.recipe_json`) are bot-writable: a bot could point
  // such a version at a revision that draws only sets the owner already released. So a NON-OWNER reader is
  // never covered on that evidence (round 3, item 4). No ask is recorded (there is no tuple to allow), but the
  // owner is TOLD: one notice, so a version that can never be allowed does not refuse in silence.
  if (!drawn.length) {
    if (!quiet) {
      await askOwnerForPrivateLayer(db, {
        report: report.row, runId, destination, recipeRev, drawn: [],
        artifactId: text(sealed.fields.artifactId), n: sealed.fields.n,
      });
    }
    return PRIVATE_LAYER;
  }
  // A set nothing can pin (no receipt, a broken file) can never be covered: there is nothing to name in a
  // release. The owner is still told, so the question does not sit in silence.
  if (drawn.some((set) => !set.digest)) {
    if (!quiet) {
      await askOwnerForPrivateLayer(db, {
        report: report.row, runId, destination, recipeRev, drawn,
        artifactId: text(sealed.fields.artifactId), n: sealed.fields.n,
      });
    }
    return PRIVATE_LAYER;
  }
  const covered = await releaseCovers(db, {
    report: report.row,
    destination,
    recipeRev,
    drawnSets: drawn.map((set) => ({ id: set.id, digest: set.digest })),
  });
  if (covered) return null;
  if (!quiet) {
    await askOwnerForPrivateLayer(db, {
      report: report.row, runId, destination, recipeRev, drawn,
      artifactId: text(sealed.fields.artifactId), n: sealed.fields.n,
    });
  }
  return PRIVATE_LAYER;
}

/**
 * ONE ARTIFACT, judged as a report artifact: is it (or any version of it) drawn from a run or a recipe that
 * names a private boundary set, and — for a NON-OWNER reader — has the owner released exactly what it drew
 * for THAT destination (`bot:<id>` or `grant:<id>`)?
 *
 * An artifact with no `report_versions` row is an ordinary artifact (a page, a document, a diagram) and is
 * answered `null` at once — the reports half of crow.db is the only thing that makes an artifact a report's —
 * unless a NON-OWNER asks and a report still names it as its primary artifact (`reports.artifact_id`): then the
 * row a bot deleted is the only thing that ever said whose artifact this is, and every version of it is
 * refused.
 *
 * A `report_versions` or `reports` TABLE that is not there is the same absence one level up (#366): crow.db is
 * bot-writable, so a contained bot can `DROP TABLE report_versions` and this instance stays report-less until
 * the next boot recreates it. A NON-OWNER reader is then refused (`version_unsealed`), never handed an
 * artifact on a missing table — ON THIS INSTALL: when any one of the reports half's tables is still there or a
 * reports migration is on file (`reportsHalfPresent`). AND THE HOST ANCHOR DECIDES FIRST (lane A, backlog 128):
 * `servers/shared/report-anchor.js` answers `report` (the record names this artifact a report's: its mapping
 * rows being gone is damage), `damaged` (refused), `ordinary` (nothing names it a report's, so an absence is
 * an absence) or `pre-era` (a home that predates the record, where `reportsHalfPresent` — bot-writable tables
 * and migration bookkeeping — is the only fallback there is). A database that never had a reports half answers
 * the same `no such table`, and its own ordinary artifacts must keep showing. The OWNER's own reads keep the old
 * rule in every case, so their own ordinary artifacts keep showing in a database with no reports half at all.
 * A version the run's own record names is judged by that record (sealed `privateLayers`, then its sealed
 * `boundarySets`), whatever its row's `trigger` says; a genuine preview — never mailed, and never one a
 * recipient or a bot may be handed — is judged by its report's current recipe.
 *
 * With `nonOwner: true` (a bot's access, a connected session, a list, a find, a round, a delivery) every
 * non-preview version must also be ACCOUNTED FOR by a seal that verifies and NAMES it: a run with no seal, a
 * seal whose MAC fails, a mapping row that is gone and a seal naming another version are all refusals. A
 * preview version is held to the same rule (a preview no verified record names counts as PRIVATE for a
 * non-owner reader): a preview run seals what it drew when it can (`run.js`), and a preview nothing vouched
 * for is not evidence a bot may be handed the map on — there is no run whose revision a release could cover.
 *
 * `destination` is the requester the caller verified (`bot:<id>` or `grant:<id>`). A non-owner judgement with
 * no destination is a refusal: nothing can be covered for a reader nobody named.
 *
 * `quiet` (owner-only callers: the artifacts panel asking whether IT must show the owner the question) skips
 * the ask record and the owner's notice — nobody is told a bot asked when the owner is the one asking.
 *
 * @param {object} db a libsql-shaped client
 * @param {string} artifactId
 * @param {{nonOwner?: boolean, destination?: string, quiet?: boolean}} [options]
 * @returns {Promise<string|null>} a refusal code, or null when the artifact may be handed out
 */
export async function artifactPrivateLayerRefusal(db, artifactId, {
  nonOwner = false, destination = "", quiet = false,
} = {}) {
  const id = text(artifactId);
  if (!id) return null;
  // Lane A (backlog 128): a NON-OWNER reader is answered by the host ANCHOR first — an artifact the record
  // names a report's is one whatever the rows say, so its mapping rows being gone (deleted, or a table
  // dropped and recreated empty, the #366 full-drop gap) is DAMAGE and not "an ordinary artifact". The
  // OWNER's own reads keep today's rule, exactly as they keep the missing-table rule below.
  const anchor = nonOwner ? await reportArtifactAnchor(db, id) : null;
  if (anchor && anchor.decision === ANCHOR_DAMAGED) return VERSION_UNSEALED;
  if (anchor && anchor.decision === ANCHOR_ORDINARY) return null;
  const found = await read(db,
    `SELECT report_id, run_id, n, "trigger" FROM report_versions WHERE artifact_id = ?`, [id]);
  // #366: a `report_versions` TABLE that is not there is not an ordinary artifact for a NON-OWNER reader ON AN
  // INSTALL THAT HAS A REPORTS HALF, who is never handed a report artifact on a bot-deletable absence (crow.db
  // is bot-writable, and `DROP TABLE` leaves this instance report-less until the next boot recreates it). The
  // OWNER's own reads keep the old rule, and so does a database that never had the reports half at all: a
  // MISSING table means nothing until `reportsHalfPresent` says this instance has one (R4).
  if (found.missing) return nonOwner ? await missingReportsTableRefusal(db, anchor) : null;
  if (found.error) return RECIPE_UNREADABLE;
  if (!found.rows.length) {
    if (!nonOwner) return null;
    // No mapping row at all. A report may still name this artifact as its own (`reports.artifact_id`, the
    // column a go-live seal covers): then the mapping row was deleted, and a bot must not be handed the
    // artifact the report's own runs wrote into. A `reports` table that is gone is the same absence (#366):
    // a non-owner gets nothing when this install has a reports half; the OWNER's own read still answers null.
    const claimed = await read(db, "SELECT 1 AS n FROM reports WHERE artifact_id = ? LIMIT 1", [id]);
    if (claimed.missing) return missingReportsTableRefusal(db, anchor);
    if (claimed.error) return RECIPE_UNREADABLE;
    return claimed.rows.length ? VERSION_UNSEALED : null;
  }
  for (const row of found.rows) {
    const reportId = text(row.report_id);
    if (!reportId) return RECIPE_UNREADABLE;
    const runId = text(row.run_id);
    // The run's record, when there is one and it verifies. A row that says `preview` is NOT taken at its
    // word: if the record names this very version, the record decides (a bot that flips `trigger` must not
    // change what the seal said), and only a version no record names is judged as the preview it claims to be.
    // The one check is `sealOfVersion` (the same one the owner's release write uses).
    const { sealed, names: sealedThisVersion } = await sealOfVersion(db, { reportId, runId, artifactId: id, n: row.n });
    if (sealedThisVersion && sealed.ok === true && text(sealed.fields.trigger) === "preview") {
      // A PREVIEW'S OWN RECORD names what the preview DREW (that is what the owner's run page reads to inline
      // its maps), but it still makes no version one a bot or a session may be handed: a preview is
      // unapproved text by definition. So the judgement stays exactly the one a preview version always got —
      // the report's current recipe for the OWNER (never locking them out of their own artifact), and
      // PRIVATE_LAYER for every non-owner reader. A row a bot FLIPS to `preview` is not this case: its seal
      // says `manual`, so the seal still decides (the test above pins that).
      if (nonOwner) return PRIVATE_LAYER;
      const refused = await reportRecipeRefusal(db, reportId);
      if (refused) return refused;
      continue;
    }
    if (sealedThisVersion) {
      const refused = nonOwner
        ? await nonOwnerReleaseRefusal(db, { reportId, runId, destination, quiet })
        : await runPrivateLayerRefusal(db, { reportId, runId });
      if (refused) return refused;
      continue;
    }
    if (text(row.trigger) === "preview") {
      // A PREVIEW VERSION NO VERIFIED RECORD NAMES counts as PRIVATE for every non-owner reader: a preview is
      // not approved mail, and nothing about it was sealed for a bot or a session to lean on. The OWNER's own
      // reads keep the old rule (judged by the report's current recipe), so a half-readable preview never
      // locks the owner out of their own artifact.
      if (nonOwner) return PRIVATE_LAYER;
      const refused = await reportRecipeRefusal(db, reportId);
      if (refused) return refused;
      continue;
    }
    if (!runId) return RECIPE_UNREADABLE;
    if (nonOwner) {
      // No verifiable record names this version and it is not a preview: a bot or a session gets nothing.
      return sealed.ok ? VERSION_UNSEALED : SEAL_UNREADABLE;
    }
    const refused = await runPrivateLayerRefusal(db, { reportId, runId });
    if (refused) return refused;
  }
  if (nonOwner) {
    // Every VERSION the artifact holds must carry a mapping row: one a bot added (or one whose row a bot
    // deleted) is a version no seal accounts for, and a bot must not be able to turn a report artifact into an
    // ordinary one by removing the row that says whose it is.
    const strays = await read(db,
      `SELECT COUNT(*) AS n FROM artifact_versions av
        WHERE av.artifact_id = ? AND av.n > 1
          AND NOT EXISTS (SELECT 1 FROM report_versions rv
                           WHERE rv.artifact_id = av.artifact_id AND rv.n = av.n)`, [id]);
    if (strays.missing || strays.error) return VERSION_UNSEALED;
    if (Number(strays.rows[0]?.n) > 0) return VERSION_UNSEALED;
  }
  return null;
}

export default artifactPrivateLayerRefusal;