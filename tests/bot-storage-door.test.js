/**
 * The STORAGE bot door (backlog 129, `servers/gateway/core-bot-doors.js` createStorageBotServer):
 * `/storage-bot/mcp`, the storage tools served by the GATEWAY to a bot whose verified definition
 * opted into the core doors, under the bot's OWN scoped S3 key — never the instance's storage
 * credential, and never crow.db.
 *
 * A real HTTP mount wired the way boot/mcp-mounts.js wires it (the global JSON parser, the real
 * local-token middleware, the door's own guard, mountMcpServer with the door's caller context), a
 * real MCP SDK client for admitted calls, plain requests for refusals, and a real relayed socket
 * (bound to the egress relay's mark) for "a relayed socket never presents the owner's token". The
 * backend is a fake MinIO that enforces the operator's scoped policy (no bucket listing, no
 * HeadBucket, no MakeBucket, no bucket-root prefix), handed in through the door's `createClient`
 * seam, so nothing here touches the network or an object store.
 *
 * Harness: a scratch crow.db (init-db) and scratch CROW_HOME / CROW_DATA_DIR, set before any server
 * module is imported, so no token file, key or row can land in a real home.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";

const REPO = new URL("..", import.meta.url).pathname;
const root = mkdtempSync(join(tmpdir(), "bot-storage-door-"));
const CROW_HOME = join(root, "crow");
const DATA = join(root, "data");
mkdirSync(CROW_HOME, { recursive: true });
mkdirSync(DATA, { recursive: true });
process.env.HOME = join(root, "home");
process.env.CROW_HOME = CROW_HOME;
process.env.CROW_DATA_DIR = DATA;
delete process.env.CROW_DB_PATH;
delete process.env.CROW_BOT_CORE_DOORS;
process.env.CROW_TASKS_DB_PATH = join(DATA, "tasks.db");
process.env.CROW_DISABLE_INSTANCE_SYNC = "1";
// The three SDXL background tools make the PROCESS THAT RUNS the storage server call
// `SDXL_SERVICE_URL` on the host's loopback and set the instance-wide background. The door must not
// serve them at all, so this points at a LOCAL recorder started in `before()` — never an unreachable
// port, where the call would only fail with ECONNREFUSED and the bug would hide behind it.
let sdxl = null;   // { hits: string[], url, close() }
const DB_FILE = join(DATA, "crow.db");
const SECRETS = join(CROW_HOME, "secrets");

const TEST_TIMEOUT = 60_000;
const FETCH_TIMEOUT = 10_000;

const BOT = "storage-door-bot";      // opted in, homed in A
const PLAIN = "storage-plain-bot";   // never opted in
const DISABLED = "storage-off-bot";  // opted in, verified, switched off
const TAMPERED = "storage-bad-bot";  // opted in, then changed outside Crow

const state = { servers: [], sessions: [], managers: [], dbs: [] };
let M = {};
let db = null;
let A = null;
let B = null;
let gw = null;
let fake = null;      // the fake MinIO the door's backend was built with
let bareHome = null;  // a CROW_HOME with no secrets/bot-storage.json

const DEF = (extra = {}) => ({
  system_prompt: "you help",
  models: { default: "provider/model-a" },
  tools: { crow_mcp: ["crow-memory", "crow-projects", "crow-storage"] },
  ...extra,
});

/* ------------------------------------------------------------------ the fake MinIO ---- */

/** The four prefixes the operator's policy grants a bot's scoped key. */
const GRANTED_PREFIXES = ["projects/", "bots/", "studio/", "sunvox-studio/"];

/**
 * A fake MinIO enforcing the scoped policy: `bucketExists` (HeadBucket) and `listBuckets` /
 * `makeBucket` are NOT implemented (calling one is a TypeError the door must never provoke), and
 * any listing or object operation outside the four granted prefixes is refused AccessDenied — so a
 * bucket-root listing or write cannot pass. Everything is recorded in `calls`.
 */
function fakeMinio({ objects = [] } = {}) {
  const store = new Map(objects.map(([k, v]) => [k, Buffer.from(String(v))]));
  const calls = [];
  const denied = (what) => Object.assign(new Error(`Access Denied (${what})`), { code: "AccessDenied", statusCode: 403 });
  const grantedPrefix = (prefix) => (GRANTED_PREFIXES.some((a) => String(prefix ?? "").startsWith(a)) ? String(prefix ?? "") : null);
  const grantedKey = (key) => GRANTED_PREFIXES.some((a) => String(key).startsWith(a));
  const items = (prefix, max = Infinity) => [...store.keys()]
    .filter((k) => k.startsWith(prefix)).sort().slice(0, max)
    .map((name) => ({ name, size: store.get(name).length, lastModified: new Date(0) }));
  return {
    calls,
    store,
    async listObjectsV2Query(bucket, prefix, _token, _delimiter, maxKeys) {
      calls.push(["listObjectsV2Query", bucket, prefix]);
      const p = grantedPrefix(prefix);
      if (p === null) throw denied(`ListBucket prefix ${JSON.stringify(prefix)}`);
      const limit = Number(maxKeys) > 0 ? Number(maxKeys) : Infinity;
      return { objects: items(p, limit), isTruncated: false, nextContinuationToken: "" };
    },
    listObjectsV2(bucket, prefix) {
      calls.push(["listObjectsV2", bucket, prefix]);
      const p = grantedPrefix(prefix);
      if (p === null) throw denied(`ListBucket prefix ${JSON.stringify(prefix)}`);
      return Readable.from(items(p));
    },
    async putObject(bucket, key, data, size) {
      calls.push(["putObject", bucket, key, size]);
      if (!grantedKey(key)) throw denied(`PutObject ${key}`);
      store.set(key, Buffer.isBuffer(data) ? Buffer.from(data) : Buffer.from(String(data ?? "")));
      return { etag: "etag", versionId: null };
    },
    async removeObject(bucket, key) {
      calls.push(["removeObject", bucket, key]);
      if (!grantedKey(key)) throw denied(`DeleteObject ${key}`);
      store.delete(key);
    },
    async presignedGetObject(bucket, key, expiry) {
      calls.push(["presignedGetObject", bucket, key, expiry]);
      return `http://minio.invalid/${bucket}/${key}?sig=get&expires=${expiry}`;
    },
    async presignedPutObject(bucket, key, expiry) {
      calls.push(["presignedPutObject", bucket, key, expiry]);
      return `http://minio.invalid/${bucket}/${key}?sig=put&expires=${expiry}`;
    },
  };
}

