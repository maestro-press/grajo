/**
 * A dataset read is TIED to the caller AND PINNED to the file that was checked; a hard link is not a
 * way around either.
 *
 * The findings this file pins (round 2 of the dataset-backend tie):
 *
 *   1. A HARD LINK in the caller's own `databases/` folder points at another project's file and passes
 *      `realpath` (both names are real paths). Every tied read and every managed write therefore
 *      refuses a file with more than one link — the bot's read tools, the GIS writer, and the public
 *      chart endpoint alike. The owner's own reads keep the rule they always had.
 *   2. CHECK-THEN-OPEN. `datasetPathForBackendRow` answers the device+inode of the file it judged, and
 *      the engine refuses to read the file when the pin does not match (`DATASET_FILE_CHANGED`) — this
 *      process and the off-process query child. A managed WRITE pins the same way, and confirms the
 *      device+inode again after SQLite has opened the file.
 *   3. The query CHILD re-applies the caller's tie itself: a job hand-built for another project's file
 *      is refused where it opens, not just where it was decided.
 *   4. A PUBLIC chart reads its backend only while the backend is filed under the CASE STUDY's own
 *      project: a backend filed under another project is not "some other project's file", it is not
 *      available at all (`backend_unavailable`, as a missing backend answers).
 *
 * Harness: a scratch HOME / data dir set BEFORE any app import, a real crow.db from
 * scripts/init-db.js, the bundle servers over the SDK's in-memory transport, and the public router on a
 * loopback express server.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { linkSync, mkdtempSync, mkdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import http from "node:http";
import express from "express";
import Database from "better-sqlite3";

const ROOT = join(import.meta.dirname, "..");
const HOME = mkdtempSync(join(tmpdir(), "crow-dataset-tie-pin-"));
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
const actor = await import("../servers/research/actor.js");
const ds = await import("../servers/shared/sqlite-datasets.js");
const qe = await import("../bundles/data-dashboard/server/query-engine.js");
const { createDataDashboardServer } = await import("../bundles/data-dashboard/server/server.js");
const { createNominatimServer } = await import("../bundles/nominatim/server/server.js");

const text = (r) => (r.content || []).map((c) => c.text).join("\n");
const raw = () => new Database(CORE);

function makeDataset(path, rows = 2) {
  mkdirSync(join(path, ".."), { recursive: true });
  const d = new Database(path);
  d.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT, lat REAL, lon REAL)");
  const ins = d.prepare("INSERT INTO t (v) VALUES (?)");
  for (let i = 0; i < rows; i += 1) ins.run(`r${i}`);
  d.close();
  return path;
}

const A = Number(raw().prepare("INSERT INTO project_spaces (name, slug, type) VALUES ('alpha', 'alpha', 'research')").run().lastInsertRowid);
const B = Number(raw().prepare("INSERT INTO project_spaces (name, slug, type) VALUES ('bravo', 'bravo', 'research')").run().lastInsertRowid);
const A_DB = makeDataset(join(DATA, "projects", String(A), "databases", "alpha.db"));
const B_DB = makeDataset(join(DATA, "projects", String(B), "databases", "bravo.db"), 5);
// The attack: a hard link placed in A's own folder, naming B's file.
const A_LINK_TO_B = join(DATA, "projects", String(A), "databases", "linked.db");
linkSync(B_DB, A_LINK_TO_B);

const BOT = "tie-pin-bot";
raw().prepare("INSERT INTO pi_bot_defs (bot_id, display_name, definition, enabled, project_id) VALUES (?, 'Tie Pin Bot', '{}', 1, ?)").run(BOT, A);

const BOT_ENV = { CROW_ACTOR_KIND: "bot", CROW_ACTOR_BOT_ID: BOT };
const OWNER_ENV = { CROW_ACTOR_KIND: "owner" };

async function connect(server) {
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: "dataset-tie-pin-test", version: "0" });
  await client.connect(ct);
  return client;
}

const dashboard = await connect(await createDataDashboardServer(CORE, { actor, env: BOT_ENV }));
const dashboardOwner = await connect(await createDataDashboardServer(CORE, { actor, env: OWNER_ENV }));
const gis = await connect(createNominatimServer(CORE, { actor, env: BOT_ENV }));

function insertBackend(path, projectId = A, name = "tie") {
  const d = raw();
  try {
    return Number(d.prepare(
      "INSERT INTO data_backends (project_id, name, backend_type, connection_ref, status) VALUES (?, ?, 'sqlite', ?, 'connected')",
    ).run(projectId, name, JSON.stringify({ path })).lastInsertRowid);
  } finally { d.close(); }
}

/** The pin of a file other than the one a reader will check (an injected swap). */
function pinOf(path) {
  const st = statSync(path);
  return { dev: st.dev, ino: st.ino };
}

