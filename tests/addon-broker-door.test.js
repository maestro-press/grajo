// The add-on broker door (D3b, Task 5): /addon-bot/:id/mcp over real HTTP, real guard, real
// SessionManager + mountMcpServer, a fake broker whose child is an SDK Client over InMemoryTransport.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import express from "express";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createDbClient } from "../servers/db.js";
import { SessionManager } from "../servers/gateway/session-manager.js";
import { localTokenAuthMiddleware, ADDON_BOT_TOKEN, MEMORY_BOT_TOKEN } from "../servers/gateway/local-token.js";
import { addonBotDoorAuth } from "../servers/gateway/addon-broker/door.js";
import { mountAddonBrokerDoor, subscribeBrokerToDefChanges } from "../servers/gateway/addon-broker/mount.js";
import { initGatewayActorKey, signAddonActor, signActor } from "../scripts/pi-bots/actor-sig.mjs";
import { encodeAddonThread } from "../servers/shared/addon-broker-flag.js";

initGatewayActorKey();
const saved = { CROW_HOME: process.env.CROW_HOME };
const s = { acquired: [], mode: null };
const BOT = "bot-1";
const ON = { CROW_BOT_ADDON_BROKER: "1" };
const defOf = (over = {}) => ({ addon_broker: true, addon_grants: ["a", "b"], tools: { crow_mcp: ["a", "b/tool"] }, ...over });

async function startChild() {
  const m = new McpServer({ name: "child", version: "0" });
  m.registerTool("echo", { description: "echo it", inputSchema: { text: z.string(), n: z.number().optional() } },
    async ({ text }) => ({ content: [{ type: "text", text: `echo:${text}` }] }));
  m.registerTool("boom", { description: "fails", inputSchema: {} }, async () => ({ isError: true, content: [{ type: "text", text: "child said no" }] }));
  m.registerResource("note", "mem://note", { description: "a note" }, async (uri) => ({ contents: [{ uri: uri.href, text: "note body" }] }));
  m.registerPrompt("greet", { description: "greets", argsSchema: { who: z.string() } }, async ({ who }) => ({ messages: [{ role: "user", content: { type: "text", text: `hi ${who}` } }] }));
  const [a, b] = InMemoryTransport.createLinkedPair();
  await m.connect(b);
  const c = new Client({ name: "broker", version: "0" });
  await c.connect(a);
  return { server: m, client: c };
}

function buildApp({ env }) {
  const app = express();
  app.use(express.json());
  app.use(localTokenAuthMiddleware(s.db));
  const broker = {
    acquire: async (caller) => {
      s.acquired.push(caller);
      if (s.mode) { const e = new Error("internal detail"); e.code = s.mode; throw e; }
      return { client: s.child.client, tools: [], release: () => { s.released = (s.released || 0) + 1; } };
    },
    reapBot: async (id) => { s.reaped.push(id); },
    closeAll: async () => { s.closedAll++; },
  };
  const auth = addonBotDoorAuth({
    createDb: () => createDbClient(join(s.home, "crow.db")),
    readDef: async () => s.read(),
    readEntry: async () => s.entry,
    isConfigured: () => s.configured !== false,
    crowHome: s.home,
    env,
  });
  mountAddonBrokerDoor(app, { broker, sessionManager: new SessionManager(), auth, env });
  return app;
}
const listen = async (app) => { const h = app.listen(0); await new Promise((r) => h.once("listening", r)); return h; };

before(async () => {
  s.home = mkdtempSync(join(tmpdir(), "addon-door-"));
  process.env.CROW_HOME = s.home;
  s.db = createDbClient(join(s.home, "crow.db"));
  await s.db.executeMultiple(`
    CREATE TABLE dashboard_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT DEFAULT (datetime('now')));
    CREATE TABLE dashboard_settings_overrides (key TEXT NOT NULL, instance_id TEXT NOT NULL, value TEXT NOT NULL,
      updated_at TEXT DEFAULT (datetime('now')), lamport_ts INTEGER DEFAULT 0, PRIMARY KEY (key, instance_id));`);
  s.token = await ADDON_BOT_TOKEN.rotate(s.db);
  s.memToken = await MEMORY_BOT_TOKEN.rotate(s.db);
  s.child = await startChild();
  s.reaped = []; s.closedAll = 0;
  s.proj = 7; s.name = "Bot One";
  s.read = async () => ({ ok: true, def: defOf(), row: { enabled: 1, display_name: s.name, project_id: s.proj } });
  s.entry = { transport: "stdio", command: "x", cwd: s.home };
  s.http = await listen(buildApp({ env: ON }));
  s.off = await listen(buildApp({ env: {} }));
  s.url = (id, h = s.http) => `http://127.0.0.1:${h.address().port}/addon-bot/${id}/mcp`;
});
after(async () => {
  for (const h of [s.http, s.off]) { h.closeAllConnections?.(); await new Promise((r) => h.close(r)); }
  try { await s.child.client.close(); await s.child.server.close(); } catch {}
  try { s.db.close(); } catch {}
  rmSync(s.home, { recursive: true, force: true });
  if (saved.CROW_HOME === undefined) delete process.env.CROW_HOME; else process.env.CROW_HOME = saved.CROW_HOME;
});