/* ------------------------------------------------------------------------ harness ---- */

/**
 * The SDXL image service the background tools talk to, as a LOCAL listener that RECORDS every
 * request: it answers each path with a plausible body, so a call that reached it would SUCCEED
 * (which is exactly what must never happen through the door) and be visible in `hits`.
 */
function startSdxlRecorder() {
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        loading: false, backgrounds: [], url: "/bg/x.png", set_from: "x.png", type: "gallery",
        elapsed_seconds: 0.1, prompt: "p", width: 1, height: 1,
      }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({
      hits,
      url: `http://127.0.0.1:${server.address().port}`,
      close: () => closeServer(server),
    }));
  });
}

async function endSession({ client, transport }) {
  try { await transport?.terminateSession?.(); } catch { /* already gone */ }
  try { await client?.close(); } catch { /* already closed */ }
}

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
  if (sdxl) await sdxl.close();
  for (const client of state.dbs) { try { client.close(); } catch { /* ignore */ } }
  await new Promise((resolve) => setTimeout(resolve, 0));
  try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
});

before(async () => {
  execFileSync(process.execPath, ["scripts/init-db.js"], { env: { ...process.env }, stdio: "pipe", cwd: REPO, timeout: 120_000 });
  M.db = await import("../servers/db.js");
  M.store = await import("../servers/shared/bot-def-store.js");
  M.mac = await import("../servers/shared/bot-def-mac.js");
  M.tokenMac = await import("../servers/shared/token-mac.js");
  M.settings = await import("../servers/gateway/dashboard/settings/registry.js");
  M.spaces = await import("../servers/shared/project-spaces.js");
  M.tokens = await import("../servers/gateway/local-token.js");
  M.sig = await import("../scripts/pi-bots/actor-sig.mjs");
  M.doors = await import("../servers/gateway/core-bot-doors.js");
  M.storageKey = await import("../servers/shared/bot-storage-key.js");
  M.mcp = await import("../servers/gateway/routes/mcp.js");
  M.storage = await import("../servers/storage/server.js");
  M.sessions = await import("../servers/gateway/session-manager.js");
  M.botDoors = await import("../servers/shared/bot-doors.js");
  M.express = (await import("express")).default;
  M.Client = (await import("@modelcontextprotocol/sdk/client/index.js")).Client;
  M.Transport = (await import("@modelcontextprotocol/sdk/client/streamableHttp.js")).StreamableHTTPClientTransport;
  M.InMemoryTransport = (await import("@modelcontextprotocol/sdk/inMemory.js")).InMemoryTransport;

  db = M.db.createDbClient(DB_FILE);
  state.dbs.push(db);
  M.sig.initGatewayActorKey();

  // A is the bots' home project with NO storage prefix, so a project-resolved upload has nowhere
  // to land but `bots/<bot id>/`; B is another project the bot holds no share of.
  A = Number((await M.spaces.createProjectSpace(db, { name: "Storage Home", description: "home" })).id);
  B = Number((await M.spaces.createProjectSpace(db, { name: "Storage Other", description: "other" })).id);
  await db.execute({ sql: "UPDATE project_spaces SET storage_prefix = NULL WHERE id = ?", args: [A] });

  for (const [botId, def, enabled] of [
    [BOT, DEF({ core_doors: true }), 1],
    [PLAIN, DEF(), 1],
    [TAMPERED, DEF({ core_doors: true }), 1],
    [DISABLED, DEF({ core_doors: true }), 0],
  ]) {
    const res = await M.store.writeBotDef(db, {
      bot_id: botId, display_name: botId, definition: def, enabled, project_id: A, mode: "insert",
    });
    assert.equal(res.rowsAffected, 1, botId);
  }
  // The bot:def era (what the pre-listen converter marks), then one change made OUTSIDE Crow: the
  // row keeps its MAC but no longer verifies.
  await M.tokenMac.markConverted(M.mac.BOT_DEF_FAMILY, { writeSetting: (k, v, o) => M.settings.writeSetting(db, k, v, o) });
  await db.execute({
    sql: "UPDATE pi_bot_defs SET definition = ? WHERE bot_id = ?",
    args: [JSON.stringify(DEF({ core_doors: true, permission_policy: { write_paths: ["/"] } })), TAMPERED],
  });
  assert.equal((await M.store.readVerifiedBotDef(db, BOT)).ok, true, "the opted-in bot verifies");
  assert.equal((await M.store.readVerifiedBotDef(db, TAMPERED)).ok, false, "the tampered bot does not");

  // The bot's OWN storage key: the shape scripts/ops/minio-bot-storage.sh writes (0600 in the 0700
  // dir the pi sandbox masks). The values are placeholders: the backend is the fake client below.
  mkdirSync(SECRETS, { recursive: true, mode: 0o700 });
  chmodSync(SECRETS, 0o700);
  writeFileSync(join(SECRETS, M.storageKey.BOT_STORAGE_KEY_FILE), JSON.stringify({
    endpoint: "http://minio.invalid:9000", use_ssl: false, region: "us-east-1",
    bucket_prefix: "crowtest", access_key: "BOT-ACCESS", secret_key: "BOT-SECRET",
  }), { mode: 0o600 });
  assert.equal(M.storageKey.readBotStorageKey({ crowHome: CROW_HOME }).config !== null, true, "the key file reads");

  bareHome = mkdtempSync(join(root, "bare-home-"));
  mkdirSync(join(bareHome, "secrets"), { recursive: true, mode: 0o700 });
  chmodSync(join(bareHome, "secrets"), 0o700);

  fake = fakeMinio();
  sdxl = await startSdxlRecorder();
  process.env.SDXL_SERVICE_URL = sdxl.url;
  gw = await startGateway();
});

