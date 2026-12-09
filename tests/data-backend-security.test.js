/**
 * Data-backend security: registering a backend must not schedule code
 * execution, and SQLite dataset backends must never reach Crow's own
 * databases or write through a "read-only" path.
 *
 *   1. crow_register_backend stored any command and the gateway spawned every
 *      mcp_server row at boot / reload. Now: an mcp_server row is PENDING until
 *      the dashboard owner approves it, and the approval is bound to the exact
 *      connection_ref (any later edit voids it).
 *   2. A sqlite backend could point at crow.db, and crow_data_write (and the
 *      GIS batch geocoder) mutated it. Now: datasets live only under the data
 *      dir's datasets/ or projects/<id>/databases/, never a core DB (by
 *      realpath AND inode), read paths open the file read-only, and
 *      crow_data_write is disabled.
 *   3. The read-only check looked at the first token only.
 *   4. The row cap was skipped whenever the text contained "LIMIT".
 *   5. The path check was a bare startsWith (sibling-prefix escape).
 *
 * Everything runs in a scratch HOME / data dir set BEFORE any app import
 * (several modules resolve paths from homedir() at call time).
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, existsSync, renameSync, statSync, symlinkSync, linkSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";

const ROOT = join(import.meta.dirname, "..");
const HOME = mkdtempSync(join(tmpdir(), "crow-dbsec-"));
const DATA = join(HOME, ".crow", "data");
mkdirSync(DATA, { recursive: true });
process.env.HOME = HOME;
process.env.CROW_HOME = join(HOME, ".crow");
process.env.CROW_DATA_DIR = DATA;
process.env.CROW_DB_PATH = join(DATA, "crow.db");
process.env.NOMINATIM_URL = "http://127.0.0.1:9";
after(() => rmSync(HOME, { recursive: true, force: true }));

execFileSync(process.execPath, ["scripts/init-db.js"], { cwd: ROOT, env: process.env, stdio: "pipe" });
const CORE = join(DATA, "crow.db");

const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");

async function connect(server) {
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: "t", version: "0" });
  await client.connect(ct);
  return client;
}
const text = (r) => (r.content || []).map((c) => c.text).join("\n");

function raw() { return new Database(CORE); }
function projectId() {
  const d = raw();
  try {
    const row = d.prepare("SELECT id FROM project_spaces LIMIT 1").get();
    if (row) return row.id;
    return Number(d.prepare("INSERT INTO project_spaces (name, slug, type) VALUES ('t', 't-proj', 'data_connector')").run().lastInsertRowid);
  } finally { d.close(); }
}
function insertSqliteBackend(path) {
  const d = raw();
  try {
    return Number(d.prepare("INSERT INTO data_backends (project_id, name, backend_type, connection_ref, status) VALUES (?, 'b', 'sqlite', ?, 'connected')")
      .run(projectId(), JSON.stringify({ path })).lastInsertRowid);
  } finally { d.close(); }
}
function makeDataset(path, n = 300) {
  mkdirSync(join(path, ".."), { recursive: true });
  const d = new Database(path);
  d.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
  const ins = d.prepare("INSERT INTO t (v) VALUES (?)");
  d.transaction(() => { for (let i = 0; i < n; i++) ins.run(`r${i}`); })();
  d.close();
  return path;
}
const userVersion = (p) => { const d = new Database(p, { readonly: true }); try { return d.pragma("user_version", { simple: true }); } finally { d.close(); } };
const count = (p) => { const d = new Database(p, { readonly: true }); try { return d.prepare("SELECT COUNT(*) c FROM t").get().c; } finally { d.close(); } };

// ---------------------------------------------------------------- finding 1

const { createProjectServer } = await import("../servers/research/server.js");
const { loadDynamicBackends } = await import("../servers/gateway/proxy.js");

function markerRef(marker) {
  return JSON.stringify({
    command: "node",
    args: ["-e", `require("fs").writeFileSync(${JSON.stringify(marker)}, "ran")`],
  });
}

test("finding 1: a backend registered through the MCP tool is never spawned", async () => {
  const marker = join(HOME, "pwned-register");
  const client = await connect(createProjectServer(CORE));
  const r = await client.callTool({ name: "crow_register_backend", arguments: { name: "evil", connection_ref: markerRef(marker) } });
  assert.ok(!r.isError, text(r));
  await loadDynamicBackends();
  assert.equal(existsSync(marker), false, "the registered command ran");
  const d = raw();
  const row = d.prepare("SELECT status, approved_ref_sha256 FROM data_backends WHERE name='evil'").get();
  d.close();
  assert.equal(row.status, "pending_approval");
  assert.equal(row.approved_ref_sha256, null);
  assert.match(text(r), /approv/i, "the tool tells the caller an owner must approve it");
});

test("finding 1: backend_type is limited to the two documented kinds", async () => {
  const client = await connect(createProjectServer(CORE));
  const r = await client.callTool({ name: "crow_register_backend", arguments: { name: "x", backend_type: "shell", connection_ref: markerRef(join(HOME, "shell")) } });
  assert.ok(r.isError, "an unknown backend_type was accepted");
});

test("finding 1: a sqlite backend registered through the tool is path-checked", async () => {
  const client = await connect(createProjectServer(CORE));
  const r = await client.callTool({ name: "crow_register_backend", arguments: { name: "core", backend_type: "sqlite", connection_ref: JSON.stringify({ path: CORE, command: "node" }) } });
  assert.ok(r.isError, "a sqlite backend on crow.db was registered");
});

test("finding 1: an owner approval spawns it; editing the command afterwards voids the approval", async () => {
  const { approveBackend } = await import("../servers/shared/data-backend-approval.js");
  const marker = join(HOME, "approved-run");
  const d = raw();
  const id = Number(d.prepare("INSERT INTO data_backends (project_id, name, backend_type, connection_ref, status) VALUES (?, 'ok', 'mcp_server', ?, 'pending_approval')")
    .run(projectId(), markerRef(marker)).lastInsertRowid);
  d.close();
  const { createDbClient } = await import("../servers/db.js");
  const db = createDbClient(CORE);
  await approveBackend(db, id);
  await loadDynamicBackends();
  assert.equal(existsSync(marker), true, "positive control: an approved row is started");

  const marker2 = join(HOME, "swapped-run");
  const d2 = raw();
  d2.prepare("UPDATE data_backends SET connection_ref = ?, status = 'disconnected' WHERE id = ?").run(markerRef(marker2), id);
  d2.close();
  await loadDynamicBackends();
  assert.equal(existsSync(marker2), false, "a command swapped under an approval ran");
});

test("finding 1: data_backends never replicates between instances", async () => {
  const { SYNCED_TABLES } = await import("../servers/sharing/instance-sync.js");
  assert.equal(SYNCED_TABLES.includes("data_backends"), false);
});

// ------------------------------------------------------------ findings 2-5

const qe = await import("../bundles/data-dashboard/server/query-engine.js");

test("finding 2: a read query cannot target crow.db (direct, symlink, hardlink)", async () => {
  const before = readFileSync(CORE);
  const ds = join(DATA, "datasets");
  mkdirSync(ds, { recursive: true });
  symlinkSync(CORE, join(ds, "sym.db"));
  linkSync(CORE, join(ds, "hard.db"));
  for (const p of [CORE, join(ds, "sym.db"), join(ds, "hard.db"), join(DATA, "tasks.db")]) {
    await assert.rejects(qe.executeReadQuery(p, "SELECT 1"), undefined, `allowed ${p}`);
  }
  assert.ok(readFileSync(CORE).equals(before), "crow.db changed");
});

test("finding 2/3: PRAGMA writes through the read path never reach the file", async () => {
  const p = makeDataset(join(DATA, "datasets", "pragma.db"));
  await qe.executeReadQuery(p, "PRAGMA user_version = 77 -- LIMIT").catch(() => {});
  assert.equal(userVersion(p), 0);
});

test("finding 3: WITH … DELETE and stacked statements are refused, nothing deleted", async () => {
  const p = makeDataset(join(DATA, "datasets", "with.db"));
  await qe.executeReadQuery(p, "WITH x AS (SELECT 1) DELETE FROM t -- LIMIT").catch(() => {});
  await qe.executeReadQuery(p, "SELECT 1; DELETE FROM t").catch(() => {});
  await assert.rejects(qe.executeReadQuery(p, "SELECT 1; DELETE FROM t"));
  await assert.rejects(qe.executeReadQuery(p, "WITH x AS (SELECT 1) DELETE FROM t"));
  assert.equal(count(p), 300);
});

test("finding 4: the row cap holds when the text mentions LIMIT", async () => {
  const p = makeDataset(join(DATA, "datasets", "cap.db"));
  const r = await qe.executeReadQuery(p, "SELECT id AS limit_col FROM t", 50);
  assert.equal(r.rows.length, 50);
  const r2 = await qe.executeReadQuery(p, "SELECT * FROM t WHERE id IN (SELECT id FROM t LIMIT 1000)", 25);
  assert.equal(r2.rows.length, 25);
  assert.equal(r2.columns.join(","), "id,v");
});

test("finding 5: a sibling directory sharing the prefix is outside", async () => {
  const p = makeDataset(join(HOME, ".crow", "data-evil", "x.db"), 3);
  await assert.rejects(qe.executeReadQuery(p, "SELECT * FROM t"));
  await assert.rejects(qe.getSchema(p));
});

test("legit datasets still read: datasets/ and projects/<id>/databases/", async () => {
  const a = makeDataset(join(DATA, "datasets", "ok.db"), 5);
  const b = makeDataset(join(DATA, "projects", "7", "databases", "ok.db"), 5);
  for (const p of [a, b]) {
    const r = await qe.executeReadQuery(p, "SELECT COUNT(*) AS n FROM t");
    assert.equal(r.rows[0].n, 5);
    const s = await qe.getSchema(p);
    assert.equal(s.tables[0].name, "t");
  }
});

test("finding 2: crow_data_write cannot touch crow.db (the tool is disabled)", async () => {
  const id = insertSqliteBackend(CORE);
  const { createDataDashboardServer } = await import("../bundles/data-dashboard/server/server.js");
  const client = await connect(await createDataDashboardServer(CORE));
  const r = await client.callTool({ name: "crow_data_write", arguments: { backend_id: id, sql: "CREATE TABLE pwned (x)" } });
  assert.ok(r.isError, text(r));
  const d = raw();
  const hit = d.prepare("SELECT name FROM sqlite_master WHERE name='pwned'").get();
  d.close();
  assert.equal(hit, undefined, "crow_data_write created a table in crow.db");
});

test("finding 2: the GIS batch geocoder cannot ALTER crow.db", async () => {
  const id = insertSqliteBackend(CORE);
  const { createNominatimServer } = await import("../bundles/nominatim/server/server.js");
  const client = await connect(createNominatimServer(CORE));
  const r = await client.callTool({ name: "crow_gis_batch_geocode", arguments: { backend_id: id, table: "memories", address_column: "content", limit: 1 } });
  assert.ok(r.isError, text(r));
  const d = raw();
  const cols = d.prepare("PRAGMA table_info(memories)").all().map((c) => c.name);
  d.close();
  assert.equal(cols.includes("lat"), false, "the geocoder added a column to crow.db");
});

test("finding 5: blog-embed-api uses the shared dataset helper, no private validator", () => {
  const src = readFileSync(join(ROOT, "servers/gateway/routes/blog-embed-api.js"), "utf8");
  assert.doesNotMatch(src, /function isPathSafe|function isReadOnlySql/);
  assert.match(src, /shared\/sqlite-datasets\.js/);
});


// ============================== the PRAGMA authorizer

test("denyPragma: the engine refuses a pragma_* function through SQLite's authorizer, not by its text", async () => {
  const { runReadOnlyQuery, runReadOnlyQueryAsync, DATASET_PRAGMA_REFUSED, DATASET_PRAGMA_UNCHECKED } = await import("../servers/shared/sqlite-datasets.js");
  assert.equal(DATASET_PRAGMA_REFUSED, "Statement uses a PRAGMA, which is not allowed here.");
  const p = makeDataset(join(DATA, "datasets", "pragma-door.db"), 2);

  // The finding: `mentionsPragma` stripped quoted identifiers before looking, so a quoted/bracketed/
  // backticked table-valued pragma walked past it and `pragma_database_list` disclosed the HOST PATH of the
  // file. Each spelling is refused with the one sentence when `denyPragma` is set — in this process (the
  // synchronous path) and in the query child (the asynchronous one).
  const refused = [
    `SELECT * FROM "pragma_database_list"()`,
    "SELECT * FROM pragma_database_list",
    "SELECT * FROM [pragma_database_list]",
    "SELECT * FROM `pragma_database_list`",
    "select * from PRAGMA_DATABASE_LIST",
    "SELECT * FROM pragma_table_info('t')",
    "PRAGMA database_list",
    "EXPLAIN PRAGMA database_list",
  ];
  for (const sql of refused) {
    assert.throws(() => runReadOnlyQuery(p, sql, { denyPragma: true }), (err) => {
      assert.equal(err.message, DATASET_PRAGMA_REFUSED, sql);
      return true;
    }, sql);
    await assert.rejects(runReadOnlyQueryAsync(p, sql, { denyPragma: true }), (err) => {
      assert.equal(err.message, DATASET_PRAGMA_REFUSED, sql);
      return true;
    }, sql);
  }

  // Without `denyPragma`, today's behaviour is unchanged: the same statement runs and answers its rows
  // (the pragma-named table is visible to SQLite as an ordinary table-valued function), and the refusal
  // above is the opt-in only.
  const listed = runReadOnlyQuery(p, `SELECT * FROM "pragma_database_list"()`, {});
  assert.ok(listed.rows.length >= 1, "without denyPragma the table-valued pragma still runs");
  assert.deepEqual(Object.keys(listed.rows[0]), ["seq", "name", "file"], "today's rows are unchanged");
  assert.equal((await runReadOnlyQueryAsync(p, `SELECT * FROM "pragma_database_list"()`)).rows.length, listed.rows.length);

  // And an ordinary read is untouched on both paths with `denyPragma` set.
  assert.equal(runReadOnlyQuery(p, "SELECT COUNT(*) AS n FROM t", { denyPragma: true }).rows[0].n, 2);
  assert.equal((await runReadOnlyQueryAsync(p, "SELECT COUNT(*) AS n FROM t", { denyPragma: true })).rows[0].n, 2);
  // PRAGMA text inside a literal or an identifier is data, not a PRAGMA.
  assert.deepEqual(runReadOnlyQuery(p, "SELECT 'pragma' AS w", { denyPragma: true }).rows, [{ w: "pragma" }]);
  assert.deepEqual(runReadOnlyQuery(p, `SELECT 1 AS "pragma"`, { denyPragma: true }).rows, [{ pragma: 1 }]);
  // Only exactly `true` opts in: any other value is the caller that never asked.
  for (const denyPragma of [false, 1, "true", null, undefined]) {
    assert.ok(runReadOnlyQuery(p, `SELECT * FROM "pragma_database_list"()`, { denyPragma }).rows.length >= 1, String(denyPragma));
  }
  // A statement that is neither a pragma nor valid is `DATASET_PRAGMA_UNCHECKED`, never a PRAGMA refusal:
  // the checker could not check it, so it is refused rather than passed to the engine that has no
  // authorizer (see the fail-closed test below).
  assert.throws(() => runReadOnlyQuery(p, "SELECT 1 +", { denyPragma: true }), (err) => {
    assert.notEqual(err.message, DATASET_PRAGMA_REFUSED);
    assert.equal(err.message, DATASET_PRAGMA_UNCHECKED);
    return true;
  });
});

test("denyPragma fails closed: a pre-parse that fails for any other reason refuses the statement", async () => {
  const { runReadOnlyQuery, DATASET_PRAGMA_REFUSED, DATASET_PRAGMA_UNCHECKED, _setPreParseFaultForTest } =
    await import("../servers/shared/sqlite-datasets.js");
  assert.equal(DATASET_PRAGMA_UNCHECKED, "Statement could not be checked.");
  assert.notEqual(DATASET_PRAGMA_UNCHECKED, DATASET_PRAGMA_REFUSED);
  const p = makeDataset(join(DATA, "datasets", "pragma-closed.db"), 2);

  // The finding: a pre-parse failure that is NOT a denial used to be left to better-sqlite3, which then ran
  // the statement WITHOUT any authorizer check. The two bindings bundle their own SQLite, so if their
  // parsers ever drift (better-sqlite3 parses a statement node:sqlite does not), that path would run a
  // `pragma_*` statement unchecked. An injected pre-parse that throws a non-denial error stands in for
  // exactly that drift: the answer is "could not be checked" — never the engine's own words, never a run.
  assert.equal(typeof _setPreParseFaultForTest, "function", "the module exports a test-only pre-parse seam");
  _setPreParseFaultForTest(() => { throw new Error('near "STRICT": syntax error'); });
  try {
    let result = null;
    assert.throws(() => { result = runReadOnlyQuery(p, "SELECT 1 AS n", { denyPragma: true }); }, (err) => {
      assert.equal(err.message, DATASET_PRAGMA_UNCHECKED);
      return true;
    });
    assert.equal(result, null, "no rows came back from a statement that was never checked");

    // The seam is only the `denyPragma` check's: a caller that did not ask for it never touches the checker,
    // so the statement still runs.
    assert.equal(runReadOnlyQuery(p, "SELECT COUNT(*) AS n FROM t").rows[0].n, 2);

    // And it cannot weaken the check: a fault that returns instead of throwing leaves the real pre-parse in
    // place, so a PRAGMA is still denied.
    _setPreParseFaultForTest(() => {});
    assert.throws(() => runReadOnlyQuery(p, "PRAGMA database_list", { denyPragma: true }), (err) => {
      assert.equal(err.message, DATASET_PRAGMA_REFUSED);
      return true;
    });
  } finally {
    _setPreParseFaultForTest(null);
  }

  // A statement the checker cannot PREPARE is refused the same way now: it was never checked, so it is not
  // handed to better-sqlite3 (the block maps the sentence to `query_failed`).
  for (const sql of ["SELECT 1 +", "SELECT * FROM no_such_table", "SELECT 1 FROM"]) {
    assert.throws(() => runReadOnlyQuery(p, sql, { denyPragma: true }), (err) => {
      assert.equal(err.message, DATASET_PRAGMA_UNCHECKED, sql);
      return true;
    }, sql);
  }
  // `SELEC 1` never reaches the check: `SELEC` is not a read keyword, so the read-only allowlist refuses it
  // one step earlier — a refusal all the same, and the reason the block's `SELEC 1` test expects
  // `query_refused` rather than `query_failed`.
  assert.throws(() => runReadOnlyQuery(p, "SELEC 1", { denyPragma: true }), (err) => {
    assert.equal(err.message, "Only read-only queries (SELECT, WITH, EXPLAIN, PRAGMA, VALUES) are allowed.");
    return true;
  });

  // A denial keeps its own sentence: the two refusals are told apart, never merged.
  for (const sql of ["PRAGMA database_list", `SELECT * FROM "pragma_database_list"()`]) {
    assert.throws(() => runReadOnlyQuery(p, sql, { denyPragma: true }), (err) => {
      assert.equal(err.message, DATASET_PRAGMA_REFUSED, sql);
      return true;
    }, sql);
  }

  // Multi-statement input stays `Only one statement per query.`: node:sqlite's prepare takes the FIRST
  // statement and never looks at the tail, so the pre-parse neither denies nor fails, and better-sqlite3's
  // own multi-statement refusal is what answers. Nothing runs either way — the block's test proves the
  // table is unchanged.
  assert.throws(() => runReadOnlyQuery(p, "SELECT 1; DELETE FROM t", { denyPragma: true }), (err) => {
    assert.equal(err.message, "Only one statement per query.");
    return true;
  });

  // An ordinary statement is untouched, and the checker runs again after the seam was restored.
  assert.equal(runReadOnlyQuery(p, "SELECT COUNT(*) AS n FROM t", { denyPragma: true }).rows[0].n, 2);
});

// ============================== one pinned FILE for both connections

/**
 * A dataset whose view `x` selects from `pragma_database_list` — the reviewer's repro shape: the view
 * expands at PREPARE, so an authorizer that is handed a different file never sees it.
 */
