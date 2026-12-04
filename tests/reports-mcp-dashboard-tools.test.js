// The bot reports door's DASHBOARD tools (servers/gateway/reports/mcp.js, plan T6): the four tools the
// data-dashboard add-on's case studies were replaced with, served on the SAME door — one mount, the
// same path-scoped `reports` token, the same signed `reports` actor, the same verified bot, the same
// home project, the same rate caps and the same refusals.
//
// What this file pins:
//   - `crow_dashboard_create` makes a DRAFT report in the bot's own project with delivery mode
//     `dashboard`, and with a recipe it saves a bot revision through the very path
//     `crow_report_set_recipe` takes: nothing approved, nothing live, no author seal;
//   - a dashboard reads nothing before the owner's go-live: no run row, no version, `live: false`, and
//     `crow_dashboard_run` only QUEUES a preview request the way `crow_report_preview` does;
//   - `crow_dashboard_update` / `crow_dashboard_run` refuse a report that is not a dashboard with the
//     fixed `not_a_dashboard` sentence, and the run keeps the per-report preview window;
//   - `crow_dashboard_list` answers this bot's own project's dashboards only — id, title and a status
//     word — and never a recipe, a source, a recipient or a credential;
//   - the door's own invariants still hold for the new tools: no credentials is 401, a bot with no
//     project is `no_project`, and another project's report id answers exactly what a missing id does;
//   - the report proposal tools still refuse a dashboard (no recipient, no schedule proposal).
//
// Harness: a scratch crow.db (init-db) and a scratch CROW_HOME (CROW_DATA_DIR/CROW_HOME repointed before
// any gateway module is imported), two projects, three bots (one with no project), the real reports token
// minted at boot and read back from `secrets/reports-token`, the real per-boot actor key and the real
// mount stack (the global JSON parser, the real local-token middleware, the door's own mount guard,
// mountMcpServer), exactly as tests/reports-mcp.test.js wires it. No keychain key is written on purpose:
// these tools never seal anything, and a run that needs a seal must refuse rather than pass.
import { markBotDefPreEra } from "./helpers/bot-def-pre-era.mjs";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import express from "express";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { rmScratch } from "./helpers/safe-rm.js";

const root = mkdtempSync(join(tmpdir(), "reports-mcp-dashboard-"));
/** The scratch home, held in a constant: cleanup never re-reads the env (tests/helpers/safe-rm.js). */
const CROW_HOME = join(root, "home");
process.env.CROW_DATA_DIR = join(root, "master");
process.env.CROW_HOME = CROW_HOME;
markBotDefPreEra(process.env.CROW_HOME);
delete process.env.CROW_DB_PATH;
process.env.CROW_TASKS_DB_PATH = join(root, "master", "tasks.db");
mkdirSync(CROW_HOME, { recursive: true });
const REPO = new URL("..", import.meta.url).pathname;
const MASTER = join(root, "master", "crow.db");

const { createDbClient } = await import("../servers/db.js");
const { SessionManager } = await import("../servers/gateway/session-manager.js");
const { mountMcpServer } = await import("../servers/gateway/routes/mcp.js");
const { localTokenAuthMiddleware, ensureReportsToken } = await import("../servers/gateway/local-token.js");
const door = await import("../servers/gateway/reports/mcp.js");
const {
  createReport, getReport, updateReportColumns,
} = await import("../servers/gateway/reports/store.js");
const {
  initGatewayActorKey, signReportsActor, verifyReportsActorSig,
} = await import("../scripts/pi-bots/actor-sig.mjs");

const BOT = "hank";
const OTHER_BOT = "otto";
/** A verified bot with no project of its own: `no_project`, never a project a call could name. */
const NO_PROJECT_BOT = "nora";

const TEST_TIMEOUT = 30_000;
const FETCH_TIMEOUT = 10_000;

