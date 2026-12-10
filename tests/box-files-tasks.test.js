/**
 * Box files, phase 2b: TASKS at `/box-files/mcp` and on the owner's approval page
 * (`servers/gateway/box-files/{mcp,tasks,approve}.js`, `servers/gateway/routes/box-files-pending.js`).
 *
 * The shape of a task is R4's, adopted as the plan's default: everbody is resolved through the OWNER's
 * address book (a guessed login is never used), the file's existing tasks are read FIRST (the same
 * message with the same people is a duplicate and nothing is staged; the same message with other people
 * is "half-assigned" and the answer names who differs), and the write happens only when the owner
 * approves the sealed request:
 *
 *   one task  →  one assignment per login IN ORDER  →  read the assignees back
 *
 * A failure part-way STOPS: nothing is retried, nothing is re-sent, the task is never deleted — the
 * request ends as "check in Box", because part of it may exist. Only a read-back that matches what was
 * sealed may be called "Done".
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmScratch } from "./helpers/safe-rm.js";
import { csrfTokenFor } from "./helpers/csrf-token.mjs";

const root = mkdtempSync(join(tmpdir(), "box-files-tasks-"));
after(() => rmScratch(root));

const { default: express } = await import("express");
const { csrfMiddleware } = await import("../servers/gateway/dashboard/shared/csrf.js");
const M = {
  box: await import("../servers/gateway/box-files/mcp.js"),
  client: await import("../servers/gateway/box-files/client.js"),
  store: await import("../servers/gateway/box-files/pending-store.js"),
  secrets: await import("../servers/gateway/box-files/secrets.js"),
  people: await import("../servers/gateway/box-files/people.js"),
  tokens: await import("../servers/shared/token-mac.js"),
  pending: await import("../servers/gateway/routes/box-files-pending.js"),
  mcp: await import("../servers/gateway/routes/mcp.js"),
  sessions: await import("../servers/gateway/session-manager.js"),
  Client: (await import("@modelcontextprotocol/sdk/client/index.js")).Client,
  Transport: (await import("@modelcontextprotocol/sdk/client/streamableHttp.js")).StreamableHTTPClientTransport,
};

const COPY = M.pending.BOX_FILES_PENDING_COPY;
const REVIEW = M.pending.BOX_FILES_PENDING_PATH;
const BOX_TEST_API = "https://api.box.test/2.0";
// THE REAL CLOCK, never a pinned instant. Everything below is staged through the box MCP tools, whose
// `stagePendingWrite` stamps `Date.now()` (`servers/gateway/box-files/pending-store.js`), and the
// approval route is handed this same NOW. A pinned NOW drifts out of step with the records, and once
// the real clock is more than the 7-day pending TTL past it the tool's own sweep expires them — that is
// how this file's shared-cap test started failing on a date. `DUE` and the fake Box's dates below are
// calendar strings compared against each other, never against a clock, so they stay literals.
const NOW = Date.now();
const DUE = "2026-12-20";
const MESSAGE = "Please review this before Friday.";

/** The owner's address book: Alex's Box name is DIFFERENT, so a card showing the Box name proves where
 *  it read it; Sam has no collaboration at all, so his name can only come from the address book. */
const ALEX = { name: "Alex Smith", login: "alex@example.com" };
const SAM = { name: "Sam Lee", login: "sam@example.com" };
const ALEX_BOX_NAME = "Alexandra Smith";
/** Sam's Box name is his address-book name, so a card that shows it proves nothing on its own; Alex's
 *  is different, which is what shows WHERE the card read a name from. */
const SAM_BOX_NAME = "Sam Lee";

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

/* ------------------------------------------------------------------ fixtures */

/** A fresh Crow home: `secrets/` 0700, the token-mac key, a connected Box, and the address book. */
async function makeHome({ people = [ALEX, SAM] } = {}) {
  const home = join(root, `h${(n += 1)}`);
  mkdirSync(join(home, "secrets"), { recursive: true, mode: 0o700 });
  chmodSync(join(home, "secrets"), 0o700);
  M.tokens.ensureKey({ allowCreate: true, crowHome: home, mirrorConverted: false, h1ValuesExist: false });
  await M.secrets.writeBoxFilesSecrets({
    crowHome: home,
    secrets: {
      clientId: "client-1", clientSecret: "secret-1", accessToken: "access-1", refreshToken: "refresh-1",
      expiresAt: NOW + 3_600_000, account: { id: "42", name: "alex" },
    },
  });
  writeFileSync(M.people.boxPeoplePath(home), `${JSON.stringify(people, null, 2)}\n`, { mode: 0o600 });
  return home;
}

/**
 * A fake Box for tasks and comments. It records EVERY call, keeps the tasks and their assignments the
 * way the real API does (`assigned_to` carries `login` and `name`), PAGES its lists the way Box does
 * (`limit`/`offset` with a `total_count`), and can be told to fail one assignment, to accept one without
 * recording it (a read-back that does not match), or to answer a task's own read-back differently.
 *
 * Sam is a collaboration on the folder by DEFAULT: an assignee has to be somebody the folder reaches
 * (that is a rule of the product now), so a world that wants him refused says so explicitly.
 */
function fakeBox({
  file = { id: "900", type: "file", name: "Contract.docx", parent: { id: "500", type: "folder" } },
  folder = { id: "500", type: "folder", name: "Clients", owned_by: { id: "7", type: "user", login: ALEX.login, name: ALEX_BOX_NAME } },
  collaborations = [{ id: "u-sam", login: SAM.login, name: SAM_BOX_NAME }],
  tasks = [],
  assignments = {},
  comments = [],
  failAssignmentFor = null,
  dropAssignmentFor = null,
  detailOverride = null,
  postDelayMs = 0,
} = {}) {
  const state = {
    calls: [],
    file,
    folder,
    collaborations,
    tasks: tasks.map((task) => ({ ...task })),
    assignments: new Map(Object.entries(assignments).map(([taskId, entries]) => [String(taskId), entries.map((entry) => ({ ...entry }))])),
    comments: comments.map((comment) => ({ ...comment })),
    nextTask: 7001,
    nextComment: 8001,
    nextAssignment: 1,
    failAssignmentFor,
    dropAssignmentFor,
    detailOverride,
  };
  const json = (body, status = 200) => new Response(JSON.stringify(body), {
    status, headers: { "content-type": "application/json" },
  });
  const methodOf = (init) => String(init?.method || "GET").toUpperCase();

  state.impl = async (url, init = {}) => {
    const u = new URL(String(url), BOX_TEST_API);
    const method = methodOf(init);
    const call = { url: String(url), pathname: u.pathname, query: u.searchParams, method, init, body: init?.body };
    state.calls.push(call);
    if (u.pathname === "/oauth2/token") {
      return json({ access_token: "access-1", refresh_token: "refresh-1", expires_in: 3600 });
    }

    // a file, by id
    if (method === "GET" && u.pathname === `/2.0/files/${state.file.id}`) return json(state.file);
    // its tasks — PAGED the way Box pages them (limit/offset, with a total_count)
    if (method === "GET" && u.pathname === `/2.0/files/${state.file.id}/tasks`) {
      const all = state.tasks.map((task) => ({ type: "task", ...task }));
      const limit = Number(u.searchParams.get("limit")) || 100;
      const offset = Number(u.searchParams.get("offset")) || 0;
      return json({ limit, offset, total_count: all.length, entries: all.slice(offset, offset + limit) });
    }
    // a task's assignments
    const assignmentsPath = /^\/2\.0\/tasks\/([0-9]+)\/assignments$/.exec(u.pathname);
    if (method === "GET" && assignmentsPath) {
      const entries = (state.assignments.get(assignmentsPath[1]) || []).map((entry) => ({
        id: entry.assignment_id,
        type: "task_assignment",
        assigned_to: { id: entry.user_id, type: "user", login: entry.login, name: entry.name },
      }));
      const limit = Number(u.searchParams.get("limit")) || 100;
      const offset = Number(u.searchParams.get("offset")) || 0;
      return json({ limit, offset, total_count: entries.length, entries: entries.slice(offset, offset + limit) });
    }
    // ONE task, for the read-back of its own words
    const taskPath = /^\/2\.0\/tasks\/([0-9]+)$/.exec(u.pathname);
    if (method === "GET" && taskPath) {
      const found = state.tasks.find((task) => String(task.id) === taskPath[1]);
      if (!found) return json({ code: "not_found" }, 404);
      const override = typeof state.detailOverride === "function" ? state.detailOverride(found) || {} : {};
      return json({
        type: "task",
        id: found.id,
        message: override.message === undefined ? found.message : override.message,
        action: override.action === undefined ? found.action : override.action,
        completion_rule: override.completion_rule === undefined ? found.completion_rule : override.completion_rule,
        due_at: override.due_at === undefined ? found.due_at ?? null : override.due_at,
      });
    }
    // its comments
    if (method === "GET" && u.pathname === `/2.0/files/${state.file.id}/comments`) {
      return json({ entries: state.comments.map((comment) => ({ type: "comment", ...comment })) });
    }
    // a folder and its collaborations
    if (method === "GET" && u.pathname === `/2.0/folders/${state.folder.id}`) return json(state.folder);
    if (method === "GET" && u.pathname === `/2.0/folders/${state.folder.id}/collaborations`) {
      return json({ entries: state.collaborations.map((person) => ({ id: `c-${person.id}`, type: "collaboration", accessible_by: { type: "user", ...person } })) });
    }
    // one comment, by id
    const commentPath = /^\/2\.0\/comments\/([0-9]+)$/.exec(u.pathname);
    if (method === "GET" && commentPath) {
      const found = state.comments.find((comment) => String(comment.id) === commentPath[1]);
      return found ? json(found) : json({ code: "not_found" }, 404);
    }
    // CREATE a task
    if (method === "POST" && u.pathname === "/2.0/tasks") {
      // A slow write is what makes two clicks overlap, which is the race the single-use claim closes.
      if (postDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, postDelayMs));
      const body = JSON.parse(String(init.body));
      const task = {
        id: String(state.nextTask),
        action: body.action,
        message: body.message,
        completion_rule: body.completion_rule,
        due_at: body.due_at === undefined ? null : body.due_at,
        item: body.item,
      };
      state.nextTask += 1;
      state.tasks.push(task);
      state.assignments.set(task.id, []);
      return json(task, 201);
    }
    // CREATE an assignment
    if (method === "POST" && u.pathname === "/2.0/task_assignments") {
      const body = JSON.parse(String(init.body));
      const login = body.assign_to.login;
      if (state.failAssignmentFor === login) return json({ code: "access_denied" }, 403);
      if (state.dropAssignmentFor !== login) {
        const entries = state.assignments.get(String(body.task.id)) || [];
        entries.push({
          assignment_id: `a${(state.nextAssignment += 1)}`,
          user_id: `u-${login.split("@")[0]}`,
          login,
          name: login === ALEX.login ? ALEX_BOX_NAME : SAM_BOX_NAME,
        });
        state.assignments.set(String(body.task.id), entries);
      }
      return json({ id: `a${state.nextAssignment}`, type: "task_assignment" }, 201);
    }
    // CREATE a comment
    if (method === "POST" && u.pathname === "/2.0/comments") {
      const body = JSON.parse(String(init.body));
      const comment = {
        id: String(state.nextComment),
        message: body.message === undefined ? null : body.message,
        tagged_message: body.tagged_message === undefined ? null : body.tagged_message,
        created_by: { id: "7", type: "user", login: ALEX.login, name: ALEX_BOX_NAME },
        created_at: new Date(NOW).toISOString(),
      };
      state.nextComment += 1;
      state.comments.push(comment);
      return json(comment, 201);
    }
    return json({ code: "not_found" }, 404);
  };

  /** Every write the fake Box saw, in order — the cheapest way to prove "nothing was written". */
  state.writes = () => state.calls.filter((call) => call.method !== "GET");
  return state;
}

