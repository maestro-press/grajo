/**
 * The Data Dashboard panel's three tabs (plan 64/T5): `tab.data`, `tab.new`, `tab.mine`.
 *
 * What this file pins, and why each one matters:
 *   - THE RECIPE THE BUILDER MAKES IS THE RECIPE A REPORT TAKES: a fixed set of menu choices is built
 *     into a recipe by the panel's own `buildDashboardRecipe`, that recipe passes the reports door's own
 *     validator (`validateRecipe`, `blocks/index.js`) with no problems, and the door's save path
 *     (`botSaveRecipe` — the exact call `crow_dashboard_update` makes: HANDLERS.crow_dashboard_update →
 *     crow_report_set_recipe → saveRecipeForBot → botSaveRecipe) accepts it UNCHANGED. The only difference
 *     the store is allowed to make is the server-side `authoredBy` stamp it puts on a text block, and that
 *     is asserted, not waved through.
 *   - EVERY TAB RENDERS, with no dataset and with two: one page each, never an exception.
 *   - EVERY SHOWN VALUE IS ESCAPED with the shared `escapeHtml`: a dataset name, a table name, a column
 *     name and a dashboard title carrying `<script>` (and quotes) reach the page as text only.
 *   - THE STRINGS TABLE IS COMPLETE: every key has EN and ES, and the panel uses no key the table lacks.
 *   - THE PAGE IS PHONE-SIZED: the rendered HTML uses the shared responsive components (`dataTable`'s
 *     `.table-scroll`) and no inline style carries a fixed dimension over 360px.
 *   - A 41st CHART OR MAP IS REFUSED with `new.limit_charts`, and NOTHING IS WRITTEN: the panel emits no
 *     pending save and the reports table keeps the rows it had.
 *   - THE DATA TAB'S ENGINE ERRORS ARE CODE WORDS: a refused statement, a timeout and a failure each map to
 *     their own approved sentence, and the engine's own message never reaches the page.
 *   - AN EDIT KEEPS WHAT THE MENUS DO NOT SHOW: each form block carries the identity of the saved block it
 *     was drawn from, and a save starts from that block's own object and overwrites only the fields the
 *     menus edit (a stacked bar, an axis title, a colour map, a table's `maxRows`, a heading and a recipe's
 *     own SQL all survive). The identity is only ever used to PICK a block: a tampered one cannot reach a
 *     block of another dashboard, and is ignored.
 *
 * Harness: a scratch home and data dir (set before any app module is imported), a real crow.db from
 * scripts/init-db.js, two real SQLite dataset files in two projects' `databases/` folders (so the schema
 * read and the query engine run for real), and the panel's own handler driven directly — the same call
 * the dashboard dispatcher makes — with a layout that returns the page body and its scripts.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { rmScratch } from "./helpers/safe-rm.js";

const ROOT = join(import.meta.dirname, "..");
const HOME = mkdtempSync(join(tmpdir(), "crow-dd-builder-"));
const DATA = join(HOME, "data");
const CROW_HOME = join(HOME, ".crow");
mkdirSync(DATA, { recursive: true });
mkdirSync(CROW_HOME, { recursive: true });
process.env.HOME = HOME;
process.env.CROW_HOME = CROW_HOME;
process.env.CROW_DATA_DIR = DATA;
process.env.CROW_DB_PATH = join(DATA, "crow.db");
delete process.env.CROW_TASKS_DB_PATH;
after(() => {
  try { state?.db?.close(); } catch { /* already closed */ }
  rmScratch(HOME);
});

before(() => {
  execFileSync(process.execPath, ["scripts/init-db.js"], { cwd: ROOT, env: process.env, stdio: "pipe" });
});

const CORE = join(DATA, "crow.db");

const { createDbClient } = await import("../servers/db.js");
const { createReport, getReport, listReports } = await import("../servers/gateway/reports/store.js");
const { validateRecipe } = await import("../servers/gateway/reports/blocks/index.js");
const { botSaveRecipe } = await import("../servers/gateway/reports/approvals.js");
const { DASHBOARD_SPECS_PER_VERSION } = await import("../servers/gateway/reports/delivery-mode.js");
const { escapeHtml } = await import("../servers/gateway/dashboard/shared/components.js");
const { default: panel, buildDashboardRecipe, dashboardSql, queryFailureKey, loadAppModules } = await import(
  "../bundles/data-dashboard/panel/data-dashboard.js"
);
const { STRINGS } = await import("../bundles/data-dashboard/panel/strings.js");
// `buildDashboardRecipe` borrows the app's own chart mapper, so the panel's module set is loaded first —
// exactly as the handler does on the first page view.
await loadAppModules(ROOT);

/** A hostile name: markup plus a quote, the two things a template forgets. */
const EVIL = `<script>alert("x")</script>`;
/** The same name inside a SQLite identifier: quotes are doubled by the engine, `"` stays one character. */
const EVIL_TABLE = `tab<script>"x`;
const EVIL_COLUMN = `col<script>"y`;

/** One project row, an active space of this instance. */
async function project(db, slug, name) {
  const made = await db.execute({
    sql: `INSERT INTO project_spaces (slug, name, type, status, storage_prefix)
          VALUES (?, ?, 'general', 'active', ?)`,
    args: [slug, name, `projects/${slug}/`],
  });
  return Number(made.lastInsertRowid);
}

/** A real SQLite file in a project's `databases/` folder: the folder the reports `dataset` block reads. */
function datasetFile(projectId, fileName, { evil = false } = {}) {
  const dir = join(DATA, "projects", String(projectId), "databases");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, fileName);
  const raw = new Database(path);
  try {
    if (evil) {
      raw.exec(`CREATE TABLE "tab<script>""x" ("col<script>""y" TEXT)`);
      raw.exec(`INSERT INTO "tab<script>""x" VALUES ('a')`);
    } else {
      raw.exec("CREATE TABLE readings (region TEXT, value INTEGER)");
      raw.exec("INSERT INTO readings VALUES ('North', 40), ('South', 12)");
      raw.exec("CREATE TABLE notes (body TEXT)");
    }
  } finally {
    raw.close();
  }
  return path;
}

/** One `data_backends` row for a real file, the way `crow_data_create_database` writes one. */
function registerDataset(db, projectId, name, path) {
  return db.execute({
    sql: "INSERT INTO data_backends (project_id, name, backend_type, connection_ref, status) VALUES (?, ?, 'sqlite', ?, 'connected')",
    args: [projectId, name, JSON.stringify({ path })],
  });
}

/**
 * One finished run of a report, plus the version row a view needs. `artifact_versions` belongs to the
 * Artifacts extension, which this scratch instance does not install, so the two columns the panel reads
 * are made here — the same shape the reports page's own version lookup asks for.
 */
async function seedRun(db, reportId, trigger, status, recipeRev) {
  const runId = `rrn-${randomBytes(8).toString("hex")}`;
  const artifactId = `art-${randomBytes(8).toString("hex")}`;
  await db.execute({
    sql: `INSERT INTO report_runs (id, report_id, "trigger", requested_by, status, recipe_rev, created_at)
          VALUES (?, ?, ?, 'owner', ?, ?, ?)`,
    args: [runId, reportId, trigger, status, recipeRev, Date.now()],
  });
  await db.execute({
    sql: `INSERT INTO report_versions (artifact_id, n, report_id, run_id, "trigger", created_at)
          VALUES (?, 1, ?, ?, ?, ?)`,
    args: [artifactId, reportId, runId, trigger, Date.now()],
  });
  await db.execute({ sql: "INSERT INTO artifact_versions (artifact_id, n) VALUES (?, 1)", args: [artifactId] });
  return runId;
}

/**
 * The page a panel handler call renders, its body and its client script kept apart: a check of what the
 * page SHOWS must not read the script's own words, and a check of what the script DOES must not read the
 * page's markup.
 */
async function renderParts(db, { method = "GET", query = {}, body = null, lang = "en" } = {}) {
  const req = { method, query, body: body == null ? undefined : body, csrfToken: "" };
  const res = {
    headersSent: false,
    set() { return this; },
    status() { return this; },
    type() { return this; },
    send() { return this; },
  };
  const page = { content: "", scripts: "" };
  await panel.handler(req, res, {
    db,
    lang,
    appRoot: ROOT,
    layout: ({ content, scripts }) => {
      page.content = String(content || "");
      page.scripts = String(scripts || "");
      return page.content + page.scripts;
    },
  });
  return { ...page, html: page.content + page.scripts };
}

