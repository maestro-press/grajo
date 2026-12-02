// The `dataset` source block of Crow Recurring Reports (#64 T1): one read-only SQL query against a
// SQLite file in the report's own project folder.
//
// The terms it declares, and what this file proves:
//   - the settings name a plain FILE NAME (`database`) and the SEALED report's own project supplies the
//     folder (`projects/<report project>/databases/`), so a settings value can never name another
//     project's file, the shared `datasets/` folder or an absolute path;
//   - the file's REAL path must sit DIRECTLY in that project's databases folder and must pass
//     `resolveDatasetPath(…, { managedOnly: true })`, so a symlink planted in the folder that points at
//     another project's database, at `datasets/` or at crow.db is `dataset_not_available` (the review's
//     finding: a report already sealed must not be repointable by writing crow.db); the same folder must
//     ALSO be the one the resolved projects tree names for that id, so `projects/<id>` — or
//     `projects/<id>/databases` itself — being a symlink to another project's folder is refused too;
//   - `data_backends` is never read at all — rewriting that table changes nothing, and the block answers
//     with no database client at all;
//   - the engine judges the statement at PREPARE, never by stepping it: SQLite's authorizer allows only
//     the actions a read produces, so a write (INSERT, a DDL statement, ANALYZE, a transaction) and the
//     PRAGMA family are refused while the statement is compiled, and a statement with no result columns
//     (VACUUM, REINDEX) is refused without being stepped at all — in both cases with one of the two
//     sentences the block already maps to `query_refused`;
//   - the query goes through `runReadOnlyQueryAsync` (a child process with row, byte and wall-clock
//     caps), so a write attempt, an ATTACH or a second statement is `query_refused`, PRAGMA is refused by
//     SQLite's own AUTHORIZER — `denyPragma: true`, in whatever spelling (`PRAGMA …`, `EXPLAIN PRAGMA …`,
//     `"pragma_database_list"()`, `[pragma_…]`, backticks, any case, and a VIEW over a `pragma_*` table,
//     which expands at prepare) — and so are ATTACH, DETACH and `load_extension()`, with the same
//     sentence; every engine message is mapped to a code word, never passed on. The check FAILS CLOSED: a
//     statement the checker's engine cannot even prepare (a syntax error, an unknown table) answers
//     `query_failed` rather than being handed to the engine without an authorizer, so nothing is ever run
//     unchecked.
//   - the block hands the engine the device+inode of the file it just checked, and the engine's child
//     re-checks it after opening its read-only connection: a file swapped in between is
//     `dataset_not_available` with no rows from the swapped-in database;
//   - what the authorizer JUDGED is what RUNS: one `node:sqlite` connection — its descriptors found by
//     NUMBER, never by the path they readlink to — prepares and steps the statement (better-sqlite3 is
//     not opened for a report query at all). So an IN-PLACE rewrite of the file, which keeps the
//     device+inode and passes every pin, is judged at prepare and refused instead of being run unchecked;
//     a decoy opened at the path and then RENAMED AWAY is still found (its descriptor's `fstat` is not the
//     pin) and refused as `dataset_not_available`; and the rows keep the values the old engine answered
//     (an INTEGER beyond 2^53 as a rounded number, a BLOB as bytes, a REAL, NULL and text);
//   - at most two of this block's queries hold an engine slot at once (the engine's whole-gateway cap is
//     four), a third waits in a FIFO for at most 10 s and then answers `query_busy`;
//   - a result over `MAX_ITEMS` is capped and warned (`dataset_rows_truncated`).
//
// Harness: a real init-db'd scratch crow.db under a temp `CROW_DATA_DIR` (so `data_backends` exists and
// can be rewritten), two real projects, and their own databases folders holding the fixtures. The
// fixtures are made with better-sqlite3.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";

const root = mkdtempSync(join(tmpdir(), "reports-dataset-block-"));
const DATA = join(root, "data");
const PROJECT1 = join(DATA, "projects", "1", "databases");
const PROJECT2 = join(DATA, "projects", "2", "databases");
const DATASETS = join(DATA, "datasets");
process.env.CROW_DATA_DIR = DATA;
process.env.CROW_HOME = join(root, "home");
delete process.env.CROW_DB_PATH;
process.env.CROW_TASKS_DB_PATH = join(DATA, "tasks.db");
mkdirSync(process.env.CROW_HOME, { recursive: true });
mkdirSync(DATASETS, { recursive: true });
const REPO = new URL("..", import.meta.url).pathname;
const MASTER = join(DATA, "crow.db");

const { createDbClient } = await import("../servers/db.js");
const { runRecipe } = await import("../servers/gateway/reports/blocks/run-recipe.js");
const { BLOCKS, blockRegistry, validateRecipe } = await import(
  "../servers/gateway/reports/blocks/index.js"
);
const { MAX_ITEMS } = await import("../servers/gateway/reports/blocks/sources/csv.js");
const datasetModule = await import("../servers/gateway/reports/blocks/sources/dataset.js");
const { datasetBlock, queryFailureCode, isDatasetChangedError } = datasetModule;

/**
 * Install the block's TEST-ONLY engine seam (`_setEngineForTest`), asserting it exists: a block that
 * cannot take an injected engine cannot be proven to bound its own concurrency without real queries.
 * `null` restores the real engine.
 */
function setEngineForTest(fn) {
  const seam = datasetModule._setEngineForTest;
  assert.equal(typeof seam, "function", "the module exports a test-only engine seam");
  seam(fn);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* ------------------------------------------------------------------- fixtures */

/** A dataset file with one `items` table and one row per name. */
function makeDataset(path, names = ["alpha", "beta", "gamma"]) {
  mkdirSync(join(path, ".."), { recursive: true });
  const open = new Database(path);
  try {
    open.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL)");
    const insert = open.prepare("INSERT INTO items (name) VALUES (?)");
    for (const name of names) insert.run(name);
  } finally {
    open.close();
  }
  return path;
}

/** How many rows the fixture table holds, read on its own read-only handle. */
function countRows(path) {
  const open = new Database(path, { readonly: true });
  try {
    return open.prepare("SELECT COUNT(*) AS c FROM items").get().c;
  } finally {
    open.close();
  }
}

/** The table names in a dataset, so a statement that created one shows up. */
function tableNames(path) {
  const open = new Database(path, { readonly: true });
  try {
    return open.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all()
      .map((row) => row.name);
  } finally {
    open.close();
  }
}

