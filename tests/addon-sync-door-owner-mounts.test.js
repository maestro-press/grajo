/**
 * Who may reach a walled owner add-on's tools: nobody who is not the owner.
 *
 * The add-on sync door rests on one premise (design §3.1): the owner Ramble spawn's tools are reached
 * only through the gateway's `connectedServers`, and every one of those callers is the owner's own,
 * authenticated turn. A contained bot reaches Ramble only through the add-on broker, which spawns its
 * OWN child and never gets a sync token, so a bot's Ramble writes stay local.
 *
 * Pinned here, with the REAL mounts and the REAL bearer middleware over real sockets:
 *  - a relayed socket (a bot's mark AND the add-on's own mark) cannot call Ramble's tools through the
 *    proxy mount (`/tools/mcp`), the tool router (`/router/mcp`) or the cloud door's sibling mounts,
 *    while a plain loopback caller with the owner credential still can (the control);
 *  - the AI-chat tool executor refuses an add-on tool a bound bot was not given, and dispatches it when
 *    the bot WAS given it (including on a relay turn, which only ever narrows);
 *  - a dashboard session (the AI chat's own entry point) is never handed to a relayed socket;
 *  - a bot JOB turn does not reach `connectedServers` at all: the job runner is the add-on broker's own
 *    pi process, and the loopback families that DO forward to `connectedServers` refuse a job whose
 *    principal is not the verified owner's (isOwnerTurnScope).
 *
 * Stubs only at the tool surface: the fake Ramble client records what reached it. No network beyond
 * loopback.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import express from "express";

import { createBearerAuthMiddleware } from "../servers/gateway/bearer-auth.js";
import { mountMcpServer } from "../servers/gateway/routes/mcp.js";
import { SessionManager } from "../servers/gateway/session-manager.js";
import { connectedServers, createProxyServer } from "../servers/gateway/proxy.js";
import { createRouterServer } from "../servers/gateway/router.js";
import { createToolExecutor } from "../servers/gateway/ai/tool-executor.js";
import { dashboardAuth, sessionFromRequest } from "../servers/gateway/dashboard/auth.js";
import { isOwnerTurnScope } from "../servers/shared/turn-principal.js";
import { ADDON_RELAY_SOURCE_V4, RELAY_SOURCE_V4 } from "../servers/shared/bot-doors.js";

const LOOPBACK = "127.0.0.1";
const OWNER_TOKEN = "owner-surface-token";

const REPO = join(import.meta.dirname, "..");

/** What reached the fake Ramble child. */
let rambleCalls = [];

let server = null;
let port = 0;
let sessionManager = null;

before(async () => {
  connectedServers.set("ramble", {
    client: {
      async callTool({ name }) { rambleCalls.push(name); return { content: [{ type: "text", text: `ramble:${name}` }] }; },
    },
    tools: [{ name: "ramble_caw", description: "Broadcast a presence marker", inputSchema: { type: "object" } }],
    status: "connected",
    isAddon: true,
  });
  const authMiddleware = createBearerAuthMiddleware({
    verifier: { verifyAccessToken: async (token) => { if (token !== OWNER_TOKEN) throw new Error("invalid"); return { clientId: "owner-client", scopes: ["mcp:tools"], expiresAt: Math.floor(Date.now() / 1000) + 300 }; } },
    requiredScopes: [],
  });
  const app = express();
  app.use(express.json());
  sessionManager = new SessionManager();
  mountMcpServer(app, "/tools", createProxyServer, sessionManager, authMiddleware);
  mountMcpServer(app, "/router", () => createRouterServer({}), sessionManager, authMiddleware);
  // The AI chat's own entry point, as the dashboard mounts it.
  app.get("/dashboard/ai/chat", dashboardAuth, (req, res) => res.json({ ok: true }));
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, LOOPBACK, r));
  port = server.address().port;
});