/** The Box client the tools and the page share, over one fake Box. */
function clientFor({ home, box }) {
  return M.client.createBoxFilesClient({
    crowHome: home, fetchImpl: box.impl, now: () => NOW, notify: async () => {},
    log: { warn() {}, error() {} },
    endpoints: { apiBaseUrl: BOX_TEST_API },
  });
}

/** One listening MCP door with phase 2b's tools published, wired the way boot wires it. */
async function startMcp({ home, client, taskTools = true }) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    if (/^Bearer owner-token$/.test(String(req.headers.authorization || ""))) req.localTokenAuth = { token: "local-mcp" };
    next();
  });
  const sessionManager = new M.sessions.SessionManager();
  app.use("/box-files", M.box.boxFilesMountAuth());
  M.mcp.mountMcpServer(
    app,
    "/box-files",
    () => M.box.createBoxFilesServer({ client, crowHome: home, ...(taskTools ? { taskTools: true } : {}) }),
    sessionManager,
    null,
    async () => true,
  );
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  servers.push(server);
  const port = server.address().port;
  const transport = new M.Transport(new URL(`http://127.0.0.1:${port}/box-files/mcp`), {
    requestInit: { headers: { Authorization: "Bearer owner-token" } },
  });
  const client2 = new M.Client({ name: "box-files-tasks", version: "0" });
  await client2.connect(transport);
  sessions.push({ client: client2, transport });
  return { client: client2, port };
}

/** One listening dashboard stand-in: the real CSRF rail, then the real approval router. */
async function startDash({ home, box, client }) {
  const lines = [];
  const log = { warn: (line) => lines.push(String(line)), error: (line) => lines.push(String(line)) };
  const app = express();
  app.use(express.urlencoded({ extended: false }));
  const sessionGate = (req, _res, next) => {
    const m = /(?:^|;\s*)crow_session=([^;]+)/.exec(String(req.headers.cookie || ""));
    if (m) req.dashboardSession = m[1];
    next();
  };
  const dash = express.Router();
  dash.use("/dashboard", csrfMiddleware);
  dash.use(M.pending.boxFilesPendingRouter(sessionGate, {
    crowHome: home,
    openDb: () => ({ execute: async () => ({ rows: [] }), close() {} }),
    ownerCheck: async () => true,
    client,
    log,
    now: () => NOW,
  }));
  app.use(dash);
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  servers.push(server);
  return { port: server.address().port, lines };
}

/** One world: a home, a fake Box, the MCP door and the approval page over the SAME fake Box. */
async function startWorld({ home, box, taskTools = true }) {
  const client = clientFor({ home, box });
  const mcp = await startMcp({ home, client, taskTools });
  const dash = await startDash({ home, box, client });
  return { home, box, client, mcp, dash };
}

const text = (result) => (result.content || []).map((entry) => entry.text).join("\n");

/** Call one tool and hand back the parsed body (compact JSON) it answered with. */
async function tool(world, name, args) {
  const result = await world.mcp.client.callTool({ name, arguments: args });
  const raw = text(result);
  let json = null;
  try { json = JSON.parse(raw); } catch { json = null; }
  return { result, raw, json };
}

const page = (world, path, { method = "GET", body, csrf = true, token = "session-a", headers = {} } = {}) => {
  const form = body === undefined ? null : new URLSearchParams(body).toString();
  const h = { host: `127.0.0.1:${world.dash.port}`, cookie: `crow_session=${token}`, ...headers };
  if (form !== null) {
    h["content-type"] = "application/x-www-form-urlencoded";
    if (csrf) {
      const params = new URLSearchParams(form);
      params.set("_csrf", csrfTokenFor(token));
      const withToken = params.toString();
      h["content-length"] = Buffer.byteLength(withToken);
      return send(world, method, path, h, withToken);
    }
    h["content-length"] = Buffer.byteLength(form);
  }
  return send(world, method, path, h, form);
};

function send(world, method, path, headers, payload) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: world.dash.port, method, path, headers, agent: false }, (res) => {
      let body = "";
      res.on("data", (chunk) => { body += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, text: body, location: res.headers.location }));
    });
    req.on("error", reject);
    req.end(payload === null ? undefined : payload);
  });
}

/** Stage a task through the tool, the way an AI turn would. */
async function stageTask(world, { assignees = [ALEX.name, SAM.name], message = MESSAGE, action = "review", due_at = DUE, completion_rule } = {}) {
  const args = { file_id: "900", action, message, assignees, ...(due_at ? { due_at } : {}), ...(completion_rule ? { completion_rule } : {}) };
  const staged = await tool(world, "box_create_task", args);
  assert.equal(staged.result.isError, undefined, `staged: ${staged.raw}`);
  assert.equal(staged.json.staged, true, staged.raw);
  return staged.json;
}

const approve = (world, id) => page(world, `${REVIEW}/${id}/approve`, { method: "POST", body: {} });
const cardOf = (world, id) => page(world, `${REVIEW}/${id}`);

/* ---------------------------------------------------------------- the surface */

