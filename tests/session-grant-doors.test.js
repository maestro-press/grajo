/**
 * #95 PR 1 — THE GRANT DOORS: `/session/memory/mcp` and `/session/projects/mcp`
 * (design §5 "Per door", §10 item 1).
 *
 * A real HTTP mount wired the way the gateway wires it: `resolveClientMiddleware` (the loopback
 * audience check reads the classified peer, never a header), the REAL `/session/*` admission chain,
 * the REAL door mounts (`servers/gateway/session-grant-doors.js`) in front of the REAL
 * `createMemoryServer` / `createProjectServer`, a real MCP SDK client for admitted calls and plain
 * requests for refusals. Grants come from the real store into a scratch Crow home, so every refusal
 * below is the chain's or the server's own.
 *
 * What this file pins: the grant's HOME is its project and nothing else, another project is refused,
 * owner-only tools and web search / page fetch are refused, the actor is the verified grant (never
 * the owner, never `session`), a door absent from the grant's `doors` is a 401, a revoked grant is
 * refused on the next call, an MCP session id never travels between grants, and no non-grant
 * credential opens a `/session` door (the door's own guard is tested on an app with no chain).
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmScratch } from "./helpers/safe-rm.js";

const REPO = new URL("..", import.meta.url).pathname;
const root = mkdtempSync(join(tmpdir(), "session-grant-doors-"));
const CROW_HOME = join(root, "crow");
const DATA = join(root, "data");
mkdirSync(CROW_HOME, { recursive: true });
mkdirSync(DATA, { recursive: true });
process.env.HOME = join(root, "home");
process.env.CROW_HOME = CROW_HOME;
process.env.CROW_DATA_DIR = DATA;
delete process.env.CROW_DB_PATH;
delete process.env.CROW_SESSION_ORIGIN;
process.env.CROW_DISABLE_INSTANCE_SYNC = "1";
const DB_FILE = join(DATA, "crow.db");
const TEST_TIMEOUT = 60_000;

const state = { servers: [], clients: [], dbs: [], managers: [] };
let M = {};
let db = null;
let A = null;   // the grant's project
let B = null;   // another project

const UNAUTHORIZED = { jsonrpc: "2.0", id: null, error: { code: -32001, message: "unauthorized" } };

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
  for (const client of state.dbs) { try { client.close(); } catch { /* ignore */ } }
  try { db?.close(); } catch { /* ignore */ }
  await new Promise((resolve) => setTimeout(resolve, 0));
  rmScratch(root);
});

before(async () => {
  execFileSync(process.execPath, ["scripts/init-db.js"], { env: { ...process.env }, stdio: "pipe", cwd: REPO, timeout: 120_000 });
  M.db = await import("../servers/db.js");
  M.spaces = await import("../servers/shared/project-spaces.js");
  M.grants = await import("../servers/shared/session-grants.js");
  M.auth = await import("../servers/gateway/session-grant-auth.js");
  M.doors = await import("../servers/gateway/session-grant-doors.js");
  M.mcp = await import("../servers/gateway/routes/mcp.js");
  M.sessions = await import("../servers/gateway/session-manager.js");
  M.peer = await import("../servers/shared/peer-class.js");
  M.tokens = await import("../servers/gateway/local-token.js");
  M.actor = await import("../servers/research/actor.js");
  M.tokenMac = await import("../servers/shared/token-mac.js");
  M.research = await import("../servers/research/server.js");
  M.express = (await import("express")).default;
  M.Client = (await import("@modelcontextprotocol/sdk/client/index.js")).Client;
  M.Transport = (await import("@modelcontextprotocol/sdk/client/streamableHttp.js")).StreamableHTTPClientTransport;

  mkdirSync(join(CROW_HOME, "secrets"), { recursive: true, mode: 0o700 });
  M.tokenMac.ensureKey({ crowHome: CROW_HOME, allowCreate: true, mirrorConverted: false, h1ValuesExist: false });

  db = M.db.createDbClient(DB_FILE);
  state.dbs.push(db);
  const a = await M.spaces.createProjectSpace(db, { name: "Grant Home Alpha" });
  const b = await M.spaces.createProjectSpace(db, { name: "Other Bravo" });
  const rows = (await db.execute({ sql: "SELECT id, uuid, slug FROM project_spaces WHERE id IN (?,?)", args: [a.id, b.id] })).rows;
  A = rows.find((r) => Number(r.id) === Number(a.id));
  B = rows.find((r) => Number(r.id) === Number(b.id));
  // Ready the provenance columns the projects server reads.
  M.research.createProjectServer(DB_FILE, { actor: { kind: "owner" } }).close();
  base = await startGateway();
});

const createDb = () => {
  const client = M.db.createDbClient(DB_FILE);
  state.dbs.push(client);
  return client;
};