/** Project 1's own dataset: the three rows every read test expects. */
const demoPath = makeDataset(join(PROJECT1, "demo.db"));
/** Project 2's own, PRIVATE dataset: one row this block must never produce for project 1. */
const secretPath = makeDataset(join(PROJECT2, "secret.db"), ["secret"]);
/** The shared folder's dataset: never reachable from this block at all. */
const sharedPath = makeDataset(join(DATASETS, "shared.db"), ["shared"]);
/** The fixture the write attempts are aimed at (project 1's own folder). */
const writablePath = makeDataset(join(PROJECT1, "writable.db"));

/** Symlinks planted in PROJECT 1's databases folder, each pointing somewhere it must not reach. */
const PLANTED = Object.freeze({
  "x.db": secretPath, // another project's database
  "shared.db": sharedPath, // the shared datasets/ folder
  "core.db": MASTER, // Crow's own database
});

let world;

after(() => {
  try {
    world.close();
  } catch {
    // already closed
  }
  rmSync(root, { recursive: true, force: true });
});

execFileSync(process.execPath, ["scripts/init-db.js"], {
  env: { ...process.env, CROW_DATA_DIR: DATA },
  stdio: "pipe",
  cwd: REPO,
});
for (const [name, target] of Object.entries(PLANTED)) {
  symlinkSync(target, join(PROJECT1, name));
}

/* ------------------------------------------------- symlinked FOLDERS (item 1 fixtures) */

/** Project 4's own folder, and the only place the file at the centre of item 1 lives. */
const PROJECT4 = join(DATA, "projects", "4", "databases");
const fourSecret = makeDataset(join(PROJECT4, "secret4.db"), ["four"]);
/** Project 3's whole place in the projects tree is a LINK to project 4's. */
const PROJECT3_LINK = join(DATA, "projects", "3");
/** Project 5's databases FOLDER is a LINK to project 4's databases folder. */
symlinkSync(join(DATA, "projects", "4"), PROJECT3_LINK);
mkdirSync(join(DATA, "projects", "5"), { recursive: true });
symlinkSync(PROJECT4, join(DATA, "projects", "5", "databases"));

world = createDbClient(MASTER);
for (const [id, slug] of [[1, "one"], [2, "two"]]) {
  await world.execute({
    sql: "INSERT INTO project_spaces (id, slug, name) VALUES (?, ?, ?)",
    args: [id, slug, "Project " + id],
  });
}

/* --------------------------------------------------------------------- the ctx */

/** One block context, the shape `run-recipe.js` hands a source block. */
function ctxFor(settings, { projectId = 1, db = world } = {}) {
  return {
    db,
    deps: {},
    report: { id: "rpt-0000000000000001", project_id: projectId },
    run: { trigger: "manual" },
    live: null,
    block: { id: "data", type: "dataset", settings },
    blockId: "data",
    getState: async () => null,
    setState: () => { throw new Error("a source block stores no state"); },
    fetch: null,
    mail: null,
    workspaceDir: null,
    log: () => {},
  };
}

const runDataset = (settings, opts) => datasetBlock.run(ctxFor(settings, opts), {});

/* ------------------------------------------------------------------- validate */

test("validate accepts a plain file name and names every bad field", () => {
  const good = { database: "demo.db", sql: "SELECT * FROM items" };
  assert.deepEqual(datasetBlock.validate(good), []);
  assert.deepEqual(validateRecipe({ blocks: [{ id: "data", type: "dataset", settings: good }] }), []);

  // The three accepted suffixes, and a name at the length cap (100 characters).
  for (const database of ["demo.db", "demo.sqlite", "demo.sqlite3", "Demo.DB", "a1._-9.db"]) {
    assert.deepEqual(datasetBlock.validate({ ...good, database }), [], database);
  }
  const atNameCap = "a".repeat(97) + ".db";
  assert.equal(atNameCap.length, 100);
  assert.deepEqual(datasetBlock.validate({ ...good, database: atNameCap }), [], "a full-length name is allowed");
  // One character over the cap, and a file name that is not a business name at all.
  assert.deepEqual(datasetBlock.validate({ ...good, database: "a".repeat(98) + ".db" }), ["database"]);

  // Anything that is not a plain file NAME is refused: folders, absolute paths, escapes, no suffix.
  for (const database of [
    "", " ", "..", ".", "a/b.db", "../2/databases/secret.db", "/abs/path.db", "~/x.db",
    ".hidden.db", "-dash.db", "x.txt", "x", "x.db ", " x.db", "x.db\0", "x..db/", "a".repeat(200) + ".db",
    5, null, undefined, true,
  ]) {
    assert.deepEqual(datasetBlock.validate({ ...good, database }), ["database"], String(database).slice(0, 40));
  }

  // sql must be a non-empty string no longer than 20000 characters.
  for (const sql of ["", " ", "\n\t", 5, null, undefined, "x".repeat(20001)]) {
    assert.deepEqual(datasetBlock.validate({ ...good, sql }), ["sql"], String(JSON.stringify(sql)).slice(0, 40));
  }
  assert.equal(datasetBlock.validate({ ...good, sql: "SELECT 1" }).length, 0);
  const atCap = "SELECT '" + "x".repeat(20000 - 9) + "'";
  assert.equal(atCap.length, 20000, "the fixture is exactly at the cap");
  assert.deepEqual(datasetBlock.validate({ ...good, sql: atCap }), [], "a full-length statement is allowed");

  // No other key is allowed (datasetId included: the row indirection is gone), one token per key.
  assert.deepEqual(datasetBlock.validate({ ...good, limit: 5 }), ["limit"]);
  assert.deepEqual(datasetBlock.validate({ ...good, limit: 5, order: "id" }), ["limit", "order"]);
  assert.deepEqual(datasetBlock.validate({ ...good, datasetId: 1 }), ["datasetId"], "datasetId is an unknown key");
  assert.deepEqual(datasetBlock.validate({ database: 0, sql: "", extra: 1 }), ["extra", "database", "sql"]);

  // Settings that are not an object at all.
  for (const settings of [null, undefined, "nope", [], 7]) {
    assert.deepEqual(datasetBlock.validate(settings), ["settings"], String(settings));
  }
});

/* --------------------------------------------------- the review's finding (red) */

