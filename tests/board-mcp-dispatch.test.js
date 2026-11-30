/**
 * Queue item 22 (operator decision 2026-11-18): board_dispatch_card — the board
 * MCP verb that DISPATCHES a card to a bot (puts it on the bot's board and
 * starts the bot on it), allowed ONLY for cards the OWNER created, with no new
 * grant/permission type.
 *
 * What is pinned here:
 *   - CALLER IDENTITY: only the operator's full local token may call it. The
 *     shared board token (tokenScope 'board' — minted into every bot's
 *     .mcp.json), a signed bot actor, bot headers without a signature, a paired
 *     peer (`instance:<id>`) and an OAuth client are all refused, and a refused
 *     caller writes nothing at all.
 *   - CARD CREATOR: tasks_items has no created_by column, so the creator is the
 *     card's FIRST board_mutations `create` row — 'human' (the dashboard, Give,
 *     Artifacts, Crow's voice, a decision follow-up, an accepted offer, a voice
 *     hand-off) or 'session' with a NULL actor id AND a caller record naming the
 *     operator's full local token (this mount's own board_create_item with it)
 *     is the owner's; 'bot' is a bot's; a session row a PEER or an OAuth client
 *     made (its client id is in the caller record) is not the owner's; NO row (a
 *     legacy card, an instance-synced card, a Monday item, anything written
 *     straight into the store) is an unknown creator and fails closed, and so
 *     does an ambiguous pre-caller-record session row (fail closed: "created
 *     before Crow recorded who made cards").
 *   - the started TURN is a NON-owner turn: a bearer token is not a dashboard
 *     password session, so spawn and turn 1 carry principal "other".
 *   - the dispatch itself is give-service's giveCard (the SAME function the
 *     dashboard's POST /cards/:id/give runs), so its refusals surface as-is
 *     (archived / locked / finished / bot_unavailable / no_board) and its
 *     effects are the give's: the card moves to the bot's board, stays `gated`,
 *     ONE update mutation, ONE card_given audit row tagged source 'board-mcp'.
 *
 * Harness: a scratch CROW_HOME/CROW_DATA_DIR (the board token file and all DBs
 * stay in the temp dir), a real init-db'd crow.db, a hand-built tasks.db, and
 * the real board MCP server with a FAKE interactive engine — no pi child is ever
 * spawned.
 */
import { markBotDefPreEra } from "./helpers/bot-def-pre-era.mjs";
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";

const dir = mkdtempSync(join(tmpdir(), "board-mcp-dispatch-"));
process.env.CROW_DATA_DIR = dir;
process.env.CROW_HOME = join(dir, "home");
// the bots below are seeded as raw pi_bot_defs rows, so this home predates def sealing
markBotDefPreEra(process.env.CROW_HOME);
delete process.env.CROW_DB_PATH;
process.env.CROW_TASKS_DB_PATH = join(dir, "tasks.db");
const DB_FILE = join(dir, "crow.db");
const TASKS = process.env.CROW_TASKS_DB_PATH;
const REPO = new URL("..", import.meta.url).pathname;

let sig, server, tools, cdb, tdb, setEngineStatus, PID, PID2;
let engineImpl, calls, engineResolves;

const raw = () => new Database(DB_FILE);
const rawTasks = () => new Database(TASKS);

function seedBot(id, def, { enabled = 1, project = null } = {}) {
  const c = raw();
  c.prepare("INSERT OR REPLACE INTO pi_bot_defs (bot_id, display_name, definition, enabled, project_id) VALUES (?,?,?,?,?)")
    .run(id, id, JSON.stringify(def), enabled, project);
  c.close();
}

function addMutation(t, itemId, verb, actorKind, actorId = null, detail = {}) {
  t.prepare("INSERT INTO board_mutations (item_id, verb, actor_kind, actor_id, detail_json) VALUES (?,?,?,?,?)")
    .run(itemId, verb, actorKind, actorId, JSON.stringify(detail));
}