/** One grant in the scratch store, with its own doors. */
async function issue({ doors = ["memory", "projects"], project = A, label = "connected session" } = {}) {
  M.grants.forgetSessionGrantIssueRate();
  const issued = await M.grants.issueSessionGrant({
    db,
    project: { id: Number(project.id), uuid: project.uuid, slug: project.slug },
    doors, audience: "loopback", holder: "local", label,
    createdVia: "cli", at: Date.now(), crowHome: CROW_HOME,
  });
  assert.equal(issued.ok, true, issued.reason);
  M.grants.forgetSessionGrantCache();
  return issued;
}

/** The app the gateway boots: peer classification, the admission chain, the door mounts. */
async function startGateway() {
  const app = M.express();
  app.use(M.express.json());
  app.use(M.peer.resolveClientMiddleware());
  app.use(M.auth.sessionGrantAuthMiddleware({
    createDb,
    store: (token) => M.grants.findSessionGrantByToken(token, { crowHome: CROW_HOME }),
    projectCheck: (d, project) => M.grants.verifyGrantProject(d, project),
  }));
  const sessionManager = new M.sessions.SessionManager();
  state.managers.push(sessionManager);
  M.doors.mountSessionGrantDoors({ app, sessionManager });
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  state.servers.push(server);
  return `http://127.0.0.1:${server.address().port}`;
}

let base = null;

/** A real MCP client on one door, presenting one bearer. */
async function connect(path, bearer, { headers = {} } = {}) {
  const transport = new M.Transport(new URL(base + path), { requestInit: { headers: { ...headers, Authorization: `Bearer ${bearer}` } } });
  const client = new M.Client({ name: "grant-door-test", version: "0" });
  const record = { client, transport };
  state.clients.push(record);
  await client.connect(transport);
  return record;
}

const call = async (c, name, args = {}) => {
  const r = await c.callTool({ name, arguments: args });
  // The memory and project tools answer plain text (a JSON envelope only on the artifacts door).
  const text = r.content?.[0]?.text ?? "";
  return { err: r.isError ? text : null, text };
};

/** The one fixed 401 body the whole `/session` surface answers a refusal with. */
async function raw(path, { bearer = null, headers = {}, body = null } = {}) {
  const h = { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers };
  if (bearer) h.authorization = `Bearer ${bearer}`;
  const res = await fetch(base + path, {
    method: "POST",
    headers: h,
    body: JSON.stringify(body || {
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "raw", version: "0" } },
    }),
  });
  let parsed = null;
  try { parsed = await res.json(); } catch { parsed = null; }
  return { status: res.status, body: parsed };
}

test("the memory door: a grant stores into its home project and reads ONLY that project back", { timeout: TEST_TIMEOUT }, async () => {
  const g = await issue({ doors: ["memory"] });
  const { client } = await connect("/session/memory/mcp", g.token);
  try {
    // Omitted project_id = HOME (the grant's project), never the global scope.
    const stored = await call(client, "crow_store_memory", { content: "the capstone uses a blue palette", category: "project" });
    assert.equal(stored.err, null);
    const row = (await db.execute({
      sql: "SELECT project_id, content FROM memories WHERE content LIKE '%blue palette%' ORDER BY id DESC LIMIT 1", args: [],
    })).rows[0];
    assert.equal(Number(row.project_id), Number(A.id), "filed in the grant's own project");

    // An owner memory in ANOTHER project is not reachable: unscoped reads are home-only.
    await db.execute({ sql: "INSERT INTO memories (content, category, source, importance, project_id) VALUES (?,?,?,?,?)", args: ["other project secret", "general", "test", 5, Number(B.id)] });
    const search = await call(client, "crow_search_memories", { query: "blue palette", semantic: false });
    assert.equal(search.err, null);
    assert.match(search.text, /blue palette/);
    const other = await call(client, "crow_search_memories", { query: "secret", semantic: false });
    assert.equal(other.err, null);
    assert.doesNotMatch(other.text, /other project secret/, "the home scope never includes another project");

    // Naming another project is REFUSED (no shares in v1), for a read and for a write.
    const readB = await call(client, "crow_search_memories", { query: "secret", semantic: false, project_id: Number(B.id) });
    assert.ok(readB.err, "naming another project is refused");
    assert.match(readB.err, /No share grants/);
    const writeB = await call(client, "crow_store_memory", { content: "planted in bravo", project_id: Number(B.id) });
    assert.ok(writeB.err);
    assert.match(writeB.err, /No share grants/);
    assert.equal((await db.execute({ sql: "SELECT COUNT(*) AS n FROM memories WHERE content='planted in bravo'", args: [] })).rows[0].n, 0, "nothing was written");

    // The memory server's OWNER-ONLY tools are refused for a grant too.
    for (const [name, args] of [
      ["crow_create_schedule", { task: "water the plants", when: "tomorrow at 9" }],
      ["crow_check_notifications", {}],
      ["crow_dream", { dry_run: false }],
    ]) {
      const r = await call(client, name, args);
      assert.ok(r.err, `${name} is refused for a grant`);
      assert.match(r.err, /for the owner only/, `${name} says why`);
    }
  } finally { await client.close(); }
});

