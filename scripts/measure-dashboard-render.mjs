#!/usr/bin/env node
/**
 * How long a big DASHBOARD takes to build and render: a timing harness, not a test.
 *
 * It builds one dashboard document the way a run does — N vega-lite bar charts through the `chart` block's
 * own writer, the same document check a run passes (`assembleDocument` with `documentLimitsFor`, so the
 * dashboard's `DASHBOARD_SPECS_PER_VERSION` = 40 chart limit applies), and then the artifacts bundle's own
 * `renderVersion` — the exact call `store.addVersion` makes when a run's version is written, with the same
 * two things a run's write carries: the REAL Design kit (the installed one, opened the way
 * `bundles/artifacts/server/design.js` `createDesign` opens it for the gateway — its renderer listens on
 * 127.0.0.1:8018) and the dashboard's `specsLimit`.
 *
 * WHY THE KIT: without it every fence stays CODE (render.js: specs are only drawn when a kit is present),
 * so a run of this script would time markdown and call it a render. Each render is a FRESH call with no
 * `priorRenders` cache, so every render draws every chart.
 *
 * WHY THE CHARTS DIFFER: within one call `renderVersion` keys its own cache on `specKey(engine, source)`
 * — `<lang>:sha256(<fence body>)` — so N charts with the SAME spec and the same items draw ONE chart and
 * serve the other N-1 from that in-call cache (measured: 12, 32 and 40 charts all took ~188 ms). Every
 * chart here is therefore its own chart, the way a real dashboard's are: its own title and its own values
 * (each chart's rows are offset by its index). Before rendering, the N fences must yield N distinct
 * `specKey`s; if they do not, the run exits 1 instead of timing a cache hit. `specKey` is NOT exported by
 * render.js, so it is reproduced here EXACTLY (see `specKeyOf`).
 *
 * USAGE (an owner's window; it writes nothing and touches no database):
 *
 *   node scripts/measure-dashboard-render.mjs                 # 32 charts, 50 rows each, 5 renders
 *   node scripts/measure-dashboard-render.mjs 40              # 40 charts (the dashboard cap)
 *   node scripts/measure-dashboard-render.mjs --charts=16     # the same, spelled as a flag
 *   node scripts/measure-dashboard-render.mjs --rows=200      # rows per chart
 *   node scripts/measure-dashboard-render.mjs --renders=10    # how many times to render
 *
 * A POSITIONAL NUMBER IS THE CHART COUNT ONLY. Rows and renders change only by their own flags: a command
 * like `measure-dashboard-render.mjs 32 32` asks for 32 charts and is refused rather than quietly reading
 * the second number as some other setting.
 *
 * It fails loudly (exit 1) rather than printing a number that measures nothing: N fences that do not carry
 * N distinct `specKey`s (the run would time the renderer's in-call cache), the Design kit not being
 * installed, `RENDERER_DOWN_NOTE` in the result (the renderer was down, so the charts stayed code), or a
 * rendered-SVG count that differs from the chart count.
 *
 * The default 32 is deliberately under the 40 a dashboard may carry, so the run is a realistic one and not
 * the refusal path. Nothing here writes a version, an artifact or a row: the renderer is called directly.
 *
 * The document (and so the distinct-spec check) is built BEFORE the Design kit is opened, so a host with no
 * kit still reports the fence and spec-key counts before it exits 1.
 */

import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..");
const BUNDLE = join(REPO, "bundles", "artifacts", "server");

const { assembleDocument, documentLimitsFor, DASHBOARD_SPECS_PER_VERSION, countSpecFences } =
  await import(pathToFileURL(join(REPO, "servers/gateway/reports/document.js")).href);
const { chartBlock } = await import(
  pathToFileURL(join(REPO, "servers/gateway/reports/blocks/present/chart.js")).href
);
const { renderVersion, RENDERER_DOWN_NOTE } = await import(pathToFileURL(join(BUNDLE, "render.js")).href);
const { LIMITS } = await import(pathToFileURL(join(BUNDLE, "limits.js")).href);
// The SAME seam the gateway hands `renderVersion` (boot/mcp-mounts.js): it opens the installed Design kit
// from this Crow home and answers null when there is none.
const { createDesign } = await import(pathToFileURL(join(BUNDLE, "design.js")).href);
const { resolveCrowHome } = await import(pathToFileURL(join(REPO, "servers/shared/crow-home.js")).href);
const { markdownBlocks } = await import(pathToFileURL(join(REPO, "servers/blog/renderer.js")).href);

