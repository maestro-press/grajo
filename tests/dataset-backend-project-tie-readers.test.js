/**
 * A READER of a stored dataset path re-checks it against the BACKEND ROW's own project.
 *
 * `data_backends` is bot-writable crow.db, so the stored `connection_ref.path` proves nothing on its
 * own: a row can be repointed with a direct UPDATE, without any tool. Every reader of that path is
 * pinned here. The two add-on servers are spawned with an ACTOR (`CROW_ACTOR_KIND=owner` from the
 * gateway's own spawn, a bot from a bot's spawn — see tests/dataset-backend-project-tie-actor.test.js
 * for that contract); this file pins what each of them reads with a bot actor (home project A) and
 * with the owner:
 *
 *   - `bundles/data-dashboard/server/server.js` `resolveDbPath` — `crow_data_schema`,
 *     `crow_data_query` and `crow_data_preview`. A bot reads only `projects/<its home>/databases/…`,
 *     and the row must be filed under that project; the owner keeps the rule the panel always had.
 *   - `bundles/nominatim/server/server.js` `crow_gis_batch_geocode` and `crow_gis_create_geojson` —
 *     same reachability, same rule (the writer is `managedOnly`).
 *   - `servers/gateway/routes/blog-embed-api.js` `resolveBackendPath` — the PUBLIC chart data
 *     endpoint of a published case-study section. An anonymous visitor is never the owner, so the
 *     shared `datasets/` folder is out of reach there as well; a section whose backend row names
 *     another project's database — or is filed under another project than its case study — answers
 *     the same `backend_unavailable` a missing backend does.
 *
 * The owner's own paths (the Data Dashboard panel, the GIS panel tab) read the row with the OWNER rule,
 * which is the rule those panels always had: `datasetPathForBackend(row, {owner: true})`.
 * `tests/dataset-backend-project-tie.test.js` pins the owner side of `crow_register_backend`.
 *
 * Harness: a scratch HOME / data dir set BEFORE any app import, a real crow.db from
 * scripts/init-db.js, the bundle servers over the SDK's in-memory transport, and the public router on a
 * loopback express server.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import http from "node:http";
import express from "express";
import Database from "better-sqlite3";

const ROOT = join(import.meta.dirname, "..");
const HOME = mkdtempSync(join(tmpdir(), "crow-dataset-tie-readers-"));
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
const { createDataDashboardServer } = await import("../bundles/data-dashboard/server/server.js");
const { createNominatimServer } = await import("../bundles/nominatim/server/server.js");
const ds = await import("../servers/shared/sqlite-datasets.js");

const text = (r) => (r.content || []).map((c) => c.text).join("\n");
const raw = () => new Database(CORE);

function makeDataset(path, rows = 3) {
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
const B_DB = makeDataset(join(DATA, "projects", String(B), "databases", "bravo.db"));
const SHARED_DB = makeDataset(join(DATA, "datasets", "shared.db"));
/** A bot whose home project is A, the way the gate reads it (`pi_bot_defs.project_id`). */
const BOT = "tie-readers-bot";
raw().prepare("INSERT INTO pi_bot_defs (bot_id, display_name, definition, enabled, project_id) VALUES (?, 'Tie Readers Bot', '{}', 1, ?)")
  .run(BOT, A);

/** A sqlite backend row filed under project A. The path is repointed by each test below. */
function insertBackend(path, projectId = A) {
  const d = raw();
  try {
    return Number(d.prepare(
      "INSERT INTO data_backends (project_id, name, backend_type, connection_ref, status) VALUES (?, 'tie', 'sqlite', ?, 'connected')",
    ).run(projectId, JSON.stringify({ path })).lastInsertRowid);
  } finally { d.close(); }
}

/** A DIRECT write to the row — the tool is not involved (crow.db is bot-writable). */
function repointBackend(id, path) {
  const d = raw();
  try { d.prepare("UPDATE data_backends SET connection_ref = ? WHERE id = ?").run(JSON.stringify({ path }), id); } finally { d.close(); }
}

async function connect(server) {
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: "dataset-tie-readers-test", version: "0" });
  await client.connect(ct);
  return client;
}

// The two servers read their caller from the env their entry point hands them, so every case below
// names it explicitly: a bot whose home is A, and the operator (`CROW_ACTOR_KIND=owner`).
const actorModule = await import("../servers/research/actor.js");
const BOT_ENV = { CROW_ACTOR_KIND: "bot", CROW_ACTOR_BOT_ID: BOT };
const OWNER_ENV = { CROW_ACTOR_KIND: "owner" };