after(async () => {
  connectedServers.delete("ramble");
  try { await sessionManager?.closeAll(); } catch { /* gone */ }
  try { server.closeAllConnections?.(); } catch { /* gone */ }
  await new Promise((r) => server.close(() => r()));
});

const INITIALIZE = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "addon-sync-door-test", version: "0" } },
};
const callBody = (name, args) => ({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } });

function request(method, path, { localAddress = LOOPBACK, headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === null ? null : JSON.stringify(body);
    const req = http.request({
      host: LOOPBACK, port, path, method, localAddress, agent: false,
      headers: {
        accept: "application/json, text/event-stream",
        ...(data === null ? {} : { "content-type": "application/json", "content-length": Buffer.byteLength(data) }),
        ...headers,
      },
    }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (d) => { text += d; });
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: text }));
    });
    req.on("error", reject);
    req.end(data ?? undefined);
  });
}

/** Initialize an MCP mount from `localAddress` and return the session id (or null). */
async function mcpSession(path, { localAddress = LOOPBACK } = {}) {
  const r = await request("POST", path, { localAddress, headers: { authorization: `Bearer ${OWNER_TOKEN}` }, body: INITIALIZE });
  return { status: r.status, session: r.status === 200 ? r.headers["mcp-session-id"] : null, body: r.body };
}

/* --------------------------------------------------- the mounts a bot could try */

test("a relayed socket cannot call Ramble through /tools/mcp or /router/mcp", async () => {
  rambleCalls = [];
  for (const mark of [RELAY_SOURCE_V4, ADDON_RELAY_SOURCE_V4]) {
    for (const path of ["/tools/mcp", "/router/mcp"]) {
      const r = await mcpSession(path, { localAddress: mark });
      assert.equal(r.status, 401, `${mark} ${path}: a relayed socket is never the owner here`);
      assert.equal(r.session, null);
      // Even if it somehow got a session, the same gate is on every request.
      const call = await request("POST", path, {
        localAddress: mark,
        headers: { authorization: `Bearer ${OWNER_TOKEN}`, "mcp-session-id": "anything" },
        body: callBody("ramble_caw", { lat: 1, lon: 2, text: "x" }),
      });
      assert.equal(call.status, 401, `${mark} ${path}: no tool call either`);
    }
  }
  assert.deepEqual(rambleCalls, [], "Ramble's child was never reached");
});

test("the control: the owner's own loopback caller still reaches Ramble on both mounts", async () => {
  rambleCalls = [];
  for (const path of ["/tools/mcp", "/router/mcp"]) {
    const r = await mcpSession(path);
    assert.equal(r.status, 200, `${path}: ${r.body} ${JSON.stringify(r.headers)}`);
    assert.ok(r.session, `${path}: a real session`);
  }
  const viaProxy = await request("POST", "/tools/mcp", {
    headers: { authorization: `Bearer ${OWNER_TOKEN}`, "mcp-session-id": (await mcpSession("/tools/mcp")).session },
    body: callBody("ramble_caw", { lat: 1, lon: 2, text: "proxy" }),
  });
  assert.equal(viaProxy.status, 200, viaProxy.body);
  const viaRouter = await request("POST", "/router/mcp", {
    headers: { authorization: `Bearer ${OWNER_TOKEN}`, "mcp-session-id": (await mcpSession("/router/mcp")).session },
    body: callBody("crow_tools", { category: "tools", action: "ramble_caw", params: { lat: 1, lon: 2, text: "router" } }),
  });
  assert.equal(viaRouter.status, 200, viaRouter.body);
  assert.deepEqual(rambleCalls, ["ramble_caw", "ramble_caw"], "both mounts dispatched to Ramble for the owner");
});

/* ------------------------------------------------------- the AI-chat executor */

