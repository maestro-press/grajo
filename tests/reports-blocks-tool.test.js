// The read-only `crow_report_blocks` tool on the bot reports door (servers/gateway/reports/mcp.js): the
// field schema a bot reads to build a recipe, straight from the schema module
// (servers/gateway/reports/block-schema.js).
//
// What this file pins:
//   - the tool is listed, served, and an unsigned call is `unauthorized` (it goes through the door's own
//     `handle`, like every other tool), and a bot with no project is `no_project`;
//   - with no argument it answers every form block then every Advanced-only block, in the module's own
//     order, each one the module's own schema WHOLE, plus the copy table's final flag;
//   - with one type it answers that type's schema WHOLE (a block carrying `oneOf` proves every key travels)
//     and an unknown type answers the module's own refusal object unchanged, as a block and not an error;
//   - it is READ ONLY: every row of every reports table is byte-identical after a batch of calls, and a
//     call carrying extra keys writes nothing either;
//   - a `type` that is not a string, or longer than the cap, is the door's standard `bad_input` refusal.
//
// Harness: the one tests/reports-mcp.test.js uses — a scratch crow.db (init-db) and a scratch CROW_HOME
// (CROW_DATA_DIR/CROW_HOME are repointed before any gateway module is imported), two projects, the bot of
// each, a real reports token minted at boot and read back from `secrets/reports-token`, and the real
// per-boot actor key.
import { markBotDefPreEra } from "./helpers/bot-def-pre-era.mjs";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import express from "express";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { rmScratch } from "./helpers/safe-rm.js";

const root = mkdtempSync(join(tmpdir(), "reports-blocks-tool-"));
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
const { signReportsActor, verifyReportsActorSig, initGatewayActorKey } = await import("../scripts/pi-bots/actor-sig.mjs");
const door = await import("../servers/gateway/reports/mcp.js");
const schema = await import("../servers/gateway/reports/block-schema.js");
const { createReport } = await import("../servers/gateway/reports/store.js");

const BOT = "hank";
const OTHER_BOT = "otto";
/** A bot with no home project: the door answers it `no_project`, exactly like every other tool. */
const NO_PROJECT_BOT = "nina";
/** The keychain seed this scratch instance holds: 32 bytes, so the keychain key file is a valid one. */
const SEED = Buffer.alloc(32, 7);

const state = { servers: [], sessions: [], managers: [], dbs: [] };

const TEST_TIMEOUT = 30_000;
const FETCH_TIMEOUT = 10_000;

/** A minimal valid recipe, used only as an extra argument a call must never apply. */
const TEXT_RECIPE = {
  blocks: [{ id: "b1", type: "text", settings: { heading: "Weekly listings", content: "Nothing yet." } }],
};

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

/** Write this scratch instance's keychain key, so the door's own default seed reader finds it. */
function writeKeychainKey() {
  const dir = join(CROW_HOME, "secrets");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const id = "0123456789abcdef";
  writeFileSync(join(dir, "keychain.key"), JSON.stringify({ v: 1, id, key: SEED.toString("base64") }) + "\n", { mode: 0o600 });
}

/**
 * One scratch instance: a copied crow.db, two projects, three bots (one with no project), a minted reports
 * token read back from the secrets file, the real mount stack, and a listening server.
 */
async function setup() {
  rmScratch(join(CROW_HOME, "secrets"));
  markBotDefPreEra(CROW_HOME);
  writeKeychainKey();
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
    const client = new Client({ name: "reports-blocks-tool-test", version: "0" });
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

  return { db, projectA, projectB, reportsToken, connect, post, signingHeaders, createDb };
}

/**
 * An MCP client on an in-memory pair with NO auth at all: nothing admitted this call, so the tool itself
 * must answer `unauthorized` (the same `handle` every tool on this door goes through).
 */
async function openUnsigned(createDb) {
  const server = door.createReportsMcpServer({ createDb });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "reports-blocks-unsigned", version: "0" });
  await client.connect(clientSide);
  state.sessions.push({ client, transport: clientSide });
  return client;
}

/** A tool result's JSON body. */
const payload = (result) => JSON.parse(result.content[0].text);

/** One tool call's raw result. */
function call(client, name, args) {
  return client.callTool({ name, arguments: args });
}