/** The page a panel handler call renders: its body plus the scripts it asked the layout for. */
async function render(db, options = {}) {
  return (await renderParts(db, options)).html;
}

/** The fixed set of menu choices every recipe assertion is built from. */
const menuState = ({ datasetId, projectId, chartCount = 1 } = {}) => ({
  project: String(projectId),
  title: "Ops overview",
  source: "dataset",
  datasetId: String(datasetId),
  database: "readings.db",
  table: "readings",
  columns: ["region", "value"],
  filters: [{ field: "value", op: "gt", value: "10" }],
  sortField: "value",
  sortDir: "desc",
  limit: 50,
  blocks: [
    ...Array.from({ length: chartCount }, () => ({
      kind: "chart", chartType: "bar", x: "region", y: "value", series: "",
    })),
    { kind: "table", columns: ["region", "value"] },
    { kind: "map", boundarySet: "regions", joinKey: "name", valueField: "value" },
    { kind: "text", heading: "Notes", content: "Updated by the owner." },
  ],
});

const state = { db: null, projectA: 0, projectB: 0, datasetA: 0, datasetB: 0, evilDataset: 0 };

before(async () => {
  const db = createDbClient(CORE);
  state.db = db;
  // The one table the panel's Open link reads that belongs to the Artifacts extension (not installed in a
  // scratch instance): its two columns, nothing more.
  await db.execute({ sql: "CREATE TABLE IF NOT EXISTS artifact_versions (artifact_id TEXT, n INTEGER)", args: [] });
  state.projectA = await project(db, "alpha", "Alpha");
  state.projectB = await project(db, "beta", "Beta");
  const fileA = datasetFile(state.projectA, "readings.db");
  const fileB = datasetFile(state.projectB, "sales.db");
  state.datasetA = Number((await registerDataset(db, state.projectA, "Readings", fileA)).lastInsertRowid);
  state.datasetB = Number((await registerDataset(db, state.projectB, "Sales", fileB)).lastInsertRowid);
  // A dataset whose names carry markup: the escape test's own source of hostile strings.
  const evilFile = datasetFile(state.projectA, "evil.db", { evil: true });
  state.evilDataset = Number((await registerDataset(db, state.projectA, `Data ${EVIL}`, evilFile)).lastInsertRowid);
});

/* ------------------------------------------------------------------- the recipe */

test("the builder's recipe passes the reports door's own validation and save", async () => {
  const built = buildDashboardRecipe(menuState({
    datasetId: state.datasetA, projectId: state.projectA,
  }), { chartLimit: DASHBOARD_SPECS_PER_VERSION });
  assert.equal(built.ok, true, JSON.stringify(built.error || ""));
  const recipe = built.recipe;

  // THE DOOR'S OWN VALIDATOR: the one `ownerSaveRecipe`, `botSaveRecipe` and every seal re-run.
  assert.deepEqual(validateRecipe(recipe), []);

  // The source block is the reports `dataset` block, and its settings are the file name plus the SQL the
  // menus make — never a path and never a `datasetId`.
  const source = recipe.blocks[0];
  assert.equal(source.type, "dataset");
  assert.deepEqual(Object.keys(source.settings).sort(), ["database", "sql"]);
  assert.equal(source.settings.database, "readings.db");
  assert.equal(source.settings.sql, dashboardSql({
    table: "readings", columns: ["region", "value"],
    filters: [{ field: "value", op: "gt", value: "10" }],
    sortField: "value", sortDir: "desc", limit: 50,
  }));
  assert.match(source.settings.sql, /^SELECT "region", "value" FROM "readings"/);
  assert.match(source.settings.sql, /WHERE "value" > 10/);
  assert.match(source.settings.sql, /ORDER BY "value" DESC/);
  assert.match(source.settings.sql, /LIMIT 50$/);

  // The present blocks are the four the approved menu offers, in menu order.
  assert.deepEqual(recipe.blocks.slice(1).map((b) => b.type), ["chart", "table", "choropleth", "text"]);
  const chart = recipe.blocks[1];
  assert.equal(chart.settings.spec.mark.type, "bar");
  assert.equal(chart.settings.spec.encoding.x.field, "region");
  assert.equal(chart.settings.spec.encoding.y.field, "value");
  assert.deepEqual(recipe.blocks[2].settings, { columns: ["region", "value"] });
  assert.deepEqual(recipe.blocks[3].settings, { boundarySet: "regions", joinKey: "name", valueField: "value" });
  assert.equal(recipe.blocks[4].settings.heading, "Notes");
  for (const block of recipe.blocks) assert.match(block.id, /^[a-z][a-z0-9_-]{0,31}$/);

  // THE DOOR'S SAVE: `crow_dashboard_update` is this exact call, so a recipe this accepts is a recipe the
  // tool accepts. Nothing in the recipe above is rewritten by it except the text block's own stamp.
  const { id } = await createReport(state.db, {
    projectId: state.projectA, owner: "owner", title: "Door check", deliveryMode: "dashboard",
  });
  const saved = await botSaveRecipe(state.db, {}, { reportId: id, recipe });
  assert.equal(Number(saved.rev), 1);
  const row = await getReport(state.db, id);
  const stored = JSON.parse(row.recipe_json);
  const stripStamps = (value) => JSON.parse(JSON.stringify(value, (key, inner) => (
    key === "authoredBy" ? undefined : inner
  )));
  assert.deepEqual(stripStamps(stored), stripStamps(recipe), "accepted unchanged");
  const textBlock = stored.blocks.find((b) => b.type === "text");
  assert.equal(textBlock.authoredBy, "bot", "the only change is the store's own author stamp");
});

test("all five chart types the menu offers are specs the chart block takes", () => {
  for (const chartType of ["bar", "grouped_bar", "line", "scatter", "pie"]) {
    const built = buildDashboardRecipe({
      ...menuState({ datasetId: state.datasetA, projectId: state.projectA, chartCount: 0 }),
      blocks: [{ kind: "chart", chartType, x: "region", y: "value", series: "" }],
    }, { chartLimit: DASHBOARD_SPECS_PER_VERSION });
    assert.equal(built.ok, true, chartType);
    assert.equal(validateRecipe(built.recipe).length, 0, chartType);
    const chart = built.recipe.blocks[1];
    assert.ok(chart && chart.type === "chart", chartType);
    assert.equal(chart.settings.spec.$schema, "https://vega.github.io/schema/vega-lite/v5.json", chartType);
  }
});

test("the other five source kinds are their own blocks with their own settings fields", () => {
  const cases = [
    ["workspace", "workspace_file", { path: "data/rows.csv" }, { path: "data/rows.csv" }],
    ["http_csv", "http_csv", { url: "https://example.com/rows.csv" }, { url: "https://example.com/rows.csv" }],
    ["http_json", "http_json", { url: "https://example.com/rows.json" }, { url: "https://example.com/rows.json" }],
    ["rss", "rss", { url: "https://example.com/feed.xml" }, { url: "https://example.com/feed.xml" }],
    [
      "mail", "mail_alerts",
      { accountId: "acc-1", folder: "INBOX/Alerts", sinceDays: 7 },
      { accountId: "acc-1", folder: "INBOX/Alerts", sinceDays: 7 },
    ],
  ];
  for (const [source, type, sourceState, expected] of cases) {
    const built = buildDashboardRecipe({
      project: String(state.projectA), title: "From the web", source, ...sourceState,
      blocks: [{ kind: "text", heading: "", content: "Words." }],
    }, { chartLimit: DASHBOARD_SPECS_PER_VERSION });
    assert.equal(built.ok, true, source);
    assert.equal(built.recipe.blocks[0].type, type, source);
    assert.deepEqual(built.recipe.blocks[0].settings, expected, source);
    assert.deepEqual(validateRecipe(built.recipe), [], source);
  }
});

/* ---------------------------------------------------------------------- tabs */

