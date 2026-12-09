/**
 * `publish-dashboard-post` — the OWNER CLI half of plan 64/T8: a converted case study, published back to the
 * BLOG as a DRAFT body, from the dashboards the conversion recorded.
 *
 * THIS IS AN OWNER CLI, TIER A. It is ordinary same-uid code: a process running as this Crow's own user (an
 * UNCONTAINED bot, a shell in the same account) could run it too, exactly like the other owner CLIs
 * (`scripts/data-dashboard/apply-case-studies.mjs`, `scripts/cli/sync-outbox-review.mjs`). Nothing reaches it
 * from a bot surface: no MCP registry entry, no bundle manifest, nothing under `scripts/pi-bots/` names it,
 * so a CONTAINED bot cannot call it at all.
 *
 * It runs ON THE CROW HOST, as the gateway's user, with CROW_HOME set — the same target every other owner CLI
 * resolves (`liveTargetOf`: `$CROW_HOME/data/crow.db`, realpath-checked and pinned, never guessed). It writes
 * exactly two things: PNG figures into the blog's figures bucket, and a post body — and it writes the body
 * only through the blog's own edit path (`servers/blog/post-edit.js`, the code `crow_edit_post` runs). It
 * never creates a post, never touches a slug, a title or a status, and never publishes: the post stays a
 * DRAFT, and the owner publishes it later with `crow_publish_post`.
 *
 * THE SOURCE IS EACH DASHBOARD'S LATEST SAVED RECIPE (`reports.recipe_json`), run FRESH here. No run row, no
 * version, no artifact and no mail is written: the run is `runRecipe` with the `preview` trigger, which is
 * the trigger that runs a revision nobody has taken live. A recipe's source blocks are gated on a preview, so
 * the dashboards this reads are the ones the conversion saved under the OWNER's seal (the owner chain) — a
 * dashboard a bot has since changed would be refused here rather than published unread.
 *
 * WHICH BLOCK TYPES MAY RUN — AN ALLOW-LIST, NOT A DENY-LIST (every recipe is checked BEFORE any one runs).
 * A publish is a rendering job, so it runs exactly the block types below and REFUSES THE WHOLE PUBLISH, with
 * one line naming the dashboard and the block, on any other type — a custom-step block (the one that calls
 * `servers/gateway/reports/custom-step.js`: the report's own code, in a sandbox, with network egress) and
 * every block whose run can reach the network or a step runner included:
 *
 *   - `dataset` (reads its own project's read-only dataset file, no network), and the shape blocks that only
 *     rearrange the items a source produced: `filter`, `sort`, `dedupe_seen`, `diff_last`, `enrich_lookup`,
 *     `link_template`;
 *   - the present blocks that only draw what the run already carried: `table`, `cards`, `chart`, `choropleth`,
 *     `layered_map`, `map`, `text`.
 *
 * Everything else is refused: `custom` (a step runner), `ai_commentary` and `annotate` (a model call), the
 * remote/file sources (`http_json`, `http_csv`, `rss`, `mail_alerts`, `workspace_file`), and any type this
 * build does not know at all — the list is the rule, so a type nobody has written yet is refused, never run.
 * The check is a PRE-PASS over every unit's recipe, so a study whose Part 2 carries a custom step uploads no
 * figure and touches no row: nothing is written before every dashboard has been read.
 *
 * A PRIVATE BOUNDARY SET IS REFUSED TOO, in the same PRE-PASS: a `layered_map` block whose layer or frame
 * set, or a `choropleth` block whose `boundarySet`, names a set whose receipt says `audience: "private"`
 * (`servers/shared/boundary-sets.js`, read through `servers/gateway/reports/private-layers.js`) may be drawn
 * in the owner's own reports and nowhere else, and a blog page is a public surface by definition. The refusal
 * names the dashboard and the set and writes nothing at all: no figure reaches the blog's figures bucket.
 *
 * WHICH DASHBOARDS: only the ones the CONVERSION LEDGER names (`<CROW_HOME>/secrets/
 * case-study-conversion.json`, the same file `apply-case-studies.mjs` writes). A study converted as one
 * dashboard is recorded under `"<studyId>"`; a study too large for one dashboard is recorded per part, under
 * `"<studyId>#1"`, `"<studyId>#2"`, … and becomes ONE post: Part 1's body, then Part 2's, in part order. A
 * study recorded whole is done whole (the plain key wins, exactly as the apply half reads it). The ledger
 * missing, a study with no entry, or an entry naming a dashboard that is gone are all refusals — a publish
 * never guesses which dashboard a study came from.
 *
 * THE TARGET IS THE STUDY'S EXISTING POST (`data_case_studies.blog_post_id` → `blog_posts`), and its slug is
 * kept BYTE FOR BYTE: the URL a reader already has must not move. A target that is already `published` is
 * refused ("post <id> is published; unpublish it first") — and the guard is part of the UPDATE's own WHERE
 * clause (`servers/blog/post-edit.js`), so a post published between this run's check and its write is not
 * changed either.
 *
 * A STUDY WITH NO POST GETS A NEW DRAFT ONE (owner decision Q4 = A). It used to be refused; it is now the
 * one creation this CLI performs, and only under `--apply`: a `blog_posts` row titled with the study's own
 * title, `public` like the case-study posts around it, whose body is the rendered dashboards and whose
 * `status` is whatever the column default makes it — a DRAFT, never a published row (the CLI writes no
 * status at all). Its slug is `uniqueSlug(db, generateSlug(title))`, the blog's own rule, so a study titled
 * "Chapter X" becomes `chapter-x`, or `chapter-x-2` when that slug is taken. The post id does not exist
 * until the row does, and a figure is named after the post (`p<postId>-…`), so a create runs in FOUR SHORT
 * STEPS — two of them transactions — and NONE of them holds crow.db's WRITE LOCK across a render or an upload
 * (reviewer F1). This Crow
 * shares crow.db with the gateway, whose writes wait behind a writer (busy_timeout 30 s), so one 30-40 chart
 * study drawn under `BEGIN IMMEDIATE` could stall — and then fail with SQLITE_BUSY — bot jobs, report runs,
 * sync and sessions, none of which it has anything to do with:
 *
 *   1. RENDER, NO TRANSACTION OPEN: every recipe runs and every PNG is drawn into a buffer, kept with its
 *      hash. The figure's name needs the post id, so the pictures are NOT named or uploaded yet.
 *   2. THE ROW, AND ONLY THE ROW: `BEGIN IMMEDIATE`; INSERT the draft through the blog's own `createBlogPost`
 *      with an EMPTY body; COMMIT. Nothing slow happens between those statements.
 *   3. THE FIGURES, NO TRANSACTION OPEN: each buffer is uploaded at `figures/p<newId>-<hash16>.png` — the
 *      name is only known now that the row has an id — and every upload is BOUNDED (10 s,
 *      `UPLOAD_TIMEOUT_MS`; `uploadObject`/minio's `putObject` take no AbortSignal, so the bound is a race
 *      the timeout wins, and a timeout is a failure). The body is completed from the buffers then too, which
 *      is string work, not rendering.
 *   4. THE BODY AND THE LINK, ONE MORE SHORT TRANSACTION: `BEGIN IMMEDIATE`; the body through the blog's own
 *      edit path (`editBlogPost` with `refusePublished`); `UPDATE data_case_studies SET blog_post_id = ?
 *      WHERE id = ? AND blog_post_id IS NULL`; COMMIT. If that UPDATE changes no row — a post was linked to
 *      this study while the run was preparing — it is ROLLED BACK and the run refuses, so a study never
 *      ends up named by two posts.
 *
 * ANY FAILURE AFTER STEP 2 TAKES THE DRAFT BACK OUT: an upload that fails or times out, a body over the
 * blog's limit, the link losing its race, an exception — the run DELETEs the row it just inserted
 * (`WHERE id = ? AND status <> 'published'`: it has no body and no study, so nothing could ever show it) and
 * refuses. A figure already PUT is left behind, unreferenced, which is harmless — and since both are
 * content-addressed (a figure's name is its own PNG's sha256 prefix) a later run that draws the same picture
 * writes the same object. What the CLI cannot undo is a CRASH (a kill, a power cut) between step 2 and that
 * cleanup: it can leave ONE EMPTY, UNLINKED draft post behind. Nothing ever shows it, and a re-run does not
 * reuse it — the study is still unlinked, so the re-run creates a new draft — so that leftover is for the
 * owner to delete by hand. `--dry-run` creates nothing: it prints the title and the slug it would use (both
 * read-only — the slug is the one `uniqueSlug` answers now, and a figure's digits are the next id the table
 * would hand out, for display only).
 *
 * THE FIGURES ARE DRAWN BEFORE THE POST ROW AND UPLOADED AFTER IT. A post never points at a figure that was
 * not put: the body (which names the figures) is only written in step 4, after every upload in step 3 has
 * answered. The rewrite path (a study that already has a post) has no transaction around its uploads at all —
 * it only writes the body afterwards — and its uploads carry the same bound.
 *
 * --dry-run RENDERS AND WRITES NOTHING: it runs the recipes, draws every figure, builds the body, and prints
 * the target post and slug (for a study with no post: the title and slug of the draft it would create), the
 * body's size and the figure count. No figure is uploaded and no row is touched, so an operator can read
 * exactly what would land.
 *
 * A CHART WITH MORE SERIES THAN THE RENDERER HAS STYLES IS REPORTED, NEVER REFUSED: for every figure the
 * BLOG's own renderer draws (never an injected one), the publish asks `seriesStyleWarning` and prints
 * `warning: figure <n> (<chart title or block id>): <text>` on stdout. The chart is drawn anyway — its extra
 * series differ by colour only — and the run still exits 0 (a dry run says exactly what an apply would).
 * Each chart is reported exactly ONCE per run, including on the create path, which renders every figure once
 * (step 7a) and only NAMES them once the post id exists.
 *
 * NOT AWAITED AT THE BOTTOM (`main().then(...)`, see the CLI guard): this module imports
 * `apply-case-studies.mjs`, which imports `convert-case-studies.mjs`, which imports the approvals module —
 * with `await main()` under the guard the module graph can wait on itself and Node exits 13 having done
 * nothing (the deadlock the conversion CLI hit on a live run, #316).
 */
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";

