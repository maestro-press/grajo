// Reports draw real charts: the bridge hands the Design kit to the artifact renderer.
//
// The artifacts renderer draws a fenced vega-lite/mermaid/d2 spec into an SVG ONLY when it is given the
// Design kit (`renderVersion`'s `if (kit)`), so a report version written without it shows every chart as
// a code block. The bridge builds the seam itself, the way the artifacts mount does
// (`servers/gateway/boot/mcp-mounts.js`): the INSTALLED bundle's own `design.js`,
// `createDesign({ crowHome: resolveCrowHome(), db: <the loader's client> })`.
//
// Harness: copied from tests/reports-artifact-bridge.test.js — a real init-db'd scratch crow.db (copied
// per test), the real artifacts bundle modules from this repo's bundle folder, and a real local blob
// store. `deps.artifacts` is the bridge's runtime seam, and the kit cases inject the seam through it as a
// STUB kit shaped like `createDesign(...)`'s `kit()` result (as tests/artifacts-design-specs.test.js
// does), so no renderer process is involved. The one degradation test uses the REAL loader, with an
// artifacts copy installed under a scratch CROW_HOME whose `design.js` is missing (an older copy).
//
// The chart-fallback cases (a chart the renderer ANSWERS and refuses) go through the run ENGINE
// (`startRun` + `executeRun`, trigger `preview`) rather than only the bridge's write seam, because what
// makes them right is not only the version's files but the run ROW: the run must complete and carry
// `CHART_FALLBACK_NOTE` in its block log, which is where a run's advisory notes are recorded and counted.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const root = mkdtempSync(join(tmpdir(), "reports-charts-"));
const REPO = new URL("..", import.meta.url).pathname;
process.env.CROW_DATA_DIR = join(root, "master");
process.env.CROW_HOME = join(root, "home");
// The installed-copy test's bundle resolves the app root through this seam.
process.env.CROW_APP_ROOT = REPO;
delete process.env.CROW_DB_PATH;
process.env.CROW_TASKS_DB_PATH = join(root, "master", "tasks.db");
mkdirSync(process.env.CROW_HOME, { recursive: true });
const MASTER = join(root, "master", "crow.db");
const BUNDLE = join(REPO, "bundles", "artifacts", "server");
const bundleImport = (file) => import(pathToFileURL(join(BUNDLE, file)).href);

const { createDbClient } = await import("../servers/db.js");
const { markdownBlocks } = await import("../servers/blog/renderer.js");
const {
  _resetArtifactsRuntimeForTest, CHART_FALLBACK_NOTE, makeWriteVersion, writeRunVersion,
} = await import("../servers/gateway/reports/artifact-bridge.js");
const { createReport, getReport, saveRecipe } = await import("../servers/gateway/reports/store.js");
const { getRun, startRun } = await import("../servers/gateway/reports/run.js");
const { runWithExpected } = await import("./helpers/run-with-expected.mjs");
const { renderVersion, RENDERER_DOWN_NOTE } = await import("../bundles/artifacts/server/render.js");
const { guardSpec, kitError } = await import("../bundles/design-kit/server/kit.js");

const bundleStore = await bundleImport("store.js");
const { initArtifactsTables } = await bundleImport("init-tables.js");
const { createBlobStore } = await bundleImport("blob-store-minio.js");
const bundleLimits = await bundleImport("limits.js");

const PROJECT = 7;
const BOT = "bot-1";
const T0 = 1_700_000_000_000;

/** A small, valid SVG: what the stub kit answers with (a real renderer's output passes the same check). */
const SVG = '<svg viewBox="0 0 10 10"><rect id="n1" width="5" height="5"><title>Node one</title></rect></svg>';

const CHART = '```vega-lite\n{"data":{"values":[{"week":"w1","new":3}]},"mark":"bar",'
  + '"encoding":{"x":{"field":"week","type":"nominal"},"y":{"field":"new","type":"quantitative"}}}\n```';
const DOC = `# Weekly listings\n\n${CHART}\n\nAfter.`;

/** A kit shaped exactly like `createDesign(...)`'s `kit()` result (see tests/artifacts-design-specs.test.js). */
function stubKit(answer = async () => SVG) {
  return {
    themes: new Map(),
    resolve: () => ({ files: [], refs: [], entries: [] }),
    calls: [],
    async render(engine, source, opts) {
      this.calls.push([engine, source, opts && opts.timeoutMs]);
      return answer(engine, source);
    },
  };
}