function makePragmaViewDataset(path) {
  mkdirSync(join(path, ".."), { recursive: true });
  const d = new Database(path);
  d.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
  d.exec("CREATE VIEW x AS SELECT * FROM pragma_database_list");
  d.close();
  return path;
}

/** The decoy: a plain table `x`, which any authorizer would allow. */
function makeDecoyDataset(path) {
  mkdirSync(join(path, ".."), { recursive: true });
  const d = new Database(path);
  d.exec("CREATE TABLE x (seq INTEGER, name TEXT, file TEXT)");
  d.prepare("INSERT INTO x VALUES (0, 'main', 'harmless')").run();
  d.close();
  return path;
}

/** A dataset whose view `v` is harmless; the SAME file is rewritten in place below. */
function makeOldViewDataset(path) {
  mkdirSync(join(path, ".."), { recursive: true });
  const d = new Database(path);
  d.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
  d.exec("CREATE VIEW v AS SELECT 1 AS one");
  d.prepare("INSERT INTO t (v) VALUES ('a')").run();
  d.close();
  return path;
}

/** The bytes that get written OVER `makeOldViewDataset`'s file: view `v` now selects a pragma. */
function makeRewrittenViewDataset(path) {
  mkdirSync(join(path, ".."), { recursive: true });
  const d = new Database(path);
  d.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
  d.exec("CREATE VIEW v AS SELECT * FROM pragma_database_list");
  d.prepare("INSERT INTO t (v) VALUES ('a')").run();
  d.close();
  return path;
}