test("the phase-2b tools appear only when asked for, and the reads are FREE (no card, no write)", async () => {
  const home = await makeHome();
  const box = fakeBox({
    tasks: [{ id: "1", action: "review", message: "Old task", completion_rule: "all_assignees", due_at: null }],
    assignments: { 1: [{ assignment_id: "a0", user_id: "u-alex", login: ALEX.login, name: ALEX_BOX_NAME }] },
    comments: [{ id: "12", message: "hello", tagged_message: "hello", created_by: { login: "x" }, created_at: "2026-12-01T00:00:00Z" }],
  });
  const world = await startWorld({ home, box });
  const listed = (await world.mcp.client.listTools()).tools.map((entry) => entry.name).sort();
  assert.deepEqual(listed, [
    "box_comment", "box_create_task", "box_download", "box_file_comments",
    "box_file_tasks", "box_list", "box_search", "box_task_assignments",
  ].sort());
  assert.deepEqual([...M.box.BOX_FILES_TASK_TOOL_NAMES].sort(), [
    "box_comment", "box_create_task", "box_file_comments", "box_file_tasks", "box_task_assignments",
  ].sort(), "the exported surface is the published one");

  const tasks = await tool(world, "box_file_tasks", { file_id: "900" });
  assert.equal(tasks.result.isError, undefined, tasks.raw);
  assert.equal(tasks.json.file_id, "900");
  assert.deepEqual(tasks.json.tasks, [
    { id: "1", action: "review", message: "Old task", completion_rule: "all_assignees", due_at: null },
  ]);
  assert.equal(tasks.raw.includes("\n  "), false, "the read answers COMPACT JSON");

  const assignments = await tool(world, "box_task_assignments", { task_id: "1" });
  assert.equal(assignments.result.isError, undefined, assignments.raw);
  assert.deepEqual(assignments.json.assignments.map((entry) => entry.login), [ALEX.login]);
  assert.equal(assignments.json.assignments[0].name, ALEX_BOX_NAME);

  const comments = await tool(world, "box_file_comments", { file_id: "900" });
  assert.equal(comments.result.isError, undefined, comments.raw);
  assert.deepEqual(comments.json.comments.map((entry) => entry.message), ["hello"]);

  // A mount that does NOT ask for them keeps exactly its phase-1 surface: the phase-2b tools are a flag,
  // not a silent addition to a door that was pinned when it shipped.
  const quiet = await startWorld({ home: await makeHome(), box: fakeBox(), taskTools: false });
  const quietNames = (await quiet.mcp.client.listTools()).tools.map((entry) => entry.name).sort();
  assert.deepEqual(quietNames, ["box_download", "box_list", "box_search"]);

  // The comment read asks for exactly the fields the plan names.
  const commentCall = box.calls.find((call) => call.pathname === "/2.0/files/900/comments");
  assert.equal(commentCall.query.get("fields"), "message,tagged_message,created_by,created_at");

  assert.deepEqual(box.writes(), [], "a read tool wrote nothing");
  assert.equal(M.store.listPendingRecords({ crowHome: home }).records.length, 0, "and staged nothing");
});

test("ids must be numeric: a non-numeric id never reaches a Box URL", async () => {
  const home = await makeHome();
  const box = fakeBox();
  const world = await startWorld({ home, box });
  const bad = await tool(world, "box_file_tasks", { file_id: "../users" });
  assert.equal(bad.result.isError, true);
  assert.equal(bad.json.error, "not_found");
  assert.deepEqual(box.calls, [], "nothing was asked of Box");
});

/* ------------------------------------------------------------------- staging */

test("box_create_task only STAGES: one sealed record, and not one write to Box", async () => {
  const home = await makeHome();
  const box = fakeBox();
  const world = await startWorld({ home, box });

  const staged = await stageTask(world, { assignees: [SAM.name, ALEX.name] });
  assert.match(staged.id, /^[0-9a-f]{32}$/);
  assert.match(staged.review_url, /^\/dashboard\/box-files\/pending\/[0-9a-f]{32}$/);
  assert.match(staged.message, /Nothing has been written to Box/);
  assert.equal(/\bsaved\b|\bdone\b/i.test(staged.message), false, "the tool never claims it happened");

  const record = M.store.readPendingRecord({ crowHome: home, id: staged.id }).record;
  assert.equal(record.op, "task");
  assert.deepEqual(record.target, {
    file_id: "900",
    action: "review",
    message: MESSAGE,
    due_at: DUE,
    completion_rule: "all_assignees",
    assignees: [ALEX.login, SAM.login], // SORTED: one set of people, one seal
  });
  assert.deepEqual(box.writes(), [], "staging wrote nothing to Box");
  // ...but it DID run the dry run, which is a read of the file's tasks.
  assert.ok(box.calls.some((call) => call.pathname === "/2.0/files/900/tasks"), "the dry run read the file's tasks");
});

test("the same task twice is one staged record (idempotent staging)", async () => {
  const home = await makeHome();
  const world = await startWorld({ home, box: fakeBox() });
  const first = await stageTask(world);
  const second = await stageTask(world, { assignees: [SAM.name, ALEX.name] });
  assert.equal(second.id, first.id);
  assert.equal(M.store.listPendingRecords({ crowHome: home }).records.length, 1);
});

test("an assignee who is not in the address book is refused, and nothing is staged", async () => {
  const home = await makeHome();
  const box = fakeBox();
  const world = await startWorld({ home, box });
  const miss = await tool(world, "box_create_task", {
    file_id: "900", action: "review", message: MESSAGE, assignees: [ALEX.name, "nobody@example.com"],
  });
  assert.equal(miss.result.isError, true);
  assert.equal(miss.json.error, "not_in_address_book");
  assert.match(miss.raw, /not in the Box address book/);
  assert.equal(M.store.listPendingRecords({ crowHome: home }).records.length, 0, "nothing was staged");
  assert.deepEqual(box.writes(), []);

  // An address book with no entry at all is the same refusal: a login is never guessed.
  const empty = await makeHome({ people: [] });
  const emptyWorld = await startWorld({ home: empty, box: fakeBox() });
  const guessed = await tool(emptyWorld, "box_create_task", {
    file_id: "900", action: "review", message: MESSAGE, assignees: [ALEX.name],
  });
  assert.equal(guessed.result.isError, true);
  assert.equal(guessed.json.error, "not_in_address_book");
});

test("the root folder is refused, and a due date that is not a real day is refused", async () => {
  const home = await makeHome();
  const world = await startWorld({ home, box: fakeBox() });
  const root = await tool(world, "box_create_task", { file_id: "0", action: "review", message: MESSAGE, assignees: [ALEX.name] });
  assert.equal(root.result.isError, true);
  assert.match(root.raw, /root folder/i);

  const badDate = await tool(world, "box_create_task", {
    file_id: "900", action: "review", message: MESSAGE, due_at: "2026-02-30", assignees: [ALEX.name],
  });
  assert.equal(badDate.result.isError, true);
  assert.equal(badDate.json.error, "due_at");
  const notADate = await tool(world, "box_create_task", {
    file_id: "900", action: "review", message: MESSAGE, due_at: "20 December", assignees: [ALEX.name],
  });
  assert.equal(notADate.result.isError, true);
  assert.equal(M.store.listPendingRecords({ crowHome: home }).records.length, 0);
});

/* ----------------------------------------------------------------- the dry run */

test("a task already on the file for the same people is a duplicate: refused, nothing staged", async () => {
  const home = await makeHome();
  const box = fakeBox({
    tasks: [{ id: "31", action: "review", message: MESSAGE, completion_rule: "all_assignees", due_at: null }],
    assignments: {
      31: [
        { assignment_id: "a1", user_id: "u-alex", login: ALEX.login, name: ALEX_BOX_NAME },
        { assignment_id: "a2", user_id: "u-sam", login: SAM.login, name: "Sam Lee" },
      ],
    },
  });
  const world = await startWorld({ home, box });
  const duplicate = await tool(world, "box_create_task", {
    file_id: "900", action: "review", message: `  ${MESSAGE}  `, assignees: [SAM.name, ALEX.name],
  });
  assert.equal(duplicate.result.isError, true, duplicate.raw);
  assert.equal(duplicate.json.error, "duplicate_task");
  assert.match(duplicate.raw, /already on that file/);
  assert.equal(M.store.listPendingRecords({ crowHome: home }).records.length, 0, "nothing was staged");
  assert.deepEqual(box.writes(), []);
});

test("the same message for different people is 'half-assigned', and the answer names who differs", async () => {
  const home = await makeHome();
  const box = fakeBox({
    tasks: [{ id: "31", action: "review", message: MESSAGE, completion_rule: "all_assignees", due_at: null }],
    assignments: { 31: [{ assignment_id: "a2", user_id: "u-sam", login: SAM.login, name: "Sam Lee" }] },
  });
  const world = await startWorld({ home, box });
  const half = await tool(world, "box_create_task", {
    file_id: "900", action: "review", message: MESSAGE, assignees: [ALEX.name],
  });
  assert.equal(half.result.isError, true, half.raw);
  assert.equal(half.json.error, "half_assigned");
  // `+` is somebody the request would add, `-` somebody the existing task has and the request does not.
  assert.ok(half.raw.includes("+Alex Smith"), half.raw);
  assert.ok(half.raw.includes("-Sam Lee"), half.raw);
  assert.equal(M.store.listPendingRecords({ crowHome: home }).records.length, 0);
});

/* ------------------------------------------------------------------ the card */

test("the card shows the approved task line, the rule, Box's display names, the words and the warning", async () => {
  const home = await makeHome();
  const box = fakeBox({
    collaborations: [{ id: "u-sam", login: SAM.login, name: SAM_BOX_NAME }],
  });
  const world = await startWorld({ home, box });
  const staged = await stageTask(world, { completion_rule: "any_assignee" });

  const card = await cardOf(world, staged.id);
  assert.equal(card.status, 200);
  // Every person is `Name (login)`: Box's own name for Alex, and the LOGIN that says which person it is.
  const sentence = COPY.en.cardTaskReview
    .replace("{people}", `${ALEX_BOX_NAME} (${ALEX.login}), ${SAM.name} (${SAM.login})`)
    .replace("{file}", "Contract.docx")
    .replace("{date}", DUE);
  assert.ok(card.text.includes(sentence), `the task line: ${card.text.slice(0, 700)}`);
  assert.ok(card.text.includes(COPY.en.taskRuleAny), "the rule the request chose");
  assert.equal(card.text.includes(COPY.en.taskRuleAll), false, "and not the other one");
  assert.ok(card.text.includes(MESSAGE), "the exact words");
  assert.ok(card.text.includes(COPY.en.notifyWarning), "the warning that Box emails each person");
  assert.ok(card.text.includes(COPY.en.approve));
  assert.ok(card.text.includes(COPY.en.notNow));
  assert.equal(card.text.includes("Alex Smith"), false, "Alex's address-book name is NOT what Box calls him");
});

