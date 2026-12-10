/**
 * #95 PR 2 — THE BOARD GRANT DOOR: `/session/board/mcp` (design §5 "Per door" → board, §9.4, §10.2).
 *
 * A connected session's grant reaches the board server the owner's `/board` mount serves, through the
 * PR 1 admission chain (`servers/gateway/session-grant-auth.js`) and the door module
 * (`servers/gateway/session-grant-doors.js`). What this file pins:
 *
 *   SCOPE      the project list is exactly the grant's project; another project's card reads as
 *              missing, its board is an empty list, and creating outside the project is refused;
 *   VERBS      the eleven verbs the agent board token gets work, and every owner verb answers
 *              `agent_refused` — the grant's doors do not buy it an owner surface;
 *   ACTOR      `resolveActor` has an explicit `grant` branch (attribution `grant:<id>`, never the
 *              owner, never `session`), and the writes it makes are attributed to the grant;
 *   GUARDS     the board's owner-only guards (`assertNotBot`, `assertNotBotOrAgent`) are POSITIVE
 *              (`isOwner`) and therefore refuse a grant;
 *   DOORS      a grant without `board` in `doors` is a 401, a relayed socket is a 401, and a
 *              Funnel-marked request never reaches the mount.
 */
import { markBotDefPreEra } from "./helpers/bot-def-pre-era.mjs";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";

// The environment a gateway boot would have, set BEFORE any app module is imported (they resolve
// CROW_HOME / the tasks.db path at load).
const MIGRATIONS_DIR = join(import.meta.dirname, "..", "scripts", "migrations");
const savedEnv = { CROW_HOME: process.env.CROW_HOME, CROW_DATA_DIR: process.env.CROW_DATA_DIR, HOME: process.env.HOME };

const root = mkdtempSync(join(tmpdir(), "session-grant-board-"));
const CROW_HOME = join(root, "crow");
const DATA = join(root, "data");
mkdirSync(CROW_HOME, { recursive: true });
mkdirSync(DATA, { recursive: true });
process.env.HOME = join(root, "home");
process.env.CROW_HOME = CROW_HOME;
process.env.CROW_DATA_DIR = DATA;
delete process.env.CROW_DB_PATH;
process.env.CROW_DISABLE_INSTANCE_SYNC = "1";

const { runMigrations } = await import("../scripts/migrations/runner.mjs");
const { createDbClient } = await import("../servers/db.js");
const { SessionManager } = await import("../servers/gateway/session-manager.js");
const board = await import("../servers/gateway/board-mcp.js");
const { resolveActor, assertNotBot, assertNotBotOrAgent, AGENT_TOOLS } = board;
const { initGatewayActorKey, verifyBoardActorSig, verifyBoardThreadActorSig } = await import("../scripts/pi-bots/actor-sig.mjs");
const { actorLabel } = await import("../servers/research/actor.js");
const { RELAY_SOURCE_V4 } = await import("../servers/shared/bot-doors.js");
const grantsModule = await import("../servers/shared/session-grants.js");
const tokenMacModule = await import("../servers/shared/token-mac.js");
const authModule = await import("../servers/gateway/session-grant-auth.js");
const doorsModule = await import("../servers/gateway/session-grant-doors.js");
const peerModule = await import("../servers/shared/peer-class.js");
const { default: express } = await import("express");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");

const TEST_TIMEOUT = 60_000;
const UNAUTHORIZED = { jsonrpc: "2.0", id: null, error: { code: -32001, message: "unauthorized" } };

const state = { servers: [], clients: [], managers: [] };
const M = {
  grants: grantsModule, tokenMac: tokenMacModule, auth: authModule, doors: doorsModule, peer: peerModule,
  sessions: { SessionManager }, express,
};
let db = null;       // crow.db
let tdb = null;      // tasks.db
let base = null;
const A = { id: 1, uuid: "uuid-alpha", slug: "alpha" };
const B = { id: 2, uuid: "uuid-bravo", slug: "bravo" };