/**
 * Seed a card and, unless the creator is `unknown`, the `create` row the board
 * writes for it. `creator` names the recorded origin:
 *   owner | owner-session → the owner (a human row / a session row tagged with the
 *                           operator's full local token as its caller)
 *   bot | bot-unattributed → a bot
 *   session-id            → an id-carrying session row (not the owner)
 *   peer | oauth          → a session row naming THAT client as its caller
 *   legacy-session        → a session row with no caller record at all (written
 *                           before Crow recorded who made cards)
 *   board-scoped-session  → a session row whose caller is the bots' shared board
 *                           token (local-mcp WITH a token scope)
 *   restore               → the row a History restore re-inserts (session/NULL,
 *                           detail_json holding restored_from_version)
 *   unknown               → no row at all (legacy / synced / straight insert)
 */
function seedCard({ title = "card", projectId = null, status = "pending", archivedAt = null, parentId = null, creator = "owner" } = {}) {
  const t = rawTasks();
  const r = t.prepare("INSERT INTO tasks_items (title, project_id, status, archived_at, parent_id) VALUES (?,?,?,?,?)")
    .run(title, projectId, status, archivedAt, parentId);
  const id = Number(r.lastInsertRowid);
  if (creator === "owner") addMutation(t, id, "create", "human", null);
  else if (creator === "owner-session") addMutation(t, id, "create", "session", null, { caller: { client_id: "local-mcp", token_scope: null } });
  else if (creator === "bot") addMutation(t, id, "create", "bot", "hank");
  else if (creator === "bot-unattributed") addMutation(t, id, "create", "bot", null);
  else if (creator === "session-id") addMutation(t, id, "create", "session", "decision-expiry");
  else if (creator === "peer") addMutation(t, id, "create", "session", null, { caller: { client_id: "instance:peer-a", token_scope: null } });
  else if (creator === "oauth") addMutation(t, id, "create", "session", null, { caller: { client_id: "claude-desktop", token_scope: null } });
  else if (creator === "legacy-session") addMutation(t, id, "create", "session", null);
  else if (creator === "board-scoped-session") addMutation(t, id, "create", "session", null, { caller: { client_id: "local-mcp", token_scope: "board" } });
  else if (creator === "restore") addMutation(t, id, "create", "session", null, { restored_from_version: 42, status: "pending", autonomy: "gated" });
  t.close();
  return id;
}

const card = (id) => { const t = rawTasks(); const r = t.prepare("SELECT * FROM tasks_items WHERE id=?").get(id); t.close(); return r; };
const mutations = (id) => { const t = rawTasks(); const r = t.prepare("SELECT * FROM board_mutations WHERE item_id=? ORDER BY id").all(id); t.close(); return r; };
const audits = (target) => { const c = raw(); const r = c.prepare("SELECT * FROM project_audit_log WHERE action='card_given' AND target=? ORDER BY id").all(target); c.close(); return r; };

