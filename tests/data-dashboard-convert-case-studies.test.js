// The case-study → dashboard conversion script (plan 64/T7): the shared block builder and the dry run, plus
// the apply cases that check apply AGREES with the dry run.
//
// Everything here works in a scratch directory on a FIXTURE copy of the two old tables plus the real reports
// schema (REPORTS_DDL) — no real crow.db is opened, and no test touches ~/.crow. The fixture carries all
// four chart config shapes `fromCaseStudyConfig` accepts, fractional `sort_order` values, a tie, a map
// section, a section with no SQL, and an `xCol` of 300 characters beside a numeric `yCol`.
//
// `--apply` is an OWNER CLI on this instance's LIVE `$CROW_HOME/data/crow.db` (see
// tests/data-dashboard-convert-apply.test.js for its own rails), so a test that really applies builds a fake
// CROW_HOME whose `data/crow.db` is a COPY of this fixture and points `CROW_HOME` at it for the run. What is
// pinned here is that both modes produce the SAME block list (`sort_order` numerically, fractions included,
// ties by section id) AND the same plan digest on the tea-map fixture, that unmappable sections and
// `xCol_invalid` / `yCol_invalid` are listed, that the two old tables are byte-for-byte unchanged after BOTH
// modes, that neither script names a write (`INSERT`/`UPDATE`/`DELETE`/`REPLACE`/`DROP`/`ALTER`) against either
// old table across a line break, that the dry run opens the source read only, that apply never names a database
// of its own, and that every produced recipe passes the reports store's own validation.
//
// Round 1 of T7: the live-database guard FOLLOWS LINKS. A path is resolved with `realpath` before the name
// check, and the resolved file's `(dev, ino)` is compared against every known live database, so a symlink, a
// hard link with an innocent name, or a live database whose home is not called `.crow*` (a container's bind
// mount, named by `CROW_CONVERT_LIVE_DB_EXTRA`) is refused — for `--db` and for `--columns-from` — and a
// candidate whose own identity cannot be read is refused too (fail closed). Those tests inject the live-path list
// (`livePaths`), so no test ever looks at a real home.
//
// The apply round of T7: APPLY MUST PRODUCE EXACTLY THE PLAN THE OWNER REVIEWED. Every run prints a
// `Plan digest:` (sha256 over the studies, titles and ordered blocks), apply requires `--plan-digest` equal to
// its own live plan's, and apply reads chart column names from the LIVE project's own dataset folder
// (`<home>/data/projects/<id>/databases/<file>`, read only, names only) instead of `--columns-from`'s copy. So
// a dry run on a COPY and the apply on the LIVE database give the same digest for the same data, one changed
// section gives a different one, and a stale digest is refused with nothing written and no backup.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync, copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { randomBytes } from "node:crypto";
import Database from "better-sqlite3";

import { REPORTS_COMMENT_WINDOW_COLUMN, REPORTS_DDL } from "../servers/shared/reports-schema.js";
import { initDataDashboardTables } from "../bundles/data-dashboard/server/init-tables.js";
import { validateRecipe } from "../servers/gateway/reports/blocks/index.js";
import {
  assertNotLiveDatabase, buildPlan, columnsReader, convertSection, formatReport, liveColumnsReader,
  liveDatasetPath, main, openReadOnly, rowDropStatus, sortSections,
} from "../scripts/data-dashboard/convert-case-studies.mjs";

const dirs = [];
after(() => {
  for (const dir of dirs) { try { rmSync(dir, { recursive: true, force: true }); } catch { /* gone */ } }
});

const DATASET = "tea_data.db";
const PROJECT = 7;
const STUDY_TITLE = "Tea exports";

/** A directory this test owns, removed afterwards. */
function scratch() {
  const dir = mkdtempSync(join(tmpdir(), "crow-case-study-convert-"));
  dirs.push(dir);
  return dir;
}

/** The libsql-shaped execute/executeMultiple surface the bundle's init function takes. */
function asyncShim(raw) {
  const run = (arg) => {
    const sql = typeof arg === "string" ? arg : arg.sql;
    const args = typeof arg === "string" ? [] : (arg.args ?? []);
    const stmt = raw.prepare(sql);
    if (stmt.reader) {
      const rows = stmt.all(...args);
      return { rows, columns: rows.length ? Object.keys(rows[0]) : [], rowsAffected: 0, lastInsertRowid: 0 };
    }
    const info = stmt.run(...args);
    return { rows: [], columns: [], rowsAffected: info.changes, lastInsertRowid: Number(info.lastInsertRowid) };
  };
  return {
    async execute(arg) { return run(arg); },
    async executeMultiple(sql) { raw.exec(sql); return []; },
    async batch(statements) { return statements.map(run); },
  };
}

/**
 * The fixture: the real reports schema (REPORTS_DDL + the one late column), the bundle's own case-study
 * tables, and one study whose sections cover every shape this conversion has to answer for. The rows are
 * inserted in a scrambled order, and the ids are fixed so the expected order is readable.
 */
/** The backup's own tables: the real reports schema plus the bundle's case-study tables. */
async function makeBackupSchema(raw) {
  raw.exec(`
    CREATE TABLE IF NOT EXISTS project_spaces (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      slug TEXT,
      name TEXT,
      workspace_dir TEXT,
      status TEXT DEFAULT 'active'
    );
    CREATE TABLE IF NOT EXISTS data_backends (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id INTEGER,
      name TEXT,
      status TEXT
    );
    CREATE TABLE IF NOT EXISTS blog_posts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT
    );
  `);
  raw.exec(REPORTS_DDL);
  raw.exec(REPORTS_COMMENT_WINDOW_COLUMN.ddl);
  await initDataDashboardTables(asyncShim(raw));
}

async function makeFixture() {
  const dir = scratch();
  const file = join(dir, "backup.db");
  const raw = new Database(file);
  await makeBackupSchema(raw);

  raw.prepare("INSERT INTO project_spaces (id, slug, name) VALUES (?, ?, ?)").run(PROJECT, "tea", "Tea");
  raw.prepare("INSERT INTO data_case_studies (id, project_id, title) VALUES (1, ?, ?)").run(PROJECT, STUDY_TITLE);

  const section = raw.prepare(`INSERT INTO data_case_study_sections
      (id, case_study_id, section_type, sort_order, title, content, sql, config, caption)
      VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?)`);

  // 10. text, sort_order 2 — ties with section 4; the smaller id comes first.
  section.run(10, "text", 2, "Tie breaker", "Two sections share sort_order 2.", null, null, null);
  // 9. map with every choropleth setting it needs: dataset + choropleth.
  section.run(9, "map", 5, "Students by region", null,
    "SELECT region_id, students FROM students_by_region",
    JSON.stringify({ boundarySet: "choropleth-3", joinKey: "region_id", valueField: "students", bins: 3, title: "Regions" }),
    "A caption the choropleth block cannot carry.");
  // 2. text, sort_order 1: title -> heading, content -> content, caption kept.
  section.run(2, "text", 1, "Intro", "Tea exports rose.", null, null, "Source: fixture");
  // 7. a legacy map config: a backend and a metric, no boundary set — unmappable, and no SQL either.
  section.run(7, "map", 4, "Old map", null, null, JSON.stringify({ backend_id: 1, metric: "students" }), null);
  // 1. chart shape 4 (chart_type grouped_bar), sort_order 2.5.
  section.run(1, "chart", 2.5, "Quarterly", null, "SELECT quarter, revenue, cost FROM quarterly",
    JSON.stringify({ chart_type: "grouped_bar", x_field: "quarter", y_fields: ["revenue", "cost"], y_labels: ["Revenue", "Cost"] }),
    null);
  // 5. chart shape 3 (chartType, no axis): columns only the query knows, so it cannot be mapped here.
  section.run(5, "chart", 3, "By channel", null, "SELECT month, sales, region FROM monthly",
    JSON.stringify({ chartType: "bar", colorField: "region" }), null);
  // 4. chart shape 2 (xField/yField), sort_order 2.
  section.run(4, "chart", 2, "Trend", null, "SELECT when, value FROM trend",
    JSON.stringify({ type: "line", xField: "when", yField: "value", yFormat: ",.1f" }), null);
  // 8. a chart config that maps, but the section names no SQL: nothing to draw.
  section.run(8, "chart", 4.5, "No SQL", null, null,
    JSON.stringify({ type: "bar", xCol: "month", yCol: "sales" }), null);
  // 3. chart shape 1 (xCol/yCol), sort_order 1.5.
  section.run(3, "chart", 1.5, "Revenue", null, "SELECT month, sales FROM monthly",
    JSON.stringify({ type: "bar", xCol: "month", yCol: "sales", title: "Revenue" }), null);
  // 6. the deferred review cases: xCol is 300 characters, yCol is a number. The mapper silently falls back,
  //    so these must be reported even though the section cannot map without an axis.
  section.run(6, "chart", 3.5, "Bad axis", null, "SELECT a FROM t",
    JSON.stringify({ type: "bar", xCol: "x".repeat(300), yCol: 42 }), null);

  raw.close();
  return file;
}