test("a symlink in the project's databases folder never reaches another project, datasets/ or crow.db", async () => {
  for (const database of Object.keys(PLANTED)) {
    const out = await runDataset({ database, sql: "SELECT * FROM items" });
    assert.deepEqual(out, { sourceError: { message: "dataset_not_available" } }, database);
    assert.equal(out.items, undefined, `${database}: no row came out of the link`);
  }

  // The controls: the targets still exist and still hold rows, so a leak really would have shown.
  assert.equal(countRows(secretPath), 1, "project 2's data is still there");
  assert.equal(countRows(sharedPath), 1, "the shared folder is still there");
  assert.deepEqual(tableNames(MASTER).includes("items"), false, "crow.db is still there and holds no items table");

  // And project 1's own file answers only its own rows.
  assert.deepEqual(await runDataset({ database: "demo.db", sql: "SELECT name FROM items ORDER BY id" }),
    { items: [{ name: "alpha" }, { name: "beta" }, { name: "gamma" }] });
});

test("the database setting can only name a file in the report's own project folder", async () => {
  const sql = "SELECT * FROM items";

  // Shapes `validate` refuses outright: a settings value is a file NAME or it is nothing.
  for (const database of [
    "../2/databases/secret.db", "/abs/path.db", "a/b.db", "", "x.txt", "..", ".", "x", "x.db/",
  ]) {
    assert.deepEqual(datasetBlock.validate({ database, sql }), ["database"], JSON.stringify(database));
    assert.deepEqual(await runDataset({ database, sql }),
      { sourceError: { message: "bad_settings" } }, JSON.stringify(database));
  }

  // A legal name for a file THIS project does not have: refused at run time, never read elsewhere.
  for (const database of ["secret.db", "missing.db", "demo.sqlite3"]) {
    assert.deepEqual(datasetBlock.validate({ database, sql }), [], database);
    const out = await runDataset({ database, sql });
    assert.deepEqual(out, { sourceError: { message: "dataset_not_available" } }, database);
    assert.equal(out.items, undefined, database);
  }

  // The report's project is the only source of the folder: no project, no file.
  for (const projectId of [0, -1, 1.5, NaN, undefined, null, "abc"]) {
    const ctx = ctxFor({ database: "demo.db", sql: "SELECT * FROM items" });
    ctx.report = { id: "rpt-0000000000000001", project_id: projectId };
    const out = await datasetBlock.run(ctx, {});
    assert.deepEqual(out, { sourceError: { message: "dataset_not_available" } }, String(projectId));
    assert.equal(out.items, undefined, String(projectId));
  }
  // No report at all is the same named error, not a crash.
  assert.deepEqual(await datasetBlock.run({ block: { id: "x", settings: { database: "demo.db", sql } } }, {}),
    { sourceError: { message: "dataset_not_available" } });
});

test("the block never reads data_backends: rewriting that table changes nothing", async () => {
  // Rows a contained bot could plant: project 1 pointed at project 2's file, at the shared folder, at
  // crow.db, and no name matching what the block is asked for.
  const planted = [
    [101, 1, "evil", JSON.stringify({ path: secretPath })],
    [102, 1, "shared", JSON.stringify({ path: sharedPath })],
    [103, 1, "core", JSON.stringify({ path: MASTER })],
    [104, 1, "demo-elsewhere", JSON.stringify({ path: "/nowhere/at/all.db" })],
    [105, 2, "demo", JSON.stringify({ path: join(PROJECT1, "demo.db") })],
  ];
  for (const [id, projectId, name, ref] of planted) {
    await world.execute({
      sql: `INSERT OR REPLACE INTO data_backends (id, project_id, name, backend_type, connection_ref, status)
            VALUES (?, ?, ?, 'sqlite', ?, 'connected')`,
      args: [id, projectId, name, ref],
    });
  }

  const own = [{ id: 1, name: "alpha" }, { id: 2, name: "beta" }, { id: 3, name: "gamma" }];
  const sql = "SELECT id, name FROM items ORDER BY id";
  assert.deepEqual(await runDataset({ database: "demo.db", sql }), { items: own });

  // A row "names" project 2's file for project 1, and the answer is still a refusal.
  assert.deepEqual(await runDataset({ database: "secret.db", sql: "SELECT * FROM items" }),
    { sourceError: { message: "dataset_not_available" } });

  // With NO database client at all the answer is unchanged: the settings and the report's project are
  // the whole recipe, and nothing is looked up in crow.db.
  const ctx = { ...ctxFor({ database: "demo.db", sql }), db: null };
  assert.deepEqual(await datasetBlock.run(ctx, {}), { items: own });
  const noDb = { ...ctxFor({ database: "secret.db", sql: "SELECT * FROM items" }), db: null };
  assert.deepEqual(await datasetBlock.run(noDb, {}), { sourceError: { message: "dataset_not_available" } });
});

test("a symlinked projects/<id> or projects/<id>/databases folder never reaches another project's data", async () => {
  const sql = "SELECT * FROM items";

  // Project 3's place in the projects tree is a symlink to project 4's folder, so both sides of "the file's
  // real parent is the project's real databases folder" resolve to project 4's — and project 4's secret is
  // the file nobody else may read.
  const viaProjectLink = await runDataset({ database: "secret4.db", sql }, { projectId: 3 });
  assert.deepEqual(viaProjectLink, { sourceError: { message: "dataset_not_available" } }, "projects/<id> is a link");
  assert.equal(viaProjectLink.items, undefined, "projects/<id> is a link: no rows came out");

  // Project 5's databases FOLDER is the symlink (to project 4's databases folder): the same leak, one
  // level lower, and the same refusal.
  const viaFolderLink = await runDataset({ database: "secret4.db", sql }, { projectId: 5 });
  assert.deepEqual(viaFolderLink, { sourceError: { message: "dataset_not_available" } }, "projects/<id>/databases is a link");
  assert.equal(viaFolderLink.items, undefined, "projects/<id>/databases is a link: no rows came out");

  // The controls: the links really do point at the same folder (so a leak would have shown), project 4's
  // data is still there, and the NORMAL case still answers — for project 4 and for project 1.
  assert.equal(realpathSync(PROJECT3_LINK), realpathSync(join(DATA, "projects", "4")), "the project link resolves to project 4");
  assert.equal(realpathSync(join(DATA, "projects", "5", "databases")), realpathSync(PROJECT4), "the folder link resolves to project 4's");
  assert.equal(countRows(fourSecret), 1, "project 4's data is still there");
  assert.deepEqual(await runDataset({ database: "secret4.db", sql: "SELECT name FROM items" }, { projectId: 4 }),
    { items: [{ name: "four" }] }, "the project that really owns the folder still answers");
  assert.deepEqual(await runDataset({ database: "demo.db", sql: "SELECT name FROM items WHERE id = 1" }),
    { items: [{ name: "alpha" }] }, "project 1's own file is unaffected");
});