before(async () => {
  execFileSync(process.execPath, ["scripts/init-db.js"], { env: { ...process.env, CROW_DATA_DIR: dir }, stdio: "pipe", cwd: REPO });
  const c = raw();
  const mk = (slug) => Number(c.prepare("INSERT INTO project_spaces (slug, name) VALUES (?,?)").run(slug, slug).lastInsertRowid);
  PID = mk("helper-board");
  PID2 = mk("glassy-board");
  c.close();

  const PERCH = { type: "perch" };
  seedBot("helper", { gateways: [PERCH], tracker_config: { type: "kanban" } }, { project: PID });
  seedBot("glassy", { gateways: [{ type: "glasses" }], tracker_config: { type: "kanban" } }, { project: PID2 });
  seedBot("sleeper", { gateways: [PERCH], tracker_config: { type: "kanban" } }, { enabled: 0, project: PID });
  seedBot("nob", { gateways: [PERCH], tracker_config: { type: "none" } }, { project: PID });

  const t = rawTasks();
  t.exec(`CREATE TABLE tasks_items (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL,
    description TEXT, status TEXT NOT NULL DEFAULT 'pending', priority INTEGER DEFAULT 3,
    due_date TEXT, phase TEXT, owner TEXT, tags TEXT, parent_id INTEGER, project_id INTEGER,
    assigned_bot TEXT, board_id INTEGER, bot_id TEXT, action_needed TEXT, next_followup_date TEXT,
    processing_lease TEXT, processing_lease_status TEXT,
    autonomy TEXT NOT NULL DEFAULT 'gated', archived_at TEXT,
    created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now')),
    completed_at TEXT, data_json TEXT NOT NULL DEFAULT '{}')`);
  t.exec(`CREATE TABLE board_mutations (id INTEGER PRIMARY KEY AUTOINCREMENT, item_id INTEGER NOT NULL,
    verb TEXT NOT NULL, actor_kind TEXT NOT NULL, actor_id TEXT, job_id TEXT,
    detail_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL DEFAULT (datetime('now')))`);
  t.exec(`CREATE TABLE board_defs (id INTEGER PRIMARY KEY AUTOINCREMENT, slug TEXT, project_id INTEGER,
    display_name TEXT, status_values TEXT NOT NULL, terminal_values TEXT NOT NULL, fields_json TEXT NOT NULL DEFAULT '[]')`);
  t.close();

  ({ _setEngineStatusForTest: setEngineStatus } = await import("../servers/gateway/dashboard/panels/bot-builder/engine-gate.js"));
  sig = await import("../scripts/pi-bots/actor-sig.mjs");
  sig.initGatewayActorKey();
  const { createDbClient } = await import("../servers/db.js");
  const { createBoardMcpServer } = await import("../servers/gateway/board-mcp.js");
  cdb = createDbClient(DB_FILE);
  tdb = createDbClient(TASKS);
  server = createBoardMcpServer({
    cdb, tdb,
    verifyActor: sig.verifyBoardActorSig,
    verifyThread: sig.verifyBoardThreadActorSig,
    // The engine seam: the real one is the process singleton in perch-interactive.js.
    getEngine: async () => { engineResolves++; return engineImpl; },
  });
  tools = server._registeredTools;
});

after(() => {
  setEngineStatus(null);
  try { cdb.close(); tdb.close(); } catch {}
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  engineResolves = 0;
  setEngineStatus({ state: "ready", source: "test", cliPath: "/nonexistent/pi" });
  calls = { spawn: [], message: [], checkCardFree: [], principal: { spawn: [], message: [] } };
  engineImpl = {
    async checkCardFree(cardId) { calls.checkCardFree.push(cardId); },
    async spawn({ botId, cardId, principal }) {
      calls.spawn.push({ botId, cardId });
      calls.principal.spawn.push(principal);
      return { sessionId: "perchlive-dispatched", threadId: "perchlive-dispatched", state: "awake" };
    },
    async message(sid, text, images, opts) {
      calls.message.push({ sid, text });
      calls.principal.message.push(opts);
      return { turnId: "t1" };
    },
  };
  const c = raw();
  c.exec("DELETE FROM bot_sessions; DELETE FROM bot_jobs; DELETE FROM project_audit_log");
  c.close();
});

// ---- callers ----

/** The operator's FULL local token: localTokenAuthMiddleware synthesizes exactly this. */
const owner = () => ({ authInfo: { clientId: "local-mcp" }, requestInfo: { headers: {} } });
/** The path-scoped board token any bot carries in its .mcp.json. */
const boardToken = () => ({ authInfo: { clientId: "local-mcp", extra: { tokenScope: "board" } }, requestInfo: { headers: {} } });
/** A paired Crow instance (peer): clientId `instance:<id>`. */
const peer = () => ({ authInfo: { clientId: "instance:peer-a", extra: { peerName: "Peer A" } }, requestInfo: { headers: {} } });
/** A dashboard OAuth client. */
const oauth = () => ({ authInfo: { clientId: "claude-desktop" }, requestInfo: { headers: {} } });
/** Another mount's path-scoped static token (phone / artifacts / secrets): the
 *  SAME clientId as the operator's full local token, but marked with ITS scope.
 *  Only the full local token (no scope) is the operator's on this mount. */
