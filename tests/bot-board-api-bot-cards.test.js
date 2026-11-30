/**
 * #36: GET /dashboard/bot-board-api/bot/:id/cards — one bot's board cards, grouped into the
 * Board's four lanes, for the Perch chat's Board panel.
 *
 * It answers the owner's own local password session only. A plain or SSO session, a signed
 * peer (crossHostAuth), a request from this machine itself, and a request with no session (a
 * board, bot or agent token is not a dashboard session) all get 403 and no card data.
 *
 * The router is mounted behind a stub auth that, like dashboardAuth, only copies the session
 * cookie onto req.dashboardSession; the owner check under test is the route's own.
 */
import { markBotDefPreEra } from "./helpers/bot-def-pre-era.mjs";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { markFromLaptop } from "./helpers/off-box.js";

const dir = mkdtempSync(join(tmpdir(), "bba-bot-cards-"));
process.env.CROW_DATA_DIR = dir;
const HOME = join(dir, "home");
process.env.CROW_HOME = HOME;
mkdirSync(HOME, { recursive: true });
markBotDefPreEra(HOME);
delete process.env.CROW_DB_PATH;
const TASKS = join(dir, "tasks.db");
process.env.CROW_TASKS_DB_PATH = TASKS;
const DB_FILE = join(dir, "crow.db");
const REPO = new URL("..", import.meta.url).pathname;

let server, base, P1;
const ids = {};

before(async () => {
  execFileSync(process.execPath, ["scripts/init-db.js"], { env: { ...process.env }, stdio: "pipe", cwd: REPO });
  const { hashToken } = await import("../servers/gateway/dashboard/auth.js");
  const c = new Database(DB_FILE);
  P1 = Number(c.prepare("INSERT INTO project_spaces (slug, name) VALUES ('alpha','Alpha')").run().lastInsertRowid);
  const PERCH = JSON.stringify({ gateways: [{ type: "perch" }] });
  const bot = c.prepare("INSERT INTO pi_bot_defs (bot_id, display_name, definition, enabled, project_id) VALUES (?,?,?,?,?)");
  bot.run("scout", "Scout", PERCH, 1, P1);
  bot.run("plain", "Plain", "{}", 1, null);
  bot.run("custom", "Custom", JSON.stringify({ tracker_config: { type: "custom" } }), 1, null);
  bot.run("asleep", "Asleep", PERCH, 0, P1);
  const tok = c.prepare("INSERT INTO oauth_tokens (token, token_type, client_id, scopes, expires_at, created_at) VALUES (?, 'access', 'dashboard', ?, datetime('now','+1 day'), '2026-06-01 00:00:00')");
  tok.run(hashToken("owner-sess"), "dashboard");
  tok.run(hashToken("plain-sess"), "");
  tok.run(hashToken("sso-sess"), "dashboard sso src:instance-peer");
  c.close();

  const t = new Database(TASKS);
  t.exec(`CREATE TABLE tasks_items (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL,
    description TEXT, status TEXT NOT NULL DEFAULT 'pending', priority INTEGER DEFAULT 3,
    parent_id INTEGER, project_id INTEGER, assigned_bot TEXT, board_id INTEGER, action_needed TEXT,
    data_json TEXT NOT NULL DEFAULT '{}', archived_at TEXT, completed_at TEXT,
    created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now')));
    CREATE TABLE board_results (id INTEGER PRIMARY KEY AUTOINCREMENT, item_id INTEGER NOT NULL,
      outcome TEXT NOT NULL DEFAULT 'success', status TEXT NOT NULL DEFAULT 'recorded');
    CREATE TABLE board_defs (id INTEGER PRIMARY KEY AUTOINCREMENT, slug TEXT UNIQUE, project_id INTEGER UNIQUE,
      display_name TEXT NOT NULL, status_values TEXT NOT NULL, terminal_values TEXT NOT NULL, fields_json TEXT NOT NULL DEFAULT '[]')`);
  const card = t.prepare("INSERT INTO tasks_items (title, status, project_id, action_needed, archived_at, parent_id, completed_at) VALUES (?,?,?,?,?,?,?)");
  const add = (key, title, status, { project = P1, ask = null, archived = null, parent = null, done = null } = {}) => {
    ids[key] = Number(card.run(title, status, project, ask, archived, parent, done).lastInsertRowid);
  };
  add("next", "Up next card", "pending");
  add("ask", "Asks the owner", "pending", { ask: "Which draft?" });
  add("archived", "Archived card", "pending", { archived: "2026-11-01" });
  add("otherProject", "Another project's card", "pending", { project: P1 + 100 });
  add("sub", "A subtask", "pending", { parent: 1 });
  for (let i = 1; i <= 7; i++) add(`done${i}`, `Done ${i}`, "done", { done: `2026-11-0${i} 10:00:00` });
  add("result", "Has a result waiting", "in_progress");
  t.prepare("INSERT INTO board_results (item_id, outcome, status) VALUES (?, 'partial', 'recorded')").run(ids.result);
  t.close();

  const { default: botBoardApiRouter } = await import("../servers/gateway/routes/bot-board-api.js");
  const { parseCookies } = await import("../servers/gateway/dashboard/auth.js");
  const { default: express } = await import("express");
  const auth = (req, res, next) => {
    const s = parseCookies(req).crow_session;
    if (s) req.dashboardSession = s;
    if (req.headers["x-test-crosshost"] === "1") req.crossHostAuth = { ok: true };
    if (req.headers["x-test-local"] !== "1") markFromLaptop(req);
    next();
  };
  const app = express();
  app.use(express.json());
  app.use(botBoardApiRouter(auth));
  await new Promise((r) => { server = app.listen(0, "127.0.0.1", r); });
  base = "http://127.0.0.1:" + server.address().port + "/dashboard/bot-board-api";
});