// The Data Dashboard's client also initialises the bundle's own tables (case studies, sections, saved
// items) in crow.db, which the public chart endpoint below reads.
const dashboard = await connect(await createDataDashboardServer(CORE, { actor: actorModule, env: BOT_ENV }));
const gis = await connect(createNominatimServer(CORE, { actor: actorModule, env: BOT_ENV }));
const dashboardOwner = await connect(await createDataDashboardServer(CORE, { actor: actorModule, env: OWNER_ENV }));
const gisOwner = await connect(createNominatimServer(CORE, { actor: actorModule, env: OWNER_ENV }));
// …and the same servers with NO actor helpers at all: an unidentified caller is not the owner.
const dashboardUnknown = await connect(await createDataDashboardServer(CORE));

// ------------------------------------------------------ the Data Dashboard reader

test("Data Dashboard: its own project's database reads, another project's does not", async () => {
  const id = insertBackend(A_DB);
  const ok = await dashboard.callTool({ name: "crow_data_schema", arguments: { backend_id: id } });
  assert.ok(!ok.isError, text(ok));
  assert.match(text(ok), /\bt \(3 rows\)/);

  repointBackend(id, B_DB);
  for (const [tool, args] of [
    ["crow_data_schema", { backend_id: id }],
    ["crow_data_query", { backend_id: id, sql: "SELECT * FROM t" }],
    ["crow_data_preview", { backend_id: id, table: "t" }],
  ]) {
    const r = await dashboard.callTool({ name: tool, arguments: args });
    assert.ok(r.isError, `${tool}: ${text(r)}`);
    assert.match(text(r), /another project/, tool);
    assert.doesNotMatch(text(r), /r0|r1/, `${tool} answered rows from another project`);
  }
});

test("Data Dashboard: a row RE-FILED under another project is refused even when the file stays put", async () => {
  // The finding: the row's own `project_id` cannot be the tie, because whoever repoints the path can
  // repoint the project with it. Both halves are checked; here the path is A's own file and the row
  // says it belongs to B.
  const id = insertBackend(A_DB);
  const d = raw();
  try { d.prepare("UPDATE data_backends SET project_id = ? WHERE id = ?").run(B, id); } finally { d.close(); }
  const r = await dashboard.callTool({ name: "crow_data_schema", arguments: { backend_id: id } });
  assert.ok(r.isError, text(r));
  assert.match(text(r), /another project/);
  // …and the owner reads it (the owner files the rows).
  const ownerRow = await dashboardOwner.callTool({ name: "crow_data_schema", arguments: { backend_id: id } });
  assert.ok(!ownerRow.isError, text(ownerRow));
});

