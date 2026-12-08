/**
 * Box files, phase 1: WHERE the door is installed on the gateway, and that the guard in front of it
 * is its credential.
 *
 * `/box-files` IS an owner mount: its one credential is the owner's own unscoped local token, never
 * an OAuth bearer, never a path-scoped door token, never a paired peer, never a socket the egress
 * relay opened. So the boot file installs it the ordinary way — `app.use("/box-files",
 * boxFilesMountAuth())` and then a plain `mountMcpServer(app, "/box-files", …)` — which is what makes
 * the bot writer's owner-mount audit (scripts/pi-bots/mcp_writer.mjs `OWNER_MOUNT_PATH`, pinned by
 * tests/mcp-writer-owner-mounts.test.js) DERIVE it from the boot sources and refuse a bot url block
 * to it. An installer indirection would hide the mount from that audit, which is why there is none.
 *
 * This file began as a scratch bisect (tests/tmp-bisect.test.js) that pinned the opposite. It now
 * pins the mount, the guard's position BEFORE it, and the refusals on a real HTTP listener wired the
 * way boot/mcp-mounts.js wires it.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmScratch } from "./helpers/safe-rm.js";
import { isOwnerProjectUrl } from "../scripts/pi-bots/mcp_writer.mjs";

const REPO = new URL("..", import.meta.url).pathname;
const BOOT = join(REPO, "servers/gateway/boot/mcp-mounts.js");

const root = mkdtempSync(join(tmpdir(), "box-files-mount-"));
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
const SUFFIXES = ["mcp", "sse", "messages"];
const state = { servers: [], sessions: [], managers: [], dbs: [] };
let M = {};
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

  gw = await startGateway();
});

/* ------------------------------------------------------------------ the wiring */

test("boot installs the door's guard immediately before a plain mountMcpServer line", () => {
  const lines = readFileSync(BOOT, "utf8").split("\n");
  const guardAt = lines.findIndex((line) => line.includes('app.use("/box-files", boxFilesMountAuth())'));
  assert.ok(guardAt >= 0, "boot installs the door's own guard on /box-files");
  const mountAt = lines.findIndex((line) => /mountMcpServer\(\s*app\s*,\s*"\/box-files"/.test(line));
  assert.ok(mountAt >= 0, "boot mounts /box-files with a plain mountMcpServer line (the owner-mount audit reads it)");
  assert.ok(guardAt < mountAt, "the guard is installed BEFORE the mount it protects");
  for (const line of lines.slice(guardAt + 1, mountAt)) {
    assert.equal(line.trim(), "", `nothing sits between the guard and the mount (found ${JSON.stringify(line.trim())})`);
  }
});

test("the box-files paths are classified as gateway-token owner mounts", () => {
  for (const suffix of SUFFIXES) {
    assert.equal(isOwnerProjectUrl(`http://127.0.0.1:3001/box-files/${suffix}`), true, `loopback ${suffix}`);
    assert.equal(isOwnerProjectUrl(`https://crow.example.ts.net/box-files/${suffix}`), true, `tailnet ${suffix}`);
  }
});

/* ------------------------------------------------------------------ the refusals */

/** The gateway stand-in: the real local-token middleware, then the guard, then the real mount. */
async function startGateway() {
  const db = M.db.createDbClient(DB_FILE);
  state.dbs.push(db);
  const localToken = await M.tokens.generateLocalToken(db);

  const app = M.express();
  app.use(M.express.json());
  app.use(M.tokens.localTokenAuthMiddleware(db));
  // The OAuth fallback these paths would otherwise reach: every bearer that is not the local token.
  const authMiddleware = (req, res, next) => (req.localTokenAuth ? next() : res.status(401).json({ error: "unauthorized" }));
  const sessionManager = new M.sessions.SessionManager();
  state.managers.push(sessionManager);
  const boxClient = M.client.createBoxFilesClient({ crowHome: CROW_HOME, notify: async () => {} });

  // EXACTLY what boot does, in order: the door's own guard, then the plain mount.
  app.use("/box-files", M.box.boxFilesMountAuth());
  M.mcp.mountMcpServer(app, "/box-files", () => M.box.createBoxFilesServer({ client: boxClient }), sessionManager, authMiddleware, async () => true);

  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  state.servers.push(server);
  const port = server.address().port;

  const connect = async (headers) => {
    const transport = new M.Transport(new URL(`http://127.0.0.1:${port}/box-files/mcp`), { requestInit: { headers } });
    const client = new M.Client({ name: "box-files-mount-test", version: "0" });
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

  return { localToken, connect, post };
}

test("the owner's own local token is admitted through the guard into the mount", async () => {
  const client = await gw.connect({ Authorization: "Bearer " + gw.localToken });
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), ["box_download", "box_list", "box_search"]);
});

test("no bearer at all is 401 (the guard, not the OAuth fallback, is the door)", async () => {
  assert.equal(await gw.post({}), 401);
});

test("an OAuth bearer is refused on the real wiring: the door is not an OAuth mount", async () => {
  assert.equal(await gw.post({ Authorization: "Bearer an-oauth-access-token" }), 401);
});

test("a relayed (contained-bot) socket is refused even with the owner's local token", async () => {
  assert.equal(await gw.post({ Authorization: "Bearer " + gw.localToken }, { localAddress: RELAY_SOURCE_V4 }), 401);
});