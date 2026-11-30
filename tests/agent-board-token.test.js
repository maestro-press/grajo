// tests/agent-board-token.test.js
//
// The AGENT board token: a trusted AI session's bearer on /board/mcp. Minted only by the owner CLI
// (never at boot), authenticates on the board paths only, never on a relayed socket, resolves to a
// non-owner `agent` actor limited to the slugs in the owner file secrets/agent-board-projects.json,
// and reaches a fixed list of verbs. Harness: the real /board mount over HTTP, a real MCP client,
// a real migrated tasks.db/crow.db pair (same fixture shape as tests/board-mcp.test.js).
import { markBotDefPreEra } from "./helpers/bot-def-pre-era.mjs";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync, readFileSync, statSync, writeFileSync, mkdirSync, symlinkSync, chmodSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import Database from "better-sqlite3";
import express from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import { runMigrations } from "../scripts/migrations/runner.mjs";
import { createDbClient } from "../servers/db.js";
import { SessionManager } from "../servers/gateway/session-manager.js";
import { mountMcpServer } from "../servers/gateway/routes/mcp.js";
import {
  localTokenAuthMiddleware, generateLocalToken, generateBoardToken, getAgentBoardTokenMeta,
} from "../servers/gateway/local-token.js";
import { writeSetting } from "../servers/gateway/dashboard/settings/registry.js";
import {
  agentBoardScopePath, resetAgentBoardScopeWarning, readAgentBoardProjects,
} from "../servers/shared/agent-board-scope.js";
import {
  createBoardMcpServer, resolveActor, agentLabel, AGENT_TOOLS,
} from "../servers/gateway/board-mcp.js";
import {
  initGatewayActorKey, verifyBoardActorSig, verifyBoardThreadActorSig,
} from "../scripts/pi-bots/actor-sig.mjs";
import { botActorWriteContext } from "../servers/shared/history/write-context.js";
import { RELAY_SOURCE_V4 } from "../servers/shared/bot-doors.js";
import { main as cli } from "../scripts/cli/agent-board-token.mjs";

const MIGRATIONS_DIR = join(import.meta.dirname, "..", "scripts", "migrations");
const savedEnv = { CROW_HOME: process.env.CROW_HOME, CROW_DATA_DIR: process.env.CROW_DATA_DIR };
let scratchHome;
const state = {};

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "agent-board-"));
  const dbPath = join(root, "crow.db");
  const tasksDbPath = join(root, "tasks.db");
  const c = new Database(dbPath);
  c.exec("CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL, sha TEXT)");
  for (const id of ["0001-board-stages", "0002-board-defs", "0003-tracker-convergence"]) {
    c.prepare("INSERT INTO schema_migrations (id, applied_at) VALUES (?, datetime('now'))").run(id);
  }
  c.exec(`CREATE TABLE project_spaces (id INTEGER PRIMARY KEY, uuid TEXT, name TEXT, slug TEXT, archived_at TEXT, status TEXT DEFAULT 'active', type TEXT DEFAULT 'general');
    CREATE TABLE bot_jobs (job_id TEXT PRIMARY KEY, bot_id TEXT, card_id INTEGER, card_action TEXT, status TEXT, worker_pid INTEGER, started_at TEXT);
    CREATE TABLE bot_sessions (id INTEGER PRIMARY KEY AUTOINCREMENT, bot_id TEXT, card_id INTEGER, status TEXT, pi_session_dir TEXT, updated_at TEXT DEFAULT (datetime('now')));
    CREATE TABLE dashboard_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT DEFAULT (datetime('now')));
    CREATE TABLE dashboard_settings_overrides (key TEXT NOT NULL, instance_id TEXT NOT NULL, value TEXT NOT NULL,
      updated_at TEXT DEFAULT (datetime('now')), lamport_ts INTEGER DEFAULT 0, PRIMARY KEY (key, instance_id));
    CREATE TABLE notifications (id INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT NOT NULL DEFAULT 'system',
      source TEXT, title TEXT NOT NULL, body TEXT, priority TEXT DEFAULT 'normal', action_url TEXT, metadata TEXT,
      is_read INTEGER DEFAULT 0, is_dismissed INTEGER DEFAULT 0, snoozed_until TEXT, schedule_id INTEGER,
      expires_at TEXT, created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now')));
    INSERT INTO project_spaces (id, uuid, name, slug) VALUES (1, 'uuid-lab', 'Lab', 'lab'), (2, 'uuid-else', 'Elsewhere', 'elsewhere');`);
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
  return { root, dbPath, tasksDbPath };
}

const payload = (r) => (r?.content?.[0]?.text ? JSON.parse(r.content[0].text) : null);

