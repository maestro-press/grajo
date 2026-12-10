/**
 * #95 PR 2 — THE PER-GRANT ROUTER DOOR: `/session/router/mcp` (design §5 "Per door" → router, R6).
 *
 * A connected session gets its OWN router, not the owner's: exactly `crow_discover` and `crow_tools`,
 * both filtered to the grant's `servers` BEFORE any lookup, with the install stamp honoured (a server
 * re-installed under the same id loses its grant), `instance_id` refused, remote instances and
 * satellites always excluded, no owner category, and the grant actor forwarded on every call.
 *
 * The mounts here are the REAL ones (`servers/gateway/session-grant-router.js` through PR 1's
 * admission chain), with a fake `connectedServers` map so a tool call is observable: the map holds
 * one granted server, one server the grant does NOT name, a remote instance and a satellite.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";

const savedEnv = { CROW_HOME: process.env.CROW_HOME, CROW_DATA_DIR: process.env.CROW_DATA_DIR, HOME: process.env.HOME };
const root = mkdtempSync(join(tmpdir(), "session-grant-router-"));
const CROW_HOME = join(root, "crow");
const DATA = join(root, "data");
mkdirSync(CROW_HOME, { recursive: true });
mkdirSync(DATA, { recursive: true });
process.env.HOME = join(root, "home");
process.env.CROW_HOME = CROW_HOME;
process.env.CROW_DATA_DIR = DATA;
delete process.env.CROW_DB_PATH;
process.env.CROW_DISABLE_INSTANCE_SYNC = "1";

const { createDbClient } = await import("../servers/db.js");
const grants = await import("../servers/shared/session-grants.js");
const tokenMac = await import("../servers/shared/token-mac.js");
const auth = await import("../servers/gateway/session-grant-auth.js");
const doors = await import("../servers/gateway/session-grant-doors.js");
const routerDoor = await import("../servers/gateway/session-grant-router.js");
const peer = await import("../servers/shared/peer-class.js");
const { SessionManager } = await import("../servers/gateway/session-manager.js");
const { RELAY_SOURCE_V4 } = await import("../servers/shared/bot-doors.js");
const { default: express } = await import("express");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");

const TEST_TIMEOUT = 60_000;
const UNAUTHORIZED = { jsonrpc: "2.0", id: null, error: { code: -32001, message: "unauthorized" } };
const PROJECT = { id: 5, uuid: "uuid-router", slug: "router-project" };
const STAMP = "2026-01-02T03:04:05.000Z";
const OTHER_STAMP = "2026-02-03T04:05:06.000Z";

const state = { servers: [], clients: [], managers: [] };
let db = null;
let base = null;

/** The fake hub: a granted local add-on, an ungranted one, a remote instance and a satellite. */
function makeServers() {
  const calls = [];
  const entry = (id, tools) => ({
    status: "connected",
    isAddon: true,
    tools: tools.map((name) => ({ name, description: `${name} on ${id}`, inputSchema: { type: "object", properties: {} } })),
    client: {
      callTool: async (params) => {
        calls.push({ id, ...params });
        return { content: [{ type: "text", text: `ok ${params.name}` }] };
      },
    },
  });
  const servers = new Map();
  servers.set("trello", entry("trello", ["trello_list_cards", "trello_add_card"]));
  servers.set("calendar", entry("calendar", ["calendar_list_events"]));
  // A LISTED instance-wide add-on (#95 PR 2, fix round 2): granted like any other, with a warning.
  servers.set("knowledge-base", entry("knowledge-base", ["kb_search"]));
  servers.set("instance-peer", {
    status: "connected", isRemote: true, instanceId: "peer-1", instanceName: "Peer",
    tools: [{ name: "peer_tool", description: "on the peer", inputSchema: { type: "object", properties: {} } }],
    client: { callTool: async (p) => { calls.push({ id: "instance-peer", ...p }); return { content: [{ type: "text", text: "peer" }] }; } },
  });
  servers.set("sat-bundle", {
    status: "connected", isSatellite: true, satelliteId: "box",
    tools: [{ name: "sat_tool", description: "on a satellite", inputSchema: { type: "object", properties: {} } }],
    client: { callTool: async (p) => { calls.push({ id: "sat-bundle", ...p }); return { content: [{ type: "text", text: "sat" }] }; } },
  });
  return { servers, calls };
}