/** A report the owner seeded in draft, in the given project. */
async function draftReport(db, projectId, title = "Weekly listings") {
  const { id } = await createReport(db, {
    projectId, owner: "owner", botId: BOT, title,
  });
  return id;
}

/**
 * Every row of every reports table in this instance, as sorted JSON text per table. The reports tables are
 * found in the schema itself (`LIKE 'report%'` finds `reports` and every `report_*`), so a table this
 * build gains is covered without editing this list.
 */
async function snapshotReports(db) {
  const tables = (await db.execute({
    sql: "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'report%' ORDER BY name",
    args: [],
  })).rows.map((row) => String(row.name));
  const out = {};
  for (const table of tables) {
    const { rows } = await db.execute({ sql: `SELECT * FROM "${table}"`, args: [] });
    out[table] = rows.map((row) => JSON.stringify(row, (_key, value) => (
      typeof value === "bigint" ? value.toString() : value
    ))).sort();
  }
  return out;
}

/* ------------------------------------------------------------- the surface */

test("the tool is listed and served, and an unsigned call is unauthorized", async () => {
  const s = await setup();
  const client = await s.connect(s.signingHeaders());

  const { tools } = await client.listTools();
  const names = tools.map((tool) => tool.name);
  assert.ok(names.includes("crow_report_blocks"), "the block schema tool is served");
  assert.deepEqual(names.sort(), [...door.REPORTS_TOOL_NAMES].sort(), "and it is part of the surface");
  assert.equal(door.REPORTS_TOOL_NAMES.at(-1), "crow_report_blocks", "registered last, after the others");

  const served = payload(await call(client, "crow_report_blocks", {}));
  assert.deepEqual(Object.keys(served).sort(), ["advanced", "copyFinal", "form"], "served through the door");
  assert.ok(Array.isArray(served.form) && served.form.length > 0);
  assert.ok(Array.isArray(served.advanced) && served.advanced.length > 0);

  // No auth at all: the tool's own `handle` refuses it, exactly like every other tool on the door.
  const unsigned = await openUnsigned(s.createDb);
  const refused = await call(unsigned, "crow_report_blocks", {});
  assert.equal(refused.isError, true);
  assert.equal(payload(refused).error, "unauthorized");

  // A signed bot with no home project: `no_project`, before anything is read.
  const noProject = await s.connect(s.signingHeaders({ botId: NO_PROJECT_BOT }));
  const refusedProject = await call(noProject, "crow_report_blocks", {});
  assert.equal(refusedProject.isError, true);
  assert.equal(payload(refusedProject).error, "no_project");

  // And the mount's own refusal is unchanged: no bearer, no signature, no door.
  assert.equal(await s.post({ Authorization: "Bearer " + s.reportsToken }), 401);
}, { timeout: TEST_TIMEOUT });

/* ------------------------------------------------------------- the whole schema */

test("no type answers every form block then every Advanced-only block, whole", async () => {
  const s = await setup();
  const client = await s.connect(s.signingHeaders());

  const out = payload(await call(client, "crow_report_blocks", {}));

  assert.equal(out.copyFinal, schema.BLOCK_SCHEMA_COPY_FINAL, "the copy table's state is passed through");

  // The order is the module's own, on every call: form blocks (builder order), then Advanced-only ones.
  assert.deepEqual(out.form.map((block) => block.type), [...schema.formBlocks()]);
  assert.deepEqual(out.advanced.map((block) => block.type), [...schema.advancedOnlyBlocks()]);
  assert.equal(out.form.length, schema.formBlocks().length);
  assert.equal(out.advanced.length, schema.advancedOnlyBlocks().length);

  // Each entry is the module's schema WHOLE: never a field selection.
  for (const block of out.form) {
    assert.deepEqual(block, schema.blockSchema(block.type), `${block.type} travels whole`);
  }
  for (const block of out.advanced) {
    assert.deepEqual(block, schema.blockSchema(block.type), `${block.type} travels whole`);
  }

  // `chart` is a FORM block (its plain settings), listed between `cards` and `map` — never Advanced-only.
  const formTypes = out.form.map((block) => block.type);
  const chart = out.form.find((block) => block.type === "chart");
  assert.ok(chart, "chart is a form block");
  assert.equal(chart.advancedOnly, false);
  assert.equal(formTypes.indexOf("chart"), formTypes.indexOf("cards") + 1, "after cards");
  assert.equal(formTypes.indexOf("chart"), formTypes.indexOf("map") - 1, "before map");
  assert.equal(out.advanced.some((block) => block.type === "chart"), false, "chart is not Advanced-only");

  // A form block states its fields; an Advanced-only one has none, so a caller can tell them apart.
  const rss = out.form.find((block) => block.type === "rss");
  assert.equal(rss.advancedOnly, false);
  assert.deepEqual(rss.fields.map((field) => field.name), ["url"]);
  const custom = out.advanced.find((block) => block.type === "custom");
  assert.equal(custom.advancedOnly, true);
  assert.deepEqual(custom.fields, []);

  // The module is read on EVERY call, never cached by the tool.
  const again = payload(await call(client, "crow_report_blocks", {}));
  assert.deepEqual(again, out);
}, { timeout: TEST_TIMEOUT });