/** The fixed sentence a refusal carries (servers/gateway/reports/mcp.js REFUSAL_TEXT). */
const NOT_A_DASHBOARD = "That report is not a dashboard, so nothing happened.";
const DASHBOARD_NO_RECIPIENTS = "This report is a dashboard, which goes to nobody, so no recipient was added.";
const DASHBOARD_NO_SCHEDULE = "This report is a dashboard, which is opened by hand, so it is never scheduled.";
const RATE_LIMITED = "That was asked too often, so nothing was done. Try again later.";
const NO_PROJECT = "This bot has no project of its own, so nothing happened. The owner adds the bot to a project in Bot Builder.";

/** A recipe that is valid under the server's own block registry and reads nothing. */
const TEXT_RECIPE = {
  blocks: [{ id: "b1", type: "text", settings: { heading: "Weekly listings", content: "Nothing yet." } }],
};
/** A recipe the door must never hand back: it is not in any dashboard list answer. */
const RECIPE_SENTINEL = "RECIPE-SENTINEL-DO-NOT-ECHO";

const state = { servers: [], sessions: [], managers: [], dbs: [] };

/** Close one MCP session the way a well-behaved client does: a DELETE, then the client. */
async function endSession({ client, transport }) {
  try { await transport?.terminateSession?.(); } catch { /* session already gone */ }
  try { await client?.close(); } catch { /* already closed */ }
}

/** Close an HTTP server for real: destroy live sockets, then await the close callback (bounded). */
function closeServer(server) {
  return new Promise((resolve) => {
    let settled = false;
    const done = () => { if (!settled) { settled = true; resolve(); } };
    try { server.closeAllConnections?.(); } catch { /* never listened */ }
    try { server.close(done); } catch { done(); }
    setTimeout(done, 2000).unref?.();
  });
}

after(async () => {
  for (const session of state.sessions) await endSession(session);
  for (const manager of state.managers) { try { await manager.closeAll(); } catch { /* ignore */ } }
  for (const server of state.servers) await closeServer(server);
  for (const db of state.dbs) { try { db.close(); } catch { /* ignore */ } }
  await new Promise((resolve) => setTimeout(resolve, 0));
  rmScratch(root);
});

before(() => {
  mkdirSync(join(root, "master"), { recursive: true });
  execFileSync(process.execPath, ["scripts/init-db.js"], {
    env: { ...process.env, CROW_DATA_DIR: join(root, "master") },
    stdio: "pipe",
    cwd: REPO,
  });
  const raw = new Database(MASTER);
  raw.pragma("wal_checkpoint(TRUNCATE)");
  raw.close();
  initGatewayActorKey();
});

/**
 * One scratch instance: a copied crow.db, two projects, three bots, a minted reports token read back
 * from the secrets file, the real mount stack, and a listening server.
 */
