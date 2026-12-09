/**
 * The dataset tie is the CALLER, and the caller is read by an actor contract.
 *
 * Round 2 of the dataset-backend tie. `data_backends` is bot-writable crow.db, so neither a row's
 * `project_id` nor its stored path is trustworthy together: whoever repoints one can repoint the other.
 * The tie is therefore the CALLER's own project, and the two add-on servers that read a backend
 * (`bundles/data-dashboard/server/`, `bundles/nominatim/server/`) now read their caller the way every
 * other Crow server does — `actorFromEnv(process.env)` + `resolveCallActor`, injected by their entry
 * point (the Studio pattern) — instead of treating everybody as unidentified.
 *
 * What this file pins:
 *   1. `datasetCallerScope` — the OWNER is only an actor that came from `CROW_ACTOR_KIND=owner`. No
 *      actor env, a bot, the unverified bot, a peer, a grant with no live project: never the owner, and
 *      a caller with no project of its own gets `projectId: null` (every reader refuses).
 *   2. `crow_data_create_database` — a non-owner may only name its own project, and naming another one
 *      is refused BEFORE anything is created (no database file, no backend row). The owner is
 *      unchanged.
 *   3. `crow_data_list_databases` — a non-owner sees only the rows filed under its own project, and
 *      never a row's absolute path when the file is not in that project's `databases/` folder. The
 *      owner is unchanged.
 *
 * Harness: a scratch HOME / data dir set BEFORE any app import, a real crow.db from
 * scripts/init-db.js, and the bundle servers over the SDK's in-memory transport, each built with the
 * env its entry point would hand it.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";

const ROOT = join(import.meta.dirname, "..");
const HOME = mkdtempSync(join(tmpdir(), "crow-dataset-tie-actor-"));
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
const { createDbClient } = await import("../servers/db.js");
const actor = await import("../servers/research/actor.js");
const ds = await import("../servers/shared/sqlite-datasets.js");
const { createDataDashboardServer } = await import("../bundles/data-dashboard/server/server.js");

const text = (r) => (r.content || []).map((c) => c.text).join("\n");
const raw = () => new Database(CORE);

function makeDataset(path, rows = 2) {
  mkdirSync(join(path, ".."), { recursive: true });
  const d = new Database(path);
  d.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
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

const BOT = "tie-actor-bot";
const HOMELESS_BOT = "tie-actor-no-home";
raw().prepare("INSERT INTO pi_bot_defs (bot_id, display_name, definition, enabled, project_id) VALUES (?, 'Tie Actor Bot', '{}', 1, ?)").run(BOT, A);
raw().prepare("INSERT INTO pi_bot_defs (bot_id, display_name, definition, enabled, project_id) VALUES (?, 'No Home', '{}', 1, NULL)").run(HOMELESS_BOT);

const BOT_ENV = { CROW_ACTOR_KIND: "bot", CROW_ACTOR_BOT_ID: BOT };
const HOMELESS_ENV = { CROW_ACTOR_KIND: "bot", CROW_ACTOR_BOT_ID: HOMELESS_BOT };
const OWNER_ENV = { CROW_ACTOR_KIND: "owner" };

const db = createDbClient(CORE);
/** The scope the bundle servers compute for one env (no per-call narrowing here). */
const scopeOf = (env, extra) => ds.datasetCallerScope(db, actor.resolveCallActor(actor.actorFromEnv(env), extra));

async function connect(options) {
  const server = await createDataDashboardServer(CORE, options);
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: "dataset-tie-actor-test", version: "0" });
  await client.connect(ct);
  return client;
}

const botClient = await connect({ actor, env: BOT_ENV });
const homelessClient = await connect({ actor, env: HOMELESS_ENV });
const ownerClient = await connect({ actor, env: OWNER_ENV });
const unknownClient = await connect({});

function insertBackend(path, projectId = A, name = "tie") {
  const d = raw();
  try {
    return Number(d.prepare(
      "INSERT INTO data_backends (project_id, name, backend_type, connection_ref, status) VALUES (?, ?, 'sqlite', ?, 'connected')",
    ).run(projectId, name, JSON.stringify({ path })).lastInsertRowid);
  } finally { d.close(); }
}

