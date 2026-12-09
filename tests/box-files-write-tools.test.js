/**
 * Box files, phase 2a: the four WRITE tools at `/box-files/mcp`
 * (`servers/gateway/box-files/mcp.js`), and the rule that shapes them —
 * **a write tool never writes to Box**.
 *
 * `box_upload`, `box_new_version`, `box_create_folder` and `box_copy` only STAGE a request: the bytes
 * go into a gateway-only pending record (`pending-store.js`) sealed under the token-mac key, and the
 * owner approves it on `/dashboard/box-files/pending`. So the fake Box in this file records every
 * call and there must not be one; and the text handed back to the AI must never claim the write
 * happened (`saved` / `done`), only that it is waiting for the owner.
 *
 * The four tools are published only when the caller asks for them (`writeTools: true`), which is what
 * boot passes: the phase-1 read door's published surface is a pinned list, so a mount that does not
 * ask keeps exactly its three read tools.
 *
 * Harness: a scratch CROW_HOME with the token-mac key, a stand-in local-token middleware (this file
 * needs no crow.db), the real guard, the real mount and a real MCP client.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmScratch } from "./helpers/safe-rm.js";

const root = mkdtempSync(join(tmpdir(), "box-files-write-tools-"));
after(() => rmScratch(root));

const { default: express } = await import("express");
const M = {
  box: await import("../servers/gateway/box-files/mcp.js"),
  client: await import("../servers/gateway/box-files/client.js"),
  store: await import("../servers/gateway/box-files/pending-store.js"),
  seen: await import("../servers/gateway/box-files/seen.js"),
  secrets: await import("../servers/gateway/box-files/secrets.js"),
  tokens: await import("../servers/shared/token-mac.js"),
  mcp: await import("../servers/gateway/routes/mcp.js"),
  sessions: await import("../servers/gateway/session-manager.js"),
  Client: (await import("@modelcontextprotocol/sdk/client/index.js")).Client,
  Transport: (await import("@modelcontextprotocol/sdk/client/streamableHttp.js")).StreamableHTTPClientTransport,
};
const BOX_TEST_API = "https://api.box.test/2.0";

const RELAY_SOURCE_V4 = "127.0.77.1";
const REVIEW_URL_RE = /^\/dashboard\/box-files\/pending\/[0-9a-f]{32}$/;
const servers = [];
const sessions = [];
let n = 0;

after(async () => {
  for (const session of sessions) {
    try { await session.transport?.terminateSession?.(); } catch { /* gone */ }
    try { await session.client?.close(); } catch { /* closed */ }
  }
  for (const server of servers) {
    await new Promise((resolve) => {
      try { server.closeAllConnections?.(); } catch { /* never listened */ }
      try { server.close(resolve); } catch { resolve(); }
    });
  }
});

/** A fresh Crow home (secrets/ 0700) with the key the pending seal is minted under. */
function makeHome() {
  const home = join(root, `h${(n += 1)}`);
  mkdirSync(join(home, "secrets"), { recursive: true, mode: 0o700 });
  M.tokens.ensureKey({ allowCreate: true, crowHome: home, mirrorConverted: false, h1ValuesExist: false });
  return home;
}

/**
 * A fake Box that records every call, in the shape the real API answers: a file's `file_version`
 * carries ONLY `id`, `type` and `sha1`, while `version_number` and `etag` are TOP-LEVEL file fields
 * that appear only when the request asks for them. Nothing here may happen at all: a write tool only
 * STAGES, and staging never touches Box (not even to read a version).
 */