test("Data Dashboard: the shared datasets/ folder is the owner's; a bot and an unidentified caller get nothing", async () => {
  const id = insertBackend(A_DB);
  repointBackend(id, SHARED_DB);
  const r = await dashboard.callTool({ name: "crow_data_schema", arguments: { backend_id: id } });
  assert.ok(r.isError, text(r));
  assert.match(text(r), /datasets\//);
  // The owner keeps the rule it always had: the shared folder is readable.
  const owner = await dashboardOwner.callTool({ name: "crow_data_schema", arguments: { backend_id: id } });
  assert.ok(!owner.isError, text(owner));
  // A copy with no actor helpers at all cannot name a caller, so it is not the owner either.
  const unknown = await dashboardUnknown.callTool({ name: "crow_data_schema", arguments: { backend_id: id } });
  assert.ok(unknown.isError, text(unknown));
  assert.match(text(unknown), /no project of its own/);
});

// ------------------------------------------------------------- the GIS reader

test("Nominatim GIS: the geojson reader refuses a row repointed at another project's database", async () => {
  const id = insertBackend(A_DB);
  const ok = await gis.callTool({ name: "crow_gis_create_geojson", arguments: { backend_id: id, sql: "SELECT * FROM t" } });
  assert.ok(!ok.isError, text(ok));
  assert.match(text(ok), /"type": "FeatureCollection"/);

  repointBackend(id, B_DB);
  const refused = await gis.callTool({ name: "crow_gis_create_geojson", arguments: { backend_id: id, sql: "SELECT * FROM t" } });
  assert.ok(refused.isError, text(refused));
  assert.match(text(refused), /another project/);
});

test("Nominatim GIS: the batch geocoder (a WRITER) refuses a row repointed at another project's database", async () => {
  const id = insertBackend(A_DB);
  repointBackend(id, B_DB);
  const refused = await gis.callTool({
    name: "crow_gis_batch_geocode",
    arguments: { backend_id: id, table: "t", address_column: "v", limit: 1 },
  });
  assert.ok(refused.isError, text(refused));
  assert.match(text(refused), /another project/);
  // Nothing was altered in the other project's file.
  const d = new Database(B_DB, { readonly: true });
  try {
    const cols = d.prepare("PRAGMA table_info(t)").all().map((c) => c.name);
    assert.equal(cols.includes("lat"), true, "the seeded file already has a lat column");
    assert.equal(d.prepare("SELECT COUNT(*) AS n FROM t WHERE lat IS NOT NULL").get().n, 0);
  } finally { d.close(); }
});

test("Nominatim GIS: the batch geocoder refuses a shared datasets/ file (writers may only touch a managed one)", async () => {
  const id = insertBackend(A_DB);
  repointBackend(id, SHARED_DB);
  const r = await gis.callTool({
    name: "crow_gis_batch_geocode",
    arguments: { backend_id: id, table: "t", address_column: "v", limit: 1 },
  });
  assert.ok(r.isError, text(r));
  assert.match(text(r), /datasets\/|only databases the Data Dashboard created/);
});

test("Nominatim GIS: the owner geocodes into its own project's managed database (the rule is unchanged)", async () => {
  const path = ds.createManagedDatabase(A, "geo-owner");
  const d = new Database(path);
  d.exec("CREATE TABLE places (addr TEXT)");
  d.prepare("INSERT INTO places (addr) VALUES ('x')").run();
  d.close();
  const id = insertBackend(path);
  const r = await gisOwner.callTool({
    name: "crow_gis_batch_geocode",
    arguments: { backend_id: id, table: "places", address_column: "addr", limit: 1 },
  });
  assert.ok(!r.isError, text(r));
});

// -------------------------------------------------- the PUBLIC chart endpoint

const app = express();
app.use((await import("../servers/gateway/routes/blog-embed-api.js")).blogEmbedApiRouter());
let httpServer;
let base;
let sectionId;

before(async () => {
  // A published, public post with one chart section whose backend is repointed by the tests below.
  const d = raw();
  try {
    const postId = Number(d.prepare(
      "INSERT INTO blog_posts (slug, title, content, status, visibility) VALUES ('tie-chart', 'Tie', 'body', 'published', 'public')",
    ).run().lastInsertRowid);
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

/** Point the published section's config at one backend row. */
function sectionBackend(backendId) {
  const d = raw();
  try {
    d.prepare("UPDATE data_case_study_sections SET config = ? WHERE id = ?").run(JSON.stringify({ backend_id: backendId }), sectionId);
  } finally { d.close(); }
}

test("the PUBLIC chart endpoint reads its backend only while the row is that project's own file", async () => {
  const id = insertBackend(A_DB);
  sectionBackend(id);

  const ok = await fetch(`${base}/blog/api/chart/${sectionId}/data.json`, { headers: { "Tailscale-Funnel-Request": "?1" } });
  assert.equal(ok.status, 200);
  const body = await ok.json();
  assert.equal(body.row_count, 3);
  assert.deepEqual(body.columns, ["id", "v", "lat", "lon"]);

  // A bot (or anything else that can write crow.db) repoints the row at another project's database.
  repointBackend(id, B_DB);
  const refused = await fetch(`${base}/blog/api/chart/${sectionId}/data.json`, { headers: { "Tailscale-Funnel-Request": "?1" } });
  assert.equal(refused.status, 500);
  assert.deepEqual(await refused.json(), { error: "backend_unavailable" });
});

test("the PUBLIC chart endpoint does not read the shared datasets/ folder either", async () => {
  const id = insertBackend(A_DB);
  sectionBackend(id);
  repointBackend(id, SHARED_DB);
  const r = await fetch(`${base}/blog/api/chart/${sectionId}/data.json`, { headers: { "Tailscale-Funnel-Request": "?1" } });
  assert.equal(r.status, 500);
  assert.deepEqual(await r.json(), { error: "backend_unavailable" });
});

// ------------------------------------------------------- the engine's own answer

test("the bundle's query engine checks the row itself, so a caller cannot skip the reader by path", async () => {
  const { datasetPathForBackend, resolveBackendDataset } = await import("../bundles/data-dashboard/server/query-engine.js");
  const row = { project_id: A, connection_ref: JSON.stringify({ path: B_DB }) };
  assert.throws(() => datasetPathForBackend(row, { projectId: A }), /another project/);
  assert.equal(datasetPathForBackend(row, { owner: true }), ds.resolveDatasetPath(B_DB).path);
  assert.equal(datasetPathForBackend({ project_id: A, connection_ref: JSON.stringify({ path: A_DB }) }, { projectId: A }), ds.resolveDatasetPath(A_DB).path);
  // The answer carries the pin a reader hands to the engine.
  const checked = resolveBackendDataset({ project_id: A, connection_ref: JSON.stringify({ path: A_DB }) }, { projectId: A });
  const st = statSync(A_DB);
  assert.deepEqual(checked.expect, { dev: st.dev, ino: st.ino });
  // …and a caller with no project of its own gets nothing.
  assert.throws(() => datasetPathForBackend({ project_id: A, connection_ref: JSON.stringify({ path: A_DB }) }), /no project of its own/);
});