// --------------------------------------------------------- 1. hard links

test("a hard link in the caller's own databases folder is refused for a bot, read and write", async () => {
  const id = insertBackend(A_LINK_TO_B);
  const read = await dashboard.callTool({ name: "crow_data_schema", arguments: { backend_id: id } });
  assert.ok(read.isError, text(read));
  assert.equal(read.content.some((c) => /r0|r1|r2|r3|r4/.test(c.text || "")), false, "rows came back through a hard link");
  assert.match(text(read), /hard link/);
  const query = await dashboard.callTool({ name: "crow_data_query", arguments: { backend_id: id, sql: "SELECT * FROM t" } });
  assert.ok(query.isError, text(query));
  assert.match(text(query), /hard link/);
  // The writer (nominatim's batch geocoder) refuses it too.
  const write = await gis.callTool({
    name: "crow_gis_batch_geocode",
    arguments: { backend_id: id, table: "t", address_column: "v", limit: 1 },
  });
  assert.ok(write.isError, text(write));
  assert.match(text(write), /hard link/);
  // Nothing was altered in B's file through the link.
  const d = new Database(B_DB, { readonly: true });
  try {
    assert.equal(d.prepare("SELECT COUNT(*) AS n FROM t WHERE lat IS NOT NULL").get().n, 0);
  } finally { d.close(); }
});

test("the owner's own read of a linked file is unchanged (the owner files these rows)", async () => {
  const id = insertBackend(A_LINK_TO_B);
  const owner = await dashboardOwner.callTool({ name: "crow_data_schema", arguments: { backend_id: id } });
  assert.ok(!owner.isError, text(owner));
});

test("a tied caller cannot reach an unlinked file through a hard link of its own either", () => {
  // The rule is the file's link count, decided by the one path helper every reader shares.
  assert.equal(ds.resolveDatasetPath(A_LINK_TO_B, { projectId: A }).ok, false);
  assert.equal(ds.resolveDatasetPath(A_LINK_TO_B, { projectId: A }).reason, ds.DATASET_HARD_LINK);
  assert.equal(ds.resolveDatasetPath(A_LINK_TO_B, { managedOnly: true }).reason, ds.DATASET_HARD_LINK);
  // The owner's read rule is untouched: the same file is a dataset by path alone.
  assert.equal(ds.resolveDatasetPath(A_LINK_TO_B).ok, true);
});

// ------------------------------------------------- 2/3. the pin, and the child

test("the engine refuses a file that is not the one that was checked (the pin)", async () => {
  const checked = qe.resolveBackendDataset({ project_id: A, connection_ref: JSON.stringify({ path: A_DB }) }, { projectId: A });
  assert.deepEqual(checked.expect, pinOf(A_DB));
  // The file that was checked reads.
  const ok = await qe.executeReadQuery(checked.path, "SELECT COUNT(*) AS n FROM t", 10, { expect: checked.expect, projectId: A });
  assert.equal(ok.rows[0].n, 2);
  // A pin of ANOTHER file is a swap between the check and the open: refused, and no rows come back.
  await assert.rejects(
    qe.executeReadQuery(checked.path, "SELECT COUNT(*) AS n FROM t", 10, { expect: pinOf(B_DB), projectId: A }),
    (err) => { assert.equal(err.message, ds.DATASET_FILE_CHANGED); return true; },
  );
  // …and the schema read pins the same way.
  await assert.rejects(
    qe.getSchema(checked.path, { expect: pinOf(B_DB), projectId: A }),
    (err) => { assert.equal(err.message, ds.DATASET_FILE_CHANGED); return true; },
  );
});

test("a managed WRITE pins the file too, and confirms it after SQLite has opened it", () => {
  const db = ds.openManagedDatasetWritable(A_DB, { projectId: A, expect: pinOf(A_DB) });
  db.close();
  assert.throws(() => ds.openManagedDatasetWritable(A_DB, { projectId: A, expect: pinOf(B_DB) }), /Dataset file changed since it was checked\./);
  // A hard-linked target is refused by the writer's own link rule.
  assert.throws(() => ds.openManagedDatasetWritable(A_LINK_TO_B, { projectId: A }), /hard link/);
  // A managed write is tied to the project it is given, not to "any project's databases folder".
  assert.throws(() => ds.openManagedDatasetWritable(B_DB, { projectId: A }), /another project/);
});