/** One scratch pair of stores: a crow.db the grant chain verifies projects from, and a tasks.db. */
function fixture() {
  const dir = mkdtempSync(join(root, "store-"));
  const dbPath = join(dir, "crow.db");
  const tasksDbPath = join(dir, "tasks.db");
  const c = new Database(dbPath);
  c.exec("CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL, sha TEXT)");
  for (const id of ["0001-board-stages", "0002-board-defs", "0003-tracker-convergence"]) {
    c.prepare("INSERT INTO schema_migrations (id, applied_at) VALUES (?, datetime('now'))").run(id);
  }
  c.exec(`CREATE TABLE project_spaces (id INTEGER PRIMARY KEY, uuid TEXT, name TEXT, slug TEXT, archived_at TEXT, status TEXT DEFAULT 'active', type TEXT DEFAULT 'general');
    CREATE TABLE project_audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER, actor_type TEXT, actor_id TEXT, action TEXT, target TEXT, payload TEXT, created_at TEXT DEFAULT (datetime('now')));
    CREATE TABLE bot_jobs (job_id TEXT PRIMARY KEY, bot_id TEXT, card_id INTEGER, card_action TEXT, status TEXT, worker_pid INTEGER, started_at TEXT);
    CREATE TABLE bot_sessions (id INTEGER PRIMARY KEY AUTOINCREMENT, bot_id TEXT, card_id INTEGER, status TEXT, pi_session_dir TEXT, updated_at TEXT DEFAULT (datetime('now')));
    CREATE TABLE dashboard_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT DEFAULT (datetime('now')));
    CREATE TABLE dashboard_settings_overrides (key TEXT NOT NULL, instance_id TEXT NOT NULL, value TEXT NOT NULL,
      updated_at TEXT DEFAULT (datetime('now')), lamport_ts INTEGER DEFAULT 0, PRIMARY KEY (key, instance_id));
    CREATE TABLE notifications (id INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT NOT NULL DEFAULT 'system',
      source TEXT, title TEXT NOT NULL, body TEXT, priority TEXT DEFAULT 'normal', action_url TEXT, metadata TEXT,
      is_read INTEGER DEFAULT 0, is_dismissed INTEGER DEFAULT 0, snoozed_until TEXT, schedule_id INTEGER,
      expires_at TEXT, created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now')));
    INSERT INTO project_spaces (id, uuid, name, slug) VALUES (1, 'uuid-alpha', 'Alpha', 'alpha'), (2, 'uuid-bravo', 'Bravo', 'bravo');`);
  c.close();
  const t = new Database(tasksDbPath);
  t.exec(`CREATE TABLE tasks_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, description TEXT,
    status TEXT NOT NULL DEFAULT 'pending', priority INTEGER DEFAULT 3,
    due_date TEXT, phase TEXT, owner TEXT, tags TEXT, parent_id INTEGER,
    project_id INTEGER, assigned_bot TEXT, plan_ref TEXT, stage TEXT,
    board_id INTEGER, bot_id TEXT, action_needed TEXT, next_followup_date TEXT,
    processing_lease TEXT, processing_lease_status TEXT,
    created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now')),
    completed_at TEXT, data_json TEXT NOT NULL DEFAULT '{}');
  CREATE TABLE board_defs (id INTEGER PRIMARY KEY AUTOINCREMENT, slug TEXT UNIQUE,
    project_id INTEGER UNIQUE, display_name TEXT NOT NULL, status_values TEXT NOT NULL,
    terminal_values TEXT NOT NULL, fields_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now')))`);
  t.close();
  return { dbPath, tasksDbPath };
}