/** The seam shape `createDesign(...)` answers with. */
const designOf = (kit) => ({ kit: async () => kit, houseStyleFor: async () => null });

/** The same seam with no Design kit extension installed on this instance. */
const NO_KIT = { kit: async () => null, houseStyleFor: async () => null };

/* ------------------------------------------------------------------------ the harness */

const open = [];
let copied = 0;

before(() => {
  mkdirSync(join(root, "master"), { recursive: true });
  execFileSync(process.execPath, ["scripts/init-db.js"], {
    env: { ...process.env, CROW_DATA_DIR: join(root, "master") },
    stdio: "pipe",
    cwd: REPO,
  });
});

after(() => {
  for (const db of open) { try { db.close(); } catch { /* closed */ } }
  rmSync(root, { recursive: true, force: true });
});

async function freshDb() {
  const dir = join(root, "t" + (++copied));
  mkdirSync(dir);
  const crow = join(dir, "crow.db");
  copyFileSync(MASTER, crow);
  const db = createDbClient(crow);
  open.push(db);
  return db;
}

/** The artifacts runtime the bridge takes; `design` is the seam the loader would have built. */
async function runtime(db, design) {
  await initArtifactsTables(db);
  const dataDir = join(root, "blobs", String(++copied));
  mkdirSync(dataDir, { recursive: true });
  const blobs = await createBlobStore(db, dataDir, { forceKind: "local" });
  const rt = { store: bundleStore, initArtifactsTables, blobs, markdownBlocks, limits: bundleLimits.LIMITS };
  if (design !== undefined) rt.design = design;
  return rt;
}

/**
 * The same runtime with `addVersion`'s own result kept: the design meta (the rendered count and the
 * notes) is only observable on that return value — a version stores its files, not its design report.
 */
function capturing(rt) {
  const seen = { design: undefined };
  const store = {
    ...bundleStore,
    async addVersion(...args) {
      const out = await bundleStore.addVersion(...args);
      seen.design = out.design;
      return out;
    },
  };
  return { rt: { ...rt, store }, seen };
}

async function reportRow(db, title = "Weekly listings") {
  const { id } = await createReport(db, { projectId: PROJECT, owner: "owner", botId: BOT, title });
  return getReport(db, id);
}

/** A run row in the shape the engine hands the bridge. */
function runOf(suffix) {
  return { id: `rrn-0000000000${suffix}`, trigger: "manual", late: 0, startedAt: T0, createdAt: T0 };
}

/** One report run, through the engine's own `writeVersion` seam. */
async function write(rt, db, { report, markdown = DOC, run }) {
  return makeWriteVersion({ artifacts: rt })(db, {
    report,
    run: run || runOf("01"),
    result: { document: { markdown, title: report.title } },
  });
}

/** A reader for one version's files, the way any renderer reads them. */
function reader(db, rt, artifactId, n) {
  const resolve = bundleStore.contentResolver(db, rt.blobs);
  return async (path) => {
    const file = await resolve({ artifactId, versionN: n, path });
    return file && { ...file, text: file.body.toString("utf8") };
  };
}

async function versionPaths(db, artifactId, n) {
  const version = await bundleStore.getVersion(db, artifactId, n);
  return JSON.parse(version.files_json).map((file) => file.path);
}

async function versionCount(db, artifactId) {
  const { rows } = await db.execute({
    sql: "SELECT COUNT(*) AS n FROM artifact_versions WHERE artifact_id = ?", args: [artifactId],
  });
  return Number(rows[0].n);
}

async function reportVersionCount(db) {
  const { rows } = await db.execute({ sql: "SELECT COUNT(*) AS n FROM report_versions", args: [] });
  return Number(rows[0].n);
}

/** The n charts the chart block emits, as the document's own body. */
function charts(n) {
  return Array.from({ length: n }, (_v, i) =>
    `\`\`\`vega-lite\n{"data":{"values":[{"k":${i},"v":${i + 1}}]},"mark":"bar"}\n\`\`\``).join("\n\n");
}

/* ------------------------------------------------------------ a report run draws its chart */