test("every tab renders with no dataset and with two datasets", async () => {
  // NO DATASET AND NO DASHBOARD, on an instance that has never had one: a bare crow.db from init-db.
  const emptyDir = join(HOME, "empty");
  mkdirSync(emptyDir, { recursive: true });
  execFileSync(process.execPath, ["scripts/init-db.js"], {
    cwd: ROOT, env: { ...process.env, CROW_DATA_DIR: emptyDir }, stdio: "pipe",
  });
  const emptyDb = createDbClient(join(emptyDir, "crow.db"));
  try {
    const empty = {
      data: await render(emptyDb, { query: { tab: "data" } }),
      new: await render(emptyDb, { query: { tab: "new" } }),
      mine: await render(emptyDb, { query: { tab: "mine" } }),
    };
    for (const [tab, html] of Object.entries(empty)) assert.ok(html.length > 0, `${tab} rendered`);
    assert.ok(empty.data.includes(STRINGS["data.none"].en), "the Data tab says there is nothing yet");
    assert.ok(empty.new.includes(STRINGS["new.title"].en), "the New tab draws its name field");
    assert.ok(empty.mine.includes(STRINGS["mine.none"].en), "the Mine tab says there is nothing yet");
  } finally {
    emptyDb.close();
  }

  const db2 = createDbClient(CORE);
  try {
    await createReport(db2, {
      projectId: state.projectB, owner: "owner", title: "Sales board", deliveryMode: "dashboard",
    });
    await createReport(db2, {
      projectId: state.projectB, owner: "owner", title: "Ops board", deliveryMode: "dashboard",
    });
    // TWO DATASETS (and two dashboards): every tab names them instead of saying there is nothing.
    for (const tab of ["data", "new", "mine"]) {
      const html = await render(db2, { query: { tab } });
      assert.ok(html.length > 0, `${tab} rendered with two datasets`);
    }
    const data = await render(db2, { query: { tab: "data" } });
    assert.ok(data.includes("Readings"), "the dataset menu lists the first dataset");
    assert.ok(data.includes("Sales"), "and the second");
    assert.equal(data.includes(STRINGS["data.none"].en), false);
    const newTab = await render(db2, { query: { tab: "new" } });
    for (const key of ["new.source.dataset", "new.source.workspace", "new.source.http_csv",
      "new.source.http_json", "new.source.rss", "new.source.mail"]) {
      assert.ok(newTab.includes(STRINGS[key].en), `the source menu offers ${key}`);
    }
    const mine = await render(db2, { query: { tab: "mine" } });
    assert.ok(mine.includes("Sales board") && mine.includes("Ops board"), "the Mine tab lists the dashboards");
    assert.equal(mine.includes(STRINGS["mine.none"].en), false);
  } finally {
    db2.close();
  }
});

test("the tab strip carries the three approved names, in EN and in ES", async () => {
  const en = await render(state.db, { query: { tab: "data" }, lang: "en" });
  for (const key of ["tab.data", "tab.new", "tab.mine"]) {
    assert.ok(en.includes(`>${STRINGS[key].en}</a>`), key);
  }
  const es = await render(state.db, { query: { tab: "data" }, lang: "es" });
  for (const key of ["tab.data", "tab.new", "tab.mine"]) {
    assert.ok(es.includes(`>${STRINGS[key].es}</a>`), `${key} in ES`);
    assert.equal(es.includes(`>${STRINGS[key].en}</a>`), false, `${key} is not left in EN`);
  }
});

/* ------------------------------------------------------------------ escaping */

test("a dataset, table, column and title with markup reach the page as text", async () => {
  const db = state.db;
  const evilTitle = `Board ${EVIL}`;
  await createReport(db, {
    projectId: state.projectA, owner: "owner", title: evilTitle, deliveryMode: "dashboard",
  });
  // The builder, opened on the hostile dataset AND its hostile table: the dataset menu, the table menu and
  // the column menu all carry those names.
  const pages = {
    data: await render(db, { query: { tab: "data", dataset: String(state.evilDataset) } }),
    new: await render(db, {
      method: "POST",
      query: { tab: "new" },
      body: {
        project: String(state.projectA),
        source: "dataset",
        dataset: String(state.evilDataset),
        database: "evil.db",
        table: EVIL_TABLE,
        title: evilTitle,
      },
    }),
    mine: await render(db, { query: { tab: "mine" } }),
  };
  for (const [tab, html] of Object.entries(pages)) {
    assert.equal(html.includes(EVIL), false, `${tab}: no raw markup from a name`);
    assert.ok(html.includes(escapeHtml(EVIL)), `${tab}: the escaped form is what is shown`);
  }
  // The schema read really happened: the hostile TABLE and COLUMN names are shown escaped.
  assert.ok(pages.data.includes(escapeHtml(EVIL_TABLE)), "the table name is escaped");
  assert.equal(pages.data.includes(EVIL_TABLE), false);
  assert.ok(pages.new.includes(escapeHtml(EVIL_COLUMN)), "the column name is escaped in the builder");
  assert.equal(pages.new.includes(EVIL_COLUMN), false);
});

/* ------------------------------------------------------------------- strings */

test("every string key has EN and ES, and the panel uses no key the table lacks", () => {
  const keys = Object.keys(STRINGS);
  assert.ok(keys.length >= 56, `the approved table is here (${keys.length} keys)`);
  for (const key of keys) {
    const entry = STRINGS[key];
    assert.ok(entry && typeof entry.en === "string" && entry.en.trim(), `${key} has EN`);
    assert.ok(entry && typeof entry.es === "string" && entry.es.trim(), `${key} has ES`);
    assert.notEqual(entry.es, entry.en, `${key} is translated`);
  }
  for (const key of [
    "tab.data", "tab.new", "tab.mine", "data.none", "data.pick", "data.tables", "data.rows",
    "data.query", "data.run", "data.result_cap", "data.refused", "data.timeout", "data.failed",
    "data.show_sql", "new.title", "new.source", "new.source.dataset", "new.source.workspace",
    "new.source.http_csv", "new.source.http_json", "new.source.rss", "new.source.mail", "new.table",
    "new.columns", "new.filter_add", "new.sort", "new.limit", "new.show_sql", "new.add_chart",
    "new.add_table", "new.add_map", "new.add_text", "new.chart_type", "chart.bar", "chart.grouped_bar",
    "chart.line", "chart.scatter", "chart.pie", "new.x", "new.y", "new.series", "new.move_up",
    "new.move_down", "new.remove", "new.preview", "new.save", "new.limit_charts", "mine.none",
    "mine.open", "mine.edit", "mine.refresh", "mine.updated", "mine.waiting", "mine.go_live",
    "mine.delete", "mine.delete_confirm",
  ]) {
    assert.ok(Object.hasOwn(STRINGS, key), `${key} is in the table`);
  }
  // The panel's own source: every key it asks for exists. `tr("key")` is the one call site shape the
  // render context hands out, so a rename or a typo is caught here rather than at render time.
  const src = readFileSync(join(ROOT, "bundles/data-dashboard/panel/data-dashboard.js"), "utf8");
  const used = new Set();
  for (const match of src.matchAll(/\btr\(\s*"([^"]+)"/g)) used.add(match[1]);
  assert.ok(used.size >= 10, "the panel really asks the table for its words");
  for (const key of used) assert.ok(Object.hasOwn(STRINGS, key), `the panel uses ${key}, which is missing`);
  // And nothing in the panel is a sentence of its own: no literal longer than a key appears in tr().
  for (const key of used) assert.ok(!/\s/.test(key), `${key} is a key, not a sentence`);
});

/* --------------------------------------------------------------- phone width */

test("every tab is phone-sized: shared responsive components, no fixed width over 360px", async () => {
  const db = state.db;
  const pages = [
    await render(db, { query: { tab: "data", dataset: String(state.datasetA) } }),
    await render(db, { query: { tab: "new", project: String(state.projectA), source: "dataset", dataset: String(state.datasetA) } }),
    await render(db, { query: { tab: "mine" } }),
  ];
  // The shared components, not a hand-rolled table: the Data tab's tables go through `dataTable`, whose
  // wrapper is what scrolls a wide table inside its card instead of pushing the page sideways.
  assert.ok(pages[0].includes("table-scroll"), "a table is wrapped by the shared scroll container");
  assert.ok(pages[0].includes('class="data-table'), "the shared data table class is used");
  for (const html of pages) {
    assert.ok(html.includes('class="btn '), "buttons are the shared component");
    // No inline style may pin a dimension past a phone's own width.
    for (const match of html.matchAll(/style="([^"]*)"/g)) {
      for (const dim of match[1].matchAll(/(\d+(?:\.\d+)?)px/g)) {
        assert.ok(Number(dim[1]) <= 360, `inline style pins ${dim[1]}px: ${match[1]}`);
      }
      assert.equal(/\bwidth\s*:\s*\d+/.test(match[1]), false, `inline style pins a width: ${match[1]}`);
    }
  }
});