/* ---------------------------------------------------------------------- reads */

test("a dataset of the report's own project answers its rows as plain objects", async () => {
  const out = await runDataset({ database: "demo.db", sql: "SELECT id, name FROM items ORDER BY id" });
  assert.deepEqual(out, {
    items: [{ id: 1, name: "alpha" }, { id: 2, name: "beta" }, { id: 3, name: "gamma" }],
  });
  for (const item of out.items) {
    assert.equal(Object.getPrototypeOf(item), Object.prototype, "a plain object");
    assert.deepEqual(Object.keys(item), ["id", "name"], "keyed by column");
  }

  // The same through the executor: the block's items flow on as the run's items.
  const recipe = {
    blocks: [{
      id: "data",
      type: "dataset",
      settings: { database: "demo.db", sql: "SELECT id, name FROM items ORDER BY id" },
    }],
  };
  const flowed = await runRecipe(world, {}, {
    report: { id: "rpt-0000000000000002", project_id: 1 },
    recipe,
    run: { trigger: "manual" },
  });
  assert.deepEqual(flowed.sourceErrors, []);
  assert.deepEqual(flowed.warnings, []);
  assert.equal(flowed.items.length, 3);
  assert.deepEqual(flowed.items[2], { id: 3, name: "gamma" });
});

/* ------------------------------------------------------------- the query mapping */

test("write attempts are query_refused and change nothing", async () => {
  const before = countRows(writablePath);
  assert.equal(before, 3, "the fixture starts with three rows");

  const attempts = [
    ["INSERT", "INSERT INTO items (name) VALUES ('pwned')"],
    ["DELETE", "DELETE FROM items"],
    ["ATTACH", `ATTACH DATABASE '${join(root, "attached.db")}' AS c`],
    ["PRAGMA writable_schema", "PRAGMA writable_schema = 1"],
    ["WITH ... INSERT", "WITH x AS (SELECT 1) INSERT INTO items (name) SELECT 'pwned'"],
    ["two statements", "SELECT 1; DELETE FROM items"],
  ];
  for (const [label, sql] of attempts) {
    const out = await runDataset({ database: "writable.db", sql });
    assert.deepEqual(out, { sourceError: { message: "query_refused" } }, label);
    assert.equal(out.items, undefined, label);
    assert.equal(countRows(writablePath), before, `${label}: the table is unchanged`);
  }

  assert.deepEqual(tableNames(writablePath), ["items"], "no table was created");
  assert.equal(existsSync(join(root, "attached.db")), false, "no database was attached");
});

test("the block hands the engine `denyPragma: true` and the statement as written", async () => {
  const calls = [];
  setEngineForTest(async (path, sql, opts) => {
    calls.push({ sql, opts });
    return { rows: [], truncated: false };
  });
  try {
    // The PRAGMA rule is the engine's now (SQLite's authorizer), so the block's job is to ASK for it and to
    // pass the statement through unchanged — comments, quotes and all.
    for (const sql of [
      "SELECT 1 AS n",
      "/* x */ -- y\n SELECT 1 AS n",
      "SELECT 'pragma' AS w",
      "SELECT * FROM \"pragma_database_list\"()",
    ]) {
      assert.deepEqual(await runDataset({ database: "demo.db", sql }), { items: [] }, JSON.stringify(sql));
    }
    assert.equal(calls.length, 4);
    for (const call of calls) {
      assert.equal(call.opts.denyPragma, true, "the engine is asked to refuse PRAGMAs by authorizer");
      assert.equal(typeof call.opts.expect?.ino, "number", "and still pinned to the checked file");
    }
    assert.deepEqual(calls.map((c) => c.sql),
      ["SELECT 1 AS n", "/* x */ -- y\n SELECT 1 AS n", "SELECT 'pragma' AS w", "SELECT * FROM \"pragma_database_list\"()"],
      "the statements reached the engine exactly as written");
  } finally {
    setEngineForTest(null);
  }
});

test("PRAGMA is refused through the REAL engine in every spelling, and pragma inside quotes is data", async () => {
  // Each of these uses a PRAGMA — as a statement, under EXPLAIN, or as a `pragma_*` table-valued function
  // under every quoting SQLite accepts, in either case — and each is `query_refused` with no rows. None of
  // them is refused because of its TEXT: the engine's authorizer denies the action SQLite reports.
  for (const sql of [
    "PRAGMA table_info(items)",
    "pragma TABLE_INFO(items)",
    "  \n\t pragma  table_info(items)",
    "/* x */ -- y\n pragma table_info(items)",
    "-- one\n/* two */\n  PRAGMA database_list",
    " /* a */ /* b */ pragma writable_schema = 1",
    "EXPLAIN PRAGMA database_list",
    "EXPLAIN PRAGMA table_info(items)",
    "EXPLAIN QUERY PLAN SELECT * FROM pragma_table_info('items')",
    "PRAGMA database_list",
    "PRAGMA writable_schema = 1",
    "SELECT * FROM pragma_table_info('items')",
    `SELECT * FROM "pragma_database_list"()`,
    "SELECT * FROM [pragma_database_list]",
    "SELECT * FROM `pragma_database_list`",
    "select * from PRAGMA_DATABASE_LIST",
    "SELECT 1 AS n -- a comment\nUNION ALL SELECT 2 FROM pragma_database_list",
    "select 1 /* x */ ; -- y\n  pragma table_info(items)",
  ]) {
    const out = await runDataset({ database: "demo.db", sql });
    assert.deepEqual(out, { sourceError: { message: "query_refused" } }, JSON.stringify(sql));
    assert.equal(out.items, undefined, JSON.stringify(sql));
  }

  // The host PATH of every database file is what `pragma_database_list` would have disclosed: the refusal
  // answers no rows at all, and nothing in the answer names a path.
  const listed = await runDataset({ database: "demo.db", sql: `SELECT * FROM "pragma_database_list"()` });
  assert.equal(JSON.stringify(listed).includes(DATA), false, "no path came back with the refusal");

  // A PRAGMA where a SELECT belongs is not even parseable, so the checker cannot check it; the statement is
  // refused unchecked (the block's answer is a code word and no rows either way).
  const unparseable = await runDataset({ database: "demo.db", sql: "EXPLAIN QUERY PLAN pragma table_info(items)" });
  assert.ok(["query_refused", "query_failed"].includes(unparseable.sourceError?.message), JSON.stringify(unparseable));
  assert.equal(unparseable.items, undefined);

  // PRAGMA text INSIDE a literal or an identifier is data: each answers its own row.
  assert.deepEqual(await runDataset({ database: "demo.db", sql: "SELECT 'pragma' AS w" }),
    { items: [{ w: "pragma" }] });
  assert.deepEqual(await runDataset({ database: "demo.db", sql: `SELECT 1 AS "pragma"` }),
    { items: [{ pragma: 1 }] });
  assert.deepEqual(await runDataset({ database: "demo.db", sql: "SELECT 2 AS [pragma]" }),
    { items: [{ pragma: 2 }] });
  assert.deepEqual(await runDataset({ database: "demo.db", sql: "SELECT 'it''s pragma' AS w" }),
    { items: [{ w: "it's pragma" }] });

  // And an ordinary read still answers its rows.
  assert.deepEqual(await runDataset({ database: "demo.db", sql: "SELECT name FROM items ORDER BY id" }),
    { items: [{ name: "alpha" }, { name: "beta" }, { name: "gamma" }] });
});