test("a task with no due date is shown without the 'by {date}' clause", async () => {
  const home = await makeHome();
  const world = await startWorld({ home, box: fakeBox() });
  const staged = await stageTask(world, { due_at: null, assignees: [ALEX.name] });
  const card = await cardOf(world, staged.id);
  const sentence = COPY.en.cardTaskReviewNoDate
    .replace("{people}", `${ALEX_BOX_NAME} (${ALEX.login})`)
    .replace("{file}", "Contract.docx");
  assert.ok(card.text.includes(sentence), card.text.slice(0, 700));
  assert.equal(card.text.includes("by ."), false, "never a sentence with an empty date");
});

/* ---------------------------------------------------------------- the approve */

test("approve creates ONE task, then one assignment per person IN ORDER, then checks it in Box", async () => {
  const home = await makeHome();
  const box = fakeBox();
  const world = await startWorld({ home, box });
  const staged = await stageTask(world, { assignees: [SAM.name, ALEX.name], completion_rule: "any_assignee" });
  box.calls.length = 0;

  const res = await approve(world, staged.id);
  assert.equal(res.status, 303, res.text.slice(0, 400));

  const taskPost = box.calls.filter((call) => call.method === "POST" && call.pathname === "/2.0/tasks");
  assert.equal(taskPost.length, 1, "exactly one task");
  const sent = JSON.parse(String(taskPost[0].body));
  assert.deepEqual(sent, {
    item: { type: "file", id: "900" },
    action: "review",
    message: MESSAGE,
    due_at: `${DUE}T23:59:59Z`,
    completion_rule: "any_assignee",
  });

  const assignmentPosts = box.calls.filter((call) => call.method === "POST" && call.pathname === "/2.0/task_assignments");
  assert.deepEqual(
    assignmentPosts.map((call) => JSON.parse(String(call.body)).assign_to.login),
    [ALEX.login, SAM.login],
    "one assignment each, in the order the seal holds them",
  );
  for (const call of assignmentPosts) {
    assert.deepEqual(JSON.parse(String(call.body)).task, { type: "task", id: "7001" });
  }
  assert.ok(box.calls.some((call) => call.method === "GET" && call.pathname === "/2.0/tasks/7001/assignments"), "the assignees are read BACK");
  assert.ok(
    box.calls.some((call) => call.method === "GET" && call.pathname === "/2.0/tasks/7001"),
    "and the task ITSELF is read back (its words, its rule, its due date)",
  );

  const card = await cardOf(world, staged.id);
  assert.ok(card.text.includes(COPY.en.done), card.text.slice(0, 500));
  assert.equal(M.store.readPendingRecord({ crowHome: home, id: staged.id }).record.state, "done");
});

test("a task with no due date sends no due_at at all", async () => {
  const home = await makeHome();
  const box = fakeBox();
  const world = await startWorld({ home, box });
  const staged = await stageTask(world, { due_at: null, assignees: [ALEX.name] });
  box.calls.length = 0;
  await approve(world, staged.id);
  const taskPost = box.calls.find((call) => call.method === "POST" && call.pathname === "/2.0/tasks");
  const sent = JSON.parse(String(taskPost.body));
  assert.equal(Object.hasOwn(sent, "due_at"), false, "no due date means no due_at key");
  assert.equal(sent.completion_rule, "all_assignees", "the default rule is sent explicitly");
});

test("an assignment that fails mid-way STOPS: 'check in Box', no retry, no re-send, no delete", async () => {
  const home = await makeHome();
  const box = fakeBox({ failAssignmentFor: SAM.login });
  const world = await startWorld({ home, box });
  const staged = await stageTask(world, { assignees: [ALEX.name, SAM.name] });
  box.calls.length = 0;

  const res = await approve(world, staged.id);
  assert.equal(res.status, 303, res.text.slice(0, 300));

  const assignmentPosts = box.calls.filter((call) => call.method === "POST" && call.pathname === "/2.0/task_assignments");
  assert.deepEqual(
    assignmentPosts.map((call) => JSON.parse(String(call.body)).assign_to.login),
    [ALEX.login, SAM.login],
    "Alex, then Sam's ONE attempt — and nothing after it",
  );
  assert.equal(box.calls.filter((call) => call.method === "DELETE").length, 0, "the task is never deleted");
  assert.equal(box.calls.filter((call) => call.method === "POST" && call.pathname === "/2.0/tasks").length, 1, "and never created twice");

  const card = await cardOf(world, staged.id);
  assert.ok(card.text.includes(COPY.en.checkInBox), card.text.slice(0, 500));
  assert.equal(card.text.includes(COPY.en.done), false, "never 'Done' when part of it failed");
  assert.equal(M.store.readPendingRecord({ crowHome: home, id: staged.id }).record.state, "check_in_box");
});

test("a read-back that is not the sealed set is 'check in Box', never 'Done'", async () => {
  const home = await makeHome();
  const box = fakeBox({ dropAssignmentFor: SAM.login });
  const world = await startWorld({ home, box });
  const staged = await stageTask(world, { assignees: [ALEX.name, SAM.name] });

  await approve(world, staged.id);
  const card = await cardOf(world, staged.id);
  assert.ok(card.text.includes(COPY.en.checkInBox), card.text.slice(0, 500));
  assert.equal(M.store.readPendingRecord({ crowHome: home, id: staged.id }).record.state, "check_in_box");
});

test("a duplicate that appeared between staging and approval stops the approve", async () => {
  const home = await makeHome();
  const box = fakeBox();
  const world = await startWorld({ home, box });
  const staged = await stageTask(world, { assignees: [ALEX.name] });

  // Somebody made the very same task in Box while the owner was looking at the card.
  box.tasks.push({ id: "44", action: "review", message: MESSAGE, completion_rule: "all_assignees", due_at: null });
  box.assignments.set("44", [{ assignment_id: "a9", user_id: "u-alex", login: ALEX.login, name: ALEX_BOX_NAME }]);
  box.calls.length = 0;

  const res = await approve(world, staged.id);
  assert.equal(res.status, 303, res.text.slice(0, 300));
  assert.deepEqual(box.writes(), [], "nothing was sent");
  const card = await cardOf(world, staged.id);
  const sentence = COPY.en.duplicateTask.replace("{file}", "Contract.docx");
  assert.ok(card.text.includes(sentence), card.text.slice(0, 600));
  assert.equal(M.store.readPendingRecord({ crowHome: home, id: staged.id }).record.state, "failed");
});

test("a half-assigned task found at approval shows the people who differ", async () => {
  const home = await makeHome();
  const box = fakeBox();
  const world = await startWorld({ home, box });
  const staged = await stageTask(world, { assignees: [ALEX.name] });
  box.tasks.push({ id: "44", action: "review", message: MESSAGE, completion_rule: "all_assignees", due_at: null });
  box.assignments.set("44", [{ assignment_id: "a9", user_id: "u-sam", login: SAM.login, name: "Sam Lee" }]);
  box.calls.length = 0;

  await approve(world, staged.id);
  const card = await cardOf(world, staged.id);
  // Words, not symbols: `adds` is somebody the request would add, `missing` somebody the existing task
  // has and the request does not.
  const sentence = COPY.en.halfAssigned
    .replace("{file}", "Contract.docx")
    .replace("{diff}", `adds ${ALEX_BOX_NAME} (${ALEX.login}); missing ${SAM.name} (${SAM.login})`);
  assert.ok(card.text.includes(sentence), card.text.slice(0, 700));
  assert.deepEqual(box.writes(), []);
});

test("a double approve writes ONE task", async () => {
  const home = await makeHome();
  const box = fakeBox({ postDelayMs: 60 });
  const world = await startWorld({ home, box });
  const staged = await stageTask(world, { assignees: [ALEX.name] });
  box.calls.length = 0;
  const [first, second] = await Promise.all([approve(world, staged.id), approve(world, staged.id)]);
  assert.deepEqual([first.status, second.status].sort(), [303, 409], "the second click is refused in fixed words");
  assert.equal(box.calls.filter((call) => call.method === "POST" && call.pathname === "/2.0/tasks").length, 1);
});

test("a record whose message was edited after staging writes nothing", async () => {
  const home = await makeHome();
  const box = fakeBox();
  const world = await startWorld({ home, box });
  const staged = await stageTask(world, { assignees: [ALEX.name] });
  const path = M.store.boxPendingRecordPath(home, staged.id);
  const doc = JSON.parse(readFileSync(path, "utf8"));
  doc.target.message = "Something the owner never saw.";
  writeFileSync(path, JSON.stringify(doc, null, 2));
  box.calls.length = 0;

  await approve(world, staged.id);
  assert.deepEqual(box.writes(), [], "a seal that does not verify sends nothing");
  const card = await cardOf(world, staged.id);
  assert.equal(card.text.includes(COPY.en.done), false);
});