const scopedToken = (scope) => ({ authInfo: { clientId: "local-mcp", extra: { tokenScope: scope } }, requestInfo: { headers: {} } });
function botActor(botId) {
  return {
    authInfo: { clientId: "local-mcp" },
    requestInfo: { headers: { "x-crow-actor-kind": "bot", "x-crow-actor-id": botId, "x-crow-actor-sig": sig.signBoardActor({ botId }) } },
  };
}
function unsignedBot(botId) {
  return { authInfo: { clientId: "local-mcp" }, requestInfo: { headers: { "x-crow-actor-kind": "bot", "x-crow-actor-id": botId } } };
}

const call = (args, ex) => tools.board_dispatch_card.handler(args, ex);
const text = (r) => r.content[0].text;
const body = (r) => JSON.parse(text(r));

// ---- the tool ----

test("board_dispatch_card is registered with card_id + bot_id + an optional note", () => {
  assert.ok(tools.board_dispatch_card, "board_dispatch_card is registered");
  const schema = tools.board_dispatch_card.inputSchema;
  assert.equal(schema.safeParse({ card_id: 1, bot_id: "helper" }).success, true);
  assert.equal(schema.safeParse({ card_id: 1, bot_id: "helper", note: "please" }).success, true);
  assert.equal(schema.safeParse({ bot_id: "helper" }).success, false, "card_id is required");
  assert.equal(schema.safeParse({ card_id: 1 }).success, false, "bot_id is required");
  assert.equal(schema.safeParse({ card_id: "1", bot_id: "helper" }).success, false, "card_id is an integer");
  assert.equal(schema.safeParse({ card_id: 1, bot_id: "" }).success, false, "bot_id is not empty");
});

// ---- the happy path: owner + owner-created card ----

test("owner + owner-created card: given to the bot and started, ONE update mutation, ONE audit row tagged board-mcp", async () => {
  const id = seedCard({ title: "water the plants", projectId: null });
  const r = await call({ card_id: id, bot_id: "helper", note: "today please" }, owner());
  assert.notEqual(r.isError, true, text(r));
  assert.deepEqual(body(r), {
    ok: true, assigned: true, started: true, cardId: id,
    sessionId: "perchlive-dispatched", threadId: "perchlive-dispatched", bot_id: "helper",
  });
  // give-service's give: the card is on the bot's board, assigned, still gated.
  const row = card(id);
  assert.equal(row.project_id, PID);
  assert.equal(row.assigned_bot, "helper");
  assert.equal(row.autonomy, "gated", "a dispatch never widens autonomy");
  // The give's ONE write — the seeded 'create' row plus one 'update'.
  const m = mutations(id);
  assert.deepEqual(m.map((x) => x.verb), ["create", "update"]);
  assert.deepEqual(JSON.parse(m[1].detail_json), { project_id: [null, PID], assigned_bot: [null, "helper"] });
  // give-service's dispatch core really ran (not a second copy of it).
  assert.deepEqual(calls.checkCardFree, [id]);
  assert.deepEqual(calls.spawn, [{ botId: "helper", cardId: id }]);
  assert.deepEqual(calls.message, [{ sid: "perchlive-dispatched", text: "today please" }]);
  // …and NOT as the owner's turn: a bearer token is not a password session, so
  // the bot works the card the way any non-owner request would.
  assert.deepEqual(calls.principal.spawn, ["other"], "the started session is not the owner's");
  assert.deepEqual(calls.principal.message, [{ principal: "other" }], "turn 1 carries the same non-owner principal");
  // The audit row the give writes, tagged with this verb as its source.
  const a = audits(`card:${id}`);
  assert.equal(a.length, 1);
  assert.equal(Number(a[0].project_id), PID);
  assert.deepEqual(JSON.parse(a[0].payload), { bot_id: "helper", start: true, source: "board-mcp" });
});