import { createDbClient } from "../../servers/db.js";
import { runRecipe } from "../../servers/gateway/reports/blocks/run-recipe.js";
import { privateSetsInRecipe, privateSetInRecipe } from "../../servers/gateway/reports/private-layers.js";
import { canonicalJson } from "../../servers/gateway/reports/recipe-hash.js";
import { CONTENT_CHANGED_TEXT } from "../../servers/gateway/reports/private-layer-api-copy.js";
import { destinationName } from "../../servers/gateway/reports/private-layer-notices.js";
import { releaseScope, writeRelease } from "../../servers/gateway/reports/private-release.js";
import { reportIsPrivate } from "../../servers/gateway/reports/private-only.js";
import { safeText } from "../../servers/shared/sync-outbox-review.js";
import { boundaryDirFor } from "../../servers/shared/boundary-sets.js";
import { BODY_MAX_INPUT, bodySizeRefusal, nameFigures, renderDashboardBody }
  from "../../servers/blog/dashboard-publish.js";
import { generateSlug } from "../../servers/blog/renderer.js";
import { createBlogPost, editBlogPost, uniqueSlug } from "../../servers/blog/post-edit.js";
import { conversionLedgerPathOf, liveTargetOf, parseLedgerKey, readConversionLedger }
  from "./apply-case-studies.mjs";

/** The one-line usage the operator reads. */
export const USAGE = `Usage: node scripts/data-dashboard/publish-dashboard-post.mjs --study <id> (--dry-run | --apply)

  --study <id>   the case study whose dashboards the conversion ledger records (required)
  --dry-run      run the recipes, render the figures and print what would be written; writes NOTHING
  --apply        write the figures and the study's post body (a DRAFT; never publishes)
  --confirm <digest>  allow the private map layers a dashboard draws, exactly as the first run showed them

A dashboard that draws a PRIVATE boundary set (a county's subdivisions, say) is never put on a blog page
without the owner's own yes: the first run prints the layers and a digest and writes NOTHING, and the same
run with --confirm <digest> seals the yes for the blog at that dashboard's revision. A private-reports-only
project can never be published at all.

The post is the study's EXISTING one (data_case_studies.blog_post_id) and its slug is kept as it is. A study
with NO post gets a new draft post instead, titled with the study's title and linked to it.`;