test("the chat executor refuses a bound bot an add-on it was not given, and dispatches one it was", async () => {
  rambleCalls = [];
  const ungranted = createToolExecutor({ botDef: { bot_id: "bob", tools: { crow_mcp: ["crow-memory"] } } });
  const refused = await ungranted.executeTool("ramble_caw", { lat: 1, lon: 2, text: "x" });
  assert.equal(refused.isError, true);
  assert.match(refused.result, /has not been given "ramble_caw"/);
  assert.deepEqual(rambleCalls, [], "the gate runs BEFORE the add-on is called");

  const granted = createToolExecutor({ botDef: { bot_id: "bob", tools: { crow_mcp: ["ramble"] } } });
  const allowed = await granted.executeTool("ramble_caw", { lat: 1, lon: 2, text: "x" });
  assert.notEqual(allowed.isError, true, allowed.result);
  assert.match(allowed.result, /ramble:ramble_caw/);
  assert.deepEqual(rambleCalls, ["ramble_caw"]);

  // A relay turn (words that are not the operator's) only ever narrows: the same gate applies.
  const relay = createToolExecutor({ botDef: { bot_id: "bob", tools: { crow_mcp: ["crow-memory"] } }, relay: true });
  assert.equal((await relay.executeTool("ramble_caw", { lat: 1, lon: 2, text: "x" })).isError, true);
});

test("a relayed socket is handed no dashboard session, so the AI chat is not its way in", async () => {
  const req = (localAddress) => ({ socket: { remoteAddress: localAddress }, headers: { cookie: "crow_session=whatever" }, method: "GET", path: "/dashboard/ai/chat" });
  assert.equal(await sessionFromRequest(req(RELAY_SOURCE_V4)), null);
  assert.equal(await sessionFromRequest(req(ADDON_RELAY_SOURCE_V4)), null);
  const refused = await request("GET", "/dashboard/ai/chat", { localAddress: RELAY_SOURCE_V4, headers: { cookie: "crow_session=whatever" } });
  assert.notEqual(refused.status, 200, "the dashboard route never ran for it");
  assert.doesNotMatch(refused.body, /"ok"/);
});

/* --------------------------------------------------------------- the bot job */

test("no bot job turn reaches connectedServers: the job runner is a separate pi process", () => {
  // The ONE claimer of bot_jobs is the pi-side runner. It never imports the gateway's in-process tool
  // executor or its connectedServers map: a job's tools come from the bot's own MCP blocks (the add-on
  // broker's client for a contained bot), which is where a bot's Ramble lives and where no sync token
  // is ever minted.
  const runner = readFileSync(join(REPO, "scripts", "pi-bots", "job_runner.mjs"), "utf8");
  for (const forbidden of ["gateway/ai/tool-executor", "gateway/proxy.js", "connectedServers"]) {
    assert.equal(runner.includes(forbidden), false, `job_runner.mjs must not reach the gateway's ${forbidden}`);
  }
  const bridge = readFileSync(join(REPO, "scripts", "pi-bots", "bridge.mjs"), "utf8");
  assert.equal(bridge.includes("connectedServers"), false, "nor does the bot bridge");
});

test("the loopback families that DO forward to connectedServers serve the verified owner's turn only", () => {
  // satellites/tools-mount.js forwards to connectedServers behind isOwnerTurnScope (or a per-bot owner
  // opt-in). A job is the owner's turn only when bot_jobs.principal is "owner" AND the row's seal
  // verified; anything else is refused before any upstream call.
  assert.equal(isOwnerTurnScope({ scope: "job", id: 7, principal: "owner", jobSealed: true }), true, "an owner-sealed job is owner authority");
  for (const actor of [
    { scope: "job", id: 7, principal: "bot", jobSealed: true },
    { scope: "job", id: 7, principal: "owner" },                        // unsealed (a row a bot could write)
    { scope: "job", id: 7, principal: "owner", jobSealed: false },
    { scope: "job", id: 7 },                                            // a cron job names no principal
    { scope: "session", id: 3, gatewayType: "gmail" },
    { scope: "session", id: 3, gatewayType: "discord" },
    null,
  ]) {
    assert.equal(isOwnerTurnScope(actor), false, JSON.stringify(actor));
  }
});