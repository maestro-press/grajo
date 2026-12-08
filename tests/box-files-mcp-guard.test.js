/**
 * Box files, phase 1: the owner's read tools at `/box-files/mcp`
 * (servers/gateway/box-files/mcp.js) and the guard in front of them.
 *
 * The tools are the OWNER's: box_list, box_search and box_download read the account the owner
 * connected, so the door admits exactly one credential — the owner's own unscoped local MCP token
 * on a socket that did not come through the egress relay. An OAuth bearer, a peer instance's
 * token, a path-scoped door token (board, phone, artifacts, …) and a relayed socket are all
 * refused before any handler runs.
 *
 * With no Box credential on the machine every tool answers one fixed sentence instead of reading
 * anything.
 *
 * Harness: a scratch init-db'd crow.db and a scratch CROW_HOME, set before any server module is
 * imported, then a real HTTP mount wired the way boot/mcp-mounts.js wires it (the global JSON
 * parser, the real local-token middleware, then installBoxFilesDoor), a real MCP SDK client for the
 * admitted call, and plain requests for the refusals.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmScratch } from "./helpers/safe-rm.js";

const REPO = new URL("..", import.meta.url).pathname;
const root = mkdtempSync(join(tmpdir(), "box-files-mcp-"));
const CROW_HOME = join(root, "crow");
const DATA = join(root, "data");
mkdirSync(CROW_HOME, { recursive: true });
mkdirSync(DATA, { recursive: true });
process.env.HOME = join(root, "home");
process.env.CROW_HOME = CROW_HOME;
process.env.CROW_DATA_DIR = DATA;
delete process.env.CROW_DB_PATH;
process.env.CROW_TASKS_DB_PATH = join(DATA, "tasks.db");
process.env.CROW_DISABLE_INSTANCE_SYNC = "1";
const DB_FILE = join(DATA, "crow.db");

const RELAY_SOURCE_V4 = "127.0.77.1";
const state = { servers: [], sessions: [], managers: [], dbs: [] };
let M = {};
let db = null;
let gw = null;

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
  for (const session of state.sessions) {
    try { await session.transport?.terminateSession?.(); } catch { /* gone */ }
    try { await session.client?.close(); } catch { /* closed */ }
  }
  for (const manager of state.managers) { try { await manager.closeAll(); } catch { /* ignore */ } }
  for (const server of state.servers) await closeServer(server);
  for (const client of state.dbs) { try { client.close(); } catch { /* ignore */ } }
  await new Promise((resolve) => setTimeout(resolve, 0));
  rmScratch(root);
});

before(async () => {
  execFileSync(process.execPath, ["scripts/init-db.js"], { env: { ...process.env }, stdio: "pipe", cwd: REPO, timeout: 120_000 });
  M.db = await import("../servers/db.js");
  M.tokens = await import("../servers/gateway/local-token.js");
  M.mcp = await import("../servers/gateway/routes/mcp.js");
  M.sessions = await import("../servers/gateway/session-manager.js");
  M.box = await import("../servers/gateway/box-files/mcp.js");
  M.client = await import("../servers/gateway/box-files/client.js");
  M.express = (await import("express")).default;
  M.Client = (await import("@modelcontextprotocol/sdk/client/index.js")).Client;
  M.Transport = (await import("@modelcontextprotocol/sdk/client/streamableHttp.js")).StreamableHTTPClientTransport;

  db = M.db.createDbClient(DB_FILE);
  state.dbs.push(db);
  gw = await startGateway();
});