/** The old tables exactly as stored: the before/after comparison every mode must leave unchanged. */
function dumpLegacy(file) {
  const db = openReadOnly(file);
  try {
    const studies = db.prepare("SELECT * FROM data_case_studies ORDER BY id").all();
    const sections = db.prepare("SELECT * FROM data_case_study_sections ORDER BY id").all();
    return JSON.stringify({ studies, sections });
  } finally {
    db.close();
  }
}

/** A report count read read-only, so counting never creates a database file. */
function reportCount(file) {
  const db = openReadOnly(file);
  try {
    const row = db.prepare("SELECT COUNT(*) AS n FROM reports").get();
    return Number(row.n);
  } finally {
    db.close();
  }
}

/** One report row, read read-only (the apply closed its writable client already). */
function reportRow(file, id) {
  const db = openReadOnly(file);
  try {
    return db.prepare("SELECT * FROM reports WHERE id = ?").get(id);
  } finally {
    db.close();
  }
}

/** Write through this file's own raw handle (the test's fixture edits, never the product's code). */
function exec(file, sql, args = []) {
  const db = new Database(file);
  try {
    return db.prepare(sql).run(...args);
  } finally {
    db.close();
  }
}

function capture() {
  let text = "";
  return {
    stream: { write: (chunk) => { text += chunk; return true; } },
    text: () => text,
  };
}

/**
 * A fake `CROW_HOME` whose `data/crow.db` is a COPY of this fixture, plus a keychain key so an owner save can
 * be sealed. `--apply` writes into THIS file: it names no database of its own and never touches `--db`.
 */
function makeFakeHome(fixtureFile) {
  const home = scratch();
  mkdirSync(join(home, "data"), { recursive: true });
  mkdirSync(join(home, "secrets"), { recursive: true, mode: 0o700 });
  copyFileSync(fixtureFile, join(home, "data", "crow.db"));
  writeFileSync(
    join(home, "secrets", "keychain.key"),
    `${JSON.stringify({ v: 1, id: "0123456789abcdef", key: randomBytes(32).toString("base64") })}\n`,
    { mode: 0o600 },
  );
  return home;
}

/** The live database a fake home carries. */
const liveFileOf = (home) => join(home, "data", "crow.db");

/**
 * Run the CLI. `options.livePaths` is the guard's injectable live-database list: a test that names it keeps
 * the guard away from every real home (the guard's own discovery is skipped when a list is injected).
 * `options.home` points `CROW_HOME` at a fake home for the length of the run (`null` unsets it).
 */
async function runCli(argv, options = {}) {
  const stdout = capture();
  const stderr = capture();
  const previous = process.env.CROW_HOME;
  if (options.home === null) delete process.env.CROW_HOME;
  else if (typeof options.home === "string") process.env.CROW_HOME = options.home;
  try {
    const code = await main({ argv, stdout: stdout.stream, stderr: stderr.stream, ...options });
    return { code, stdout: stdout.text(), stderr: stderr.text() };
  } finally {
    if (previous === undefined) delete process.env.CROW_HOME;
    else process.env.CROW_HOME = previous;
  }
}

/** The exact block list a plan carries, as the recipe saves it. */
const recipeBlocks = (plan) => plan.studies.map((study) => study.blocks.map(({ id, type, settings }) => ({
  id, type, settings,
})));

/* ------------------------------------------------------------------------------------- the builder */

test("sort_order sorts numerically, fractions included, ties by section id", () => {
  const ordered = sortSections([
    { id: 3, sort_order: 1.5 },
    { id: 1, sort_order: 1 },
    { id: 5, sort_order: 2 },
    { id: 2, sort_order: 2 },
    { id: 4, sort_order: "2.25" },
  ]);
  assert.deepEqual(ordered.map((section) => section.id), [1, 3, 2, 5, 4]);
});

test("rowDropStatus uses the chart block's own limit and code word", () => {
  // The config alone cannot say how many rows a chart will carry.
  assert.deepEqual(rowDropStatus({ mark: { type: "bar" } }), { checked: false, note: "checked at apply" });
  // A spec already over the block's 64 KB inline-data limit cannot draw, and says the block's own word.
  const huge = { mark: { type: "bar" }, padding: "x".repeat(70 * 1024) };
  const over = rowDropStatus(huge);
  assert.equal(over.code, "chart_rows_dropped");
  // With rows in hand, the block's own inline-data path decides: over VALUES_MAX rows is a drop.
  const items = Array.from({ length: 2100 }, (_, index) => ({ a: index }));
  assert.equal(rowDropStatus({ mark: { type: "bar" }, encoding: { x: { field: "a" } } }, items).code, "chart_rows_dropped");
  assert.deepEqual(rowDropStatus({ mark: { type: "bar" } }, [{ a: 1 }]), { checked: true });
});

test("an invalid xCol is reported, and the chart still converts through the mapper's fallback", () => {
  const section = {
    id: 42,
    section_type: "chart",
    sort_order: 1,
    sql: "SELECT sales FROM t",
    config: JSON.stringify({ type: "bar", xCol: 42, yCol: "sales" }),
  };
  const converted = convertSection(section, { database: DATASET });
  assert.deepEqual(converted.problems.map((entry) => entry.code), ["xCol_invalid"]);
  assert.deepEqual(converted.blocks.map((block) => block.type), ["dataset", "chart"]);
  assert.equal(converted.chart.code, undefined);
});

test("a chart whose spec alone is over the inline-data limit is reported as chart_rows_dropped", () => {
  // `y_fields` is unbounded in the legacy grouped-bar shape, so the mapped Vega-Lite fold can be huge with
  // no rows at all — the one row-drop answer that CAN be known without opening a dataset file.
  const columns = Array.from({ length: 3000 }, (_, index) => `metric_${index}_${"x".repeat(30)}`);
  const section = {
    id: 43,
    section_type: "chart",
    sort_order: 1,
    sql: "SELECT 1",
    config: JSON.stringify({ chart_type: "grouped_bar", x_field: "quarter", y_fields: columns }),
  };
  const converted = convertSection(section, { database: DATASET });
  assert.deepEqual(converted.problems, []);
  assert.deepEqual(converted.blocks.map((block) => block.type), ["dataset", "chart"]);
  assert.equal(converted.chart.code, "chart_rows_dropped");
});

test("a live Crow database path is refused, a backup copy is not", () => {
  const dir = scratch();
  const liveDir = join(dir, ".crow-test", "data");
  mkdirSync(liveDir, { recursive: true });
  const live = join(liveDir, "crow.db");
  writeFileSync(live, "");
  // `livePaths: []` replaces the guard's own discovery, so this test reads no real home.
  assert.throws(() => assertNotLiveDatabase(live, { livePaths: [] }), { code: "live_database_refused" });
  // A backup called crow.db outside a `.crow*/data` home is fine (the guard resolves a real file).
  const backupDir = join(dir, "backup");
  mkdirSync(backupDir, { recursive: true });
  const backup = join(backupDir, "crow.db");
  writeFileSync(backup, "");
  assert.equal(assertNotLiveDatabase(backup, { livePaths: [] }), realpathSync(backup));
  // A path that does not exist is refused rather than resolved into a name the guard would wave through.
  assert.throws(() => assertNotLiveDatabase(join(backupDir, "missing.db"), { livePaths: [] }), { code: "path_missing" });
});