async function setup() {
  rmScratch(join(CROW_HOME, "secrets"));
  markBotDefPreEra(CROW_HOME);
  const dir = mkdtempSync(join(root, "t-"));
  const crow = join(dir, "crow.db");
  copyFileSync(MASTER, crow);
  const db = createDbClient(crow);
  state.dbs.push(db);

  const projectIds = [];
  for (const name of ["alpha", "beta"]) {
    const made = await db.execute({
      sql: `INSERT INTO project_spaces (slug, name, type, status, storage_prefix)
            VALUES (?, ?, 'general', 'active', ?)`,
      args: [name, name, `projects/${name}/`],
    });
    projectIds.push(Number(made.lastInsertRowid));
  }
  const [projectA, projectB] = projectIds;
  for (const [botId, projectId] of [[BOT, projectA], [OTHER_BOT, projectB], [NO_PROJECT_BOT, null]]) {
    await db.execute({
      sql: "INSERT INTO pi_bot_defs (bot_id, display_name, definition, enabled, project_id) VALUES (?, ?, '{}', 1, ?)",
      args: [botId, botId, projectId],
    });
  }

  await ensureReportsToken(db);
  const reportsToken = readFileSync(join(CROW_HOME, "secrets", "reports-token"), "utf8").trim();

  const createDb = () => {
    const client = createDbClient(crow);
    state.dbs.push(client);
    return client;
  };

  const app = express();
  app.use(express.json());
  app.use(localTokenAuthMiddleware(db));
  const authMiddleware = (req, res, next) => (req.localTokenAuth
    ? next()
    : res.status(401).json({ error: "unauthorized" }));
  const sessionManager = new SessionManager();
  state.managers.push(sessionManager);
  const peerExposureGate = async () => true;

  app.use(door.REPORTS_MCP_PREFIX, door.reportsMountAuth({ createDb }));
  mountMcpServer(app, door.REPORTS_MCP_PREFIX, () => door.createReportsMcpServer({
    createDb, verifyActor: verifyReportsActorSig,
  }), sessionManager, authMiddleware, peerExposureGate);

  const server = await new Promise((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });
  state.servers.push(server);
  const base = `http://127.0.0.1:${server.address().port}`;

  const connect = async (headers) => {
    const transport = new StreamableHTTPClientTransport(new URL(base + door.REPORTS_DOOR_PATH), {
      requestInit: { headers },
    });
    const client = new Client({ name: "reports-dashboard-door-test", version: "0" });
    try {
      await client.connect(transport);
    } catch (err) {
      try { await client.close(); } catch { /* ignore */ }
      try { await transport.close(); } catch { /* ignore */ }
      throw err;
    }
    state.sessions.push({ client, transport });
    return client;
  };

  const post = async (headers, body = { jsonrpc: "2.0", id: 1, method: "tools/list" }) => {
    const res = await fetch(base + door.REPORTS_DOOR_PATH, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(FETCH_TIMEOUT),
    });
    const status = res.status;
    try { await res.body?.cancel(); } catch { /* already consumed */ }
    return status;
  };

  const signingHeaders = ({ token = reportsToken, botId = BOT, threadId = "perch-1", gatewayType = "perch" } = {}) => ({
    Authorization: "Bearer " + token,
    "X-Crow-Actor-Kind": "reports",
    "X-Crow-Actor-Id": botId,
    "X-Crow-Actor-Thread": threadId,
    "X-Crow-Actor-Gateway": gatewayType,
    "X-Crow-Actor-Sig": signReportsActor({ botId, threadId, gatewayType }),
  });

  return { db, projectA, projectB, reportsToken, connect, post, signingHeaders, base };
}

/** A tool result's JSON body. */
const payload = (result) => JSON.parse(result.content[0].text);

/** One tool call's raw result. */
const call = (client, name, args = {}) => client.callTool({ name, arguments: args });

/** How many rows a table holds in this instance. */
async function count(db, table, where = "", args = []) {
  const { rows } = await db.execute({ sql: `SELECT COUNT(*) AS n FROM ${table} ${where}`, args });
  return Number(rows[0].n);
}

/* ------------------------------------------------------------------ the surface */

test("the door serves the thirteen tools, the four dashboard ones included", async () => {
  const s = await setup();
  const client = await s.connect(s.signingHeaders());

  const { tools } = await client.listTools();
  const names = tools.map((tool) => tool.name).sort();
  assert.deepEqual(names, [...door.REPORTS_TOOL_NAMES].sort());
  assert.equal(door.REPORTS_TOOL_NAMES.length, 13);
  for (const name of [
    "crow_dashboard_create", "crow_dashboard_update", "crow_dashboard_run", "crow_dashboard_list",
  ]) {
    assert.ok(names.includes(name), `${name} is served`);
  }
  // Still no tool whose name could approve, apply, add a recipient or touch mail.
  for (const name of door.REPORTS_TOOL_NAMES) {
    assert.doesNotMatch(name, /approve|apply|go_live|add_recipient|mail/, name);
  }
}, { timeout: TEST_TIMEOUT });

/* ------------------------------------------------------------------ create */