/* ------------------------------------------------------------------------ the arguments */

/** The `--name=value` / `--name value` flag, or undefined: never a positional argument. */
function flagOf(argv, names) {
  const flags = names.map((name) => `--${name}`);
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index];
    for (const flag of flags) {
      if (item === flag) {
        const next = argv[index + 1];
        return next != null && !next.startsWith("--") ? next : undefined;
      }
      if (item.startsWith(`${flag}=`)) return item.slice(flag.length + 1) || undefined;
    }
  }
  return undefined;
}

function positiveInteger(value, fallback) {
  if (value == null) return fallback;
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : fallback;
}

const argv = process.argv.slice(2);
const positionals = argv.filter((item) => !/^--?[A-Za-z]/.test(item) && Number.isFinite(Number(item)));
if (positionals.length > 1) {
  console.error(
    `only one bare number is read, and it is the CHART COUNT: got ${positionals.join(" ")}. `
    + "Set rows with --rows=N and renders with --renders=N.",
  );
  process.exit(2);
}
const charts = positiveInteger(flagOf(argv, ["charts", "specs"]) ?? positionals[0], 32);
const rows = positiveInteger(flagOf(argv, ["rows"]), 50);
const renders = positiveInteger(flagOf(argv, ["renders"]), 5);

if (charts > DASHBOARD_SPECS_PER_VERSION) {
  console.error(
    `a dashboard may carry ${DASHBOARD_SPECS_PER_VERSION} charts; ${charts} would be refused by the document check`,
  );
  process.exit(2);
}

/* --------------------------------------------------------------------- the document */

const NOW = Date.now();
const RUN = { id: "rrn-0000000000000000", trigger: "manual", startedAt: NOW, createdAt: NOW };

/** Chart `i`'s own items: `rows` rows the spec reads (`label`, `value`), the values offset by the chart's
 *  index so no two charts carry the same inline `data.values`. */
function chartItems(index) {
  return Array.from({ length: rows }, (_, row) => ({
    label: `row ${row + 1}`,
    value: (row * 7) % 100 + index,
  }));
}

/** One chart section, written by the `chart` block itself, so the fence is exactly a run's: its own title
 *  and its own items, so its spec is distinct from every other chart's. */
function chartSection(index) {
  const block = {
    id: `c${index + 1}`,
    settings: {
      spec: {
        $schema: "https://vega.github.io/schema/vega-lite/v5.json",
        title: `Chart ${index + 1}`,
        mark: "bar",
        encoding: {
          x: { field: "label", type: "nominal", axis: { labelAngle: -45 } },
          y: { field: "value", type: "quantitative" },
        },
      },
    },
  };
  const out = chartBlock.run({ block, blockId: block.id }, { items: chartItems(index), sections: [] });
  return out.sections[out.sections.length - 1];
}

const sections = [];
const items = [];
for (let index = 0; index < charts; index += 1) {
  sections.push(chartSection(index));
  items.push(...chartItems(index));
}

// The same assembly a run makes, with the dashboard's own limits (40 charts, the 256 KB markdown cap).
const checkStart = performance.now();
const assembly = assembleDocument({
  report: { title: "Dashboard timing" },
  run: RUN,
  sections,
  items,
  allowedLinks: [],
  limits: documentLimitsFor({ delivery_mode: "dashboard" }),
});
const checkMs = performance.now() - checkStart;

const fences = countSpecFences(assembly.source.markdown);
const markdownKb = Buffer.byteLength(assembly.source.markdown, "utf8") / 1024;
if (fences !== charts) {
  console.error(`built ${fences} chart fences, expected ${charts}; the measurement would be meaningless`);
  process.exit(1);
}

/* ------------------------------------------------------------- the distinct specs */