/* ------------------------------------------------------------------- the cap */

test("a 41st chart or map is refused with new.limit_charts and writes nothing", async () => {
  const db = state.db;
  // 40 charts and a map is 41 — the cap counts both, because the document's fences and its maps are the
  // same page. `new.limit_charts` is the sentence, and its number comes from the code that holds the 40.
  const over = buildDashboardRecipe({
    ...menuState({ datasetId: state.datasetA, projectId: state.projectA, chartCount: 40 }),
    blocks: [
      ...Array.from({ length: 40 }, () => ({ kind: "chart", chartType: "bar", x: "region", y: "value" })),
      { kind: "map", boundarySet: "regions", joinKey: "name", valueField: "value" },
    ],
  }, { chartLimit: DASHBOARD_SPECS_PER_VERSION });
  assert.equal(over.ok, false);
  assert.equal(over.error, "limit_charts");
  assert.equal(DASHBOARD_SPECS_PER_VERSION, 40);

  const before = (await listReports(db, { projectId: state.projectB })).length;
  /** A posted builder body with `count` chart blocks already chosen. */
  const chartBody = (action, count) => {
    const body = {
      action,
      project: String(state.projectB),
      title: "Too many",
      source: "dataset",
      dataset: String(state.datasetB),
      table: "readings",
    };
    for (let i = 0; i < count; i += 1) {
      body[`b${i}.kind`] = "chart";
      body[`b${i}.chart_type`] = "bar";
      body[`b${i}.x`] = "region";
      body[`b${i}.y`] = "value";
    }
    return body;
  };
  const html = await render(db, { method: "POST", query: { tab: "new" }, body: chartBody("add_chart", 40) });
  const limitText = STRINGS["new.limit_charts"].en.replace("{n}", String(DASHBOARD_SPECS_PER_VERSION));
  assert.ok(html.includes(limitText), "the cap is said in its approved words");
  assert.equal(html.includes("data-dd-save"), false, "and no save is offered");
  assert.equal((await listReports(db, { projectId: state.projectB })).length, before, "nothing was written");

  // A save posted by hand with 41 charts is refused the same way: the cap is not only a button's rule.
  const saved = await render(db, { method: "POST", query: { tab: "new" }, body: chartBody("save", 41) });
  assert.ok(saved.includes(limitText), "a hand-posted 41st chart is refused too");
  assert.equal(saved.includes("data-dd-save"), false);
  assert.equal((await listReports(db, { projectId: state.projectB })).length, before, "still nothing written");
});

/* ----------------------------------------------------------------- the data tab */

test("the data tab maps the engine's failures to approved words, never the engine's message", async () => {
  const db = state.db;
  assert.equal(queryFailureKey(new Error("Only read-only queries (SELECT, WITH, EXPLAIN, PRAGMA, VALUES) are allowed.")), "data.refused");
  assert.equal(queryFailureKey(new Error("Only one statement per query.")), "data.refused");
  assert.equal(queryFailureKey(new Error("Query timed out (10s limit)")), "data.timeout");
  assert.equal(queryFailureKey(new Error('no such table: nope')), "data.failed");

  const refused = await render(db, {
    query: { tab: "data", dataset: String(state.datasetA), show_sql: "1", q: "DELETE FROM readings" },
  });
  assert.ok(refused.includes(STRINGS["data.refused"].en), "a write is refused in the owner's words");
  assert.equal(refused.includes("Only read-only queries"), false, "the engine's own message is not shown");

  const failed = await render(db, {
    query: { tab: "data", dataset: String(state.datasetA), show_sql: "1", q: "SELECT * FROM nope" },
  });
  assert.ok(failed.includes(STRINGS["data.failed"].en));
  assert.equal(failed.includes("no such table"), false);

  // A query that runs shows its rows, and the box only appears behind the approved toggle.
  const ok = await render(db, {
    query: { tab: "data", dataset: String(state.datasetA), show_sql: "1", q: "SELECT region, value FROM readings" },
  });
  assert.ok(ok.includes("North") && ok.includes("South"), "the rows are shown");
  const closed = await render(db, { query: { tab: "data", dataset: String(state.datasetA) } });
  assert.equal(closed.includes('name="q"'), false, "the SQL box is behind the toggle");
  assert.ok(closed.includes(STRINGS["data.show_sql"].en), "which is offered in its approved words");
  // The table list carries row counts in the approved shape.
  assert.ok(ok.includes(STRINGS["data.rows"].en.replace("{n}", "2")), "the table's row count is shown");
});

/* --------------------------------------------------------------- the save carrier */

test("a Save renders the carrier the client writes through the owner's own routes", async () => {
  const db = state.db;
  // CREATE: the builder posts itself, the panel builds the recipe, and the page carries it for the client.
  const html = await render(db, {
    method: "POST",
    query: { tab: "new" },
    body: {
      action: "save",
      project: String(state.projectB),
      title: "Web board",
      source: "dataset",
      dataset: String(state.datasetB),
      table: "readings",
      columns: ["region", "value"],
      "f0.field": "value",
      "f0.op": "gt",
      "f0.value": "10",
      sort_field: "value",
      sort_dir: "desc",
      limit: "25",
      "b0.kind": "chart",
      "b0.chart_type": "line",
      "b0.x": "region",
      "b0.y": "value",
      "b1.kind": "text",
      "b1.heading": "Notes",
      "b1.content": "Words.",
    },
  });
  const carrier = html.match(/data-dd-save[\s\S]*?data-dd-recipe="([^"]*)"/);
  assert.ok(carrier, "the pending save carrier is on the page");
  assert.ok(html.includes(`data-dd-project="${state.projectB}"`), "the carrier names the project");
  assert.ok(html.includes('data-dd-report=""'), "a create names no report yet");
  const carried = JSON.parse(carrier[1].replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&"));
  assert.deepEqual(validateRecipe(carried), [], "the carried recipe is the one the door accepts");
  assert.equal(carried.blocks[0].type, "dataset");
  assert.match(carried.blocks[0].settings.sql, /WHERE "value" > 10 ORDER BY "value" DESC LIMIT 25$/);
  assert.deepEqual(carried.blocks.slice(1).map((b) => b.type), ["chart", "text"]);

  // The client script writes through the owner's existing routes and adds none of its own.
  assert.ok(html.includes('var API = "/dashboard/api/reports";'), "the owner API path is the one it uses");
  assert.ok(html.includes('settings: { delivery_mode: "dashboard" }'), "the mode goes through the settings route");
  assert.ok(html.includes('putRecipe'), "the recipe goes through the recipe route");
  assert.equal(/\/dashboard\/data-dashboard\/api/.test(html), false, "no route of this panel's own");

  // EDIT: the same builder, opened on an existing dashboard, and a save carries that dashboard's id.
  const { id } = await createReport(db, {
    projectId: state.projectB, owner: "owner", title: "Web board", deliveryMode: "dashboard",
  });
  await botSaveRecipe(db, {}, { reportId: id, recipe: carried });
  const edit = await render(db, { query: { tab: "new", dashboard: id } });
  assert.ok(edit.includes(`value="Web board"`), "the name comes back");
  assert.ok(edit.includes('value="line" selected'), "the chart type comes back");
  assert.ok(edit.includes('data-dd-block="0"') && edit.includes('data-dd-block="1"'), "both blocks come back");
  assert.ok(edit.includes('name="b0.y"'), "the chart's columns come back");
  // Saving it again carries a recipe for THIS dashboard, and only a rename needs the settings route.
  const resaved = await render(db, {
    method: "POST",
    query: { tab: "new" },
    body: {
      action: "save",
      dashboard: id,
      project: String(state.projectB),
      title: "Web board again",
      source: "dataset",
      dataset: String(state.datasetB),
      database: "sales.db",
      table: "readings",
      columns: ["region", "value"],
      "b0.kind": "chart",
      "b0.chart_type": "line",
      "b0.x": "region",
      "b0.y": "value",
    },
  });
  assert.ok(resaved.includes(`data-dd-report="${id}"`), "the carrier names the dashboard");
  assert.ok(resaved.includes('data-dd-rename="1"'), "a renamed dashboard is renamed through the settings route");
  const resavedCarrier = resaved.match(/data-dd-recipe="([^"]*)"/);
  const recipe = JSON.parse(resavedCarrier[1].replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&"));
  assert.deepEqual(validateRecipe(recipe), []);
  // The stored head did not move: only the client writes, and it has not run.
  assert.equal(Number((await getReport(db, id)).recipe_rev), 1, "the panel itself wrote nothing");
});