/* ---------------------------------------------------------------- the caps */

test("the 20-request cap is shared with the file writes", async () => {
  const home = await makeHome();
  const box = fakeBox();
  const world = await startWorld({ home, box });
  for (let i = 0; i < M.store.BOX_PENDING_MAX_OPEN - 1; i += 1) {
    const staged = await M.store.stagePendingWrite({
      crowHome: home, op: "create_folder", target: { parent_id: "500", name: `F${i}` },
      requestedBy: { kind: "owner", label: "Box tools" }, now: NOW, notify: null,
    });
    assert.equal(staged.ok, true, JSON.stringify(staged));
  }
  // The twentieth slot is the task's.
  const stagedTask = await stageTask(world, { assignees: [ALEX.name] });
  assert.ok(stagedTask.id);
  // And the next file write is refused: one cap for every Box change waiting for the owner.
  const over = await M.store.stagePendingWrite({
    crowHome: home, op: "create_folder", target: { parent_id: "500", name: "One too many" },
    requestedBy: { kind: "owner", label: "Box tools" }, now: NOW, notify: null,
  });
  assert.equal(over.ok, false);
  assert.equal(over.code, "caps");
});

/* --------------------------------------- who is still there at the owner's yes (round 2) */

/**
 * The owner's address book is a FILE, and a file can be corrected between staging and the yes. An
 * assignee who has been taken off it must not be assigned (Box emails them), so Approve re-reads the
 * list and refuses — in the approved words, naming the person from the sealed record.
 */
test("an assignee removed from the address book after staging is refused at approve", async () => {
  const home = await makeHome();
  const box = fakeBox();
  const world = await startWorld({ home, box });
  const staged = await stageTask(world, { assignees: [ALEX.name, SAM.name] });

  // The owner takes Alex off the list while the card waits.
  writeFileSync(M.people.boxPeoplePath(home), `${JSON.stringify([SAM], null, 2)}\n`, { mode: 0o600 });
  box.calls.length = 0;

  const res = await approve(world, staged.id);
  assert.equal(res.status, 303, res.text.slice(0, 300));
  assert.deepEqual(box.writes(), [], "nobody was assigned, and nothing was created");
  const card = await cardOf(world, staged.id);
  const sentence = COPY.en.notInAddressBook.replace("{name}", ALEX.login);
  assert.ok(card.text.includes(sentence), card.text.slice(0, 700));
  const record = M.store.readPendingRecord({ crowHome: home, id: staged.id }).record;
  assert.equal(record.state, "failed");
  assert.equal(record.result.code, "not_in_address_book");
});

/**
 * An assignment is an email Box sends, so every assignee must be somebody the file's OWN parent folder
 * reaches (a collaboration, or the folder's owner) — the same read a comment makes for its mentions.
 */
test("an assignee who cannot see the file is refused at staging, and nothing is staged", async () => {
  const home = await makeHome();
  // The folder knows Alex (its owner) and nobody else: Sam is on the address book only.
  const box = fakeBox({ collaborations: [] });
  const world = await startWorld({ home, box });

  const refused = await tool(world, "box_create_task", {
    file_id: "900", action: "review", message: MESSAGE, assignees: [ALEX.name, SAM.name],
  });
  assert.equal(refused.result.isError, true, refused.raw);
  assert.equal(refused.json.error, "not_collaborator", refused.raw);
  assert.ok(refused.raw.includes(SAM.name), `the refusal names the person: ${refused.raw}`);
  assert.equal(M.store.listPendingRecords({ crowHome: home }).records.length, 0, "nothing was staged");
  assert.deepEqual(box.writes(), []);
  // The staging check is the same read the approval makes: the file's own parent folder.
  assert.ok(box.calls.some((call) => call.pathname === "/2.0/folders/500/collaborations"), "the file's folder was read");
});

test("an assignee who loses access to the folder between staging and approve is refused, nothing sent", async () => {
  const home = await makeHome();
  const box = fakeBox();
  const world = await startWorld({ home, box });
  const staged = await stageTask(world, { assignees: [ALEX.name, SAM.name] });

  // Sam's collaboration is taken away in Box while the card waits.
  box.collaborations.length = 0;
  box.calls.length = 0;

  await approve(world, staged.id);
  assert.deepEqual(box.writes(), [], "nothing was posted to Box at all");
  const card = await cardOf(world, staged.id);
  const sentence = COPY.en.notCollaborator.replace("{name}", SAM.name);
  assert.ok(card.text.includes(sentence), card.text.slice(0, 700));
  const record = M.store.readPendingRecord({ crowHome: home, id: staged.id }).record;
  assert.equal(record.state, "failed");
  assert.equal(record.result.code, "not_collaborator");
});

/** A task's words are the owner's words: an invisible character in them is never meant. */
test("a task message with an invisible, format or separator character is refused at staging", async () => {
  const home = await makeHome();
  const box = fakeBox();
  const world = await startWorld({ home, box });
  for (const [label, char] of [
    ["a bidi override", "\u202E"],
    ["a zero-width space", "\u200B"],
    ["a line separator", "\u2028"],
    ["a paragraph separator", "\u2029"],
    ["a carriage return", "\r"],
    ["a C1 control", "\u0085"],
  ]) {
    const refused = await tool(world, "box_create_task", {
      file_id: "900", action: "review", message: `Please look${char}now.`, assignees: [ALEX.name],
    });
    assert.equal(refused.result.isError, true, `${label}: ${refused.raw}`);
    assert.equal(refused.json.error, "message", label);
  }
  assert.equal(M.store.listPendingRecords({ crowHome: home }).records.length, 0);
  assert.deepEqual(box.writes(), []);
});

test("the card shows a task's people with every invisible character escaped, and with their logins", async () => {
  const home = await makeHome();
  // A Box display name is not the owner's to control: U+202E here would reverse what follows it.
  const box = fakeBox({ collaborations: [{ id: "u-sam", login: SAM.login, name: "Sam\u202ELee" }] });
  const world = await startWorld({ home, box });
  const staged = await stageTask(world, { assignees: [SAM.name] });

  const card = await cardOf(world, staged.id);
  assert.equal(card.text.includes("\u202E"), false, "the raw bidi override never reaches the page");
  assert.ok(card.text.includes("Sam\\u202ELee"), `it is drawn as an escape: ${card.text.slice(0, 800)}`);
  assert.ok(card.text.includes(`(${SAM.login})`), "and the login says which person it is");
});

/* ---------------------------------------------------- reading every page (C6/C7) */

/** One file's tasks, `count` of them, every message different unless `duplicateAt` says otherwise. */
const manyTasks = (count, { duplicateAt = -1, message = MESSAGE } = {}) => Array.from({ length: count }, (_unused, i) => ({
  id: String(i + 1),
  action: "review",
  message: i === duplicateAt ? message : `Task number ${i + 1}`,
  completion_rule: "all_assignees",
  due_at: null,
}));

/**
 * Box pages a list at 100. A dry run that read only the first page would call a duplicate sitting on page
 * 2 "new" and stage a second copy of a task somebody already made.
 */
test("the task dry run reads every page of the file's tasks", async () => {
  const home = await makeHome();
  const box = fakeBox({
    tasks: manyTasks(150, { duplicateAt: 130 }),
    assignments: {
      131: [
        { assignment_id: "a1", user_id: "u-alex", login: ALEX.login, name: ALEX_BOX_NAME },
        { assignment_id: "a2", user_id: "u-sam", login: SAM.login, name: SAM_BOX_NAME },
      ],
    },
  });
  const world = await startWorld({ home, box });

  const duplicate = await tool(world, "box_create_task", {
    file_id: "900", action: "review", message: MESSAGE, assignees: [ALEX.name, SAM.name],
  });
  assert.equal(duplicate.result.isError, true, duplicate.raw);
  assert.equal(duplicate.json.error, "duplicate_task", "the copy on page 2 was found");
  const offsets = box.calls
    .filter((call) => call.pathname === "/2.0/files/900/tasks")
    .map((call) => call.query.get("offset") || "0");
  assert.ok(offsets.includes("100"), `the second page was read: ${JSON.stringify(offsets)}`);
  assert.equal(M.store.listPendingRecords({ crowHome: home }).records.length, 0, "nothing was staged");
});

test("a file with more tasks than one dry run may read is refused at staging as 'check in Box'", async () => {
  const home = await makeHome();
  const box = fakeBox({ tasks: manyTasks(1001) });
  const world = await startWorld({ home, box });

  const refused = await tool(world, "box_create_task", {
    file_id: "900", action: "review", message: MESSAGE, assignees: [ALEX.name],
  });
  assert.equal(refused.result.isError, true, refused.raw);
  assert.equal(refused.json.error, "read_back", refused.raw);
  assert.ok(refused.raw.includes("Check it in Box"), `the approved 'check in Box' sentence: ${refused.raw}`);
  assert.equal(M.store.listPendingRecords({ crowHome: home }).records.length, 0, "nothing was staged");
  assert.deepEqual(box.writes(), []);

  // The cap is "more than a thousand", not "a thousand": a file at the cap is still read whole.
  const atCap = fakeBox({ tasks: manyTasks(1000) });
  const worldAtCap = await startWorld({ home: await makeHome(), box: atCap });
  const staged = await tool(worldAtCap, "box_create_task", {
    file_id: "900", action: "review", message: MESSAGE, assignees: [ALEX.name],
  });
  assert.equal(staged.result.isError, undefined, staged.raw);
  assert.equal(staged.json.staged, true);
});