test("the scripts name no write against the two old tables", () => {
  // A statement keyword and the table name can sit on DIFFERENT LINES inside one SQL string (both scripts lay
  // their reads out that way, and `readCaseStudies` spans two lines), so the gap has to cross line breaks: a
  // one-line check cannot see `INSERT INTO\n  data_case_study_sections`. Every write vocabulary the old tables
  // answer to is covered, not just the three the first version of this check named.
  const writeAgainstOldTables = /\b(?:INSERT|UPDATE|DELETE|REPLACE|DROP|ALTER)\b[\s\S]{0,300}?data_case_stud/i;

  // The detector really catches what it is looking for, across a line break and inside a string.
  assert.equal(
    writeAgainstOldTables.test("const sql = `INSERT INTO\n  data_case_study_sections (id) VALUES (?)`;"),
    true,
    "an INSERT split over two lines is caught",
  );
  assert.equal(writeAgainstOldTables.test("UPDATE data_case_studies SET title = ?"), true);
  assert.equal(writeAgainstOldTables.test("REPLACE INTO data_case_studies (id) VALUES (?)"), true);
  assert.equal(writeAgainstOldTables.test("DROP TABLE data_case_studies"), true);
  assert.equal(writeAgainstOldTables.test("ALTER TABLE data_case_study_sections ADD COLUMN x"), true);
  assert.equal(
    writeAgainstOldTables.test("SELECT id FROM data_case_studies ORDER BY id"),
    false,
    "a SELECT is not a write",
  );

  for (const file of ["convert-case-studies.mjs", "apply-case-studies.mjs"]) {
    const source = readFileSync(new URL(`../scripts/data-dashboard/${file}`, import.meta.url), "utf8");
    const found = source.match(writeAgainstOldTables);
    assert.equal(
      found,
      null,
      `${file} writes neither old table${found ? ` (found: ${found[0].replace(/\s+/g, " ")})` : ""}`,
    );
  }
});

/* -------------------------------------------------------------------------------------- the dry run */

test("a dry run reports the same block list in sort_order order, and writes nothing", async () => {
  const file = await makeFixture();
  const before = dumpLegacy(file);
  const dir = scratch();
  const reportPath = join(dir, "report.md");
  const jsonPath = join(dir, "plan.json");

  const run = await runCli(["--db", file, "--database", DATASET, "--out", reportPath, "--json", jsonPath]);
  assert.equal(run.code, 0, run.stderr);
  assert.equal(dumpLegacy(file), before, "a dry run never writes the old tables");
  assert.equal(reportCount(file), 0, "a dry run creates no dashboard");

  const plan = JSON.parse(readFileSync(jsonPath, "utf8"));
  assert.equal(plan.mode, "dry-run");
  assert.equal(plan.database, DATASET);

  const study = plan.studies[0];
  assert.equal(study.id, 1);
  assert.equal(study.title, STUDY_TITLE);
  assert.equal(study.projectId, PROJECT);
  assert.equal(study.sectionCount, 10);

  // The order is sort_order numerically (1, 1.5, 2, 2, 2.5, 3, 3.5, 4, 4.5, 5), the tie by section id.
  assert.deepEqual(study.sections.map((section) => section.id), [2, 3, 4, 10, 1, 5, 6, 7, 8, 9]);
  assert.deepEqual(study.sections.map((section) => section.sortOrder), [1, 1.5, 2, 2, 2.5, 3, 3.5, 4, 4.5, 5]);
  assert.deepEqual(study.blocks.map((block) => block.id), [
    "s2_text", "s3_data", "s3_chart", "s4_data", "s4_chart",
    "s10_text", "s1_data", "s1_chart", "s9_data", "s9_map",
  ]);
  assert.deepEqual(study.blocks.map((block) => block.type), [
    "text", "dataset", "chart", "dataset", "chart",
    "text", "dataset", "chart", "dataset", "choropleth",
  ]);

  // title -> heading, content -> content, caption kept.
  const intro = study.blocks[0].settings;
  assert.equal(intro.heading, "Intro");
  assert.equal(intro.content, "Tea exports rose.");
  assert.equal(intro.caption, "Source: fixture");

  // A chart block is the ONE mapper's spec, and its dataset names only the CLI's database.
  const chartBlocks = study.blocks.filter((block) => block.type === "chart");
  assert.equal(chartBlocks.length, 3);
  for (const block of chartBlocks) assert.equal(block.settings.spec.$schema.startsWith("https://vega.github.io"), true);
  for (const block of study.blocks.filter((entry) => entry.type === "dataset")) {
    assert.deepEqual(Object.keys(block.settings).sort(), ["database", "sql"]);
    assert.equal(block.settings.database, DATASET);
  }

  // Unmappable sections, each with its reason: the chart whose axis only the query knows, the bad axis, the
  // legacy map with no boundary set, and the chart with no SQL.
  const unmapped = study.sections.filter((section) => !section.mapped).map((section) => section.id);
  assert.deepEqual(unmapped, [5, 6, 7, 8]);
  const codes = (id) => study.sections.find((section) => section.id === id).problems.map((entry) => entry.code);
  assert.ok(codes(5).includes("chart_unmappable"), "a config with no axis is unmappable without reading the query");
  assert.match(
    study.sections.find((section) => section.id === 5).problems.find((entry) => entry.code === "chart_unmappable").detail,
    /reads no query/,
  );
  assert.ok(codes(6).includes("xCol_invalid"));
  assert.ok(codes(6).includes("yCol_invalid"));
  assert.ok(codes(7).includes("boundarySet_missing"));
  assert.ok(codes(7).includes("joinKey_missing"));
  assert.ok(codes(7).includes("valueField_missing"));
  assert.ok(codes(8).includes("missing_sql"));

  // A converted chart's row drop is honestly deferred, and the legacy caption on the map is reported lost.
  for (const section of study.sections.filter((entry) => entry.chart)) {
    assert.equal(section.chart.checked, false);
    assert.equal(section.chart.code, undefined);
    assert.equal(section.chart.note, "checked at apply");
  }
  assert.ok(study.sections.find((section) => section.id === 9).notes.includes("caption_dropped"));

  // Every produced recipe passes the reports store's OWN validation (the same check saveRecipe makes).
  for (const blocks of recipeBlocks(plan)) assert.deepEqual(validateRecipe({ blocks }), []);

  const report = readFileSync(reportPath, "utf8");
  assert.match(report, /dry run/i);
  assert.match(report, /s3_chart/);
  assert.match(report, /xCol_invalid/);
  assert.match(report, /yCol_invalid/);
  assert.match(report, /missing_sql/);
  assert.match(report, /checked at apply/);
  assert.equal(run.stdout, report, "the CLI's own report lines are what it prints");
});

test("the dry run opens the source read only, and works on a file it cannot write", async () => {
  const file = await makeFixture();
  const handle = openReadOnly(file);
  assert.throws(
    () => handle.prepare("INSERT INTO data_case_studies (title) VALUES ('nope')").run(),
    /read ?only|readonly/i,
  );
  handle.close();

  chmodSync(file, 0o444);
  const run = await runCli(["--db", file, "--database", DATASET]);
  assert.equal(run.code, 0, "a dry run needs no write access at all");
  chmodSync(file, 0o644);
});

/* ----------------------------------------------------------------------------------------- apply */

test("apply refuses without the sign-off flag and writes nothing", async () => {
  const file = await makeFixture();
  const home = makeFakeHome(file);
  const live = liveFileOf(home);
  const before = dumpLegacy(live);
  const dir = scratch();
  const jsonPath = join(dir, "plan.json");

  const run = await runCli(["--database", DATASET, "--apply", "--json", jsonPath], { home });
  assert.equal(run.code, 1);
  assert.match(run.stderr, /i-have-kevins-signoff/);
  assert.equal(dumpLegacy(live), before, "the refusal wrote nothing");
  assert.equal(reportCount(live), 0, "the refusal created no dashboard");
  assert.equal(existsSync(join(home, "backups")), false, "the refusal took no backup");
  assert.equal(existsSync(jsonPath), false, "the refusal wrote no plan file either");
});