function backendByName(name) {
  const d = raw();
  try { return d.prepare("SELECT id, project_id, connection_ref FROM data_backends WHERE name = ?").all(name); } finally { d.close(); }
}

// -------------------------------------------------------- 1. the actor contract

test("the owner is ONLY the owner marker; every other actor is a non-owner that knows its own project or none", async () => {
  assert.deepEqual(await scopeOf(OWNER_ENV), { owner: true, projectId: null });

  // A bot's verified home is its project.
  assert.deepEqual(await scopeOf(BOT_ENV), { owner: false, projectId: A });
  // A bot whose definition names no project has none.
  assert.deepEqual(await scopeOf(HOMELESS_ENV), { owner: false, projectId: null });
  // No actor env at all: `unknown` — never the owner, and no project.
  assert.deepEqual(await scopeOf({}), { owner: false, projectId: null });
  // The engine's bot-session marker without a usable bot id is the UNVERIFIED bot: still nothing.
  assert.deepEqual(await scopeOf({ CROW_BOT_SESSION: HOMELESS_BOT }), { owner: false, projectId: null });
  assert.deepEqual(await scopeOf({ CROW_BOT_SESSION: "someone-else", CROW_ACTOR_KIND: "bot", CROW_ACTOR_BOT_ID: BOT }), { owner: false, projectId: null });
  // A bot id that names no verified definition is no project either.
  assert.deepEqual(await scopeOf({ CROW_ACTOR_KIND: "bot", CROW_ACTOR_BOT_ID: "never-heard-of-it" }), { owner: false, projectId: null });

  // A connected session's grant takes its project from the verified grant, and only while that project
  // is live. A call cannot produce a grant (`resolveCallActor`'s `_meta` branch builds bots only), so
  // this is the shape the grant doors build.
  assert.deepEqual(await ds.datasetCallerScope(db, { kind: "grant", id: "g1", projectId: A }), { owner: false, projectId: A });
  assert.deepEqual(await ds.datasetCallerScope(db, { kind: "grant", id: "g1", projectId: 999_999 }), { owner: false, projectId: null });

  // The legacy `session` spelling is the operator's, and a call can only ever NARROW an owner — never
  // widen a bot. Both are decided by `resolveCallActor` before the scope is computed.
  assert.equal(actor.isOwner({ kind: "session" }), true);
  const narrowed = actor.resolveCallActor(actor.actorFromEnv(OWNER_ENV), { _meta: { "crow/actor": { kind: "bot", id: BOT } } });
  assert.equal(actor.isOwner(narrowed), false);
  assert.deepEqual(await ds.datasetCallerScope(db, narrowed), { owner: false, projectId: A });
  // A forwarded peer actor is not the owner and names no bot.
  const peer = actor.resolveCallActor(actor.actorFromEnv(OWNER_ENV), { authInfo: { token: "peer-instance" } });
  assert.equal(actor.isOwner(peer), false);
  assert.deepEqual(await ds.datasetCallerScope(db, peer), { owner: false, projectId: null });
});

test("a non-owner reads its own project's file and nothing else; the owner keeps both folders", async () => {
  const own = insertBackend(A_DB);
  assert.ok(!(await botClient.callTool({ name: "crow_data_schema", arguments: { backend_id: own } })).isError);
  // The shared folder is the owner's.
  const shared = insertBackend(SHARED_DB);
  const refused = await botClient.callTool({ name: "crow_data_schema", arguments: { backend_id: shared } });
  assert.ok(refused.isError);
  assert.ok(!(await ownerClient.callTool({ name: "crow_data_schema", arguments: { backend_id: shared } })).isError);
  // A caller with no project of its own reads nothing — even its own row.
  const homeless = await homelessClient.callTool({ name: "crow_data_schema", arguments: { backend_id: own } });
  assert.ok(homeless.isError, text(homeless));
  assert.match(text(homeless), /no project of its own/);
  // …and neither does an unidentified copy of the server.
  const unknown = await unknownClient.callTool({ name: "crow_data_schema", arguments: { backend_id: own } });
  assert.ok(unknown.isError, text(unknown));
  assert.match(text(unknown), /no project of its own/);
});