test("the projects door: home only, another project refused, owner-only tools refused", { timeout: TEST_TIMEOUT }, async () => {
  const g = await issue({ doors: ["projects"] });
  const { client } = await connect("/session/projects/mcp", g.token);
  try {
    const listed = await call(client, "crow_list_projects");
    assert.equal(listed.err, null);
    assert.match(listed.text, new RegExp(`#${A.id}\\b`), "the grant's own project is listed");
    assert.doesNotMatch(listed.text, new RegExp(`#${B.id}\\b`), "no other project is named");
    assert.doesNotMatch(listed.text, /Other Bravo/);

    const own = await call(client, "crow_project_get", { project_id: Number(A.id) });
    assert.equal(own.err, null);
    const foreign = await call(client, "crow_project_get", { project_id: Number(B.id) });
    assert.ok(foreign.err, "another project's row is refused");
    assert.match(foreign.err, /own project only|No share grants/);

    const addForeign = await call(client, "crow_add_note", { content: "n", project_id: Number(B.id) });
    assert.ok(addForeign.err);
    assert.match(addForeign.err, /No share grants/);
    const addHome = await call(client, "crow_add_note", { content: "a note in alpha" });
    assert.equal(addHome.err, null, "an omitted project_id lands in the grant's project");

    // OWNER-ONLY tools are refused whatever the grant's doors say.
    for (const [name, args] of [
      ["crow_create_project", { name: "made by a session" }],
      ["crow_add_member", { project_id: Number(A.id), contact_id: 1, role: "viewer" }],
      ["crow_remove_member", { project_id: Number(A.id), contact_id: 1 }],
    ]) {
      const r = await call(client, name, args);
      assert.ok(r.err, `${name} is refused for a grant`);
      assert.match(r.err, /for the owner only/, `${name} says why`);
    }
    assert.equal((await db.execute({ sql: "SELECT COUNT(*) AS n FROM project_spaces WHERE name='made by a session'", args: [] })).rows[0].n, 0);
  } finally { await client.close(); }
});

test("web search is refused, and so is every page fetch, through the server's own seams", { timeout: TEST_TIMEOUT }, async () => {
  const g = await issue({ doors: ["projects"] });
  const { client } = await connect("/session/projects/mcp", g.token);
  try {
    const search = await call(client, "crow_web_search", { query: "anything at all" });
    assert.ok(search.err, "search is an error result, never snippets");
    assert.equal(search.text, M.doors.GRANT_NO_WEB_SEARCH);

    // A source added with a url is not fetched for it: the fetch seam refuses and the result says so.
    const added = await call(client, "crow_add_source", { title: "A page", source_type: "web_article", url: "https://example.com/page", project_id: Number(A.id) });
    assert.equal(added.err, null);
    assert.match(added.text, /Crow does not fetch web pages for a connected session/);
    const id = Number(/Source added \(id: (\d+)\)/.exec(added.text)[1]);
    const refetched = await call(client, "crow_fetch_source", { id });
    assert.equal(refetched.err, null);
    assert.match(refetched.text, /Crow does not fetch web pages for a connected session/);
    const stored = (await db.execute({ sql: "SELECT fetched_text, fetch_status FROM research_sources WHERE id=?", args: [id] })).rows[0];
    assert.notEqual(stored.fetch_status, "fetched", "nothing was fetched");
    assert.ok(!stored.fetched_text, "no page text was stored");
  } finally { await client.close(); }
  // The factories are handed the refusing seams and cannot be given fakes: a grant door is built with
  // `webSearch`/`fetchPage` fixed by session-grant-doors.js, never from the request or the caller.
  let captured = null;
  const caller = { doorScope: "session-grant", door: "projects", actor: M.actor.grantActor({ id: "sg_abcdefghijklmnopqrstuv", projectId: Number(A.id), label: "g" }), projectId: Number(A.id) };
  M.doors.createSessionProjectsServer({ dbPath: DB_FILE, caller, createServer: (_p, opts) => { captured = opts; return { close() {} }; } });
  assert.equal(typeof captured.webSearch, "function");
  assert.equal(typeof captured.fetchPage, "function");
  assert.deepEqual(await captured.webSearch({ query: "x" }), { ok: false, reason: M.doors.GRANT_NO_WEB_SEARCH });
  const fetched = await captured.fetchPage("https://example.com/page");
  assert.equal(fetched.ok, false);
  assert.equal(fetched.reason, M.doors.GRANT_NO_PAGE_FETCH);
  assert.equal(captured.actor.kind, "grant");
  assert.equal(Object.isFrozen(captured.actor), true, "the grant base actor is frozen");
  assert.notEqual(captured.actor.kind, "session");
});