/** A task's assignments are paged by Box too, so the read tool walks every page of them. */
test("the task assignments read follows every page as well", async () => {
  const home = await makeHome();
  const box = fakeBox({
    tasks: [{ id: "1", action: "review", message: "An old task", completion_rule: "all_assignees", due_at: null }],
    assignments: {
      1: Array.from({ length: 150 }, (_unused, i) => ({
        assignment_id: `a${i}`, user_id: `u${i}`, login: `person${i}@example.com`, name: `Person ${i}`,
      })),
    },
  });
  const world = await startWorld({ home, box });

  const read = await tool(world, "box_task_assignments", { task_id: "1" });
  assert.equal(read.result.isError, undefined, read.raw);
  assert.equal(read.json.assignments.length, 150, "every page, not just the first hundred");
  const offsets = box.calls
    .filter((call) => call.pathname === "/2.0/tasks/1/assignments")
    .map((call) => call.query.get("offset") || "0");
  assert.ok(offsets.includes("100"), `the second page was read: ${JSON.stringify(offsets)}`);
});

/**
 * The task Crow created must come BACK as the task it sealed: the words, the action, the completion rule
 * and the due date (compared by its date part, because Box answers an instant).
 */
test("a task whose read-back differs from the sealed values is 'check in Box', never 'Done'", async () => {
  const cases = [
    ["the message", () => ({ message: "Something the owner never saw." })],
    ["the action", () => ({ action: "complete" })],
    ["the completion rule", () => ({ completion_rule: "any_assignee" })],
    ["the due date", () => ({ due_at: "2027-01-01T23:59:59Z" })],
  ];
  for (const [label, detailOverride] of cases) {
    const home = await makeHome();
    const box = fakeBox({ detailOverride });
    const world = await startWorld({ home, box });
    const staged = await stageTask(world, { assignees: [ALEX.name], completion_rule: "all_assignees" });
    box.calls.length = 0;

    await approve(world, staged.id);
    const card = await cardOf(world, staged.id);
    assert.ok(card.text.includes(COPY.en.checkInBox), `${label}: ${card.text.slice(0, 600)}`);
    assert.equal(card.text.includes(COPY.en.done), false, `${label}: never Done`);
    assert.equal(M.store.readPendingRecord({ crowHome: home, id: staged.id }).record.state, "check_in_box", label);
  }
});

/* ---------------------- the people who differ are WORDS, not symbols (round 3) */

/**
 * The owner approved these four rows "as proposed" (EN and ES verbatim): the half-assigned diff says
 * who the request would ADD and who it MISSES in words, the two parts joined with "; " and either one
 * left out when it is empty; and the date-less task line is the approved sentence without its "by
 * {date}" clause.
 */
const APPROVED_ROW_3 = Object.freeze({
  "boxFiles.diffAdds": { en: "adds {names}", es: "agrega a {names}" },
  "boxFiles.diffMissing": { en: "missing {names}", es: "falta {names}" },
  "boxFiles.cardTaskReviewNoDate": { en: "Ask {people} to review {file}.", es: "Pedir a {people} que revisen {file}." },
  "boxFiles.cardTaskCompleteNoDate": { en: "Ask {people} to complete {file}.", es: "Pedir a {people} que completen {file}." },
});

/** The Spanish dashboard: the same session, with the login pages' language cookie. */
const SPANISH = Object.freeze({ token: null, headers: { cookie: "crow_session=session-a; crow_lang=es" } });

test("the diff and the no-due-date sentences are the approved rows, EN and ES verbatim", async () => {
  const { translations } = await import("../servers/gateway/dashboard/shared/i18n.js");
  for (const [key, approved] of Object.entries(APPROVED_ROW_3)) {
    assert.ok(translations[key], `${key} is missing from the i18n table`);
    assert.equal(translations[key].en, approved.en, `${key} en`);
    assert.equal(translations[key].es, approved.es, `${key} es`);
  }
  // The page's own table reads the same rows (nothing is written at render time).
  assert.equal(COPY.en.diffAdds, APPROVED_ROW_3["boxFiles.diffAdds"].en);
  assert.equal(COPY.es.diffAdds, APPROVED_ROW_3["boxFiles.diffAdds"].es);
  assert.equal(COPY.en.diffMissing, APPROVED_ROW_3["boxFiles.diffMissing"].en);
  assert.equal(COPY.es.diffMissing, APPROVED_ROW_3["boxFiles.diffMissing"].es);
  assert.equal(COPY.en.cardTaskReviewNoDate, APPROVED_ROW_3["boxFiles.cardTaskReviewNoDate"].en);
  assert.equal(COPY.es.cardTaskReviewNoDate, APPROVED_ROW_3["boxFiles.cardTaskReviewNoDate"].es);
  assert.equal(COPY.en.cardTaskCompleteNoDate, APPROVED_ROW_3["boxFiles.cardTaskCompleteNoDate"].en);
  assert.equal(COPY.es.cardTaskCompleteNoDate, APPROVED_ROW_3["boxFiles.cardTaskCompleteNoDate"].es);
});

/**
 * A task that appeared between staging and the yes, for other people: the card names who differs in
 * words. The record keeps the two LISTS (not a finished sentence), so the same card can be read in
 * either language — the English approve above, the Spanish read below.
 */
test("a half-assigned refusal says who differs in words, joined with '; ', EN and ES", async () => {
  const home = await makeHome();
  const box = fakeBox();
  const world = await startWorld({ home, box });
  const staged = await stageTask(world, { assignees: [ALEX.name] });
  box.tasks.push({ id: "44", action: "review", message: MESSAGE, completion_rule: "all_assignees", due_at: null });
  box.assignments.set("44", [{ assignment_id: "a9", user_id: "u-sam", login: SAM.login, name: SAM_BOX_NAME }]);
  box.calls.length = 0;

  const res = await approve(world, staged.id);
  assert.equal(res.status, 303, res.text.slice(0, 300));
  assert.deepEqual(box.writes(), [], "nothing was sent");

  const added = `${ALEX_BOX_NAME} (${ALEX.login})`;
  const missing = `${SAM.name} (${SAM.login})`;
  const english = await cardOf(world, staged.id);
  assert.equal(english.status, 200);
  const sentence = COPY.en.halfAssigned
    .replace("{file}", "Contract.docx")
    .replace("{diff}", `adds ${added}; missing ${missing}`);
  assert.ok(english.text.includes(sentence), `the words, not the symbols: ${english.text.slice(0, 800)}`);
  assert.equal(english.text.includes(`+${ALEX_BOX_NAME}`), false, "no '+' side any more");
  assert.equal(english.text.includes(`-${SAM.name}`), false, "no '-' side any more");

  // The same record, read by a Spanish dashboard: the names are the record's, the words are the reader's.
  const spanish = await page(world, `${REVIEW}/${staged.id}`, SPANISH);
  assert.equal(spanish.status, 200);
  const esSentence = COPY.es.halfAssigned
    .replace("{file}", "Contract.docx")
    .replace("{diff}", `agrega a ${added}; falta ${missing}`);
  assert.ok(spanish.text.includes(esSentence), `the Spanish words: ${spanish.text.slice(0, 800)}`);
  assert.match(spanish.text, /<html lang="es">/);

  const record = M.store.readPendingRecord({ crowHome: home, id: staged.id }).record;
  assert.deepEqual(
    record.result.diff,
    { added: [added], missing: [missing] },
    "the record holds the two lists, so the card can say them in either language",
  );
});