/** The gateway stand-in: the real middleware, the real guard and mount, one listening server. */
async function startGateway() {
  const localToken = await M.tokens.generateLocalToken(db);
  const boardToken = await M.tokens.generateBoardToken(db);
  const artifactsToken = await M.tokens.generateArtifactsToken(db);

  const createDb = () => {
    const client = M.db.createDbClient(DB_FILE);
    state.dbs.push(client);
    return client;
  };
  const app = M.express();
  app.use(M.express.json());
  // A paired peer's bearer, as instanceAuthMiddleware would report it (this test's stand-in).
  app.use((req, _res, next) => {
    if (req.headers["x-test-peer"]) req.instanceAuth = { instance: { id: "peer-1" }, peerName: "peer" };
    next();
  });
  app.use(M.tokens.localTokenAuthMiddleware(db));
  const authMiddleware = (req, res, next) => (req.localTokenAuth ? next() : res.status(401).json({ error: "unauthorized" }));
  const sessionManager = new M.sessions.SessionManager();
  state.managers.push(sessionManager);

  M.box.installBoxFilesDoor(app, {
    sessionManager,
    authMiddleware,
    peerExposureGate: async () => true,
    startKeepAlive: false,
    client: M.client.createBoxFilesClient({ crowHome: CROW_HOME, notify: async () => {} }),
  });

  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  state.servers.push(server);
  const port = server.address().port;

  const connect = async (headers) => {
    const transport = new M.Transport(new URL(`http://127.0.0.1:${port}/box-files/mcp`), { requestInit: { headers } });
    const client = new M.Client({ name: "box-files-test", version: "0" });
    try {
      await client.connect(transport);
    } catch (err) {
      try { await client.close(); } catch { /* ignore */ }
      throw err;
    }
    state.sessions.push({ client, transport });
    return client;
  };

  /** One raw JSON-RPC POST (tools/list), optionally from the egress relay's source address. */
  const post = (headers, { localAddress } = {}) => new Promise((resolve, reject) => {
    const data = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const req = http.request({
      host: "127.0.0.1", port, path: "/box-files/mcp", method: "POST", agent: false,
      ...(localAddress ? { localAddress } : {}),
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "content-length": Buffer.byteLength(data), ...headers },
    }, (res) => { res.resume(); res.on("end", () => resolve(res.statusCode)); });
    req.on("error", reject);
    req.end(data);
  });

  return { localToken, boardToken, artifactsToken, connect, post, port };
}

const local = () => ({ Authorization: "Bearer " + gw.localToken });
const text = (result) => (result.content || []).map((c) => c.text).join("\n");

/* ------------------------------------------------------------------- admitted */

test("the owner's own local token admits the mount, and the tool list is the three read tools", async () => {
  const client = await gw.connect(local());
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), ["box_download", "box_list", "box_search"]);
});

test("with no Box credential every tool answers the fixed 'not connected' sentence", async () => {
  const client = await gw.connect(local());
  for (const [name, args] of [["box_list", {}], ["box_search", { query: "taxes" }], ["box_download", { file_id: "123" }]]) {
    const result = await client.callTool({ name, arguments: args });
    assert.ok(text(result).includes("Box is not connected"), `${name}: ${text(result)}`);
    assert.equal(result.isError, true, name);
  }
});

/* ------------------------------------------------------------------- refusals */

test("no bearer at all is 401", async () => {
  assert.equal(await gw.post({}), 401);
});

test("an OAuth-style bearer is refused: the door is not an OAuth mount", async () => {
  assert.equal(await gw.post({ Authorization: "Bearer an-oauth-access-token" }), 401);
});

test("a path-scoped door token (board, artifacts) opens nothing here", async () => {
  assert.equal(await gw.post({ Authorization: "Bearer " + gw.boardToken }), 401);
  assert.equal(await gw.post({ Authorization: "Bearer " + gw.artifactsToken }), 401);
});

test("a peer instance's bearer is refused", async () => {
  assert.equal(await gw.post({ ...local(), "x-test-peer": "1" }), 401);
});

test("a relayed (contained-bot) socket is refused even with the owner's local token", async () => {
  assert.equal(await gw.post(local(), { localAddress: RELAY_SOURCE_V4 }), 401);
});

test("a caller that only carries the local token as a scoped auth is refused", async () => {
  const { boxFilesMountAuth } = M.box;
  const guard = boxFilesMountAuth();
  const answers = [];
  const res = { status(code) { answers.push(code); return this; }, json(body) { answers.push(body); return this; } };
  let nexted = false;
  guard({ headers: {}, localTokenAuth: { token: "local-mcp", scope: "board" } }, res, () => { nexted = true; });
  assert.equal(nexted, false, "a scoped local token never reaches the mount");
  assert.equal(answers[0], 401);
});