/** The gateway stand-in: the real middleware, the real guard and mount, one listening server. */
async function startGateway() {
  const storageToken = await M.tokens.STORAGE_BOT_TOKEN.rotate(db);
  const memoryToken = await M.tokens.MEMORY_BOT_TOKEN.rotate(db);
  const projectsToken = await M.tokens.PROJECTS_BOT_TOKEN.rotate(db);
  const localToken = await M.tokens.generateLocalToken(db);

  const createDb = () => {
    const client = M.db.createDbClient(DB_FILE);
    state.dbs.push(client);
    return client;
  };
  const app = M.express();
  app.use(M.express.json());
  app.use(M.tokens.localTokenAuthMiddleware(db));
  const authMiddleware = (req, res, next) => (req.localTokenAuth ? next() : res.status(401).json({ error: "unauthorized" }));
  const sessionManager = new M.sessions.SessionManager();
  state.managers.push(sessionManager);
  const peerGate = async () => true;
  const storesOf = (name) => () => [sessionManager.getStore(name, "streamable"), sessionManager.getStore(name, "sse")];

  // Wired exactly as boot/mcp-mounts.js wires it. `createClient` is the door's backend seam: the
  // bot's own key is read for real, the object store is the fake.
  app.use("/storage-bot", M.doors.coreBotDoorMountAuth("storage", {
    createDb, verifyActor: M.sig.verifyStorageActorSig, sessionStores: storesOf("storage-bot"),
  }));
  M.mcp.mountMcpServer(app, "/storage-bot",
    () => M.doors.createStorageBotServer({ dbPath: DB_FILE, createClient: () => fake }),
    sessionManager, authMiddleware, peerGate, { callerFor: M.doors.coreBotDoorCaller("storage") });
  // The core doors next to it, to prove one door's token opens no other.
  app.use("/memory-bot", M.doors.coreBotDoorMountAuth("memory", {
    createDb, verifyActor: M.sig.verifyMemoryActorSig, sessionStores: storesOf("memory-bot"),
  }));
  M.mcp.mountMcpServer(app, "/memory-bot",
    () => M.doors.createMemoryBotServer({ dbPath: DB_FILE }),
    sessionManager, authMiddleware, peerGate, { callerFor: M.doors.coreBotDoorCaller("memory") });
  app.use("/projects-bot", M.doors.coreBotDoorMountAuth("projects", {
    createDb, verifyActor: M.sig.verifyProjectsActorSig, sessionStores: storesOf("projects-bot"),
  }));
  M.mcp.mountMcpServer(app, "/projects-bot",
    () => M.doors.createProjectsBotServer({ dbPath: DB_FILE }),
    sessionManager, authMiddleware, peerGate, { callerFor: M.doors.coreBotDoorCaller("projects") });

  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  state.servers.push(server);
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;

  const connect = async (path, headers) => {
    const transport = new M.Transport(new URL(base + path), { requestInit: { headers } });
    const client = new M.Client({ name: "storage-door-test", version: "0" });
    try {
      await client.connect(transport);
    } catch (err) {
      try { await client.close(); } catch { /* ignore */ }
      throw err;
    }
    state.sessions.push({ client, transport });
    return { client, transport };
  };

  /** One raw JSON-RPC POST, optionally from a given local source address (the relay's mark). */
  const post = (path, headers, { body = { jsonrpc: "2.0", id: 1, method: "tools/list" }, localAddress } = {}) => new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request({
      host: "127.0.0.1", port, path, method: "POST", agent: false,
      ...(localAddress ? { localAddress } : {}),
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "content-length": Buffer.byteLength(data), ...headers },
      timeout: FETCH_TIMEOUT,
    }, (res) => { res.resume(); res.on("end", () => resolve(res.statusCode)); });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    req.end(data);
  });

  /** The door's actor headers for `kind` — by default its own (`storage`). */
  const signed = ({ token, botId = BOT, threadId = "perch-s1", gatewayType = "perch", kind = "storage" } = {}) => {
    const signer = {
      storage: M.sig.signStorageActor, memory: M.sig.signMemoryActor, projects: M.sig.signProjectsActor,
    }[kind];
    return {
      Authorization: "Bearer " + token,
      "X-Crow-Actor-Kind": kind,
      "X-Crow-Actor-Id": botId,
      "X-Crow-Actor-Thread": threadId,
      "X-Crow-Actor-Gateway": gatewayType,
      "X-Crow-Actor-Sig": signer({ botId, threadId, gatewayType }),
    };
  };

  return { storageToken, memoryToken, projectsToken, localToken, connect, post, signed, base };
}