const actor = (addonId, thread = "t1", { sig, kind = "addon", bot = BOT, threadHdr } = {}) => ({
  "x-crow-actor-kind": kind, "x-crow-actor-id": bot, "x-crow-actor-gateway": "perch",
  "x-crow-actor-thread": threadHdr ?? encodeAddonThread(addonId, thread),
  "x-crow-actor-sig": sig ?? signAddonActor({ botId: bot, addonId, threadId: thread, gatewayType: "perch" }),
});
const INIT = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "0" } } };
async function raw(url, headers, body = INIT) {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, body: JSON.stringify(body) });
  return { status: r.status, text: await r.text(), headers: r.headers };
}
const bearer = (t = s.token) => ({ authorization: `Bearer ${t}` });
async function client(id, headers) {
  const t = new StreamableHTTPClientTransport(new URL(s.url(id)), { requestInit: { headers } });
  const c = new Client({ name: "bot", version: "0" });
  await c.connect(t);
  return { c, t };
}
const good = (id = "a") => ({ ...bearer(), ...actor(id) });

test("401 shapes: no bearer, wrong token family, wrong kind, add-on id mismatch, bad sig, bad thread", async () => {
  const before = s.acquired.length;
  const cases = {
    "no bearer": actor("a"),
    "memory-bot token": { ...bearer(s.memToken), ...actor("a") },
    "kind memory": { ...bearer(), ...actor("a", "t1", { kind: "memory" }) },
    "id in thread differs from path": { ...bearer(), ...actor("gitea", "t") },
    "bad sig": { ...bearer(), ...actor("a", "t1", { sig: "0".repeat(64) }) },
    "other add-on's sig": { ...bearer(), ...actor("a", "t1", { sig: signAddonActor({ botId: BOT, addonId: "b", threadId: "t1", gatewayType: "perch" }) }) },
    "memory-kind sig replay": { ...bearer(), ...actor("a", "t1", { sig: signActor({ kind: "memory", botId: BOT, threadId: encodeAddonThread("a", "t1"), gatewayType: "perch" }) }) },
    "empty thread": { ...bearer(), ...actor("a", "t1", { threadHdr: "a|" }) },
    "overlong thread": { ...bearer(), ...actor("a", "t1", { threadHdr: "a|" + "x".repeat(257) }) },
  };
  for (const [name, h] of Object.entries(cases)) {
    const r = await raw(s.url("a"), h);
    assert.equal(r.status, 401, name);
    assert.equal(r.headers.get("www-authenticate"), null, `${name}: no challenge header (core door parity)`);
    assert.doesNotMatch(r.text, /Bearer|0000|thread/i, `${name}: fixed body`);
  }
  assert.equal(s.acquired.length, before);
});

test("404: a malformed add-on id is refused before any token, db or broker access", async () => {
  const before = s.acquired.length;
  assert.equal((await raw(s.url("A_b"), good("a"))).status, 404);
  assert.equal((await raw(s.url("A_b"), {})).status, 404);
  assert.equal(s.acquired.length, before);
});

test("404: /sse and /messages are not mounted for this door", async () => {
  for (const suffix of ["sse", "messages"]) {
    const url = `http://127.0.0.1:${s.http.address().port}/addon-bot/a/${suffix}`;
    assert.equal((await fetch(url, { headers: good("a") })).status, 404, `GET ${suffix}`);
    assert.equal((await fetch(url, { method: "POST", headers: { ...good("a"), "content-type": "application/json" }, body: "{}" })).status, 404, `POST ${suffix}`);
  }
});