/**
 * The block types a publish may run — an ALLOW-LIST (see this module's header).
 *
 * `dataset` reads its own project's dataset file and nothing else; the shape blocks only rearrange the items
 * a source produced; the present blocks only draw what the run already carried. A type NOT here is refused,
 * which is what keeps a custom step (the block that calls `custom-step.js`) and every block whose run can
 * reach the network (a model call, a remote feed) out of a publish — including a type this build has never
 * heard of.
 */
export const ALLOWED_BLOCK_TYPES = Object.freeze([
  "dataset",
  "filter",
  "sort",
  "dedupe_seen",
  "diff_last",
  "enrich_lookup",
  "link_template",
  "table",
  "cards",
  "chart",
  "choropleth",
  "layered_map",
  "map",
  "text",
]);

/**
 * The first block of one recipe a publish will not run, as `{id, type}`, or null when every block is allowed.
 * Blocks are read in recipe order, so the refusal names the first one that would have to run something else.
 *
 * @param {{blocks?: object[]}|null} recipe a parsed `reports.recipe_json`
 * @returns {{id: string, type: string}|null}
 */
export function refusedBlockOf(recipe) {
  const blocks = Array.isArray(recipe?.blocks) ? recipe.blocks : [];
  for (const block of blocks) {
    const type = typeof block?.type === "string" ? block.type : "";
    if (ALLOWED_BLOCK_TYPES.includes(type)) continue;
    return { id: typeof block?.id === "string" ? block.id : "", type };
  }
  return null;
}

/** Parse the flags. Both `--name value` and `--name=value` are read; `--dry-run`/`--apply` are booleans. */
export function parseArgs(argv) {
  const options = { study: "", apply: false, dryRun: false, help: false, confirm: "" };
  const valueFlags = new Map([["study", "study"], ["confirm", "confirm"]]);
  const bareFlags = new Map([["apply", "apply"], ["dry-run", "dryRun"], ["help", "help"], ["h", "help"]]);
  for (let index = 0; index < argv.length; index += 1) {
    const arg = String(argv[index]);
    if (!arg.startsWith("--")) throw new Error(`unexpected argument: ${arg}`);
    const body = arg.slice(2);
    const eq = body.indexOf("=");
    const name = eq === -1 ? body : body.slice(0, eq);
    const inline = eq === -1 ? undefined : body.slice(eq + 1);
    if (bareFlags.has(name)) {
      if (inline !== undefined) throw new Error(`--${name} takes no value`);
      options[bareFlags.get(name)] = true;
      continue;
    }
    if (!valueFlags.has(name)) throw new Error(`unknown option: --${name}`);
    let value = inline;
    if (value === undefined) {
      const next = argv[index + 1];
      if (next === undefined || String(next).startsWith("--")) throw new Error(`--${name} needs a value`);
      value = String(next);
      index += 1;
    }
    if (!value) throw new Error(`--${name} needs a value`);
    options[valueFlags.get(name)] = value;
  }
  if (options.apply && options.dryRun) throw new Error("--apply and --dry-run cannot both be given");
  return options;
}

/**
 * The boundaries folder of a report's own project (`servers/shared/boundary-sets.js`), or null when the row
 * names no project: a null folder makes `privateSetInRecipe` treat every set the recipe names as private.
 */
function projectBoundariesDirOf(report) {
  const raw = report == null ? null : report.project_id;
  const id = Number(raw);
  return Number.isInteger(id) && id > 0 ? boundaryDirFor(id) : null;
}

/** One row from the live database, or null. */
async function readOne(db, sql, args) {
  const { rows } = await db.execute({ sql, args });
  return rows.length ? rows[0] : null;
}

/** `study 7`, or `study 7 part 2`: how one ledger unit is named in a line. */
function unitName(studyId, part) {
  return `study ${studyId}${part == null ? "" : ` part ${part}`}`;
}

/**
 * The dashboards the ledger records for one study, in the order their bodies are joined.
 *
 * A study recorded under its plain key is done whole (the apply half never rewrites it into parts), so that
 * one dashboard is the whole post; every other study is its parts, in part order.
 *
 * @param {{studies: Map<string, object>}} ledger
 * @param {number} studyId
 * @returns {{key: string, part: number|null, entry: object}[]}
 */
export function ledgerUnitsOf(ledger, studyId) {
  const units = [];
  for (const [key, entry] of ledger.studies) {
    const parsed = parseLedgerKey(key);
    if (!parsed || parsed.studyId !== studyId) continue;
    units.push({ key, part: parsed.part, entry });
  }
  const whole = units.filter((unit) => unit.part === null);
  if (whole.length) return whole;
  return units.sort((left, right) => left.part - right.part);
}

/** The real figure sink: the blog's figures bucket, through the instance's own Shared Storage settings. */
async function realFigureSink(db) {
  const storage = await import("../../servers/storage/s3-client.js");
  const { figuresBucket } = await import("../../servers/blog/figures-bucket.js");
  let wired = false;
  return async (key, buffer) => {
    if (!wired) {
      // The instance's settings, exactly as the bundle's own figure path opened them (never the inherited
      // MINIO_* env, which can point at a different bucket than the gateway serves from).
      if (typeof storage.useDbStorageConfigFromInstance === "function") {
        await storage.useDbStorageConfigFromInstance(db);
      }
      wired = true;
    }
    await storage.uploadObject(key, buffer, { bucket: figuresBucket(), contentType: "image/png" });
  };
}

/** The renderers a run draws with: what the caller injected, else the blog's and the reports' own. */
async function resolvedRenderers(deps) {
  // `blogRenderer` is the module itself when the blog's own renderer is in use, so the publish can ask it
  // the one question that decides whether ANY figure can be drawn on this box (see step 4b).
  const blogRenderer = typeof deps.renderChart === "function"
    ? null
    : await import("../../servers/blog/figure-renderer.js");
  const renderChart = blogRenderer ? blogRenderer.renderChart : deps.renderChart;
  const svgToPng = typeof deps.svgToPng === "function"
    ? deps.svgToPng
    : (await import("../../servers/gateway/reports/render/svg-png.js")).svgToPng;
  return { renderChart, svgToPng, blogRenderer };
}