test("ATTACH, DETACH and load_extension are query_refused, and a VIEW over a pragma is too", async () => {
  // A dataset whose view selects from `pragma_database_list`: a view expands at PREPARE, so a check that
  // judged a different file (or that only looked at the statement's text) would never see it.
  const viewPath = makeDataset(join(PROJECT1, "pragma-view.db"));
  const open = new Database(viewPath);
  open.exec("CREATE VIEW v AS SELECT * FROM pragma_database_list");
  open.close();
  // The control: read directly, that view really does disclose the host path of the file.
  const plain = new Database(viewPath, { readonly: true });
  const leaked = plain.prepare("SELECT * FROM v").all();
  plain.close();
  assert.ok(leaked.some((row) => String(row.file).includes(DATA)), "the view would disclose the path if it ran");

  const attempts = [
    ["a view over a pragma", "pragma-view.db", "SELECT * FROM v"],
    ["an attach", "writable.db", "ATTACH DATABASE ':memory:' AS m"],
    ["an attach under EXPLAIN", "writable.db", "EXPLAIN ATTACH DATABASE ':memory:' AS m"],
    ["a detach", "writable.db", "EXPLAIN DETACH m"],
    ["load_extension", "writable.db", "SELECT load_extension('x')"],
    ["load_extension beside a column", "writable.db", "SELECT 1 AS n WHERE load_extension('x') IS NULL"],
  ];
  for (const [label, database, sql] of attempts) {
    const out = await runDataset({ database, sql });
    assert.deepEqual(out, { sourceError: { message: "query_refused" } }, `${label}: ${sql}`);
    assert.equal(out.items, undefined, label);
    // The refusal is a code word: no path, no statement, no engine text comes back with it.
    assert.equal(JSON.stringify(out).includes(DATA), false, `${label}: a path came back`);
  }

  // Nothing ran: the table is unchanged, nothing was attached, and the ordinary read still answers.
  assert.equal(countRows(writablePath), 3, "a refused statement changed nothing");
  assert.deepEqual(await runDataset({ database: "demo.db", sql: "SELECT name FROM items ORDER BY id" }),
    { items: [{ name: "alpha" }, { name: "beta" }, { name: "gamma" }] });
  rmSync(viewPath, { force: true });
});

test("the engine is handed the device+inode of the file the block checked", async () => {
  const seen = [];
  setEngineForTest(async (path, sql, opts) => {
    seen.push({ path, sql, opts });
    return { rows: [], truncated: false };
  });
  try {
    assert.deepEqual(await runDataset({ database: "demo.db", sql: "SELECT 1 AS n" }), { items: [] });
  } finally {
    setEngineForTest(null);
  }
  assert.equal(seen.length, 1);
  const checked = statSync(demoPath);
  assert.equal(seen[0].path, realpathSync(demoPath), "the real path is what the engine is handed");
  assert.deepEqual(seen[0].opts, {
    maxRows: MAX_ITEMS,
    expect: { dev: checked.dev, ino: checked.ino },
    denyPragma: true,
  });
});

test("the query child runs with node:sqlite's ExperimentalWarning silenced", async () => {
  // `denyPragma` makes the query CHILD import `node:sqlite` (the authorizer). Its ExperimentalWarning is
  // noise on that child's stderr, so the fork's argv carries `--disable-warning=ExperimentalWarning` —
  // appended to the flags the child already had — and nothing else is silenced.
  const { CHILD_EXEC_ARGV } = await import("../servers/shared/sqlite-datasets.js");
  assert.ok(CHILD_EXEC_ARGV.includes("--disable-warning=ExperimentalWarning"), "the flag is in the fork argv");
  assert.ok(CHILD_EXEC_ARGV.includes("--max-old-space-size=256"), "beside the heap cap it already had");

  // The parent pipes (and discards) the child's stderr, so this forks the child itself with exactly the
  // flags the parent uses and reads that stderr: a real `denyPragma` query loads node:sqlite, answers its
  // rows, and says nothing.
  const { fork } = await import("node:child_process");
  const childPath = new URL("../servers/shared/sqlite-dataset-child.js", import.meta.url);
  const stderr = [];
  const reply = await new Promise((resolveReply, rejectReply) => {
    const child = fork(childPath.pathname, [], { execArgv: [...CHILD_EXEC_ARGV], stdio: ["ignore", "ignore", "pipe", "ipc"] });
    child.stderr.on("data", (buf) => stderr.push(String(buf)));
    child.once("message", (m) => { child.kill("SIGKILL"); resolveReply(m); });
    child.once("error", rejectReply);
    child.send({ op: "query", path: demoPath, sql: "SELECT name FROM items ORDER BY id", maxRows: 10, maxBytes: 65536, denyPragma: true });
  });
  const noise = stderr.join("");
  assert.equal(reply.ok, true, `the child ran the query (${reply.error || ""})`);
  assert.deepEqual(reply.result.rows, [{ name: "alpha" }, { name: "beta" }, { name: "gamma" }]);
  assert.doesNotMatch(noise, /ExperimentalWarning/, `the child's stderr was clean (${noise})`);
  assert.doesNotMatch(noise, /bad option|not allowed/, `this Node accepted the flag (${noise})`);
});