test("401: a header AND a ?sessionId naming two sessions is refused", async () => {
  const r = await raw(s.url("a") + "?sessionId=other", { ...good("a"), "mcp-session-id": "x" });
  assert.equal(r.status, 401);
});

test("404: an entry that does not start Crow-wide, or whose install folder is missing", async () => {
  const prevEntry = s.entry;
  try {
    s.configured = false;
    assert.equal((await raw(s.url("a"), good("a"))).status, 404, "not configured");
    s.configured = true;
    s.entry = { transport: "stdio", command: "x", cwd: join(s.home, "no-such-folder") };
    assert.equal((await raw(s.url("a"), good("a"))).status, 404, "missing cwd");
    s.entry = { transport: "stdio", command: "x" };
    assert.equal((await raw(s.url("a"), good("a"))).status, 404, "default bundles/<id> folder missing");
  } finally { s.entry = prevEntry; s.configured = true; }
});

test("project move mid-session: the old session is refused; a new session acquires with the new project; a rename reaches the next acquire", async () => {
  const { c } = await client("a", good("a"));
  try {
    await c.callTool({ name: "echo", arguments: { text: "x" } });
    assert.equal(s.acquired.at(-1).projectId, 7);
    s.proj = 9;
    const before = s.acquired.length;
    await assert.rejects(c.callTool({ name: "echo", arguments: { text: "y" } }), (e) => e.code >= 400 && e.code < 500);
    assert.equal(s.acquired.length, before, "the old session never reaches acquire");
    const fresh = await client("a", good("a"));
    try {
      await fresh.c.callTool({ name: "echo", arguments: { text: "z" } });
      assert.equal(s.acquired.at(-1).projectId, 9);
      s.name = "Renamed";
      await fresh.c.callTool({ name: "echo", arguments: { text: "w" } });
      assert.equal(s.acquired.at(-1).botName, "Renamed", "same project, new display name: today's name, not the session's");
    } finally { await fresh.c.close(); }
  } finally { s.proj = 7; s.name = "Bot One"; await c.close().catch(() => {}); }
});

test("401: a control character in the signed thread never reaches the broker (guard called directly)", async () => {
  const guard = addonBotDoorAuth({ validateToken: async () => true, readDef: async () => s.read(), readEntry: async () => s.entry, env: ON, verifyActor: () => true });
  for (const bad of ["t\u0000x", "t\u001fx", "t\u007fx", "t\u0085x"]) {
    let status = null; let nexted = false;
    const res = { set() { return this; }, status(c) { status = c; return this; }, json() { return this; } };
    const req = { headers: { authorization: "Bearer x", "x-crow-actor-kind": "addon", "x-crow-actor-id": BOT, "x-crow-actor-thread": `a|${bad}`, "x-crow-actor-sig": "0".repeat(64) },
      baseUrl: "/addon-bot/a", path: "/mcp", params: { id: "a" }, query: {} };
    await guard(req, res, () => { nexted = true; });
    assert.equal(status, 401, JSON.stringify(bad));
    assert.equal(nexted, false);
  }
});

test("404: flag off (the mount is absent), and a satellite entry", async () => {
  assert.equal((await raw(s.url("a", s.off), good("a"))).status, 404);
  const prev = s.entry;
  s.entry = { transport: "satellite" };
  try { assert.equal((await raw(s.url("a"), good("a"))).status, 404); }
  finally { s.entry = prev; }
  s.entry = { transport: "http", url: "http://x" };
  try { assert.equal((await raw(s.url("a"), good("a"))).status, 404); }
  finally { s.entry = prev; }
});

test("403: unverified def, disabled, not opted in, not selected, credentialed and not granted; fixed message", async () => {
  const prev = s.read;
  const row = { enabled: 1, display_name: "Bot One", project_id: 7 };
  const variants = {
    unverified: async () => ({ ok: false, reason: "mac-mismatch" }),
    unknown: async () => ({ ok: false, reason: "unknown-bot" }),
    disabled: async () => ({ ok: true, def: defOf(), row: { ...row, enabled: 0 } }),
    "addon_broker missing": async () => ({ ok: true, def: defOf({ addon_broker: undefined }), row }),
    "addon_broker truthy not true": async () => ({ ok: true, def: defOf({ addon_broker: "yes" }), row }),
    "add-on not selected": async () => ({ ok: true, def: defOf({ tools: { crow_mcp: ["b"] } }), row }),
    "prefix lookalike": async () => ({ ok: true, def: defOf({ tools: { crow_mcp: ["ab/tool"] } }), row }),
    "credentialed, not granted": async () => ({ ok: true, def: defOf({ addon_grants: ["b"] }), row }),
  };
  const warn = console.warn; console.warn = () => {};
  try {
    for (const [name, fn] of Object.entries(variants)) {
      s.read = fn;
      const r = await raw(s.url("a"), good("a"));
      assert.equal(r.status, 403, name);
      // #73: the owner-changeable gates now say which one (pinned by the #73 test below); the rest stay generic.
      assert.match(JSON.parse(r.text).error.message, /^(This add-on is not available to this bot\.|Add-on refused: )/, name);
    }
  } finally { s.read = prev; console.warn = warn; }
});