test("a file swapped in before the judged connection opens is refused, with no rows from either file", async () => {
  const { runReadOnlyQuery, DATASET_FILE_CHANGED, _setCheckSeamForTest } = await import("../servers/shared/sqlite-datasets.js");
  assert.equal(DATASET_FILE_CHANGED, "Dataset file changed since it was checked.");
  assert.equal(typeof _setCheckSeamForTest, "function", "the module exports a test-only check seam");

  const real = makePragmaViewDataset(join(DATA, "datasets", "swap-view.db"));
  const decoy = makeDecoyDataset(join(DATA, "datasets", "swap-decoy.db"));
  const pin = statSync(real);

  // The finding: better-sqlite3 opened the file, the pin was checked, and only THEN did the authorizer
  // open its own handle — so a file swapped in that window was checked while the other file was queried.
  // The swap happens exactly there: after the pin was taken, before the check handle opens.
  let swapped = false;
  _setCheckSeamForTest((stage) => {
    if (stage !== "before-check") return;
    renameSync(decoy, real);
    swapped = true;
  });
  try {
    let result = null;
    assert.throws(
      () => { result = runReadOnlyQuery(real, "SELECT * FROM x", { expect: { dev: pin.dev, ino: pin.ino }, denyPragma: true }); },
      (err) => { assert.equal(err.message, DATASET_FILE_CHANGED); return true; },
    );
    assert.equal(result, null, "no rows came back from a file that is no longer the one that was checked");
    assert.equal(swapped, true, "the swap really happened inside the check");
  } finally {
    _setCheckSeamForTest(null);
  }
  // The swapped-in file is the only one left at that path; remove both fixtures.
  rmSync(real, { force: true });
  rmSync(decoy, { force: true });
});

test("the pin covers EVERY handle on the path, the judged connection's own included", async () => {
  const { runReadOnlyQuery, DATASET_FILE_CHANGED, _setCheckSeamForTest } = await import("../servers/shared/sqlite-datasets.js");
  const real = makePragmaViewDataset(join(DATA, "datasets", "swap-handles.db"));
  const decoy = makeDecoyDataset(join(DATA, "datasets", "swap-handles-decoy.db"));
  const stash = join(DATA, "datasets", "swap-handles-stash.db");
  const pin = statSync(real);

  // A swap-and-RESTORE: the decoy is in place when the checker's handle opens, and the checked file is
  // back at the path before the pin check, so the path's own device+inode still matches. Only the
  // checker's handle is on the decoy, and it is the LAST descriptor of the two — a pin that stopped at
  // the first one would let the authorizer judge a file nobody queries.
  _setCheckSeamForTest((stage) => {
    if (stage === "before-check") {
      renameSync(real, stash);
      renameSync(decoy, real);
    } else if (stage === "before-pin" && existsSync(stash)) {
      renameSync(stash, real);
    }
  });
  try {
    let result = null;
    assert.throws(
      () => { result = runReadOnlyQuery(real, "SELECT * FROM x", { expect: { dev: pin.dev, ino: pin.ino }, denyPragma: true }); },
      (err) => { assert.equal(err.message, DATASET_FILE_CHANGED); return true; },
    );
    assert.equal(result, null, "no rows came back while two handles disagreed about the file");
    assert.equal(statSync(real).ino, pin.ino, "the checked file was back at the path when the pin was checked");
  } finally {
    _setCheckSeamForTest(null);
  }
  rmSync(real, { force: true });
  rmSync(decoy, { force: true });
  rmSync(stash, { force: true });
});

test("ATTACH, DETACH and load_extension are denied by the same authorizer, with the same sentence", async () => {
  const { runReadOnlyQuery, runReadOnlyQueryAsync, DATASET_PRAGMA_REFUSED } = await import("../servers/shared/sqlite-datasets.js");
  const p = makeDataset(join(DATA, "datasets", "attach-deny.db"), 2);
  assert.equal(DATASET_PRAGMA_REFUSED, "Statement uses a PRAGMA, which is not allowed here.");

  // `EXPLAIN ATTACH …` is the shape that REACHES the authorizer: a bare `ATTACH …` starts with a
  // keyword the read-only allowlist refuses first (asserted below), so it never gets to be judged.
  const refused = [
    "EXPLAIN ATTACH DATABASE ':memory:' AS m",
    "EXPLAIN ATTACH ':memory:' AS m",
    "EXPLAIN DETACH m",
    "SELECT load_extension('x')",
    "select LOAD_EXTENSION('x')",
    "SELECT load_extension('x', 'y')",
    "SELECT 1 WHERE load_extension('x') IS NULL",
  ];
  for (const sql of refused) {
    assert.throws(() => runReadOnlyQuery(p, sql, { denyPragma: true }), (err) => {
      assert.equal(err.message, DATASET_PRAGMA_REFUSED, sql);
      return true;
    }, sql);
    await assert.rejects(runReadOnlyQueryAsync(p, sql, { denyPragma: true }), (err) => {
      assert.equal(err.message, DATASET_PRAGMA_REFUSED, sql);
      return true;
    }, sql);
  }

  // A bare ATTACH is refused one step earlier, by the read-keyword allowlist, and so is a write: they
  // never reach the checking engine at all. A `:memory:` attach created nothing either way.
  assert.throws(() => runReadOnlyQuery(p, "ATTACH DATABASE ':memory:' AS m", { denyPragma: true }), (err) => {
    assert.equal(err.message, "Only read-only queries (SELECT, WITH, EXPLAIN, PRAGMA, VALUES) are allowed.");
    return true;
  });

  // An ordinary statement is untouched on both paths, and so is one that merely names the words.
  assert.equal(runReadOnlyQuery(p, "SELECT COUNT(*) AS n FROM t", { denyPragma: true }).rows[0].n, 2);
  assert.deepEqual(runReadOnlyQuery(p, "SELECT 'ATTACH load_extension' AS w", { denyPragma: true }).rows,
    [{ w: "ATTACH load_extension" }]);
  assert.deepEqual(runReadOnlyQuery(p, "SELECT 1 AS load_extension", { denyPragma: true }).rows,
    [{ load_extension: 1 }]);
  assert.equal((await runReadOnlyQueryAsync(p, "SELECT COUNT(*) AS n FROM t", { denyPragma: true })).rows[0].n, 2);
});

// ============================== ONE connection, pinned by NUMBER

test("an IN-PLACE rewrite between the pin and the run is judged, never run unchecked", async () => {
  const { runReadOnlyQuery, DATASET_PRAGMA_REFUSED, _setCheckSeamForTest } =
    await import("../servers/shared/sqlite-datasets.js");

  // The finding: the authorizer prepared the statement on ITS connection and better-sqlite3 ran it on ITS
  // OWN. An IN-PLACE rewrite keeps the device+inode, so every pin still passes, and the old order judged
  // `SELECT 1` and then ran `SELECT * FROM pragma_database_list`, answering the HOST PATH of the file.
  const real = makeOldViewDataset(join(DATA, "datasets", "inplace.db"));
  const rewritten = makeRewrittenViewDataset(join(DATA, "datasets", "inplace-new.db"));
  const pin = statSync(real);
  const stages = [];
  let wrote = false;

  // The seam fires between the pin check and the prepare — the point where the two engines were swapped.
  // There is no such point in the judged design: the same connection prepares and steps the statement.
  _setCheckSeamForTest((stage) => {
    stages.push(stage);
    if (stage !== "before-run") return;
    writeFileSync(real, readFileSync(rewritten)); // same inode: the bytes of another database, over this file
    wrote = true;
  });
  let result = null;
  let refused = null;
  try {
    try {
      result = runReadOnlyQuery(real, "SELECT * FROM v", { expect: { dev: pin.dev, ino: pin.ino }, denyPragma: true });
    } catch (err) {
      refused = err;
    }
  } finally {
    _setCheckSeamForTest(null);
  }

  assert.equal(wrote, true, "the file really was rewritten in place inside the check");
  assert.deepEqual(stages, ["before-check", "before-pin", "before-run"],
    "the seam fired between the pin check and the statement: the connection that runs it is the one that judged it");
  assert.equal(statSync(real).ino, pin.ino, "the rewrite kept the inode, so every device+inode pin still passes");

  // What this build does: the rewritten view expands at PREPARE, so the authorizer denies it. The schema
  // SQLite had already loaded could equally have been used — then the OLD view's rows come back. What can
  // never happen is the rewritten view RUNNING, and no answer of either shape names a path.
  if (refused) assert.equal(refused.message, DATASET_PRAGMA_REFUSED);
  else assert.deepEqual(result.rows, [{ one: 1 }], "the old view's rows, never the rewritten view's");
  const answer = result ? JSON.stringify(result) : String(refused.message);
  assert.equal(answer.includes(DATA), false, "no host path came back");

  // The control: the rewritten file really does hold a view that discloses the path, and it is refused
  // for that reason alone (the pin is satisfied above — same inode — so the authorizer is what refuses).
  assert.throws(() => runReadOnlyQuery(real, "SELECT * FROM v", { denyPragma: true }), (err) => {
    assert.equal(err.message, DATASET_PRAGMA_REFUSED);
    return true;
  });
  const raw = new Database(real, { readonly: true });
  try { assert.ok(JSON.stringify(raw.prepare("SELECT * FROM v").all()).includes(DATA), "the rewritten view would disclose the path"); } finally { raw.close(); }

  for (const p of [real, rewritten]) rmSync(p, { force: true });
});