function fakeBox({ fileVersionId = "fv-live", name = "Contract.docx", content = "old content" } = {}) {
  const calls = [];
  const bytes = Buffer.from(content);
  const sha1 = createHash("sha1").update(bytes).digest("hex");
  const file = {
    id: "900", type: "file", name, size: bytes.length, sha1, version_number: 2, etag: "etag-900-2",
    file_version: { id: fileVersionId, type: "file_version", sha1 },
    modified_by: { id: "7", name: "Jordan" }, parent: { id: "500", type: "folder" },
  };
  const project = (fields) => {
    if (!fields) return JSON.parse(JSON.stringify(file));
    const out = { id: file.id, type: file.type };
    for (const field of fields.split(",").map((f) => f.trim()).filter(Boolean)) {
      if (field === "file_version") {
        out.file_version = { id: file.file_version.id, type: "file_version", sha1: file.file_version.sha1 };
      } else if (Object.hasOwn(file, field)) {
        out[field] = file[field];
      }
    }
    return out;
  };
  const impl = async (url, init = {}) => {
    const call = { url: String(url), init, method: String(init.method || "GET").toUpperCase() };
    calls.push(call);
    const u = new URL(String(url));
    const meta = /^\/2\.0\/files\/([0-9]+)$/.exec(u.pathname);
    if (meta && call.method === "GET" && meta[1] === "900") {
      return new Response(JSON.stringify(project(u.searchParams.get("fields"))), {
        status: 200, headers: { "content-type": "application/json" },
      });
    }
    if (/^\/2\.0\/files\/900\/content$/.test(u.pathname) && call.method === "GET") {
      return new Response(bytes, { status: 200, headers: { "content-type": "application/octet-stream" } });
    }
    return new Response(JSON.stringify({}), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { impl, calls, file, bytes };
}

/**
 * One listening gateway stand-in: a stand-in local-token middleware (no crow.db needed), then the
 * real guard and the real mount, wired the way boot wires them.
 */
async function startWorld({
  home, writeTools = true, maxUploadBytes, notify = async () => {}, box = fakeBox(),
} = {}) {
  const app = express();
  app.use(express.json());
  // The local-token middleware's verdict, without crow.db: "Bearer owner-token" is the owner's own
  // UNSCOPED local token; "Bearer board-token" is a path-scoped door token; anything else is not a
  // local token at all (the OAuth fallback would have refused it).
  app.use((req, _res, next) => {
    const m = /^Bearer (.+)$/.exec(String(req.headers.authorization || ""));
    if (m && m[1] === "owner-token") req.localTokenAuth = { token: "local-mcp" };
    else if (m && m[1] === "board-token") req.localTokenAuth = { token: "local-mcp", scope: "board" };
    next();
  });
  const sessionManager = new M.sessions.SessionManager();
  // A connected Box credential, so a client that DID try to reach Box would really get there.
  await M.secrets.writeBoxFilesSecrets({
    crowHome: home,
    secrets: {
      clientId: "client-1", clientSecret: "secret-1", accessToken: "access-1", refreshToken: "refresh-1",
      expiresAt: Date.now() + 3_600_000, account: { id: "42", name: "alex" },
    },
  });
  const client = M.client.createBoxFilesClient({
    crowHome: home, fetchImpl: box.impl, notify, endpoints: { apiBaseUrl: BOX_TEST_API },
  });
  app.use("/box-files", M.box.boxFilesMountAuth());
  M.mcp.mountMcpServer(
    app,
    "/box-files",
    () => M.box.createBoxFilesServer({
      client, crowHome: home, writeTools, notify, ...(maxUploadBytes ? { maxUploadBytes } : {}),
    }),
    sessionManager,
    null,
    async () => true,
  );
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  servers.push(server);
  const port = server.address().port;

  const connect = async (headers) => {
    const transport = new M.Transport(new URL(`http://127.0.0.1:${port}/box-files/mcp`), { requestInit: { headers } });
    const client2 = new M.Client({ name: "box-files-write-test", version: "0" });
    try {
      await client2.connect(transport);
    } catch (err) {
      try { await client2.close(); } catch { /* ignore */ }
      throw err;
    }
    sessions.push({ client: client2, transport });
    return client2;
  };

  const post = (headers, { localAddress } = {}) => new Promise((resolve, reject) => {
    const data = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const req = http.request({
      host: "127.0.0.1", port, path: "/box-files/mcp", method: "POST", agent: false,
      ...(localAddress ? { localAddress } : {}),
      headers: {
        "content-type": "application/json", accept: "application/json, text/event-stream",
        "content-length": Buffer.byteLength(data), ...headers,
      },
    }, (res) => { res.resume(); res.on("end", () => resolve(res.statusCode)); });
    req.on("error", reject);
    req.end(data);
  });

  return { app, server, port, connect, post, box, home, sessionManager };
}

const OWNER = () => ({ Authorization: "Bearer owner-token" });
const text = (result) => (result.content || []).map((c) => c.text).join("\n");

/** Stage one call and hand back the parsed JSON body a tool answered with. */
async function stage(client, name, args) {
  const result = await client.callTool({ name, arguments: args });
  const raw = text(result);
  let json = null;
  try { json = JSON.parse(raw); } catch { json = null; }
  return { result, raw, json };
}

/* ------------------------------------------------------------------ the surface */

test("the four write tools are published only when the caller asks for them", async () => {
  const home = makeHome();
  const plain = await startWorld({ home, writeTools: false });
  const readOnly = await plain.connect(OWNER());
  const { tools: readTools } = await readOnly.listTools();
  assert.deepEqual(readTools.map((t) => t.name).sort(), ["box_download", "box_list", "box_search"]);

  const world = await startWorld({ home });
  const client = await world.connect(OWNER());
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name).sort();
  for (const name of M.box.BOX_FILES_WRITE_TOOL_NAMES) assert.ok(names.includes(name), `published: ${name}`);
  assert.deepEqual(names, ["box_copy", "box_create_folder", "box_download", "box_list", "box_new_version", "box_search", "box_upload"]);
});

/* ------------------------------------------------------------------- staging only */

test("every write tool only STAGES: no write ever reaches Box", async () => {
  const home = makeHome();
  const world = await startWorld({ home });
  const client = await world.connect(OWNER());
  const calls = [
    ["box_upload", { parent_id: "500", name: "note.txt", content_base64: Buffer.from("hello\n").toString("base64") }, "upload"],
    ["box_new_version", { file_id: "900", content_base64: Buffer.from("v2\n").toString("base64") }, "new_version"],
    ["box_create_folder", { parent_id: "500", name: "Clients" }, "create_folder"],
    ["box_copy", { file_id: "900", parent_id: "500", name: "Copy.docx" }, "copy"],
  ];
  for (const [name, args, op] of calls) {
    const { result, json } = await stage(client, name, args);
    assert.equal(result.isError, undefined, `${name}: ${text(result)}`);
    assert.ok(json, `${name} answers JSON: ${text(result)}`);
    assert.equal(json.staged, true, name);
    assert.match(json.id, /^[0-9a-f]{32}$/, name);
    assert.match(json.review_url, REVIEW_URL_RE, name);
    // The record really exists, sealed, with the bytes the caller handed over.
    const read = M.store.readPendingWrite({ crowHome: home, id: json.id });
    assert.equal(read.ok, true, `${name}: ${read.reason}`);
    assert.equal(read.record.op, op, name);
  }
  const writes = world.box.calls.filter((call) => call.method !== "GET");
  assert.deepEqual(writes, [], "no write request reached Box from a write tool");
  // And no READ either: staging is local-only — a new version is sealed against the seen ledger, never
  // against Box's current version, so a file Crow never downloaded stages as an unrecorded change.
  assert.deepEqual(world.box.calls, [], "staging never touches Box");
});

/* ------------------------------------------- round 2: the download records it */

test("box_download records the file's CURRENT file_version.id in the seen ledger", async () => {
  const home = makeHome();
  const world = await startWorld({ home, box: fakeBox({ fileVersionId: "fv-current" }) });
  const client = await world.connect(OWNER());

  const { result, json } = await stage(client, "box_download", { file_id: "900" });
  assert.equal(result.isError, undefined, text(result));
  assert.equal(Buffer.from(json.content_base64, "base64").toString(), "old content");

  const metaCall = world.box.calls.find((call) => /\/2\.0\/files\/900$/.test(new URL(call.url).pathname));
  assert.ok(metaCall, "the file's metadata was read");
  assert.match(String(new URL(metaCall.url).searchParams.get("fields")), /file_version/);
  const ledger = M.seen.readSeenVersions({ crowHome: home });
  assert.equal(ledger.ok, true, "the ledger could not be read");
  assert.equal(ledger.files["900"].versionId, "fv-current", "the version Crow last SAW is recorded");
});

// UPDATED in round 4: a file Crow never downloaded no longer seals Box's current version id. Staging
// seals NULL and reads nothing, so the approval card warns and only "Replace anyway" can write.
test("a new version staged with no prior download seals NO version id, and Box is never read", async () => {
  const home = makeHome();
  const world = await startWorld({ home, box: fakeBox({ fileVersionId: "fv-live" }) });
  const client = await world.connect(OWNER());
  assert.deepEqual(M.seen.readSeenVersions({ crowHome: home }).files, {}, "nothing was downloaded yet");

  const { json } = await stage(client, "box_new_version", {
    file_id: "900", content_base64: Buffer.from("v2\n").toString("base64"),
  });
  assert.equal(json.staged, true, JSON.stringify(json));
  const record = M.store.readPendingRecord({ crowHome: home, id: json.id }).record;
  assert.equal(record.target.expected_version_id, null, "a file Crow never saw seals nothing, so the card warns");
  assert.deepEqual(world.box.calls, [], "staging read nothing from Box");
});

/* ---------------------------------------------------------------------- refusals */

test("the root folder is refused by every tool that could write to it", async () => {
  const home = makeHome();
  const world = await startWorld({ home });
  const client = await world.connect(OWNER());
  const calls = [
    ["box_upload", { parent_id: "0", name: "note.txt", content_base64: Buffer.from("x").toString("base64") }],
    ["box_create_folder", { parent_id: "0", name: "Clients" }],
    ["box_copy", { file_id: "900", parent_id: "0" }],
    ["box_new_version", { file_id: "0", content_base64: Buffer.from("x").toString("base64") }],
  ];
  for (const [name, args] of calls) {
    const { result, raw } = await stage(client, name, args);
    assert.equal(result.isError, true, `${name} must refuse the root folder: ${raw}`);
    assert.match(raw, /root folder/i, name);
  }
  assert.equal(M.store.listPendingRecords({ crowHome: home }).records.length, 0, "nothing was staged");
  assert.deepEqual(world.box.calls.filter((call) => String(call.init?.method || "GET").toUpperCase() !== "GET"), []);
});

test("content that is not base64, or is too large, stages nothing", async () => {
  const home = makeHome();
  const world = await startWorld({ home, maxUploadBytes: 32 });
  const client = await world.connect(OWNER());
  const bad = await stage(client, "box_upload", { parent_id: "500", name: "note.txt", content_base64: "not base64 !!" });
  assert.equal(bad.result.isError, true);
  assert.match(bad.raw, /base64/i);

  const big = await stage(client, "box_upload", {
    parent_id: "500", name: "big.bin", content_base64: Buffer.alloc(64, 7).toString("base64"),
  });
  assert.equal(big.result.isError, true);
  assert.match(big.raw, /too large/i);
  assert.equal(M.store.listPendingRecords({ crowHome: home }).records.length, 0);
});

test("the caps refuse the next request with one fixed sentence", async () => {
  const home = makeHome();
  const world = await startWorld({ home });
  const client = await world.connect(OWNER());
  for (let i = 0; i < M.store.BOX_PENDING_MAX_OPEN; i += 1) {
    const staged = await stage(client, "box_create_folder", { parent_id: "500", name: `F${i}` });
    assert.equal(staged.json.staged, true, `#${i}`);
  }
  const over = await stage(client, "box_create_folder", { parent_id: "500", name: "One too many" });
  assert.equal(over.result.isError, true);
  assert.equal(over.json.error, "caps");
  assert.equal(M.store.listPendingRecords({ crowHome: home }).records.length, M.store.BOX_PENDING_MAX_OPEN);
});

/* ------------------------------------------------------------------- the words */

test("the tool text tells the AI the owner must approve, and never says saved or done", async () => {
  const home = makeHome();
  const world = await startWorld({ home });
  const client = await world.connect(OWNER());
  const { json, raw } = await stage(client, "box_upload", {
    parent_id: "500", name: "note.txt", content_base64: Buffer.from("hello\n").toString("base64"),
  });
  assert.equal(json.staged, true);
  assert.ok(json.message.includes(json.review_url), `the review URL is in the sentence: ${raw}`);
  assert.match(json.message, /owner/i, `the owner must approve: ${raw}`);
  assert.equal(/\bsaved\b/i.test(raw), false, `never "saved": ${raw}`);
  assert.equal(/\bdone\b/i.test(raw), false, `never "done": ${raw}`);
});

test("staging rings a bell for the grouped list page", async () => {
  const home = makeHome();
  const bells = [];
  const world = await startWorld({ home, notify: async (item) => { bells.push(item); } });
  const client = await world.connect(OWNER());
  await stage(client, "box_create_folder", { parent_id: "500", name: "Clients" });
  assert.equal(bells.length, 1);
  assert.equal(bells[0].groupKey, "box-files:pending");
  assert.equal(bells[0].actionUrl, "/dashboard/box-files/pending");
  assert.equal(bells[0].op, "create_folder");

  // Staging the SAME request again rings nothing new.
  await stage(client, "box_create_folder", { parent_id: "500", name: "Clients" });
  assert.equal(bells.length, 1);
});

/* --------------------------------------------------------------------- the guard */

test("the guard still refuses OAuth, a relayed socket and a scoped caller", async () => {
  const home = makeHome();
  const world = await startWorld({ home });
  assert.equal(await world.post({}), 401, "no bearer");
  assert.equal(await world.post({ Authorization: "Bearer an-oauth-access-token" }), 401, "OAuth bearer");
  assert.equal(await world.post({ Authorization: "Bearer board-token" }), 401, "path-scoped door token");
  assert.equal(await world.post(OWNER(), { localAddress: RELAY_SOURCE_V4 }), 401, "relayed socket");

  const guard = M.box.boxFilesMountAuth();
  const answers = [];
  const res = { status(code) { answers.push(code); return this; }, json(body) { answers.push(body); return this; } };
  let nexted = false;
  guard({ headers: {}, socket: {}, localTokenAuth: { token: "local-mcp", scope: "board" } }, res, () => { nexted = true; });
  assert.equal(nexted, false);
  assert.equal(answers[0], 401);
});

test("a staged write is idempotent: the same request twice is one id, and the review page exists", async () => {
  const home = makeHome();
  const world = await startWorld({ home });
  const client = await world.connect(OWNER());
  const args = { parent_id: "500", name: "note.txt", content_base64: Buffer.from("hello\n").toString("base64") };
  const first = (await stage(client, "box_upload", args)).json;
  const second = (await stage(client, "box_upload", args)).json;
  assert.equal(second.id, first.id);
  assert.equal(second.review_url, first.review_url);
  assert.equal(M.store.listPendingRecords({ crowHome: home }).records.length, 1);
});