const text = (r) => (r.content || []).map((c) => c.text).join("\n");
const call = (client, name, args = {}) => client.callTool({ name, arguments: args });
const rows = async (sql, args = []) => (await db.execute({ sql, args })).rows;
const count = async (sql, args = []) => Number((await rows(sql, args))[0].n);
const base64 = (s) => Buffer.from(s).toString("base64");

/* ---------------------------------------------------------------------- admitted ---- */

test("the storage door admits a verified, opted-in bot and lists the file tools it serves", async () => {
  const { client } = await gw.connect("/storage-bot/mcp", gw.signed({ token: gw.storageToken }));
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name);
  for (const expected of ["crow_upload_file", "crow_list_files", "crow_get_file_url", "crow_delete_file", "crow_storage_stats"]) {
    assert.ok(names.includes(expected), `${expected} is registered: ${names.join(",")}`);
  }
}, { timeout: TEST_TIMEOUT });

test("the door serves no SDXL background tool: the gateway never calls the image service for a bot", async () => {
  // The three background tools make the process that RUNS the server call `SDXL_SERVICE_URL` on the
  // host's loopback and set the INSTANCE-WIDE background. A contained bot can reach neither, so the
  // door leaves them out of its tool list entirely instead of refusing them per call; the stdio
  // child (the owner's own path) is unchanged. `sdxl` is a live local listener, so a call that still
  // went out would SUCCEED and show up in `hits`.
  const BACKGROUND_TOOLS = [
    ["crow_generate_background", { prompt: "a quiet library" }],
    ["crow_list_backgrounds", {}],
    ["crow_set_background", { name: "one.png" }],
  ];

  // The recorder answers (so "zero requests" below is not vacuous).
  await fetch(`${sdxl.url}/health`);
  assert.equal(sdxl.hits.length, 1, "the recorder is live");
  sdxl.hits.length = 0;

  const { client } = await gw.connect("/storage-bot/mcp", gw.signed({ token: gw.storageToken }));
  const names = (await client.listTools()).tools.map((t) => t.name);
  for (const [name, args] of BACKGROUND_TOOLS) {
    assert.equal(names.includes(name), false, `${name} is not served by the door: ${names.join(",")}`);
    // A bot that knows the name anyway (a stale config, a copied tool list) reaches no handler:
    // the door's server has no such tool, so the call is refused (a protocol error, or an isError
    // result, depending on the transport) instead of running anything.
    let outcome;
    try {
      outcome = await call(client, name, args);
    } catch (err) {
      outcome = { threw: String(err?.message || err) };
    }
    assert.match(String(outcome.threw || text(outcome)), /not found/i, `${name}: ${JSON.stringify(outcome).slice(0, 300)}`);
  }
  assert.deepEqual(sdxl.hits, [], "the image service saw no request from anything the door ran");

  // The stdio child the owner (and an uncontained bot) runs still registers all three: only the
  // door omits them.
  const stdio = M.storage.createStorageServer(DB_FILE, {
    baseActor: { kind: "owner" }, s3: { isAvailable: async () => true },
  });
  const [clientTransport, serverTransport] = M.InMemoryTransport.createLinkedPair();
  await stdio.connect(serverTransport);
  const stdioClient = new M.Client({ name: "storage-stdio-tools", version: "0" });
  await stdioClient.connect(clientTransport);
  try {
    const stdioNames = (await stdioClient.listTools()).tools.map((t) => t.name);
    for (const [name] of BACKGROUND_TOOLS) {
      assert.ok(stdioNames.includes(name), `${name} is still in the stdio child: ${stdioNames.join(",")}`);
    }
    // And the tool really reaches the service when it is served: called WITHOUT the door's omission,
    // the same call lands on the recorder — so "zero requests" above means the tool is gone from the
    // door, never that the service was unreachable.
    const reached = await call(stdioClient, "crow_list_backgrounds", {});
    assert.equal(reached.isError, undefined, text(reached));
    assert.deepEqual(sdxl.hits, ["GET /gallery"], "the stdio child's background tool reaches the service");
    sdxl.hits.length = 0;
  } finally {
    try { await stdioClient.close(); } catch { /* ignore */ }
    try { await stdio.close(); } catch { /* ignore */ }
  }
  assert.deepEqual(sdxl.hits, [], "listing the tools reached the image service neither");
}, { timeout: TEST_TIMEOUT });

test("a project-less upload lands under bots/<bot id>/ and records the bucket actually written", async () => {
  const { client } = await gw.connect("/storage-bot/mcp", gw.signed({ token: gw.storageToken }));
  const before = fake.calls.length;
  const r = await call(client, "crow_upload_file", { file_name: "loose.txt", mime_type: "text/plain", data_base64: base64("loose") });
  assert.equal(r.isError, undefined, text(r));
  const key = /Key: (\S+)/.exec(text(r))[1];
  assert.ok(key.startsWith(`bots/${BOT}/`), `${key} sits under bots/${BOT}/`);

  const puts = fake.calls.slice(before).filter((c) => c[0] === "putObject");
  assert.equal(puts.length, 1);
  assert.equal(puts[0][1], "crowtest-files", "the bot's own bucket prefix, never a hardcoded crow-files");
  assert.equal(puts[0][2], key);

  const row = (await rows("SELECT * FROM storage_files WHERE s3_key = ?", [key]))[0];
  assert.ok(row, "the gateway recorded the upload");
  assert.equal(row.bucket, "crowtest-files", "the row records the bucket the object really went to");
  assert.equal(Number(row.project_id), A, "an omitted project_id is the bot's verified home project");

  // The download URL a bot gets is capped at 300 s, exactly as in the stdio child.
  const presign = fake.calls.slice(before).find((c) => c[0] === "presignedGetObject");
  assert.equal(presign[3], 300);
  assert.match(text(r), /Download URL \(5 min\)/);
}, { timeout: TEST_TIMEOUT });