/** The clock a run reads, as epoch ms. */
function epochOf(now) {
  const at = now();
  const ms = at instanceof Date ? at.getTime() : Number(at);
  return Number.isFinite(ms) ? ms : Date.now();
}

/**
 * The id the NEXT `blog_posts` row would get — FOR DISPLAY ONLY.
 *
 * A figure's name carries the post's id (`p<postId>-…`), so a dry run that creates nothing has no id to
 * name its figures with. This is the number the table would hand out now; the CLI prints it and writes
 * nothing, and an `--apply` never uses it (a real run takes the id the INSERT returned).
 *
 * @param {{execute: Function}} db
 * @returns {Promise<number>}
 */
async function nextPostIdForDisplay(db) {
  const row = await readOne(db, "SELECT COALESCE(MAX(id), 0) + 1 AS id FROM blog_posts");
  const id = Number(row?.id);
  return Number.isSafeInteger(id) && id > 0 ? id : 1;
}

/**
 * How long ONE figure upload may take before it counts as a failure: 10 s.
 *
 * The storage client (`uploadObject`, over minio's `putObject`) takes no AbortSignal, so the bound is a RACE
 * — the upload against this timer — and the timer winning is a failure. The abandoned upload may still finish
 * in the object store on its own, which is harmless: a figure's name is its own PNG's sha256 prefix, so a
 * later run writes the same object.
 */
export const UPLOAD_TIMEOUT_MS = 10_000;

/**
 * One figure upload, bounded by `timeoutMs`. A throw — the timeout included — is the caller's failure.
 *
 * @param {Function} putFigure the sink `(key, buffer) => Promise`
 * @param {string} key the object key (`figures/p<postId>-<hash>.png`)
 * @param {Buffer} buffer the PNG
 * @param {number} timeoutMs
 * @returns {Promise<void>}
 */