test("a card the owner created through this mount records the local token as its caller, and is dispatchable", async () => {
  const created = await tools.board_create_item.handler({ title: "made from MCP", project_id: PID }, owner());
  const id = body(created).id;
  const m = mutations(id);
  assert.deepEqual(m.map((x) => [x.verb, x.actor_kind, x.actor_id]), [["create", "session", null]]);
  assert.deepEqual(JSON.parse(m[0].detail_json), { caller: { client_id: "local-mcp", token_scope: null } }, "the caller is recorded");
  const r = await call({ card_id: id, bot_id: "helper" }, owner());
  assert.notEqual(r.isError, true, text(r));
  assert.equal(card(id).assigned_bot, "helper");
  assert.deepEqual(calls.spawn, [{ botId: "helper", cardId: id }]);
});

test("a human create row (the dashboard's own click) is the owner's too: dispatched", async () => {
  const id = seedCard({ creator: "owner" });
  const r = await call({ card_id: id, bot_id: "helper" }, owner());
  assert.notEqual(r.isError, true, text(r));
  assert.equal(body(r).started, true);
});

test("a seeded session row whose caller is the operator's full local token is the owner's; a board-scoped one is not", async () => {
  const okId = seedCard({ creator: "owner-session" });
  const ok = await call({ card_id: okId, bot_id: "helper" }, owner());
  assert.notEqual(ok.isError, true, text(ok));
  assert.equal(body(ok).started, true);
  // The bots' shared board token is `local-mcp` too, but scoped: the scope is
  // part of the rule, so a row claiming it proves no owner made the card.
  const noId = seedCard({ creator: "board-scoped-session" });
  const no = await call({ card_id: noId, bot_id: "helper" }, owner());
  assert.equal(no.isError, true);
  assert.match(text(no), /\[403 not_owner_card\]/);
  assert.match(text(no), /only cards you created can be dispatched from MCP/);
  assert.equal(card(noId).assigned_bot, null);
});

// ---- caller identity: bots, the board token, peers, OAuth ----

test("a signed BOT caller is refused (a bot cannot dispatch, not even to itself) and nothing is written", async () => {
  const id = seedCard({ creator: "owner" });
  const r = await call({ card_id: id, bot_id: "helper" }, botActor("hank"));
  assert.equal(r.isError, true);
  assert.match(text(r), /\[403 owner_only\]/);
  assert.match(text(r), /a bot cannot dispatch/);
  assert.equal(card(id).project_id, null);
  assert.equal(card(id).assigned_bot, null);
  assert.equal(mutations(id).length, 1, "only the seeded create row");
  assert.equal(audits(`card:${id}`).length, 0);
  assert.deepEqual(calls.spawn, []);
  assert.equal(engineResolves, 0, "a refused caller never resolves the engine");
});

test("bot headers WITHOUT a signature are an unattributed bot: refused", async () => {
  const id = seedCard();
  const r = await call({ card_id: id, bot_id: "helper" }, unsignedBot("hank"));
  assert.equal(r.isError, true);
  assert.match(text(r), /\[403 owner_only\]/);
  assert.equal(card(id).assigned_bot, null);
});

test("the shared BOARD TOKEN is refused with its own reason (it is in every bot's .mcp.json)", async () => {
  const id = seedCard();
  const r = await call({ card_id: id, bot_id: "helper" }, boardToken());
  assert.equal(r.isError, true);
  assert.match(text(r), /\[403 owner_only\]/);
  assert.match(text(r), /shared with every bot/);
  assert.equal(card(id).assigned_bot, null);
  // and with signed bot headers on top of the board token: still refused.
  const signed = { ...botActor("hank"), authInfo: { clientId: "local-mcp", extra: { tokenScope: "board" } } };
  const r2 = await call({ card_id: id, bot_id: "helper" }, signed);
  assert.equal(r2.isError, true);
  assert.match(text(r2), /shared with every bot/);
});

