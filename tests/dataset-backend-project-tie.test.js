/**
 * A NON-owner's dataset backend reads only its OWN project's databases.
 *
 * The finding: `crow_register_backend` stores a caller-chosen `connection_ref.path`, and
 * `servers/shared/sqlite-datasets.js` `resolveDatasetPath` accepted ANY
 * `<data>/projects/<id>/databases/<file>` plus anything in the shared `<data>/datasets/` folder — with
 * no tie to the caller's project. A bot could therefore register a backend on its home project that
 * read ANOTHER project's dataset (read-only), and `data_backends` is bot-writable crow.db, so the same
 * file could be pointed at with a direct UPDATE, without the tool at all.
 *
 * What this file pins:
 *   1. `resolveDatasetPath(p, { projectId, sharedAllowed })` — a tied path is
 *      `projects/<that id>/databases/…` exactly (segment 1 is the id as digits) and the shared
 *      `datasets/` folder is only allowed with `sharedAllowed: true`. Existing callers that pass
 *      neither keep today's behaviour.
 *   2. `datasetPathForBackendRow(row, { projectId })` — a stored row is judged against the CALLER's
 *      project (never the row's own `project_id`, which the same bot can rewrite together with the
 *      path); only the owner gets the shared folder, and the answer carries the device+inode of the
 *      file it checked so a reader can pin the open to it.
 *   3. `crow_register_backend` — a non-owner bot naming another project's file is refused and NOTHING
 *      is written (no backend row, no auto-created project); its own project's file works; the shared
 *      `datasets/` folder is refused for a bot and works for the owner; the owner's own registration
 *      is unchanged, another project's databases folder included.
 *
 * The readers of a stored path (the Data Dashboard's tools, the Nominatim GIS tools, the public blog
 * chart endpoint) are in tests/dataset-backend-project-tie-readers.test.js.
 *
 * Harness: a scratch HOME / data dir set BEFORE any app import (several modules resolve paths from
 * homedir() at call time), a real crow.db from scripts/init-db.js, and the project server over the
 * SDK's in-memory transport with the actor it would be built with in production.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";

const ROOT = join(import.meta.dirname, "..");
const HOME = mkdtempSync(join(tmpdir(), "crow-dataset-tie-"));
const DATA = join(HOME, ".crow", "data");
mkdirSync(DATA, { recursive: true });
process.env.HOME = HOME;
process.env.CROW_HOME = join(HOME, ".crow");
process.env.CROW_DATA_DIR = DATA;
process.env.CROW_DB_PATH = join(DATA, "crow.db");
after(() => rmSync(HOME, { recursive: true, force: true }));

execFileSync(process.execPath, ["scripts/init-db.js"], { cwd: ROOT, env: process.env, stdio: "pipe" });
const CORE = join(DATA, "crow.db");

const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { createProjectServer } = await import("../servers/research/server.js");
const ds = await import("../servers/shared/sqlite-datasets.js");

const text = (r) => (r.content || []).map((c) => c.text).join("\n");
const raw = () => new Database(CORE);

/** One dataset file: `CREATE TABLE t`, `rows` rows. */
function makeDataset(path, rows = 3) {
  mkdirSync(join(path, ".."), { recursive: true });
  const d = new Database(path);
  d.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
  const ins = d.prepare("INSERT INTO t (v) VALUES (?)");
  for (let i = 0; i < rows; i += 1) ins.run(`r${i}`);
  d.close();
  return path;
}

// Two projects and the three files every case below is about: A's own, B's own, and the shared folder.
const A = Number(raw().prepare("INSERT INTO project_spaces (name, slug, type) VALUES ('alpha', 'alpha', 'research')").run().lastInsertRowid);
const B = Number(raw().prepare("INSERT INTO project_spaces (name, slug, type) VALUES ('bravo', 'bravo', 'research')").run().lastInsertRowid);
const A_DB = makeDataset(join(DATA, "projects", String(A), "databases", "alpha.db"));
const B_DB = makeDataset(join(DATA, "projects", String(B), "databases", "bravo.db"));
const SHARED_DB = makeDataset(join(DATA, "datasets", "shared.db"));

/** A bot whose home project is A, the way the gate reads it (`pi_bot_defs.project_id`). */
const BOT = "tie-test-bot";
raw().prepare("INSERT INTO pi_bot_defs (bot_id, display_name, definition, enabled, project_id) VALUES (?, 'Tie Bot', '{}', 1, ?)")
  .run(BOT, A);

async function connect(actor) {
  const server = createProjectServer(CORE, { actor });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: "dataset-tie-test", version: "0" });
  await client.connect(ct);
  return client;
}

const bot = await connect({ kind: "bot", id: BOT });
const owner = await connect({ kind: "owner" });

const register = (client, args) => client.callTool({
  name: "crow_register_backend",
  arguments: { name: "tie", backend_type: "sqlite", ...args },
});