test("a door absent from the grant's `doors` is a 401, and a revoked grant is refused on the next call", { timeout: TEST_TIMEOUT }, async () => {
  const onlyMemory = await issue({ doors: ["memory"] });
  assert.equal((await raw("/session/memory/mcp", { bearer: onlyMemory.token })).status, 200);
  const projects = await raw("/session/projects/mcp", { bearer: onlyMemory.token });
  assert.equal(projects.status, 401);
  assert.deepEqual(projects.body, UNAUTHORIZED);

  const g = await issue({ doors: ["memory"] });
  const { client } = await connect("/session/memory/mcp", g.token);
  const before = await call(client, "crow_search_memories", { query: "anything", semantic: false });
  assert.equal(before.err, null);
  const revoked = await M.grants.revokeSessionGrant({ db, id: g.grant.id, via: "cli", crowHome: CROW_HOME });
  assert.equal(revoked.ok, true, revoked.reason);
  M.grants.forgetSessionGrantCache();
  // The same open session's next call is refused (a fresh request, a re-read store).
  const after = await raw("/session/memory/mcp", { bearer: g.token, headers: { "mcp-session-id": "some-session" } });
  assert.equal(after.status, 401);
  assert.deepEqual(after.body, UNAUTHORIZED);
  await client.close();
});

test("an MCP session id belongs to the grant that opened it", { timeout: TEST_TIMEOUT }, async () => {
  M.auth.forgetSessionGrantBindings();
  const a = await issue({ doors: ["memory"], label: "grant A" });
  const b = await issue({ doors: ["memory"], label: "grant B" });
  const one = await connect("/session/memory/mcp", a.token);
  const sid = one.transport.sessionId;
  assert.ok(sid, "the initialize response handed out a session id");
  assert.equal(M.auth.sessionGrantOfSession(sid), a.grant.id, "the chain bound it to grant A");
  // Grant A's own session continues.
  const continued = await raw("/session/memory/mcp", { bearer: a.token, headers: { "mcp-session-id": sid }, body: { jsonrpc: "2.0", id: 2, method: "tools/list" } });
  assert.notEqual(continued.status, 401, "the same grant may continue its own session");
  // Grant B naming A's session id is refused with the ONE fixed body.
  const stolen = await raw("/session/memory/mcp", { bearer: b.token, headers: { "mcp-session-id": sid }, body: { jsonrpc: "2.0", id: 3, method: "tools/list" } });
  assert.equal(stolen.status, 401);
  assert.deepEqual(stolen.body, UNAUTHORIZED);
  await one.client.close();
});

test("no non-grant credential opens a /session door", { timeout: TEST_TIMEOUT }, async () => {
  const fullLocal = await M.tokens.generateLocalToken(db);
  const board = await M.tokens.generateBoardToken(db);
  for (const path of ["/session/memory/mcp", "/session/projects/mcp"]) {
    for (const bearer of [fullLocal, board, "csg_" + "a".repeat(43), ""]) {
      const r = await raw(path, { bearer });
      assert.equal(r.status, 401, `${path} refuses ${bearer ? bearer.slice(0, 6) : "no bearer"}`);
      assert.deepEqual(r.body, UNAUTHORIZED);
    }
  }
});

test("the door's own guard refuses a request the admission chain never admitted", { timeout: TEST_TIMEOUT }, async () => {
  // A second app WITHOUT the chain: the doors must still refuse everything themselves, including a
  // valid grant token (nothing verified it) — belt and braces over the chain.
  const g = await issue({ doors: ["memory", "projects"] });
  const app = M.express();
  app.use(M.express.json());
  const sessionManager = new M.sessions.SessionManager();
  state.managers.push(sessionManager);
  M.doors.mountSessionGrantDoors({ app, sessionManager });
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  state.servers.push(server);
  const bare = `http://127.0.0.1:${server.address().port}`;
  for (const path of ["/session/memory/mcp", "/session/projects/mcp"]) {
    for (const bearer of [g.token, "", "a".repeat(64)]) {
      const res = await fetch(bare + path, {
        method: "POST",
        headers: {
          "content-type": "application/json", accept: "application/json, text/event-stream",
          ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "x", version: "0" } } }),
      });
      assert.equal(res.status, 401, `${path} without the chain refuses ${bearer ? bearer.slice(0, 6) : "no bearer"}`);
      assert.deepEqual(await res.json(), UNAUTHORIZED);
    }
  }
});