test("apply and the dry run produce the SAME block list, and apply creates one dashboard per study", async () => {
  const file = await makeFixture();
  const home = makeFakeHome(file);
  const live = liveFileOf(home);
  const before = dumpLegacy(live);
  const dir = scratch();
  const dryPath = join(dir, "dry.json");
  const applyPath = join(dir, "apply.json");

  const dry = await runCli(["--db", file, "--database", DATASET, "--json", dryPath]);
  assert.equal(dry.code, 0, dry.stderr);
  assert.equal(dumpLegacy(file), before, "the dry run left the old tables alone");
  assert.equal(reportCount(file), 0);
  const dryPlanEarly = JSON.parse(readFileSync(dryPath, "utf8"));

  const applied = await runCli([
    "--database", DATASET, "--apply", "--i-have-kevins-signoff", "--plan-digest", dryPlanEarly.digest,
    "--json", applyPath,
  ], { home });
  assert.equal(applied.code, 0, applied.stderr);
  assert.equal(dumpLegacy(live), before, "apply never writes data_case_studies or data_case_study_sections");
  assert.equal(dumpLegacy(file), before, "and it never writes the --db copy either");
  assert.equal(reportCount(file), 0, "the --db copy got no dashboard: apply names no database of its own");

  const dryPlan = JSON.parse(readFileSync(dryPath, "utf8"));
  const applyPlan = JSON.parse(readFileSync(applyPath, "utf8"));
  assert.equal(dryPlan.mode, "dry-run");
  assert.equal(applyPlan.mode, "apply");
  assert.deepEqual(applyPlan.studies[0].blocks, dryPlan.studies[0].blocks,
    "one block-building function, so the two modes cannot drift");
  assert.deepEqual(recipeBlocks(applyPlan), recipeBlocks(dryPlan));

  assert.equal(reportCount(live), 1, "one dashboard per study, in the live database");
  const record = applyPlan.studies[0].apply;
  assert.match(record.reportId, /^rpt-[0-9a-f]{16}$/);
  assert.equal(record.rev, 1);
  assert.equal(record.deliveryMode, "dashboard");

  const row = reportRow(live, record.reportId);
  assert.equal(row.title, STUDY_TITLE);
  assert.equal(row.project_id, PROJECT);
  assert.equal(row.owner, "owner");
  assert.equal(row.bot_id, null, "the bot-less owner path");
  assert.equal(row.status, "draft");
  assert.equal(row.delivery_mode, "dashboard");
  assert.equal(row.recipe_rev, 1);

  // The saved recipe is exactly the block list both modes produced, and the store's own validation takes it.
  const saved = JSON.parse(row.recipe_json);
  assert.deepEqual(validateRecipe(saved), []);
  assert.deepEqual(
    saved.blocks.map(({ id, type, settings }) => ({ id, type, settings })),
    applyPlan.studies[0].blocks.map(({ id, type, settings }) => ({ id, type, settings })),
  );
  // An owner save stamps the text blocks, and only the text blocks.
  for (const block of saved.blocks) {
    if (block.type === "text") assert.equal(block.authoredBy, "owner");
    else assert.equal(Object.hasOwn(block, "authoredBy"), false);
  }
});

test("formatReport lists every problem in plain English", async () => {
  const file = await makeFixture();
  const db = openReadOnly(file);
  let plan;
  try {
    const studies = [{ id: 1, title: STUDY_TITLE, projectId: PROJECT, sections: db.prepare(
      "SELECT id, section_type, sort_order, title, content, sql, config, caption FROM data_case_study_sections WHERE case_study_id = 1",
    ).all() }];
    plan = buildPlan(studies, { database: DATASET, dbPath: file });
  } finally {
    db.close();
  }
  const text = formatReport(plan);
  assert.match(text, /Sections that could not be converted:/);
  assert.match(text, /study/i);
  for (const code of ["chart_unmappable", "xCol_invalid", "yCol_invalid", "boundarySet_missing", "missing_sql"]) {
    assert.ok(text.includes(code), `report names ${code}`);
  }
});

/* -------------------------------------------------- legacy tea-maps sections (round 1 of T7) */

const TEA_DATASET = "tea_maps.db";
/** The boundary set the round-1 dry run used for the retired tea-maps layers. */
const BOUNDARY_SET = "tx-school-districts-sy2425";

/**
 * A dataset file shaped like the retired tea-maps add-on's: the `districts` table the resolver joined, two
 * metric tables with a school-year column and two with none, a third whose field is NULL for one district
 * (the real `tapr_performance.ppe_operational` shape: 5,847 rows, only 1,205 of them with a value), and the
 * `monthly` table the axis-less chart's query reads. Only the columns these tests name exist, so a statement
 * that splices anything else fails.
 */
function makeTeaDataset() {
  const dir = scratch();
  const file = join(dir, TEA_DATASET);
  const raw = new Database(file);
  raw.exec(`
    CREATE TABLE districts (id INTEGER PRIMARY KEY, tea_id TEXT, name TEXT, region INTEGER, county TEXT);
    CREATE TABLE arc_factors (district_id INTEGER, school_year TEXT, arc_score REAL);
    CREATE TABLE district_arc_scores (tea_id TEXT, school_year TEXT, composite_score REAL);
    CREATE TABLE tapr_performance (district_id INTEGER, school_year TEXT, ppe_operational REAL);
    CREATE TABLE bond_elections (tea_id TEXT, amount REAL);
    CREATE TABLE monthly (month TEXT, sales REAL, region TEXT);
  `);
  const district = raw.prepare("INSERT INTO districts (id, tea_id, name, region, county) VALUES (?, ?, ?, ?, ?)");
  district.run(1, "001001", "Alpha ISD", 7, "Travis");
  district.run(2, "001002", "Beta ISD", 7, "Hays");
  district.run(3, "002001", "Gamma ISD", 4, "Travis");
  const factor = raw.prepare("INSERT INTO arc_factors (district_id, school_year, arc_score) VALUES (?, ?, ?)");
  factor.run(1, "2023-24", 88.5);
  factor.run(1, "2022-23", 80);
  factor.run(2, "2023-24", 72.25);
  factor.run(3, "2023-24", 65);
  const score = raw.prepare("INSERT INTO district_arc_scores (tea_id, school_year, composite_score) VALUES (?, ?, ?)");
  score.run("001001", "2023-24", 1.5);
  score.run("001002", "2023-24", 2.5);
  const performance = raw.prepare("INSERT INTO tapr_performance (district_id, school_year, ppe_operational) VALUES (?, ?, ?)");
  performance.run(1, "2023-24", 0.82);
  performance.run(2, "2023-24", null);
  performance.run(3, "2023-24", 0.55);
  performance.run(2, "2022-23", 0.4);
  raw.prepare("INSERT INTO bond_elections (tea_id, amount) VALUES (?, ?)").run("001001", 1000);
  const month = raw.prepare("INSERT INTO monthly (month, sales, region) VALUES (?, ?, ?)");
  month.run("Jan", 10, "north");
  month.run("Feb", 12, "south");
  raw.close();
  return file;
}

/** One map section row carrying a legacy tea-maps config (no `sql`: the resolver built the statement). */
function teaMap(sectionId, config) {
  return {
    id: sectionId,
    section_type: "map",
    sort_order: sectionId,
    title: null,
    content: null,
    sql: null,
    config: JSON.stringify(config),
    caption: null,
  };
}

/** A chart section row: the classic `{chartType}` shape, whose axis only the query knows. */
const AXIS_LESS_CHART = Object.freeze({
  id: 30,
  section_type: "chart",
  sort_order: 1,
  title: null,
  content: null,
  sql: "SELECT month, sales, region FROM monthly",
  config: JSON.stringify({ chartType: "bar", colorField: "region" }),
  caption: null,
});

/**
 * A backup whose one study carries the round-1 leftovers: two legacy tea-maps sections (a district-id join
 * with a year and a region, and a TEA-id join with no filter) and one chart whose config names no axis.
 */