const hub = makeServers();
/** What `<CROW_HOME>/installed.json` says NOW: both local servers at their granted stamps. */
let stamps = { trello: STAMP, calendar: STAMP, "knowledge-base": STAMP };

const createDb = () => createDbClient(join(DATA, "crow.db"));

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
  try { db?.close(); } catch { /* ignore */ }
  await new Promise((resolve) => setTimeout(resolve, 0));
  try { rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
  for (const k of Object.keys(savedEnv)) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
});

before(async () => {
  mkdirSync(join(CROW_HOME, "secrets"), { recursive: true, mode: 0o700 });
  tokenMac.ensureKey({ crowHome: CROW_HOME, allowCreate: true, mirrorConverted: false, h1ValuesExist: false });
  const dbPath = join(DATA, "crow.db");
  const seed = new Database(dbPath);
  seed.exec(`CREATE TABLE project_spaces (id INTEGER PRIMARY KEY, uuid TEXT, name TEXT, slug TEXT, archived_at TEXT, status TEXT DEFAULT 'active', type TEXT DEFAULT 'general');
    CREATE TABLE project_audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER, actor_type TEXT, actor_id TEXT, action TEXT, target TEXT, payload TEXT, created_at TEXT DEFAULT (datetime('now')));
    CREATE TABLE dashboard_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT DEFAULT (datetime('now')));
    CREATE TABLE dashboard_settings_overrides (key TEXT NOT NULL, instance_id TEXT NOT NULL, value TEXT NOT NULL,
      updated_at TEXT DEFAULT (datetime('now')), lamport_ts INTEGER DEFAULT 0, PRIMARY KEY (key, instance_id));
    INSERT INTO project_spaces (id, uuid, name, slug) VALUES (5, 'uuid-router', 'Router', 'router-project');`);
  seed.close();
  db = createDbClient(dbPath);
  base = await startGateway();
});

/** The app the gateway boots for this door. */
async function startGateway() {
  const app = express();
  app.use(express.json());
  app.use(peer.resolveClientMiddleware());
  app.use(auth.sessionGrantAuthMiddleware({
    createDb,
    store: (token) => grants.findSessionGrantByToken(token, { crowHome: CROW_HOME }),
    projectCheck: (d, project) => grants.verifyGrantProject(d, project),
  }));
  const sessionManager = new SessionManager();
  state.managers.push(sessionManager);
  routerDoor.mountSessionGrantRouterDoor({
    app, sessionManager,
    servers: hub.servers,
    stamps: () => ({ ...stamps }),
  });
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  state.servers.push(server);
  return `http://127.0.0.1:${server.address().port}`;
}

let labelCounter = 0;
async function issue({ doors: doorList = ["router"], servers = [{ id: "trello", installed_at: STAMP }] } = {}) {
  labelCounter += 1;
  grants.forgetSessionGrantIssueRate();
  const issued = await grants.issueSessionGrant({
    db,
    project: { id: PROJECT.id, uuid: PROJECT.uuid, slug: PROJECT.slug },
    doors: doorList, servers, audience: "loopback", holder: "local",
    label: `router case ${labelCounter}`,
    createdVia: "cli", at: Date.now(), crowHome: CROW_HOME,
  });
  assert.equal(issued.ok, true, issued.reason);
  grants.forgetSessionGrantCache();
  return issued;
}

