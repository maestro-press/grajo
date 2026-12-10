/**
 * Box phase 3, part 3: a bot's FOLDER SCOPE, judged from Box's own answers, in every tool.
 *
 * A granted bot may reach exactly the folders the owner picked, and everything inside them. The rule
 * is strict and by ID (Rev 1):
 *
 *   - an item is in scope when an allowed folder id is in its `path_collection`, or it IS an allowed
 *     folder (its own id), or its `parent.id` is one;
 *   - a TRUNCATED `path_collection` (`total_count` ≠ the entries it carries), a trashed item and any
 *     shared-link argument are refused (the `BoxApi` header is never sent for a bot);
 *   - a task id or a version id resolves to its file first, and THAT is judged;
 *   - a listing or a search is a scope decision for EVERY entry it returns (Rev 1.1): each child is
 *     judged on its own by the same rule before it is returned — nothing passes because the folder
 *     that was asked for was allowed;
 *   - with no folders picked, every call is refused with the fixed sentence;
 *   - the scope is re-read from the verified definition on every call, so a grant the owner narrows
 *     applies to the very next one;
 *   - a read that cannot be judged fails closed.
 */
import { test as nodeTest, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmScratch } from "./helpers/safe-rm.js";

const root = mkdtempSync(join(tmpdir(), "box-bot-scope-"));
after(() => rmScratch(root));

/** Every test carries a timeout: a door that never answers fails here instead of hanging the suite. */
const test = (name, fn) => nodeTest(name, { timeout: 30_000 }, fn);

const FOLDERS = ["4242"];
const NO_FOLDERS_TEXT = "The owner has not picked any Box folders for this bot.";

const servers = [];
const sessions = [];
let n = 0;
after(async () => {
  for (const s of sessions) {
    try { await s.transport?.terminateSession?.(); } catch { /* gone */ }
    try { await s.client?.close(); } catch { /* closed */ }
  }
  for (const server of servers) {
    await new Promise((resolve) => {
      try { server.closeAllConnections?.(); } catch { /* never listened */ }
      try { server.close(resolve); } catch { resolve(); }
    });
  }
});

const SERVERS_TEARDOWN = 20_000;

test("an id is a Box id or it is nothing", async () => {
  const S = await import("../servers/gateway/box-files/scope.js");
  assert.equal(S.boxIdOf("4242"), "4242");
  assert.equal(S.boxIdOf(4242), "4242");
  for (const bad of ["", "0", "007", "-1", "1e3", "42a", null, undefined, 1.5, Number.MAX_SAFE_INTEGER + 2, " 42"]) {
    assert.equal(S.boxIdOf(bad), "", JSON.stringify(bad));
  }
});

test("the allowed folder, its descendants and its own id are in scope; everything else is not", async () => {
  const S = await import("../servers/gateway/box-files/scope.js");
  const path = (...ids) => ({ entries: ids.map((id) => ({ id, type: "folder", name: `f${id}` })), total_count: ids.length });
  // A file whose parent chain reaches the picked folder.
  assert.equal(S.judgeItemInScope({ folders: FOLDERS, item: { id: "900", type: "file", parent: { id: "500" }, path_collection: path("500", "4242", "0") } }).ok, true);
  // The picked folder itself.
  assert.equal(S.judgeItemInScope({ folders: FOLDERS, item: { id: "4242", type: "folder", path_collection: path("0") } }).ok, true);
  // A folder directly inside it (a child's own parent is the picked folder).
  assert.equal(S.judgeItemInScope({ folders: FOLDERS, item: { id: "500", type: "folder", parent: { id: "4242" }, path_collection: path("4242", "0") } }).ok, true);
  // Somebody else's file.
  assert.equal(S.judgeItemInScope({ folders: FOLDERS, item: { id: "901", type: "file", parent: { id: "600" }, path_collection: path("600", "0") } }).ok, false);
  // No ancestry at all is not "probably fine": it is refused.
  assert.equal(S.judgeItemInScope({ folders: FOLDERS, item: { id: "902", type: "file" } }).ok, false);
  // A file whose own id happens to be a folder id is not the folder.
  assert.equal(S.judgeItemInScope({ folders: FOLDERS, item: { id: "4242", type: "file", parent: { id: "600" }, path_collection: path("600") } }).ok, false);
});