test("another mount's scoped token (phone / artifacts / secrets) is refused: only the FULL local token is the operator's", async () => {
  const id = seedCard({ creator: "owner" });
  for (const scope of ["phone", "artifacts", "secrets"]) {
    const r = await call({ card_id: id, bot_id: "helper" }, scopedToken(scope));
    assert.equal(r.isError, true, scope);
    assert.match(text(r), /\[403 owner_only\]/, scope);
    assert.match(text(r), /only the operator can dispatch a card/, scope);
    assert.equal(card(id).assigned_bot, null, scope);
  }
  assert.deepEqual(calls.spawn, []);
  assert.equal(engineResolves, 0);
});

test("a paired PEER and an OAuth client are refused", async () => {
  const id = seedCard();
  for (const ex of [peer(), oauth()]) {
    const r = await call({ card_id: id, bot_id: "helper" }, ex);
    assert.equal(r.isError, true);
    assert.match(text(r), /only the operator can dispatch/);
  }
  assert.equal(card(id).assigned_bot, null);
  assert.equal(engineResolves, 0);
});

// ---- card eligibility: the creator ----

test("a card created by a BOT is refused, signed or unattributed", async () => {
  for (const creator of ["bot", "bot-unattributed"]) {
    const id = seedCard({ creator });
    const r = await call({ card_id: id, bot_id: "helper" }, owner());
    assert.equal(r.isError, true, creator);
    assert.match(text(r), /\[403 not_owner_card\]/);
    assert.match(text(r), /only cards you created can be dispatched from MCP/);
    assert.equal(card(id).project_id, null, creator);
    assert.equal(audits(`card:${id}`).length, 0, creator);
  }
  assert.deepEqual(calls.spawn, []);
});

test("a card with NO creator record (synced, peer-applied or legacy) is refused — fail closed", async () => {
  const id = seedCard({ creator: "unknown" });
  const r = await call({ card_id: id, bot_id: "helper" }, owner());
  assert.equal(r.isError, true);
  assert.match(text(r), /\[403 not_owner_card\]/);
  assert.equal(card(id).project_id, null);
  assert.equal(audits(`card:${id}`).length, 0);
});

test("an id-carrying session create row is not the owner's either (fail closed)", async () => {
  const id = seedCard({ creator: "session-id" });
  const r = await call({ card_id: id, bot_id: "helper" }, owner());
  assert.equal(r.isError, true);
  assert.match(text(r), /\[403 not_owner_card\]/);
});

test("a card a PEER or an OAuth client created through this mount is refused (only the operator's token makes an owner card)", async () => {
  for (const ex of [peer(), oauth()]) {
    const clientId = ex.authInfo.clientId;
    const created = await tools.board_create_item.handler({ title: "made elsewhere", project_id: PID }, ex);
    assert.notEqual(created.isError, true, text(created));
    const id = body(created).id;
    // Same actor_kind/id as the owner's own session row — the CALLER record is
    // what tells them apart, and it names the real client.
    const m = mutations(id)[0];
    assert.equal(m.actor_kind, "session", clientId);
    assert.equal(m.actor_id, null, clientId);
    assert.deepEqual(JSON.parse(m.detail_json), { caller: { client_id: clientId, token_scope: null } }, clientId);

    const r = await call({ card_id: id, bot_id: "helper" }, owner());
    assert.equal(r.isError, true, clientId);
    assert.match(text(r), /\[403 not_owner_card\]/, clientId);
    assert.match(text(r), /only cards you created can be dispatched from MCP/, clientId);
    assert.equal(card(id).assigned_bot, null, clientId);
    assert.equal(audits(`card:${id}`).length, 0, clientId);
  }
  assert.deepEqual(calls.spawn, []);
  assert.equal(engineResolves, 0);
});

test("a session create row that names a PEER or OAuth client as its caller is refused (seeded row, not the live path)", async () => {
  for (const creator of ["peer", "oauth"]) {
    const id = seedCard({ creator });
    const r = await call({ card_id: id, bot_id: "helper" }, owner());
    assert.equal(r.isError, true, creator);
    assert.match(text(r), /\[403 not_owner_card\]/, creator);
    assert.match(text(r), /only cards you created can be dispatched from MCP/, creator);
    assert.equal(card(id).assigned_bot, null, creator);
  }
});