async function connect(bearer, { headers = {} } = {}) {
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/session/router/mcp`), {
    requestInit: { headers: { ...headers, Authorization: `Bearer ${bearer}` } },
  });
  const client = new Client({ name: "grant-router-test", version: "0" });
  state.clients.push({ client, transport });
  await client.connect(transport);
  return client;
}

const textOf = (r) => r?.content?.[0]?.text ?? "";
const call = async (client, name, args = {}) => client.callTool({ name, arguments: args });

async function raw({ bearer = null, headers = {} } = {}) {
  const h = { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers };
  if (bearer) h.authorization = `Bearer ${bearer}`;
  const res = await fetch(`${base}/session/router/mcp`, {
    method: "POST",
    headers: h,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "raw", version: "0" } } }),
  });
  let body = null;
  try { body = await res.json(); } catch { body = null; }
  return { status: res.status, body };
}

test("the door exposes exactly crow_discover and crow_tools", { timeout: TEST_TIMEOUT }, async () => {
  const g = await issue();
  const client = await connect(g.token);
  try {
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    assert.deepEqual(names, [...routerDoor.SESSION_ROUTER_TOOLS].sort());
  } finally {
    await client.close();
  }
});

test("discovery and calls name ONLY the granted servers", { timeout: TEST_TIMEOUT }, async () => {
  const g = await issue();
  const client = await connect(g.token);
  try {
    const none = textOf(await call(client, "crow_discover", {}));
    assert.match(none, /trello/);
    for (const hidden of ["calendar", "instance-peer", "sat-bundle", "Peer"]) {
      assert.doesNotMatch(none, new RegExp(hidden), `${hidden} is never named`);
    }
    const tools = textOf(await call(client, "crow_discover", { category: "tools" }));
    assert.match(tools, /trello_list_cards/);
    assert.match(tools, /trello_add_card/);
    assert.doesNotMatch(tools, /calendar_list_events/);
    // The schema lookup works for a granted tool and refuses an ungranted one.
    const schema = JSON.parse(textOf(await call(client, "crow_discover", { category: "tools", action: "trello_add_card" })));
    assert.equal(schema.name, "trello_add_card");
    assert.equal(schema.source, "trello");
    const missing = textOf(await call(client, "crow_discover", { category: "tools", action: "calendar_list_events" }));
    assert.doesNotMatch(missing, /calendar/);
    // A granted call runs, and the server sees the GRANT as the caller (never the operator).
    hub.calls.length = 0;
    const called = await call(client, "crow_tools", { action: "trello_add_card", params: { card: "x" } });
    assert.equal(textOf(called), "ok trello_add_card");
    assert.equal(hub.calls.length, 1);
    assert.equal(hub.calls[0].id, "trello");
    assert.deepEqual(hub.calls[0]._meta["crow/actor"], {
      kind: "grant", id: g.grant.id, projectId: PROJECT.id, label: g.grant.label,
    }, "the forwarded actor is the grant");
  } finally {
    await client.close();
  }
});

test("an ungranted server's tool is refused with text that names no other server", { timeout: TEST_TIMEOUT }, async () => {
  const g = await issue();
  const client = await connect(g.token);
  try {
    hub.calls.length = 0;
    const r = await call(client, "crow_tools", { action: "calendar_list_events", params: {} });
    assert.equal(r.isError, true);
    const text = textOf(r);
    assert.doesNotMatch(text, /calendar/, "the ungranted server is never named");
    assert.doesNotMatch(text, /peer_tool|sat_tool|instance-peer|sat-bundle/);
    assert.equal(hub.calls.length, 0, "nothing was called");
    // Naming it as a discovery category is refused the same way.
    const category = await call(client, "crow_discover", { category: "calendar" });
    assert.equal(category.isError, true);
    assert.doesNotMatch(textOf(category), /calendar/);
  } finally {
    await client.close();
  }
});

test("instance_id is refused before any lookup", { timeout: TEST_TIMEOUT }, async () => {
  const g = await issue({ servers: [{ id: "trello", installed_at: STAMP }, { id: "instance-peer", installed_at: STAMP }] });
  const client = await connect(g.token);
  try {
    hub.calls.length = 0;
    const r = await call(client, "crow_tools", { action: "peer_tool", instance_id: "peer-1", params: {} });
    assert.equal(r.isError, true);
    assert.match(textOf(r), /instance_id/);
    assert.equal(hub.calls.length, 0, "a remote instance is never called, even when its id is granted");
  } finally {
    await client.close();
  }
});

test("remote instances and satellites are never visible, even when the grant names them", { timeout: TEST_TIMEOUT }, async () => {
  const g = await issue({
    servers: [
      { id: "trello", installed_at: STAMP },
      { id: "instance-peer", installed_at: STAMP },
      { id: "sat-bundle", installed_at: STAMP },
    ],
  });
  const client = await connect(g.token);
  try {
    const text = textOf(await call(client, "crow_discover", { category: "tools" }));
    assert.match(text, /trello_list_cards/);
    assert.doesNotMatch(text, /peer_tool|sat_tool/);
    const instance = textOf(await call(client, "crow_discover", { category: "instances" }));
    assert.equal(instance.includes("peer_tool"), false);
    const sat = textOf(await call(client, "crow_discover", { category: "sat-bundle" }));
    assert.doesNotMatch(sat, /sat_tool/);
    const call1 = await call(client, "crow_tools", { action: "peer_tool", params: {} });
    assert.equal(call1.isError, true);
    assert.doesNotMatch(textOf(call1), /peer_tool/);
  } finally {
    await client.close();
  }
});

test("a LISTED instance-wide add-on is served like any other granted server (fix round 2)", { timeout: TEST_TIMEOUT }, async () => {
  const g = await issue({ servers: [{ id: "knowledge-base", installed_at: STAMP }] });
  assert.deepEqual(g.warnings, [grants.instanceWideWarning("Knowledge Base")],
    "the issue carried its warning, and the grant is still recorded");
  assert.deepEqual(g.grant.servers, [{ id: "knowledge-base", installed_at: STAMP }]);
  const client = await connect(g.token);
  try {
    const discover = textOf(await call(client, "crow_discover", { category: "tools" }));
    assert.match(discover, /kb_search/, "the router lists a listed add-on's tools");
    hub.calls.length = 0;
    const called = await call(client, "crow_tools", { action: "kb_search", params: { q: "x" } });
    assert.equal(textOf(called), "ok kb_search");
    assert.equal(hub.calls.length, 1);
    assert.equal(hub.calls[0].id, "knowledge-base");
    assert.deepEqual(hub.calls[0]._meta["crow/actor"], {
      kind: "grant", id: g.grant.id, projectId: PROJECT.id, label: g.grant.label,
    }, "and the forwarded actor is still the grant");
  } finally {
    await client.close();
  }
});

test("an empty `servers` list exposes nothing at all", { timeout: TEST_TIMEOUT }, async () => {
  const g = await issue({ servers: [] });
  const client = await connect(g.token);
  try {
    const discover = textOf(await call(client, "crow_discover", {}));
    assert.match(discover, /No servers are granted/);
    assert.doesNotMatch(discover, /trello|calendar/);
    const tools = await call(client, "crow_discover", { category: "tools" });
    assert.match(textOf(tools), /No servers are granted/);
    assert.doesNotMatch(textOf(tools), /trello/);
    hub.calls.length = 0;
    const called = await call(client, "crow_tools", { action: "trello_list_cards", params: {} });
    assert.equal(called.isError, true);
    assert.match(textOf(called), /No servers are granted/);
    assert.equal(hub.calls.length, 0);
  } finally {
    await client.close();
  }
});

test("none of the owner categories exist on this door", { timeout: TEST_TIMEOUT }, async () => {
  const g = await issue();
  const client = await connect(g.token);
  try {
    for (const category of ["memory", "projects", "blog", "sharing", "storage", "research", "instances", "media"]) {
      const r = await call(client, "crow_discover", { category });
      assert.equal(r.isError, true, `${category} is refused`);
      const text = textOf(r);
      for (const ownerTool of ["crow_memory", "crow_projects", "crow_blog", "crow_sharing", "crow_storage"]) {
        assert.doesNotMatch(text, new RegExp(ownerTool), `${category} names no owner category`);
      }
      assert.match(text, /trello/, "the refusal names what IS granted");
    }
  } finally {
    await client.close();
  }
});

test("a server re-installed under the same id (new stamp) is refused", { timeout: TEST_TIMEOUT }, async () => {
  const g = await issue();   // granted at STAMP
  const client = await connect(g.token);
  const before = textOf(await call(client, "crow_discover", { category: "tools" }));
  assert.match(before, /trello_list_cards/);
  const savedStamps = { ...stamps };
  stamps = { ...stamps, trello: OTHER_STAMP };   // removed and re-added under the same id
  try {
    const after = textOf(await call(client, "crow_discover", { category: "tools" }));
    assert.doesNotMatch(after, /trello_list_cards/, "the old grant does not inherit the new install");
    hub.calls.length = 0;
    const r = await call(client, "crow_tools", { action: "trello_list_cards", params: {} });
    assert.equal(r.isError, true);
    assert.doesNotMatch(textOf(r), /trello/, "the stale server is not even named");
    assert.equal(hub.calls.length, 0);
    // The rule itself, unit-shaped.
    assert.deepEqual([...routerDoor.usableGrantServerIds([{ id: "trello", installed_at: STAMP }], () => stamps)], []);
    assert.deepEqual([...routerDoor.usableGrantServerIds([{ id: "trello", installed_at: OTHER_STAMP }], () => stamps)], ["trello"]);
  } finally {
    stamps = savedStamps;
    await client.close();
  }
});

test("Funnel never reaches the door, and a relayed socket is refused", { timeout: TEST_TIMEOUT }, async () => {
  const g = await issue();
  const funneled = await raw({ bearer: g.token, headers: { "tailscale-funnel-request": "?1" } });
  assert.equal(funneled.status, 401);
  assert.deepEqual(funneled.body, UNAUTHORIZED);
  const { PUBLIC_FUNNEL_PREFIXES, isFunnelPublicPath } = await import("../servers/gateway/funnel.js");
  assert.equal(isFunnelPublicPath("/session/router/mcp"), false);
  assert.ok(!PUBLIC_FUNNEL_PREFIXES.some((p) => "/session/router/mcp".startsWith(p)));

  let looked = false;
  const mw = auth.sessionGrantAuthMiddleware({ createDb, store: () => { looked = true; return { ok: false, reason: "record-missing" }; } });
  const res = {
    headersSent: false, statusCode: null, body: null,
    status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; },
    setHeader() {}, getHeader() { return null; }, on() {},
  };
  let admitted = false;
  await mw({ path: "/session/router/mcp", headers: { authorization: `Bearer ${g.token}` }, query: {}, socket: { remoteAddress: RELAY_SOURCE_V4 } }, res, () => { admitted = true; });
  assert.equal(admitted, false, "a relayed socket never reaches the router door");
  assert.equal(res.statusCode, 401);
  assert.equal(looked, false);
});

test("no non-grant credential opens the door, and the door's own guard needs the chain", { timeout: TEST_TIMEOUT }, async () => {
  const local = await import("../servers/gateway/local-token.js");
  const full = await local.generateLocalToken(db);
  for (const bearer of [full, "csg_" + "a".repeat(43), null]) {
    const r = await raw({ bearer });
    assert.equal(r.status, 401);
    assert.deepEqual(r.body, UNAUTHORIZED);
  }
  // A second app WITHOUT the chain: the mount's own guard answers the chain's fixed 401.
  const g = await issue();
  const app = express();
  app.use(express.json());
  const sessionManager = new SessionManager();
  state.managers.push(sessionManager);
  routerDoor.mountSessionGrantRouterDoor({ app, sessionManager, servers: hub.servers, stamps: () => ({ ...stamps }) });
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  state.servers.push(server);
  const res = await fetch(`http://127.0.0.1:${server.address().port}/session/router/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${g.token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "x", version: "0" } } }),
  });
  assert.equal(res.status, 401);
  assert.deepEqual(await res.json(), UNAUTHORIZED);
  // And the factory refuses to build without an admitted grant on THIS door.
  assert.throws(() => routerDoor.createSessionRouterServer({ caller: null, servers: hub.servers, stamps: () => ({}) }), /admission chain admitted/);
  assert.throws(() => routerDoor.createSessionRouterServer({
    servers: hub.servers, stamps: () => ({}),
    caller: { doorScope: "session-grant", door: "board", actor: { kind: "grant", id: "sg_x", projectId: 5, label: "x" }, servers: [] },
  }), /admission chain admitted/);
});