test("with a kit: a report run's vega-lite fence is written as an SVG and the page shows it", async () => {
  const db = await freshDb();
  const kit = stubKit();
  const rt = await runtime(db, designOf(kit));
  const draft = await reportRow(db);

  const out = await write(rt, db, { report: draft });
  const n = out.artifactVersion;
  assert.equal(n, 2, "the run's version follows the artifact's seed version");
  assert.deepEqual(kit.calls.map((call) => call.slice(0, 2)),
    [["vega-lite", CHART.slice("```vega-lite\n".length, -"\n```".length)]],
    "the bridge handed the kit to the renderer");
  assert.ok(kit.calls[0][2] > 0 && kit.calls[0][2] <= 60000, "the call carries the save deadline");

  const pointed = await getReport(db, draft.id);
  const paths = await versionPaths(db, pointed.artifact_id, n);
  assert.ok(paths.includes("__render/b2.svg"), "the chart is a file of the version");
  assert.ok(paths.includes("__render/index.json"), "with the spec index the next version reuses");

  const at = reader(db, rt, pointed.artifact_id, n);
  const svg = await at("__render/b2.svg");
  assert.equal(svg.contentType, "image/svg+xml");
  assert.match(svg.text, /^<svg/);

  const html = await at("index.html");
  assert.ok(html.text.includes('<figure class="spec"><img src="__render/b2.svg" alt="Vega-Lite chart">'),
    "the page shows the chart");
  assert.ok(!html.text.includes("language-vega-lite"), "and not the code block it used to be");

  const version = await bundleStore.getVersion(db, pointed.artifact_id, n);
  assert.ok(JSON.parse(version.source_json).markdown.includes(CHART),
    "the spec stays in the source, so a later version can re-render it");
});

/* ------------------------------------------------------ with no kit installed, nothing moves */

test("with no kit installed: the version is byte-for-byte today's, and no note is added", async () => {
  const db = await freshDb();
  const captured = capturing(await runtime(db, NO_KIT));
  const draft = await reportRow(db);

  const out = await write(captured.rt, db, { report: draft });
  const pointed = await getReport(db, draft.id);
  const paths = await versionPaths(db, pointed.artifact_id, out.artifactVersion);
  assert.ok(!paths.some((path) => path.startsWith("__render/")), "no rendered file, no index");

  // What the renderer produced before the bridge learned about the Design kit.
  const today = await renderVersion("document", { markdown: DOC, title: draft.title }, { markdownBlocks });
  assert.equal(today.files.length, 1, "the pre-kit render is the page alone");

  const html = await (reader(db, captured.rt, pointed.artifact_id, out.artifactVersion))("index.html");
  assert.ok(Buffer.compare(html.body, today.files[0].body) === 0, "byte-for-byte the pre-kit page");
  assert.ok(html.text.includes("language-vega-lite"), "the fence is still a code block");

  assert.equal(captured.seen.design, null, "no note: this is today's behaviour, not a downgrade");
});

/* ------------------------------------------------------------ the seam that cannot be loaded */

test("the seam failing to load: the run still writes, and one warning names only the error code", async () => {
  // The REAL loader, against an installed artifacts copy older than this seam: its server/ carries no
  // design.js, so the import throws and the bridge continues with design: null.
  const home = join(root, "home-no-design");
  const serverDir = join(home, "bundles", "artifacts", "server");
  mkdirSync(join(home, "bundles", "artifacts"), { recursive: true });
  cpSync(BUNDLE, serverDir, { recursive: true });
  rmSync(join(serverDir, "design.js"));
  const dataDir = join(root, "data-no-design");
  mkdirSync(dataDir, { recursive: true });
  copyFileSync(MASTER, join(dataDir, "crow.db"));

  const saved = { home: process.env.CROW_HOME, data: process.env.CROW_DATA_DIR };
  const realWarn = console.warn;
  const warnings = [];
  process.env.CROW_HOME = home;
  process.env.CROW_DATA_DIR = dataDir;
  _resetArtifactsRuntimeForTest();
  const db = createDbClient(join(dataDir, "crow.db"));
  try {
    // Pin the blob backend so the loader's own store resolution never probes for MinIO.
    await initArtifactsTables(db);
    await db.execute({
      sql: "INSERT OR REPLACE INTO artifact_store_meta (key, value) VALUES ('store_kind', 'local')", args: [],
    });
    const draft = await reportRow(db);
    console.warn = (...args) => { warnings.push(args.join(" ")); };
    const first = await writeRunVersion(db, { db }, { report: draft, run: runOf("31"), source: { markdown: DOC, title: draft.title } });
    const second = await writeRunVersion(db, { db }, {
      report: await getReport(db, draft.id), run: runOf("32"),
      source: { markdown: DOC + "\n\nMore.", title: draft.title },
    });
    console.warn = realWarn;

    assert.equal(first, 2);
    assert.equal(second, 3, "the run after the degraded one writes too");
    const pointed = await getReport(db, draft.id);
    const paths = await versionPaths(db, pointed.artifact_id, first);
    assert.ok(paths.includes("index.html"), "the version is written");
    assert.ok(!paths.some((path) => path.startsWith("__render/")), "charts stay code; the run is not failed");

    assert.equal(warnings.length, 1, "one line for the process, not one per run");
    assert.match(warnings[0],
      /^\[reports\] the Design kit seam could not be loaded \((?:[A-Z_]+)\); charts stay code$/,
      "only an error code, never the error's own text");
    assert.ok(!warnings[0].includes(serverDir), "no path is logged");
  } finally {
    console.warn = realWarn;
    _resetArtifactsRuntimeForTest();
    try { db.close(); } catch { /* closed */ }
    process.env.CROW_HOME = saved.home;
    process.env.CROW_DATA_DIR = saved.data;
  }
});