test("create makes a draft dashboard in the bot's own project", async () => {
  const s = await setup();
  const client = await s.connect(s.signingHeaders());

  const out = payload(await call(client, "crow_dashboard_create", { title: "Ops dashboard" }));
  assert.deepEqual(Object.keys(out).sort(), ["deliveryMode", "reportId", "status"]);
  assert.equal(out.status, "draft");
  assert.equal(out.deliveryMode, "dashboard");
  assert.match(out.reportId, /^rpt-[0-9a-f]{16}$/);

  const row = await getReport(s.db, out.reportId);
  assert.equal(Number(row.project_id), s.projectA, "the bot's own project, never one a call named");
  assert.equal(row.bot_id, BOT);
  assert.equal(row.delivery_mode, "dashboard");
  assert.equal(row.status, "draft");
  assert.equal(Number(row.recipe_rev), 0, "no recipe was given, so nothing was saved");
  assert.equal(row.live_seal, null);
  assert.equal(row.schedule_id, null);
  assert.equal(row.sender_account_id, null);

  // A dashboard's own status answer, on the same door: a draft that is not live.
  const status = payload(await call(client, "crow_report_status", { reportId: out.reportId }));
  assert.equal(status.status, "draft");
  assert.equal(status.live, false);
}, { timeout: TEST_TIMEOUT });

test("create with a recipe saves a bot revision the owner must approve", async () => {
  const s = await setup();
  const client = await s.connect(s.signingHeaders());

  const out = payload(await call(client, "crow_dashboard_create", {
    title: "Ops dashboard", recipe: TEXT_RECIPE,
  }));
  assert.equal(out.deliveryMode, "dashboard");
  assert.equal(out.status, "draft");
  assert.equal(out.rev, 1, "the first save is revision 1");
  assert.equal(out.pendingFreeChange, false);
  assert.equal(out.needsGoLive, false);
  assert.equal(typeof out.next, "string", "and the same `next` words set_recipe answers");

  const row = await getReport(s.db, out.reportId);
  assert.equal(row.delivery_mode, "dashboard");
  assert.equal(row.status, "draft", "a bot save approves nothing");
  assert.equal(row.live_rev, null, "nothing live was stamped");
  assert.equal(row.live_seal, null);
  assert.equal(row.live_nonce, null);
  assert.equal(row.approved_preview_run, null);
  assert.equal(Number(row.recipe_rev), 1);
  // The owner's own settings were not touched: a dashboard carries no sender.
  assert.equal(row.sender_account_id, null);

  const revision = await s.db.execute({
    sql: "SELECT author_kind, recipe_json FROM report_recipe_revisions WHERE report_id = ? AND rev = 1",
    args: [out.reportId],
  });
  assert.equal(revision.rows.length, 1);
  assert.equal(revision.rows[0].author_kind, "bot", "the revision is a bot's, never the owner's");
  assert.equal(await count(s.db, "report_state", "WHERE report_id = ? AND key LIKE 'revision_author:%'",
    [out.reportId]), 0, "and it carries no author seal");
  assert.equal(await count(s.db, "report_approvals_audit", "WHERE report_id = ?", [out.reportId]), 0,
    "no approval was recorded");

  // A recipe the store refuses is refused here with the same words set_recipe uses, and no revision is
  // written for it: the dashboard stays the empty draft it was created as.
  const refused = await call(client, "crow_dashboard_create", {
    title: "Bad recipe", recipe: { blocks: [{ id: "b1", type: "nope" }] },
  });
  assert.equal(refused.isError, true);
  assert.equal(payload(refused).error, "bad_recipe");
}, { timeout: TEST_TIMEOUT });

/* ------------------------------------------------------- reads nothing yet */