after(async () => {
  for (const c of state.clients) { try { await c.client?.close(); } catch { /* ignore */ } }
  for (const manager of state.managers) { try { await manager.closeAll(); } catch { /* ignore */ } }
  for (const server of state.servers) {
    await new Promise((resolve) => {
      let settled = false;
      const done = () => { if (!settled) { settled = true; resolve(); } };
      try { server.closeAllConnections?.(); } catch { /* never listened */ }
      try { server.close(done); } catch { done(); }
      setTimeout(done, 2000).unref?.();
    });
  }
  try { tdb?.close(); } catch { /* ignore */ }
  try { db?.close(); } catch { /* ignore */ }
  await new Promise((resolve) => setTimeout(resolve, 0));
  try { rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
  for (const k of Object.keys(savedEnv)) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
});

before(async () => {
  markBotDefPreEra(CROW_HOME);
  mkdirSync(join(CROW_HOME, "secrets"), { recursive: true, mode: 0o700 });
  M.tokenMac.ensureKey({ crowHome: CROW_HOME, allowCreate: true, mirrorConverted: false, h1ValuesExist: false });

  const f = fixture();
  state.dbPath = f.dbPath;
  state.tasksDbPath = f.tasksDbPath;
  await runMigrations({ migrationsDir: MIGRATIONS_DIR, dbPath: f.dbPath, tasksDbPath: f.tasksDbPath, sha: "test", log: () => {} });
  db = createDbClient(f.dbPath);
  tdb = createDbClient(f.tasksDbPath);
  await tdb.execute({
    sql: "INSERT INTO board_defs (slug, display_name, status_values, terminal_values, fields_json) VALUES ('intake', 'Intake', ?, ?, '[]')",
    args: ['["pending","in_progress","done"]', '["done"]'],
  });

  initGatewayActorKey();
  base = await startGateway();
});

const createDb = () => createDbClient(state.dbPath);

/** The app the gateway boots for this door: peer classification, the admission chain, the mount. */
async function startGateway() {
  const app = M.express();
  app.use(M.express.json());
  app.use(M.peer.resolveClientMiddleware());
  app.use(M.auth.sessionGrantAuthMiddleware({
    createDb,
    store: (token) => M.grants.findSessionGrantByToken(token, { crowHome: CROW_HOME }),
    projectCheck: (d, project) => M.grants.verifyGrantProject(d, project),
  }));
  const sessionManager = new M.sessions.SessionManager();
  state.managers.push(sessionManager);
  M.doors.mountSessionGrantBoardDoor({
    app, sessionManager,
    verifyActor: verifyBoardActorSig, verifyThread: verifyBoardThreadActorSig,
    tdb, cdb: db,
  });
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  state.servers.push(server);
  return `http://127.0.0.1:${server.address().port}`;
}

let labelCounter = 0;
/** One grant in the scratch store. */
async function issue({ doors = ["board"], project = A, label = null } = {}) {
  labelCounter += 1;
  M.grants.forgetSessionGrantIssueRate();
  const issued = await M.grants.issueSessionGrant({
    db,
    project: { id: Number(project.id), uuid: project.uuid, slug: project.slug },
    doors, audience: "loopback", holder: "local",
    label: label || `board case ${labelCounter}`,
    createdVia: "cli", at: Date.now(), crowHome: CROW_HOME,
  });
  assert.equal(issued.ok, true, issued.reason);
  M.grants.forgetSessionGrantCache();
  return issued;
}

/** A real MCP client on the board door, presenting one bearer. */
async function connect(bearer, { headers = {} } = {}) {
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/session/board/mcp`), {
    requestInit: { headers: { ...headers, Authorization: `Bearer ${bearer}` } },
  });
  const client = new Client({ name: "grant-board-test", version: "0" });
  state.clients.push({ client, transport });
  await client.connect(transport);
  return client;
}

const payload = (r) => (r?.content?.[0]?.text ? JSON.parse(r.content[0].text) : null);
const call = async (client, name, args = {}) => client.callTool({ name, arguments: args });

/** One raw initialize against the door (a refusal, a Funnel mark, a relayed socket). */
async function raw({ bearer = null, headers = {} } = {}) {
  const h = { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers };
  if (bearer) h.authorization = `Bearer ${bearer}`;
  const res = await fetch(`${base}/session/board/mcp`, {
    method: "POST",
    headers: h,
    body: JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "raw", version: "0" } },
    }),
  });
  let body = null;
  try { body = await res.json(); } catch { body = null; }
  return { status: res.status, body };
}

async function addCard(title, projectId, boardId = null) {
  const r = await tdb.execute({
    sql: "INSERT INTO tasks_items (title, status, project_id, board_id) VALUES (?, 'pending', ?, ?)",
    args: [title, projectId, boardId],
  });
  return Number(r.lastInsertRowid);
}

test("the door is in the grant's `doors`: a grant without it is the one fixed 401", { timeout: TEST_TIMEOUT }, async () => {
  const g = await issue({ doors: ["memory"] });
  const r = await raw({ bearer: g.token });
  assert.equal(r.status, 401);
  assert.deepEqual(r.body, UNAUTHORIZED);
  const ok = await raw({ bearer: (await issue({ doors: ["board"] })).token });
  assert.notEqual(ok.status, 401, "a grant whose doors name board is admitted");
});

test("a grant sees ONLY its project's cards (listing, boards, single reads)", { timeout: TEST_TIMEOUT }, async () => {
  const g = await issue();
  const home = await addCard("alpha card", A.id);
  const other = await addCard("bravo card", B.id);
  const tracker = await addCard("tracker item", null, 1);
  const client = await connect(g.token);
  try {
    const listed = payload(await call(client, "board_list_items", {}));
    const ids = listed.items.map((r) => r.id);
    assert.deepEqual(ids, [home], "exactly the grant's project cards, newest first");

    const boards = payload(await call(client, "board_list_boards", {})).boards;
    assert.deepEqual(boards.map((b) => b.slug), ["alpha"], "no other project, no tracker board");

    assert.equal(payload(await call(client, "board_list_items", { project_id: B.id })).count, 0, "another project lists nothing");
    assert.equal(payload(await call(client, "board_list_items", { slug: "intake" })).count, 0, "no tracker items");

    const outside = await call(client, "board_get_item", { id: other });
    assert.equal(outside.isError, true, "another project's card is refused");
    assert.match(outside.content[0].text, /not_found/);
    assert.equal((await call(client, "board_get_item", { id: tracker })).isError, true);
    for (const [name, args] of [
      ["board_update_item", { id: other, title: "x" }],
      ["board_move_item", { id: other, status: "done" }],
      ["board_archive_item", { id: other }],
      ["board_unarchive_item", { id: other }],
      ["board_get_plan", { item_id: other }],
    ]) {
      assert.equal((await call(client, name, args)).isError, true, `${name} outside the grant's project`);
    }
    // The in-scope card is fully writable.
    assert.equal((await call(client, "board_update_item", { id: home, title: "alpha, edited" })).isError, undefined);
    assert.equal(payload(await call(client, "board_move_item", { id: home, status: "in_progress" })).status, "in_progress");
    assert.equal((await call(client, "board_archive_item", { id: home })).isError, undefined);
    assert.equal((await call(client, "board_unarchive_item", { id: home })).isError, undefined);
    // Creating outside the project is refused; an omitted project is the grant's HOME.
    assert.equal((await call(client, "board_create_item", { title: "x", project_id: B.id })).isError, true);
    assert.equal((await call(client, "board_create_item", { title: "x", slug: "intake" })).isError, true, "no tracker items");
    const made = payload(await call(client, "board_create_item", { title: "created by a session" }));
    assert.ok(Number.isInteger(made.id));
    const row = (await tdb.execute({ sql: "SELECT project_id FROM tasks_items WHERE id=?", args: [made.id] })).rows[0];
    assert.equal(Number(row.project_id), A.id, "an omitted project_id lands in the grant's project");
    // A subtask under another project's card is refused.
    assert.equal((await call(client, "board_create_item", { title: "sub", parent_id: other })).isError, true);
  } finally {
    await client.close();
  }
});