/* ---------------------------------------------------------------- the renderer's 12-chart cap */

test("with a kit: thirteen charts are refused at version write with too_many_specs, twelve are written", async () => {
  const db = await freshDb();
  const rt = await runtime(db, designOf(stubKit()));
  const draft = await reportRow(db);

  const twelve = await write(rt, db, { report: draft, markdown: `# Weekly listings\n\n${charts(12)}`, run: runOf("41") });
  const pointed = await getReport(db, draft.id);
  assert.ok((await versionPaths(db, pointed.artifact_id, twelve.artifactVersion)).includes("__render/b12.svg"),
    "twelve charts render");

  const versionsBefore = await versionCount(db, pointed.artifact_id);
  const mappedBefore = await reportVersionCount(db);
  await assert.rejects(
    () => write(rt, db, { report: pointed, markdown: `# Weekly listings\n\n${charts(13)}`, run: runOf("42") }),
    (err) => {
      assert.equal(err.code, "too_many_specs", "the renderer's own cap, reached now that the kit is there");
      assert.equal(err.message, "at most 12 charts and diagrams per document");
      return true;
    },
  );
  assert.equal(await versionCount(db, pointed.artifact_id), versionsBefore, "no version was written");
  assert.equal(await reportVersionCount(db), mappedBefore, "and no run-to-version row");

  // Without the kit the same document is only ever code, exactly as before this change.
  const plain = await write(await runtime(db, NO_KIT), db, {
    report: pointed, markdown: `# Weekly listings\n\n${charts(13)}`, run: runOf("43"),
  });
  assert.ok(plain.artifactVersion > twelve.artifactVersion);
});

/* --------------------------------------------------------------------- a renderer that is down */

test("with a kit whose renderer is down: charts stay code under the note, and the run still writes", async () => {
  const db = await freshDb();
  const down = stubKit(async () => { throw kitError("render_unavailable", { retryable: true }); });
  const captured = capturing(await runtime(db, designOf(down)));
  const draft = await reportRow(db);

  const out = await write(captured.rt, db, { report: draft, run: runOf("51") });
  const pointed = await getReport(db, draft.id);
  const paths = await versionPaths(db, pointed.artifact_id, out.artifactVersion);
  assert.ok(!paths.some((path) => path.startsWith("__render/")), "no SVG for a renderer that is down");
  const html = await (reader(db, captured.rt, pointed.artifact_id, out.artifactVersion))("index.html");
  assert.ok(html.text.includes("language-vega-lite"), "the fence is shown as code");

  assert.deepEqual(captured.seen.design?.notes, [RENDERER_DOWN_NOTE],
    "the version carries the renderer's own note");
  assert.equal(captured.seen.design?.rendered, 0);
  assert.equal(await reportVersionCount(db), 1, "the run is recorded all the same");
});