test("a LEGACY session row (no record of who called) is refused, and the error says to give it from the dashboard", async () => {
  const id = seedCard({ creator: "legacy-session" });
  const r = await call({ card_id: id, bot_id: "helper" }, owner());
  assert.equal(r.isError, true);
  assert.match(text(r), /\[403 not_owner_card\]/);
  assert.match(text(r), /created before Crow recorded who made cards/);
  assert.match(text(r), /give it from the dashboard instead/);
  assert.equal(card(id).project_id, null);
  assert.equal(card(id).assigned_bot, null);
  assert.equal(audits(`card:${id}`).length, 0);
  assert.deepEqual(calls.spawn, []);
});

test("a History restore's create row (session/NULL, no caller) does not read as owner-created", async () => {
  const id = seedCard({ creator: "restore" });
  const r = await call({ card_id: id, bot_id: "helper" }, owner());
  assert.equal(r.isError, true);
  assert.match(text(r), /\[403 not_owner_card\]/);
  assert.match(text(r), /created before Crow recorded who made cards/);
  assert.equal(card(id).assigned_bot, null);
});

test("card eligibility comes first: an unknown id is 404, a tracker item 400, an archived card 409", async () => {
  const missing = await call({ card_id: 999999, bot_id: "helper" }, owner());
  assert.equal(missing.isError, true);
  assert.match(text(missing), /\[404 not_found\]/);
  const item = seedCard({ creator: "owner" });
  { const t = rawTasks(); t.prepare("UPDATE tasks_items SET board_id=3 WHERE id=?").run(item); t.close(); }
  const asItem = await call({ card_id: item, bot_id: "helper" }, owner());
  assert.equal(asItem.isError, true);
  assert.match(text(asItem), /\[400 bad_request\]\s+not a card/);
  const arch = seedCard({ creator: "owner", archivedAt: "2026-01-01 00:00:00" });
  const asArchived = await call({ card_id: arch, bot_id: "helper" }, owner());
  assert.equal(asArchived.isError, true);
  assert.match(text(asArchived), /\[409 archived\]/);
  assert.deepEqual(calls.spawn, []);
});

// ---- bot eligibility (the give's own gate) ----

test("a disabled or unknown bot: 400 bot_unavailable, nothing written", async () => {
  for (const bot of ["sleeper", "ghost"]) {
    const id = seedCard();
    const r = await call({ card_id: id, bot_id: bot }, owner());
    assert.equal(r.isError, true, bot);
    assert.match(text(r), /\[400 bot_unavailable\]/, bot);
    assert.equal(card(id).project_id, null, bot);
    assert.equal(audits(`card:${id}`).length, 0, bot);
  }
  assert.deepEqual(calls.spawn, []);
});

test("a bot with no board (tracker type none): 409 no_board, nothing written", async () => {
  const id = seedCard();
  const r = await call({ card_id: id, bot_id: "nob" }, owner());
  assert.equal(r.isError, true);
  assert.match(text(r), /\[409 no_board\]/);
  assert.equal(card(id).project_id, null);
  assert.equal(mutations(id).length, 1);
});

// ---- give-service errors surface ----

test("a card a live session holds is 409 locked (the give's rail), nothing written", async () => {
  const id = seedCard();
  const c = raw();
  c.prepare("INSERT INTO bot_sessions (bot_id, gateway_type, gateway_thread_id, status, control, card_id) VALUES (?,?,?,?,?,?)")
    .run("hank", "gmail", "seed-lock-" + id, "active", "run", id);
  c.close();
  const r = await call({ card_id: id, bot_id: "helper" }, owner());
  assert.equal(r.isError, true);
  assert.match(text(r), /\[409 locked\]/);
  assert.equal(card(id).project_id, null);
  assert.equal(audits(`card:${id}`).length, 0);
  assert.deepEqual(calls.spawn, []);
});