test("a project upload into a project the bot holds no share of is refused, and nothing is written", async () => {
  const { client } = await gw.connect("/storage-bot/mcp", gw.signed({ token: gw.storageToken }));
  const files = await count("SELECT COUNT(*) AS n FROM storage_files");
  const before = fake.calls.length;
  const r = await call(client, "crow_upload_file", {
    file_name: "elsewhere.txt", mime_type: "text/plain", data_base64: base64("e"), project_id: B,
  });
  assert.equal(r.isError, true, text(r));
  assert.match(text(r), /No share grants this bot access to that project/);
  assert.ok(!text(r).includes("Storage Other"), "the refusal never carries the other project's name");
  assert.equal(await count("SELECT COUNT(*) AS n FROM storage_files"), files, "nothing was recorded");
  assert.equal(fake.calls.slice(before).filter((c) => c[0] === "putObject").length, 0, "nothing was written");
}, { timeout: TEST_TIMEOUT });

test("a project the bot only holds a READ share of refuses the upload, and nothing is written", async () => {
  // A share is a read grant until the owner raises it: the bot reaches C for reading, never writing.
  const C = Number((await M.spaces.createProjectSpace(db, { name: "Storage Shared Read", description: "read share" })).id);
  await db.execute({
    sql: "INSERT INTO project_bot_shares (project_id, bot_id, level) VALUES (?, ?, 'read')",
    args: [C, BOT],
  });

  const { client } = await gw.connect("/storage-bot/mcp", gw.signed({ token: gw.storageToken }));
  const files = await count("SELECT COUNT(*) AS n FROM storage_files");
  const before = fake.calls.length;
  const r = await call(client, "crow_upload_file", {
    file_name: "shared-read.txt", mime_type: "text/plain", data_base64: base64("r"), project_id: C,
  });
  assert.equal(r.isError, true, text(r));
  assert.match(text(r), /read-only/, text(r));
  assert.ok(!text(r).includes("Storage Shared Read"), "the refusal never carries the project's name");
  assert.equal(await count("SELECT COUNT(*) AS n FROM storage_files"), files, "no row was recorded");
  assert.equal(fake.calls.slice(before).filter((c) => c[0] === "putObject").length, 0, "no object was written");
  assert.equal([...fake.store.keys()].filter((k) => k.includes("shared-read")).length, 0, "nothing landed in the store");

  // The same project at read_write is a WRITE share, and the same call then lands under C's prefix: the
  // refusal above is the level of the share, not an unreachable project.
  await db.execute({
    sql: "UPDATE project_bot_shares SET level = 'read_write' WHERE project_id = ? AND bot_id = ? AND revoked_at IS NULL",
    args: [C, BOT],
  });
  const allowed = await call(client, "crow_upload_file", {
    file_name: "shared-write.txt", mime_type: "text/plain", data_base64: base64("w"), project_id: C,
  });
  assert.equal(allowed.isError, undefined, text(allowed));
  const key = /Key: (\S+)/.exec(text(allowed))[1];
  const prefix = (await rows("SELECT storage_prefix FROM project_spaces WHERE id = ?", [C]))[0].storage_prefix;
  assert.ok(key.startsWith(prefix), `${key} sits under ${prefix}`);
  assert.equal(Number((await rows("SELECT project_id FROM storage_files WHERE s3_key = ?", [key]))[0].project_id), C,
    "the row names the shared project");
}, { timeout: TEST_TIMEOUT });

test("the bucket root is never named: a bucket override is refused, and no call lists the root", async () => {
  const { client } = await gw.connect("/storage-bot/mcp", gw.signed({ token: gw.storageToken }));
  const files = await count("SELECT COUNT(*) AS n FROM storage_files");
  const before = fake.calls.length;
  const override = await call(client, "crow_upload_file", {
    file_name: "x.txt", mime_type: "text/plain", data_base64: base64("x"), bucket: "another-bucket",
  });
  assert.equal(override.isError, true, text(override));
  assert.match(text(override), /cannot choose a storage bucket/);
  assert.equal(await count("SELECT COUNT(*) AS n FROM storage_files"), files, "nothing was recorded");
  assert.equal(fake.calls.slice(before).filter((c) => c[0] === "putObject").length, 0, "nothing was written");

  // The quota check the upload really runs sums only the four granted prefixes: a whole-bucket
  // (empty-prefix) listing is exactly what the operator's policy refuses, and this backend never
  // asks for one.
  const ok = await call(client, "crow_upload_file", { file_name: "rooted.txt", mime_type: "text/plain", data_base64: base64("r") });
  assert.equal(ok.isError, undefined, text(ok));
  const listings = fake.calls.slice(before).filter((c) => c[0] === "listObjectsV2" || c[0] === "listObjectsV2Query");
  assert.ok(listings.length >= 4, "every granted prefix was listed for the quota");
  for (const [, , prefix] of listings) {
    assert.ok(GRANTED_PREFIXES.some((p) => String(prefix).startsWith(p)), `listed prefix ${JSON.stringify(prefix)} is granted`);
  }
  assert.ok(fake.store.size > 0);
}, { timeout: TEST_TIMEOUT });