async function connect(path, token, headers = {}) {
  const h = { ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  const client = new Client({ name: "agent-board-test", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(
    new URL(`http://127.0.0.1:${state.port}${path}`), { requestInit: { headers: h } },
  ));
  return client;
}
const call = async (client, name, args = {}) => client.callTool({ name, arguments: args });

// The scope is an owner file under <CROW_HOME>/secrets (0700 dir, 0600 file), never a setting.
function setScope(slugs) {
  const dir = join(scratchHome, "secrets");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const path = agentBoardScopePath(scratchHome);
  try { unlinkSync(path); } catch { /* absent */ }
  const known = { lab: { id: 1, uuid: "uuid-lab", slug: "lab" }, elsewhere: { id: 2, uuid: "uuid-else", slug: "elsewhere" } };
  writeFileSync(path, JSON.stringify({ projects: slugs.map((x) => known[x]) }), { mode: 0o600 });
}
function clearScope() { try { unlinkSync(agentBoardScopePath(scratchHome)); } catch { /* absent */ } }
async function addCard(title, projectId, boardId = null) {
  const r = await state.tdb.execute({ sql: "INSERT INTO tasks_items (title, status, project_id, board_id) VALUES (?, 'pending', ?, ?)", args: [title, projectId, boardId] });
  return Number(r.lastInsertRowid);
}

before(async () => {
  scratchHome = mkdtempSync(join(tmpdir(), "agent-board-home-"));
  process.env.CROW_HOME = scratchHome;
  markBotDefPreEra(process.env.CROW_HOME);
  process.env.CROW_DATA_DIR = join(scratchHome, "data");
  const f = fixture();
  state.root = f.root;
  state.dbPath = f.dbPath;
  await runMigrations({ migrationsDir: MIGRATIONS_DIR, dbPath: f.dbPath, tasksDbPath: f.tasksDbPath, sha: "test", log: () => {} });
  state.tdb = createDbClient(f.tasksDbPath);
  state.cdb = createDbClient(f.dbPath);
  await state.tdb.execute({
    sql: "INSERT INTO board_defs (slug, display_name, status_values, terminal_values, fields_json) VALUES ('intake','Intake',?,?,'[]')",
    args: ['["pending","working","shipped"]', '["shipped"]'],
  });
  state.localToken = await generateLocalToken(state.cdb);
  state.boardToken = await generateBoardToken(state.cdb);

  // mint through the CLI itself: the raw value is read from its 0600 file, never from the output
  const env = { ...process.env, CROW_HOME: scratchHome, CROW_DATA_DIR: join(scratchHome, "data"), CROW_DB_PATH: f.dbPath };
  state.cliEnv = env;

  const app = express();
  app.use(express.json());
  app.use(localTokenAuthMiddleware(state.cdb));
  const noAuth = (req, res) => res.status(401).json({ jsonrpc: "2.0", id: req.body?.id ?? null, error: { code: -32001, message: "unauthorized" } });
  const sm = new SessionManager();
  initGatewayActorKey();
  mountMcpServer(app, "/board", () => createBoardMcpServer({ tdb: state.tdb, cdb: state.cdb, verifyActor: verifyBoardActorSig, verifyThread: verifyBoardThreadActorSig }), sm, noAuth);
  mountMcpServer(app, "/memory", () => new McpServer({ name: "stub-memory", version: "0" }), sm, noAuth);
  state.httpServer = app.listen(0);
  await new Promise((resolve, reject) => { state.httpServer.once("listening", resolve); state.httpServer.once("error", reject); });
  state.port = state.httpServer.address().port;
});

after(async () => {
  await new Promise((resolve) => state.httpServer.close(resolve));
  try { state.tdb.close(); } catch {}
  try { state.cdb.close(); } catch {}
  try { rmSync(state.root, { recursive: true, force: true }); } catch {}
  try { rmSync(scratchHome, { recursive: true, force: true }); } catch {}
  for (const k of ["CROW_HOME", "CROW_DATA_DIR"]) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
});

function sink() { let s = ""; return { write: (x) => { s += x; }, get text() { return s; } }; }
async function runCli(arg) {
  const stdout = sink(); const stderr = sink();
  const code = await cli({ argv: [arg], env: state.cliEnv, stdout, stderr });
  return { code, out: stdout.text, err: stderr.text };
}
const tokenFile = () => join(scratchHome, "secrets", "agent-board-token");

// ---- the owner CLI ----

test("nothing is minted until the CLI runs: no file, show-meta says absent", async () => {
  assert.equal(existsSync(tokenFile()), false);
  const r = await runCli("show-meta");
  assert.equal(r.code, 0);
  assert.equal(r.out, "absent\n");
});

test("mint writes a 0600 file, prints only 'minted', and show-meta never prints the token", async () => {
  const r = await runCli("mint");
  assert.equal(r.code, 0);
  assert.equal(r.out, "minted\n");
  assert.equal(statSync(tokenFile()).mode & 0o777, 0o600);
  const raw = readFileSync(tokenFile(), "utf8");
  assert.match(raw, /^[0-9a-f]{64}$/);
  state.agentToken = raw;
  const meta = await runCli("show-meta");
  assert.match(meta.out, /^present\ncreated: \d{4}-/);
  assert.ok(!meta.out.includes(raw) && !r.err.includes(raw) && !meta.err.includes(raw));
  const stored = (await state.cdb.execute({ sql: "SELECT value FROM dashboard_settings_overrides WHERE key = 'mcp_agent_board_token_hash'" })).rows[0]?.value;
  assert.ok(stored && !String(stored).includes(raw), "only the keyed verifier is stored");
});

test("a bad CLI argument is refused and prints no token", async () => {
  const r = await runCli("reveal");
  assert.equal(r.code, 1);
  assert.ok(!r.out);
});

// ---- auth ----

test("the agent token reaches /board/mcp but 401s on another MCP mount", async () => {
  const client = await connect("/board/mcp", state.agentToken);
  const { tools } = await client.listTools();
  assert.ok(tools.some((t) => t.name === "board_list_boards"));
  await client.close();
  await assert.rejects(() => connect("/memory/mcp", state.agentToken));
});

test("a relayed socket never authenticates with the agent token; a plain loopback one does", async () => {
  const sha = (t) => createHash("sha256").update(t).digest("hex");
  const stub = { execute: async ({ args }) => (args && args[0] === "mcp_agent_board_token_hash" ? { rows: [{ value: sha("test-agent") }] } : { rows: [] }) };
  const run = async (remoteAddress, path) => {
    const req = { socket: { remoteAddress }, path, headers: { authorization: "Bearer test-agent" } };
    await localTokenAuthMiddleware(stub)(req, {}, () => {});
    return req;
  };
  assert.equal((await run(RELAY_SOURCE_V4, "/board/mcp")).localTokenAuth, undefined);
  assert.deepEqual((await run("127.0.0.1", "/board/mcp")).localTokenAuth, { token: "local-mcp", scope: "agent" });
  assert.equal((await run("127.0.0.1", "/memory/mcp")).localTokenAuth, undefined, "not on any other MCP path");
  assert.equal((await run("127.0.0.1", "/phone/mcp")).localTokenAuth, undefined);
});

// ---- actor ----

test("actor resolution: label sanitising, and bot headers on an agent token are ignored", () => {
  const withHeaders = (headers, scope = "agent") => ({ authInfo: { clientId: "local-mcp", extra: { tokenScope: scope } }, requestInfo: { headers } });
  const a = (h) => resolveActor(withHeaders(h), () => true, () => true);
  assert.deepEqual(a({ "x-crow-agent": "lane-c" }), { kind: "agent", id: "lane-c", jobId: null });
  assert.equal(a({ "x-crow-agent": "  lane.c_1  " }).id, "lane.c_1");
  assert.equal(a({}).id, "agent");
  assert.equal(a({ "x-crow-agent": "bad label!" }).id, "agent");
  assert.equal(a({ "x-crow-agent": "x".repeat(41) }).id, "agent");
  assert.equal(a({ "x-crow-agent": "x".repeat(40) }).id, "x".repeat(40));
  assert.equal(agentLabel("a/b"), "agent");
  const botish = a({ "x-crow-agent": "lane-c", "x-crow-actor-kind": "bot", "x-crow-actor-id": "hank", "x-crow-actor-sig": "x", "x-crow-job-id": "9" });
  assert.deepEqual(botish, { kind: "agent", id: "lane-c", jobId: null }, "an agent can never become a bot (even with a verifier that accepts anything)");
  assert.equal(resolveActor({ authInfo: { clientId: "local-mcp" }, requestInfo: { headers: { "x-crow-agent": "lane-c" } } }).kind, "session", "the header means nothing without the agent scope");
});

// ---- tools ----

const REFUSED = ["board_approve_plan", "board_decide_result", "board_offer_card", "board_save_plan", "board_report_result", "board_store_briefing", "board_briefing_snapshot", "board_get_briefing", "board_list_briefings", "board_dispatch_card"];

test("the allowed list is exactly the eleven verbs, and every refused verb answers 403", async () => {
  assert.equal(AGENT_TOOLS.size, 11);
  for (const r of REFUSED) assert.ok(!AGENT_TOOLS.has(r), r);
  setScope(["lab"]);
  const id = await addCard("in scope", 1);
  const client = await connect("/board/mcp", state.agentToken, { "X-Crow-Agent": "lane-c" });
  const args = {
    board_approve_plan: { item_id: id, version: 1 }, board_decide_result: { item_id: id, result_id: 1, decision: "approved" },
    board_offer_card: { title: "x" }, board_save_plan: { item_id: id, body_md: "x" },
    board_report_result: { item_id: id, outcome: "success" }, board_store_briefing: { briefing_date: "2026-01-01", content: "x" },
    board_briefing_snapshot: {}, board_get_briefing: {}, board_list_briefings: {},
    // queue item 22: an agent never starts a bot (an owner-granted agent dispatch is a separate decision)
    board_dispatch_card: { card_id: id, bot_id: "helper" },
  };
  for (const name of REFUSED) {
    const res = await call(client, name, args[name]);
    assert.equal(res.isError, true, `${name} is refused`);
    assert.match(res.content[0].text, /agent_refused|not available to an agent/, name);
  }
  for (const name of ["board_list_boards", "board_list_items"]) {
    const res = await call(client, name, {});
    assert.notEqual(res.isError, true, `${name} is allowed`);
  }
  await client.close();
});

test("autonomy and bot assignment are refused for an agent", async () => {
  setScope(["lab"]);
  const client = await connect("/board/mcp", state.agentToken);
  const a = await call(client, "board_create_item", { title: "t", project_id: 1, autonomy: "auto" });
  assert.equal(a.isError, true);
  const b = await call(client, "board_create_item", { title: "t", project_id: 1, assigned_bot: "hank" });
  assert.equal(b.isError, true);
  const id = await addCard("autonomy target", 1);
  const c = await call(client, "board_update_item", { id, autonomy: "auto" });
  assert.equal(c.isError, true);
  await client.close();
});

// ---- project scope ----

test("empty default scope: an agent sees and changes nothing, and cannot create", async () => {
  clearScope();
  const id = await addCard("hidden by default", 1);
  const client = await connect("/board/mcp", state.agentToken);
  assert.equal(payload(await call(client, "board_list_items", {})).count, 0);
  assert.deepEqual(payload(await call(client, "board_list_boards", {})).boards, []);
  assert.equal((await call(client, "board_get_item", { id })).isError, true);
  assert.equal((await call(client, "board_create_item", { title: "x", project_id: 1 })).isError, true);
  assert.equal((await call(client, "board_move_item", { id, status: "done" })).isError, true);
  await client.close();
});

test("project scope: out-of-scope reads as missing, listings omit it, create outside scope is refused", async () => {
  setScope(["lab"]);
  const inId = await addCard("lab card", 1);
  const outId = await addCard("elsewhere card", 2);
  const trackerId = await addCard("tracker item", null, 1);
  const noProjectId = await addCard("unassigned card", null);
  const client = await connect("/board/mcp", state.agentToken, { "X-Crow-Agent": "lane-c" });

  const listed = payload(await call(client, "board_list_items", {}));
  const ids = listed.items.map((r) => r.id);
  assert.ok(ids.includes(inId));
  for (const hidden of [outId, trackerId, noProjectId]) assert.ok(!ids.includes(hidden), `listing omits ${hidden}`);
  assert.equal(payload(await call(client, "board_list_items", { project_id: 2 })).count, 0);
  assert.equal(payload(await call(client, "board_list_items", { slug: "intake" })).count, 0, "no tracker boards");
  const boards = payload(await call(client, "board_list_boards", {})).boards;
  assert.deepEqual(boards.map((b) => b.slug), ["lab"], "only the in-scope project, no trackers");

  const missing = await call(client, "board_get_item", { id: 987654 });
  const outside = await call(client, "board_get_item", { id: outId });
  assert.equal(outside.isError, true);
  assert.equal(outside.content[0].text.replace(String(outId), "N"), missing.content[0].text.replace("987654", "N"), "an outside card answers exactly like a missing id");
  assert.equal((await call(client, "board_get_item", { id: trackerId })).isError, true);
  assert.equal((await call(client, "board_get_plan", { item_id: outId })).isError, true);
  for (const [name, a] of [["board_update_item", { id: outId, title: "x" }], ["board_move_item", { id: outId, status: "done" }], ["board_archive_item", { id: outId }], ["board_unarchive_item", { id: outId }]]) {
    assert.equal((await call(client, name, a)).isError, true, `${name} outside scope`);
  }
  assert.equal((await call(client, "board_update_item", { id: inId, title: "lab card, edited" })).isError, undefined);
  assert.equal(payload(await call(client, "board_get_item", { id: inId })).item.title, "lab card, edited");
  assert.equal(payload(await call(client, "board_move_item", { id: inId, status: "in_progress" })).status, "in_progress");

  assert.equal((await call(client, "board_create_item", { title: "x", project_id: 2 })).isError, true);
  assert.equal((await call(client, "board_create_item", { title: "x" })).isError, true, "a project is required");
  assert.equal((await call(client, "board_create_item", { title: "x", slug: "intake" })).isError, true, "no tracker items");
  assert.equal((await call(client, "board_create_item", { title: "sub", parent_id: outId })).isError, true);
  const made = payload(await call(client, "board_create_item", { title: "created by agent", project_id: 1 }));
  assert.ok(Number.isInteger(made.id));
  const sub = payload(await call(client, "board_create_item", { title: "subtask", parent_id: inId }));
  assert.ok(Number.isInteger(sub.id));
  // re-parenting under an outside card is refused
  assert.equal((await call(client, "board_update_item", { id: made.id, parent_id: outId })).isError, true);
  await client.close();
});

test("a decision is asked on an in-scope project only, and its answer is readable through board_get_item", async () => {
  setScope(["lab"]);
  const client = await connect("/board/mcp", state.agentToken, { "X-Crow-Agent": "lane-c" });
  const decision = (fp, extra = {}) => ({
    question: "Patch now?", fingerprint: fp, batch: "b1",
    options: [{ label: "Yes", consequence: "patches", recommended: true, ...extra }, { label: "No", consequence: "waits" }],
  });
  assert.equal((await call(client, "board_ask_decision", { project_id: 2, decision: decision("fp-out") })).isError, true);
  assert.equal((await call(client, "board_ask_decision", { decision: decision("fp-none") })).isError, true);
  assert.equal((await call(client, "board_ask_decision", { project_id: 1, decision: decision("fp-bot", { then: { create_card: { title: "t", assign_bot: "hank" } } }) })).isError, true);
  const asked = payload(await call(client, "board_ask_decision", { project_id: 1, decision: decision("fp-ok") }));
  assert.ok(Number.isInteger(asked.id));
  const got = payload(await call(client, "board_get_item", { id: asked.id }));
  assert.equal(got.item.project_id, 1);
  const data = JSON.parse(got.item.data_json || "{}");
  assert.ok(data.decision, "the decision rides on the card");
  assert.equal(data.decision.chosen ?? null, null, "unanswered");
  // There is no answer tool: the tool list carries none of the decision verbs but ask/notify.
  const names = (await client.listTools()).tools.map((t) => t.name);
  assert.ok(!names.some((n) => /decide_option|answer/.test(n)));
  assert.equal((await call(client, "board_notify_decisions", { batch: "b1" })).isError, undefined);
  await client.close();
});

// ---- history attribution ----

test("writes are recorded as the agent, never as the owner session", async () => {
  setScope(["lab"]);
  const client = await connect("/board/mcp", state.agentToken, { "X-Crow-Agent": "lane-c" });
  const made = payload(await call(client, "board_create_item", { title: "attributed", project_id: 1 }));
  await call(client, "board_move_item", { id: made.id, status: "in_progress" });
  await client.close();
  const muts = (await state.tdb.execute({ sql: "SELECT verb, actor_kind, actor_id FROM board_mutations WHERE item_id = ? ORDER BY id", args: [made.id] })).rows;
  assert.deepEqual(muts.map((m) => [m.verb, m.actor_kind, m.actor_id]), [["create", "bot", "agent/lane-c"], ["move", "bot", "agent/lane-c"]]);
  // the version-history author
  const v = (await state.tdb.execute({ sql: "SELECT author_kind, author_id FROM item_versions WHERE item_id = ? ORDER BY id", args: [String(made.id)] })).rows;
  assert.ok(v.length > 0, "the card's versions were captured");
  for (const row of v) { assert.equal(row.author_kind, "bot"); assert.equal(row.author_id, "agent/lane-c"); }
});

test("the write context of an agent actor names the agent; a labelless one has no author", () => {
  assert.deepEqual(botActorWriteContext({ kind: "agent", id: "lane-c", jobId: null }), { authorKind: "bot", authorId: "agent/lane-c", jobId: null });
  assert.equal(botActorWriteContext({ kind: "agent", id: "" }), null);
  assert.equal(botActorWriteContext({ kind: "session", id: null }), null);
});

// ---- one namespace for every agent label ----

test("every agent label shares one decision namespace: the push cap, batch cap and fingerprints", async () => {
  setScope(["lab"]);
  const mk = (n) => ({ question: `Q${n}?`, fingerprint: `shared-fp-${n}`, batch: `shared-batch-${n}`, options: [{ label: "Yes", consequence: "a", recommended: true }, { label: "No", consequence: "b" }] });
  const labels = ["lane-a", "lane-b", "lane-c", "lane-d"];
  // Pushes across four different labels: the daily cap (3 per UTC day, one earlier test already
  // pushed once) is shared, so the 4th push overall is refused with push_limit whatever the label.
  let allowed = 0;
  let refusedText = null;
  for (let i = 0; i < 4; i++) {
    const c = await connect("/board/mcp", state.agentToken, { "X-Crow-Agent": labels[i] });
    assert.ok(Number.isInteger(payload(await call(c, "board_ask_decision", { project_id: 1, decision: mk(i) })).id));
    const n = await call(c, "board_notify_decisions", { batch: `shared-batch-${i}` });
    if (n.isError) { refusedText = n.content[0].text; await c.close(); break; }
    allowed++;
    await c.close();
  }
  assert.equal(allowed, 2, "one push was already spent by an earlier test under another label; the cap is shared");
  assert.match(refusedText || "", /push_limit|per day/);
  // a batch opened under one label is the same batch under another (dedupe by fingerprint across labels)
  const e = await connect("/board/mcp", state.agentToken, { "X-Crow-Agent": "lane-e" });
  const again = payload(await call(e, "board_ask_decision", { project_id: 1, decision: mk(0) }));
  assert.equal(again.deduped, true, "another label meets the same fingerprint namespace");
  // the open-cards-per-batch cap (5) holds across labels
  const batch = "cap-batch";
  let refused = 0;
  for (let i = 0; i < 7; i++) {
    const c = await connect("/board/mcp", state.agentToken, { "X-Crow-Agent": `rot-${i}` });
    const r = await call(c, "board_ask_decision", { project_id: 1, decision: { ...mk(100 + i), batch } });
    if (r.isError) refused++;
    await c.close();
  }
  assert.equal(refused, 2, "a 6th and 7th open card in one batch are refused whatever the label");
  await e.close();
});

// ---- the scope file (owner file outside crow.db) ----

async function runCliArgs(...argv) {
  const stdout = sink(); const stderr = sink();
  const code = await cli({ argv, env: state.cliEnv, stdout, stderr });
  return { code, out: stdout.text, err: stderr.text };
}

test("the scope file: missing means nothing, silently", () => {
  clearScope();
  const warns = [];
  const orig = console.warn; console.warn = (m) => warns.push(String(m));
  try {
    resetAgentBoardScopeWarning();
    assert.deepEqual(readAgentBoardProjects(scratchHome), []);
  } finally { console.warn = orig; }
  assert.equal(warns.length, 0, "a missing file is a normal state");
});

test("the scope file: group-readable, a symlink, a loose dir or junk means nothing plus ONE warning per process", () => {
  const path = agentBoardScopePath(scratchHome);
  const dir = join(scratchHome, "secrets");
  const warns = [];
  const orig = console.warn; console.warn = (m) => warns.push(String(m));
  try {
    resetAgentBoardScopeWarning();
    setScope(["lab"]);
    assert.deepEqual(readAgentBoardProjects(scratchHome), [{ id: 1, uuid: "uuid-lab", slug: "lab" }], "the well-formed file reads");
    chmodSync(path, 0o640);
    assert.deepEqual(readAgentBoardProjects(scratchHome), [], "group-readable is refused");
    assert.equal(warns.length, 1);
    assert.deepEqual(readAgentBoardProjects(scratchHome), []);
    assert.equal(warns.length, 1, "one warning per process");
    unlinkSync(path);
    const other = join(scratchHome, "elsewhere.json");
    writeFileSync(other, JSON.stringify({ projects: [{ id: 1, uuid: "uuid-lab", slug: "lab" }] }), { mode: 0o600 });
    symlinkSync(other, path);
    resetAgentBoardScopeWarning();
    assert.deepEqual(readAgentBoardProjects(scratchHome), [], "a symlink is refused");
    assert.equal(warns.length, 2);
    unlinkSync(path);
    writeFileSync(path, "not json", { mode: 0o600 });
    resetAgentBoardScopeWarning();
    assert.deepEqual(readAgentBoardProjects(scratchHome), []);
    assert.equal(warns.length, 3);
    setScope(["lab"]);
    chmodSync(dir, 0o755);
    resetAgentBoardScopeWarning();
    assert.deepEqual(readAgentBoardProjects(scratchHome), [], "a secrets dir with group/other bits is refused");
    assert.equal(warns.length, 4);
    assert.ok(warns.every((w) => !w.includes("lab")), "no value in a warning");
  } finally { console.warn = orig; chmodSync(dir, 0o700); }
});

test("an unsafe scope file leaves an agent with no projects over the wire", async () => {
  setScope(["lab"]);
  const id = await addCard("scoped", 1);
  const client = await connect("/board/mcp", state.agentToken);
  assert.equal((await call(client, "board_get_item", { id })).isError, undefined);
  chmodSync(agentBoardScopePath(scratchHome), 0o664);
  assert.equal((await call(client, "board_get_item", { id })).isError, true);
  chmodSync(agentBoardScopePath(scratchHome), 0o600);
  await client.close();
});

test("projects set / clear / list through the CLI; an unknown or archived slug is refused and writes nothing", async () => {
  clearScope();
  assert.equal((await runCliArgs("projects")).out, "none\n");
  const bad = await runCliArgs("projects", "set", "lab,nope");
  assert.equal(bad.code, 1);
  assert.match(bad.err, /not an active project: nope/);
  assert.equal(existsSync(agentBoardScopePath(scratchHome)), false, "nothing written");
  await state.cdb.execute("INSERT INTO project_spaces (id, name, slug, archived_at) VALUES (9, 'Old', 'old', datetime('now'))");
  assert.equal((await runCliArgs("projects", "set", "old")).code, 1, "an archived project is not active");
  const bad2 = await runCliArgs("projects", "set", "../x");
  assert.equal(bad2.code, 1);
  const ok = await runCliArgs("projects", "set", "lab, elsewhere");
  assert.equal(ok.code, 0);
  assert.equal(statSync(agentBoardScopePath(scratchHome)).mode & 0o777, 0o600);
  assert.equal(statSync(join(scratchHome, "secrets")).mode & 0o777, 0o700);
  assert.deepEqual(JSON.parse(readFileSync(agentBoardScopePath(scratchHome), "utf8")), { projects: [
    { id: 1, uuid: "uuid-lab", slug: "lab" }, { id: 2, uuid: "uuid-else", slug: "elsewhere" }] });
  assert.equal((await runCliArgs("projects")).out, "lab\nelsewhere\n");
  assert.equal((await runCliArgs("projects", "clear")).out, "cleared\n");
  assert.equal((await runCliArgs("projects")).out, "none\n");
  assert.equal((await runCliArgs("projects", "bogus")).code, 1);
});

test("writing agent_board.projects into the settings table changes NOTHING", async () => {
  clearScope();
  const id = await addCard("settings must not widen", 1);
  await writeSetting(state.cdb, "agent_board.projects", JSON.stringify(["lab", "elsewhere"]), { scope: "local" });
  await state.cdb.execute({ sql: "INSERT OR REPLACE INTO dashboard_settings (key, value) VALUES ('agent_board.projects', ?)", args: [JSON.stringify(["lab"])] });
  const client = await connect("/board/mcp", state.agentToken);
  assert.equal(payload(await call(client, "board_list_items", {})).count, 0);
  assert.equal((await call(client, "board_get_item", { id })).isError, true);
  assert.equal((await call(client, "board_create_item", { title: "x", project_id: 1 })).isError, true);
  await client.close();
});

// ---- the scope names projects by id + uuid + slug (crow.db is bot-writable) ----

async function agentSees(id) {
  const client = await connect("/board/mcp", state.agentToken);
  try { return (await call(client, "board_get_item", { id })).isError !== true; } finally { await client.close(); }
}

test("a slug swap in crow.db is refused: the whole scope goes, not just the swapped project", async () => {
  setScope(["lab"]);
  const labCard = await addCard("lab card (swap)", 1);
  const otherCard = await addCard("private card (swap)", 2);
  assert.equal(await agentSees(labCard), true);
  // a bot renames lab away and gives its slug to a private project
  await state.cdb.execute("UPDATE project_spaces SET slug = 'lab-old' WHERE id = 1");
  await state.cdb.execute("UPDATE project_spaces SET slug = 'lab' WHERE id = 2");
  try {
    assert.equal(await agentSees(labCard), false, "the renamed project is not trusted by its old slug");
    assert.equal(await agentSees(otherCard), false, "and the project that took the slug is not reached");
  } finally {
    await state.cdb.execute("UPDATE project_spaces SET slug = 'lab-tmp' WHERE id = 2");
    await state.cdb.execute("UPDATE project_spaces SET slug = 'lab' WHERE id = 1");
    await state.cdb.execute("UPDATE project_spaces SET slug = 'elsewhere' WHERE id = 2");
  }
  assert.equal(await agentSees(labCard), true, "restored, it matches again");
});

test("a freed slug reused by a new project, or a replaced uuid, is refused", async () => {
  setScope(["lab", "elsewhere"]);
  const labCard = await addCard("lab card (reuse)", 1);
  const elseCard = await addCard("elsewhere card (reuse)", 2);
  assert.equal(await agentSees(elseCard), true);
  await state.cdb.execute("UPDATE project_spaces SET slug = 'gone' WHERE id = 1");
  await state.cdb.execute("INSERT INTO project_spaces (id, uuid, name, slug) VALUES (7, 'uuid-new', 'Impostor', 'lab')");
  try {
    assert.equal(await agentSees(labCard), false);
    assert.equal(await agentSees(elseCard), false, "any mismatch refuses the whole scope");
  } finally {
    await state.cdb.execute("DELETE FROM project_spaces WHERE id = 7");
    await state.cdb.execute("UPDATE project_spaces SET slug = 'lab' WHERE id = 1");
  }
  await state.cdb.execute("UPDATE project_spaces SET uuid = 'other-uuid' WHERE id = 1");
  try { assert.equal(await agentSees(labCard), false, "same id and slug, different uuid"); }
  finally { await state.cdb.execute("UPDATE project_spaces SET uuid = 'uuid-lab' WHERE id = 1"); }
  assert.equal(await agentSees(labCard), true);
});

test("an old slug-only scope file is a fault: nothing in scope, one warning", async () => {
  const path = agentBoardScopePath(scratchHome);
  try { unlinkSync(path); } catch { /* absent */ }
  mkdirSync(join(scratchHome, "secrets"), { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify({ projects: ["lab"] }), { mode: 0o600 });
  const warns = [];
  const orig = console.warn; console.warn = (m) => warns.push(String(m));
  try {
    resetAgentBoardScopeWarning();
    assert.deepEqual(readAgentBoardProjects(scratchHome), []);
    assert.deepEqual(readAgentBoardProjects(scratchHome), []);
  } finally { console.warn = orig; }
  assert.equal(warns.length, 1);
  const id = await addCard("slug-only", 1);
  assert.equal(await agentSees(id), false);
  assert.equal((await runCliArgs("projects", "set", "lab")).code, 0, "the CLI rewrites it");
  assert.equal(await agentSees(id), true);
});

test("a project whose uuid is NULL is pinned as null, never as the string \"null\"", async () => {
  await state.cdb.execute("INSERT INTO project_spaces (id, uuid, name, slug) VALUES (11, NULL, 'No uuid', 'nouuid')");
  const card = await addCard("nouuid card", 11);
  assert.equal((await runCliArgs("projects", "set", "nouuid")).code, 0);
  assert.deepEqual(JSON.parse(readFileSync(agentBoardScopePath(scratchHome), "utf8")).projects, [{ id: 11, uuid: null, slug: "nouuid" }]);
  assert.equal(await agentSees(card), true);
  await state.cdb.execute("UPDATE project_spaces SET uuid = 'null' WHERE id = 11");
  assert.equal(await agentSees(card), false, "a uuid that appeared (even the text 'null') no longer matches");
  await state.cdb.execute("UPDATE project_spaces SET uuid = NULL WHERE id = 11");
  assert.equal(await agentSees(card), true);
  setScope(["lab"]);
});

// ---- text of a bot's card, attribution separator, token file location ----

test("an agent cannot change the text of a card assigned to a bot, but can move and archive it", async () => {
  setScope(["lab"]);
  const id = await addCard("bot's card", 1);
  await state.tdb.execute({ sql: "UPDATE tasks_items SET assigned_bot = 'hank' WHERE id = ?", args: [id] });
  const client = await connect("/board/mcp", state.agentToken);
  for (const f of [{ title: "x" }, { description: "x" }, { action_needed: "x" }, { tags: "x" }]) {
    const r = await call(client, "board_update_item", { id, ...f });
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /assigned to a bot|agent_refused/);
  }
  const clear = await call(client, "board_update_item", { id, tags: "" });
  assert.equal(clear.isError, true, "clearing report-pickup (the untrusted-quote marker) is refused");
  assert.match(clear.content[0].text, /agent_refused|assigned to a bot/);
  assert.equal((await call(client, "board_update_item", { id, tags: "t" })).isError, true);
  assert.notEqual((await call(client, "board_update_item", { id, priority: 2 })).isError, true, "other fields are fine");
  assert.notEqual((await call(client, "board_move_item", { id, status: "in_progress" })).isError, true);
  assert.notEqual((await call(client, "board_archive_item", { id })).isError, true);
  await client.close();
});

test("the recorded author cannot equal a bot id: the separator is outside the bot-id charset", async () => {
  const ctx = botActorWriteContext({ kind: "agent", id: "hank", jobId: null });
  assert.equal(ctx.authorId, "agent/hank");
  assert.doesNotMatch(ctx.authorId, /^[A-Za-z0-9._@:-]+$/, "no real bot id can be spelled this way");
});

test("an agent's decision option that assigns a bot is refused", async () => {
  setScope(["lab"]);
  const client = await connect("/board/mcp", state.agentToken);
  const r = await call(client, "board_ask_decision", { project_id: 1, decision: {
    question: "Q?", fingerprint: "assign-bot-fp", batch: "assign-bot-batch",
    options: [{ label: "Yes", consequence: "c", recommended: true, then: { create_card: { title: "t", assign_bot: "hank" } } }, { label: "No", consequence: "n" }],
  } });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /assign a card to a bot/);
  await client.close();
});

test("the raw token lives in the secrets dir, and minting over a planted file is refused", async () => {
  assert.equal(tokenFile(), join(scratchHome, "secrets", "agent-board-token"));
  assert.equal(existsSync(join(scratchHome, "agent-board-token")), false, "nothing at the old home-root path");
  assert.equal(statSync(join(scratchHome, "secrets")).mode & 0o777, 0o700);
  const live = readFileSync(tokenFile(), "utf8");
  // a re-mint over our OWN file is a rotation
  assert.equal((await runCliArgs("mint")).out, "minted\n");
  const rotated = readFileSync(tokenFile(), "utf8");
  assert.notEqual(rotated, live);
  state.agentToken = rotated;
  // a pre-planted file (as a bot spawned before the mint could have left) is refused and left alone
  await runCliArgs("revoke");
  writeFileSync(tokenFile(), "planted-by-someone", { mode: 0o666 });
  const r = await runCliArgs("mint");
  assert.equal(r.code, 1);
  assert.match(r.err, /refusing to mint/);
  assert.equal(readFileSync(tokenFile(), "utf8"), "planted-by-someone", "the planted file is untouched");
  assert.equal((await getAgentBoardTokenMeta(state.cdb)).present, false, "and no verifier was written");
  // a planted symlink is refused too
  unlinkSync(tokenFile());
  const target = join(scratchHome, "elsewhere-target");
  writeFileSync(target, "keep", { mode: 0o600 });
  symlinkSync(target, tokenFile());
  assert.equal((await runCliArgs("mint")).code, 1);
  assert.equal(readFileSync(target, "utf8"), "keep");
  unlinkSync(tokenFile());
  // clear, then a fresh mint works again for the revoke test that follows
  assert.equal((await runCliArgs("mint")).out, "minted\n");
  state.agentToken = readFileSync(tokenFile(), "utf8");
  assert.equal(statSync(tokenFile()).mode & 0o777, 0o600);
});

// ---- revoke ----

test("revoke closes the door at once and deletes the file", async () => {
  const r = await runCli("revoke");
  assert.equal(r.out, "revoked\n");
  assert.equal(existsSync(tokenFile()), false);
  assert.equal((await getAgentBoardTokenMeta(state.cdb)).present, false);
  await assert.rejects(() => connect("/board/mcp", state.agentToken));
  assert.equal((await runCli("show-meta")).out, "absent\n");
});