function backendRows(name = "tie") {
  const d = raw();
  try {
    return d.prepare("SELECT id, project_id, connection_ref, status FROM data_backends WHERE name = ?").all(name);
  } finally { d.close(); }
}

function projectCount() {
  const d = raw();
  try { return Number(d.prepare("SELECT COUNT(*) AS n FROM project_spaces").get().n); } finally { d.close(); }
}

// ------------------------------------------------------- 1. resolveDatasetPath

test("a project tie reaches THAT project's databases folder and nothing else", () => {
  // Its own project, by number and by the digits a folder name carries.
  assert.equal(ds.resolveDatasetPath(A_DB, { projectId: A }).ok, true);
  assert.equal(ds.resolveDatasetPath(A_DB, { projectId: String(A) }).ok, true);
  // Another project's database, even when the caller names the path itself.
  const other = ds.resolveDatasetPath(B_DB, { projectId: A });
  assert.equal(other.ok, false);
  assert.match(other.reason, /another project/);
  // The shared folder is the operator's: it needs sharedAllowed as well as the tie.
  const shared = ds.resolveDatasetPath(SHARED_DB, { projectId: A });
  assert.equal(shared.ok, false);
  assert.match(shared.reason, /datasets\//);
  assert.equal(ds.resolveDatasetPath(SHARED_DB, { projectId: A, sharedAllowed: true }).ok, true);
  // A folder name that only STARTS with the id is not the id.
  const prefixed = makeDataset(join(DATA, "projects", `${A}0`, "databases", "x.db"));
  assert.equal(ds.resolveDatasetPath(prefixed, { projectId: A }).ok, false, "a project id is compared whole");
});

test("a caller that passes neither projectId nor sharedAllowed keeps today's behaviour", () => {
  for (const p of [A_DB, B_DB, SHARED_DB]) {
    assert.equal(ds.resolveDatasetPath(p).ok, true, p);
  }
  // Crow's own databases stay refused under a tie too.
  assert.equal(ds.resolveDatasetPath(CORE, { projectId: A }).ok, false);
});

// ------------------------------------------- 2. datasetPathForBackendRow

test("a stored row is judged against the CALLER's project; only the owner gets the shared folder", () => {
  // The caller's project A, a row filed under A, and A's own file: readable, with the pin.
  const own = ds.datasetPathForBackendRow({ project_id: A, connection_ref: JSON.stringify({ path: A_DB }) }, { projectId: A });
  assert.equal(own.ok, true);
  assert.equal(own.path, ds.resolveDatasetPath(A_DB).path);
  assert.equal(typeof own.dev, "number");
  assert.equal(typeof own.ino, "number");

  // The row's own `project_id` is NOT the tie: a caller bound to A that hands in a row filed under B
  // is refused, even when the row's file is A's own.
  const filedElsewhere = ds.datasetPathForBackendRow({ project_id: B, connection_ref: JSON.stringify({ path: B_DB }) }, { projectId: A });
  assert.equal(filedElsewhere.ok, false);
  assert.match(filedElsewhere.reason, /another project/);
  const filedElsewhereOwnFile = ds.datasetPathForBackendRow({ project_id: B, connection_ref: JSON.stringify({ path: A_DB }) }, { projectId: A });
  assert.equal(filedElsewhereOwnFile.ok, false);
  assert.match(filedElsewhereOwnFile.reason, /another project/);

  // A row filed under the caller's project but pointing at another project's file is refused too.
  const otherFile = ds.datasetPathForBackendRow({ project_id: A, connection_ref: JSON.stringify({ path: B_DB }) }, { projectId: A });
  assert.equal(otherFile.ok, false);
  assert.match(otherFile.reason, /another project/);

  // A non-owner with NO project of its own is refused before anything is opened.
  const noHome = ds.datasetPathForBackendRow({ project_id: A, connection_ref: JSON.stringify({ path: A_DB }) });
  assert.equal(noHome.ok, false);
  assert.equal(noHome.reason, ds.DATASET_NO_HOME);

  const sharedRow = { project_id: A, connection_ref: JSON.stringify({ path: SHARED_DB }) };
  assert.equal(ds.datasetPathForBackendRow(sharedRow, { projectId: A }).ok, false);
  assert.equal(ds.datasetPathForBackendRow(sharedRow, { owner: true }).ok, true);
  // The owner's rule is unchanged: another project's databases folder included.
  assert.equal(ds.datasetPathForBackendRow({ project_id: A, connection_ref: JSON.stringify({ path: B_DB }) }, { owner: true }).ok, true);

  // Fail closed on anything that is not a row with a usable project.
  assert.equal(ds.datasetPathForBackendRow({ project_id: null, connection_ref: JSON.stringify({ path: A_DB }) }, { projectId: A }).ok, false);
  assert.equal(ds.datasetPathForBackendRow({ project_id: A, connection_ref: "not json" }, { projectId: A }).ok, false);
  assert.equal(ds.datasetPathForBackendRow({ project_id: A, connection_ref: "[]" }, { projectId: A }).ok, false);
  // … and on a stored path that is not absolute or does not exist.
  assert.equal(ds.datasetPathForBackendRow({ project_id: A, connection_ref: JSON.stringify({ path: "relative.db" }) }, { projectId: A }).ok, false);
  assert.equal(ds.datasetPathForBackendRow({ project_id: A, connection_ref: JSON.stringify({ path: join(DATA, "projects", String(A), "databases", "missing.db") }) }, { projectId: A }).ok, false);
});

// ------------------------------------------------ 3. crow_register_backend

test("a bot naming another project's database is refused and nothing is written", async () => {
  const before = { rows: backendRows().length, projects: projectCount() };
  const r = await register(bot, { connection_ref: JSON.stringify({ path: B_DB }) });
  assert.ok(r.isError, text(r));
  assert.match(text(r), /another project/);
  assert.equal(backendRows().length, before.rows, "a refused registration wrote a data_backends row");
  assert.equal(projectCount(), before.projects, "a refused registration created a project");
});

test("a bot naming another project's database is refused even when it names its own project", async () => {
  const before = { rows: backendRows().length, projects: projectCount() };
  const r = await register(bot, { project_id: A, connection_ref: JSON.stringify({ path: B_DB }) });
  assert.ok(r.isError, text(r));
  assert.equal(backendRows().length, before.rows);
  assert.equal(projectCount(), before.projects);
});

test("a bot registering on a project that is not its home is refused by the gate", async () => {
  const before = backendRows().length;
  const r = await register(bot, { project_id: B, connection_ref: JSON.stringify({ path: B_DB }) });
  assert.ok(r.isError, text(r));
  assert.equal(backendRows().length, before);
});

test("a bot's own project's database registers, filed under that project", async () => {
  const own = makeDataset(join(DATA, "projects", String(A), "databases", "bot-own.db"), 2);
  const r = await register(bot, { name: "bot-own", connection_ref: JSON.stringify({ path: own }) });
  assert.ok(!r.isError, text(r));
  const rows = backendRows("bot-own");
  assert.equal(rows.length, 1);
  assert.equal(Number(rows[0].project_id), A);
  assert.equal(rows[0].status, "connected");
  assert.deepEqual(JSON.parse(rows[0].connection_ref), { path: ds.resolveDatasetPath(own).path });
});

test("the shared datasets/ folder is refused for a bot and works for the owner", async () => {
  const before = backendRows("shared-file").length;
  const refused = await register(bot, { name: "shared-file", connection_ref: JSON.stringify({ path: SHARED_DB }) });
  assert.ok(refused.isError, text(refused));
  assert.match(text(refused), /datasets\//);
  assert.equal(backendRows("shared-file").length, before, "a bot's refused shared-folder row was written");

  const allowed = await register(owner, { name: "shared-file", connection_ref: JSON.stringify({ path: SHARED_DB }) });
  assert.ok(!allowed.isError, text(allowed));
  const rows = backendRows("shared-file");
  assert.equal(rows.length, 1);
  assert.deepEqual(JSON.parse(rows[0].connection_ref), { path: ds.resolveDatasetPath(SHARED_DB).path });
});

test("the owner's registration is unchanged: a project's databases folder, whichever project it is", async () => {
  // The owner files the rows, so the tool leaves their own choice alone — another project's databases
  // folder included. (A reader without an actor is a NON-owner; see the readers test.)
  const r = await register(owner, { name: "owner-other", project_id: A, connection_ref: JSON.stringify({ path: B_DB }) });
  assert.ok(!r.isError, text(r));
  const rows = backendRows("owner-other");
  assert.equal(rows.length, 1);
  assert.equal(Number(rows[0].project_id), A);
  assert.deepEqual(JSON.parse(rows[0].connection_ref), { path: ds.resolveDatasetPath(B_DB).path });
});

test("the owner's auto-created project is unchanged, and its own check still runs first", async () => {
  const before = projectCount();
  const r = await register(owner, { name: "owner-auto", connection_ref: JSON.stringify({ path: SHARED_DB }) });
  assert.ok(!r.isError, text(r));
  assert.equal(projectCount(), before + 1, "the owner's omitted project_id still auto-creates one");
  // … and a path the shared rule refuses writes nothing at all, auto-created project included.
  const refused = await register(owner, { name: "owner-bad", connection_ref: JSON.stringify({ path: join(DATA, "..", "elsewhere.db") }) });
  assert.ok(refused.isError, text(refused));
  assert.equal(projectCount(), before + 1, "a refused owner registration created a project");
  assert.equal(backendRows("owner-bad").length, 0);
});

test("an mcp_server registration is untouched by any of this", async () => {
  const r = await register(bot, { name: "mcp-still", backend_type: "mcp_server", connection_ref: JSON.stringify({ command: "node", args: ["x.js"] }) });
  assert.ok(!r.isError, text(r));
  const rows = backendRows("mcp-still");
  assert.equal(rows.length, 1);
  assert.equal(Number(rows[0].project_id), A);
});