test("crow_list_files shows the bot its own project's row, never another project's", async () => {
  await db.execute({
    sql: `INSERT INTO storage_files (s3_key, original_name, mime_type, size_bytes, bucket, project_id)
          VALUES ('projects/other/secret.txt', 'secret.txt', 'text/plain', 10, 'crowtest-files', ?)`,
    args: [B],
  });
  const { client } = await gw.connect("/storage-bot/mcp", gw.signed({ token: gw.storageToken }));
  const listed = text(await call(client, "crow_list_files", {}));
  assert.ok(!listed.includes("projects/other/secret.txt"), listed);
}, { timeout: TEST_TIMEOUT });

/* ----------------------------------------------------------------------- refused ---- */

test("every other caller shape is 401 before any handler", async () => {
  const path = "/storage-bot/mcp";
  const cases = [
    ["no bearer", {}],
    ["the door token alone, no actor headers", { Authorization: "Bearer " + gw.storageToken }],
    ["a wrong signature", { ...gw.signed({ token: gw.storageToken }), "X-Crow-Actor-Sig": "0".repeat(64) }],
    ["a signature for another bot", { ...gw.signed({ token: gw.storageToken }), "X-Crow-Actor-Id": PLAIN }],
    ["another door's kind (memory)", gw.signed({ token: gw.storageToken, kind: "memory" })],
    ["the memory door's token", gw.signed({ token: gw.memoryToken })],
    ["the projects door's token", gw.signed({ token: gw.projectsToken })],
    ["the operator's full local token", gw.signed({ token: gw.localToken })],
  ];
  for (const [label, headers] of cases) {
    assert.equal(await gw.post(path, headers), 401, label);
  }
  // A storage-door signature never replays on another door, and its token opens no other mount.
  assert.equal(await gw.post("/memory-bot/mcp", gw.signed({ token: gw.memoryToken, kind: "storage" })), 401,
    "a storage signature on the memory door");
  assert.equal(await gw.post("/memory-bot/mcp", gw.signed({ token: gw.storageToken })), 401,
    "the storage token on the memory door");
  assert.equal(await gw.post("/projects-bot/mcp", gw.signed({ token: gw.storageToken })), 401,
    "the storage token on the projects door");
}, { timeout: TEST_TIMEOUT });

test("a relayed socket presenting the owner's token is refused; the door token plus a signature admits it", async () => {
  const relay = M.botDoors.RELAY_SOURCE_V4;
  assert.equal(await gw.post("/storage-bot/mcp", gw.signed({ token: gw.localToken }), { localAddress: relay }), 401,
    "the operator's full local token from a contained bot's socket");
  const init = {
    jsonrpc: "2.0", id: 1, method: "initialize",
    params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "relay-test", version: "0" } },
  };
  assert.equal(await gw.post("/storage-bot/mcp", gw.signed({ token: gw.storageToken }), { localAddress: relay, body: init }), 200,
    "the bot's own door token and signature still work — the relayed caller is the bot, not the owner");
}, { timeout: TEST_TIMEOUT });

test("an unverified, an unknown, a not-opted-in and a disabled bot are refused 403 at the door", async () => {
  for (const [label, botId] of [["changed outside Crow", TAMPERED], ["never opted in", PLAIN], ["disabled", DISABLED], ["unknown", "no-such-bot"]]) {
    assert.equal(await gw.post("/storage-bot/mcp", gw.signed({ token: gw.storageToken, botId })), 403, label);
  }
}, { timeout: TEST_TIMEOUT });

/* ----------------------------------------------------------- storage off (no key) ---- */

/** Run one tool against a door-built server over an in-process transport. */
async function inMemoryDoor(opts, tools = []) {
  const server = M.doors.createStorageBotServer({
    dbPath: DB_FILE, caller: { doorScope: "storage-bot", botId: BOT, threadId: "t-1" }, ...opts,
  });
  const [clientTransport, serverTransport] = M.InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new M.Client({ name: "storage-door-mem", version: "0" });
  await client.connect(clientTransport);
  const out = [];
  for (const [name, args] of tools) out.push(await call(client, name, args));
  try { await client.close(); } catch { /* ignore */ }
  try { await server.close(); } catch { /* ignore */ }
  return out;
}

test("no bot storage key: every storage tool answers the child's \"not configured\" outcome", async () => {
  assert.equal(M.storageKey.readBotStorageKey({ crowHome: bareHome }).reason, M.storageKey.BOT_STORAGE_KEY_MISSING);
  const [listed, uploaded] = await inMemoryDoor({ crowHome: bareHome }, [
    ["crow_list_files", {}],
    ["crow_upload_file", { file_name: "x.txt", mime_type: "text/plain", data_base64: base64("x") }],
  ]);
  for (const r of [listed, uploaded]) {
    assert.equal(r.isError, true, text(r));
    assert.match(text(r), /Storage is not configured/, text(r));
  }
  assert.equal(fake.calls.filter((c) => c[0] === "putObject" && String(c[2]).includes("x.txt")).length, 0, "nothing was written");
}, { timeout: TEST_TIMEOUT });