after(() => { server?.close(); rmSync(dir, { recursive: true, force: true }); });

async function get(bot, headers = { cookie: "crow_session=owner-sess" }) {
  const r = await fetch(`${base}/bot/${encodeURIComponent(bot)}/cards`, { headers });
  return { status: r.status, body: await r.json().catch(() => null) };
}
const idsOf = (lane) => lane.map((c) => c.id);

test("the owner's session gets the bot's cards in the Board's four lanes", async () => {
  const r = await get("scout");
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.board, "on");
  assert.equal(r.body.bot.id, "scout");
  assert.equal(r.body.bot.name, "Scout");
  assert.equal(r.body.bot.perch, true);
  assert.deepEqual(Object.keys(r.body.lanes), ["needs_you", "working", "up_next", "done"]);
  assert.deepEqual(idsOf(r.body.lanes.up_next), [ids.next]);
  assert.deepEqual(idsOf(r.body.lanes.needs_you).sort(), [ids.ask, ids.result].sort());
  const waiting = r.body.lanes.needs_you.find((c) => c.id === ids.result);
  assert.equal(waiting.latest_result_status, "recorded");
  assert.equal(waiting.latest_result_outcome, "partial");
  assert.equal(typeof waiting.latest_result_id, "number");
  const next = r.body.lanes.up_next[0];
  assert.equal(next.title, "Up next card");
  assert.equal(next.lane, "up_next");
  assert.match(next.version, /^[0-9a-f]{16}$/, "the lane-move version rides along");
  assert.match(next.href, /bot-board/, "each card links to its drawer");
});

test("archived cards, subtasks and other projects' cards are left out", async () => {
  const r = await get("scout");
  const all = Object.values(r.body.lanes).flat().map((c) => c.id);
  for (const k of ["archived", "sub", "otherProject"]) assert.ok(!all.includes(ids[k]), `${k} must not be listed`);
});

test("Done shows the 5 most recently finished cards; the count keeps the full number", async () => {
  const r = await get("scout");
  assert.deepEqual(idsOf(r.body.lanes.done), [ids.done7, ids.done6, ids.done5, ids.done4, ids.done3]);
  assert.equal(r.body.counts.done, 7);
  assert.equal(r.body.counts.up_next, 1);
});

test("a bot with no board answers board off, with no lanes and a Turn on offer", async () => {
  const r = await get("plain");
  assert.equal(r.status, 200);
  assert.equal(r.body.board, "off");
  assert.equal(r.body.turn_on, true);
  assert.equal(r.body.lanes, null);
  assert.equal(r.body.bot.perch, false);
});

test("a custom-tracker bot is not a card board: no lanes, no Turn on", async () => {
  const r = await get("custom");
  assert.equal(r.status, 200);
  assert.equal(r.body.board, "off");
  assert.equal(r.body.turn_on, false);
  assert.equal(r.body.lanes, null);
});

test("an unknown or disabled bot is 404", async () => {
  assert.equal((await get("nobody")).status, 404);
  assert.equal((await get("asleep")).status, 404);
});

test("only the owner's local password session: every other caller gets 403 and no cards", async () => {
  const cases = {
    "no session (a board, bot or agent token is not a dashboard session)": { authorization: "Bearer some-board-token" },
    "a plain-scope session": { cookie: "crow_session=plain-sess" },
    "an SSO session from a peer instance": { cookie: "crow_session=sso-sess" },
    "a signed peer request": { cookie: "crow_session=owner-sess", "x-test-crosshost": "1" },
    "the owner's session from this machine itself": { cookie: "crow_session=owner-sess", "x-test-local": "1" },
    "an unknown session": { cookie: "crow_session=made-up" },
  };
  for (const [name, headers] of Object.entries(cases)) {
    const r = await get("scout", headers);
    assert.equal(r.status, 403, name);
    assert.equal(r.body.error, "not_owner", name);
    assert.equal(r.body.lanes, undefined, `${name}: no card data`);
  }
});