test("a file swapped between the check and the query is dataset_not_available, with no other database's rows", async () => {
  const { runReadOnlyQueryAsync } = await import("../servers/shared/sqlite-datasets.js");
  const stash = join(root, "demo-stash.db");
  const incoming = join(root, "incoming.db");
  let swappedIn = null;
  // The project's databases folder is writable to anything that can write it: between the block's check
  // and the engine's open, put ANOTHER database at the same path (a plain overwrite of the bytes would
  // keep the inode and defeat the point, so a rename moves a different inode into place).
  setEngineForTest(async (path, sql, opts) => {
    copyFileSync(demoPath, stash);
    copyFileSync(secretPath, incoming);
    renameSync(incoming, demoPath);
    swappedIn = countRows(demoPath);
    return runReadOnlyQueryAsync(path, sql, opts);
  });
  try {
    const out = await runDataset({ database: "demo.db", sql: "SELECT name FROM items ORDER BY id" });
    assert.deepEqual(out, { sourceError: { message: "dataset_not_available" } });
    assert.equal(out.items, undefined, "no row of the swapped-in database came out");
    assert.equal(swappedIn, 1, "the swap really did put project 2's database at that path");
  } finally {
    setEngineForTest(null);
    // Restore project 1's own database for the rest of this file.
    rmSync(demoPath, { force: true });
    renameSync(stash, demoPath);
    assert.equal(countRows(demoPath), 3, "the fixture is restored");
    assert.equal(countRows(secretPath), 1, "project 2's database is untouched");
  }
});

test("a file rewritten IN PLACE between the block's check and the query is judged, never run unchecked", async () => {
  // The finding: an in-place rewrite keeps the device+inode, so the pin the block hands the engine still
  // matches and the pin cannot be what refuses it. What must refuse it is the AUTHORIZER, at prepare, on
  // the one connection that also runs the statement — a view over `pragma_database_list` expands there.
  const { runReadOnlyQueryAsync } = await import("../servers/shared/sqlite-datasets.js");
  const inplace = makeDataset(join(PROJECT1, "inplace.db"));
  const rewritten = join(root, "inplace-new.db");
  const first = new Database(inplace);
  first.exec("CREATE VIEW v AS SELECT 1 AS one");
  first.close();
  const second = new Database(rewritten);
  second.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL)");
  second.exec("CREATE VIEW v AS SELECT * FROM pragma_database_list");
  const insert = second.prepare("INSERT INTO items (name) VALUES (?)");
  for (const name of ["alpha", "beta", "gamma"]) insert.run(name);
  second.close();

  // The control: that rewritten view really does disclose the host path when it runs.
  const raw = new Database(rewritten, { readonly: true });
  const wouldDisclose = JSON.stringify(raw.prepare("SELECT * FROM v").all());
  raw.close();
  assert.ok(wouldDisclose.includes(realpathSync(rewritten)), "the rewritten view would disclose the path if it ran");

  const checked = statSync(inplace);
  writeFileSync(inplace, readFileSync(rewritten));
  assert.equal(statSync(inplace).ino, checked.ino, "the rewrite kept the inode, so the block's pin still matches");

  const out = await runDataset({ database: "inplace.db", sql: "SELECT * FROM v" });
  assert.deepEqual(out, { sourceError: { message: "query_refused" } }, "the authorizer refuses the rewritten view");
  assert.equal(JSON.stringify(out).includes(root), false, "no host path came back");

  // And an ordinary statement in the same (rewritten) file still answers.
  assert.deepEqual(await runDataset({ database: "inplace.db", sql: "SELECT name FROM items ORDER BY id" }),
    { items: [{ name: "alpha" }, { name: "beta" }, { name: "gamma" }] });
  for (const p of [inplace, rewritten]) rmSync(p, { force: true });
});

test("a file rewritten in place between the CHECK and the engine's open is refused, and no path comes back", async () => {
  const { runReadOnlyQueryAsync } = await import("../servers/shared/sqlite-datasets.js");
  const inplace = makeDataset(join(PROJECT1, "inplace-seam.db"));
  const rewritten = join(root, "inplace-seam-new.db");
  const first = new Database(inplace);
  first.exec("CREATE VIEW v AS SELECT 1 AS one");
  first.close();
  const second = new Database(rewritten);
  second.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL)");
  second.exec("CREATE VIEW v AS SELECT * FROM pragma_database_list");
  second.close();
  const checked = statSync(inplace);

  // The seam stands where the block's check ends and the engine starts: same inode, so the pin the block
  // computed still matches, and the engine gets the real one.
  setEngineForTest(async (path, sql, opts) => {
    writeFileSync(path, readFileSync(rewritten));
    return runReadOnlyQueryAsync(path, sql, opts);
  });
  try {
    const out = await runDataset({ database: "inplace-seam.db", sql: "SELECT * FROM v" });
    assert.deepEqual(out, { sourceError: { message: "query_refused" } });
    assert.equal(out.items, undefined, "no row came back from the rewritten view");
    assert.equal(JSON.stringify(out).includes(DATA), false, "no host path came back");
    assert.equal(statSync(inplace).ino, checked.ino, "the rewrite kept the inode, so the pin still matched");
  } finally {
    setEngineForTest(null);
    for (const p of [inplace, rewritten]) rmSync(p, { force: true });
  }
});