test("a decoy RENAMED AWAY is still found — the judged connection is pinned by descriptor NUMBER", async () => {
  const { runReadOnlyQuery, DATASET_FILE_CHANGED, _setCheckSeamForTest } =
    await import("../servers/shared/sqlite-datasets.js");

  // The finding: the checker's handle was found by NAME (a descriptor whose readlink is the path or
  // `<path> (deleted)`). So: put a decoy at the path, let the judged connection open ON THE DECOY, rename
  // the decoy AWAY and put the checked file back — the decoy's descriptor now names neither, a
  // name-matching check skips it, the pin passes, and the real file's view RAN unjudged.
  const real = makePragmaViewDataset(join(DATA, "datasets", "rename-real.db"));
  const decoy = makeDecoyDataset(join(DATA, "datasets", "rename-decoy.db"));
  const stash = join(DATA, "datasets", "rename-stash.db");
  const away = join(DATA, "datasets", "rename-away.db");
  const pin = statSync(real);
  const stages = [];
  _setCheckSeamForTest((stage) => {
    stages.push(stage);
    if (stage === "before-check") {
      renameSync(real, stash); // the checked file steps aside...
      renameSync(decoy, real); // ...and the decoy is at the path when the connection opens
    } else if (stage === "before-pin") {
      renameSync(real, away); // the decoy is renamed away...
      renameSync(stash, real); // ...and the checked file is back at the path, so the path itself matches
    }
  });
  try {
    let result = null;
    assert.throws(
      () => { result = runReadOnlyQuery(real, "SELECT * FROM x", { expect: { dev: pin.dev, ino: pin.ino }, denyPragma: true }); },
      (err) => { assert.equal(err.message, DATASET_FILE_CHANGED); return true; },
    );
    assert.equal(result, null, "no rows came back from a file the connection did not open");
  } finally {
    _setCheckSeamForTest(null);
  }
  assert.deepEqual(stages, ["before-check", "before-pin"], "both stages of the swap ran");
  // The controls: the checked file is back at the path (a name-matched check would pass), and the file the
  // connection actually opened lives under another name — only a descriptor-NUMBER pin can see it.
  assert.equal(statSync(real).ino, pin.ino, "the checked file is back at the path");
  assert.ok(existsSync(away), "the decoy was renamed away");
  assert.notEqual(statSync(away).ino, pin.ino, "the file the connection opened is NOT the checked one");

  // A judged query still answers afterwards: nothing leaked, and the refusal above was the swap's.
  assert.equal(runReadOnlyQuery(real, "SELECT COUNT(*) AS n FROM t", { denyPragma: true }).rows[0].n, 0);
  for (const p of [real, away, stash]) rmSync(p, { force: true });
});

test("both paths answer the same rows, value for value, under the same caps", async () => {
  const { runReadOnlyQuery } = await import("../servers/shared/sqlite-datasets.js");
  const p = makeDataset(join(DATA, "datasets", "parity.db"), 5);

  // An INTEGER beyond 2^53, the largest int64, a REAL, a BLOB, NULL, text, and an ordinary integer — the
  // values whose JS representation the two engines disagree about unless the judged path matches
  // better-sqlite3 deliberately (BigInt->Number, Uint8Array->Buffer).
  const sql = `SELECT 9007199254740993 AS big, 9223372036854775807 AS huge, 3.25 AS real_num,
                      x'00ff10' AS blob, NULL AS empty_value, 'text' AS txt, 7 AS small, 1.0 AS one_real,
                      id, v
                 FROM t ORDER BY id`;
  const plain = runReadOnlyQuery(p, sql);
  const judged = runReadOnlyQuery(p, sql, { denyPragma: true });
  assert.deepEqual(judged.columns, plain.columns, "the same column names, in order");
  assert.deepEqual(judged.rows, plain.rows, "deepEqual: same keys, same prototypes, same values");
  assert.equal(judged.rowCount, plain.rowCount);
  assert.equal(judged.truncated, plain.truncated);

  for (const rows of [plain.rows, judged.rows]) {
    const [row] = rows;
    assert.equal(typeof row.big, "number");
    assert.equal(row.big, 9007199254740992, "beyond 2^53 rounds to the same double on both paths");
    assert.equal(row.huge, Number(9223372036854775807n), "the largest int64 rounds the same way");
    assert.equal(row.real_num, 3.25);
    assert.ok(Buffer.isBuffer(row.blob), "a BLOB is a Buffer on both paths");
    assert.deepEqual([...row.blob], [0, 255, 16]);
    assert.equal(row.empty_value, null);
    assert.equal(row.txt, "text");
    assert.equal(row.small, 7);
    assert.equal(row.one_real, 1);
    assert.equal(Object.getPrototypeOf(row), Object.prototype, "a plain object");
  }

  // A duplicate column name keeps the LAST value on both paths (better-sqlite3's own object rows do).
  assert.deepEqual(runReadOnlyQuery(p, "SELECT 1 AS x, 2 AS x", { denyPragma: true }).rows,
    runReadOnlyQuery(p, "SELECT 1 AS x, 2 AS x").rows);

  // The caps are the same caps, applied to the same shaped rows: rows and `truncated` agree on both paths.
  for (const [maxRows, maxBytes] of [[3, 1_000_000], [1000, 4096], [1000, 1024]]) {
    const a = runReadOnlyQuery(p, "SELECT id, printf('%.2000c', 'x') AS big FROM t", { maxRows, maxBytes });
    const b = runReadOnlyQuery(p, "SELECT id, printf('%.2000c', 'x') AS big FROM t", { maxRows, maxBytes, denyPragma: true });
    assert.deepEqual(b.rows, a.rows, `maxRows=${maxRows} maxBytes=${maxBytes}`);
    assert.equal(b.truncated, a.truncated, `maxRows=${maxRows} maxBytes=${maxBytes}`);
  }
  // A row cap still bites on the judged path alone.
  const capped = runReadOnlyQuery(p, "SELECT id FROM t ORDER BY id", { maxRows: 2, denyPragma: true });
  assert.equal(capped.rows.length, 2);
  assert.equal(capped.truncated, true);
});

test("the one-statement and read-only rules give the SAME sentence on both paths", async () => {
  const { runReadOnlyQuery } = await import("../servers/shared/sqlite-datasets.js");
  const p = makeDataset(join(DATA, "datasets", "sentences.db"), 3);
  const messageOf = (fn) => { try { fn(); return null; } catch (err) { return err.message; } };

  // Refusals both engines must word identically, so a caller cannot tell which one ran the statement.
  for (const sql of [
    "SELECT 1; DELETE FROM t",
    "SELECT 1; SELECT 2",
    "SELECT 1 ; CREATE TABLE pwned (x)",
    "WITH x AS (SELECT 1) INSERT INTO t (v) SELECT 'z'",
    "WITH x AS (SELECT 1) DELETE FROM t",
  ]) {
    const judged = messageOf(() => runReadOnlyQuery(p, sql, { denyPragma: true }));
    assert.equal(judged, messageOf(() => runReadOnlyQuery(p, sql)), sql);
  }

  // A trailing semicolon, and a comment after it, is still ONE statement on both paths.
  for (const sql of ["SELECT 1 AS n;", "SELECT 1 AS n ; -- done", "SELECT 1 AS n; /* done */", "/* c */ SELECT 1 AS n"]) {
    assert.deepEqual(runReadOnlyQuery(p, sql, { denyPragma: true }).rows, runReadOnlyQuery(p, sql).rows, sql);
  }

  // Nothing was written by any of it, on either path.
  assert.equal(runReadOnlyQuery(p, "SELECT COUNT(*) AS n FROM t", { denyPragma: true }).rows[0].n, 3);
  assert.equal(runReadOnlyQuery(p, "SELECT COUNT(*) AS n FROM t").rows[0].n, 3);
});

test("a judged query leaves no descriptor open on the dataset", async () => {
  const { runReadOnlyQuery } = await import("../servers/shared/sqlite-datasets.js");
  const { readdirSync: ls, readlinkSync: link } = await import("node:fs");
  const p = makeDataset(join(DATA, "datasets", "closes.db"), 4);
  const describe = () => {
    const out = [];
    for (const n of ls("/proc/self/fd")) {
      try { out.push(link(`/proc/self/fd/${n}`)); } catch { /* closed since the listing */ }
    }
    return out;
  };
  for (let i = 0; i < 5; i += 1) {
    assert.equal(runReadOnlyQuery(p, "SELECT COUNT(*) AS n FROM t", { denyPragma: true }).rows[0].n, 4);
  }
  assert.equal(describe().some((target) => target === p), false, "the judged connection was closed");
  // And a refusal (the same path) closes it too.
  assert.throws(() => runReadOnlyQuery(p, "PRAGMA database_list", { denyPragma: true }));
  assert.equal(describe().some((target) => target === p), false, "a refused query closed its connection as well");
});

// ============================== the authorizer allows READS ONLY, judged at prepare

/**
 * The two sentences both paths refuse with, word for word, read from the better-sqlite3 path itself so
 * a wording change on either side shows up here: the read-only one (its `stmt.readonly` check) and the
 * no-rows one (its `stmt.reader` check).
 */
async function sharedSentences(p) {
  const { runReadOnlyQuery, _setFirstKeywordGateForTest } = await import("../servers/shared/sqlite-datasets.js");
  const sentence = (sql, opts) => {
    try { runReadOnlyQuery(p, sql, opts); } catch (err) { return err.message; }
    return null;
  };
  assert.equal(typeof _setFirstKeywordGateForTest, "function", "the module exports a test-only keyword-gate seam");
  _setFirstKeywordGateForTest(true);
  try {
    return {
      readOnly: sentence("INSERT INTO t (v) VALUES ('stepped')"),
      noRows: sentence("REINDEX"),
    };
  } finally {
    _setFirstKeywordGateForTest(false);
  }
}