/* ------------------------------------------------------- edit keeps what the menus do not show */

/** The recipe a page's pending-save carrier carries, as a value. */
function carriedRecipe(html) {
  const carrier = html.match(/data-dd-recipe="([^"]*)"/);
  assert.ok(carrier, "the pending save carrier is on the page");
  const json = carrier[1]
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
  return JSON.parse(json);
}

/** A dashboard a bot built with settings the builder's menus do not offer. */
const richRecipe = (sql) => ({
  blocks: [
    { id: "src", type: "dataset", settings: { database: "readings.db", sql } },
    {
      id: "bars",
      type: "chart",
      settings: {
        spec: {
          $schema: "https://vega.github.io/schema/vega-lite/v5.json",
          width: "container",
          title: "Revenue by region",
          mark: { type: "bar" },
          encoding: {
            x: { field: "region", type: "nominal", sort: null, axis: { title: "Region" } },
            y: { field: "value", type: "quantitative", axis: { title: "Value", format: ",.0f" } },
            // A STACKED bar: a series and no offset, plus a colour map and a tooltip of its own.
            color: {
              field: "segment",
              type: "nominal",
              scale: { domain: ["North", "South"], range: ["#111111", "#222222"] },
            },
            tooltip: [{ field: "value", type: "quantitative" }],
          },
        },
      },
    },
    { id: "rows", type: "table", settings: { columns: ["region", "value"], maxRows: 25, heading: "Top rows" } },
    { id: "notes", type: "text", settings: { content: "Readings, nightly.", heading: "Notes" } },
  ],
});

/** The statement the rich recipe carries: one the builder's menus cannot rebuild from a table. */
const RICH_SQL = 'SELECT "region", "value", "segment" FROM "readings" ORDER BY "value" DESC LIMIT 25';

/** One builder POST for an edit, from the fields the form itself carries for the rich recipe. */
function richEditBody(id, overrides = {}) {
  return {
    action: "save",
    dashboard: id,
    project: String(state.projectA),
    title: "Ops by segment",
    source: "dataset",
    dataset: String(state.datasetA),
    database: "readings.db",
    source_saved: "0",
    table: "",
    columns: ["region", "value"],
    "b0.kind": "chart",
    "b0.saved": "1",
    "b0.chart_type": "bar",
    "b0.x": "region",
    "b0.y": ["value"],
    "b0.series": "segment",
    "b1.kind": "table",
    "b1.saved": "2",
    "b1.columns": ["region", "value"],
    "b2.kind": "text",
    "b2.saved": "3",
    "b2.heading": "Notes",
    "b2.content": "Readings, nightly.",
    ...overrides,
  };
}

test("an Edit keeps the settings the menus do not show", async () => {
  const db = state.db;
  const saved = richRecipe(RICH_SQL);
  assert.deepEqual(validateRecipe(saved), [], "the dashboard this starts from is a recipe the door accepts");
  const { id } = await createReport(db, {
    projectId: state.projectA, owner: "owner", title: "Ops by segment", deliveryMode: "dashboard",
  });
  await botSaveRecipe(db, {}, { reportId: id, recipe: saved });
  // What the dashboard actually holds: the store stamps a `text` block of its own (the only change it is
  // allowed to make), and an edit must keep that stamp with the block.
  const stored = JSON.parse((await getReport(db, id)).recipe_json);
  assert.equal(stored.blocks[3].authoredBy, "bot", "the store's own stamp is on the text block");

  // The edit page draws the saved blocks and carries each one's own identity into the form.
  const edit = await render(db, { query: { tab: "new", dashboard: id } });
  assert.ok(edit.includes('value="Notes"'), "the text block's heading comes back");
  assert.ok(edit.includes('name="b0.saved" value="1"'), "the chart is the recipe's second block");
  assert.ok(edit.includes('name="b1.saved" value="2"'), "the table is the third");
  assert.ok(edit.includes('name="b2.saved" value="3"'), "the text block is the fourth");
  assert.ok(edit.includes('name="source_saved" value="0"'), "and the source block has its own identity");

  // AN EDIT THAT CHANGES ONLY THE TITLE: the recipe comes back exactly as the dashboard held it.
  const renamed = await render(db, {
    method: "POST", query: { tab: "new" }, body: richEditBody(id, { title: "Ops by segment, renamed" }),
  });
  const kept = carriedRecipe(renamed);
  assert.deepEqual(validateRecipe(kept), [], "the merged recipe is still the door's to judge");
  assert.deepEqual(kept, stored, "every key the menus do not show survives byte for byte");
  assert.equal(kept.blocks[1].settings.spec.encoding.xOffset, undefined, "a stacked bar stays stacked");
  assert.equal(kept.blocks[1].settings.spec.encoding.x.axis.title, "Region", "the axis title is kept");
  assert.deepEqual(
    kept.blocks[1].settings.spec.encoding.color.scale.range, ["#111111", "#222222"], "the colour map is kept",
  );
  assert.equal(kept.blocks[2].settings.maxRows, 25, "the table's maxRows is kept");
  assert.equal(kept.blocks[3].settings.heading, "Notes", "the heading is kept");

  // AN EDIT THAT MOVES ONE BLOCK AND REMOVES ANOTHER: the moved block travels with its own keys, and the
  // removed one is gone — the menus own the order, the saved blocks own everything else.
  const moved = await render(db, {
    method: "POST",
    query: { tab: "new" },
    body: richEditBody(id, {
      "b0.kind": "text", "b0.saved": "3", "b0.heading": "Notes", "b0.content": "Readings, nightly.",
      "b1.kind": "chart", "b1.saved": "1",
      "b2.kind": "table", "b2.saved": "2",
      "b2.columns": [], // every column unticked: not an edit of the block, and not a removal either
    }),
  });
  const reordered = carriedRecipe(moved);
  assert.deepEqual(validateRecipe(reordered), []);
  assert.deepEqual(reordered.blocks.map((b) => b.id), ["src", "notes", "bars", "rows"], "the new order");
  assert.deepEqual(reordered.blocks[1], stored.blocks[3], "the moved text block keeps its heading and stamp");
  assert.deepEqual(reordered.blocks[2], stored.blocks[1], "the moved chart keeps its whole spec");
  assert.deepEqual(reordered.blocks[3], stored.blocks[2], "and the table keeps its maxRows");

  // A REMOVED block is removed, and a NEW block has the menu fields and nothing else.
  const trimmed = await render(db, {
    method: "POST",
    query: { tab: "new" },
    body: richEditBody(id, {
      "b1.kind": "text", "b1.saved": "", "b1.heading": "", "b1.content": "Fresh words.",
    }),
  });
  const withoutTable = carriedRecipe(trimmed);
  assert.deepEqual(
    withoutTable.blocks.map((b) => b.id), ["src", "bars", "b1", "notes"], "the table is gone, a new block is in its place",
  );
  assert.deepEqual(withoutTable.blocks[2].settings, { content: "Fresh words." }, "a new block is the menus alone");
  assert.deepEqual(withoutTable.blocks[1], stored.blocks[1], "the block that stayed keeps every key");
  assert.deepEqual(withoutTable.blocks[3], stored.blocks[3], "and so does the one after it");
});