/* ------------------------------------------------------------- one type */

test("one type answers that type's schema whole, and an unknown type its refusal", async () => {
  const s = await setup();
  const client = await s.connect(s.signingHeaders());

  // `mail_alerts` carries a block-level `oneOf`, so a tool that picked fields would drop a key here.
  const mailAlerts = payload(await call(client, "crow_report_blocks", { type: "mail_alerts" }));
  assert.equal(mailAlerts.copyFinal, schema.BLOCK_SCHEMA_COPY_FINAL);
  assert.deepEqual(mailAlerts.block, schema.blockSchema("mail_alerts"));
  assert.deepEqual(mailAlerts.block.oneOf, [["label", "folder"]], "the conditional rule travels too");
  assert.equal(mailAlerts.block.ok, true);
  assert.equal(mailAlerts.block.type, "mail_alerts");

  // `chart` is a form block, and its block-level `requiredUnless` travels too: the tool passes the module's
  // own construct through rather than re-stating (or dropping) the fields a second setting excuses.
  const chart = payload(await call(client, "crow_report_blocks", { type: "chart" }));
  assert.equal(chart.copyFinal, schema.BLOCK_SCHEMA_COPY_FINAL);
  assert.deepEqual(chart.block, schema.blockSchema("chart"));
  assert.equal(chart.block.advancedOnly, false);
  assert.deepEqual(
    chart.block.requiredUnless,
    schema.blockSchema("chart").requiredUnless,
    "the module's own requiredUnless, not a copy the tool made",
  );
  assert.deepEqual(chart.block.requiredUnless, [
    { field: "y", unless: { field: "aggregate", is: "count" } },
  ], "y is excused only by counting items");

  // A type the registry has but no form describes is still a real type: Advanced-only, with no fields.
  const custom = payload(await call(client, "crow_report_blocks", { type: "custom" }));
  assert.deepEqual(custom.block, schema.blockSchema("custom"));
  assert.equal(custom.block.ok, true);
  assert.equal(custom.block.advancedOnly, true);
  assert.deepEqual(custom.block.fields, []);

  // An unknown type is the module's own refusal object, as a block and NOT an error.
  const unknown = await call(client, "crow_report_blocks", { type: "nope" });
  assert.notEqual(unknown.isError, true, "an unknown type is an answer, not a failure");
  assert.deepEqual(payload(unknown), {
    copyFinal: schema.BLOCK_SCHEMA_COPY_FINAL,
    block: { ok: false, code: "unknown_block" },
  });
  assert.deepEqual(payload(unknown).block, schema.blockSchema("nope"), "the refusal is the module's own");
}, { timeout: TEST_TIMEOUT });

/* ------------------------------------------------------------- read only */