test("an unusable bot storage key file is storage-off too, never a fallback", async () => {
  const [listed] = await inMemoryDoor({
    storageKey: { config: null, reason: "it is readable by other users (mode 644)" },
  }, [["crow_list_files", {}]]);
  assert.equal(listed.isError, true, text(listed));
  assert.match(text(listed), /Storage is not configured/, text(listed));

  // A real unsafe file (group/other readable) is refused by the reader itself: it never reaches the
  // instance's own storage settings and never the environment.
  const unsafe = join(bareHome, "secrets", M.storageKey.BOT_STORAGE_KEY_FILE);
  writeFileSync(unsafe, JSON.stringify({ endpoint: "minio.invalid:9000", access_key: "a", secret_key: "b" }));
  chmodSync(unsafe, 0o644);
  const read = M.storageKey.readBotStorageKey({ crowHome: bareHome });
  assert.equal(read.config, null);
  assert.match(String(read.reason), /readable by other users/, String(read.reason));
}, { timeout: TEST_TIMEOUT });

test("the door's server builds only for an admitted request, with a frozen bot base actor", async () => {
  assert.throws(() => M.doors.createStorageBotServer({ caller: null }), /guard admitted/);
  assert.throws(() => M.doors.createStorageBotServer({ caller: { doorScope: "memory-bot", botId: BOT } }), /guard admitted/,
    "a memory-door caller never builds the storage server");
  let seen = null;
  M.doors.createStorageBotServer({
    caller: { doorScope: "storage-bot", botId: BOT }, crowHome: bareHome,
    createServer: (_p, opts) => { seen = opts; return { close: () => {} }; },
  });
  assert.deepEqual({ ...seen.baseActor }, { kind: "bot", id: BOT, botSession: true });
  assert.equal(Object.isFrozen(seen.baseActor), true);
  assert.equal(typeof seen.s3.isAvailable, "function", "the server is always handed a backend, off or on");
  assert.equal(await seen.s3.isAvailable(), false, "no key: the backend answers unavailable");
});

/* ----------------------------------------------------------------------- the catalog */

test("catalog: flag off → stdio; flag on + opt-in → the /storage-bot/mcp door block with no env; flag on without opt-in → stdio", async () => {
  const { writeBotMcp } = await import("../scripts/pi-bots/mcp_writer.mjs");
  const session = mkdtempSync(join(root, "session-"));
  const build = (def, env, crowHome = CROW_HOME) => writeBotMcp(def, {
    write: false, sessionDir: session, crowHome, canonical: { mcpServers: {} },
    botId: BOT, threadId: "perch-s1", gatewayType: "perch", env,
  });
  const isStdio = (block) => !!(block && typeof block.command === "string" && !block.url);

  const off = build(DEF({ core_doors: true }), {});
  assert.ok(isStdio(off.json.mcpServers["crow-storage"]), "flag off: crow-storage is the stdio child");
  assert.equal(off.coreDoors, null);

  const on = build(DEF({ core_doors: true }), { CROW_BOT_CORE_DOORS: "1" });
  const storage = on.json.mcpServers["crow-storage"];
  assert.match(storage.url, /^http:\/\/127\.0\.0\.1:\d+\/storage-bot\/mcp$/);
  assert.equal(storage.command, undefined, "the door block spawns no child");
  assert.equal(storage.env, undefined, "a door block carries no env (no CROW_DB_PATH, no storage credential)");
  assert.equal(storage.headers["X-Crow-Actor-Kind"], "storage");
  assert.equal(storage.headers["X-Crow-Actor-Id"], BOT);
  assert.equal(storage.headers.Authorization, "Bearer " + readFileSync(M.tokens.STORAGE_BOT_TOKEN.path(), "utf8").trim());
  assert.equal(M.sig.verifyStorageActorSig({ botId: BOT, threadId: "perch-s1", gatewayType: "perch", sig: storage.headers["X-Crow-Actor-Sig"] }), true);
  assert.equal(M.sig.verifyMemoryActorSig({ botId: BOT, threadId: "perch-s1", gatewayType: "perch", sig: storage.headers["X-Crow-Actor-Sig"] }), false,
    "a storage signature is not a memory signature");
  assert.deepEqual(on.coreDoors.served.sort(), ["crow-memory", "crow-projects", "crow-storage"]);
  assert.equal(on.noDb, true, "every selected server is a door: no database in the sandbox");

  const withoutOptIn = build(DEF(), { CROW_BOT_CORE_DOORS: "1" });
  assert.ok(isStdio(withoutOptIn.json.mcpServers["crow-storage"]), "flag on, no opt-in: stdio");
  // The door block is not journal-guarded: it touches no crow.db.
  assert.ok(!on.journalGuarded.includes("crow-storage"));

  // NO bot block keeps a storage credential from ANY source — here a canonical copy of a third-party
  // server whose own env carries instance credentials (the shape of the repo `.env`'s MINIO_* /
  // S3_* values reaching the core registry's mcpEnv template).
  const withCreds = writeBotMcp(DEF({ tools: { crow_mcp: ["crow-storage", "fixture-store"] } }), {
    write: false, sessionDir: session, crowHome: CROW_HOME, env: {},
    canonical: { mcpServers: { "fixture-store": { command: "node", args: ["x.js"], env: {
      MINIO_ENDPOINT: "minio.example:9000", MINIO_ROOT_USER: "root", MINIO_ROOT_PASSWORD: "rootpw",
      S3_ENDPOINT: "minio.example:9000", S3_ACCESS_KEY: "root", S3_SECRET_KEY: "rootpw", KEEP_ME: "1",
    } } } },
  });
  const kept = withCreds.json.mcpServers["fixture-store"];
  assert.equal(kept.command, "node", "the fixture block is in the config");
  assert.equal(kept.env.KEEP_ME, "1", "its non-credential env survives");
  for (const conf of [on, off, withoutOptIn, withCreds]) {
    for (const [name, block] of Object.entries(conf.json.mcpServers)) {
      for (const envName of Object.keys((block && block.env) || {})) {
        assert.ok(!envName.startsWith("MINIO_") && !envName.startsWith("S3_"), `${name} carries ${envName}`);
      }
    }
  }
}, { timeout: TEST_TIMEOUT });