test("the block returns the values the engine reports: a big integer, a REAL, a BLOB, NULL and text", async () => {
  const p = join(PROJECT1, "values.db");
  const open = new Database(p);
  open.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL)");
  open.prepare("INSERT INTO items (name) VALUES ('x')").run();
  open.close();

  // The judged engine (`node:sqlite`) is the one that answers a report query now, so its row values must
  // be the ones better-sqlite3 answered before: an INTEGER beyond 2^53 as a rounded number (not a
  // BigInt, not a throw), a BLOB as a Buffer, a REAL as a number, NULL as null, text as a string.
  const out = await runDataset({
    database: "values.db",
    sql: `SELECT 9007199254740993 AS big, 9223372036854775807 AS huge, 3.5 AS real_num,
                 x'00ff10' AS blob, NULL AS empty_value, 'text' AS txt, 7 AS small
            FROM items`,
  });
  assert.equal(out.items.length, 1);
  const [row] = out.items;
  assert.equal(Object.getPrototypeOf(row), Object.prototype, "a plain object");
  assert.equal(row.big, 9007199254740992);
  assert.equal(row.huge, Number(9223372036854775807n));
  assert.equal(row.real_num, 3.5);
  // A BLOB crosses the query child's IPC, which serializes JSON: the bytes arrive as
  // `{type: "Buffer", data: [...]}` — exactly what better-sqlite3's Buffer became before this change.
  assert.deepEqual(row.blob, { type: "Buffer", data: [0, 255, 16] });
  assert.equal(row.empty_value, null);
  assert.equal(row.txt, "text");
  assert.equal(row.small, 7);

  // The same statement straight from the engine (no IPC): the BLOB is a Buffer there, and both paths
  // answer the same rows.
  const { runReadOnlyQuery } = await import("../servers/shared/sqlite-datasets.js");
  const sql = `SELECT 9007199254740993 AS big, 9223372036854775807 AS huge, 3.5 AS real_num,
                      x'00ff10' AS blob, NULL AS empty_value, 'text' AS txt, 7 AS small
                 FROM items`;
  const judged = runReadOnlyQuery(p, sql, { denyPragma: true });
  assert.deepEqual(judged.rows, runReadOnlyQuery(p, sql).rows);
  assert.ok(Buffer.isBuffer(judged.rows[0].blob), "in-process a BLOB is a Buffer");
  rmSync(p, { force: true });
});

test("a checked file that changed under the query is dataset_not_available, not a failed query", () => {
  assert.equal(isDatasetChangedError(new Error("Dataset file changed since it was checked.")), true);
  assert.equal(isDatasetChangedError(new Error("no such table: items")), false);
  assert.equal(isDatasetChangedError(null), false);
});

test("a query the engine cannot run is query_failed, never the engine's own words", async () => {
  for (const sql of ["SELECT * FROM no_such_table", "SELECT 1 +", "VALUES (1) ORDER BY nope"]) {
    const out = await runDataset({ database: "demo.db", sql });
    assert.deepEqual(out, { sourceError: { message: "query_failed" } }, sql);
  }
});

test("a syntax error is query_failed, because the statement is never run when it could not be checked", async () => {
  // A statement the checker's engine cannot PREPARE is refused by the engine as "Statement could not be
  // checked." rather than passed on to the engine without an authorizer, and the block maps that sentence
  // to the generic code word. Same code word as before the check became fail-closed, from a different
  // sentence — and still no rows.
  for (const sql of ["SELECT 1 +", "SELECT * FROM no_such_table", "SELECT 1 FROM"]) {
    const out = await runDataset({ database: "demo.db", sql });
    assert.deepEqual(out, { sourceError: { message: "query_failed" } }, sql);
    assert.equal(out.items, undefined, sql);
  }
  assert.equal(queryFailureCode(new Error("Statement could not be checked.")), "query_failed",
    "the sentence is classified as generic, never as a refusal or passed through");

  // `SELEC 1` is a syntax error too, but it never reaches the checker: `SELEC` is not one of the read
  // keywords this engine admits (`SELECT`, `WITH`, `EXPLAIN`, `PRAGMA`, `VALUES`), so the existing
  // defence-in-depth allowlist refuses it one step earlier and the answer is `query_refused`. Still a
  // refusal, still no rows, and the fail-closed rule is what answers once a statement does reach the check.
  const typo = await runDataset({ database: "demo.db", sql: "SELEC 1" });
  assert.deepEqual(typo, { sourceError: { message: "query_refused" } });
  assert.equal(typo.items, undefined);
});

test("multi-statement input stays query_refused, because the checker passes it and the engine refuses it", async () => {
  // node:sqlite's `prepare` takes the FIRST statement and never looks at the tail, so the PRAGMA pre-check
  // neither denies nor fails on `SELECT 1; DELETE FROM items`; better-sqlite3 then refuses the text for
  // holding more than one statement (`Only one statement per query.`), which the block words as
  // `query_refused`. Nothing runs: the table is unchanged.
  const before = countRows(writablePath);
  for (const sql of [
    "SELECT 1; DELETE FROM items",
    "SELECT 1; SELECT 2",
    "select 1 ; pragma table_info(items)",
  ]) {
    const out = await runDataset({ database: "writable.db", sql });
    assert.deepEqual(out, { sourceError: { message: "query_refused" } }, sql);
    assert.equal(out.items, undefined, sql);
    assert.equal(countRows(writablePath), before, `${sql}: nothing ran`);
  }
});

test("a query that outlives the wall-clock cap is query_timeout", { timeout: 40_000 }, async () => {
  const started = Date.now();
  const out = await runDataset({
    database: "demo.db",
    sql: "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT count(*) FROM c",
  });
  assert.deepEqual(out, { sourceError: { message: "query_timeout" } });
  assert.ok(Date.now() - started < 25_000, "the cap fired instead of hanging");
});

test("the engine's own failure messages are classified, one code word each", () => {
  // The refusals sqlite-datasets.js reports, and the timeout it reports.
  for (const text of [
    "Only read-only queries (SELECT, WITH, EXPLAIN, PRAGMA, VALUES) are allowed.",
    "Only one statement per query.",
    "That statement would change the database; only read-only queries are allowed.",
    "That statement returns no rows.",
    "Statement uses a PRAGMA, which is not allowed here.",
  ]) {
    assert.equal(queryFailureCode(new Error(text)), "query_refused", text);
  }
  assert.equal(queryFailureCode(new Error("Query timed out (10s limit)")), "query_timeout");
  // Anything else — a syntax error, an unknown table, the engine's own busy slot, a stopped process — is
  // generic. A shape the engine refuses on the block's behalf (PRAGMA, its own slot wait) never reaches
  // this mapping.
  for (const text of [
    "no such table: items",
    'near "+": syntax error',
    "Too many dataset queries are running; try again shortly.",
    "query process stopped",
    "dataset file not found",
    // The fail-closed refusal: the checker could not check the statement, so it was never run.
    "Statement could not be checked.",
    "",
  ]) {
    assert.equal(queryFailureCode(new Error(text)), "query_failed", text);
  }
  assert.equal(queryFailureCode(null), "query_failed");
});