test("a grant without `router` in its doors is the one fixed 401", { timeout: TEST_TIMEOUT }, async () => {
  const g = await issue({ doors: ["board"] });
  const r = await raw({ bearer: g.token });
  assert.equal(r.status, 401);
  assert.deepEqual(r.body, UNAUTHORIZED);
  const ok = await raw({ bearer: (await issue()).token });
  assert.notEqual(ok.status, 401);
});

/**
 * A granted server whose `callTool` always throws the given error. Added to the fake hub for the
 * length of one test and removed again, so no other case sees it.
 */
async function withFailingServer(error, run) {
  hub.servers.set("flaky", {
    status: "connected",
    isAddon: true,
    tools: [{ name: "flaky_call", description: "always throws", inputSchema: { type: "object", properties: {} } }],
    client: { callTool: async () => { throw error; } },
  });
  const savedStamps = { ...stamps };
  stamps = { ...stamps, flaky: STAMP };
  try {
    const g = await issue({ servers: [{ id: "flaky", installed_at: STAMP }] });
    const client = await connect(g.token);
    const warned = [];
    const originalWarn = console.warn;
    console.warn = (...args) => { warned.push(args.map((a) => String(a)).join(" ")); };
    let answer;
    try {
      answer = await call(client, "crow_tools", { action: "flaky_call", params: {} });
    } finally {
      console.warn = originalWarn;
    }
    await run({ g, answer, warned });
    try { await client.close(); } catch { /* ignore */ }
  } finally {
    stamps = savedStamps;
    hub.servers.delete("flaky");
  }
}

