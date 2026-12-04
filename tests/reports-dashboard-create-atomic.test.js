// `crow_dashboard_create` is ONE write: the report row and its `dashboard` delivery mode are made by the
// same INSERT (`store.createReport`'s optional `deliveryMode`), never by a create followed by a mode
// write. This file pins that, and the reason for it:
//
//   - the mode is carried by the INSERT that makes the row (an AFTER INSERT log shows `dashboard`, so no
//     second statement moved the row into the mode);
//   - a create whose mode cannot be written leaves NO report row at all — the shape that used to linger
//     was an ordinary `email_link` draft, which then counted against the bot's daily create cap;
//   - a refused create spends no cap: with nine reports already inside the window, a refused dashboard
//     create still leaves the tenth create allowed, and the eleventh is the one the cap refuses;
//   - the store validates the mode against its own known list (the same list `approvals.DELIVERY_MODES`
//     names), refuses a lookalike with `bad_input` and writes nothing, and leaves the column to the
//     schema's default when a caller names no mode;
//   - the door takes no mode argument at all: a caller that names one is refused before a handler runs,
//     so `dashboard` is the only mode this door can create.
//
// Two triggers stand in for a failing mode write (`refuseDashboardWrites`): one refuses the INSERT that
// would create the row in the mode, one refuses an UPDATE that would move a row into it. With both in
// place a create cannot end up a dashboard by either shape, so the test is about the OUTCOME (no row, no
// cap spent) and not about which statement was attempted.
//
// Harness: a scratch crow.db (init-db) and a scratch CROW_HOME (CROW_DATA_DIR/CROW_HOME repointed before
// any gateway module is imported), one project, one bot, the real reports token minted at boot and read
// back from `secrets/reports-token`, the real per-boot actor key and the real mount stack (the global
// JSON parser, the real local-token middleware, the door's own mount guard, mountMcpServer), exactly as
// tests/reports-mcp.test.js and tests/reports-mcp-dashboard-tools.test.js wire it.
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

const root = mkdtempSync(join(tmpdir(), "reports-dashboard-atomic-"));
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
const store = await import("../servers/gateway/reports/store.js");
const approvals = await import("../servers/gateway/reports/approvals.js");
const { DASHBOARD_DELIVERY_MODE } = await import("../servers/gateway/reports/delivery-mode.js");
const {
  initGatewayActorKey, signReportsActor, verifyReportsActorSig,
} = await import("../scripts/pi-bots/actor-sig.mjs");

const BOT = "hank";
const TEST_TIMEOUT = 30_000;
const FETCH_TIMEOUT = 10_000;
/** The create cap the door counts over one day (servers/gateway/reports/mcp.js CREATE_WINDOW_MAX). */
const CREATE_WINDOW_MAX = 10;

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
 * One scratch instance: a copied crow.db, one project, one bot, a minted reports token read back from
 * the secrets file, the real mount stack, and a listening server.
 */