async function putFigureWithin(putFigure, key, buffer, timeoutMs) {
  let timer = null;
  const overdue = new Promise((_, reject) => {
    // NOT unref'd: while a stuck upload waits, this deadline is the only thing that ends the run.
    timer = setTimeout(
      () => reject(new Error(`the upload did not finish within ${timeoutMs} ms`)),
      timeoutMs,
    );
  });
  try {
    await Promise.race([Promise.resolve().then(() => putFigure(key, buffer)), overdue]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Every planned dashboard rendered into ONE post body, in part order.
 *
 * `postId` names the figures (`p<postId>-<hash>.png`), so the caller must know it before this runs — an
 * existing post's id, or the id the INSERT returned (in which case the caller asks for `deferFigures`). A part
 * that cannot be rendered refuses the WHOLE body by block id (a chart is never drawn wrong), and then the
 * caller writes nothing.
 *
 * @param {{runs: {unit: object, where: string, report: object, run: object}[], postId: number|null,
 *   renderers: {renderChart: Function, svgToPng?: Function}, putFigure: Function, deferFigures?: boolean,
 *   line: (text: string) => void, onFigure?: Function}} input `deferFigures` DRAWS every picture and keeps it
 *   as a buffer, with the body carrying a placeholder where its `<figure>` goes, so a create can render (and
 *   fail) before its post row exists — nothing is uploaded and no id is needed yet. `onFigure` is told about
 *   each chart figure with its number among the figures of the WHOLE post (earlier parts' figures counted
 *   in), so the note a caller prints lines up with the figure list a dry run prints at the end
 * @returns {Promise<{ok: true, body: string, figureCount: number, parts?: {markdown: string,
 *   figures: object[]}[]} | {ok: false, message: string}>} with `deferFigures`, `parts`
 *   holds one `{markdown, figures}` per dashboard: the placeholders are numbered per render, so each
 *   dashboard is named against its own markdown (`nameFigures`), never one joined body
 */
async function renderPlannedRuns({
  runs, postId, renderers, putFigure, line, deferFigures = false, onFigure,
}) {
  const bodies = [];
  const parts = [];
  let figureCount = 0;
  for (const { unit, where, report, run } of runs) {
    // The figure's number within the POST, not within this one dashboard: `figureCount` holds the figures of
    // the earlier parts, and the render reports each chart by its own 1-based index among the figures it drew.
    const noteFigure = typeof onFigure === "function"
      ? (drawn) => onFigure({ ...drawn, figure: (figureCount + drawn.figure) })
      : undefined;
    const rendered = await renderDashboardBody({
      sections: run.sections,
      postId,
      renderChart: renderers.renderChart,
      svgToPng: renderers.svgToPng,
      putFigure,
      deferFigures,
      onFigure: noteFigure,
    });
    if (!rendered.ok) {
      return {
        ok: false,
        message: `dashboard ${report.id} (${where}): block ${rendered.blockId || "(no id)"} cannot be`
          + ` published: ${rendered.reason}.`,
      };
    }
    for (const warning of run.warnings) {
      line(`Note: ${warning.source ?? warning.code ?? "a block"} reported ${warning.message ?? warning.code}`);
    }
    line(`Part ${unit.part ?? 1}: dashboard ${report.id} (revision ${report.recipe_rev}),`
      + ` ${rendered.figures.length} figure(s)`);
    figureCount += rendered.figures.length;
    if (rendered.markdown.trim()) {
      bodies.push(rendered.markdown);
      parts.push({ markdown: rendered.markdown, figures: rendered.figures });
    }
  }
  if (deferFigures) return { ok: true, parts, figureCount };
  return { ok: true, body: bodies.join("\n\n"), figureCount };
}

/**
 * The publish itself.
 *
 * @param {{studyId: number, apply?: boolean, home?: string, out?: Function, err?: Function,
 *   deps?: {renderChart?: Function, svgToPng?: Function, putFigure?: Function, afterStudyRead?: Function,
 *     beforeLink?: Function, uploadTimeoutMs?: number}, now?: Function}} input three `deps` members are TEST
 *   SEAMS. `afterStudyRead` runs once, after the study row is read and before anything is written, so a test
 *   can simulate a post being linked to the study concurrently. `beforeLink` runs after the figures have been
 *   put and before the body/link transaction, the window `… blog_post_id IS NULL` exists to close.
 *   `uploadTimeoutMs` is the bound one upload gets (production: `UPLOAD_TIMEOUT_MS`), so a test can make a
 *   stuck upload fail fast. Production passes no `deps` at all.
 * @returns {Promise<{exitCode: number, body?: string, figures?: object[], post?: object,
 *   ledgerPath?: string}>}
 */
export async function publishDashboardPost({
  studyId, apply = false, home = process.env.CROW_HOME, out = () => {}, err = () => {},
  deps = {}, now = () => new Date(), confirm = null,
} = {}) {
  const line = (text) => out(`${text}\n`);
  const problem = (text) => err(`${text}\n`);
  const refusal = (text) => {
    problem(text);
    problem("Nothing was written.");
    return { exitCode: 1 };
  };
  if (!Number.isSafeInteger(studyId) || studyId <= 0) {
    return refusal(`--study needs a case study id (a positive whole number), not "${String(studyId)}".`);
  }

  // 1. THE TARGET: this instance's own crow.db, and nothing else.
  let target;
  try {
    target = liveTargetOf(home);
  } catch (failure) {
    return refusal(failure.message);
  }
  const ledgerPath = conversionLedgerPathOf(target.home);

  // 2. THE LEDGER decides which dashboards are this study's. No ledger, no entry, or a dashboard that is
  // gone are all refusals: a publish never guesses.
  let ledger;
  try {
    ledger = readConversionLedger(ledgerPath);
  } catch (failure) {
    return refusal(failure.message);
  }
  if (!ledger.exists) {
    return refusal(`there is no conversion ledger at ${ledgerPath}, so no dashboard records which case study it`
      + " came from. Run convert-case-studies --apply first (it writes that ledger).");
  }
  const units = ledgerUnitsOf(ledger, studyId);
  if (units.length === 0) {
    return refusal(`the conversion ledger ${ledgerPath} has no entry for study ${studyId}.`);
  }
  const strayPart = units.find((unit, index) => unit.part !== null && unit.part !== index + 1);
  if (strayPart) {
    return refusal(`the conversion ledger records ${unitName(studyId, strayPart.part)} but not every part`
      + ` before it, so the study's parts cannot be joined in order. Review ${ledgerPath} by hand.`);
  }

  let db;
  try {
    db = createDbClient(target.path);
  } catch (failure) {
    return refusal(`could not open ${target.path} (${failure?.code || failure?.message || "open_failed"}).`);
  }
  try {
    // 3. THE STUDY, AND THE POST IT ALREADY HAS (if any).
    const study = await readOne(db, "SELECT id, title, blog_post_id FROM data_case_studies WHERE id = ?", [studyId]);
    if (!study) {
      return refusal(`study ${studyId} is not in data_case_studies, so there is no post to publish to.`);
    }
    const studyTitle = typeof study.title === "string" ? study.title : "";
    // A study with no post gets a NEW DRAFT post (owner decision Q4 = A): see this module's header.
    const createMode = study.blog_post_id == null || Number(study.blog_post_id) === 0;

    // A TEST SEAM: the study row has been read and nothing has been written yet, so a test can simulate
    // another writer linking a post in exactly the window this run's own
    // `UPDATE … WHERE blog_post_id IS NULL` exists to close.
    if (typeof deps.afterStudyRead === "function") await deps.afterStudyRead();

    let post = null;
    if (createMode) {
      if (!studyTitle.trim()) {
        return refusal(`study ${studyId} has no title, so a new draft post would have none either.`);
      }
    } else {
      const postId = Number(study.blog_post_id);
      post = await readOne(db, "SELECT id, slug, title, status FROM blog_posts WHERE id = ?", [postId]);
      if (!post) {
        return refusal(`study ${studyId} names blog post ${postId}, but that post no longer exists.`);
      }
      if (String(post.status) === "published") {
        return refusal(`post ${post.id} is published; unpublish it first`);
      }
    }

    // 4. THE FIGURE SINK: on a dry run it only counts, so nothing is stored and no settings are read. Every
    // real upload is BOUNDED (see `putFigureWithin`): an object store that stops talking must not strand a
    // publish, and in the create path it must not strand it with a half-written post either.
    const uploadTimeoutMs = Number.isFinite(deps.uploadTimeoutMs) && deps.uploadTimeoutMs > 0
      ? deps.uploadTimeoutMs
      : UPLOAD_TIMEOUT_MS;
    const dryFigures = [];
    let putFigure;
    if (apply) {
      const sink = typeof deps.putFigure === "function" ? deps.putFigure : await realFigureSink(db);
      putFigure = (key, buffer) => putFigureWithin(sink, key, buffer, uploadTimeoutMs);
    } else {
      putFigure = async (key) => {
        dryFigures.push({ name: key.replace(/^figures\//, "") });
      };
    }
    const renderers = await resolvedRenderers(deps);

    // 4a. A CHART WITH MORE SERIES THAN STYLES IS A WARNING, NOT A REFUSAL. The blog renderer tells each
    // series apart with a dash, a point shape and a fill pattern, and its lists hold SERIES_STYLE_LIMIT
    // entries: past that the styles repeat, so those series differ by colour only. A publish says so, once
    // per figure, and publishes anyway (only the blog's OWN renderer is asked: another renderer's config is
    // not its shape). `figure.figure` is the chart's 1-based number within the post (renderPlannedRuns counts
    // the earlier parts in), so it lines up with the figure list a dry run prints at the end.
    const noteSeriesStyles = (figure) => {
      if (!renderers.blogRenderer) return;
      let text = null;
      try {
        const drawn = renderers.blogRenderer.buildChartJsConfig(figure.config, figure.rows);
        text = renderers.blogRenderer.seriesStyleWarning(drawn);
      } catch {
        text = null; // a chart the renderer cannot map is refused later, by the body builder, not here
      }
      if (!text) return;
      const named = figure.title || figure.blockId || "(no id)";
      line(`warning: figure ${figure.figure} (${named}): ${text}`);
    };

    // THE TEST SEAM for the link race: it runs after the figures are put and before the body/link
    // transaction, which is the window `… blog_post_id IS NULL` exists to close.
    const beforeLink = typeof deps.beforeLink === "function" ? deps.beforeLink : async () => {};

    // 4b. THE FIGURES' FONT, ASKED BEFORE ANY RECIPE RUNS OR ANY FIGURE IS WRITTEN. The blog renderer draws
    // its text with a family it resolved from the box's OWN installed fonts (`figureFontFamily`), and
    // refuses with `NO_FIGURE_FONT` when none of its preference list is there — drawing instead would ship
    // charts whose every label is an empty box. Asked here, once, so a box that cannot draw text refuses the
    // WHOLE publish with the reason, before the first figure is uploaded (never mid-study).
    if (renderers.blogRenderer) {
      try {
        renderers.blogRenderer.figureFontFamily();
      } catch (failure) {
        return refusal(failure?.message || "no figure font is installed");
      }
    }

    // The slug a NEW post would take: the blog's own rule (`uniqueSlug` of `generateSlug(title)`), read
    // without writing anything. A dry run prints it; an `--apply` lets the INSERT pick it and prints what
    // the INSERT returned.
    const newPostSlug = createMode ? await uniqueSlug(db, generateSlug(studyTitle)) : null;
    if (createMode && !newPostSlug) {
      return refusal(`study ${studyId}'s title "${studyTitle}" makes an empty slug, so a new post would have no`
        + " URL to be published at.");
    }

    line(`Study ${studyId} "${studyTitle}"`);
    if (post) {
      line(`Post: ${post.id} (slug ${post.slug}, status ${post.status})`);
    } else {
      line("Post: none yet (data_case_studies.blog_post_id is NULL)");
      if (!apply) line(`would create a new draft post "${studyTitle}" (slug ${newPostSlug})`);
    }

    // 5a. EVERY DASHBOARD'S RECIPE, READ AND CHECKED BEFORE ANY ONE RUNS (the allow-list in this module's
    // header). A study whose Part 2 carries a custom step therefore uploads no figure and touches no row:
    // the refusal comes first, naming the dashboard and the block, with nothing written.
    const planned = [];
    // The private map layers a dashboard draws, gathered before anything runs: the owner's yes is asked FIRST,
    // with nothing uploaded and no row touched, exactly as the allow-list refusals above are.
    const privateAsks = [];
    for (const unit of units) {
      const where = unitName(studyId, unit.part);
      const report = await readOne(db, "SELECT * FROM reports WHERE id = ?", [unit.entry.reportId]);
      if (!report) {
        return refusal(`the conversion ledger records ${where} as dashboard ${unit.entry.reportId}, but that`
          + " dashboard no longer exists.");
      }
      let recipe;
      try {
        recipe = JSON.parse(String(report.recipe_json));
      } catch {
        recipe = null;
      }
      if (recipe == null || typeof recipe !== "object" || !Array.isArray(recipe.blocks)) {
        return refusal(`dashboard ${report.id} (${where}) has no readable recipe, so there is nothing to publish.`);
      }
      const blocked = refusedBlockOf(recipe);
      if (blocked) {
        const why = blocked.type === "custom"
          ? "a custom step runs the report's own code"
          : "it is not a block type a publish runs (a source, a model call or a step runner)";
        return refusal(`dashboard ${report.id} (${where}) names block ${blocked.id || "(no id)"} of type`
          + ` "${blocked.type || "(no type)"}", which this publish will not run: ${why}.`
          + ` Allowed block types: ${ALLOWED_BLOCK_TYPES.join(", ")}.`);
      }
      // A private boundary layer never reaches a public page without the OWNER's own yes for the blog
      // (`servers/gateway/reports/private-release.js`): gathered here, asked after every dashboard has been
      // read and before any of them runs. A private-reports-only project has no yes to give at all.
      const dir = projectBoundariesDirOf(report);
      if (await reportIsPrivate(db, report)) {
        return refusal("This project is private-only, so its reports can't leave Crow.");
      }
      const privateSets = privateSetsInRecipe(recipe, dir);
      if (privateSets.length) {
        const rev = releaseScope(report.recipe_rev);
        if (!rev) {
          return refusal("Nothing was allowed: a private layer this report draws has no readable record, so there is nothing to pin.");
        }
        if (privateSets.some((set) => !set.digest)) {
          return refusal("Nothing was allowed: a private layer this report draws has no readable record, so there is nothing to pin.");
        }
        privateAsks.push({
          report,
          where,
          recipeRev: Number(rev),
          layers: privateSets.map((set) => ({ id: set.id, title: set.title })),
          setIds: privateSets.map((set) => set.id),
          setDigests: privateSets.map((set) => ({ id: set.id, digest: set.digest })),
        });
      }
      planned.push({ unit, where, report, recipe });
    }

    // 5a2. THE PRIVATE MAP LAYERS, ASKED AND ANSWERED BEFORE ANY RECIPE RUNS. The digest binds the answer to
    // exactly what the first run showed; a mismatch writes NOTHING. With --confirm and --apply the yes is
    // sealed for the blog at each dashboard's own revision, and the publish goes on.
    if (privateAsks.length) {
      const titlesOf = (ask) => ask.layers
        .map((layer) => safeText(layer.title || layer.id)).filter(Boolean).join(", ");
      const digest = createHash("sha256").update(canonicalJson({
        destination: "blog",
        reports: privateAsks.map((ask) => ({
          reportId: ask.report.id,
          recipeRev: ask.recipeRev,
          layers: ask.layers,
          setIds: ask.setIds,
          setDigests: ask.setDigests,
        })),
      })).digest("hex");
      if (!confirm) {
        for (const ask of privateAsks) {
          problem(`This would let these private map layers leave Crow for ${destinationName("blog", "en")}`
            + ` at revision ${ask.recipeRev}: ${titlesOf(ask)}.`);
        }
        problem(`To allow it, run the same command again with --confirm ${digest}.`);
        problem("Nothing was written.");
        return { exitCode: 1 };
      }
      if (String(confirm) !== digest) return refusal(CONTENT_CHANGED_TEXT);
      if (apply) {
        for (const ask of privateAsks) {
          await writeRelease(db, {
            report: ask.report,
            destination: "blog",
            recipeRev: ask.recipeRev,
            setIds: ask.setIds,
            setDigests: ask.setDigests,
            actor: { kind: "owner" },
          });
        }
      }
    }

    // 5b. EACH DASHBOARD, IN PART ORDER, RUN FRESH FROM ITS LATEST SAVED RECIPE. A preview run writes no run
    // row, no revision and no mail, so this happens BEFORE a create's transaction opens: nothing is written
    // and no lock is held while a recipe runs.
    const runs = [];
    for (const { unit, where, report, recipe } of planned) {
      let run;
      try {
        // THE PREVIEW TRIGGER: a revision nobody took live, run with no run row, no version and no mail.
        run = await runRecipe(db, { now: () => epochOf(now) }, {
          report, recipe, run: { trigger: "preview" },
        });
      } catch (failure) {
        return refusal(`dashboard ${report.id} (${where}) could not be run:`
          + ` ${failure?.message || failure?.code || "run_failed"}.`);
      }
      if (run.sourceErrors.length) {
        const first = run.sourceErrors[0];
        return refusal(`dashboard ${report.id} (${where}): block ${first.source} could not run`
          + ` (${first.message}), so the post would be incomplete.`);
      }
      runs.push({ unit, where, report, run });
    }

    // 6. A DRY RUN: one render pass, no write at all. A new post's figures are named with the id the table
    // would hand out next — display only; nothing is inserted and the digits are never written down.
    if (!apply) {
      const figurePostId = post ? post.id : await nextPostIdForDisplay(db);
      const rendered = await renderPlannedRuns({
        runs, postId: figurePostId, renderers, putFigure, line, onFigure: noteSeriesStyles,
      });
      if (!rendered.ok) return refusal(rendered.message);
      const tooLarge = bodySizeRefusal(rendered.body);
      if (tooLarge) return refusal(`${tooLarge}.`);
      line(`Body: ${rendered.body.length} characters of ${BODY_MAX_INPUT}; figures: ${rendered.figureCount};`
        + ` dashboards: ${units.length}`);
      for (const figure of dryFigures) line(`Figure figures/${figure.name}`);
      line("Nothing was written: no figure was uploaded and no post was written or changed.");
      return {
        exitCode: 0,
        body: rendered.body,
        figures: dryFigures,
        post: post ?? { id: null, slug: newPostSlug, title: studyTitle, status: "draft" },
        ledgerPath,
      };
    }

    // 7. A STUDY WITH NO POST: CREATE ONE, AND LINK IT (owner decision Q4 = A), IN SHORT STEPS THAT NEVER
    // HOLD crow.db'S WRITE LOCK ACROSS RENDERING OR UPLOADS (see this module's header).
    //   7a. render every PNG to a buffer, with no transaction open;
    //   7b. one short transaction: INSERT the draft with an EMPTY body;
    //   7c. with no transaction open: name the figures after the new id, complete the body, PUT each figure
    //       (each upload bounded) — and, on any failure, DELETE the draft and refuse;
    //   7d. one short transaction: the body through the blog's own edit path, then the link with
    //       `… AND blog_post_id IS NULL`. A link that matches no row means a post was linked meanwhile, so
    //       the transaction is rolled back, the draft is discarded and the run refuses.
    if (createMode) {
      // 7a. THE PICTURES ARE DRAWN FIRST. Nothing is named or uploaded yet: a figure's name carries the post
      // id, and there is no post row yet.
      const drawn = await renderPlannedRuns({
        runs, postId: null, renderers, putFigure, line, deferFigures: true, onFigure: noteSeriesStyles,
      });
      if (!drawn.ok) return refusal(drawn.message);

      // 7b. THE ROW, AND ONLY THE ROW: one INSERT inside one short immediate transaction.
      let created;
      try {
        await db.execute("BEGIN IMMEDIATE");
        created = await createBlogPost(db, { title: studyTitle, content: "", visibility: "public" });
        await db.execute("COMMIT");
      } catch (failure) {
        try { await db.execute("ROLLBACK"); } catch { /* there is no transaction to end */ }
        return refusal(`crow.db could not take the new draft post (${failure?.message || failure}), so none was`
          + " created.");
      }

      // ANY failure from here on takes the draft back out: it has no body and no study, so no page could ever
      // show it. A figure already put stays, unreferenced, which is harmless (its name is its own hash).
      const giveUp = async (message) => {
        problem(message);
        let left = false;
        try {
          const gone = await db.execute({
            sql: "DELETE FROM blog_posts WHERE id = ? AND status <> 'published'",
            args: [created.id],
          });
          left = Number(gone.rowsAffected ?? 0) === 0;
        } catch {
          left = true;
        }
        problem(left
          ? `Draft post ${created.id} was left behind (empty, and no study names it): delete it by hand.`
          : "The draft post it had inserted was removed; any figure already put is left behind, unused.");
        return { exitCode: 1 };
      };

      // 7c. THE FIGURES, NAMED NOW THAT THE ID EXISTS, AND PUT WITH NO TRANSACTION OPEN.
      // EVERY STEP BELOW IS INSIDE ONE try: naming, the body-size rule, the uploads and the `beforeLink`
      // seam are ordinary code (and a seam) that can THROW, and a throw must route through `giveUp` exactly
      // like a refusal does — otherwise the empty, unlinked draft this run just inserted is left behind.
      let step = "naming the figures";
      let body = "";
      const figures = [];
      try {
        const namedBodies = [];
        for (const part of drawn.parts) {
          step = "naming the figures";
          const named = nameFigures(part, created.id);
          if (!named.ok) {
            return giveUp(`post ${created.id}: block ${named.blockId || "(no id)"} cannot be published:`
              + ` ${named.reason}.`);
          }
          namedBodies.push(named.markdown);
          figures.push(...named.figures);
        }
        step = "completing the body";
        body = namedBodies.filter((part) => part.trim()).join("\n\n");
        const tooLarge = bodySizeRefusal(body);
        if (tooLarge) return giveUp(`post ${created.id} was not given its body: ${tooLarge}.`);
        for (const figure of figures) {
          step = `storing figure ${figure.name}`;
          try {
            await putFigure(figure.key, figure.png);
          } catch (failure) {
            return giveUp(`post ${created.id} was not given its body: figure ${figure.name} could not be stored`
              + ` (${failure?.message || failure}).`);
          }
        }

        // THE LINK RACE's own seam (tests only): after the figures are put, before the body/link transaction.
        step = "the link-race step";
        await beforeLink();
      } catch (failure) {
        return giveUp(`${step} failed: ${failure?.message || failure}`);
      }

      // 7d. THE BODY AND THE LINK, one short immediate transaction.
      let refused = null;
      try {
        await db.execute("BEGIN IMMEDIATE");
      } catch (failure) {
        return giveUp(`crow.db's write lock could not be taken again (${failure?.message || failure}), so the`
          + " new draft post was not completed.");
      }
      try {
        // The body through the blog's own edit path: same excerpt rule, same `updated_at` stamp.
        const written = await editBlogPost(db, { id: created.id, content: body }, { refusePublished: true });
        if (!written.ok) {
          refused = `post ${created.id} was not given its body (${written.reason}).`;
        } else {
          // THE LINK, as a compare-and-swap: only a study that still has NO post is linked.
          const link = await db.execute({
            sql: "UPDATE data_case_studies SET blog_post_id = ? WHERE id = ? AND blog_post_id IS NULL",
            args: [created.id, studyId],
          });
          if (Number(link.rowsAffected ?? 0) === 0) {
            refused = `study ${studyId} was linked to a blog post while this run was preparing, so the new`
              + " draft post was discarded (the post it already names was left alone).";
          }
        }
        if (refused) await db.execute("ROLLBACK");
        else await db.execute("COMMIT");
      } catch (failure) {
        try { await db.execute("ROLLBACK"); } catch { /* the transaction is already gone */ }
        return giveUp(`the body and the link could not be written (${failure?.message || failure}).`);
      }
      if (refused) return giveUp(refused);

      line(`Body: ${body.length} characters of ${BODY_MAX_INPUT}; figures: ${figures.length};`
        + ` dashboards: ${units.length}`);
      line(`study ${studyId}: created draft post ${created.id} (slug ${created.slug})`);
      line("It is a DRAFT: publish it with crow_publish_post when you are ready.");
      const after = await readOne(db, "SELECT id, slug, status FROM blog_posts WHERE id = ?", [created.id]);
      return { exitCode: 0, body, figures: [], post: after ?? created, ledgerPath };
    }

    // 8. THE STUDY'S EXISTING POST: the body only, through the blog's own edit path, behind the published
    // guard. Its figures are named `p<post.id>-…` and PUT as each one is drawn — there is NO transaction
    // around an upload here, only the body write below — and `putFigure` carries the same per-upload bound
    // the create path's step 7c uses.
    const rendered = await renderPlannedRuns({
      runs, postId: post.id, renderers, putFigure, line, onFigure: noteSeriesStyles,
    });
    if (!rendered.ok) return refusal(rendered.message);
    const body = rendered.body;
    const tooLarge = bodySizeRefusal(body);
    if (tooLarge) return refusal(`${tooLarge}.`);
    line(`Body: ${body.length} characters of ${BODY_MAX_INPUT}; figures: ${rendered.figureCount};`
      + ` dashboards: ${units.length}`);
    const written = await editBlogPost(db, { id: post.id, content: body }, { refusePublished: true });
    if (!written.ok) {
      if (written.reason === "published") return refusal(`post ${post.id} is published; unpublish it first`);
      if (written.reason === "not_found") return refusal(`post ${post.id} no longer exists.`);
      if (written.reason === "no_changes") return refusal(`post ${post.id} was given no field to change.`);
      return refusal(`post ${post.id} was not changed (${written.reason}).`);
    }
    const after = await readOne(db, "SELECT id, slug, status FROM blog_posts WHERE id = ?", [post.id]);
    const shown = after || post;
    line(`Updated post ${shown.id} (slug ${shown.slug}, status ${shown.status}):`
      + ` ${body.length} characters, ${rendered.figureCount} figure(s).`);
    line("It is a DRAFT: publish it with crow_publish_post when you are ready.");
    return { exitCode: 0, body, figures: [], post: shown, ledgerPath };
  } finally {
    try { db.close(); } catch { /* already closed */ }
  }
}

/**
 * The command.
 *
 * @param {{argv?: string[], stdout?: NodeJS.WritableStream, stderr?: NodeJS.WritableStream,
 *   deps?: object}} [io] `deps` is the render/figure seam (a test's fake `putFigure`; production passes none)
 * @returns {Promise<number>} the exit code
 */
export async function main({
  argv = process.argv.slice(2), stdout = process.stdout, stderr = process.stderr, deps = {},
} = {}) {
  const out = (text) => { stdout.write(text); };
  const err = (text) => { stderr.write(text); };

  let options;
  try {
    options = parseArgs(argv);
  } catch (failure) {
    err(`${failure.message}\n\n${USAGE}\n`);
    return 1;
  }
  if (options.help) {
    out(`${USAGE}\n`);
    return 0;
  }
  if (!options.study) {
    err(`--study is required: the case study whose dashboards the conversion ledger records\n\n${USAGE}\n`);
    return 1;
  }
  if (!/^\d+$/.test(options.study)) {
    err(`--study must be a case study id (a positive whole number), not "${options.study}".\n`);
    return 1;
  }
  if (!options.apply && !options.dryRun) {
    err(`one of --dry-run or --apply is required: a publish never writes by accident\n\n${USAGE}\n`);
    return 1;
  }

  const published = await publishDashboardPost({
    studyId: Number(options.study),
    apply: options.apply === true,
    confirm: options.confirm || null,
    out,
    err,
    deps,
  });
  return published.exitCode;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  // NOT awaited: this module imports `apply-case-studies.mjs`, whose own graph imports the conversion CLI
  // and the approvals module. An `await main()` here can leave the module graph waiting on itself (the
  // deadlock the conversion CLI hit on a live run: exit 13, nothing done).
  main().then(
    (code) => { process.exitCode = code; },
    (failure) => {
      console.error(failure);
      process.exitCode = 1;
    },
  );
}