test("no statement that changes the database, and none without rows, is ever run", async () => {
  // The engine refuses a non-read while it is PREPARED: the authorizer allows only the actions a read
  // produces, so a write, a DDL statement and a transaction never reach a step; a statement with no
  // result columns (`VACUUM`, `REINDEX`) is refused on its column count, also without being stepped.
  // Either way the block answers its one refusal code word and the fixture is untouched.
  const before = countRows(writablePath);
  const tables = tableNames(writablePath);
  for (const sql of [
    "VACUUM",
    "REINDEX",
    "INSERT INTO items (name) VALUES ('stepped')",
    "CREATE TABLE stepped (y)",
    "BEGIN",
    "SAVEPOINT a",
    "ANALYZE",
    "UPDATE items SET name = 'stepped'",
    "DROP TABLE items",
    "WITH x AS (SELECT 1) INSERT INTO items (name) SELECT 'stepped'",
  ]) {
    const out = await runDataset({ database: "writable.db", sql });
    assert.deepEqual(out, { sourceError: { message: "query_refused" } }, sql);
    assert.equal(out.items, undefined, sql);
  }
  assert.equal(countRows(writablePath), before, "no statement ran: the rows are the ones it started with");
  assert.deepEqual(tableNames(writablePath), tables, "no table was created or dropped");
  // And an ordinary read of the same file still answers.
  assert.deepEqual(await runDataset({ database: "writable.db", sql: "SELECT name FROM items ORDER BY id" }),
    { items: [{ name: "alpha" }, { name: "beta" }, { name: "gamma" }] });
});

/* -------------------------------------------------------------- this block's cap */

test("at most two of this block's queries hold an engine slot at once; a third waits its turn", async () => {
  const started = [];
  const gates = [];
  setEngineForTest(async (path, sql) => {
    started.push(sql);
    await new Promise((resolve) => gates.push(resolve));
    return { rows: [], truncated: false };
  });
  try {
    const runs = ["SELECT 1", "SELECT 2", "SELECT 3"].map((sql) => runDataset({ database: "demo.db", sql }));
    await sleep(100);
    assert.deepEqual(started, ["SELECT 1", "SELECT 2"], "only two run at once");
    assert.equal(gates.length, 2);

    // Finishing one lets the third start, in the order it asked.
    gates.shift()();
    await sleep(100);
    assert.deepEqual(started, ["SELECT 1", "SELECT 2", "SELECT 3"], "the third started after one finished");

    while (gates.length) gates.shift()({ rows: [], truncated: false });
    const outs = await Promise.all(runs);
    for (const out of outs) assert.deepEqual(out, { items: [] });
  } finally {
    setEngineForTest(null);
  }
});

test("a blocked query waits at most 10 s for a slot, then answers query_busy", { timeout: 60_000 }, async () => {
  const gates = [];
  setEngineForTest((path, sql) => new Promise((resolve) => gates.push(resolve)));
  try {
    const first = runDataset({ database: "demo.db", sql: "SELECT 1" });
    const second = runDataset({ database: "demo.db", sql: "SELECT 2" });
    await sleep(100);
    assert.equal(gates.length, 2, "both slots are taken");

    const started = Date.now();
    const out = await runDataset({ database: "demo.db", sql: "SELECT 3" });
    assert.deepEqual(out, { sourceError: { message: "query_busy" } });
    assert.equal(out.items, undefined);
    const waited = Date.now() - started;
    assert.ok(waited >= 9_000, `it waited (${waited}ms)`);
    assert.ok(waited < 20_000, `and not much longer than the cap (${waited}ms)`);

    // The two held queries still answer, and both slots are free again afterwards.
    for (const gate of gates.splice(0)) gate({ rows: [{ n: 1 }], truncated: false });
    assert.deepEqual((await first).items, [{ n: 1 }]);
    assert.deepEqual((await second).items, [{ n: 1 }]);
  } finally {
    setEngineForTest(null);
  }
  assert.deepEqual(await runDataset({ database: "demo.db", sql: "SELECT name FROM items WHERE id = 1" }),
    { items: [{ name: "alpha" }] }, "the real engine runs again");
});

test("a failed query always gives its slot back", async () => {
  setEngineForTest(async () => { throw new Error("boom"); });
  try {
    // Sequentially: a leaked slot would make the third wait for the cap and answer query_busy.
    for (let i = 0; i < 6; i += 1) {
      assert.deepEqual(await runDataset({ database: "demo.db", sql: "SELECT 1" }),
        { sourceError: { message: "query_failed" } }, String(i));
    }
  } finally {
    setEngineForTest(null);
  }
  assert.deepEqual(await runDataset({ database: "demo.db", sql: "SELECT name FROM items WHERE id = 3" }),
    { items: [{ name: "gamma" }] });
});

/* ------------------------------------------------------------------- the row cap */

test("more than MAX_ITEMS rows are capped and warned", async () => {
  assert.equal(MAX_ITEMS, 5000);
  const out = await runDataset({
    database: "demo.db",
    sql: "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 20000) SELECT x FROM c",
  });
  assert.equal(out.items.length, 5000);
  assert.deepEqual(out.items[0], { x: 1 });
  assert.deepEqual(out.items[4999], { x: 5000 });
  assert.deepEqual(out.warnings, [{ message: "dataset_rows_truncated" }]);

  // Exactly at the cap is not truncated: no warning.
  const exact = await runDataset({
    database: "demo.db",
    sql: "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 5000) SELECT x FROM c",
  });
  assert.equal(exact.items.length, 5000);
  assert.equal(exact.warnings, undefined);
});

/* -------------------------------------------------------------------- registry */

test("the registry carries dataset as a source-bearing source", () => {
  assert.equal(BLOCKS.dataset.kind, "source");
  assert.equal(BLOCKS.dataset.sourceBearing, true);
  assert.equal(BLOCKS.dataset.type, "dataset");
  assert.equal(BLOCKS.dataset.run, datasetBlock.run);
  assert.equal(BLOCKS.dataset.validate, datasetBlock.validate);
  assert.deepEqual(blockRegistry.dataset, { sourceBearing: true, kind: "source" });

  // It sits beside the other sources and changes none of their flags.
  assert.equal(BLOCKS.workspace_file.sourceBearing, true);
  assert.equal(BLOCKS.rss.kind, "source");
  assert.equal(BLOCKS.filter.sourceBearing, false);
  assert.equal(Object.isFrozen(datasetBlock), true);
  assert.equal(datasetBlock.type, "dataset");
});