test("the tool writes nothing, and extra arguments are never applied", async () => {
  const s = await setup();
  const client = await s.connect(s.signingHeaders());

  // A seeded report with the rows a recipe would touch, so the snapshot is not just empty tables.
  const reportId = await draftReport(s.db, s.projectA);
  await call(client, "crow_report_propose_recipient", { reportId, address: "alex@example.com" });
  await call(client, "crow_report_propose_host", { reportId, host: "example.com" });
  await s.db.execute({
    sql: `INSERT INTO report_runs
            (id, report_id, "trigger", requested_by, status, recipe_rev, created_at)
          VALUES ('rblk-run-1', ?, 'manual', 'owner', 'ok', 1, 1700000000000)`,
    args: [reportId],
  });
  await s.db.execute({
    sql: `INSERT INTO report_state (report_id, key, value_json, updated_at)
          VALUES (?, 'schedule_proposal', ?, 1700000000000)`,
    args: [reportId, JSON.stringify({ cron: "0 7 * * 1", tz: "Europe/Berlin" })],
  });

  const before = await snapshotReports(s.db);
  assert.ok(before.reports, "the reports table is in the snapshot");
  assert.equal(before.reports.length, 1, "and it holds the row this test seeded");

  // The whole batch: no type, a known type, an unknown type, and bad input.
  await call(client, "crow_report_blocks", {});
  await call(client, "crow_report_blocks", { type: "table" });
  await call(client, "crow_report_blocks", { type: "nope" });
  await call(client, "crow_report_blocks", { type: 5 });
  await call(client, "crow_report_blocks", { type: "x".repeat(65) });

  const afterReads = await snapshotReports(s.db);
  assert.deepEqual(afterReads, before, "a read of the schema changed no row");

  // A call that also names things the other tools take is refused or ignored, never applied.
  for (const extra of [
    { recipe: TEXT_RECIPE },
    { recipe: TEXT_RECIPE, reportId },
    { type: "table", reportId, status: "live" },
    { type: "table", recipe: TEXT_RECIPE },
    { reportId, status: "live", title: "Renamed" },
  ]) {
    const result = await call(client, "crow_report_blocks", extra);
    // Either the closed input refuses it or the argument is ignored; nothing is applied either way.
    if (result.isError !== true) {
      const body = payload(result);
      assert.equal(typeof body.copyFinal, "boolean", JSON.stringify(extra));
    }
  }

  const afterExtras = await snapshotReports(s.db);
  assert.deepEqual(afterExtras, before, "a call with extra arguments changed no row");
  assert.equal(afterExtras.reports[0].includes("Renamed"), false, "no title was written");
}, { timeout: TEST_TIMEOUT });

/* ------------------------------------------------------------- bad input */

test("a type that is not a string, or too long, is the standard bad_input refusal", async () => {
  const s = await setup();
  const client = await s.connect(s.signingHeaders());
  const BAD_INPUT = {
    error: "bad_input",
    message: "That request was refused, so nothing happened.",
  };

  for (const args of [
    { type: 5 },
    { type: null },
    { type: ["rss"] },
    { type: { type: "rss" } },
    { type: "x".repeat(65) },
  ]) {
    const refused = await call(client, "crow_report_blocks", args);
    assert.equal(refused.isError, true, JSON.stringify(args));
    assert.deepEqual(payload(refused), BAD_INPUT, JSON.stringify(args));
  }

  // Exactly the cap is fine, and an empty string is the module's own `unknown_block`, not a bad input.
  const atCap = payload(await call(client, "crow_report_blocks", { type: "x".repeat(64) }));
  assert.deepEqual(atCap.block, { ok: false, code: "unknown_block" });
  const empty = payload(await call(client, "crow_report_blocks", { type: "" }));
  assert.deepEqual(empty.block, { ok: false, code: "unknown_block" });
}, { timeout: TEST_TIMEOUT });

/* ------------------------------------------------------------- the description */

test("the tool's description names both block-level rules, oneOf and requiredUnless", async () => {
  const s = await setup();
  const client = await s.connect(s.signingHeaders());

  // A block can carry `oneOf` (mail_alerts) AND `requiredUnless` (chart's `y`), so the description a bot
  // reads must not read as a closed list of the one rule: it names both, under "any block-level rule".
  const { tools } = await client.listTools();
  const described = tools.find((tool) => tool.name === "crow_report_blocks");
  assert.ok(described, "the block schema tool is listed");
  assert.equal(typeof described.description, "string", "and it carries a description");
  const text = described.description;
  assert.ok(text.includes("any block-level rule"), "it points at any block-level rule, not one closed list");
  assert.ok(text.includes("oneOf"), "naming oneOf");
  assert.ok(text.includes("requiredUnless"), "and requiredUnless, the chart's own rule");
}, { timeout: TEST_TIMEOUT });