test("the eleven agent verbs work and every owner verb answers agent_refused", { timeout: TEST_TIMEOUT }, async () => {
  assert.equal(AGENT_TOOLS.size, 11);
  const g = await issue();
  const card = await addCard("verb target", A.id);
  const client = await connect(g.token);
  try {
    const names = (await client.listTools()).tools.map((t) => t.name);
    for (const name of AGENT_TOOLS) assert.ok(names.includes(name), `${name} is offered`);

    // Every allowed verb answers a RESULT (never `agent_refused`).
    const decision = {
      question: "Ship it?", fingerprint: "board-door-fp", batch: "board-door-batch",
      options: [{ label: "Yes", consequence: "ships", recommended: true }, { label: "No", consequence: "waits" }],
    };
    const allowed = [
      ["board_list_boards", {}],
      ["board_list_items", {}],
      ["board_get_item", { id: card }],
      ["board_create_item", { title: "made by the session" }],
      ["board_update_item", { id: card, title: "edited" }],
      ["board_move_item", { id: card, status: "in_progress" }],
      ["board_archive_item", { id: card }],
      ["board_unarchive_item", { id: card }],
      ["board_ask_decision", { decision }],
      ["board_notify_decisions", { batch: "board-door-batch" }],
      ["board_get_plan", { item_id: card }],
    ];
    assert.equal(allowed.length, 11);
    for (const [name, args] of allowed) {
      const r = await call(client, name, args);
      assert.notEqual(r.isError, true, `${name} is allowed for a grant: ${r.content?.[0]?.text || ""}`);
      assert.doesNotMatch(r.content?.[0]?.text || "", /agent_refused/);
    }

    // Every other verb on the mount is refused with `agent_refused`, before its handler runs.
    const refused = [
      ["board_save_plan", { item_id: card, body_md: "x" }],
      ["board_approve_plan", { item_id: card, version: 1 }],
      ["board_report_result", { item_id: card, outcome: "success" }],
      ["board_decide_result", { item_id: card, result_id: 1, decision: "approved" }],
      ["board_store_briefing", { briefing_date: "2026-01-01", content: "x" }],
      ["board_list_briefings", {}],
      ["board_get_briefing", {}],
      ["board_briefing_snapshot", {}],
      ["board_offer_card", { title: "x" }],
      ["board_dispatch_card", { card_id: card, bot_id: "helper" }],
    ];
    for (const [name, args] of refused) {
      const r = await call(client, name, args);
      assert.equal(r.isError, true, `${name} is refused for a grant`);
      assert.match(r.content[0].text, /agent_refused/, `${name} says agent_refused`);
    }
  } finally {
    await client.close();
  }
});