test("a bot's dashboard reads nothing before the owner's go-live", async () => {
  const s = await setup();
  const client = await s.connect(s.signingHeaders());

  const created = payload(await call(client, "crow_dashboard_create", {
    title: "Ops dashboard", recipe: TEXT_RECIPE,
  }));

  // No run has happened, no version exists and the report does not read as live.
  assert.equal(await count(s.db, "report_runs", "WHERE report_id = ?", [created.reportId]), 0);
  assert.equal(await count(s.db, "report_versions", "WHERE report_id = ?", [created.reportId]), 0);
  assert.equal(await count(s.db, "report_usage", "WHERE report_id = ?", [created.reportId]), 0);
  const status = payload(await call(client, "crow_report_status", { reportId: created.reportId }));
  assert.equal(status.live, false);
  assert.equal(status.status, "draft");
  assert.deepEqual(status.runs, []);

  // A preview request is a REQUEST: nothing was read, nothing was rendered, nothing was stamped.
  const queued = payload(await call(client, "crow_dashboard_run", { reportId: created.reportId }));
  assert.deepEqual(Object.keys(queued).sort(), ["queued", "runId"]);
  assert.equal(queued.queued, true);
  assert.equal(await count(s.db, "report_runs", "WHERE report_id = ?", [created.reportId]), 0,
    "the door only leaves a request behind");
  assert.equal(await count(s.db, "report_versions", "WHERE report_id = ?", [created.reportId]), 0);
  const after = await getReport(s.db, created.reportId);
  assert.equal(after.status, "draft");
  assert.equal(after.live_seal, null);
}, { timeout: TEST_TIMEOUT });

/* --------------------------------------------------------------- the mode rule */

test("update and run refuse a report that is not a dashboard", async () => {
  const s = await setup();
  const client = await s.connect(s.signingHeaders());
  // A plain report: `createReport`'s own default delivery mode.
  const { id: mailReport } = await createReport(s.db, {
    projectId: s.projectA, owner: "owner", botId: BOT, title: "Weekly listings",
  });
  const before = await getReport(s.db, mailReport);
  assert.notEqual(before.delivery_mode, "dashboard");

  const update = await call(client, "crow_dashboard_update", { reportId: mailReport, recipe: TEXT_RECIPE });
  assert.equal(update.isError, true);
  assert.deepEqual(payload(update), { error: "not_a_dashboard", message: NOT_A_DASHBOARD });
  const run = await call(client, "crow_dashboard_run", { reportId: mailReport });
  assert.equal(run.isError, true);
  assert.deepEqual(payload(run), { error: "not_a_dashboard", message: NOT_A_DASHBOARD });

  const after = await getReport(s.db, mailReport);
  assert.equal(Number(after.recipe_rev), Number(before.recipe_rev), "no revision was saved");
  assert.equal(await count(s.db, "report_run_requests", "WHERE report_id = ?", [mailReport]), 0,
    "no run request was queued");
}, { timeout: TEST_TIMEOUT });

test("update saves a bot revision of a dashboard through the set_recipe path", async () => {
  const s = await setup();
  const client = await s.connect(s.signingHeaders());
  const created = payload(await call(client, "crow_dashboard_create", { title: "Ops dashboard" }));

  const out = payload(await call(client, "crow_dashboard_update", {
    reportId: created.reportId, recipe: TEXT_RECIPE,
  }));
  assert.deepEqual(Object.keys(out).sort(), ["needsGoLive", "next", "pendingFreeChange", "rev"],
    "the same answer set_recipe gives, and nothing more");
  assert.equal(out.rev, 1);

  const row = await getReport(s.db, created.reportId);
  assert.equal(row.delivery_mode, "dashboard", "the mode is untouched by a recipe save");
  assert.equal(row.status, "draft");
  assert.equal(row.live_seal, null);

  // It is the same path, so a bad recipe is refused in the same words.
  const refused = await call(client, "crow_dashboard_update", {
    reportId: created.reportId, recipe: { blocks: [{ id: "b1", type: "nope" }] },
  });
  assert.equal(refused.isError, true);
  assert.equal(payload(refused).error, "bad_recipe");
  assert.equal(Number((await getReport(s.db, created.reportId)).recipe_rev), 1, "and no revision was written");
}, { timeout: TEST_TIMEOUT });

/* ------------------------------------------------------------- the preview window */