/** One-sided: a part with nobody in it is left out, and no separator is left behind. */
test("a diff with only people to add says only 'adds …', and only people missing says only 'missing …'", async () => {
  // ADDED only: the task on the file is for ALEX, the request adds SAM.
  const home = await makeHome();
  const box = fakeBox();
  const world = await startWorld({ home, box });
  const addsOnly = await stageTask(world, { assignees: [ALEX.name, SAM.name] });
  box.tasks.push({ id: "44", action: "review", message: MESSAGE, completion_rule: "all_assignees", due_at: null });
  box.assignments.set("44", [{ assignment_id: "a9", user_id: "u-alex", login: ALEX.login, name: ALEX_BOX_NAME }]);
  await approve(world, addsOnly.id);
  const addedCard = await cardOf(world, addsOnly.id);
  const addedDiff = `adds ${SAM.name} (${SAM.login})`;
  assert.ok(
    addedCard.text.includes(COPY.en.halfAssigned.replace("{file}", "Contract.docx").replace("{diff}", addedDiff)),
    addedCard.text.slice(0, 800),
  );
  assert.equal(addedCard.text.includes("missing"), false, "the empty half is left out, not left blank");

  // MISSING only: the task on the file is for ALEX and SAM, the request names only ALEX.
  const otherHome = await makeHome();
  const otherBox = fakeBox();
  const otherWorld = await startWorld({ home: otherHome, box: otherBox });
  const missingOnly = await stageTask(otherWorld, { assignees: [ALEX.name] });
  otherBox.tasks.push({ id: "45", action: "review", message: MESSAGE, completion_rule: "all_assignees", due_at: null });
  otherBox.assignments.set("45", [
    { assignment_id: "a1", user_id: "u-alex", login: ALEX.login, name: ALEX_BOX_NAME },
    { assignment_id: "a2", user_id: "u-sam", login: SAM.login, name: SAM_BOX_NAME },
  ]);
  await approve(otherWorld, missingOnly.id);
  const missingCard = await cardOf(otherWorld, missingOnly.id);
  const missingDiff = `missing ${SAM.name} (${SAM.login})`;
  assert.ok(
    missingCard.text.includes(COPY.en.halfAssigned.replace("{file}", "Contract.docx").replace("{diff}", missingDiff)),
    missingCard.text.slice(0, 800),
  );
  assert.equal(missingCard.text.includes("adds"), false, "the empty half is left out, not left blank");
  const missingEs = await page(otherWorld, `${REVIEW}/${missingOnly.id}`, SPANISH);
  assert.ok(
    missingEs.text.includes(COPY.es.halfAssigned.replace("{file}", "Contract.docx").replace("{diff}", `falta ${SAM.name} (${SAM.login})`)),
    missingEs.text.slice(0, 800),
  );
  assert.equal(missingEs.text.includes("agrega"), false, "and the Spanish half is left out too");
});

/** A name in the diff is cleaned exactly the way the card cleans every other name. */
test("a name in the diff is cleaned the way the card cleans every name", async () => {
  const home = await makeHome();
  // A Box display name is not the owner's to control: U+202E here would reverse what follows it.
  const box = fakeBox({ collaborations: [{ id: "u-sam", login: SAM.login, name: "Sam\u202ELee" }] });
  const world = await startWorld({ home, box });
  const staged = await stageTask(world, { assignees: [ALEX.name] });
  box.tasks.push({ id: "44", action: "review", message: MESSAGE, completion_rule: "all_assignees", due_at: null });
  box.assignments.set("44", [{ assignment_id: "a9", user_id: "u-sam", login: SAM.login, name: "Sam\u202ELee" }]);
  await approve(world, staged.id);

  const card = await cardOf(world, staged.id);
  assert.equal(card.text.includes("\u202E"), false, "the raw bidi override never reaches the page");
  assert.ok(card.text.includes(`missing Sam\\u202ELee (${SAM.login})`), card.text.slice(0, 800));
});

/* -------------------------------------- the date-less task line (row 2, verified) */

test("a task with no due date is the approved sentence without 'by {date}', EN and ES", async () => {
  const home = await makeHome();
  const world = await startWorld({ home, box: fakeBox() });
  const who = `${ALEX_BOX_NAME} (${ALEX.login})`;

  const review = await stageTask(world, { due_at: null, assignees: [ALEX.name] });
  const english = await cardOf(world, review.id);
  assert.ok(english.text.includes(`Ask ${who} to review Contract.docx.`), english.text.slice(0, 700));
  const spanish = await page(world, `${REVIEW}/${review.id}`, SPANISH);
  assert.ok(spanish.text.includes(`Pedir a ${who} que revisen Contract.docx.`), spanish.text.slice(0, 700));
  assert.equal(spanish.text.includes("antes del"), false, "never 'by' with no date after it");

  const complete = await stageTask(world, { due_at: null, assignees: [ALEX.name], action: "complete" });
  const completeCard = await cardOf(world, complete.id);
  assert.ok(completeCard.text.includes(`Ask ${who} to complete Contract.docx.`), completeCard.text.slice(0, 700));
  const completeEs = await page(world, `${REVIEW}/${complete.id}`, SPANISH);
  assert.ok(completeEs.text.includes(`Pedir a ${who} que completen Contract.docx.`), completeEs.text.slice(0, 700));
});

/* ------------------------- every word that is sent is on the card (round 4) */

const { escapeHtml } = await import("../servers/gateway/dashboard/shared/components.js");
const TASKS = await import("../servers/gateway/box-files/tasks.js");
const APPROVALS = await import("../servers/gateway/box-files/approve.js");

/**
 * The task's words on the card are the OWNER's words on a Box email, so the card may not CUT them: a
 * message at the task's own cap (`BOX_TASK_MESSAGE_MAX`, 1,000) is shown in full, its newline and tab
 * stay real line breaks/tabs (the block is `white-space: pre-wrap`), every other control is a visible
 * `\uXXXX`, and the block only SCROLLS (CSS `max-height` + `overflow:auto`) — never a "show all".
 */
test("a 1,000-character task message is shown whole, newlines and tabs kept", async () => {
  const home = await makeHome();
  const world = await startWorld({ home, box: fakeBox() });
  const lead = "Please read this first.\n\tAnd the detail:\n";
  const message = `${lead}${"z".repeat(TASKS.BOX_TASK_MESSAGE_MAX - lead.length)}`;
  assert.equal(message.length, TASKS.BOX_TASK_MESSAGE_MAX, "a task message at the top of its own cap");

  const staged = await stageTask(world, { assignees: [ALEX.name], message });
  const record = M.store.readPendingRecord({ crowHome: home, id: staged.id }).record;
  assert.equal(record.target.message, message, "the sealed message is the WHOLE message");
  // The one cleaning the card does, and it is the identity for a clean message: a newline stays a
  // newline and a tab stays a tab, so nothing the owner approved is lost or re-spelt.
  assert.equal(APPROVALS.cleanDisplayMessage(record.target.message, TASKS.BOX_TASK_MESSAGE_MAX), message);

  const card = await cardOf(world, staged.id);
  assert.equal(card.status, 200);
  assert.ok(
    card.text.includes(`<div class="msg">${escapeHtml(message)}</div>`),
    `the whole 1,000-character message is in the block: ${card.text.length} bytes of card`,
  );
  assert.equal(card.text.includes("\\u000A"), false, "a newline is never drawn as an escape");
  assert.equal(card.text.includes("\\u0009"), false, "nor a tab");
  assert.match(card.text, /\.msg\s*\{[^}]*max-height:\s*\S+/, "the message block has a max height");
  assert.match(card.text, /\.msg\s*\{[^}]*overflow:\s*auto/, "and scrolls");
  assert.match(card.text, /\.msg\s*\{[^}]*white-space:\s*pre-wrap/, "so a newline is a real line break");
  assert.equal(/show all/i.test(card.text), false, "no 'show all' button: the whole text is already there");
});

/**
 * Two code points that READ like Box's mention markup are not markup... (the same rule as a comment's
 * words: a task message is Box mail to the people assigned).
 */
test("a task message carrying a look-alike @ [ or ] is refused at staging, and again at approve", async () => {
  const home = await makeHome();
  const box = fakeBox();
  const world = await startWorld({ home, box });
  // The reviewed list, exactly: two forms of each of the three markup characters.
  assert.deepEqual(
    [...TASKS.BOX_MESSAGE_LOOKALIKES],
    ["\uFF20", "\uFF3B", "\uFF3D", "\uFE6B", "\uFE47", "\uFE48"],
    "the look-alikes are a fixed, reviewed list",
  );
  for (const char of ["\uFF20", "\uFF3B", "\uFF3D", "\uFE6B", "\uFE47", "\uFE48"]) {
    const refused = await tool(world, "box_create_task", {
      file_id: "900", action: "review", message: `Please look ${char}98765] now.`, assignees: [ALEX.name],
    });
    assert.equal(refused.result.isError, true, `U+${char.codePointAt(0).toString(16).toUpperCase()}: ${refused.raw}`);
    assert.equal(refused.json.error, "message", `U+${char.codePointAt(0).toString(16).toUpperCase()}`);
  }
  assert.equal(M.store.listPendingRecords({ crowHome: home }).records.length, 0, "nothing was staged");
  assert.deepEqual(box.writes(), [], "and nothing was sent");

  // The owner's yes re-checks it too: a record that reached approve with a look-alike writes nothing.
  const record = {
    v: 1,
    id: "d".repeat(32),
    op: "task",
    created_at: new Date(NOW).toISOString(),
    requested_by: { kind: "owner", label: "Box tools" },
    target: {
      file_id: "900", action: "review", message: "Please look \uFE6B98765] now.",
      due_at: null, completion_rule: "all_assignees", assignees: [ALEX.login],
    },
    seal: "",
    state: "open",
    result: null,
    settled_at: null,
  };
  const out = await APPROVALS.approvePendingWrite({ record, client: world.client, crowHome: home, now: NOW });
  assert.equal(out.state, "failed", JSON.stringify(out));
  assert.equal(out.code, "invalid");
  assert.deepEqual(box.writes(), [], "nothing was sent to Box");
});

/* ---------------------------------- a paged read that did not reach the end (round 4) */

/** A client whose one read answers whatever the test says, page by page. */
function readOnlyClient(respond) {
  return {
    boxFetch: async (url) => new Response(JSON.stringify(respond(new URL(String(url), BOX_TEST_API))), {
      status: 200, headers: { "content-type": "application/json" },
    }),
  };
}