test("writes and reads are attributed to the grant, never to the operator", { timeout: TEST_TIMEOUT }, async () => {
  const g = await issue();
  const client = await connect(g.token);
  let made;
  try {
    made = payload(await call(client, "board_create_item", { title: "attributed card" }));
    await call(client, "board_move_item", { id: made.id, status: "in_progress" });
  } finally {
    await client.close();
  }
  const muts = (await tdb.execute({
    sql: "SELECT verb, actor_kind, actor_id FROM board_mutations WHERE item_id = ? ORDER BY id",
    args: [made.id],
  })).rows;
  assert.deepEqual(muts.map((m) => [m.verb, m.actor_kind, m.actor_id]), [
    ["create", "bot", `grant:${g.grant.id}`],
    ["move", "bot", `grant:${g.grant.id}`],
  ], "board_mutations names the grant (the column CHECK allows no grant kind) and never 'session'");
  const versions = (await tdb.execute({
    sql: "SELECT author_kind, author_id FROM item_versions WHERE item_id = ? ORDER BY id",
    args: [String(made.id)],
  })).rows;
  assert.ok(versions.length > 0, "the card's versions were captured");
  for (const row of versions) {
    assert.equal(row.author_kind, "bot");
    assert.equal(row.author_id, `grant:${g.grant.id}`);
  }
});