// render.js's `specKey` is NOT exported (`const specKey = (engine, source) => …`), so it is reproduced
// here EXACTLY: `<engine>:<sha256 hex of String(source)>`, over a code block's `lang` and `code` — the
// same two values `renderVersion` keys its in-call `cache` on, read from the SAME lexer it uses
// (`markdownBlocks`), so the keys asserted here are the keys it will look up.
const specKeyOf = (engine, source) => `${engine}:${createHash("sha256").update(String(source)).digest("hex")}`;

const specKeys = markdownBlocks(assembly.source.markdown)
  .filter((block) => block.type === "code" && block.lang === "vega-lite")
  .map((block) => specKeyOf(block.lang, block.code));
const distinctSpecs = new Set(specKeys).size;
if (specKeys.length !== charts || distinctSpecs !== charts) {
  console.error(
    `the document carries ${specKeys.length} vega-lite spec keys and ${distinctSpecs} of them are distinct, `
    + `expected ${charts} distinct: renderVersion would draw the repeats from its in-call cache, so this `
    + "run would time a cache hit instead of a render",
  );
  process.exit(1);
}
console.log(`spec keys: ${specKeys.length} fences, ${distinctSpecs} distinct`);

/* --------------------------------------------------------------------- the design kit */

// Opened only now, after the check above, so a host without a kit still reports the spec-key result first.
const design = createDesign({ crowHome: resolveCrowHome() });
const kit = await design.kit();
if (!kit) {
  console.error(
    "the Design kit is not installed on this instance (no kit under "
    + `${join(resolveCrowHome(), "bundles", "design-kit")}), so renderVersion would leave every chart as `
    + "code and this run would time markdown only. Install the Design kit and run it again.",
  );
  process.exit(1);
}

/* ----------------------------------------------------------------------- the renders */

// The render options a dashboard run's write carries (artifact-bridge.js): the kit, and the dashboard's
// chart cap. No `priorRenders`: every render must draw every chart.
const source = { ...assembly.source, title: "Dashboard timing" };
const options = { markdownBlocks, design, specsLimit: DASHBOARD_SPECS_PER_VERSION };
const timings = [];
for (let index = 0; index < renders; index += 1) {
  const started = performance.now();
  const rendered = await renderVersion("document", source, options);
  const took = performance.now() - started;
  const files = Array.isArray(rendered.files) ? rendered.files : [];
  if (!files.length) {
    console.error("the renderer produced no files, so there is nothing to time");
    process.exit(1);
  }
  const notes = rendered.design && Array.isArray(rendered.design.notes) ? rendered.design.notes : [];
  if (notes.includes(RENDERER_DOWN_NOTE)) {
    console.error(
      `render ${index + 1}/${renders}: ${RENDERER_DOWN_NOTE}\n`
      + "The renderer on 127.0.0.1:8018 did not draw the charts, so this timing is markdown plus refusals, "
      + "not a dashboard render. Start the Design kit's renderer and run it again.",
    );
    process.exit(1);
  }
  const svgs = files.filter((file) => /^__render\/b\d+\.svg$/.test(String(file.path))).length;
  if (svgs !== charts) {
    console.error(
      `render ${index + 1}/${renders}: the version carries ${svgs} rendered SVG files, expected ${charts}: `
      + "the renderer did not draw every chart, so this timing is not a full dashboard render",
    );
    process.exit(1);
  }
  timings.push(took);
  console.log(`render ${index + 1}/${renders}: ${took.toFixed(1)} ms (${svgs} SVGs drawn)`);
}

const sorted = [...timings].sort((a, b) => a - b);
const middle = Math.floor(sorted.length / 2);
const median = sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
const slowest = sorted[sorted.length - 1];
const saveMs = LIMITS.saveRenderMs;
const share = (ms) => `${((ms / saveMs) * 100).toFixed(1)}%`;

console.log(
  `\ndashboard: ${charts} charts x ${rows} rows (${distinctSpecs} distinct specs, `
  + `${markdownKb.toFixed(1)} KB markdown, ${DASHBOARD_SPECS_PER_VERSION} chart cap), `
  + `document check ${checkMs.toFixed(1)} ms`,
);
console.log(`median full render over ${renders}: ${median.toFixed(1)} ms (${share(median)} of the ${saveMs} ms saveRenderMs limit)`);
console.log(`max full render over ${renders}: ${slowest.toFixed(1)} ms (${share(slowest)} of the ${saveMs} ms saveRenderMs limit)`);