test("run queues a preview and respects the per-report preview window", async () => {
  const s = await setup();
  const client = await s.connect(s.signingHeaders());
  const created = payload(await call(client, "crow_dashboard_create", { title: "Ops dashboard" }));

  const first = payload(await call(client, "crow_dashboard_run", { reportId: created.reportId }));
  assert.equal(first.queued, true);
  const { rows } = await s.db.execute({
    sql: "SELECT report_id, kind, requested_by, claimed_at FROM report_run_requests WHERE id = ?",
    args: [first.runId],
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].report_id, created.reportId);
  assert.equal(rows[0].kind, "preview");
  assert.equal(rows[0].requested_by, `bot:${BOT}`);
  assert.equal(rows[0].claimed_at, null, "the door queues, it never claims");

  // Three requests nobody has claimed: one more would only lengthen the queue, exactly as the report
  // tool's own cap says.
  const now = Date.now();
  for (let i = 0; i < 3; i += 1) {
    await s.db.execute({
      sql: `INSERT INTO report_run_requests (report_id, kind, requested_by, created_at)
            VALUES (?, 'preview', 'bot:${BOT}', ?)`,
      args: [created.reportId, now],
    });
  }
  const refused = await call(client, "crow_dashboard_run", { reportId: created.reportId });
  assert.equal(refused.isError, true);
  assert.deepEqual(payload(refused), { error: "rate_limited", message: RATE_LIMITED });
  assert.equal(await count(s.db, "report_run_requests", "WHERE report_id = ?", [created.reportId]), 4,
    "nothing was queued");

  // The window is per report: another dashboard of the same bot is not counted against this one.
  const other = payload(await call(client, "crow_dashboard_create", { title: "Another dashboard" }));
  const allowed = payload(await call(client, "crow_dashboard_run", { reportId: other.reportId }));
  assert.equal(allowed.queued, true);
}, { timeout: TEST_TIMEOUT });

/* ------------------------------------------------------------------ list */