test("the query CHILD re-applies the caller's tie to the path it opens", async () => {
  // B's own file, handed to the engine under A's tie: the child refuses it (the parent already would).
  await assert.rejects(
    ds.runReadOnlyQueryAsync(B_DB, "SELECT COUNT(*) AS n FROM t", { projectId: A }),
    (err) => { assert.match(err.message, /another project/); return true; },
  );
  // The shared datasets/ folder is not available to a tied caller in the child either.
  const shared = makeDataset(join(DATA, "datasets", "shared.db"), 1);
  await assert.rejects(
    ds.runReadOnlyQueryAsync(shared, "SELECT COUNT(*) AS n FROM t", { projectId: A }),
    (err) => { assert.match(err.message, /datasets\//); return true; },
  );
  await assert.rejects(
    ds.readDatasetSchemaAsync(B_DB, { projectId: A }),
    (err) => { assert.match(err.message, /another project/); return true; },
  );
  // The owner's rule (no tie) still reaches both folders.
  assert.equal((await ds.runReadOnlyQueryAsync(B_DB, "SELECT COUNT(*) AS n FROM t", { sharedAllowed: true })).rows[0].n, 5);
  assert.equal((await ds.runReadOnlyQueryAsync(shared, "SELECT COUNT(*) AS n FROM t", { sharedAllowed: true })).rows[0].n, 1);
});

// -------------------------------------------------- 4. the public chart route

const app = express();
app.use((await import("../servers/gateway/routes/blog-embed-api.js")).blogEmbedApiRouter());
let httpServer;
let base;
let sectionId;

before(async () => {
  const d = raw();
  try {
    const postId = Number(d.prepare(
      "INSERT INTO blog_posts (slug, title, content, status, visibility) VALUES ('tie-pin-chart', 'Tie', 'body', 'published', 'public')",
    ).run().lastInsertRowid);
    // The case study is filed under project A; the tests below file backends under A and under B.
    const studyId = Number(d.prepare(
      "INSERT INTO data_case_studies (project_id, title) VALUES (?, 'Tie study')",
    ).run(A).lastInsertRowid);
    d.prepare("UPDATE data_case_studies SET blog_post_id = ? WHERE id = ?").run(postId, studyId);
    sectionId = Number(d.prepare(
      "INSERT INTO data_case_study_sections (case_study_id, section_type, sort_order, title, sql, config) VALUES (?, 'chart', 0, 'Chart', 'SELECT * FROM t', ?)",
    ).run(studyId, JSON.stringify({ backend_id: 1 })).lastInsertRowid);
  } finally { d.close(); }

  const s = http.createServer(app);
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  httpServer = s;
  base = `http://127.0.0.1:${s.address().port}`;
});

after(() => httpServer?.close());

function sectionBackend(backendId) {
  const d = raw();
  try {
    d.prepare("UPDATE data_case_study_sections SET config = ? WHERE id = ?").run(JSON.stringify({ backend_id: backendId }), sectionId);
  } finally { d.close(); }
}

const fetchChart = () => fetch(`${base}/blog/api/chart/${sectionId}/data.json`, { headers: { "Tailscale-Funnel-Request": "?1" } });

test("the public chart reads a backend filed under ITS case study's project, and nothing else", async () => {
  const ok = insertBackend(A_DB);
  sectionBackend(ok);
  const res = await fetchChart();
  assert.equal(res.status, 200);
  assert.equal((await res.json()).row_count, 2);

  // A backend filed under ANOTHER project: the equality between the backend's project and the case
  // study's is required, so it answers exactly as a missing backend does.
  const other = insertBackend(B_DB, B);
  sectionBackend(other);
  const refused = await fetchChart();
  assert.equal(refused.status, 500);
  assert.deepEqual(await refused.json(), { error: "backend_unavailable" });

  // The same project, but a hard link to another project's file: the tie passes and the link rule
  // stops it.
  const linked = insertBackend(A_LINK_TO_B, A);
  sectionBackend(linked);
  const viaLink = await fetchChart();
  assert.equal(viaLink.status, 500);
  assert.deepEqual(await viaLink.json(), { error: "backend_unavailable" });
});