/* ------------------------------------------ one chart that cannot be drawn must not fail the run */
// `renderVersion` keeps every fence as code only for `render_unavailable`. A renderer that ANSWERS and
// refuses a chart (`render_failed`: a data-driven Vega error, an unsafe SVG, or one that is not
// well-formed) or answers over its size cap (`render_too_large`) throws instead, and that throw used to
// fail the whole run (`writeRunVersion` rethrew it, `run.js` marked the run `failed`). The Design kit's
// own guard refuses a spec for its CONTENT too (`bad_spec`: a URL, a backslash, a `click`/`link`
// directive), and a report's fence is built from item text, so the same throw comes from data the run
// never chose. One bad chart must not cost the owner the report: the bridge retries the same write ONCE
// with `design: null` and the run records `CHART_FALLBACK_NOTE`.

/** Three charts, each with its own value, so a stub can refuse exactly one of them. */
const THREE = "# Weekly listings\n\n" + ["w1", "w2", "w3"].map((week) =>
  `\`\`\`vega-lite\n{"data":{"values":[{"week":"${week}","new":3}]},"mark":"bar"}\n\`\`\``).join("\n\n");

/** A kit answer that renders two charts and refuses the middle one however it is asked. */
const refusesSecond = (refuse) => async (_engine, source) => (source.includes('"w2"') ? refuse() : SVG);

/**
 * One PREVIEW run through the run ENGINE, so the warning is read off the RUN ROW — the place an owner's
 * run history counts it — and not only off the version.
 */
async function engineRun(rt, db, markdown) {
  const draft = await reportRow(db);
  await saveRecipe(db, { reportId: draft.id, recipe: { blocks: [] }, authorKind: "owner" });
  const report = await getReport(db, draft.id);
  const { runId } = await startRun(db, { now: () => T0 }, {
    reportId: report.id, trigger: "preview", requestedBy: "owner",
  });
  const out = await runWithExpected(db, {
    now: () => T0,
    getSecrets: () => [],
    runBlocks: async () => ({
      items: [{ title: "One new listing", url: "https://example.com/one" }],
      sections: [], warnings: [], sourceErrors: [], stateWrites: [],
      document: { markdown, title: report.title },
      allowedLinks: ["https://example.com/one"],
    }),
    writeVersion: makeWriteVersion({ artifacts: rt }),
    autoResolveRecipientThreads: async () => {},
    deliver: async () => {},
  }, runId);
  return { out, run: await getRun(db, runId), report: await getReport(db, draft.id) };
}

/**
 * The assertions every fallback case makes: the run completes, the version is all code, the note is on it.
 * `kit` is the stub kit that refuses the middle chart; the extra cases only change how it refuses.
 */
async function fallbackCase(kit) {
  const db = await freshDb();
  const rt = await runtime(db, designOf(kit));
  const { out, run, report } = await engineRun(rt, db, THREE);

  assert.equal(out.status, "ok", "the run completes; one bad chart does not fail it");
  const n = run.artifactVersion;
  assert.ok(Number.isInteger(n) && n > 1, "the version was written");
  assert.equal(run.blockLog?.sourceErrors?.length ?? 0, 0, "no source error was invented");

  const paths = await versionPaths(db, report.artifact_id, n);
  assert.ok(!paths.some((path) => path.startsWith("__render/")), "no rendered file and no spec index");
  assert.ok(paths.includes("index.html"));
  const html = await (reader(db, rt, report.artifact_id, n))("index.html");
  assert.equal((html.text.match(/language-vega-lite/g) || []).length, 3, "all three fences stay code");
  assert.ok(!html.text.includes('<figure class="spec">'), "and no chart is shown");

  assert.deepEqual(run.blockLog.warnings, [{ source: "charts", message: CHART_FALLBACK_NOTE }],
    "the run carries the one sentence, in the block log a run history counts");
  assert.equal(kit.calls.length, 2,
    "the refused attempt reached two charts; the code-only retry reached the kit not at all");
  assert.equal(await reportVersionCount(db), 1, "the retry's version is the one the run recorded");
  return { db, rt, out, run, report };
}

test("a chart the renderer refuses (render_failed): the version is code and the run carries the note", async () => {
  await fallbackCase(stubKit(refusesSecond(() => {
    throw kitError("render_failed", { category: "parse error", line: 3 });
  })));
});

test("a chart over the SVG size cap (render_too_large): the version is code and the run carries the note", async () => {
  await fallbackCase(stubKit(refusesSecond(() => { throw kitError("render_too_large"); })));
});