test("a card in a terminal status is 409 finished, nothing written", async () => {
  const id = seedCard({ status: "done" });
  const r = await call({ card_id: id, bot_id: "helper" }, owner());
  assert.equal(r.isError, true);
  assert.match(text(r), /\[409 finished\]/);
  assert.equal(card(id).assigned_bot, null);
});

test("a subtask is 400 bad_request — its parent carries the give", async () => {
  const parent = seedCard();
  const child = seedCard({ parentId: parent });
  const r = await call({ card_id: child, bot_id: "helper" }, owner());
  assert.equal(r.isError, true);
  assert.match(text(r), /\[400 bad_request\]/);
  assert.equal(card(child).project_id, null);
});

// ---- a start that cannot run: the card is still given, and says why ----

test("engine not ready: the card is given, started:false + engine_required, audit still says start:true", async () => {
  setEngineStatus({ state: "missing", source: "test" });
  const id = seedCard();
  const r = await call({ card_id: id, bot_id: "helper" }, owner());
  assert.notEqual(r.isError, true, text(r));
  assert.equal(body(r).started, false);
  assert.equal(body(r).code, "engine_required");
  assert.equal(card(id).assigned_bot, "helper");
  assert.equal(card(id).project_id, PID);
  assert.deepEqual(calls.spawn, []);
  assert.deepEqual(JSON.parse(audits(`card:${id}`)[0].payload), { bot_id: "helper", start: true, source: "board-mcp" });
  assert.equal(engineResolves, 0, "no engine minted for a start that cannot run");
});

test("a bot with no Perch channel: the card is given, started:false + perch_not_attached", async () => {
  const id = seedCard();
  const r = await call({ card_id: id, bot_id: "glassy" }, owner());
  assert.notEqual(r.isError, true, text(r));
  assert.equal(body(r).started, false);
  assert.equal(body(r).code, "perch_not_attached");
  assert.equal(card(id).project_id, PID2);
  assert.deepEqual(calls.spawn, []);
});

test("spawn refusing (at capacity): the card stays given and the engine's code comes back", async () => {
  engineImpl.spawn = async () => { throw Object.assign(new Error("full"), { code: "interactive_capacity" }); };
  const id = seedCard();
  const r = await call({ card_id: id, bot_id: "helper" }, owner());
  assert.notEqual(r.isError, true, text(r));
  assert.equal(body(r).started, false);
  assert.equal(body(r).code, "interactive_capacity");
  assert.equal(card(id).assigned_bot, "helper");
});

// ---- idempotency: the give's own behaviour ----

test("re-dispatching a card already on that bot's board writes no second mutation and starts again", async () => {
  const id = seedCard();
  const first = await call({ card_id: id, bot_id: "helper", note: "go" }, owner());
  assert.equal(body(first).started, true);
  const second = await call({ card_id: id, bot_id: "helper" }, owner());
  assert.notEqual(second.isError, true, text(second));
  assert.equal(body(second).started, true);
  assert.deepEqual(mutations(id).map((x) => x.verb), ["create", "update"], "the second give changes nothing → no third row");
  assert.equal(calls.spawn.length, 2, "the bot is started again (the same behaviour as re-giving in the dashboard)");
  assert.equal(audits(`card:${id}`).length, 2, "each dispatch is audited");
});

test("a card something is already working is 409 locked: the give never steals a running card", async () => {
  const id = seedCard();
  const c = raw();
  c.prepare("INSERT INTO bot_sessions (bot_id, gateway_type, gateway_thread_id, status, control, card_id) VALUES (?,?,?,?,?,?)")
    .run("hank", "gmail", "seed-running-" + id, "active", "run", id);
  c.close();
  const r = await call({ card_id: id, bot_id: "helper" }, owner());
  assert.equal(r.isError, true);
  assert.match(text(r), /\[409 locked\]/);
  assert.deepEqual(calls.spawn, []);
  assert.equal(card(id).assigned_bot, null, "a locked card is left exactly as it is");
});