test("a truncated path, a trashed item and a shared link are refusals", async () => {
  const S = await import("../servers/gateway/box-files/scope.js");
  const truncated = { entries: [{ id: "4242", type: "folder" }], total_count: 7 };
  assert.equal(S.judgeItemInScope({ folders: FOLDERS, item: { id: "900", type: "file", path_collection: truncated } }).ok, false);
  assert.equal(S.judgeItemInScope({ folders: FOLDERS, item: { id: "900", type: "file", item_status: "trashed", parent: { id: "4242" } } }).code, "trashed");
  assert.equal(S.judgeItemInScope({ folders: FOLDERS, item: { id: "900", type: "file", trashed: true, parent: { id: "4242" } } }).code, "trashed");
  assert.equal(S.judgeItemInScope({ folders: FOLDERS, item: { id: "900", type: "file", parent: { id: "4242" } }, sharedLink: "https://app.box.com/s/x" }).code, "shared_link");
  // The fields a bot's reads ask for include what the rule needs.
  assert.match(S.BOT_ITEM_FIELDS, /path_collection/);
  assert.match(S.BOT_ITEM_FIELDS, /item_status/);
});

test("a listing and a search judge EVERY entry, not the folder that was asked for (Rev 1.1)", async () => {
  const S = await import("../servers/gateway/box-files/scope.js");
  const entries = [
    { id: "900", type: "file", name: "in" },
    { id: "901", type: "file", name: "trashed", item_status: "trashed" },
    { id: "902", type: "file", name: "elsewhere", path_collection: { entries: [{ id: "999" }], total_count: 1 } },
    { id: "903", type: "folder", name: "sub" },
    { id: "nope", type: "file", name: "junk" },
  ];
  const kept = S.judgeListingEntries({ folders: FOLDERS, parentId: "4242", entries });
  assert.deepEqual(kept.map((entry) => entry.id), ["900", "903"], "a child of an allowed folder is in scope; anything it claims otherwise is not");
  // A search hit carries its own ancestry, and is judged by it.
  const hits = S.judgeSearchHits({
    folders: FOLDERS,
    entries: [
      { id: "900", type: "file", path_collection: { entries: [{ id: "4242" }], total_count: 1 } },
      { id: "901", type: "file", path_collection: { entries: [{ id: "777" }], total_count: 1 } },
      { id: "902", type: "file" },
    ],
  });
  assert.deepEqual(hits.map((entry) => entry.id), ["900"]);
  // The search itself is restricted to the granted folders.
  assert.equal(S.searchScopeParam(FOLDERS), "4242");
});

/* ------------------------------------------------------------------- in the tools */

const BOX_TEST_API = "https://api.box.test/2.0";
let M = null;
/** The modules this file needs, imported on first use (a missing module fails one test, never the file). */
async function mods() {
  if (M) return M;
  M = {
    express: (await import("express")).default,
    box: await import("../servers/gateway/box-files/mcp.js"),
    door: await import("../servers/gateway/box-files/bot-door.js"),
    client: await import("../servers/gateway/box-files/client.js"),
    secrets: await import("../servers/gateway/box-files/secrets.js"),
    tokens: await import("../servers/shared/token-mac.js"),
    sig: await import("../scripts/pi-bots/actor-sig.mjs"),
    mcp: await import("../servers/gateway/routes/mcp.js"),
    sessions: await import("../servers/gateway/session-manager.js"),
    Client: (await import("@modelcontextprotocol/sdk/client/index.js")).Client,
    Transport: (await import("@modelcontextprotocol/sdk/client/streamableHttp.js")).StreamableHTTPClientTransport,
  };
  return M;
}