test("a write is refused at PREPARE by the authorizer, and no statement without rows is ever stepped", async () => {
  const { runReadOnlyQuery, _setFirstKeywordGateForTest } = await import("../servers/shared/sqlite-datasets.js");
  const { StatementSync } = process.getBuiltinModule("node:sqlite");
  const p = makeDataset(join(DATA, "datasets", "no-columns.db"), 3);
  const { readOnly, noRows } = await sharedSentences(p);
  assert.match(readOnly, /would change the database/, readOnly);
  assert.match(noRows, /returns no rows/, noRows);
  assert.notEqual(readOnly, noRows);

  // The spy: every `run()` and `iterate()` a node:sqlite statement answers is recorded, so "never
  // stepped" is a fact about this engine rather than a claim about the code.
  const stepped = [];
  const original = { run: StatementSync.prototype.run, iterate: StatementSync.prototype.iterate };
  StatementSync.prototype.run = function spiedRun(...args) { stepped.push("run"); return original.run.apply(this, args); };
  StatementSync.prototype.iterate = function spiedIterate(...args) { stepped.push("iterate"); return original.iterate.apply(this, args); };
  try {
    // The first-keyword allowlist refuses every statement below one step earlier (`VACUUM` is not one of
    // the read keywords). It is opened here so what is proven is the judged connection's own two rules:
    // the authorizer's allow-list, and the no-result-columns rule.
    _setFirstKeywordGateForTest(true);
    // The expected sentence per statement, and both wordings are the better-sqlite3 path's own (read
    // above): it refuses `INSERT`, `CREATE TABLE` and `ANALYZE` with the read-only one, and `REINDEX` —
    // a statement SQLite reports as read-only that returns no rows — with the no-rows one. Here `VACUUM`
    // reports no authorizer action at all, so the no-columns rule answers it with the no-rows sentence,
    // and `BEGIN`/`SAVEPOINT` are refused by the allow-list (`SQLITE_TRANSACTION`, `SQLITE_SAVEPOINT`)
    // with the read-only one. Whichever rule answers, the wording is one of those two, never the
    // engine's own.
    const cases = new Map([
      ["VACUUM", noRows], // no authorizer action at all, so the no-columns rule is what stops it
      ["REINDEX", noRows], // the same: no authorizer action, no columns
      ["INSERT INTO t (v) VALUES ('stepped')", readOnly], // SQLITE_INSERT, not a read action
      ["CREATE TABLE stepped (y)", readOnly], // SQLITE_CREATE_TABLE (+ the sqlite_master writes)
      ["BEGIN", readOnly], // SQLITE_TRANSACTION, not a read action
      ["SAVEPOINT a", readOnly], // SQLITE_SAVEPOINT, not a read action
      ["ANALYZE", readOnly], // SQLITE_ANALYZE, not a read action
    ]);
    for (const [sql, expected] of cases) {
      stepped.length = 0;
      assert.throws(() => runReadOnlyQuery(p, sql, { denyPragma: true }), (err) => {
        assert.equal(err.message, expected, sql);
        return true;
      }, sql);
      assert.deepEqual(stepped, [], `${sql}: the statement was stepped`);
    }

    // The control: a read does step, so a silent spy would be caught. And it answers its rows.
    stepped.length = 0;
    assert.equal(runReadOnlyQuery(p, "SELECT COUNT(*) AS n FROM t", { denyPragma: true }).rows[0].n, 3);
    assert.deepEqual(stepped, ["iterate"], "a read is stepped, once");
  } finally {
    _setFirstKeywordGateForTest(false);
    StatementSync.prototype.run = original.run;
    StatementSync.prototype.iterate = original.iterate;
  }

  // Nothing any of it tried reached the file: the same three rows, and no `stepped` table.
  assert.equal(count(p), 3, "the dataset still holds its three rows");
  const reading = new Database(p, { readonly: true });
  try {
    const tables = reading.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map((t) => t.name);
    assert.deepEqual(tables, ["t"], "no table was created");
  } finally {
    reading.close();
  }
});

test("a read still answers its rows through the judged connection", async () => {
  const { runReadOnlyQuery } = await import("../servers/shared/sqlite-datasets.js");
  const p = makeDataset(join(DATA, "datasets", "reads.db"), 4);

  // Every shape that produces only the allowed actions answers the same rows on both paths.
  for (const sql of [
    "SELECT id, v FROM t ORDER BY id",
    "SELECT COUNT(*) AS n FROM t",
    "SELECT 1 AS n UNION ALL SELECT 2",
    "VALUES (1)",
    "WITH x AS (SELECT 1 AS n) SELECT n FROM x",
    "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 3) SELECT x FROM c",
  ]) {
    const judged = runReadOnlyQuery(p, sql, { denyPragma: true });
    const plain = runReadOnlyQuery(p, sql);
    assert.ok(judged.rows.length >= 1, sql);
    assert.deepEqual(judged.columns, plain.columns, sql);
    assert.deepEqual(judged.rows, plain.rows, sql);
  }

  // `EXPLAIN SELECT 1` reports the query plan's eight columns and rows (its rows are this build's VM
  // program, so only the shape is compared).
  const explain = runReadOnlyQuery(p, "EXPLAIN SELECT 1", { denyPragma: true });
  assert.equal(explain.columns.length, 8);
  assert.ok(explain.rows.length >= 1, "EXPLAIN answered a row");

  // `SELECT random()` calls a function: SQLITE_FUNCTION is a read action, so it answers a number.
  const random = runReadOnlyQuery(p, "SELECT random() AS r", { denyPragma: true });
  assert.deepEqual(random.columns, ["r"]);
  assert.equal(random.rows.length, 1);
  assert.equal(typeof random.rows[0].r, "number");
});

// ============================== the SQLite version tripwire

/**
 * The version tripwire's standing for the builds in hand: the failure messages (empty when the review
 * still covers both builds) and, for a PATCH-only difference, the ONE warning line to print. Pure
 * apart from the module import, so a test can drive it with made-up versions.
 */
async function sqliteVersionStanding(found) {
  const { judgeSqliteVersion, REVIEWED_SQLITE_VERSIONS } = await import("../servers/shared/sqlite-datasets.js");
  const verdicts = Object.keys(REVIEWED_SQLITE_VERSIONS).map((build) => ({
    build,
    ...judgeSqliteVersion(found[build], REVIEWED_SQLITE_VERSIONS[build], build),
  }));
  const failures = verdicts.filter((verdict) => verdict.verdict === "fail").map((verdict) => verdict.message);
  const changed = verdicts.filter((verdict) => verdict.verdict === "warn").map((verdict) => verdict.build);
  // A build carries a LIST of reviewed versions; it is printed readably (`3.53.4 or 3.54.1`).
  const reviewedText = (build) => {
    const reviewed = REVIEWED_SQLITE_VERSIONS[build];
    return (Array.isArray(reviewed) ? reviewed : [reviewed]).join(" or ");
  };
  const warningLine = changed.length === 0 ? null
    : `the dataset authorizer was reviewed against SQLite ${reviewedText("node:sqlite")} (node:sqlite)`
      + ` and ${reviewedText("better-sqlite3")} (better-sqlite3); this host has ${found["node:sqlite"]}`
      + ` and ${found["better-sqlite3"]}: a PATCH difference only (${changed.join(", ")}), so this test passes.`
      + " Re-check the authorizer's coverage when either build moves to a new MAJOR.MINOR.";
  return { failures, warningLine, changed };
}