// Backlog 143 (lane A): a failed forwarded call reaches a CONNECTED SESSION, so the exception's own
// message — which can carry local paths, ports or host names — never reaches the answer. The session
// gets a fixed sentence (it already knows `action` and `id`); the details go to one host-side line,
// which carries a short code (or the constructor name) and never the message.
test("a failed call answers a fixed sentence; the host log carries the constructor name, not the message", { timeout: TEST_TIMEOUT }, async () => {
  const error = new Error("/home/x/secret ECONNREFUSED 127.0.0.1:3001");   // `code` unset
  await withFailingServer(error, async ({ g, answer, warned }) => {
    assert.equal(answer.isError, true);
    assert.equal(textOf(answer), "Error calling flaky_call (flaky).", "a fixed sentence, no message, no code");
    assert.doesNotMatch(textOf(answer), /\/home\/x\/secret/);
    assert.doesNotMatch(textOf(answer), /127\.0\.0\.1/);
    const lines = warned.filter((l) => l.includes("[session-router]"));
    assert.equal(lines.length, 1, "exactly one host-side line");
    assert.equal(lines[0], `[session-router] ${g.grant.id} call to flaky/flaky_call failed (Error)`);
    assert.doesNotMatch(lines[0], /\/home\/x\/secret/);
    assert.doesNotMatch(lines[0], /127\.0\.0\.1/);
  });
});

test("a failed call whose error carries a code logs that code and still answers a fixed sentence", { timeout: TEST_TIMEOUT }, async () => {
  const error = Object.assign(new Error("/home/x/secret ECONNREFUSED 127.0.0.1:3001"), { code: "ECONNREFUSED" });
  await withFailingServer(error, async ({ g, answer, warned }) => {
    assert.equal(answer.isError, true);
    assert.equal(textOf(answer), "Error calling flaky_call (flaky).");
    assert.doesNotMatch(textOf(answer), /\/home\/x\/secret|127\.0\.0\.1/);
    const lines = warned.filter((l) => l.includes("[session-router]"));
    assert.equal(lines.length, 1, "exactly one host-side line");
    assert.equal(lines[0], `[session-router] ${g.grant.id} call to flaky/flaky_call failed (ECONNREFUSED)`);
    assert.doesNotMatch(lines[0], /\/home\/x\/secret|127\.0\.0\.1/);
  });
});