test("resolveActor: an explicit grant branch, attribution grant:<id>, no default to the owner", { timeout: TEST_TIMEOUT }, () => {
  const extra = (headers = {}, scope = "session-grant") => ({
    authInfo: {
      clientId: `grant:sg_abcdefghijklmnopqrstuv`,
      extra: { tokenScope: scope, grantId: "sg_abcdefghijklmnopqrstuv", projectId: Number(A.id), label: "a session" },
    },
    requestInfo: { headers },
  });
  const actor = resolveActor(extra());
  assert.deepEqual(actor, {
    kind: "grant", id: "sg_abcdefghijklmnopqrstuv", projectId: Number(A.id), label: "a session", jobId: null,
    clientId: "grant:sg_abcdefghijklmnopqrstuv", tokenScope: "session-grant",
  });
  assert.equal(actorLabel(actor), "grant:sg_abcdefghijklmnopqrstuv", "attribution is grant:<id>");
  assert.notEqual(actor.kind, "session", "a connected session is never the legacy `session` kind");
  // A bot claim presented on the grant's token is ignored: the grant branch decides first.
  assert.equal(resolveActor(extra({ "x-crow-actor-kind": "bot", "x-crow-actor-id": "hank", "x-crow-actor-sig": "zz" })).kind, "grant");
  assert.equal(resolveActor(extra({ "x-crow-actor-kind": "owner" })).kind, "grant");
  // A grant whose scope names no project is still not the owner: projectId null.
  const noProject = resolveActor({ authInfo: { clientId: "grant:x", extra: { tokenScope: "session-grant", grantId: "x", projectId: null, label: "l" } } });
  assert.equal(noProject.kind, "grant");
  assert.equal(noProject.projectId, null);
});

test("the board's owner-only guards refuse a grant (positive isOwner)", { timeout: TEST_TIMEOUT }, () => {
  const grant = { kind: "grant", id: "sg_abcdefghijklmnopqrstuv", projectId: Number(A.id), label: "a session" };
  assert.throws(() => assertNotBot(grant, "approve a plan"), (e) => e.code === "operator_only" && e.http === 403);
  assert.throws(() => assertNotBotOrAgent(grant, "set a card's autonomy"), (e) => e.code === "operator_only" && e.http === 403);
  // The refusal names a connected session, not a bot.
  try { assertNotBot(grant, "approve a plan"); } catch (e) { assert.match(e.message, /a connected session/); }
  // The operator is still allowed, unchanged (the board's `session` actor is the operator's own token).
  assert.doesNotThrow(() => assertNotBot({ kind: "session", id: null }, "approve a plan"));
  assert.doesNotThrow(() => assertNotBot({ kind: "owner" }, "approve a plan"));
  assert.doesNotThrow(() => assertNotBotOrAgent({ kind: "session", id: null }, "set a card's autonomy"));
  // A bot and an agent are refused as before.
  assert.throws(() => assertNotBot({ kind: "bot", id: "hank" }, "approve a plan"), (e) => e.code === "operator_only" && /a bot/.test(e.message));
  assert.throws(() => assertNotBotOrAgent({ kind: "agent", id: "lane-c" }, "set a card's autonomy"), (e) => e.code === "operator_only" && /an agent/.test(e.message));
});

test("an owner verb cannot be reached with a forged bot actor header on the grant's token", { timeout: TEST_TIMEOUT }, async () => {
  const g = await issue();
  const card = await addCard("autonomy target", A.id);
  const client = await connect(g.token, {
    headers: { "x-crow-actor-kind": "bot", "x-crow-actor-id": "hank", "x-crow-actor-sig": "not-a-signature" },
  });
  try {
    const r = await call(client, "board_update_item", { id: card, autonomy: "auto" });
    assert.equal(r.isError, true, "an owner-only field stays refused");
    assert.match(r.content[0].text, /agent_refused|operator_only/);
  } finally {
    await client.close();
  }
});

