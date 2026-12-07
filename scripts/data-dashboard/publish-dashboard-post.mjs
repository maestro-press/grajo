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
 * changed either. A study with no post is refused ("study <id> has no blog post; not created"): creating one
 * is the owner's decision and nothing here makes it.
 *
 * THE FIGURES ARE WRITTEN BEFORE THE POST. Both are content-addressed (a figure's name is its own PNG's
 * sha256 prefix), so a run whose post write is then refused — the body is over the blog's limit, the target
 * went live mid-run — leaves harmless unreferenced objects, never a post pointing at a figure that is not
 * there.
 *
 * --dry-run RENDERS AND WRITES NOTHING: it runs the recipes, draws every figure, builds the body, and prints
 * the target post and slug, the body's size and the figure count. No figure is uploaded and no row is
 * touched, so an operator can read exactly what would land.
 *
 * NOT AWAITED AT THE BOTTOM (`main().then(...)`, see the CLI guard): this module imports
 * `apply-case-studies.mjs`, which imports `convert-case-studies.mjs`, which imports the approvals module —
 * with `await main()` under the guard the module graph can wait on itself and Node exits 13 having done
 * nothing (the deadlock the conversion CLI hit on a live run, #316).
 */
import { pathToFileURL } from "node:url";

import { createDbClient } from "../../servers/db.js";
import { runRecipe } from "../../servers/gateway/reports/blocks/run-recipe.js";
import { BODY_MAX_INPUT, bodySizeRefusal, renderDashboardBody } from "../../servers/blog/dashboard-publish.js";
import { editBlogPost } from "../../servers/blog/post-edit.js";
import { conversionLedgerPathOf, liveTargetOf, parseLedgerKey, readConversionLedger }
  from "./apply-case-studies.mjs";

/** The one-line usage the operator reads. */
export const USAGE = `Usage: node scripts/data-dashboard/publish-dashboard-post.mjs --study <id> (--dry-run | --apply)

  --study <id>   the case study whose dashboards the conversion ledger records (required)
  --dry-run      run the recipes, render the figures and print what would be written; writes NOTHING
  --apply        write the figures and replace the study's post body (a DRAFT; never publishes)

The post is the study's EXISTING one (data_case_studies.blog_post_id), and its slug is kept as it is.`;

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
  const options = { study: "", apply: false, dryRun: false, help: false };
  const valueFlags = new Map([["study", "study"]]);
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
 * The publish itself.
 *
 * @param {{studyId: number, apply?: boolean, home?: string, out?: Function, err?: Function,
 *   deps?: {renderChart?: Function, svgToPng?: Function, putFigure?: Function}, now?: Function}} input
 * @returns {Promise<{exitCode: number, body?: string, figures?: object[], post?: object,
 *   ledgerPath?: string}>}
 */
export async function publishDashboardPost({
  studyId, apply = false, home = process.env.CROW_HOME, out = () => {}, err = () => {},
  deps = {}, now = () => new Date(),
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
    // 3. THE STUDY AND ITS EXISTING POST.
    const study = await readOne(db, "SELECT id, title, blog_post_id FROM data_case_studies WHERE id = ?", [studyId]);
    if (!study) {
      return refusal(`study ${studyId} is not in data_case_studies, so there is no post to publish to.`);
    }
    if (study.blog_post_id == null || Number(study.blog_post_id) === 0) {
      return refusal(`study ${studyId} has no blog post; not created (creating one is the owner's decision)`);
    }
    const postId = Number(study.blog_post_id);
    const post = await readOne(db, "SELECT id, slug, title, status FROM blog_posts WHERE id = ?", [postId]);
    if (!post) {
      return refusal(`study ${studyId} names blog post ${postId}, but that post no longer exists.`);
    }
    if (String(post.status) === "published") {
      return refusal(`post ${post.id} is published; unpublish it first`);
    }

    // 4. THE FIGURE SINK: on a dry run it only counts, so nothing is stored and no settings are read.
    const dryFigures = [];
    let putFigure;
    if (apply) {
      putFigure = typeof deps.putFigure === "function" ? deps.putFigure : await realFigureSink(db);
    } else {
      putFigure = async (key) => {
        dryFigures.push({ name: key.replace(/^figures\//, "") });
      };
    }
    const renderers = await resolvedRenderers(deps);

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

    line(`Study ${studyId} "${study.title ?? ""}"`);
    line(`Post: ${post.id} (slug ${post.slug}, status ${post.status})`);

    // 5a. EVERY DASHBOARD'S RECIPE, READ AND CHECKED BEFORE ANY ONE RUNS (the allow-list in this module's
    // header). A study whose Part 2 carries a custom step therefore uploads no figure and touches no row:
    // the refusal comes first, naming the dashboard and the block, with nothing written.
    const planned = [];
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
      planned.push({ unit, where, report, recipe });
    }

    // 5b. EACH DASHBOARD, IN PART ORDER, RUN FRESH FROM ITS LATEST SAVED RECIPE.
    const bodies = [];
    let figureCount = 0;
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
      const rendered = await renderDashboardBody({
        sections: run.sections,
        postId: post.id,
        renderChart: renderers.renderChart,
        svgToPng: renderers.svgToPng,
        putFigure,
      });
      if (!rendered.ok) {
        return refusal(`dashboard ${report.id} (${where}): block ${rendered.blockId || "(no id)"} cannot be`
          + ` published: ${rendered.reason}.`);
      }
      for (const warning of run.warnings) {
        line(`Note: ${warning.source ?? warning.code ?? "a block"} reported ${warning.message ?? warning.code}`);
      }
      line(`Part ${unit.part ?? 1}: dashboard ${report.id} (revision ${report.recipe_rev}),`
        + ` ${rendered.figures.length} figure(s)`);
      figureCount += rendered.figures.length;
      if (rendered.markdown.trim()) bodies.push(rendered.markdown);
    }

    const body = bodies.join("\n\n");

    // 6. THE BLOG'S OWN BODY LIMIT, named in the refusal.
    const tooLarge = bodySizeRefusal(body);
    if (tooLarge) return refusal(`${tooLarge}.`);

    line(`Body: ${body.length} characters of ${BODY_MAX_INPUT}; figures: ${figureCount};`
      + ` dashboards: ${units.length}`);
    if (!apply) {
      for (const figure of dryFigures) line(`Figure figures/${figure.name}`);
      line("Nothing was written: no figure was uploaded and the post was not changed.");
      return { exitCode: 0, body, figures: dryFigures, post, ledgerPath };
    }

    // 7. THE WRITE, through the blog's own edit path: the body only, behind the published guard.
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
      + ` ${body.length} characters, ${figureCount} figure(s).`);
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