async function makeTeaCaseStudyFixture() {
  const dir = scratch();
  const file = join(dir, "tea-backup.db");
  const raw = new Database(file);
  await makeBackupSchema(raw);
  raw.prepare("INSERT INTO project_spaces (id, slug, name) VALUES (?, ?, ?)").run(PROJECT, "tea-maps", "Tea maps");
  raw.prepare("INSERT INTO data_case_studies (id, project_id, title) VALUES (1, ?, ?)").run(PROJECT, "Tea maps");
  const section = raw.prepare(`INSERT INTO data_case_study_sections
      (id, case_study_id, section_type, sort_order, title, content, sql, config, caption)
      VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?)`);
  section.run(1, "map", 1, "ARC funding", null, null, JSON.stringify({
    metric: "arc_factors", field: "arc_score", year: "2023-24", region: 7,
    fieldLabel: "ARC funding", valueSuffix: "%", geojson_url: "https://example.invalid/tea.geojson", backend_id: 3,
  }), null);
  section.run(2, "map", 2, "ARC scores", null, null, JSON.stringify({
    metric: "district_arc_scores", field: "composite_score", backend_id: 3,
  }), null);
  section.run(3, "chart", 3, "Sales by channel", null, AXIS_LESS_CHART.sql, AXIS_LESS_CHART.config, null);
  raw.close();
  return file;
}

test("a legacy tea map becomes a heading, then its dataset, then a choropleth", () => {
  const converted = convertSection(teaMap(11, {
    metric: "arc_factors", field: "arc_score", year: "2023-24", region: 7,
    fieldLabel: "ARC score", valueSuffix: "%",
    geojson_url: "https://example.invalid/tea.geojson", backend_id: 3,
  }), { database: TEA_DATASET, boundarySet: BOUNDARY_SET });

  assert.deepEqual(converted.problems, []);
  // The retired resolver's own statement, exactly: the district join, the field aliased, the year, the
  // field's own value condition, and the region ANDed on. Nothing is spliced that was not a checked
  // identifier or a quoted literal.
  assert.equal(converted.blocks[1].settings.sql,
    "SELECT d.tea_id AS tea_id, d.name AS name, m.\"arc_score\" AS \"arc_score\""
    + " FROM \"arc_factors\" m JOIN districts d ON m.district_id = d.id"
    + " WHERE m.school_year = '2023-24' AND m.\"arc_score\" IS NOT NULL AND d.region = 7");
  assert.equal(converted.blocks[1].settings.database, TEA_DATASET);

  // Order: the field label's heading, the dataset, the map.
  assert.deepEqual(converted.blocks.map((block) => block.type), ["text", "dataset", "choropleth"]);
  assert.deepEqual(converted.blocks.map((block) => block.id), ["s11_label", "s11_data", "s11_map"]);
  assert.deepEqual(converted.blocks[0].settings, { heading: "ARC score" });
  assert.deepEqual(converted.blocks[2].settings, {
    boundarySet: BOUNDARY_SET, joinKey: "tea_id", valueField: "arc_score", labelField: "name", valueSuffix: "%",
  });

  // A filtered map shades only the districts its rows matched, and the two legacy settings are gone.
  assert.ok(converted.notes.includes("shaded_subset"));
  assert.ok(converted.notes.includes("geojson_url_dropped"));
  assert.ok(converted.notes.includes("backend_id_dropped"));

  assert.deepEqual(validateRecipe({ blocks: recipeBlocks({ studies: [{ blocks: converted.blocks }] })[0] }), []);
});

test("a TEA-id metric joins districts with a LEFT JOIN, and a year it has no column for is not applied", () => {
  const scored = convertSection(teaMap(12, {
    metric: "district_arc_scores", field: "composite_score", backend_id: 3,
  }), { database: TEA_DATASET, boundarySet: BOUNDARY_SET });
  assert.deepEqual(scored.problems, []);
  assert.equal(scored.blocks[0].settings.sql,
    "SELECT m.tea_id AS tea_id, d.name AS name, m.\"composite_score\" AS \"composite_score\""
    + " FROM \"district_arc_scores\" m LEFT JOIN districts d ON d.tea_id = m.tea_id"
    + " WHERE m.\"composite_score\" IS NOT NULL");
  assert.deepEqual(scored.blocks[1].settings, {
    boundarySet: BOUNDARY_SET, joinKey: "tea_id", valueField: "composite_score", labelField: "name",
  });
  assert.equal(scored.notes.includes("shaded_subset"), false, "nothing was filtered");

  // A suffix the choropleth block would refuse is dropped and recorded, so the map still converts.
  const longSuffix = convertSection(teaMap(22, {
    metric: "district_arc_scores", field: "composite_score", valueSuffix: "x".repeat(30),
  }), { database: TEA_DATASET, boundarySet: BOUNDARY_SET });
  assert.deepEqual(longSuffix.problems, []);
  assert.equal(Object.hasOwn(longSuffix.blocks[1].settings, "valueSuffix"), false);
  assert.ok(longSuffix.notes.includes("valueSuffix_dropped"));

  // The bond tables carry no school-year column, and the old resolver never filtered them by year either.
  const bonds = convertSection(teaMap(13, {
    metric: "bond_elections", field: "amount", year: "2023-24",
  }), { database: TEA_DATASET, boundarySet: BOUNDARY_SET });
  assert.deepEqual(bonds.problems, []);
  assert.equal(bonds.blocks[0].settings.sql,
    "SELECT m.tea_id AS tea_id, d.name AS name, m.\"amount\" AS \"amount\""
    + " FROM \"bond_elections\" m LEFT JOIN districts d ON d.tea_id = m.tea_id"
    + " WHERE m.\"amount\" IS NOT NULL");
});

test("a county filter is quoted, with a quote inside it doubled, and ANDed with the year", () => {
  const converted = convertSection(teaMap(14, {
    metric: "arc_factors", field: "arc_score", year: "2023-24", county: "St. Mary's",
  }), { database: TEA_DATASET, boundarySet: BOUNDARY_SET });
  assert.deepEqual(converted.problems, []);
  assert.equal(converted.blocks[0].settings.sql,
    "SELECT d.tea_id AS tea_id, d.name AS name, m.\"arc_score\" AS \"arc_score\""
    + " FROM \"arc_factors\" m JOIN districts d ON m.district_id = d.id"
    + " WHERE m.school_year = '2023-24' AND m.\"arc_score\" IS NOT NULL AND d.county = 'St. Mary''s'");
  assert.ok(converted.notes.includes("shaded_subset"));
});

test("an unknown metric and an identifier that is not a plain name are refused, and nothing is spliced", () => {
  const unknown = convertSection(teaMap(15, { metric: "not_a_metric", field: "arc_score" }),
    { database: TEA_DATASET, boundarySet: BOUNDARY_SET });
  assert.deepEqual(unknown.blocks, []);
  assert.deepEqual(unknown.problems.map((entry) => entry.code), ["unknown_metric"]);

  const badField = convertSection(teaMap(16, { metric: "arc_factors", field: "arc_score; DROP TABLE districts" }),
    { database: TEA_DATASET, boundarySet: BOUNDARY_SET });
  assert.deepEqual(badField.blocks, []);
  assert.deepEqual(badField.problems.map((entry) => entry.code), ["bad_identifier"]);

  const badMetric = convertSection(teaMap(17, { metric: "arc factors", field: "arc_score" }),
    { database: TEA_DATASET, boundarySet: BOUNDARY_SET });
  assert.deepEqual(badMetric.blocks, []);
  assert.deepEqual(badMetric.problems.map((entry) => entry.code), ["bad_identifier"]);
});

test("without --boundary-set a tea map stays unmappable, exactly as before", () => {
  const converted = convertSection(teaMap(18, { metric: "arc_factors", field: "arc_score", year: "2023-24" }),
    { database: TEA_DATASET });
  assert.deepEqual(converted.blocks, []);
  assert.deepEqual(converted.problems.map((entry) => entry.code), ["boundarySet_missing"]);
});