async function setup() {
  rmScratch(join(CROW_HOME, "secrets"));
  markBotDefPreEra(CROW_HOME);
  const dir = mkdtempSync(join(root, "t-"));
  const crow = join(dir, "crow.db");
  copyFileSync(MASTER, crow);
  const db = createDbClient(crow);
  state.dbs.push(db);

  const made = await db.execute({
    sql: `INSERT INTO project_spaces (slug, name, type, status, storage_prefix)
          VALUES ('alpha', 'alpha', 'general', 'active', 'projects/alpha/')`,
    args: [],
  });
  const projectA = Number(made.lastInsertRowid);
  await db.execute({
    sql: "INSERT INTO pi_bot_defs (bot_id, display_name, definition, enabled, project_id) VALUES (?, ?, '{}', 1, ?)",
    args: [BOT, BOT, projectA],
  });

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
    const client = new Client({ name: "reports-dashboard-atomic-test", version: "0" });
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

  const signingHeaders = ({ token = reportsToken, botId = BOT, threadId = "perch-1", gatewayType = "perch" } = {}) => ({
    Authorization: "Bearer " + token,
    "X-Crow-Actor-Kind": "reports",
    "X-Crow-Actor-Id": botId,
    "X-Crow-Actor-Thread": threadId,
    "X-Crow-Actor-Gateway": gatewayType,
    "X-Crow-Actor-Sig": signReportsActor({ botId, threadId, gatewayType }),
  });

  return { db, projectA, reportsToken, connect, signingHeaders };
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

/**
 * Make the `dashboard` mode unwritable, whichever statement carries it: the INSERT that would create the
 * row in that mode, and an UPDATE that would move a row into it. The first is the shape this build uses;
 * the second is what a create-then-set-the-mode writer would attempt, so both shapes fail on the mode.
 */
async function refuseDashboardWrites(db) {
  await db.execute({
    sql: `CREATE TRIGGER refuse_dashboard_insert BEFORE INSERT ON reports
            WHEN NEW.delivery_mode = 'dashboard'
          BEGIN SELECT RAISE(ABORT, 'mode refused'); END`,
    args: [],
  });
  await db.execute({
    sql: `CREATE TRIGGER refuse_dashboard_update BEFORE UPDATE ON reports
            WHEN NEW.delivery_mode = 'dashboard'
          BEGIN SELECT RAISE(ABORT, 'mode refused'); END`,
    args: [],
  });
}

/** Remove the two triggers, so the same call can be made again on a working instance. */
async function allowDashboardWrites(db) {
  await db.execute({ sql: "DROP TRIGGER refuse_dashboard_insert", args: [] });
  await db.execute({ sql: "DROP TRIGGER refuse_dashboard_update", args: [] });
}

/* ------------------------------------------------------- one INSERT, one row */

test("the mode rides the create's own INSERT: the row is born a dashboard", async () => {
  const s = await setup();
  const client = await s.connect(s.signingHeaders());
  // Every INSERT into `reports` is logged with the mode it carried, so a create that made the row in one
  // mode and moved it in another leaves two different stories behind.
  await s.db.execute({ sql: "CREATE TABLE insert_log (id TEXT, delivery_mode TEXT)", args: [] });
  await s.db.execute({
    sql: `CREATE TRIGGER log_report_insert AFTER INSERT ON reports
          BEGIN INSERT INTO insert_log (id, delivery_mode) VALUES (NEW.id, NEW.delivery_mode); END`,
    args: [],
  });

  const out = payload(await call(client, "crow_dashboard_create", { title: "Ops dashboard" }));
  assert.deepEqual(Object.keys(out).sort(), ["deliveryMode", "reportId", "status"]);
  assert.equal(out.deliveryMode, DASHBOARD_DELIVERY_MODE);
  assert.equal(out.status, "draft");

  const { rows } = await s.db.execute({ sql: "SELECT id, delivery_mode FROM insert_log", args: [] });
  assert.equal(rows.length, 1, "one INSERT made the report");
  assert.equal(rows[0].id, out.reportId);
  assert.equal(rows[0].delivery_mode, DASHBOARD_DELIVERY_MODE,
    "and that INSERT carried the mode: no second write moved the row into it");

  const row = await store.getReport(s.db, out.reportId);
  assert.equal(row.delivery_mode, DASHBOARD_DELIVERY_MODE);
  assert.equal(row.status, "draft");
  assert.equal(row.bot_id, BOT);
  assert.equal(Number(row.project_id), s.projectA);
}, { timeout: TEST_TIMEOUT });

test("a create whose mode cannot be written leaves no report row", async () => {
  const s = await setup();
  const client = await s.connect(s.signingHeaders());
  await refuseDashboardWrites(s.db);

  const before = await count(s.db, "reports");
  const refused = await call(client, "crow_dashboard_create", { title: "Ops dashboard" });
  assert.equal(refused.isError, true);
  assert.equal(payload(refused).error, "error", "the store's refusal, in the door's fixed sentence");
  assert.equal(await count(s.db, "reports"), before, "no report row was left behind");
  assert.equal(await count(s.db, "reports", "WHERE bot_id = ?", [BOT]), 0,
    "in particular no plain draft of this bot's");

  // With the fault gone the same call makes the dashboard, so the refusal above was the trigger and
  // nothing else.
  await allowDashboardWrites(s.db);
  const out = payload(await call(client, "crow_dashboard_create", { title: "Ops dashboard" }));
  const row = await store.getReport(s.db, out.reportId);
  assert.equal(row.delivery_mode, DASHBOARD_DELIVERY_MODE);
}, { timeout: TEST_TIMEOUT });

test("a refused create spends no cap", async () => {
  const s = await setup();
  const client = await s.connect(s.signingHeaders());
  // Nine reports already inside the window: the tenth create is allowed, the eleventh is not.
  for (let i = 1; i <= CREATE_WINDOW_MAX - 1; i += 1) {
    await store.createReport(s.db, {
      projectId: s.projectA, owner: "owner", botId: BOT, title: `Report ${i}`,
    });
  }
  await refuseDashboardWrites(s.db);
  const refused = await call(client, "crow_dashboard_create", { title: "Ops dashboard" });
  assert.equal(refused.isError, true);
  assert.equal(await count(s.db, "reports", "WHERE bot_id = ?", [BOT]), CREATE_WINDOW_MAX - 1,
    "the refused create wrote nothing, so the count the cap reads did not move");

  // The budget is untouched: the tenth create is still allowed...
  await allowDashboardWrites(s.db);
  const made = payload(await call(client, "crow_dashboard_create", { title: "Ops dashboard" }));
  assert.equal((await store.getReport(s.db, made.reportId)).delivery_mode, DASHBOARD_DELIVERY_MODE);
  assert.equal(await count(s.db, "reports", "WHERE bot_id = ?", [BOT]), CREATE_WINDOW_MAX);
  // ...and the eleventh is the one the cap refuses, so nothing was spent by the failed attempt.
  const over = await call(client, "crow_dashboard_create", { title: "One more" });
  assert.equal(over.isError, true);
  assert.equal(payload(over).error, "rate_limited");
  assert.equal(await count(s.db, "reports", "WHERE bot_id = ?", [BOT]), CREATE_WINDOW_MAX);
}, { timeout: TEST_TIMEOUT });

/* --------------------------------------------------------- the store's contract */

test("store: createReport writes the mode it is given, and only a mode it knows", async () => {
  const s = await setup();
  const { db, projectA } = s;

  // The mode a caller names is written by the INSERT that makes the row.
  const dashboard = await store.createReport(db, {
    projectId: projectA, owner: "owner", botId: BOT, title: "Ops dashboard",
    deliveryMode: DASHBOARD_DELIVERY_MODE,
  });
  assert.equal((await store.getReport(db, dashboard.id)).delivery_mode, DASHBOARD_DELIVERY_MODE);

  // No mode named: the schema's own default, untouched by this module.
  const plain = await store.createReport(db, { projectId: projectA, owner: "owner", botId: BOT, title: "Weekly" });
  assert.equal((await store.getReport(db, plain.id)).delivery_mode, "email_link");

  // A mode the store does not know is refused, and nothing is written.
  const before = await count(db, "reports");
  for (const deliveryMode of ["weekly", "Dashboard", " dashboard", "", 3, true]) {
    await assert.rejects(
      () => store.createReport(db, { projectId: projectA, owner: "owner", botId: BOT, title: "Bad", deliveryMode }),
      (err) => err.code === "bad_input" && err.detail === "deliveryMode",
      `deliveryMode ${JSON.stringify(deliveryMode)} is refused`,
    );
  }
  assert.equal(await count(db, "reports"), before, "a refused mode writes no row");
}, { timeout: TEST_TIMEOUT });

test("store: the modes it accepts are the approvals module's own list", async () => {
  assert.ok(Array.isArray(store.REPORT_DELIVERY_MODES), "the store names the modes it writes");
  assert.equal(Object.isFrozen(store.REPORT_DELIVERY_MODES), true, "and they cannot be edited at runtime");
  assert.deepEqual([...store.REPORT_DELIVERY_MODES], [...approvals.DELIVERY_MODES],
    "one list: a mode the store writes is a mode the approvals module accepts, and the other way round");
  assert.ok(store.REPORT_DELIVERY_MODES.includes(DASHBOARD_DELIVERY_MODE));
});

/* ---------------------------------------------------- the gateway's audit trail */

/**
 * The `report_created` rows of this instance's gateway audit trail (`audit_log`), oldest first. A bot's
 * dashboard create is recorded there, through the same `auditLog` the owner's report delete uses, and
 * nowhere else: `report_approvals_audit` is the owner's approval trail and a create is not a decision.
 */
async function createdAuditRows(db) {
  const { rows } = await db.execute({
    sql: `SELECT id, event_type, actor, ip_address, details FROM audit_log
           WHERE event_type = 'report_created' ORDER BY id`,
    args: [],
  });
  return rows;
}

test("one audit row per created dashboard, naming the bot and the id and nothing else", async () => {
  const s = await setup();
  const client = await s.connect(s.signingHeaders());

  assert.equal((await createdAuditRows(s.db)).length, 0, "nothing audited before anything is created");

  const first = payload(await call(client, "crow_dashboard_create", { title: "Ops dashboard" }));
  let rows = await createdAuditRows(s.db);
  assert.equal(rows.length, 1, "the successful create left exactly one audit row");
  assert.equal(rows[0].event_type, "report_created");
  assert.equal(rows[0].actor, null, "the same argument shape the owner's report delete uses: details only");
  assert.equal(rows[0].ip_address, null);
  // Closed values and ids only. The title a bot chose is text, and it stays out of the trail.
  assert.deepEqual(JSON.parse(rows[0].details), {
    reportId: first.reportId, deliveryMode: DASHBOARD_DELIVERY_MODE, botId: BOT,
  });
  assert.equal(rows[0].details.includes("Ops dashboard"), false, "the title never reaches the trail");

  // One row per create, each naming its own report.
  const second = payload(await call(client, "crow_dashboard_create", { title: "Second board" }));
  rows = await createdAuditRows(s.db);
  assert.equal(rows.length, 2, "a second create is a second audit row");
  assert.deepEqual(rows.map((r) => JSON.parse(r.details).reportId), [first.reportId, second.reportId]);
  for (const row of rows) {
    assert.deepEqual(Object.keys(JSON.parse(row.details)).sort(), ["botId", "deliveryMode", "reportId"]);
    assert.equal(JSON.parse(row.details).botId, BOT, "every row names the bot that made the dashboard");
    assert.equal(JSON.parse(row.details).deliveryMode, DASHBOARD_DELIVERY_MODE);
  }

  // A dashboard's recipe is never in the trail either, even when the create carried one.
  payload(await call(client, "crow_dashboard_create", {
    title: "Third board", recipe: { blocks: [{ type: "markdown", text: "secret body" }] },
  }));
  rows = await createdAuditRows(s.db);
  assert.equal(rows.length, 3);
  for (const row of rows) assert.equal(row.details.includes("secret body"), false);
}, { timeout: TEST_TIMEOUT });

test("a refused dashboard create records nothing on the audit trail", async () => {
  const s = await setup();
  const client = await s.connect(s.signingHeaders());

  // A title the door refuses before it writes anything.
  for (const title of ["", "   ", "x".repeat(201)]) {
    const bad = await call(client, "crow_dashboard_create", { title });
    assert.equal(bad.isError, true);
    assert.equal(payload(bad).error, "bad_input");
  }
  assert.equal((await createdAuditRows(s.db)).length, 0, "a refused title audits nothing");

  // A create whose row cannot be written at all (the mode is made unwritable) — there is no row, so
  // there is nothing to audit and the trail must not claim one.
  await refuseDashboardWrites(s.db);
  const forced = await call(client, "crow_dashboard_create", { title: "Never made" });
  assert.equal(forced.isError, true);
  assert.equal(payload(forced).error, "error");
  assert.equal((await createdAuditRows(s.db)).length, 0, "a create that made no row audits nothing");
  await allowDashboardWrites(s.db);

  // A create the daily cap refuses.
  for (let i = 1; i <= CREATE_WINDOW_MAX; i += 1) {
    await store.createReport(s.db, {
      projectId: s.projectA, owner: "owner", botId: BOT, title: `Report ${i}`,
    });
  }
  const capped = await call(client, "crow_dashboard_create", { title: "Over the cap" });
  assert.equal(capped.isError, true);
  assert.equal(payload(capped).error, "rate_limited");
  assert.equal((await createdAuditRows(s.db)).length, 0, "a rate limited create audits nothing");
}, { timeout: TEST_TIMEOUT });

test("an audit trail that cannot be written does not fail the create", async () => {
  const s = await setup();
  const client = await s.connect(s.signingHeaders());
  await s.db.execute({
    sql: `CREATE TRIGGER refuse_audit BEFORE INSERT ON audit_log
          BEGIN SELECT RAISE(ABORT, 'audit refused'); END`,
    args: [],
  });

  const out = payload(await call(client, "crow_dashboard_create", { title: "Ops dashboard" }));
  assert.match(out.reportId, /^rpt-[0-9a-f]{16}$/, "the create answered its report id");
  assert.equal(out.status, "draft");
  const row = await store.getReport(s.db, out.reportId);
  assert.ok(row, "the dashboard row exists");
  assert.equal(row.delivery_mode, DASHBOARD_DELIVERY_MODE);
  assert.equal((await createdAuditRows(s.db)).length, 0, "the trail holds nothing, and that is all");
}, { timeout: TEST_TIMEOUT });

/* --------------------------------------------------------------- the door's rule */

test("the door takes no mode: dashboard is the only one it can create", async () => {
  const s = await setup();
  const client = await s.connect(s.signingHeaders());
  for (const args of [
    { title: "Ops dashboard", deliveryMode: "email_full" },
    { title: "Ops dashboard", delivery_mode: "email_full" },
    { title: "Ops dashboard", mode: "crow_only" },
  ]) {
    const result = await call(client, "crow_dashboard_create", args);
    assert.equal(result.isError, true, JSON.stringify(args));
  }
  assert.equal(await count(s.db, "reports"), 0, "and nothing was created");
}, { timeout: TEST_TIMEOUT });