test("list answers this bot's own project's dashboards, and nothing else", async () => {
  const s = await setup();
  const client = await s.connect(s.signingHeaders());

  const first = payload(await call(client, "crow_dashboard_create", { title: "Ops dashboard" }));
  const second = payload(await call(client, "crow_dashboard_create", {
    title: "Sales dashboard", recipe: {
      blocks: [{ id: "b1", type: "text", settings: { heading: "Sales", content: RECIPE_SENTINEL } }],
    },
  }));
  // A plain report in the same project: not a dashboard, so not in the answer.
  await createReport(s.db, { projectId: s.projectA, owner: "owner", botId: BOT, title: "Weekly listings" });
  // Another project's dashboard, seeded the way a direct row write would: never in this bot's list.
  const foreign = await createReport(s.db, {
    projectId: s.projectB, owner: "owner", botId: OTHER_BOT, title: "Foreign dashboard",
  });
  await updateReportColumns(s.db, foreign.id, { delivery_mode: "dashboard" });
  // A dashboard whose status column says live: the list shows the same word the status tool uses.
  const live = await createReport(s.db, {
    projectId: s.projectA, owner: "owner", botId: BOT, title: "Live dashboard",
  });
  await updateReportColumns(s.db, live.id, { delivery_mode: "dashboard", status: "live" });

  const out = payload(await call(client, "crow_dashboard_list"));
  assert.deepEqual(Object.keys(out), ["dashboards"], "one field, and nothing more");
  const ids = out.dashboards.map((entry) => entry.reportId).sort();
  assert.deepEqual(ids, [first.reportId, second.reportId, live.id].sort());
  for (const entry of out.dashboards) {
    assert.deepEqual(Object.keys(entry).sort(), ["reportId", "status", "title"],
      "id, title and a status word: no recipe, no source, no address, no run");
  }
  const byId = new Map(out.dashboards.map((entry) => [entry.reportId, entry]));
  assert.equal(byId.get(first.reportId).title, "Ops dashboard");
  assert.equal(byId.get(first.reportId).status, "draft");
  assert.equal(byId.get(live.id).status, "live", "the same status word crow_report_status answers");
  assert.equal(byId.has(foreign.id), false, "another project's dashboard is not listed");

  const json = JSON.stringify(out);
  assert.equal(json.includes(RECIPE_SENTINEL), false, "no recipe text travels out");
  assert.equal(json.includes("Foreign dashboard"), false);
  assert.equal(json.includes("Weekly listings"), false, "a report that is not a dashboard is not listed");

  // A row a direct write planted (crow.db is bot-writable): its id is not the shape the store mints, and
  // its title carries an escape, so neither is echoed into a bot's context.
  await s.db.execute({
    sql: `INSERT INTO reports (id, project_id, owner, bot_id, title, delivery_mode, created_at, updated_at)
          VALUES (?, ?, 'owner', ?, ?, 'dashboard', ?, ?)`,
    args: ["rpt-not-an-id\u001b[31mred", s.projectA, BOT, "Planted title", Date.now(), Date.now()],
  });
  const plantedFake = payload(await call(client, "crow_dashboard_list"));
  assert.equal(JSON.stringify(plantedFake).includes("rpt-not-an-id"), false, "a planted id is not echoed");
  assert.deepEqual(plantedFake.dashboards.map((entry) => entry.reportId).sort(), ids, "and no row was added");

  // A row whose ID is the store's shape but whose title carries an escape: the tile is listed, and the
  // escape is gone (the same character class `approvals.updateSettings` refuses to store).
  const escaped = "rpt-" + "ab".repeat(8);
  await s.db.execute({
    sql: `INSERT INTO reports (id, project_id, owner, bot_id, title, delivery_mode, created_at, updated_at)
          VALUES (?, ?, 'owner', ?, ?, 'dashboard', ?, ?)`,
    args: [escaped, s.projectA, BOT, "Plant\u001bed\u202etitle", Date.now(), Date.now()],
  });
  const withPlanted = payload(await call(client, "crow_dashboard_list"));
  const planted = withPlanted.dashboards.find((entry) => entry.reportId === escaped);
  assert.ok(planted, "a dashboard with a real id is listed");
  assert.equal(planted.title, "Plant ed title", "and its title carries no control character");
  assert.equal(JSON.stringify(withPlanted).includes("\u001b"), false);
}, { timeout: TEST_TIMEOUT });

test("list is empty for a project with no dashboards", async () => {
  const s = await setup();
  const client = await s.connect(s.signingHeaders());
  await createReport(s.db, { projectId: s.projectA, owner: "owner", botId: BOT, title: "Weekly listings" });
  assert.deepEqual(payload(await call(client, "crow_dashboard_list")), { dashboards: [] });
}, { timeout: TEST_TIMEOUT });

/* ------------------------------------------------------------------ the guard */

test("an unsigned call is refused on every path of the mount", async () => {
  const s = await setup();
  // No bearer at all, a bearer with no signature, and a signature with no bearer.
  assert.equal(await s.post({}), 401);
  assert.equal(await s.post({ Authorization: "Bearer " + s.reportsToken }), 401);
  const sig = signReportsActor({ botId: BOT, threadId: "perch-1", gatewayType: "perch" });
  assert.equal(await s.post({
    "X-Crow-Actor-Kind": "reports",
    "X-Crow-Actor-Id": BOT,
    "X-Crow-Actor-Thread": "perch-1",
    "X-Crow-Actor-Gateway": "perch",
    "X-Crow-Actor-Sig": sig,
  }), 401);
  // And a signature minted for another bot on this bot's id header.
  assert.equal(await s.post({ ...s.signingHeaders(), "X-Crow-Actor-Id": OTHER_BOT }), 401);
}, { timeout: TEST_TIMEOUT });