test("a tampered block identity cannot pull a block from another dashboard", async () => {
  const db = state.db;
  // A is the dashboard being edited. B is another dashboard, with a chart of its own at index 3.
  const chartSpecOfMenus = {
    $schema: "https://vega.github.io/schema/vega-lite/v5.json",
    width: "container",
    mark: { type: "bar" },
    encoding: {
      x: { field: "region", type: "nominal", sort: null },
      y: { field: "value", type: "quantitative" },
    },
  };
  const other = {
    blocks: [
      { id: "o1", type: "dataset", settings: { database: "readings.db", sql: RICH_SQL } },
      { id: "o2", type: "text", settings: { content: "Another dashboard's words.", heading: "Elsewhere" } },
      { id: "o3", type: "table", settings: { columns: ["region"], maxRows: 3, heading: "Elsewhere's rows" } },
      {
        id: "o4",
        type: "chart",
        settings: {
          spec: {
            $schema: "https://vega.github.io/schema/vega-lite/v5.json",
            width: "container",
            title: "Elsewhere's chart",
            mark: { type: "bar" },
            encoding: {
              x: { field: "region", type: "nominal", axis: { title: "Elsewhere's axis" } },
              y: { field: "value", type: "quantitative" },
            },
          },
        },
      },
    ],
  };
  const bId = (await createReport(db, {
    projectId: state.projectA, owner: "owner", title: "Elsewhere", deliveryMode: "dashboard",
  })).id;
  await botSaveRecipe(db, {}, { reportId: bId, recipe: other });

  const mine = {
    blocks: [
      { id: "a1", type: "dataset", settings: { database: "readings.db", sql: RICH_SQL } },
      { id: "a2", type: "chart", settings: { spec: chartSpecOfMenus } },
    ],
  };
  const aId = (await createReport(db, {
    projectId: state.projectA, owner: "owner", title: "Mine", deliveryMode: "dashboard",
  })).id;
  await botSaveRecipe(db, {}, { reportId: aId, recipe: mine });

  /** A save of A whose one chart block claims `saved` as its identity. */
  const saveWith = async (saved) => carriedRecipe(await render(db, {
    method: "POST",
    query: { tab: "new" },
    body: {
      action: "save",
      dashboard: aId,
      project: String(state.projectA),
      title: "Mine",
      source: "dataset",
      dataset: String(state.datasetA),
      database: "readings.db",
      source_saved: "0",
      table: "",
      columns: ["region", "value"],
      "b0.kind": "chart",
      "b0.saved": saved,
      "b0.chart_type": "bar",
      "b0.x": "region",
      "b0.y": ["value"],
    },
  }));

  // Index 3 is B's chart, and A's recipe has only two blocks: the identity is ignored, so the block is
  // written from the menus alone and nothing of B's is merged in.
  const stray = await saveWith("3");
  assert.equal(stray.blocks.length, 2, "no block was pulled in from the other dashboard");
  assert.deepEqual(stray.blocks[1].settings.spec, chartSpecOfMenus, "the menus wrote that block, nothing else");
  assert.equal(JSON.stringify(stray).includes("Elsewhere"), false, "nothing of the other dashboard travelled");

  // An index that names a block of another TYPE is ignored the same way, and so is one that is no index.
  assert.deepEqual((await saveWith("0")).blocks[1].settings.spec, chartSpecOfMenus, "a source's index is not a chart's");
  assert.deepEqual((await saveWith("99")).blocks[1].settings.spec, chartSpecOfMenus, "an index past the recipe");
  assert.deepEqual((await saveWith("nope")).blocks[1].settings.spec, chartSpecOfMenus, "a value that is no index");

  // The identity does work for a block of A's own: its own chart comes back exactly as it was saved.
  const own = await saveWith("1");
  assert.deepEqual(own.blocks[1], mine.blocks[1], "A's own block is the one merged in");
});

/* ------------------------------------------------- the approved labels (2026-12-04) */

/**
 * The 23 labels Kevin approved on 2026-12-04, word for word. This table is PINNED: the panel shows these
 * words and nothing else, so a changed word is a red test here rather than a quiet re-translation.
 */
const APPROVED_LABELS = Object.freeze({
  "new.project": { en: "Project", es: "Proyecto" },
  "src.path": { en: "File in this project's workspace", es: "Archivo del espacio de trabajo del proyecto" },
  "src.url": { en: "Web address", es: "Dirección web" },
  "src.account": { en: "Mail account", es: "Cuenta de correo" },
  "src.folder": { en: "Mail folder", es: "Carpeta de correo" },
  "src.since_days": { en: "How many days back (1 to 60)", es: "Cuántos días atrás (de 1 a 60)" },
  "map.boundary_set": { en: "Boundary set", es: "Conjunto de límites" },
  "map.join_key": { en: "Column that names the region", es: "Columna que nombra la región" },
  "map.value_field": { en: "Column that sets the shade", es: "Columna que define el tono" },
  "text.heading": { en: "Heading", es: "Título" },
  "text.content": { en: "Text", es: "Texto" },
  "filter.field": { en: "Column", es: "Columna" },
  "filter.value": { en: "Value", es: "Valor" },
  "op.eq": { en: "is", es: "es" },
  "op.ne": { en: "is not", es: "no es" },
  "op.contains": { en: "contains", es: "contiene" },
  "op.gt": { en: "is more than", es: "es mayor que" },
  "op.gte": { en: "is at least", es: "es al menos" },
  "op.lt": { en: "is less than", es: "es menor que" },
  "op.lte": { en: "is at most", es: "es como máximo" },
  "op.exists": { en: "has a value", es: "tiene un valor" },
  "sort.asc": { en: "Lowest first", es: "De menor a mayor" },
  "sort.desc": { en: "Highest first", es: "De mayor a menor" },
});

/** The code words the builder used to print as labels. None of them may reach the page as VISIBLE text. */
const RAW_TOKENS = Object.freeze([
  "joinKey", "valueField", "boundarySet", "heading", "accountId", "sinceDays", "eq", "gte", "asc", "desc",
]);