function makeHome() {
  const home = join(root, `h${(n += 1)}`);
  mkdirSync(join(home, "secrets"), { recursive: true, mode: 0o700 });
  M.tokens.ensureKey({ allowCreate: true, crowHome: home, mirrorConverted: false, h1ValuesExist: false });
  return home;
}

const pathOf = (...ids) => ({ entries: ids.map((id) => ({ id: String(id), type: "folder", name: `f${id}` })), total_count: ids.length });
const FOLDER = (id, ...ancestors) => ({ id: String(id), type: "folder", name: `f${id}`, path_collection: pathOf(...ancestors) });
const FILE = (id, parent, ...ancestors) => ({
  id: String(id), type: "file", name: `file-${id}.txt`, size: 3, modified_at: "2026-01-01T00:00:00Z",
  parent: { id: String(parent), type: "folder" }, path_collection: pathOf(parent, ...ancestors),
});

/**
 * Box's MINI File object, exactly as `GET /tasks/{id}` answers its `item`: id, etag, name, sha1 and
 * file_version — and deliberately NO `parent` and NO `path_collection`.
 */
const MINI_FILE = (id, name) => ({
  type: "file", id: String(id), etag: "e1", name, sha1: "abc123",
  file_version: { id: `fv-${id}`, type: "file_version", sha1: "abc123" },
});

/** A fake Box with one allowed folder (4242) holding a file (900) and a subfolder (500). */
function fakeBox({ extraFiles = {}, contentBytes = 3, jsonBlob = null } = {}) {
  const calls = [];
  const folders = {
    4242: FOLDER(4242, 0),
    500: FOLDER(500, 4242, 0),
    777: FOLDER(777, 0),
  };
  const files = { 900: FILE(900, 4242, 0), 901: FILE(901, 777, 0), ...extraFiles };
  const items = {
    4242: [
      { id: "900", type: "file", name: "in.txt", size: contentBytes, modified_at: "2026-01-01T00:00:00Z" },
      { id: "500", type: "folder", name: "sub" },
      { id: "901", type: "file", name: "elsewhere.txt", path_collection: pathOf(777, 0) },
      { id: "902", type: "file", name: "gone.txt", item_status: "trashed" },
    ],
    500: [{ id: "903", type: "file", name: "deep.txt", size: 2 }],
    0: [{ id: "4242", type: "folder", name: "Finance" }, { id: "777", type: "folder", name: "Other" }],
    777: [{ id: "901", type: "file", name: "elsewhere.txt" }],
  };
  const impl = async (url, init = {}) => {
    const u = new URL(String(url));
    const call = { pathname: u.pathname, search: u.search, headers: init.headers || {}, method: String(init.method || "GET").toUpperCase() };
    calls.push(call);
    const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    if (jsonBlob && u.pathname === "/2.0/folders/4242/items") return json(jsonBlob);
    const list = /^\/2\.0\/folders\/([0-9]+)\/items$/.exec(u.pathname);
    if (list && call.method === "GET") return json({ entries: items[list[1]] || [], total_count: (items[list[1]] || []).length });
    const folder = /^\/2\.0\/folders\/([0-9]+)$/.exec(u.pathname);
    if (folder && call.method === "GET") {
      const found = folders[folder[1]];
      return found ? json(found) : new Response("{}", { status: 404 });
    }
    const file = /^\/2\.0\/files\/([0-9]+)$/.exec(u.pathname);
    if (file && call.method === "GET") {
      const found = files[file[1]];
      return found ? json(found) : new Response("{}", { status: 404 });
    }
    if (/^\/2\.0\/files\/[0-9]+\/content$/.test(u.pathname)) {
      return new Response(Buffer.alloc(contentBytes, "x"), { status: 200, headers: { "content-type": "application/octet-stream" } });
    }
    if (u.pathname === "/2.0/search") {
      return json({
        entries: [
          { id: "900", type: "file", name: "in.txt", path_collection: pathOf(4242, 0) },
          { id: "901", type: "file", name: "elsewhere.txt", path_collection: pathOf(777, 0) },
          { id: "904", type: "file", name: "unknown.txt" },
        ],
      });
    }
    // Box answers `GET /tasks/{id}` with `item` as a File MINI object: an id and a few digests, and
    // NEVER a parent or a path_collection. So a task's own answer cannot prove which folder its file
    // is in — the file itself has to be read and judged, like every other file-scoped tool.
    if (u.pathname === "/2.0/tasks/700") return json({ id: "700", item: MINI_FILE("901", "elsewhere.txt") });
    if (u.pathname === "/2.0/tasks/701") return json({ id: "701", item: MINI_FILE("900", "in.txt") });
    const assignments = /^\/2\.0\/tasks\/([0-9]+)\/assignments$/.exec(u.pathname);
    if (assignments && call.method === "GET") {
      return json({
        entries: [{
          id: `as-${assignments[1]}`,
          assigned_to: { id: "77", login: "sam@example.com", name: "Sam" },
          resolution_state: "incomplete",
          completed_at: null,
        }],
        total_count: 1,
      });
    }
    return new Response("{}", { status: 404 });
  };
  return { impl, calls };
}