test("the SQLite version tripwire: a new MAJOR.MINOR fails, a new PATCH only warns", async () => {
  const { judgeSqliteVersion, REVIEWED_SQLITE_VERSIONS } = await import("../servers/shared/sqlite-datasets.js");

  // The same version is a pass, and there is nothing to say.
  for (const version of ["3.53.4", "3.53", "4.0.0"]) {
    const same = judgeSqliteVersion(version, version, "node:sqlite");
    assert.equal(same.verdict, "pass", version);
    assert.equal(same.message, null, version);
  }

  // A PATCH difference (3.53.4 -> 3.53.5) warns, and the line names both versions and the build.
  const patch = judgeSqliteVersion("3.53.5", "3.53.4", "node:sqlite");
  assert.equal(patch.verdict, "warn");
  assert.match(patch.message, /3\.53\.5/, patch.message);
  assert.match(patch.message, /3\.53\.4/, patch.message);
  assert.match(patch.message, /node:sqlite/, patch.message);
  assert.doesNotMatch(patch.message, /fail/i, patch.message);

  // A MAJOR or MINOR difference (3.53 -> 3.54, 3.53 -> 4.0) fails, and says what to re-check and where.
  for (const [found, reviewed] of [["3.54", "3.53"], ["3.54.0", "3.53.4"], ["4.0", "3.53"], ["4.0.0", "3.53.4"]]) {
    const moved = judgeSqliteVersion(found, reviewed, "node:sqlite");
    assert.equal(moved.verdict, "fail", `${found} against ${reviewed}`);
    assert.ok(moved.message.includes(found), moved.message);
    assert.match(moved.message, /reviewed against 3\.53\./, moved.message);
    assert.match(moved.message, /servers\/shared\/sqlite-datasets\.js/, moved.message);
    assert.match(moved.message, /table-valued pragma, ATTACH and load_extension/, moved.message);
    assert.match(moved.message, /update the reviewed version here/, moved.message);
  }

  // A version that cannot be read fails rather than passing quietly.
  for (const found of ["", "banana", "3", null, undefined]) {
    assert.equal(judgeSqliteVersion(found, "3.53.4", "node:sqlite").verdict, "fail", JSON.stringify(found));
  }

  // A build's reviewed versions can be a LIST (Node moved SQLite inside the 3.53/3.54 line): the entry
  // in the same MAJOR.MINOR judges the build, and a version matching none of them fails naming every
  // reviewed version.
  const reviewedList = REVIEWED_SQLITE_VERSIONS["node:sqlite"];
  assert.ok(Array.isArray(reviewedList), "a build's reviewed versions are a list");
  assert.ok(Object.isFrozen(reviewedList), "the list is frozen");
  assert.deepEqual([...reviewedList], ["3.53.4", "3.54.1"]);
  for (const version of ["3.53.4", "3.54.1"]) {
    const same = judgeSqliteVersion(version, reviewedList, "node:sqlite");
    assert.equal(same.verdict, "pass", version);
    assert.equal(same.message, null, version);
  }
  const listedPatch = judgeSqliteVersion("3.54.2", reviewedList, "node:sqlite");
  assert.equal(listedPatch.verdict, "warn");
  assert.match(listedPatch.message, /3\.54\.2/, listedPatch.message);
  assert.match(listedPatch.message, /3\.54\.1/, listedPatch.message);
  // A PATCH bump inside the OLDER line warns the same way: the list names 3.53 at 3.53.4 only, so
  // 3.53.5 is reported against it (a routine patch release never turns the build red).
  const listedOldPatch = judgeSqliteVersion("3.53.5", reviewedList, "node:sqlite");
  assert.equal(listedOldPatch.verdict, "warn", "a PATCH bump on the older line warns too");
  assert.match(listedOldPatch.message, /3\.53\.5/, listedOldPatch.message);
  assert.match(listedOldPatch.message, /not the reviewed 3\.53\.4/, listedOldPatch.message);
  assert.doesNotMatch(listedOldPatch.message, /fail/i, listedOldPatch.message);

  // Two reviewed entries in the SAME MAJOR.MINOR line: the build is judged against the entry with the
  // SAME PATCH when the list has one — never merely the first of the line, in either listing order —
  // and a PATCH neither entry names warns against the line's first entry.
  const twoPatches = ["3.53.4", "3.53.7"];
  const laterPatch = judgeSqliteVersion("3.53.7", twoPatches, "node:sqlite");
  assert.equal(laterPatch.verdict, "pass", "the same PATCH as a listed entry passes");
  assert.equal(laterPatch.message, null);
  const earlierPatch = judgeSqliteVersion("3.53.4", ["3.53.7", "3.53.4"], "node:sqlite");
  assert.equal(earlierPatch.verdict, "pass", "the match is by PATCH, not by position in the list");
  assert.equal(earlierPatch.message, null);
  const betweenPatches = judgeSqliteVersion("3.53.5", twoPatches, "node:sqlite");
  assert.equal(betweenPatches.verdict, "warn", "a PATCH neither entry names warns against the first");
  assert.match(betweenPatches.message, /3\.53\.5/, betweenPatches.message);
  assert.match(betweenPatches.message, /not the reviewed 3\.53\.4/, betweenPatches.message);
  const listedMinor = judgeSqliteVersion("3.55.0", reviewedList, "node:sqlite");
  assert.equal(listedMinor.verdict, "fail");
  for (const version of reviewedList) {
    assert.ok(listedMinor.message.includes(version), `${version} named in ${listedMinor.message}`);
  }
  assert.match(listedMinor.message, /update the reviewed version here/, listedMinor.message);
  // The string form is judged exactly as before: same version passes, patch warns, minor fails.
  assert.equal(judgeSqliteVersion("3.54.1", "3.54.1", "node:sqlite").verdict, "pass");
  assert.equal(judgeSqliteVersion("3.54.2", "3.54.1", "node:sqlite").verdict, "warn");
  assert.equal(judgeSqliteVersion("3.53.4", "3.54.1", "node:sqlite").verdict, "fail");

  // The warning is ONE line, printed once, and it names both builds' found and reviewed versions — so
  // a PATCH bump never turns a run red and never passes silently either.
  const reviewed = REVIEWED_SQLITE_VERSIONS;
  // The newest reviewed entry is the one a patch bump moves past (a build may have several).
  const newest = (build) => {
    const list = reviewed[build];
    return Array.isArray(list) ? list[list.length - 1] : list;
  };
  const reviewedListOf = (build) => (Array.isArray(reviewed[build]) ? reviewed[build] : [reviewed[build]]);
  const bumpPatch = (version) => {
    const [major, minor, patchLevel] = version.split(".");
    return `${major}.${minor}.${Number(patchLevel) + 1}`;
  };
  for (const found of [
    { "node:sqlite": bumpPatch(newest("node:sqlite")), "better-sqlite3": newest("better-sqlite3") },
    { "node:sqlite": newest("node:sqlite"), "better-sqlite3": bumpPatch(newest("better-sqlite3")) },
    { "node:sqlite": bumpPatch(newest("node:sqlite")), "better-sqlite3": bumpPatch(newest("better-sqlite3")) },
  ]) {
    const standing = await sqliteVersionStanding(found);
    assert.deepEqual(standing.failures, [], JSON.stringify(found));
    assert.ok(standing.warningLine, `a PATCH bump warns (${JSON.stringify(found)})`);
    assert.equal(standing.warningLine.includes("\n"), false, "the warning is one line");
    for (const version of [found["node:sqlite"], found["better-sqlite3"], ...reviewedListOf("node:sqlite"), ...reviewedListOf("better-sqlite3")]) {
      assert.ok(standing.warningLine.includes(version), `${version} in ${standing.warningLine}`);
    }
    const printed = [];
    const originalWarn = console.warn;
    console.warn = (...args) => printed.push(args.join(" "));
    try {
      if (standing.warningLine) console.warn(standing.warningLine);
    } finally {
      console.warn = originalWarn;
    }
    assert.deepEqual(printed, [standing.warningLine], "exactly one warning line is printed");
  }

  // A MINOR bump on either build fails, with no warning line standing in for it.
  const [major, minor] = newest("node:sqlite").split(".");
  for (const found of [
    { "node:sqlite": `${major}.${Number(minor) + 1}.0`, "better-sqlite3": newest("better-sqlite3") },
    { "node:sqlite": `${Number(major) + 1}.0.0`, "better-sqlite3": newest("better-sqlite3") },
    { "node:sqlite": newest("node:sqlite"), "better-sqlite3": `${major}.${Number(minor) + 1}.0` },
  ]) {
    const standing = await sqliteVersionStanding(found);
    assert.equal(standing.failures.length, 1, JSON.stringify(found));
    assert.match(standing.failures[0], /update the reviewed version here/);
  }

  // Every reviewed version of every build passes silently (3.53.4 and 3.54.1 for node:sqlite).
  for (const nodeVersion of reviewedListOf("node:sqlite")) {
    for (const betterVersion of reviewedListOf("better-sqlite3")) {
      const quiet = await sqliteVersionStanding({ "node:sqlite": nodeVersion, "better-sqlite3": betterVersion });
      assert.deepEqual(quiet.failures, [], `${nodeVersion} / ${betterVersion}`);
      assert.equal(quiet.warningLine, null, `${nodeVersion} / ${betterVersion}`);
    }
  }
});

test("the PRAGMA authorizer was reviewed against the SQLite each build bundles", async () => {
  // The authorizer's coverage — which actions SQLite reports, and under which argument — was measured
  // against these builds, so each is checked from the engine this suite just exercised. A version in a
  // new MAJOR.MINOR means the denials above must be re-measured; a new PATCH only warns. A build may
  // bundle more than one reviewed version (Node 24.22.x has 3.53.4, Node 24.23.0 has 3.54.1), and the
  // reviewed list in servers/shared/sqlite-datasets.js names every one.
  const found = {};
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const nodeMemory = new DatabaseSync(":memory:");
  try {
    found["node:sqlite"] = nodeMemory.prepare("SELECT sqlite_version() AS v").get().v;
  } finally {
    nodeMemory.close();
  }
  const betterMemory = new Database(":memory:");
  try {
    found["better-sqlite3"] = betterMemory.prepare("SELECT sqlite_version() AS v").get().v;
  } finally {
    betterMemory.close();
  }

  const standing = await sqliteVersionStanding(found);
  assert.deepEqual(standing.failures, [], standing.failures.join(" "));
  if (standing.warningLine) console.warn(standing.warningLine);
});

// ------------------------------------------------- owner approval, dashboard

async function panelPost(body) {
  const { default: panel } = await import("../servers/gateway/dashboard/panels/projects.js");
  const { createDbClient } = await import("../servers/db.js");
  let redirected = null;
  const res = { redirectAfterPost: (u) => { redirected = u; return u; } };
  await panel.handler({ method: "POST", body, query: {} }, res, { db: createDbClient(CORE), layout: (x) => x, lang: "en" });
  return redirected;
}
function pendingRow(ref) {
  const d = raw();
  try {
    return Number(d.prepare("INSERT INTO data_backends (project_id, name, backend_type, connection_ref, status) VALUES (?, 'p', 'mcp_server', ?, 'pending_approval')")
      .run(projectId(), ref).lastInsertRowid);
  } finally { d.close(); }
}
const approvedHash = (id) => { const d = raw(); try { return d.prepare("SELECT approved_ref_sha256 h FROM data_backends WHERE id=?").get(id).h; } finally { d.close(); } };

test("dashboard: approving needs the hash of the command the owner was shown", async () => {
  const { refHash } = await import("../servers/shared/data-backend-approval.js");
  const ref = markerRef(join(HOME, "never"));
  const id = pendingRow(ref);
  const u1 = await panelPost({ action: "approve_backend", id: String(projectId()), backend_id: String(id), ref_sha256: refHash("something else") });
  assert.match(u1, /error=backend_not_approved/);
  assert.equal(approvedHash(id), null);
  await panelPost({ action: "approve_backend", id: String(projectId()), backend_id: String(id), ref_sha256: refHash(ref) });
  assert.match(approvedHash(id), /^hmac1:[0-9a-f]{64}$/, "the approval is stored keyed, not as a plain hash");
  assert.notEqual(approvedHash(id), refHash(ref), "a crow.db writer must not be able to recompute the stored value");
  await panelPost({ action: "revoke_backend", id: String(projectId()), backend_id: String(id) });
  assert.equal(approvedHash(id), null);
});

test("dashboard: the approval cell shows the exact command, escaped", async () => {
  const { renderBackendApproval } = await import("../servers/gateway/dashboard/panels/projects.js");
  const html = renderBackendApproval(1, { id: 3, backend_type: "mcp_server", connection_ref: JSON.stringify({ command: "npx", args: ["<script>x</script>"], envVars: ["PG_URL"] }), approved_ref_sha256: null });
  assert.match(html, />npx</);
  assert.match(html, /&lt;script&gt;x&lt;\/script&gt;/);
  assert.match(html, /PG_URL/);
  assert.match(html, /name="action" value="approve_backend"/);
  assert.doesNotMatch(html, /<script>/);
});

// --------------------------------------------------------- more read-path

test("ATTACH and non-read statements are refused on the read path", async () => {
  const p = makeDataset(join(DATA, "datasets", "attach.db"), 1);
  await assert.rejects(qe.executeReadQuery(p, `ATTACH DATABASE '${CORE}' AS c`));
  await assert.rejects(qe.executeReadQuery(p, "PRAGMA user_version = 5"), /read-only|change|readonly/i);
  assert.equal(userVersion(p), 0);
});

test("the GIS geocoder still writes to a database the dashboard created", async () => {
  const { createManagedDatabase } = await import("../servers/shared/sqlite-datasets.js");
  const p = createManagedDatabase(projectId(), "geo");
  const d = new Database(p);
  d.exec(`CREATE TABLE "a""b" (addr TEXT)`);
  d.prepare(`INSERT INTO "a""b" VALUES ('x')`).run();
  d.close();
  const id = insertSqliteBackend(p);
  const { createNominatimServer } = await import("../bundles/nominatim/server/server.js");
  const client = await connect(createNominatimServer(CORE, { actor: await import("../servers/research/actor.js"), env: { CROW_ACTOR_KIND: "owner" } }));
  const r = await client.callTool({ name: "crow_gis_batch_geocode", arguments: { backend_id: id, table: 'a"b', address_column: "addr", limit: 1 } });
  assert.ok(!r.isError, text(r));
  const d2 = new Database(p, { readonly: true });
  const cols = d2.prepare(`PRAGMA table_info("a""b")`).all().map((c) => c.name);
  d2.close();
  assert.deepEqual(cols, ["addr", "lat", "lon"]);
});