test("the statement a tea map carries really runs on the dataset file", () => {
  const file = makeTeaDataset();
  const db = openReadOnly(file);
  const sqlOf = (converted) => converted.blocks.find((block) => block.type === "dataset").settings.sql;
  try {
    const yearRegion = convertSection(teaMap(19, {
      metric: "arc_factors", field: "arc_score", year: "2023-24", region: 7,
    }), { database: TEA_DATASET, boundarySet: BOUNDARY_SET });
    const rows = db.prepare(sqlOf(yearRegion)).all();
    assert.deepEqual(Object.keys(rows[0]), ["tea_id", "name", "arc_score"]);
    assert.deepEqual(rows, [
      { tea_id: "001001", name: "Alpha ISD", arc_score: 88.5 },
      { tea_id: "001002", name: "Beta ISD", arc_score: 72.25 },
    ]);

    const county = convertSection(teaMap(20, {
      metric: "arc_factors", field: "arc_score", county: "Travis",
    }), { database: TEA_DATASET, boundarySet: BOUNDARY_SET });
    assert.deepEqual(db.prepare(sqlOf(county)).all().map((row) => row.name),
      ["Alpha ISD", "Alpha ISD", "Gamma ISD"]);

    const teaJoin = convertSection(teaMap(21, {
      metric: "district_arc_scores", field: "composite_score",
    }), { database: TEA_DATASET, boundarySet: BOUNDARY_SET });
    assert.deepEqual(db.prepare(sqlOf(teaJoin)).all(), [
      { tea_id: "001001", name: "Alpha ISD", composite_score: 1.5 },
      { tea_id: "001002", name: "Beta ISD", composite_score: 2.5 },
    ]);
  } finally {
    db.close();
  }
});

test("a row whose field is NULL is left out, so a map keeps only the rows that carry a value", () => {
  const file = makeTeaDataset();
  const db = openReadOnly(file);
  const sqlOf = (converted) => converted.blocks.find((block) => block.type === "dataset").settings.sql;
  try {
    const converted = convertSection(teaMap(23, {
      metric: "tapr_performance", field: "ppe_operational", year: "2023-24",
    }), { database: TEA_DATASET, boundarySet: BOUNDARY_SET });
    assert.deepEqual(converted.problems, []);
    // The value condition sits right after the year condition, so the statement's shape is fixed.
    assert.equal(sqlOf(converted),
      "SELECT d.tea_id AS tea_id, d.name AS name, m.\"ppe_operational\" AS \"ppe_operational\""
      + " FROM \"tapr_performance\" m JOIN districts d ON m.district_id = d.id"
      + " WHERE m.school_year = '2023-24' AND m.\"ppe_operational\" IS NOT NULL");
    // Beta ISD's 2023-24 row carries no value at all: on the real data that is 4,642 of 5,847 rows, which
    // would push the dataset block past its 5,000-row cap and lose districts.
    assert.deepEqual(db.prepare(sqlOf(converted)).all(), [
      { tea_id: "001001", name: "Alpha ISD", ppe_operational: 0.82 },
      { tea_id: "002001", name: "Gamma ISD", ppe_operational: 0.55 },
    ]);
  } finally {
    db.close();
  }
});

/* -------------------------------------------- charts whose config names no axis (round 1 of T7) */

test("an axis-less chart converts with --columns-from and stays unmappable without it", () => {
  const dataset = makeTeaDataset();

  const without = convertSection(AXIS_LESS_CHART, { database: TEA_DATASET });
  assert.deepEqual(without.blocks, []);
  assert.ok(without.problems.some((entry) => entry.code === "chart_unmappable"));
  assert.match(without.problems.find((entry) => entry.code === "chart_unmappable").detail, /reads no query/);

  const reader = columnsReader(dataset);
  try {
    const withColumns = convertSection(AXIS_LESS_CHART, {
      database: TEA_DATASET, columnsFor: reader.columnsFor,
    });
    assert.deepEqual(withColumns.problems, []);
    assert.deepEqual(withColumns.blocks.map((block) => block.type), ["dataset", "chart"]);
    // The SAME fallback the mapper already uses when a config names no column: first column for x, the
    // first other column for y.
    const encoding = withColumns.blocks[1].settings.spec.encoding;
    assert.equal(encoding.x.field, "month");
    assert.equal(encoding.y.field, "sales");
    assert.equal(encoding.color.field, "region");
  } finally {
    reader.close();
  }
});

test("a query that cannot be prepared is unmappable with columns_unavailable", () => {
  const dataset = makeTeaDataset();
  const reader = columnsReader(dataset);
  try {
    const converted = convertSection({
      ...AXIS_LESS_CHART, id: 31, sql: "SELECT * FROM no_such_table",
    }, { database: TEA_DATASET, columnsFor: reader.columnsFor });
    assert.deepEqual(converted.blocks, []);
    assert.deepEqual(converted.problems.map((entry) => entry.code), ["columns_unavailable"]);
  } finally {
    reader.close();
  }
});

test("a CLI run with --columns-from leaves the dataset file byte for byte as it was", async () => {
  const dataset = makeTeaDataset();
  const before = readFileSync(dataset);
  const file = await makeTeaCaseStudyFixture();
  const dir = scratch();
  const jsonPath = join(dir, "plan.json");

  const run = await runCli([
    "--db", file, "--database", TEA_DATASET, "--boundary-set", BOUNDARY_SET,
    "--columns-from", dataset, "--json", jsonPath,
  ]);
  assert.equal(run.code, 0, run.stderr);
  assert.equal(readFileSync(dataset).equals(before), true, "the dataset file is only read");
  const plan = JSON.parse(readFileSync(jsonPath, "utf8"));
  assert.equal(plan.studies[0].sections.find((section) => section.id === 3).mapped, true);
});

test("--columns-from refuses a Crow database name", async () => {
  const file = await makeTeaCaseStudyFixture();
  const dir = scratch();
  for (const name of ["crow.db", "tasks.db"]) {
    const run = await runCli(["--db", file, "--database", TEA_DATASET, "--columns-from", join(dir, name)]);
    assert.equal(run.code, 1, `--columns-from ${name} is refused`);
    assert.match(run.stderr, new RegExp(name.replace(".", "\\.")));
  }
});

test("dry run and apply agree on the tea-map blocks, and the old tables stay as they were", async () => {
  const dataset = makeTeaDataset();
  const file = await makeTeaCaseStudyFixture();
  const home = makeFakeHome(file);
  const live = liveFileOf(home);
  const before = dumpLegacy(live);
  const dir = scratch();
  const dryPath = join(dir, "dry.json");
  const dryColumnsPath = join(dir, "dry-columns.json");
  const applyPath = join(dir, "apply.json");
  const base = ["--database", TEA_DATASET, "--boundary-set", BOUNDARY_SET];

  const dry = await runCli(["--db", file, ...base, "--json", dryPath]);
  assert.equal(dry.code, 0, dry.stderr);
  assert.equal(dumpLegacy(file), before, "the dry run left the old tables alone");

  // `--columns-from` is the DRY RUN's: it reads a dataset copy's column names; APPLY reads the live project's
  // own dataset instead (and demands the plan digest below).
  const dryWithColumns = await runCli(["--db", file, ...base, "--columns-from", dataset, "--json", dryColumnsPath]);
  assert.equal(dryWithColumns.code, 0, dryWithColumns.stderr);
  const columnsPlan = JSON.parse(readFileSync(dryColumnsPath, "utf8"));
  assert.equal(columnsPlan.studies[0].sections.find((section) => section.id === 3).mapped, true);

  const dryPlan = JSON.parse(readFileSync(dryPath, "utf8"));
  const applied = await runCli([
    ...base, "--apply", "--i-have-kevins-signoff", "--plan-digest", dryPlan.digest, "--json", applyPath,
  ], { home });
  assert.equal(applied.code, 0, applied.stderr);
  assert.equal(dumpLegacy(live), before, "apply never writes the two old tables");

  const applyPlan = JSON.parse(readFileSync(applyPath, "utf8"));
  assert.deepEqual(applyPlan.studies[0].blocks, dryPlan.studies[0].blocks,
    "one block-building function, so the two modes cannot drift");
  assert.deepEqual(recipeBlocks(applyPlan), recipeBlocks(dryPlan));
  assert.deepEqual(applyPlan.studies[0].blocks.map((block) => block.id),
    ["s1_label", "s1_data", "s1_map", "s2_data", "s2_map"]);
  for (const blocks of recipeBlocks(applyPlan)) assert.deepEqual(validateRecipe({ blocks }), []);
  assert.equal(reportCount(live), 1);

  // The report says what the map could not carry, in the reader's words as well as the code word.
  assert.match(dry.stdout, /shaded_subset/);
  assert.match(dry.stdout, /only the filtered districts are shaded/);
  assert.match(applied.stdout, /Study 1:/, "the apply printed the plan before writing");
});