test("an unsafe rendered SVG (a <script>): the SVG check refuses it, the run still writes all code", async () => {
  const { rt, run, report, db } = await fallbackCase(
    stubKit(refusesSecond(() => '<svg viewBox="0 0 10 10"><script>alert(1)</script></svg>')));

  const html = await (reader(db, rt, report.artifact_id, run.artifactVersion))("index.html");
  assert.ok(!html.text.includes("alert(1)"), "the refused SVG is nowhere in the page");
});

test("a rendered SVG that is not well-formed: refused, the run still writes all code", async () => {
  await fallbackCase(stubKit(refusesSecond(() => '<svg viewBox="0 0 10 10"><rect width="5"></svg>')));
});

// A fence whose TEXT the kit refuses (never a render: `guardSpec` answers first). A report builds its
// fences from item text, so a URL or a Windows path inside a node label is ordinary data.
const URL_LABEL_DIAGRAM = `# Weekly listings\n\n${CHART}\n\n\`\`\`mermaid\nflowchart LR\n  a[New listing at https://example.com/a] --> b[review]\n\`\`\``;

/**
 * A kit answer that behaves like the real one's front door: `guardSpec` decides first (it refuses the
 * mermaid fence above with `bad_spec`, reason `links`, because MERMAID_LINKS refuses `//`), and whatever
 * it accepts is drawn.
 */
async function guardedDraw(engine, source) {
  guardSpec(engine, source);
  return SVG;
}

test("a fence the kit refuses for its content (bad_spec): the run completes, all code, with the note", async () => {
  const db = await freshDb();
  const kit = stubKit(guardedDraw);
  const rt = await runtime(db, designOf(kit));
  const { out, run, report } = await engineRun(rt, db, URL_LABEL_DIAGRAM);

  assert.equal(out.status, "ok", "a fence refused for its content is a property of the data, not the report");
  assert.ok(Number.isInteger(run.artifactVersion) && run.artifactVersion > 1, "the version was written");

  const paths = await versionPaths(db, report.artifact_id, run.artifactVersion);
  assert.ok(!paths.some((path) => path.startsWith("__render/")), "no rendered file and no spec index");
  const html = await (reader(db, rt, report.artifact_id, run.artifactVersion))("index.html");
  assert.ok(html.text.includes("language-vega-lite"), "the chart fence is code");
  assert.ok(html.text.includes("language-mermaid"), "and so is the refused diagram fence");
  assert.ok(!html.text.includes('<figure class="spec">'), "and no chart is shown");

  assert.deepEqual(run.blockLog.warnings, [{ source: "charts", message: CHART_FALLBACK_NOTE }],
    "the run carries the one sentence");
  assert.equal(kit.calls.length, 2,
    "the chart was drawn, the diagram refused, and the code-only retry never reached the kit");
  assert.equal(await reportVersionCount(db), 1, "the retry's version is the one the run recorded");
});

test("too_many_specs is NOT retried: thirteen charts still fail the run, and no note is recorded", async () => {
  const db = await freshDb();
  const rt = await runtime(db, designOf(stubKit()));
  const { out, run, report } = await engineRun(rt, db, `# Weekly listings\n\n${charts(13)}`);

  assert.equal(out.status, "failed", "the renderer's own cap still fails the run, as before");
  assert.equal(run.errorText, "at most 12 charts and diagrams per document");
  assert.equal(run.artifactVersion, null, "no version was written");
  assert.equal(await reportVersionCount(db), 0, "and no run-to-version row");
  // A retry would have SUCCEEDED (without the kit the same document is only ever code), so a written
  // version here would mean the cap had been retried away. There is none.
  assert.equal(await versionCount(db, report.artifact_id), 1, "only the artifact's seed version exists");
  assert.equal(run.blockLog?.warnings, undefined, "and no note was recorded");
});

test("a good run with three charts renders all three and records no note", async () => {
  const db = await freshDb();
  const kit = stubKit();
  const rt = await runtime(db, designOf(kit));
  const { out, run, report } = await engineRun(rt, db, THREE);

  assert.equal(out.status, "ok");
  const paths = await versionPaths(db, report.artifact_id, run.artifactVersion);
  assert.deepEqual(paths.filter((path) => path.startsWith("__render/")).sort(),
    ["__render/b2.svg", "__render/b3.svg", "__render/b4.svg", "__render/index.json"],
    "every chart is drawn: no fallback happened");
  assert.equal(kit.calls.length, 3, "one render per chart, and no retry");
  assert.equal(run.blockLog.warnings, undefined, "no note: nothing fell back");
});