/**
 * The real mount, wired the way boot wires it: the door's guard (with a stubbed token/actor/definition
 * read, which tests/box-files-bot-door.test.js owns) and the door's own server factory.
 */
async function startWorld({ folders = FOLDERS, box = fakeBox(), writeTools = true } = {}) {
  await mods();
  const express = M.express;
  const home = makeHome();
  await M.secrets.writeBoxFilesSecrets({
    crowHome: home,
    secrets: {
      clientId: "client-1", clientSecret: "secret-1", accessToken: "access-1", refreshToken: "refresh-1",
      expiresAt: Date.now() + 3_600_000, account: { id: "42", name: "alex" },
    },
  });
  const client = M.client.createBoxFilesClient({ crowHome: home, fetchImpl: box.impl, notify: async () => {}, endpoints: { apiBaseUrl: BOX_TEST_API } });
  // The VERIFIED definition the door re-reads on every call; a test can narrow it mid-run.
  const state = { folders: [...folders] };
  const readDef = async () => ({
    ok: true,
    def: { box_files: { grant: true, folders: state.folders } },
    row: { enabled: 1, project_id: 7 },
    reason: null,
  });

  const app = express();
  app.use(express.json());
  M.sig.initGatewayActorKey();
  const app2 = app;
  app2.use("/box-files-bot", M.door.boxFilesBotMountAuth({
    env: { CROW_BOT_BOX_FILES: "1" },
    validateToken: async (_req, token) => token === "door-token",
    verifyActor: ({ botId, threadId, gatewayType, sig }) => M.sig.verifyBoxFilesActorSig({ botId, threadId, gatewayType, sig }),
    readDef,
  }));
  const sessionManager = new M.sessions.SessionManager();
  M.mcp.mountMcpServer(app2, "/box-files-bot", () => M.door.createBoxFilesBotServer({
    client, crowHome: home, writeTools, readDef, createDb: () => ({ close() {} }), notify: async () => {},
  }), sessionManager, null, async () => true, { callerFor: M.door.boxFilesBotCaller });

  const server = await new Promise((resolve) => { const s = app2.listen(0, "127.0.0.1", () => resolve(s)); });
  servers.push(server);
  const port = server.address().port;
  const headers = {
    Authorization: "Bearer door-token",
    "x-crow-actor-kind": "box-files",
    "x-crow-actor-id": "keeper",
    "x-crow-actor-thread": "t1",
    "x-crow-actor-gateway": "gmail",
    "x-crow-actor-sig": M.sig.signBoxFilesActor({ botId: "keeper", threadId: "t1", gatewayType: "gmail" }),
  };
  const transport = new M.Transport(new URL(`http://127.0.0.1:${port}/box-files-bot/mcp`), { requestInit: { headers } });
  const mcpClient = new M.Client({ name: "box-bot-scope-test", version: "0" });
  await mcpClient.connect(transport);
  sessions.push({ client: mcpClient, transport });

  const call = async (name, args = {}) => {
    const result = await mcpClient.callTool({ name, arguments: args });
    const raw = (result.content || []).map((c) => c.text).join("\n");
    let json = null;
    try { json = JSON.parse(raw); } catch { json = null; }
    return { result, raw, json };
  };
  return { call, box, state, home, client };
}