/**
 * A dry run can only be trusted over the WHOLE list. Box can end the walk early (a `total_count` that
 * promises more than it hands over) or never end it (the same `next_marker` for ever), and either way
 * the part Crow read could call a duplicate "new". Both are `too_many_tasks`, never a partial answer.
 */
test("a list that ends early, or never ends, is 'too many tasks'", async () => {
  // Box promises 250 tasks but hands back 100 and then an empty page.
  const lying = readOnlyClient((u) => {
    const offset = Number(u.searchParams.get("offset")) || 0;
    return {
      total_count: 250,
      entries: offset === 0 ? Array.from({ length: 100 }, (_unused, i) => ({ id: String(i + 1), message: `Task ${i}` })) : [],
    };
  });
  await assert.rejects(
    () => TASKS.readFileTasks({ client: lying, fileId: "900" }),
    (err) => err && err.code === "too_many_tasks",
    "a total_count larger than what was read is refused",
  );

  // Box answers the SAME marker on every page: the walk would never finish.
  const repeating = readOnlyClient(() => ({ next_marker: "same", entries: [{ id: "1", message: "Task" }] }));
  await assert.rejects(
    () => TASKS.readFileTasks({ client: repeating, fileId: "900" }),
    (err) => err && err.code === "too_many_tasks",
    "a repeating marker is refused",
  );

  // ...and a list that does reach its end still reads whole (the cap itself is not a refusal).
  const honest = readOnlyClient((u) => {
    const offset = Number(u.searchParams.get("offset")) || 0;
    const all = Array.from({ length: 150 }, (_unused, i) => ({ id: String(i + 1), message: `Task ${i}` }));
    return { total_count: all.length, entries: all.slice(offset, offset + 100) };
  });
  assert.equal((await TASKS.readFileTasks({ client: honest, fileId: "900" })).length, 150);
});

/** The same rule end to end: staging answers the approved "check in Box" sentence, never a dry run. */
test("a task list Box never finishes is 'check in Box' at staging, and nothing is staged", async () => {
  const home = await makeHome();
  const inner = fakeBox();
  // A total_count that promises more than the pages hand over.
  const box = {
    ...inner,
    impl: (url, init = {}) => {
      const u = new URL(String(url), BOX_TEST_API);
      if (String(init?.method || "GET").toUpperCase() === "GET" && u.pathname === "/2.0/files/900/tasks") {
        const offset = Number(u.searchParams.get("offset")) || 0;
        const entries = offset === 0
          ? Array.from({ length: 100 }, (_unused, i) => ({ type: "task", id: String(i + 1), message: `Task ${i}` }))
          : [];
        return Promise.resolve(new Response(JSON.stringify({ limit: 100, offset, total_count: 250, entries }), {
          status: 200, headers: { "content-type": "application/json" },
        }));
      }
      return inner.impl(url, init);
    },
  };
  const world = await startWorld({ home, box });
  const refused = await tool(world, "box_create_task", {
    file_id: "900", action: "review", message: MESSAGE, assignees: [ALEX.name],
  });
  assert.equal(refused.result.isError, true, refused.raw);
  assert.equal(refused.json.error, "read_back", refused.raw);
  assert.ok(refused.raw.includes("Check it in Box"), `the approved sentence: ${refused.raw}`);
  assert.equal(M.store.listPendingRecords({ crowHome: home }).records.length, 0, "nothing was staged");
  assert.deepEqual(box.writes(), []);
});

/** The same rule at the owner's yes: a list that cannot be walked whole answers "check in Box". */
test("a task list Box never finishes is 'check in Box' at approve, and nothing is sent", async () => {
  const home = await makeHome();
  const inner = fakeBox();
  let broken = false;
  const box = {
    ...inner,
    impl: (url, init = {}) => {
      const u = new URL(String(url), BOX_TEST_API);
      if (broken && String(init?.method || "GET").toUpperCase() === "GET" && u.pathname === "/2.0/files/900/tasks") {
        const offset = Number(u.searchParams.get("offset")) || 0;
        const entries = offset === 0
          ? Array.from({ length: 100 }, (_unused, i) => ({ type: "task", id: String(i + 1), message: `Task ${i}` }))
          : [];
        return Promise.resolve(new Response(JSON.stringify({ limit: 100, offset, total_count: 250, entries }), {
          status: 200, headers: { "content-type": "application/json" },
        }));
      }
      return inner.impl(url, init);
    },
  };
  const world = await startWorld({ home, box });
  const staged = await stageTask(world, { assignees: [ALEX.name] });
  broken = true;
  box.calls.length = 0;

  const res = await approve(world, staged.id);
  assert.equal(res.status, 303, res.text.slice(0, 400));
  broken = false;

  assert.deepEqual(box.writes(), [], "nothing was sent: a partial list could call a duplicate new");
  const record = M.store.readPendingRecord({ crowHome: home, id: staged.id }).record;
  assert.equal(record.state, "check_in_box", JSON.stringify(record));
  const card = await cardOf(world, staged.id);
  assert.ok(card.text.includes(COPY.en.checkInBox), card.text.slice(0, 700));
  assert.equal(card.text.includes(COPY.en.done), false, "never 'Done'");
});

/* ------------------------------- a read that throws before any Box write (round 4) */

/**
 * A Box read that FAILS before anything was written (the dry run here; a file or folder read in the
 * comment path) settles the request as FAILED with `request_failed` — never left open, never "check in
 * Box", and never claimed for ever: the settle is what releases the claim, so the request can never be
 * approved again.
 */
test("a Box failure on the dry run at approve settles as failed, and a second approve is refused", async () => {
  const home = await makeHome();
  const inner = fakeBox();
  let failDryRun = false;
  const box = {
    ...inner,
    impl: (url, init = {}) => {
      const u = new URL(String(url), BOX_TEST_API);
      if (failDryRun && String(init?.method || "GET").toUpperCase() === "GET" && u.pathname === "/2.0/files/900/tasks") {
        return Promise.resolve(new Response(JSON.stringify({ code: "internal" }), {
          status: 500, headers: { "content-type": "application/json" },
        }));
      }
      return inner.impl(url, init);
    },
  };
  const world = await startWorld({ home, box });
  const staged = await stageTask(world, { assignees: [ALEX.name] });
  failDryRun = true;
  box.calls.length = 0;

  const res = await approve(world, staged.id);
  assert.equal(res.status, 303, res.text.slice(0, 400));
  failDryRun = false;

  assert.deepEqual(box.writes(), [], "nothing was sent to Box");
  const record = M.store.readPendingRecord({ crowHome: home, id: staged.id }).record;
  assert.equal(record.state, "failed", JSON.stringify(record));
  assert.equal(record.result.code, "request_failed");
  assert.equal(M.store.pendingClaimHeld({ crowHome: home, id: staged.id }), false, "the claim ended with the settle");

  const card = await cardOf(world, staged.id);
  assert.ok(card.text.includes(APPROVALS.boxPendingFailureText("request_failed", "en")), card.text.slice(0, 700));
  assert.equal(card.text.includes(COPY.en.done), false, "never 'Done'");

  // A second approve finds a SETTLED request: no claim, no write, no new outcome.
  const callsBefore = box.calls.length;
  const second = await approve(world, staged.id);
  assert.equal(second.status, 303, second.text.slice(0, 300));
  assert.equal(box.calls.length, callsBefore, "the second approve asked Box nothing");
  assert.deepEqual(box.writes(), [], "and still wrote nothing");
  assert.equal(M.store.readPendingRecord({ crowHome: home, id: staged.id }).record.result.code, "request_failed");
});

/* ---------------------------------------------------------------------- the clock */

/**
 * THE CLOCK THIS FILE JUDGES WITH IS THE CLOCK THAT STAMPS ITS REQUESTS.
 *
 * Everything here is staged through the box MCP tools, and `createBoxFilesServer` has no clock seam
 * (`servers/gateway/box-files/mcp.js`; `stagePendingWrite` → `iso(now)` → `Date.now()`), so a staged
 * record's `created_at` is the REAL time while the approval route is handed this file's `NOW`
 * (`startDash`). While NOW was a pinned instant the two drifted apart, and once the real clock had
 * passed NOW by the 7-day pending TTL the tool's own sweep (which runs with the real clock, on the
 * staging path) expired the requests this file stages with its own clock — the shared-cap test went
 * red on a date. Five minutes of slack covers a slow runner and is a thousand times smaller than that
 * TTL, so a clock that falls out of step fails here the day it is introduced.
 */
test("the clock this file judges with is the clock that stamps its requests", async () => {
  const home = await makeHome();
  const box = fakeBox();
  const world = await startWorld({ home, box });
  const staged = await stageTask(world, { assignees: [ALEX.name] });
  const record = M.store.readPendingRecord({ crowHome: home, id: staged.id }).record;
  const stamped = Date.parse(record.created_at);
  assert.ok(Number.isFinite(stamped), `the record carries a time: ${JSON.stringify(record.created_at)}`);
  assert.ok(
    Math.abs(stamped - NOW) <= 5 * 60 * 1000,
    `NOW (${new Date(NOW).toISOString()}) and the staged request (${record.created_at}) are out of step: `
    + "take NOW from Date.now() so staging and the approval route share one clock",
  );
});