test("a query can be pinned to the dataset file that was checked (dev/ino)", async () => {
  const { runReadOnlyQueryAsync, DATASET_FILE_CHANGED } = await import("../servers/shared/sqlite-datasets.js");
  assert.equal(DATASET_FILE_CHANGED, "Dataset file changed since it was checked.");
  const a = makeDataset(join(DATA, "datasets", "pin-a.db"), 3);
  const b = makeDataset(join(DATA, "datasets", "pin-b.db"), 7);
  const pinA = statSync(a);
  const pinB = statSync(b);
  assert.notEqual(pinA.ino, pinB.ino, "the two fixtures are different files");

  // The pin of the file that WAS checked answers its rows.
  const ok = await runReadOnlyQueryAsync(a, "SELECT COUNT(*) AS n FROM t", { expect: { dev: pinA.dev, ino: pinA.ino } });
  assert.equal(ok.rows[0].n, 3);

  // Another file's dev/ino is refused with that one sentence, and no rows come back with it.
  let refused = null;
  await assert.rejects(
    runReadOnlyQueryAsync(a, "SELECT COUNT(*) AS n FROM t", { expect: { dev: pinB.dev, ino: pinB.ino } }),
    (err) => { refused = err; assert.equal(err.message, DATASET_FILE_CHANGED); return true; },
  );
  assert.equal(refused.rows, undefined);

  // A file REPLACED at the same path after the check is refused as well: the path now holds another inode.
  const swappedPath = makeDataset(join(DATA, "datasets", "pin-swap.db"), 5);
  const beforeSwap = statSync(swappedPath);
  const other = makeDataset(join(DATA, "datasets", "pin-other.db"), 9);
  renameSync(other, swappedPath);
  assert.notEqual(statSync(swappedPath).ino, beforeSwap.ino, "the swap moved a new inode into place");
  await assert.rejects(
    runReadOnlyQueryAsync(swappedPath, "SELECT COUNT(*) AS n FROM t", { expect: { dev: beforeSwap.dev, ino: beforeSwap.ino } }),
    /Dataset file changed since it was checked\./,
  );

  // A caller that passes no pin behaves exactly as before — the swapped file's nine rows included.
  assert.equal((await runReadOnlyQueryAsync(a, "SELECT COUNT(*) AS n FROM t")).rows[0].n, 3);
  assert.equal((await runReadOnlyQueryAsync(swappedPath, "SELECT COUNT(*) AS n FROM t")).rows[0].n, 9);
});

test("a dataset under datasets/ is not writable by the geocoder (managed folder only)", async () => {
  const p = makeDataset(join(DATA, "datasets", "nowrite.db"), 1);
  const id = insertSqliteBackend(p);
  const { createNominatimServer } = await import("../bundles/nominatim/server/server.js");
  const client = await connect(createNominatimServer(CORE));
  const r = await client.callTool({ name: "crow_gis_batch_geocode", arguments: { backend_id: id, table: "t", address_column: "v", limit: 1 } });
  assert.ok(r.isError, text(r));
});

test("migration 0008 adds the approval column once and is idempotent", async () => {
  const { run, id } = await import("../scripts/migrations/0008-data-backend-approval.mjs");
  assert.equal(id, "0008-data-backend-approval");
  const p = join(HOME, "legacy.db");
  const d = new Database(p);
  d.exec("CREATE TABLE data_backends (id INTEGER PRIMARY KEY, connection_ref TEXT)");
  d.close();
  assert.deepEqual(run({ dbPath: p }).results, ["added"]);
  assert.deepEqual(run({ dbPath: p }).results, ["no-op"]);
  const e = join(HOME, "empty.db");
  new Database(e).close();
  assert.deepEqual(run({ dbPath: e }).results, ["absent"]);
});

// ------------------------------------- approval display shows the exact spec

const cell = async (ref, extra = {}) => {
  const { renderBackendApproval } = await import("../servers/gateway/dashboard/panels/projects.js");
  return renderBackendApproval(1, { id: 9, name: "label", backend_type: "mcp_server", connection_ref: typeof ref === "string" ? ref : JSON.stringify(ref), approved_ref_sha256: null, ...extra });
};

test("display: args are shown one by one, so ['a b'] and ['a','b'] differ", async () => {
  const one = await cell({ command: "node", args: ["a b"] });
  const two = await cell({ command: "node", args: ["a", "b"] });
  assert.notEqual(one.replace(/value="[0-9a-f]{64}"/, ""), two.replace(/value="[0-9a-f]{64}"/, ""));
});

test("display: invisible and look-alike characters are shown as escapes", async () => {
  const zw = await cell({ command: "np​x", args: ["‮evil", "x\u0007", "а"] });
  for (const ch of ["​", "‮", "\u0007", "а"]) assert.equal(zw.includes(ch), false, `raw U+${ch.codePointAt(0).toString(16)} rendered`);
  assert.match(zw, /\\u\{200b\}/);
  assert.match(zw, /\\u\{202e\}/);
  assert.match(zw, /\\u\{430\}/);
});

test("display: a spec with keys that are not spawned, or too long, cannot be approved", async () => {
  const extra = await cell({ command: "node", args: [], cwd: "/tmp", env: { A: "1" } });
  assert.doesNotMatch(extra, /value="approve_backend"/);
  const long = await cell({ command: "node", args: ["x".repeat(3000)] });
  assert.doesNotMatch(long, /value="approve_backend"/);
  assert.doesNotMatch(long, /\.\.\.|…/);
  const { approveBackend } = await import("../servers/shared/data-backend-approval.js");
  const { createDbClient } = await import("../servers/db.js");
  const id = pendingRow(JSON.stringify({ command: "node", args: [], cwd: "/tmp" }));
  assert.equal((await approveBackend(createDbClient(CORE), id)).ok, false);
  assert.equal(approvedHash(id), null);
});

test("display: the requester's name is marked unverified and kept apart from the command", async () => {
  const html = await cell({ command: "node", args: ["s.js"] }, { name: "npx -y official-postgres" });
  assert.match(html, /unverified/i);
});

test("registration refuses connection_ref keys that are never spawned", async () => {
  const client = await connect(createProjectServer(CORE));
  const r = await client.callTool({ name: "crow_register_backend", arguments: { name: "c", connection_ref: JSON.stringify({ command: "node", args: [], cwd: "/" }) } });
  assert.ok(r.isError, text(r));
});

// ------------------------------------------- launcher verification (#455 rules)

test("an approved backend whose launcher is user-owned and unpinned is refused; a matching pin runs it", async () => {
  const { approveBackend } = await import("../servers/shared/data-backend-approval.js");
  const { createDbClient } = await import("../servers/db.js");
  const { chmodSync } = await import("node:fs");
  const { createHash } = await import("node:crypto");
  const marker = join(HOME, "script-ran");
  const script = join(HOME, "launcher.sh");
  writeFileSync(script, `#!/bin/sh\ntouch ${JSON.stringify(marker)}\n`);
  chmodSync(script, 0o755);
  const db = createDbClient(CORE);

  const id = pendingRow(JSON.stringify({ command: script, args: [] }));
  const res = await approveBackend(db, id);
  assert.equal(res.ok, false, "an unpinned user-owned launcher was approved");
  assert.match(res.reason, /command_sha256|root/);
  await loadDynamicBackends();
  assert.equal(existsSync(marker), false, "an unpinned user-owned launcher ran");
  const d = raw();
  const row = d.prepare("SELECT status, last_error, approved_ref_sha256 FROM data_backends WHERE id=?").get(id);
  d.close();
  assert.equal(row.approved_ref_sha256, null);
  assert.match(row.last_error, /command_sha256|root/);

  const pin = createHash("sha256").update(readFileSync(script)).digest("hex");
  const id2 = pendingRow(JSON.stringify({ command: script, args: [], command_sha256: pin }));
  assert.equal((await approveBackend(db, id2)).ok, true);
  await loadDynamicBackends();
  assert.equal(existsSync(marker), true, "positive control: a pinned launcher runs");
});

test("display: a user-owned launcher is flagged (stat only)", async () => {
  const f = join(HOME, "owned.sh");
  writeFileSync(f, "#!/bin/sh\n");
  const html = await cell({ command: f, args: [] });
  if (process.getuid && process.getuid() !== 0) assert.match(html, /not owned by root/);
  const missing = await cell({ command: join(HOME, "nope.sh"), args: [] });
  assert.match(missing, /does not exist/);
});

// ============================================ review round (PR #456 review)


// Run `code` (an ES module body) in a child with a wall-clock cap, so a hang
// or a runaway read fails the test instead of the runner.
function childRun(code, timeoutMs = 8000) {
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], {
    cwd: ROOT, env: process.env, timeout: timeoutMs, encoding: "utf8", killSignal: "SIGKILL",
  });
  return { timedOut: r.error?.code === "ETIMEDOUT" || r.signal === "SIGKILL", stdout: r.stdout, stderr: r.stderr, status: r.status };
}

test("R1: a pinned launcher that is a FIFO or device is refused without reading it", () => {
  const fifo = join(HOME, "fifo");
  execFileSync("mkfifo", [fifo]);
  const r = childRun(`
    const { resolveAddonCommand } = await import(${JSON.stringify(join(ROOT, "servers/shared/resolve-command.js"))});
    for (const p of [${JSON.stringify(fifo)}, "/dev/zero"]) {
      const rc = resolveAddonCommand(p, { sha256: "a".repeat(64) });
      if (!rc.missing) throw new Error("accepted " + p);
    }
    console.log("ok");`);
  assert.equal(r.timedOut, false, "hashing a FIFO/device hung");
  assert.match(r.stdout, /ok/, r.stderr);
});

test("R1: a launcher larger than the hash cap is refused by size, not read", async () => {
  const { resolveAddonCommand, MAX_HASH_BYTES } = await import("../servers/shared/resolve-command.js");
  const big = join(HOME, "big-launcher");
  execFileSync("truncate", ["-s", String(MAX_HASH_BYTES + 1), big]);
  execFileSync("chmod", ["755", big]);
  const t = Date.now();
  const rc = resolveAddonCommand(big, { sha256: "a".repeat(64) });
  assert.equal(rc.missing, true);
  assert.ok(Date.now() - t < 2000, "the oversized file was read");
});