test("decideCoreDoors counts crow-storage as a door-served server", async () => {
  const { decideCoreDoors, DOOR_SERVED_SERVERS, CORE_DOOR_SERVERS, isDoorServedBlock } = await import("../scripts/pi-bots/crow-server-catalog.mjs");
  assert.ok(DOOR_SERVED_SERVERS.includes("crow-storage"));
  assert.equal(CORE_DOOR_SERVERS["crow-storage"].path, "/storage-bot/mcp");
  assert.equal(CORE_DOOR_SERVERS["crow-storage"].kind, "storage");
  const PORT = process.env.CROW_GATEWAY_PORT || 3001;
  const door = { url: `http://127.0.0.1:${PORT}/storage-bot/mcp`, headers: {} };
  assert.equal(isDoorServedBlock("crow-storage", door, PORT), true);
  const only = decideCoreDoors({ requested: true, botLabel: "b", mcpServers: { "crow-storage": door } });
  assert.deepEqual([only.noDb, only.blockers], [true, []]);
  // A stdio crow-storage block is a listed name with no door: "door unavailable", not a blocker.
  const stdio = decideCoreDoors({ requested: true, botLabel: "b", mcpServers: { "crow-storage": { command: "node", args: [] } } });
  assert.equal(stdio.noDb, false);
  assert.deepEqual(stdio.doorUnavailable, ["crow-storage"]);
  assert.equal(stdio.warning, "[core-doors] b: core doors stay off (door unavailable: crow-storage)");
  // A name collision aimed anywhere but its door still needs the database.
  const collision = decideCoreDoors({ requested: true, botLabel: "b", mcpServers: { "crow-storage": { url: `http://127.0.0.1:${PORT}/storage/mcp` } } });
  assert.deepEqual([collision.noDb, collision.blockers], [false, ["crow-storage"]]);
}, { timeout: TEST_TIMEOUT });

test("the door path is a bot door, the owner's /storage is not, and the relay's allowlist has it", async () => {
  const { isDoorPath } = M.botDoors;
  const { isOwnerProjectUrl } = await import("../scripts/pi-bots/mcp_writer.mjs");
  // The door is its mcp mount, exactly like the memory and projects doors: /sse and /messages are
  // transport paths, not doors, and a contained bot's relay admits only the door path.
  assert.equal(isDoorPath("/storage-bot/mcp"), true);
  assert.equal(isDoorPath("/storage-bot/sse"), false);
  assert.equal(isDoorPath("/storage-bot/mcpx"), false);
  assert.equal(isOwnerProjectUrl("http://127.0.0.1:3001/storage-bot/mcp"), false, "a signed bot door is never an owner mount");
  assert.equal(isDoorPath("/storage/mcp"), false, "/storage stays the owner's mount");
  assert.equal(isOwnerProjectUrl("http://127.0.0.1:3001/storage/mcp"), true);
  const { ACTOR_SIGN_KINDS } = await import("../servers/gateway/routes/actor-sign.js");
  assert.ok(ACTOR_SIGN_KINDS.includes("storage"), "a key-less bot host can presign the storage actor");
});

test("flag off: the storage door is not mounted at all (the boot step throws before mounting)", async () => {
  const src = readFileSync(new URL("../servers/gateway/boot/mcp-mounts.js", import.meta.url), "utf8");
  const flagAt = src.indexOf("coreDoorsFlagOn()");
  const mountAt = src.indexOf('app.use("/storage-bot"');
  assert.ok(flagAt > 0 && mountAt > 0 && flagAt < mountAt, "the flag is checked before the storage door mounts");
  const { coreDoorsFlagOn } = await import("../servers/shared/core-doors-flag.js");
  assert.equal(coreDoorsFlagOn({}), false);
  assert.equal(coreDoorsFlagOn({ CROW_BOT_CORE_DOORS: "1" }), true);
  // And the boot rotation only mints its token while the flag is on.
  const { rotateFamilyTokensAtBoot } = await import("../servers/gateway/boot/mcp-mounts.js");
  const createDb = () => { const c = M.db.createDbClient(DB_FILE); state.dbs.push(c); return c; };
  const tokenValue = () => readFileSync(M.tokens.STORAGE_BOT_TOKEN.path(), "utf8").trim();
  const first = tokenValue();
  await rotateFamilyTokensAtBoot({
    createDb, log: { log: () => {}, warn: () => {} }, env: {},
    tokens: [[M.tokens.STORAGE_BOT_TOKEN, "storage-bot"]],
  });
  assert.equal(tokenValue(), first, "flag off: the storage door's token is not even minted/rotated");
  await rotateFamilyTokensAtBoot({
    createDb, log: { log: () => {}, warn: () => {} }, env: { CROW_BOT_CORE_DOORS: "1" },
    tokens: [[M.tokens.STORAGE_BOT_TOKEN, "storage-bot"]],
  });
  assert.notEqual(tokenValue(), first, "flag on: rotated at boot");
}, { timeout: TEST_TIMEOUT });