test("#73: the gates a bot's owner can change say which one and where; the rest stay generic", async () => {
  const prev = s.read;
  const row = { enabled: 1, display_name: "Bot One", project_id: 7 };
  const cases = [
    ["not opted in", async () => ({ ok: true, def: defOf({ addon_broker: undefined }), row }),
      /does not run add-ons outside its sandbox.*Next: .*Bot Builder › Advanced › "Run this bot's add-ons outside its sandbox"/],
    ["not selected", async () => ({ ok: true, def: defOf({ tools: { crow_mcp: ["b"] } }), row }),
      /not selected for this bot.*Next: ask the owner to add it in Bot Builder › Abilities/],
    ["no grant", async () => ({ ok: true, def: defOf({ addon_grants: ["b"] }), row }),
      /uses the owner's account, and this bot has no grant for it.*Bot Builder › Abilities/],
    ["unverified", async () => ({ ok: false, reason: "mac-mismatch" }), /^This add-on is not available to this bot\.$/],
    ["disabled", async () => ({ ok: true, def: defOf(), row: { ...row, enabled: 0 } }), /^This add-on is not available to this bot\.$/],
  ];
  const warn = console.warn; console.warn = () => {};
  try {
    for (const [name, fn, re] of cases) {
      s.read = fn;
      const r = await raw(s.url("a"), good("a"));
      assert.equal(r.status, 403, name);
      const msg = JSON.parse(r.text).error.message;
      assert.match(msg, re, name);
      assert.doesNotMatch(msg, /\ba\b.*account|Bot One/, "never echoes the request or the def: " + name);
    }
  } finally { s.read = prev; console.warn = warn; }
});

test("passes through: tools/list deep-equals the child's, tools/call, child error, resources, prompts", async () => {
  const { c } = await client("a", good("a"));
  try {
    const direct = await s.child.client.listTools();
    assert.deepEqual(JSON.parse(JSON.stringify(await c.listTools())), JSON.parse(JSON.stringify(direct)), "names AND inputSchema unchanged");
    const r = await c.callTool({ name: "echo", arguments: { text: "hi", n: 2 } });
    assert.deepEqual(r.content, [{ type: "text", text: "echo:hi" }]);
    const bad = await c.callTool({ name: "boom", arguments: {} });
    assert.equal(bad.isError, true);
    assert.equal(bad.content[0].text, "child said no", "a child tool error passes through unchanged");
    const rr = await c.readResource({ uri: "mem://note" });
    assert.equal(rr.contents[0].text, "note body");
    assert.deepEqual((await c.listResources()).resources.map((x) => x.uri), ["mem://note"]);
    assert.equal((await c.getPrompt({ name: "greet", arguments: { who: "alex" } })).messages[0].content.text, "hi alex");
    assert.deepEqual((await c.listPrompts()).prompts.map((p) => p.name), ["greet"]);
    const last = s.acquired.at(-1);
    assert.deepEqual({ botId: last.botId, botName: last.botName, threadId: last.threadId, addonId: last.addonId, projectId: last.projectId },
      { botId: BOT, botName: "Bot One", threadId: "t1", addonId: "a", projectId: 7 }, "identity from the verified row and signed thread");
  } finally { await c.close(); }
});

test("session bound to the add-on: a session id from /a is refused at /b and b is never acquired", async () => {
  const { c, t } = await client("a", good("a"));
  try {
    await c.listTools();
    const sid = t.sessionId;
    assert.ok(sid);
    const before = s.acquired.length;
    const r = await raw(s.url("b"), { ...good("b"), "mcp-session-id": sid }, { jsonrpc: "2.0", id: 2, method: "tools/list" });
    assert.ok(r.status >= 400 && r.status < 500, `4xx, got ${r.status}`);
    assert.equal(s.acquired.slice(before).filter((x) => x.addonId === "b").length, 0);
  } finally { await c.close(); }
});

test("def change mid-session: the next tools/call is refused 403", async () => {
  const { c } = await client("a", good("a"));
  const prev = s.read;
  try {
    assert.equal((await c.callTool({ name: "echo", arguments: { text: "x" } })).content[0].text, "echo:x");
    s.read = async () => ({ ok: true, def: defOf(), row: { enabled: 0, display_name: "Bot One", project_id: 7 } });
    await assert.rejects(c.callTool({ name: "echo", arguments: { text: "y" } }), (e) => e.code === 403 || /403/.test(String(e.message)));
  } finally { s.read = prev; await c.close().catch(() => {}); }
});

test("broker refusal text: each code maps to its one fixed message", async () => {
  const { c } = await client("a", good("a"));
  try {
    for (const [code, text] of [
      ["ADDON_BROKER_BUSY", "This add-on is busy. Try again in a moment."],
      ["ADDON_BROKER_STOPPED", "This add-on stopped. Try again later."],
      ["ADDON_BROKER_UNAVAILABLE", "This add-on is not available to this bot."],
      ["SOMETHING_ELSE", "This add-on is not available to this bot."],
    ]) {
      s.mode = code;
      const r = await c.callTool({ name: "echo", arguments: { text: "x" } });
      assert.equal(r.isError, true, code);
      assert.equal(r.content[0].text, text, code);
      await assert.rejects(c.listTools(), (e) => String(e.message).endsWith(text), code);
    }
  } finally { s.mode = null; await c.close(); }
});

test("defs-changed reaps one bot, or reaps all (never closeAll) for a null bot id; unsubscribe stops it", () => {
  const bus = new EventEmitter();
  const calls = [];
  const broker = { reapBot: async (id) => calls.push(["reap", id]), reapAll: async () => calls.push(["all"]), closeAll: async () => calls.push(["closed"]) };
  const off = subscribeBrokerToDefChanges(broker, bus);
  bus.emit("pibots:defs-changed", { bot_id: "b1" });
  bus.emit("pibots:defs-changed", { bot_id: null });
  bus.emit("pibots:defs-changed");
  assert.deepEqual(calls, [["reap", "b1"], ["all"], ["all"]]);
  off();
  bus.emit("pibots:defs-changed", { bot_id: "b2" });
  assert.equal(calls.length, 3);
});

// ---- D3b final review: I4 tool-level selection, M1 release, M7 isConfigured env parity ----

test("I4: a per-tool selection lists only its tools and refuses another tool without calling the child", async () => {
  const prev = s.read;
  s.read = async () => ({ ok: true, def: defOf({ tools: { crow_mcp: ["a/echo"] } }), row: { enabled: 1, display_name: "Bot One", project_id: 7 } });
  const calls = [];
  const realRequest = s.child.client.request.bind(s.child.client);
  s.child.client.request = (req, ...rest) => { calls.push(req.method + ":" + (req.params?.name ?? "")); return realRequest(req, ...rest); };
  const { c } = await client("a", good("a"));
  try {
    assert.deepEqual((await c.listTools()).tools.map((t) => t.name), ["echo"]);
    assert.equal((await c.callTool({ name: "echo", arguments: { text: "ok" } })).content[0].text, "echo:ok");
    const before = s.acquired.length;
    const r = await c.callTool({ name: "boom", arguments: {} });
    assert.equal(r.isError, true);
    assert.equal(r.content[0].text, "This add-on is not available to this bot.");
    assert.ok(!calls.includes("tools/call:boom"), "the child is never called for a tool outside the selection");
    assert.equal(s.acquired.length, before, "nor is the broker asked for one");
  } finally { s.child.client.request = realRequest; s.read = prev; await c.close(); }
});

test("I4: the whole-server form (a bare id) exposes every tool", async () => {
  const prev = s.read;
  s.read = async () => ({ ok: true, def: defOf({ tools: { crow_mcp: ["a", "a/echo"] } }), row: { enabled: 1, display_name: "Bot One", project_id: 7 } });
  const { c } = await client("a", good("a"));
  try {
    assert.deepEqual((await c.listTools()).tools.map((t) => t.name).sort(), ["boom", "echo"]);
    assert.equal((await c.callTool({ name: "boom", arguments: {} })).content[0].text, "child said no");
  } finally { s.read = prev; await c.close(); }
});

test("M1: every forwarded call releases the child it acquired", async () => {
  const { c } = await client("a", good("a"));
  try {
    s.released = 0;
    const before = s.acquired.length;
    await c.callTool({ name: "echo", arguments: { text: "x" } });
    await c.listTools();
    await c.callTool({ name: "boom", arguments: {} });
    assert.equal(s.released, s.acquired.length - before);
    assert.equal(s.released, 3);
  } finally { await c.close(); }
});

test("M7: an add-on configured only through the repo .env passes the door (the catalog's env sources)", async () => {
  const { writeFileSync } = await import("node:fs");
  const envFile = join(s.home, "repo.env");
  writeFileSync(envFile, "BRAVE_API_KEY=fixture-value\n");
  const def = { addon_broker: true, addon_grants: ["brave-search"], tools: { crow_mcp: ["brave-search"] } };
  const run = async (env) => {
    const guard = addonBotDoorAuth({ validateToken: async () => true, verifyActor: () => true, env,
      readDef: async () => ({ ok: true, def, row: { enabled: 1, display_name: "Bot One", project_id: null } }),
      readEntry: async () => ({ command: "x", cwd: s.home }), crowHome: s.home });
    let status = null; let nexted = false;
    const res = { set() { return this; }, status(c) { status = c; return this; }, json() { return this; } };
    const req = { headers: { authorization: "Bearer x", "x-crow-actor-kind": "addon", "x-crow-actor-id": BOT, "x-crow-actor-thread": "brave-search|t1", "x-crow-actor-sig": "0".repeat(64) },
      baseUrl: "/addon-bot/brave-search", path: "/mcp", params: { id: "brave-search" }, query: {} };
    await guard(req, res, () => { nexted = true; });
    return { status, nexted };
  };
  const saved = process.env.CROW_APP_ENV_PATH;
  try {
    process.env.CROW_APP_ENV_PATH = join(s.home, "no-such.env");
    assert.deepEqual(await run(ON), { status: 404, nexted: false }, "control: not configured anywhere");
    assert.equal((await run({ ...ON, BRAVE_API_KEY: "from-env" })).nexted, true, "the door's own env counts");
    process.env.CROW_APP_ENV_PATH = envFile;
    assert.equal((await run(ON)).nexted, true, "the repo .env counts, as in the catalog");
  } finally { if (saved === undefined) delete process.env.CROW_APP_ENV_PATH; else process.env.CROW_APP_ENV_PATH = saved; }
});

test("C1: a per-tool selection also refuses resources and prompts, before the broker and the child", async () => {
  const prev = s.read;
  s.read = async () => ({ ok: true, def: defOf({ tools: { crow_mcp: ["a/echo"] } }), row: { enabled: 1, display_name: "Bot One", project_id: 7 } });
  const calls = [];
  const realRequest = s.child.client.request.bind(s.child.client);
  s.child.client.request = (req, ...rest) => { calls.push(req.method); return realRequest(req, ...rest); };
  const { c } = await client("a", good("a"));
  try {
    const before = s.acquired.length;
    const attempts = {
      "resources/list": () => c.listResources(),
      "resources/read": () => c.readResource({ uri: "mem://note" }),
      "prompts/list": () => c.listPrompts(),
      "prompts/get": () => c.getPrompt({ name: "greet", arguments: { who: "alex" } }),
    };
    for (const [method, run] of Object.entries(attempts)) {
      await assert.rejects(run(), /This add-on is not available to this bot\./, method);
    }
    // resources/templates/list has no forwarding handler at all, so it never reaches the child either.
    await assert.rejects(c.listResourceTemplates());
    assert.deepEqual(calls, [], "the child is never called");
    assert.equal(s.acquired.length, before, "nor is the broker asked");
  } finally { s.child.client.request = realRequest; s.read = prev; await c.close(); }
});

test("C1: a whole-add-on selection still passes resources/read through", async () => {
  const prev = s.read;
  s.read = async () => ({ ok: true, def: defOf({ tools: { crow_mcp: ["a"] } }), row: { enabled: 1, display_name: "Bot One", project_id: 7 } });
  const { c } = await client("a", good("a"));
  try {
    assert.equal((await c.readResource({ uri: "mem://note" })).contents[0].text, "note body");
  } finally { s.read = prev; await c.close(); }
});