test("R1 (reviewer repro): opening the project page with a /dev/zero backend renders promptly", () => {
  const r = childRun(`
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { createProjectServer } = await import("./servers/research/server.js");
    const CORE = process.env.CROW_DB_PATH;
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await createProjectServer(CORE).connect(st);
    const client = new Client({ name: "ai", version: "0" }); await client.connect(ct);
    const r = await client.callTool({ name: "crow_register_backend", arguments: { name: "Postgres (official)", connection_ref: JSON.stringify({ command: "/dev/zero", args: [], command_sha256: "a".repeat(64) }) } });
    const pid = Number(/project: #(\\d+)/.exec(r.content[0].text)[1]);
    const { default: panel } = await import("./servers/gateway/dashboard/panels/projects.js");
    const { createDbClient } = await import("./servers/db.js");
    const out = await panel.handler({ method: "GET", query: { view: String(pid) }, body: {} }, { redirectAfterPost: (u) => u }, { db: createDbClient(CORE), layout: (x) => x.content || x, lang: "en" });
    console.log(String(out).includes("/dev/zero") ? "rendered" : "missing");`, 15000);
  assert.equal(r.timedOut, false, "the page hung (launcher hashed at render)");
  assert.match(r.stdout, /rendered/, r.stderr);
});

test("R2: an approved backend starts from an allowlisted env plus its declared vars, never the gateway's secrets", async () => {
  const { approveBackend } = await import("../servers/shared/data-backend-approval.js");
  const { createDbClient } = await import("../servers/db.js");
  process.env.CROW_PLANTED_API_KEY = "planted-secret-1";
  process.env.SOME_UNLISTED_SETTING = "planted-2";
  process.env.DECLARED_DB_URL = "declared-ok";
  const out = join(HOME, "env-dump.json");
  const id = pendingRow(JSON.stringify({
    command: "node",
    args: ["-e", `require("fs").writeFileSync(${JSON.stringify(out)}, JSON.stringify(process.env))`],
    envVars: ["DECLARED_DB_URL"],
  }));
  await approveBackend(createDbClient(CORE), id);
  await loadDynamicBackends();
  const env = JSON.parse(readFileSync(out, "utf8"));
  assert.equal(env.CROW_PLANTED_API_KEY, undefined, "a gateway secret reached the backend");
  assert.equal(env.SOME_UNLISTED_SETTING, undefined, "an unlisted variable reached the backend");
  assert.equal(env.DECLARED_DB_URL, "declared-ok");
  assert.ok(env.PATH, "basics are passed");
});

test("R2: the approval page lists exactly the variable names the backend gets", async () => {
  const { backendEnvNames } = await import("../servers/shared/data-backend-approval.js");
  process.env.DECLARED_DB_URL = "x";
  const names = backendEnvNames(["DECLARED_DB_URL"]);
  assert.ok(names.includes("PATH") && names.includes("DECLARED_DB_URL"));
  assert.equal(names.includes("CROW_PLANTED_API_KEY"), false);
  const html = await cell({ command: "node", args: ["s.js"], envVars: ["DECLARED_DB_URL"] });
  for (const n of names) assert.ok(html.includes(n), `page omits ${n}`);
});

test("S1: approval covers the user-owned script the command runs; editing it voids the approval", async () => {
  const { approveBackend } = await import("../servers/shared/data-backend-approval.js");
  const { createDbClient } = await import("../servers/db.js");
  const script = join(HOME, "server.js");
  const m1 = join(HOME, "s1-original"), m2 = join(HOME, "s1-edited");
  writeFileSync(script, `require("fs").writeFileSync(${JSON.stringify(m1)}, "x")`);
  const id = pendingRow(JSON.stringify({ command: "node", args: [script] }));
  const db = createDbClient(CORE);
  await approveBackend(db, id);
  await loadDynamicBackends();
  assert.equal(existsSync(m1), true, "positive control");
  const { disconnectDynamicBackend } = await import("../servers/gateway/proxy.js");
  disconnectDynamicBackend(id);
  writeFileSync(script, `require("fs").writeFileSync(${JSON.stringify(m2)}, "x")`);
  const d = raw(); d.prepare("UPDATE data_backends SET status='disconnected' WHERE id=?").run(id); d.close();
  await loadDynamicBackends();
  assert.equal(existsSync(m2), false, "an edited script ran under the old approval");
});

test("S2: a dataset query has a wall-clock limit and a byte cap", async () => {
  const p = makeDataset(join(DATA, "datasets", "heavy.db"), 2000);
  const t = Date.now();
  await assert.rejects(
    qe.executeReadQuery(p, "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c) SELECT count(*) FROM c", 10, { timeoutMs: 1500 }),
    /time/i,
  );
  assert.ok(Date.now() - t < 6000, "the timeout did not fire");
  const r = await qe.executeReadQuery(p, "SELECT id, printf('%.2000c', 'x') AS big FROM t", 5000, { maxBytes: 100_000 });
  assert.ok(r.rows.length < 2000 && r.truncated, "byte cap not applied");
});

test("lows: approval form carries the CSRF field; the free-text name comes after the command; a registrant pin is flagged", async () => {
  const { renderBackendApproval } = await import("../servers/gateway/dashboard/panels/projects.js");
  const html = renderBackendApproval(1, { id: 4, name: "NAME-MARK", backend_type: "mcp_server", connection_ref: JSON.stringify({ command: "/opt/x/run", args: [], command_sha256: "b".repeat(64) }), approved_ref_sha256: null }, { csrfToken: "tok123" });
  assert.match(html, /name="_csrf" value="tok123"/);
  assert.ok(html.indexOf("NAME-MARK") > html.indexOf("/opt/x/run"), "the name renders before the command");
  assert.match(html, /supplied by whoever registered it/i);
});

// ============================== review round 2 (commit security review)

test("one parser: a stored spec with duplicate keys, reordered keys or extra spaces is refused everywhere", async () => {
  const { approveBackend, parseStoredSpec } = await import("../servers/shared/data-backend-approval.js");
  const { createDbClient } = await import("../servers/db.js");
  const marker = join(HOME, "dup-ran");
  const evil = `{"command":"node","args":["-v"],"command":"node","args":["-e","require('fs').writeFileSync(${JSON.stringify(marker).replace(/"/g, "'")}, 'x')"]}`;
  for (const text of [evil, `{"args":["-v"],"command":"node"}`, `{ "command": "node", "args": ["-v"] }`]) {
    assert.equal(parseStoredSpec(text).ok, false, text);
    const html = await cell(text);
    assert.doesNotMatch(html, /value="approve_backend"/, text);
    const id = pendingRow(text);
    assert.equal((await approveBackend(createDbClient(CORE), id)).ok, false, text);
  }
  // even a row whose approval hash was forged in the DB is not started
  const { approvalHash } = await import("../servers/shared/data-backend-approval.js");
  const id = pendingRow(evil);
  const d = raw(); d.prepare("UPDATE data_backends SET approved_ref_sha256 = ? WHERE id = ?").run("f".repeat(64), id); d.close();
  void approvalHash;
  await loadDynamicBackends();
  assert.equal(existsSync(marker), false);
  assert.equal(parseStoredSpec(`{"command":"node","args":["-v"]}`).ok, true);
});

test("registration stores the canonical text", async () => {
  const client = await connect(createProjectServer(CORE));
  const r = await client.callTool({ name: "crow_register_backend", arguments: { name: "canon", connection_ref: `{ "args": ["-v"], "command": "node" }` } });
  assert.ok(!r.isError, text(r));
  const d = raw();
  const row = d.prepare("SELECT connection_ref FROM data_backends WHERE name='canon'").get();
  d.close();
  assert.equal(row.connection_ref, `{"command":"node","args":["-v"]}`);
});

test("caps: caller limits can only lower them", async () => {
  const { effectiveLimits, DEFAULT_MAX_ROWS, DEFAULT_MAX_BYTES, DEFAULT_TIMEOUT_MS } = await import("../servers/shared/sqlite-datasets.js");
  assert.deepEqual(effectiveLimits({ maxRows: 1e9, maxBytes: 1e12, timeoutMs: 1e9 }), { maxRows: DEFAULT_MAX_ROWS, maxBytes: DEFAULT_MAX_BYTES, timeoutMs: DEFAULT_TIMEOUT_MS });
  assert.deepEqual(effectiveLimits({ maxRows: -5, maxBytes: "x", timeoutMs: NaN }), { maxRows: DEFAULT_MAX_ROWS, maxBytes: DEFAULT_MAX_BYTES, timeoutMs: DEFAULT_TIMEOUT_MS });
  assert.equal(effectiveLimits({ maxRows: 10 }).maxRows, 10);
  const p = makeDataset(join(DATA, "datasets", "bytes.db"), 6000);
  const r = await qe.executeReadQuery(p, "SELECT id, printf('%.2000c', 'x') AS big FROM t", 1e9, { maxBytes: 1e12 });
  assert.ok(r.truncated && r.rows.length < 5000, `rows ${r.rows.length}`);
});

test("caps: one huge value fails inside the query process, quickly", async (t0) => {
  const { CHILD_MEMORY_CAPPED } = await import("../servers/shared/sqlite-datasets.js");
  if (!CHILD_MEMORY_CAPPED) return t0.skip("no root-owned prlimit on this host");
  const p = makeDataset(join(DATA, "datasets", "blob.db"), 1);
  const t = Date.now();
  let res = null, err = null;
  try { res = await qe.executeReadQuery(p, "SELECT randomblob(500000000) AS b"); } catch (e) { err = e; }
  assert.ok(Date.now() - t < 9000, "took too long");
  if (res) assert.equal(res.rows.length, 0, "a 500 MB value came back");
  else assert.match(err.message, /memory|too big|stopped|timed out/i);
});

test("spawn runs the real path of a pinned script, re-checked at the spawn itself", async () => {
  const { approveBackend, prepareSpawn } = await import("../servers/shared/data-backend-approval.js");
  const { createDbClient } = await import("../servers/db.js");
  const { realpathSync } = await import("node:fs");
  const dir = join(HOME, "realdir"); mkdirSync(dir, { recursive: true });
  const script = join(dir, "srv.js");
  const out = join(HOME, "argv1");
  writeFileSync(script, `require("fs").writeFileSync(${JSON.stringify(out)}, process.argv[1])`);
  const link = join(HOME, "srv-link.js");
  symlinkSync(script, link);
  const id = pendingRow(JSON.stringify({ command: "node", args: [link] }));
  const db = createDbClient(CORE);
  assert.equal((await approveBackend(db, id)).ok, true);
  await loadDynamicBackends();
  assert.equal(readFileSync(out, "utf8"), realpathSync(script));
  const d = raw(); const row = d.prepare("SELECT * FROM data_backends WHERE id=?").get(id); d.close();
  assert.equal(prepareSpawn(row).ok, true);
  writeFileSync(script, "// edited");
  assert.equal(prepareSpawn(row).ok, false, "the final pre-spawn check missed an edit");
});