/** The page's visible text: every text node, with the tags (so every attribute value) and the CSS dropped. */
function visibleText(html) {
  return String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

/** One builder POST body per source kind, with every block kind placed so every label is drawn. */
function builderBodies() {
  const common = {
    action: "add_text",
    project: String(state.projectA),
    title: "Label board",
    columns: ["region", "value"],
    sort_field: "value",
    sort_dir: "desc",
    "f0.field": "value",
    "f0.op": "eq",
    "f0.value": "10",
    "f1.field": "region",
    "f1.op": "gte",
    "f1.value": "20",
    "b0.kind": "chart",
    "b0.chart_type": "bar",
    "b0.x": "region",
    "b0.y": "value",
    "b1.kind": "table",
    "b1.columns": ["region"],
    "b2.kind": "map",
    "b2.boundary_set": "regions",
    "b2.join_key": "region",
    "b2.value_field": "value",
    "b3.kind": "text",
    "b3.heading": "Notes",
    "b3.content": "Words.",
  };
  return {
    dataset: {
      ...common,
      source: "dataset",
      dataset: String(state.datasetA),
      database: "readings.db",
      table: "readings",
    },
    mail: { ...common, source: "mail", account_id: "acc-1", folder: "INBOX", since_days: "7" },
    workspace: { ...common, source: "workspace", path: "data/rows.csv" },
    http_csv: { ...common, source: "http_csv", url: "https://example.com/rows.csv" },
  };
}

/** Which approved labels each page draws, and which it draws as an accessible label (an input's aria-label). */
const LABELS_ON = Object.freeze({
  dataset: [
    "new.project", "map.boundary_set", "map.join_key", "map.value_field", "text.heading", "text.content",
    "op.eq", "op.ne", "op.contains", "op.gt", "op.gte", "op.lt", "op.lte", "op.exists",
    "sort.asc", "sort.desc",
  ],
  mail: ["new.project", "src.account", "src.folder", "src.since_days"],
  workspace: ["new.project", "src.path"],
  http_csv: ["new.project", "src.url"],
});

/** The labels a page carries as an input's accessible name (the filter row has no room for a printed one). */
const LABELLED_ON = Object.freeze({
  dataset: ["filter.field", "filter.value"],
});

test("every approved label is in the table, EN and ES, word for word", () => {
  assert.equal(Object.keys(APPROVED_LABELS).length, 23, "the approved table is 23 labels");
  for (const [key, pair] of Object.entries(APPROVED_LABELS)) {
    assert.ok(Object.hasOwn(STRINGS, key), `${key} is in the table`);
    assert.deepEqual(STRINGS[key], pair, key);
  }
});

test("the builder's menus show approved words, never a raw code word, in EN and in ES", async () => {
  const bodies = builderBodies();
  const shown = new Set();
  for (const [kind, body] of Object.entries(bodies)) {
    for (const lang of ["en", "es"]) {
      const { content } = await renderParts(state.db, { method: "POST", query: { tab: "new" }, body, lang });
      const page = visibleText(content);
      for (const key of LABELS_ON[kind]) {
        assert.ok(page.includes(APPROVED_LABELS[key][lang]), `${kind}/${lang}: ${key} is shown in its own words`);
        shown.add(key);
      }
      for (const key of LABELLED_ON[kind] ?? []) {
        assert.ok(content.includes(`aria-label="${APPROVED_LABELS[key][lang]}"`),
          `${kind}/${lang}: ${key} is the field's own accessible name`);
        shown.add(key);
      }
      for (const token of RAW_TOKENS) {
        assert.equal(new RegExp(`\\b${token}\\b`).test(page), false, `${kind}/${lang}: "${token}" is visible text`);
      }
    }
  }
  assert.deepEqual([...shown].sort(), Object.keys(APPROVED_LABELS).sort(),
    "every approved label is one the panel really draws");
});

/* ---------------------------------------------------- a dashboard's status word */

/** The status words one page draws, in card order (the icon is beside each one, never instead of it). */
function statusWords(html) {
  const words = [];
  for (const match of html.matchAll(
    /<span class="dd-status"[^>]*><span aria-hidden="true">[^<]*<\/span>([^<]*)<\/span>/g,
  )) {
    words.push(match[1].trim());
  }
  return words;
}

/** One dashboard's card, cut out of the Mine tab. */
function cardOf(html, id) {
  const start = html.indexOf(`data-dd-dashboard="${id}"`);
  assert.ok(start >= 0, `the card for ${id} is on the page`);
  const rest = html.slice(start);
  const next = rest.indexOf("data-dd-dashboard=\"", 1);
  return next > 0 ? rest.slice(0, next) : rest;
}

test("a dashboard's status is the Reports page's own word, never the raw token", async () => {
  const { translations } = await import("../servers/gateway/dashboard/shared/i18n.js");
  // The pair the panel carries IS the Reports page's pair (its own approved wording), pinned twice: once
  // against i18n.js and once literally, so a change on either side is a red test.
  for (const word of ["draft", "live", "paused"]) {
    const key = `projectReports.status.${word}`;
    assert.ok(translations[key], `${key} is the Reports page's key`);
    assert.deepEqual(STRINGS[key], translations[key], `${key} is the same word in both tables`);
  }
  assert.deepEqual(STRINGS["projectReports.status.draft"], { en: "Draft", es: "Borrador" });
  assert.deepEqual(STRINGS["projectReports.status.live"], { en: "Live", es: "En vivo" });
  assert.deepEqual(STRINGS["projectReports.status.paused"], { en: "Paused", es: "En pausa" });

  const db = state.db;
  const { id } = await createReport(db, {
    projectId: state.projectB, owner: "owner", title: "Status board", deliveryMode: "dashboard",
  });
  for (const status of ["draft", "live", "paused"]) {
    // A direct write is enough: this test is about the WORD the panel draws beside the icon.
    await db.execute({ sql: "UPDATE reports SET status = ? WHERE id = ?", args: [status, id] });
    for (const lang of ["en", "es"]) {
      const { content } = await renderParts(db, { query: { tab: "mine" }, lang });
      const card = cardOf(content, id);
      assert.deepEqual(statusWords(card), [STRINGS[`projectReports.status.${status}`][lang]],
        `${status}/${lang}: the approved word, and only it`);
      for (const token of ["draft", "live", "paused"]) {
        assert.notEqual(statusWords(card).join(" "), token, `${status}/${lang}: never the raw token`);
      }
      // The token still travels in the attribute the card's own selector reads (a value, not a word).
      assert.ok(card.includes(`data-status="${status}"`), `${status}/${lang}: the attribute keeps the token`);
    }
  }
});

/* --------------------------------------------------------------- Preview = A */

/**
 * One carrier `<div data-dd-…>` as an attribute map, entity-decoded (the recipe travels as JSON text). The
 * key is the attribute's FULL name, exactly what `getAttribute` is asked for; a marker attribute with no value
 * (`data-dd-open`) is present with an empty string, as `hasAttribute` sees it.
 */
function carrierAttributes(html, marker) {
  const start = html.indexOf(`<div ${marker}`);
  assert.ok(start >= 0, `the ${marker} carrier is on the page`);
  const tag = html.slice(start, html.indexOf(">", start));
  const attrs = {};
  for (const match of tag.matchAll(/([a-z-]+)="([^"]*)"/g)) {
    attrs[match[1]] = match[2]
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&amp;/g, "&");
  }
  if (!Object.hasOwn(attrs, marker)) attrs[marker] = "";
  return attrs;
}

/** A fake element: the attributes a carrier carries, and the text a status line holds. */
function fakeEl(attrs = {}) {
  return {
    attrs,
    textContent: "",
    getAttribute(name) { return Object.hasOwn(attrs, name) ? String(attrs[name]) : null; },
    hasAttribute(name) { return Object.hasOwn(attrs, name); },
  };
}

/**
 * Run the panel's client script for real, over the page's own carrier: a fake window, a fake document that
 * answers the carrier and the status line, and a fake fetch that answers the owner's routes. Every request
 * is recorded as `{method, url, body}` so a test can read the ORDER the page's buttons write in.
 */
async function runClient(scripts, html, {
  marker = "data-dd-open",
  // The runs a dashboard already holds: an OLDER revision's preview first (which a preview must skip), then
  // the preview of the revision the save just wrote.
  runs = [
    { id: "run-old", trigger: "preview", status: "ok", recipeRev: 3 },
    { id: "run-1", trigger: "preview", status: "ok", recipeRev: 4 },
  ],
  rev = 4,
} = {}) {
  const calls = [];
  const timers = [];
  const carrier = fakeEl(carrierAttributes(html, marker));
  const line = fakeEl();
  const win = {
    location: { href: "" },
    crowCsrf: () => "csrf",
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
  };
  const doc = {
    querySelector(selector) { return String(selector).includes("data-dd-status") ? line : carrier; },
    addEventListener() {},
  };
  const fetch = (url, options = {}) => {
    const method = options.method || "GET";
    const body = options.body ? JSON.parse(options.body) : null;
    calls.push({ method, url: String(url), body });
    let status = 200;
    let data = { ok: true };
    if (method === "POST" && String(url) === "/dashboard/api/reports") {
      status = 201;
      data = { report: { id: "rpt-new" } };
    } else if (method === "PUT" && String(url).endsWith("/recipe")) {
      data = { rev };
    } else if (method === "POST" && String(url).endsWith("/preview")) {
      status = 202;
      data = { requested: true };
    } else if (method === "GET" && String(url).endsWith("/runs")) {
      data = { runs };
    }
    return Promise.resolve({ status, json: () => Promise.resolve(data) });
  };
  assert.ok(scripts, "the page carries its client script");
  new Function("window", "document", "fetch", scripts)(win, doc, fetch);
  // The script's work is promise chains: let every microtask of them run before reading the result.
  for (let turn = 0; turn < 60; turn += 1) await Promise.resolve();
  return { calls, timers, win, line, carrier };
}

/** A builder POST body the Preview button submits (a new dashboard: no id yet). */
function previewBody(overrides = {}) {
  return {
    action: "preview",
    project: String(state.projectB),
    title: "Preview board",
    source: "dataset",
    dataset: String(state.datasetB),
    database: "sales.db",
    table: "readings",
    columns: ["region", "value"],
    "b0.kind": "chart",
    "b0.chart_type": "bar",
    "b0.x": "region",
    "b0.y": "value",
    ...overrides,
  };
}