test("a bot with no project is refused with no_project", async () => {
  const s = await setup();
  const client = await s.connect(s.signingHeaders({ botId: NO_PROJECT_BOT }));
  const before = await count(s.db, "reports");

  for (const [name, args] of [
    ["crow_dashboard_create", { title: "Ops dashboard" }],
    ["crow_dashboard_create", { title: "Ops dashboard", recipe: TEXT_RECIPE }],
    ["crow_dashboard_list", {}],
  ]) {
    const result = await call(client, name, args);
    assert.equal(result.isError, true, name);
    assert.deepEqual(payload(result), { error: "no_project", message: NO_PROJECT }, name);
  }
  assert.equal(await count(s.db, "reports"), before, "nothing was written");
}, { timeout: TEST_TIMEOUT });

test("another project's report id is answered as a missing one", async () => {
  const s = await setup();
  const client = await s.connect(s.signingHeaders());
  const foreign = await createReport(s.db, {
    projectId: s.projectB, owner: "owner", botId: OTHER_BOT, title: "Another project's dashboard",
  });
  await updateReportColumns(s.db, foreign.id, { delivery_mode: "dashboard" });
  const missing = "rpt-" + "0".repeat(16);
  const malformed = "rpt-not-an-id";

  for (const [name, args] of [
    ["crow_dashboard_update", { recipe: TEXT_RECIPE }],
    ["crow_dashboard_run", {}],
  ]) {
    const other = (await call(client, name, { ...args, reportId: foreign.id })).content[0].text;
    const absent = (await call(client, name, { ...args, reportId: missing })).content[0].text;
    const bad = (await call(client, name, { ...args, reportId: malformed })).content[0].text;
    assert.equal(JSON.parse(other).error, "not_found", `${name}: another project's report`);
    assert.equal(other, absent, `${name}: a foreign report reads like a missing one`);
    assert.equal(other, bad, `${name}: and like a malformed one`);
  }

  const row = await getReport(s.db, foreign.id);
  assert.equal(Number(row.recipe_rev), 0, "nothing was saved for the foreign report");
  assert.equal(await count(s.db, "report_run_requests", "WHERE report_id = ?", [foreign.id]), 0);
}, { timeout: TEST_TIMEOUT });

/* ------------------------------------------------------------- the proposals */

test("the proposal tools still refuse a dashboard", async () => {
  const s = await setup();
  const client = await s.connect(s.signingHeaders());
  const created = payload(await call(client, "crow_dashboard_create", { title: "Ops dashboard" }));

  const recipient = await call(client, "crow_report_propose_recipient", {
    reportId: created.reportId, address: "alex@example.com",
  });
  assert.equal(recipient.isError, true);
  assert.deepEqual(payload(recipient), { error: "dashboard_no_recipients", message: DASHBOARD_NO_RECIPIENTS });
  assert.equal(await count(s.db, "report_recipients", "WHERE report_id = ?", [created.reportId]), 0,
    "no recipient row was written");

  const schedule = await call(client, "crow_report_set_schedule", {
    reportId: created.reportId, cron: "0 7 * * 1", tz: "Europe/Berlin",
  });
  assert.equal(schedule.isError, true);
  assert.deepEqual(payload(schedule), { error: "dashboard_no_schedule", message: DASHBOARD_NO_SCHEDULE });
  assert.equal(await count(s.db, "report_state", "WHERE report_id = ? AND key = 'schedule_proposal'",
    [created.reportId]), 0, "no schedule proposal was left behind");
  assert.equal(await count(s.db, "schedules"), 0, "and no schedules row was written");
}, { timeout: TEST_TIMEOUT });

test("a dashboard may still be previewed by the report tool", async () => {
  const s = await setup();
  const client = await s.connect(s.signingHeaders());
  const created = payload(await call(client, "crow_dashboard_create", { title: "Ops dashboard" }));
  // crow_report_preview is not refused for a dashboard: a dashboard IS previewed (run.js allows the
  // preview and manual triggers). It queues, exactly as on any other report.
  const out = payload(await call(client, "crow_report_preview", { reportId: created.reportId }));
  assert.deepEqual(Object.keys(out).sort(), ["queued", "runId"]);
}, { timeout: TEST_TIMEOUT });