/* ------------------------------------------- the plan digest and the live project's dataset (apply round) */

test("apply plans with the LIVE project's columns, so its digest is the dry run the owner reviewed", async () => {
  const dataset = makeTeaDataset();
  const file = await makeTeaCaseStudyFixture();
  const home = makeFakeHome(file);
  const live = liveFileOf(home);
  // The live project's own dataset file: what apply reads column names from (`<home>/data/projects/<id>/databases`).
  const folder = join(home, "data", "projects", String(PROJECT), "databases");
  mkdirSync(folder, { recursive: true });
  const liveDataset = join(folder, TEA_DATASET);
  copyFileSync(dataset, liveDataset);
  const dir = scratch();
  const dryPath = join(dir, "dry.json");
  const applyPath = join(dir, "apply.json");
  const changedPath = join(dir, "changed.json");
  const base = ["--database", TEA_DATASET, "--boundary-set", BOUNDARY_SET];

  // The review: a dry run on a COPY of the database, whose columns came from a COPY of the dataset.
  const dry = await runCli(["--db", file, ...base, "--columns-from", dataset, "--json", dryPath], { livePaths: [] });
  assert.equal(dry.code, 0, dry.stderr);
  const dryPlan = JSON.parse(readFileSync(dryPath, "utf8"));
  assert.match(dryPlan.digest, /^[0-9a-f]{64}$/);
  assert.equal(dryPlan.studies[0].sections.find((section) => section.id === 3).mapped, true,
    "the axis-less chart converts with the columns");
  assert.match(dry.stdout, new RegExp(`Plan digest: ${dryPlan.digest}`), "the dry run prints its digest");

  // Apply reads the LIVE project's own dataset, so it plans the SAME blocks — and its digest is that plan.
  const applied = await runCli([
    ...base, "--apply", "--i-have-kevins-signoff", "--plan-digest", dryPlan.digest, "--json", applyPath,
  ], { home });
  assert.equal(applied.code, 0, applied.stderr);
  const applyPlan = JSON.parse(readFileSync(applyPath, "utf8"));
  assert.equal(applyPlan.digest, dryPlan.digest, "same data, same plan, same digest — a copy and the live file");
  assert.equal(applyPlan.columnsFrom, "", "apply named no --columns-from; it read the live dataset itself");
  // EQUAL DIGESTS AND EQUAL BLOCK LISTS: the digest is over the blocks, so the two modes agreeing on one is
  // only as strong as their block lists agreeing. This is the TEA-MAP fixture (the one the old "tea-map
  // dry-run/apply agreement" test used), so the equality covers the legacy map statements too.
  assert.deepEqual(
    applyPlan.studies.map((study) => study.blocks),
    dryPlan.studies.map((study) => study.blocks),
    "apply planned exactly the block list the dry run printed",
  );
  assert.deepEqual(recipeBlocks(applyPlan), recipeBlocks(dryPlan));
  assert.deepEqual(
    applyPlan.studies[0].blocks.map((block) => block.id),
    ["s1_label", "s1_data", "s1_map", "s2_data", "s2_map", "s3_data", "s3_chart"],
    "the tea-map fixture's own block list, the axis-less chart included, in both modes",
  );
  assert.ok(
    applyPlan.studies[0].blocks.some((block) => block.type === "choropleth"),
    "a converted map is one of them: this is the tea-map fixture, not the generic one",
  );
  assert.match(applied.stdout, /this instance's own project dataset/, "the report says where the columns came from");
  assert.match(applied.stdout, new RegExp(`Plan digest: ${dryPlan.digest}`));
  assert.equal(reportCount(live), 1);

  // ONE section changed in the live database: the plan (and so its digest) moves.
  exec(live, "UPDATE data_case_study_sections SET sql = ? WHERE id = 3", ["SELECT month, sales FROM monthly LIMIT 1"]);
  const changed = await runCli([
    "--db", live, ...base, "--columns-from", liveDataset, "--json", changedPath,
  ], { livePaths: [] });
  assert.equal(changed.code, 0, changed.stderr);
  const changedPlan = JSON.parse(readFileSync(changedPath, "utf8"));
  assert.notEqual(changedPlan.digest, dryPlan.digest, "a changed section changes the digest");

  // So the digest the owner reviewed is no longer accepted: nothing is written and no backup is taken.
  const stale = await runCli([...base, "--apply", "--i-have-kevins-signoff", "--plan-digest", dryPlan.digest], { home });
  assert.equal(stale.code, 1);
  assert.match(stale.stderr, /is not the digest of the plan this run built/);
  assert.ok(stale.stderr.includes(dryPlan.digest), "the digest it was given is printed");
  assert.ok(stale.stderr.includes(changedPlan.digest), "and the digest of the plan it built is printed beside it");
  assert.equal(reportCount(live), 1, "the refusal wrote nothing");
  assert.equal(readdirSync(join(home, "backups")).length, 1, "and took no second backup");
});

test("apply reads column names from the live project folder only, and never from a link out of it", () => {
  const home = scratch();
  const dataset = makeTeaDataset();
  const folder = join(home, "data", "projects", String(PROJECT), "databases");
  mkdirSync(folder, { recursive: true });
  const real = join(folder, TEA_DATASET);
  copyFileSync(dataset, real);

  // The real file in the project's own folder is what apply may read.
  assert.equal(liveDatasetPath(home, PROJECT, TEA_DATASET), realpathSync(real));
  const reader = liveColumnsReader(home, TEA_DATASET);
  try {
    assert.deepEqual(reader.columnsFor(PROJECT, "SELECT month, sales, region FROM monthly"), ["month", "sales", "region"]);
    // A project with no databases folder, and a file that is not there, answer nothing (no guess).
    assert.equal(reader.columnsFor(999, "SELECT month FROM monthly"), null);
    assert.equal(reader.columnsFor(PROJECT, "SELECT 1 FROM no_such_table"), null);
  } finally {
    reader.close();
  }

  // A link planted in the folder that points at another project's dataset is refused.
  const otherFolder = join(home, "data", "projects", "999", "databases");
  mkdirSync(otherFolder, { recursive: true });
  const outside = join(otherFolder, "elsewhere.db");
  copyFileSync(dataset, outside);
  symlinkSync(outside, join(folder, "linked.db"));
  assert.equal(liveDatasetPath(home, PROJECT, "linked.db"), null, "a symlink out of the folder is refused");

  // `projects/<id>/databases` being a symlink to another project's folder is refused too, even though both
  // sides of the file check would resolve to the same place.
  const swapHome = scratch();
  const swapProjects = join(swapHome, "data", "projects");
  mkdirSync(join(swapProjects, "1"), { recursive: true });
  const otherDatabases = join(swapProjects, "2", "databases");
  mkdirSync(otherDatabases, { recursive: true });
  copyFileSync(dataset, join(otherDatabases, TEA_DATASET));
  symlinkSync(otherDatabases, join(swapProjects, "1", "databases"));
  assert.equal(liveDatasetPath(swapHome, 1, TEA_DATASET), null, "a symlinked project folder is refused");

  // Crow's own database is never a dataset: not by its name, and not through a hard link either.
  const own = join(home, "data", "crow.db");
  writeFileSync(own, "not really a database\n");
  copyFileSync(own, join(folder, "crow.db"));
  assert.equal(liveDatasetPath(home, PROJECT, "crow.db"), null, "the live database's name is refused");
  linkSync(own, join(folder, "innocent.db"));
  assert.equal(liveDatasetPath(home, PROJECT, "innocent.db"), null, "a hard link to the live database is refused");
});

/* ------------------------- the live-database guard follows links (round 1 of T7 PR #307, lane B) */

/**
 * A fake live Crow home: `<tmp>/.crow/data/crow.db` really exists and carries a row, so a link to it can be
 * made and its bytes can be compared before and after a refused apply. `livePaths` is the guard's injected
 * list — the same two files a real home's discovery would find — so no test reads a real home.
 */
function makeLiveHome() {
  const dir = scratch();
  const dataDir = join(dir, ".crow", "data");
  mkdirSync(dataDir, { recursive: true });
  const live = join(dataDir, "crow.db");
  const raw = new Database(live);
  raw.exec("CREATE TABLE memories (id INTEGER PRIMARY KEY, text TEXT)");
  raw.prepare("INSERT INTO memories (text) VALUES (?)").run("a live row");
  raw.close();
  const tasks = join(dataDir, "tasks.db");
  writeFileSync(tasks, "");
  return { home: dir, live, tasks, livePaths: [live, tasks] };
}

/** The table names a database file carries, read read-only (so inspecting never creates one). */
function tableNames(file) {
  const db = new Database(file, { readonly: true });
  try {
    return db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((row) => row.name);
  } finally {
    db.close();
  }
}

test("--db refuses a symlink to a live database, and a genuine copy is still accepted", async () => {
  const { live, livePaths } = makeLiveHome();
  const dir = scratch();
  const link = join(dir, "backup.db");
  symlinkSync(live, link);

  // The resolved path is what is judged: `realpath` puts the live components back, so the name check sees
  // `.../.crow/data/crow.db` even though the path handed in is `/tmp/.../backup.db`.
  assert.throws(() => assertNotLiveDatabase(link, { livePaths }), { code: "live_database_refused" });
  const refused = await runCli(["--db", link, "--database", DATASET], { livePaths });
  assert.equal(refused.code, 1, "the CLI refuses a symlink to a live database");
  assert.match(refused.stderr, /live Crow database/);

  // A genuine copy (a separate file with its own inode) is a backup, and the whole dry run works on it.
  const copy = join(dir, "backup-copy.db");
  copyFileSync(await makeFixture(), copy);
  assert.equal(assertNotLiveDatabase(copy, { livePaths }), realpathSync(copy));
  const run = await runCli(["--db", copy, "--database", DATASET], { livePaths });
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /dry run/i);
});