test("a granted bot with no folders picked gets the one fixed sentence from every tool", async () => {
  const world = await startWorld({ folders: [] });
  for (const [name, args] of [
    ["box_list", { folder_id: "4242" }],
    ["box_search", { query: "x" }],
    ["box_download", { file_id: "900" }],
    ["box_upload", { parent_id: "4242", name: "a.txt", content_base64: Buffer.from("hi").toString("base64") }],
    ["box_file_tasks", { file_id: "900" }],
    ["box_comment", { file_id: "900", message: "hi" }],
  ]) {
    const answer = await world.call(name, args);
    assert.equal(answer.result.isError, true, name);
    assert.equal(answer.json.message, NO_FOLDERS_TEXT, name);
    assert.equal(answer.json.error, "no_folders", name);
  }
});

test("a listing judges every entry, and the folder it asked for must be in scope", async () => {
  const world = await startWorld();
  const inside = await world.call("box_list", { folder_id: "4242" });
  assert.equal(inside.json.folder_id, "4242");
  assert.deepEqual(inside.json.entries.map((e) => e.id), ["900", "500"], "trashed and out-of-scope children are never returned");

  const outside = await world.call("box_list", { folder_id: "777" });
  assert.equal(outside.result.isError, true);
  assert.equal(outside.json.error, "out_of_scope");

  const root = await world.call("box_list", {});
  assert.equal(root.result.isError, true, "the account root is not a folder the owner can pick");
  assert.equal(root.json.error, "out_of_scope");
});

test("search is restricted to the granted folders and each hit is judged on its own", async () => {
  const world = await startWorld();
  const answer = await world.call("box_search", { query: "report" });
  assert.deepEqual(answer.json.entries.map((e) => e.id), ["900"]);
  const search = world.box.calls.find((call) => call.pathname === "/2.0/search");
  assert.match(String(search.search), /ancestor_folder_ids=4242/);
});

test("a download outside the grant is refused, and a bot's download cap is 5 MB", async () => {
  const away = await startWorld();
  const refused = await away.call("box_download", { file_id: "901" });
  assert.equal(refused.result.isError, true);
  assert.equal(refused.json.error, "out_of_scope");

  const big = await startWorld({ box: fakeBox({ contentBytes: 6 * 1024 * 1024 }) });
  const tooBig = await big.call("box_download", { file_id: "900" });
  assert.equal(tooBig.result.isError, true);
  assert.equal(tooBig.json.error, "file_too_large");

  const ok = await startWorld({ box: fakeBox({ contentBytes: 4 * 1024 * 1024 }) });
  const got = await ok.call("box_download", { file_id: "900" });
  assert.equal(got.json.id, "900");
  assert.equal(Buffer.from(got.json.content_base64, "base64").length, 4 * 1024 * 1024);
});

test("a bot's writes are staged for the bot, and only into a folder it may use", async () => {
  const world = await startWorld();
  const outside = await world.call("box_upload", {
    parent_id: "777", name: "a.txt", content_base64: Buffer.from("hi").toString("base64"),
  });
  assert.equal(outside.result.isError, true);
  assert.equal(outside.json.error, "out_of_scope");

  const inside = await world.call("box_upload", {
    parent_id: "4242", name: "a.txt", content_base64: Buffer.from("hi").toString("base64"),
  });
  assert.equal(inside.json.staged, true, inside.raw);
  const record = (await import("../servers/gateway/box-files/pending-store.js")).readPendingRecord({ crowHome: world.home, id: inside.json.id }).record;
  assert.deepEqual(record.requested_by, { kind: "bot", id: "keeper" });
  assert.equal(record.tainted, true);
  assert.deepEqual(world.box.calls.filter((call) => call.method !== "GET"), [], "staging wrote nothing to Box");
});