// -------------------------------------------------- 2. crow_data_create_database

test("a bot creates a database in its own project only; another project is refused and nothing is written", async () => {
  const before = backendByName("bot-elsewhere").length;
  const r = await botClient.callTool({ name: "crow_data_create_database", arguments: { project_id: B, name: "bot-elsewhere" } });
  assert.ok(r.isError, text(r));
  assert.match(text(r), /only be created in the caller's own project/);
  assert.equal(backendByName("bot-elsewhere").length, before, "a refused create wrote a backend row");
  assert.equal(existsSync(join(DATA, "projects", String(B), "databases", "bot-elsewhere.db")), false, "a refused create wrote a file");

  const ok = await botClient.callTool({ name: "crow_data_create_database", arguments: { project_id: A, name: "bot-own" } });
  assert.ok(!ok.isError, text(ok));
  const rows = backendByName("bot-own");
  assert.equal(rows.length, 1);
  assert.equal(Number(rows[0].project_id), A);
  assert.deepEqual(JSON.parse(rows[0].connection_ref), { path: join(DATA, "projects", String(A), "databases", "bot-own.db") });
});

test("a caller with no project of its own creates nothing, and the owner is unchanged", async () => {
  for (const client of [homelessClient, unknownClient]) {
    const r = await client.callTool({ name: "crow_data_create_database", arguments: { project_id: A, name: "no-home" } });
    assert.ok(r.isError, text(r));
    assert.equal(backendByName("no-home").length, 0);
  }
  // The owner files its own rows, in whichever project it names.
  const owner = await ownerClient.callTool({ name: "crow_data_create_database", arguments: { project_id: B, name: "owner-any" } });
  assert.ok(!owner.isError, text(owner));
  const rows = backendByName("owner-any");
  assert.equal(rows.length, 1);
  assert.equal(Number(rows[0].project_id), B);
});

// -------------------------------------------------- 3. crow_data_list_databases

test("a bot lists only its own project's backends, and never another project's absolute path", async () => {
  insertBackend(A_DB, A, "list-a");
  insertBackend(B_DB, B, "list-b");
  insertBackend(B_DB, A, "list-a-pointing-at-b");
  insertBackend(SHARED_DB, A, "list-a-pointing-at-shared");

  const bot = await botClient.callTool({ name: "crow_data_list_databases", arguments: {} });
  const listed = text(bot);
  assert.match(listed, /list-a \(backend #/, listed);
  // A row filed under another project is not listed at all.
  assert.doesNotMatch(listed, /list-b \(backend #/);
  // A row filed under the bot's project but pointing outside it is listed WITHOUT its path.
  assert.match(listed, /list-a-pointing-at-b \(backend #/);
  assert.equal(listed.includes(B_DB), false, "the bot was shown another project's absolute path");
  assert.match(listed, /list-a-pointing-at-shared \(backend #/);
  assert.equal(listed.includes(SHARED_DB), false, "the bot was shown the shared folder's absolute path");
  // Its own file's path IS shown (it is in the bot's own databases folder).
  assert.equal(listed.includes(A_DB), true);

  // The owner's listing is what it always was: every row, with its path.
  const owner = text(await ownerClient.callTool({ name: "crow_data_list_databases", arguments: {} }));
  assert.match(owner, /list-b \(backend #/);
  assert.equal(owner.includes(B_DB), true);
  assert.equal(owner.includes(SHARED_DB), true);
});

test("a caller with no project of its own is shown no listing at all", async () => {
  for (const client of [homelessClient, unknownClient]) {
    const r = await client.callTool({ name: "crow_data_list_databases", arguments: {} });
    assert.match(text(r), /No SQLite databases registered/, text(r));
  }
});