/** The project's own slug, as the row holds it (what the run view's path is built from). */
async function slugOf(db, projectId) {
  const { rows } = await db.execute({ sql: "SELECT slug FROM project_spaces WHERE id = ?", args: [Number(projectId)] });
  assert.ok(rows[0], `project ${projectId} exists`);
  return String(rows[0].slug);
}

test("Preview saves a draft through the owner's routes, asks for a preview, and opens the run view", async () => {
  const db = state.db;
  const before = (await listReports(db, { projectId: state.projectB })).length;
  const slug = await slugOf(db, state.projectB);
  const page = await renderParts(db, { method: "POST", query: { tab: "new" }, body: previewBody() });

  // NOTHING OF THE RECIPE IS ON THE PAGE: the preview is the saved dashboard's own view, not its source.
  assert.equal(page.content.includes("<pre"), false, "no recipe or JSON is drawn");
  assert.equal(/\"blocks\"/.test(page.content), false, "no recipe body is drawn");
  assert.equal(page.content.includes(STRINGS["new.preview"].en), true, "the Preview button is still offered");

  // The carrier the client reads: this project, no report yet, the title, and the not-live state's own word.
  const attrs = carrierAttributes(page.content, "data-dd-open");
  assert.equal(attrs["data-dd-report"], "", "a create names no report yet");
  assert.equal(attrs["data-dd-project"], String(state.projectB), "the carrier names the project");
  assert.equal(attrs["data-dd-slug"], slug, "and the project's own slug, for the run view's path");
  assert.equal(attrs["data-dd-waiting"], STRINGS["mine.waiting"].en, "the not-live state is the approved sentence");
  assert.deepEqual(validateRecipe(JSON.parse(attrs["data-dd-recipe"])), [], "the carried recipe is the door's to judge");

  const { calls, win } = await runClient(page.scripts, page.content);
  assert.deepEqual(calls.map((call) => `${call.method} ${call.url}`), [
    "POST /dashboard/api/reports",
    "PUT /dashboard/api/reports/rpt-new/settings",
    "PUT /dashboard/api/reports/rpt-new/recipe",
    "POST /dashboard/api/reports/rpt-new/preview",
    "GET /dashboard/api/reports/rpt-new/runs",
  ], "the owner's own save calls first, then the preview, then the run view's own read");
  assert.deepEqual(calls[1].body, { settings: { delivery_mode: "dashboard" } }, "the mode is the dashboard's");
  assert.deepEqual(validateRecipe(calls[2].body.recipe), [], "and the recipe is the door's to judge");
  // The result is opened the way the My dashboards tab opens a dashboard: its run view — and it is THIS
  // save's preview (revision 4), never the older revision's preview the runs list answered first.
  assert.equal(win.location.href, `/dashboard/project/${slug}/reports/rpt-new/runs/run-1`, "the preview run's view");
  assert.equal(page.content.includes("/dashboard/data-dashboard/api"), false, "no route of this panel's own");
  assert.equal((await listReports(db, { projectId: state.projectB })).length, before,
    "the panel itself wrote nothing: the client's calls are the only writes");
});

test("Preview of a saved dashboard re-saves that dashboard, never a second one", async () => {
  const db = state.db;
  const slug = await slugOf(db, state.projectB);
  const { id } = await createReport(db, {
    projectId: state.projectB, owner: "owner", title: "Preview board", deliveryMode: "dashboard",
  });
  const saved = await renderParts(db, { method: "POST", query: { tab: "new" }, body: previewBody({ dashboard: id }) });
  assert.equal(carrierAttributes(saved.content, "data-dd-open")["data-dd-report"], id, "the carrier names that dashboard");
  const { calls, win } = await runClient(saved.scripts, saved.content);
  assert.deepEqual(calls.map((call) => `${call.method} ${call.url}`), [
    `PUT /dashboard/api/reports/${id}/recipe`,
    `POST /dashboard/api/reports/${id}/preview`,
    `GET /dashboard/api/reports/${id}/runs`,
  ], "the recipe, then the preview, then the run view");
  assert.equal(win.location.href, `/dashboard/project/${slug}/reports/${id}/runs/run-1`);
  assert.equal((await listReports(db, { projectId: state.projectB })).filter((row) => row.id === id).length, 1,
    "the dashboard is still the one it was");
});

test("a preview that has not finished yet waits, then says so in an approved word", async () => {
  const page = await renderParts(state.db, { method: "POST", query: { tab: "new" }, body: previewBody() });
  const { calls, win, line, timers } = await runClient(page.scripts, page.content, { runs: [] });
  assert.equal(calls.at(-1).url.endsWith("/runs"), true, "it asked for the report's runs");
  assert.ok(timers.length >= 1, "and keeps asking while the preview is still running");
  // Drain the retries the script schedules: each one is a fresh read of the report's runs.
  for (let round = 0; round < 40 && timers.length; round += 1) {
    const { fn } = timers.shift();
    fn();
    for (let turn = 0; turn < 60; turn += 1) await Promise.resolve();
  }
  assert.equal(win.location.href, "", "nothing to open, so nothing is opened");
  assert.equal(line.textContent, STRINGS["mine.waiting"].en, "the not-live state, in its approved words");
  assert.ok(calls.length > 4, "it did not give up after one read");
});

/* ------------------------------------------------------------------------- the guide */

test("the guide says what Preview does, and that crow_data_write is disabled", () => {
  const en = readFileSync(join(ROOT, "docs/guide/data-dashboard.md"), "utf8");
  const es = readFileSync(join(ROOT, "docs/es/guide/data-dashboard.md"), "utf8");
  assert.ok(en.includes("**Preview** saves a draft and shows the dashboard as it will look."), "EN step 5");
  assert.equal(en.includes("Preview** shows the recipe"), false, "EN no longer promises the recipe");
  assert.ok(es.includes("**Vista previa** guarda un borrador y muestra el tablero tal como se verá."), "ES step 5");
  assert.equal(es.includes("muestra la receta que se va a guardar"), false, "ES no longer promises the recipe");
  assert.ok(en.includes("`crow_data_write` is disabled."), "EN: disabled, no retirement clause");
  assert.equal(en.includes("while the Data Dashboard is being retired"), false);
  assert.ok(es.includes("`crow_data_write` está desactivada."), "ES: desactivada, no retirement clause");
  assert.equal(es.includes("mientras el Data Dashboard se retira"), false);
});

/* --------------------------------------------------------------------- the mine tab */

/* --------------------------------------------------------------------- the mine tab */

test("the mine tab offers the owner's verbs, a worded status and the preview a go-live needs", async () => {
  const db = state.db;
  // A dashboard of its own with a successful PREVIEW of its head revision: that preview is what Approve
  // and go live runs against, and its version is what makes Open a link at all.
  const { id } = await createReport(db, {
    projectId: state.projectA, owner: "owner", title: "Preview board", deliveryMode: "dashboard",
  });
  const previewRunId = await seedRun(db, id, "preview", "ok", 0);
  const html = await render(db, { query: { tab: "mine" } });
  for (const key of ["mine.open", "mine.edit", "mine.refresh", "mine.waiting", "mine.go_live", "mine.delete"]) {
    assert.ok(html.includes(STRINGS[key].en), `${key} is offered`);
  }
  // Open is the run view the reports page's own history rows link to.
  assert.match(html, new RegExp(`href="/dashboard/project/[^"/]+/reports/${id}/runs/${previewRunId}"`), "Open links to the run view");
  // Approve and go live carries the usable preview run id.
  assert.ok(html.includes(`data-dd-preview="${previewRunId}"`), "the go-live button carries its preview");
  // Status is a word plus an icon, never colour alone.
  assert.deepEqual(statusWords(html).length > 0, true, "every card carries a status word beside its icon");
  for (const word of statusWords(html)) {
    assert.ok(["Draft", "Live", "Paused"].includes(word), `the status word is an approved one (${word})`);
  }
  // Delete asks first, in the approved sentence.
  assert.ok(html.includes(STRINGS["mine.delete_confirm"].en), "the delete confirm sentence travels to the client");
  // The updated line is the approved line with its own date filled in.
  assert.match(html, /Updated [0-9A-Za-z]/, "the updated line is shown with its date");
});