test("a task id resolves to its file first, and that file is judged", async () => {
  const world = await startWorld();
  const answer = await world.call("box_task_assignments", { task_id: "700" });
  assert.equal(answer.result.isError, true);
  assert.equal(answer.json.error, "out_of_scope", "task 700 is on file 901, which is not in the grant");
});

test("a task on a file INSIDE the grant returns its assignments (Box's item is a MINI file)", async () => {
  const world = await startWorld();
  // Box's `GET /tasks/{id}` answers `item` as a MINI File object: id, etag, name, sha1, file_version —
  // no parent, no path_collection. The task's own answer can therefore never prove its folder, so the
  // task id must resolve to the file's ID and the FILE must be read and judged like every other
  // file-scoped tool. (Judging the mini object itself refuses every task, however it is filed.)
  const answer = await world.call("box_task_assignments", { task_id: "701" });
  assert.notEqual(answer.result.isError, true, answer.raw);
  assert.equal(answer.json.task_id, "701");
  assert.deepEqual(answer.json.assignments.map((entry) => entry.login), ["sam@example.com"]);
  // The file's OWN answer is what was judged, with the fields the scope rule needs.
  const fileReads = world.box.calls.filter((call) => call.pathname === "/2.0/files/900");
  assert.equal(fileReads.length, 1, "the task's file was read once, by id");
  const fields = decodeURIComponent(String(fileReads[0].search));
  for (const name of ["id", "type", "item_status", "path_collection", "parent"]) {
    assert.match(fields, new RegExp(`(^|[,&=])${name}([,&]|$)`), `the file read asks for ${name}`);
  }
});

test("the scope is re-read on every call, so narrowing the grant applies at once", async () => {
  const world = await startWorld();
  assert.equal((await world.call("box_list", { folder_id: "4242" })).json.folder_id, "4242");
  world.state.folders = [];
  const after = await world.call("box_list", { folder_id: "4242" });
  assert.equal(after.result.isError, true);
  assert.equal(after.json.error, "no_folders");
});

test("a bot's Box request never carries a shared-link argument, whatever the caller sends", async () => {
  const world = await startWorld();
  await world.call("box_list", { folder_id: "4242" });
  for (const call of world.box.calls) {
    for (const name of Object.keys(call.headers || {})) {
      assert.equal(/^(boxapi|shared[-_]?link)$/i.test(name), false, `header ${name} must never be sent for a bot`);
    }
  }
});

test("every Box JSON read is byte-capped, for the owner too", async () => {
  const { readJsonCapped, BOX_JSON_MAX_BYTES } = await import("../servers/gateway/box-files/read-json.js");
  assert.ok(BOX_JSON_MAX_BYTES > 0 && BOX_JSON_MAX_BYTES <= 16 * 1024 * 1024);
  const big = new Response("x".repeat(BOX_JSON_MAX_BYTES + 1), { status: 200, headers: { "content-type": "application/json" } });
  await assert.rejects(() => readJsonCapped(big), (err) => err.code === "read_too_large");
  const ok = await readJsonCapped(new Response("{\"a\":1}", { status: 200 }), { maxBytes: 64 });
  assert.deepEqual(ok, { a: 1 });
  // And through a tool: a huge page is a refusal, never a buffered body.
  const world = await startWorld({ box: fakeBox({ jsonBlob: { entries: [{ id: "900", name: "x".repeat(BOX_JSON_MAX_BYTES) }] } }) });
  const answer = await world.call("box_list", { folder_id: "4242" });
  assert.equal(answer.result.isError, true);
  assert.equal(answer.json.error, "read_too_large");
});