test("--db refuses a hard link to a live database whose own name is innocent", async () => {
  const { live, livePaths } = makeLiveHome();
  const dir = scratch();
  const hard = join(dir, "innocent-backup.db");
  linkSync(live, hard);
  assert.notEqual(basename(hard), "crow.db", "the name says nothing on purpose");

  // Nothing about the name or the folders says live: only `(dev, ino)` does.
  assert.throws(() => assertNotLiveDatabase(hard, { livePaths }), { code: "live_database_refused" });
  const run = await runCli(["--db", hard, "--database", DATASET], { livePaths });
  assert.equal(run.code, 1, "the CLI refuses a hard link to a live database");
  assert.match(run.stderr, /live Crow database/);
});

test("CROW_CONVERT_LIVE_DB_EXTRA names more live databases, whatever their own names", async () => {
  // A live database outside any `.crow*` home under a name of its own: a container's bind mount.
  const dir = scratch();
  const mountDir = join(dir, "container", "mount");
  mkdirSync(mountDir, { recursive: true });
  const mounted = join(mountDir, "instance.sqlite");
  const raw = new Database(mounted);
  raw.exec("CREATE TABLE memories (id INTEGER PRIMARY KEY, text TEXT)");
  raw.close();

  const previous = process.env.CROW_CONVERT_LIVE_DB_EXTRA;
  // The list is `:`-separated, and a path that does not exist in it is simply skipped.
  process.env.CROW_CONVERT_LIVE_DB_EXTRA = `${join(dir, "not-there.db")}:${mounted}`;
  try {
    assert.throws(() => assertNotLiveDatabase(mounted, { livePaths: [] }), { code: "live_database_refused" });
    const run = await runCli(["--db", mounted, "--database", DATASET], { livePaths: [] });
    assert.equal(run.code, 1, "the CLI refuses a database named by CROW_CONVERT_LIVE_DB_EXTRA");
    assert.match(run.stderr, /live Crow database/);

    // A copy of the same file, in the same folder, is still a backup.
    const copy = join(mountDir, "instance-copy.sqlite");
    copyFileSync(mounted, copy);
    assert.doesNotThrow(() => assertNotLiveDatabase(copy, { livePaths: [] }));
  } finally {
    if (previous === undefined) delete process.env.CROW_CONVERT_LIVE_DB_EXTRA;
    else process.env.CROW_CONVERT_LIVE_DB_EXTRA = previous;
  }
});

test("--columns-from refuses a symlink, a hard link and an env-named live database too", async () => {
  const { live, livePaths } = makeLiveHome();
  const file = await makeTeaCaseStudyFixture();
  const dir = scratch();
  const symlink = join(dir, "dataset-copy.db");
  symlinkSync(live, symlink);
  const hard = join(dir, "dataset-copy-2.db");
  linkSync(live, hard);
  for (const path of [symlink, hard]) {
    const run = await runCli([
      "--db", file, "--database", TEA_DATASET, "--columns-from", path,
    ], { livePaths });
    assert.equal(run.code, 1, `--columns-from ${basename(path)} is refused`);
    assert.match(run.stderr, /live Crow database/);
  }
  // The same identity check answers for a `--columns-from` path named by the environment (a bind mount).
  const mounted = join(scratch(), "bind-mount.db");
  copyFileSync(live, mounted);
  const previous = process.env.CROW_CONVERT_LIVE_DB_EXTRA;
  process.env.CROW_CONVERT_LIVE_DB_EXTRA = mounted;
  try {
    const run = await runCli([
      "--db", file, "--database", TEA_DATASET, "--columns-from", mounted,
    ], { livePaths: [] });
    assert.equal(run.code, 1, "--columns-from refuses an env-named live database");
    assert.match(run.stderr, /live Crow database/);
  } finally {
    if (previous === undefined) delete process.env.CROW_CONVERT_LIVE_DB_EXTRA;
    else process.env.CROW_CONVERT_LIVE_DB_EXTRA = previous;
  }
  // A genuine copy of the dataset file still works, so the guard refuses links and not copies.
  const dataset = makeTeaDataset();
  const copy = join(dir, "tea-copy.db");
  copyFileSync(dataset, copy);
  const accepted = await runCli([
    "--db", file, "--database", TEA_DATASET, "--boundary-set", BOUNDARY_SET, "--columns-from", copy,
  ], { livePaths });
  assert.equal(accepted.code, 0, accepted.stderr);
});

test("--apply refuses a --db outright, and the live database's bytes are untouched", async () => {
  const { live, livePaths } = makeLiveHome();
  const before = readFileSync(live);
  const tablesBefore = tableNames(live);
  const dir = scratch();
  const hard = join(dir, "case-study-backup.db");
  linkSync(live, hard);

  // The sign-off flag IS given: the only thing that refuses this run is --apply naming its own database.
  const run = await runCli([
    "--db", hard, "--database", TEA_DATASET, "--apply", "--i-have-kevins-signoff",
  ], { livePaths });
  assert.equal(run.code, 1, "apply refuses a --db");
  assert.match(run.stderr, /names no database of its own/);
  assert.equal(readFileSync(live).equals(before), true, "not one byte of the live database changed");
  assert.deepEqual(tableNames(live), tablesBefore, "no report table was created in the live database");
});

test("apply mode is the owner CLI on this instance's live crow.db, not the old write-into-the-copy path", () => {
  const source = readFileSync(
    new URL("../scripts/data-dashboard/convert-case-studies.mjs", import.meta.url), "utf8",
  );
  assert.equal(/applyPlans/.test(source), false, "the old 'write into the --db copy' path is gone");
  assert.match(source, /await import\("\.\/apply-case-studies\.mjs"\)/,
    "apply delegates to the live-database owner CLI");
  assert.equal(/createDbClient\(/.test(source), false, "the dry run opens no writable client");
  assert.equal(/from\s*["'][^"']*servers\/db\.js["']/.test(source), false,
    "the dry run imports no database client at all");
});