test("Funnel never reaches the door, and a relayed socket is refused", { timeout: TEST_TIMEOUT }, async () => {
  const g = await issue();
  // (1) The chain itself refuses a Funnel-marked request (the global middleware is not in this app,
  //     so this is the belt-and-braces layer the real gateway also has).
  const funneled = await raw({ bearer: g.token, headers: { "tailscale-funnel-request": "?1" } });
  assert.equal(funneled.status, 401);
  assert.deepEqual(funneled.body, UNAUTHORIZED);
  // ... and the public Funnel allowlist names no /session path.
  const { PUBLIC_FUNNEL_PREFIXES, isFunnelPublicPath } = await import("../servers/gateway/funnel.js");
  assert.equal(isFunnelPublicPath("/session/board/mcp"), false);
  assert.ok(!PUBLIC_FUNNEL_PREFIXES.some((p) => "/session/board/mcp".startsWith(p)));

  // (2) The REAL chain, driven with a relayed socket address: refused before any lookup.
  let looked = false;
  const mw = M.auth.sessionGrantAuthMiddleware({
    createDb,
    store: () => { looked = true; return { ok: false, reason: "record-missing" }; },
  });
  const res = {
    headersSent: false, statusCode: null, body: null,
    status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; },
    setHeader() {}, getHeader() { return null; }, on() {},
  };
  let admitted = false;
  await mw({
    path: "/session/board/mcp",
    headers: { authorization: `Bearer ${g.token}` },
    query: {},
    socket: { remoteAddress: RELAY_SOURCE_V4 },
  }, res, () => { admitted = true; });
  assert.equal(admitted, false, "a relayed socket never reaches the board door");
  assert.equal(res.statusCode, 401);
  assert.deepEqual(res.body, UNAUTHORIZED);
  assert.equal(looked, false, "nothing was looked up");
});

test("no non-grant credential opens the board door", { timeout: TEST_TIMEOUT }, async () => {
  const local = await import("../servers/gateway/local-token.js");
  const full = await local.generateLocalToken(db);
  const board = await local.generateBoardToken(db);
  for (const bearer of [full, board, "csg_" + "a".repeat(43), null]) {
    const r = await raw({ bearer });
    assert.equal(r.status, 401, `${bearer ? bearer.slice(0, 6) : "no bearer"} is refused`);
    assert.deepEqual(r.body, UNAUTHORIZED);
  }
});

test("the door's own guard refuses a request the admission chain never admitted", { timeout: TEST_TIMEOUT }, async () => {
  // A second app WITHOUT the chain: a valid grant token must still get the one fixed 401, because
  // nothing verified it and the mount never builds a board server for it.
  const g = await issue();
  const app = M.express();
  app.use(M.express.json());
  const sessionManager = new M.sessions.SessionManager();
  state.managers.push(sessionManager);
  M.doors.mountSessionGrantBoardDoor({ app, sessionManager, tdb, cdb: db });
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  state.servers.push(server);
  const res = await fetch(`http://127.0.0.1:${server.address().port}/session/board/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${g.token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "x", version: "0" } } }),
  });
  assert.equal(res.status, 401);
  assert.deepEqual(await res.json(), UNAUTHORIZED);

  // ... and the factory itself refuses to build without an admitted grant on THIS door.
  assert.throws(() => M.doors.createSessionBoardServer({ tdb, cdb: db, caller: null }), /admission chain admitted/);
  assert.throws(() => M.doors.createSessionBoardServer({
    tdb, cdb: db,
    caller: { doorScope: "session-grant", door: "memory", actor: { kind: "grant", id: "sg_x", projectId: 1, label: "x" } },
  }), /admission chain admitted/);
});