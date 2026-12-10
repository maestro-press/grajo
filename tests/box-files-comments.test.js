/**
 * Box files, phase 2b: COMMENTS at `/box-files/mcp` and on the owner's approval page
 * (`servers/gateway/box-files/{mcp,tasks,approve}.js`, `servers/gateway/routes/box-files-pending.js`).
 *
 * A comment is the AI's exact words, and a mention is the ONE thing that makes Box email somebody, so:
 *
 *   - the message carries `@{name}` where the mention goes, every mention appears in it exactly once, and
 *     no other `@{…}` token may appear — a message that disagrees with its mentions is refused while it
 *     is still only a staged request;
 *   - the mention's Box USER ID is read at approval from the FILE'S OWN parent folder's collaborations
 *     (the folder's owner counts too) and NEVER copied from another comment — copying an id is how R4
 *     tagged the wrong person;
 *   - a login that cannot see that folder is "not a collaborator" and NOTHING is posted;
 *   - the comment is read back (`message` / `tagged_message`) before Crow may say "Done";
 *   - the same text on the same file within seven days gets a WARNING on the card, never a refusal.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmScratch } from "./helpers/safe-rm.js";
import { csrfTokenFor } from "./helpers/csrf-token.mjs";

const root = mkdtempSync(join(tmpdir(), "box-files-comments-"));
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
  approvals: await import("../servers/gateway/box-files/approve.js"),
  Client: (await import("@modelcontextprotocol/sdk/client/index.js")).Client,
  Transport: (await import("@modelcontextprotocol/sdk/client/streamableHttp.js")).StreamableHTTPClientTransport,
};

const COPY = M.pending.BOX_FILES_PENDING_COPY;
const REVIEW = M.pending.BOX_FILES_PENDING_PATH;
const BOX_TEST_API = "https://api.box.test/2.0";
// THE REAL CLOCK, never a pinned instant: every record here is staged through the box MCP tools, whose
// `stagePendingWrite` stamps `Date.now()`, and this same NOW is what the approval route judges with. A
// pinned NOW drifts out of step with those records (past it makes the tool's own sweep expire them;
// far-future makes the route read them as past the 7-day TTL). The `DAY` arithmetic below stays
// relative to NOW, so it is right either way.
const NOW = Date.now();
const DAY = 24 * 60 * 60 * 1000;

const ALEX = { name: "Alex Smith", login: "alex@example.com" };
const SAM = { name: "Sam Lee", login: "sam@example.com" };
const ALEX_BOX_NAME = "Alexandra Smith";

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
 * A fake Box for comments: one file in one folder, that folder's collaborations, its comments, and the
 * two writes a comment makes. `dropTaggedMessage` makes the read-back differ from what was sent.
 */
function fakeBox({
  file = { id: "900", type: "file", name: "Contract.docx", parent: { id: "500", type: "folder" } },
  folder = { id: "500", type: "folder", name: "Clients", owned_by: { id: "7", type: "user", login: ALEX.login, name: ALEX_BOX_NAME } },
  collaborations = [],
  comments = [],
  dropTaggedMessage = false,
} = {}) {
  const state = {
    calls: [], file, folder, collaborations,
    comments: comments.map((comment) => ({ ...comment })),
    nextComment: 8001,
    dropTaggedMessage,
  };
  const json = (body, status = 200) => new Response(JSON.stringify(body), {
    status, headers: { "content-type": "application/json" },
  });

  state.impl = async (url, init = {}) => {
    const u = new URL(String(url), BOX_TEST_API);
    const method = String(init?.method || "GET").toUpperCase();
    const call = { url: String(url), pathname: u.pathname, query: u.searchParams, method, init, body: init?.body };
    state.calls.push(call);
    if (u.pathname === "/oauth2/token") {
      return json({ access_token: "access-1", refresh_token: "refresh-1", expires_in: 3600 });
    }
    if (method === "GET" && u.pathname === `/2.0/files/${state.file.id}`) return json(state.file);
    if (method === "GET" && u.pathname === `/2.0/files/${state.file.id}/comments`) {
      return json({ entries: state.comments.map((comment) => ({ type: "comment", ...comment })) });
    }
    if (method === "GET" && u.pathname === `/2.0/folders/${state.folder.id}`) return json(state.folder);
    if (method === "GET" && u.pathname === `/2.0/folders/${state.folder.id}/collaborations`) {
      return json({
        entries: state.collaborations.map((person) => ({
          id: `c-${person.id}`, type: "collaboration", accessible_by: { type: "user", ...person },
        })),
      });
    }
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
      if (state.dropTaggedMessage) comment.tagged_message = comment.message;
      state.comments.push(comment);
      return json(comment, 201);
    }
    const one = /^\/2\.0\/comments\/([0-9]+)$/.exec(u.pathname);
    if (method === "GET" && one) {
      const found = state.comments.find((comment) => String(comment.id) === one[1]);
      return found ? json(found) : json({ code: "not_found" }, 404);
    }
    return json({ code: "not_found" }, 404);
  };

  state.writes = () => state.calls.filter((call) => call.method !== "GET");
  return state;
}

function clientFor({ home, box }) {
  return M.client.createBoxFilesClient({
    crowHome: home, fetchImpl: box.impl, now: () => NOW, notify: async () => {},
    log: { warn() {}, error() {} },
    endpoints: { apiBaseUrl: BOX_TEST_API },
  });
}

async function startMcp({ home, client }) {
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
    () => M.box.createBoxFilesServer({ client, crowHome: home, taskTools: true }),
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
  const sdk = new M.Client({ name: "box-files-comments", version: "0" });
  await sdk.connect(transport);
  sessions.push({ client: sdk, transport });
  return { client: sdk };
}

async function startDash({ home, client }) {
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

async function startWorld({ home, box }) {
  const client = clientFor({ home, box });
  const mcp = await startMcp({ home, client });
  const dash = await startDash({ home, client });
  return { home, box, client, mcp, dash };
}

const text = (result) => (result.content || []).map((entry) => entry.text).join("\n");

async function tool(world, name, args) {
  const result = await world.mcp.client.callTool({ name, arguments: args });
  const raw = text(result);
  let json = null;
  try { json = JSON.parse(raw); } catch { json = null; }
  return { result, raw, json };
}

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

const page = (world, path, { method = "GET", body = {} } = {}) => {
  const params = new URLSearchParams(body);
  params.set("_csrf", csrfTokenFor("session-a"));
  const form = method === "GET" ? null : params.toString();
  const headers = { host: `127.0.0.1:${world.dash.port}`, cookie: "crow_session=session-a" };
  if (form !== null) {
    headers["content-type"] = "application/x-www-form-urlencoded";
    headers["content-length"] = Buffer.byteLength(form);
  }
  return send(world, method, path, headers, form);
};

const approve = (world, id) => page(world, `${REVIEW}/${id}/approve`, { method: "POST" });
const cardOf = (world, id) => page(world, `${REVIEW}/${id}`);

async function stageComment(world, { message, mentions } = {}) {
  const staged = await tool(world, "box_comment", {
    file_id: "900", message, ...(mentions ? { mentions } : {}),
  });
  assert.equal(staged.result.isError, undefined, staged.raw);
  assert.equal(staged.json.staged, true, staged.raw);
  return staged.json;
}

/* ------------------------------------------------------------------- staging */

test("a comment only STAGES, and its record seals the words and the people", async () => {
  const home = await makeHome();
  const box = fakeBox();
  const world = await startWorld({ home, box });
  const staged = await stageComment(world, { message: "A note for the file." });
  const record = M.store.readPendingRecord({ crowHome: home, id: staged.id }).record;
  assert.equal(record.op, "comment");
  assert.deepEqual(record.target, { file_id: "900", message: "A note for the file.", mentions: [] });
  assert.deepEqual(box.writes(), [], "staging wrote nothing to Box");
  assert.match(staged.message, /Nothing has been written to Box/);
});

test("a mention is resolved through the address book, and a malformed @{...} is refused at staging", async () => {
  const home = await makeHome();
  const box = fakeBox({ collaborations: [{ id: "u-sam", login: SAM.login, name: "Sam Lee" }] });
  const world = await startWorld({ home, box });

  const ok = await stageComment(world, { message: `Thanks @{${SAM.login}}, please look.`, mentions: [SAM.login] });
  const record = M.store.readPendingRecord({ crowHome: home, id: ok.id }).record;
  assert.deepEqual(record.target.mentions, [SAM.login], "the mention is the address book's LOGIN, sorted");

  const cases = [
    ["an unclosed token", `Thanks @{${SAM.login}, please look.`, [SAM.login]],
    ["an empty token", "Thanks @{}, please look.", [SAM.login]],
    ["a nested token", `Thanks @{${SAM.login}{x}}, please look.`, [SAM.login]],
    ["a token that is not a mention", `Thanks @{${SAM.login}}, please look.`, []],
    ["a mention that is not in the message", "Thanks, please look.", [SAM.login]],
    ["a mention named twice", `Thanks @{${SAM.login}} and @{${SAM.login}}.`, [SAM.login]],
  ];
  for (const [label, message, mentions] of cases) {
    const refused = await tool(world, "box_comment", { file_id: "900", message, mentions });
    assert.equal(refused.result.isError, true, `${label}: ${refused.raw}`);
    assert.equal(refused.json.error, "mentions", label);
  }
  // A mention the address book does not have is refused before the message is even looked at.
  const unknown = await tool(world, "box_comment", { file_id: "900", message: "Hi @{Nobody}", mentions: ["Nobody"] });
  assert.equal(unknown.json.error, "not_in_address_book", unknown.raw);
  assert.equal(M.store.listPendingRecords({ crowHome: home }).records.length, 1, "only the good one was staged");
});

/* -------------------------------------------------------------- plain comment */

test("a plain comment is posted as `message` and read back: Done", async () => {
  const home = await makeHome();
  const box = fakeBox();
  const world = await startWorld({ home, box });
  const staged = await stageComment(world, { message: "A note for the file." });
  box.calls.length = 0;

  const res = await approve(world, staged.id);
  assert.equal(res.status, 303, res.text.slice(0, 300));
  const posted = box.writes().filter((call) => call.pathname === "/2.0/comments");
  assert.equal(posted.length, 1);
  const body = JSON.parse(String(posted[0].body));
  assert.deepEqual(body, { item: { type: "file", id: "900" }, message: "A note for the file." });
  assert.equal(Object.hasOwn(body, "tagged_message"), false, "a comment without mentions carries no tagged_message");

  const card = await cardOf(world, staged.id);
  assert.ok(card.text.includes(COPY.en.done), card.text.slice(0, 500));
  assert.equal(M.store.readPendingRecord({ crowHome: home, id: staged.id }).record.state, "done");
});

/* -------------------------------------------------------------- mention comment */

test("a mention takes its Box user id from the FILE'S OWN parent folder, never from another comment", async () => {
  const home = await makeHome();
  const box = fakeBox({
    // The person on the folder — and an OLD comment that tags a DIFFERENT id. The old comment's id must
    // play no part: copying it is what tagged the wrong person in R4.
    collaborations: [{ id: "u-sam", login: SAM.login, name: "Sam Lee" }],
    comments: [{
      id: "4001",
      message: "Hi Sam",
      tagged_message: "@[999:Somebody Else] Hi Sam",
      created_by: { id: "7", type: "user", login: ALEX.login, name: ALEX_BOX_NAME },
      created_at: new Date(NOW - 30 * DAY).toISOString(),
    }],
  });
  const world = await startWorld({ home, box });
  const staged = await stageComment(world, { message: `Hi @{${SAM.login}}, please look.`, mentions: [SAM.login] });
  box.calls.length = 0;

  await approve(world, staged.id);
  const posted = box.writes().filter((call) => call.pathname === "/2.0/comments");
  assert.equal(posted.length, 1);
  const body = JSON.parse(String(posted[0].body));
  assert.equal(body.tagged_message, "Hi @[u-sam:Sam Lee], please look.", "the markup is built from the collaboration's id");
  assert.equal(String(posted[0].body).includes("999"), false, "the other comment's id is never copied");
  assert.equal(String(posted[0].body).includes("Somebody Else"), false);
  assert.equal(Object.hasOwn(body, "message"), false, "a tagged comment is posted as tagged_message");

  // The id came from the parent folder of the file that was named.
  assert.ok(box.calls.some((call) => call.pathname === "/2.0/folders/500/collaborations"), "the file's OWN folder was read");
  const card = await cardOf(world, staged.id);
  assert.ok(card.text.includes(COPY.en.done), card.text.slice(0, 500));
});

test("the folder's owner counts as somebody a comment may mention, and the tag carries the owner's own name", async () => {
  const home = await makeHome();
  // The owner is on the folder but NOT in the collaborations list.
  const box = fakeBox({ collaborations: [] });
  const world = await startWorld({ home, box });
  const staged = await stageComment(world, { message: "Note for @{Alex Smith}.", mentions: ["Alex Smith"] });
  box.calls.length = 0;
  await approve(world, staged.id);
  const posted = box.writes().find((call) => call.pathname === "/2.0/comments");
  // The ID comes from the folder's own people; the NAME inside the tag is the ADDRESS BOOK's, never Box's
  // display name for that user (which is a string a colleague can set to anything).
  assert.equal(JSON.parse(String(posted.body)).tagged_message, "Note for @[7:Alex Smith].");
  assert.equal(String(posted.body).includes(ALEX_BOX_NAME), false, "Box's display name is never written into a tag");
  const card = await cardOf(world, staged.id);
  assert.ok(card.text.includes(COPY.en.done), card.text.slice(0, 500));
});

test("a mention of somebody who cannot see the folder is refused, and nothing is posted", async () => {
  const home = await makeHome();
  // Sam is on the owner's list, but the folder only knows Alex: Sam cannot be mentioned.
  const box = fakeBox({ collaborations: [] });
  const world = await startWorld({ home, box });
  const staged = await stageComment(world, { message: `Hi @{${SAM.login}}, please look.`, mentions: [SAM.login] });
  box.calls.length = 0;

  const res = await approve(world, staged.id);
  assert.equal(res.status, 303, res.text.slice(0, 300));
  assert.equal(box.writes().length, 0, "nothing was posted");
  const card = await cardOf(world, staged.id);
  const sentence = COPY.en.notCollaborator.replace("{name}", SAM.name);
  assert.ok(card.text.includes(sentence), card.text.slice(0, 700));
  assert.equal(M.store.readPendingRecord({ crowHome: home, id: staged.id }).record.state, "failed");
});

/* ------------------------------------------------------------------ the card */

test("the card shows the comment line, the display names and the notify warning", async () => {
  const home = await makeHome();
  const box = fakeBox({ collaborations: [{ id: "u-sam", login: SAM.login, name: "Sam Lee" }] });
  const world = await startWorld({ home, box });
  const staged = await stageComment(world, { message: `Hi @{${SAM.login}}, please look.`, mentions: [SAM.login] });

  const card = await cardOf(world, staged.id);
  assert.ok(card.text.includes(COPY.en.cardComment.replace("{file}", "Contract.docx")), card.text.slice(0, 700));
  // Each mentioned person is shown as `Name (login)`: the name says who, the login says WHICH person.
  assert.ok(card.text.includes(`Hi @Sam Lee (${SAM.login}), please look.`), "the mention is shown as the person's name and login");
  assert.equal(card.text.includes("@["), false, "never Box's own markup");
  assert.equal(card.text.includes("@{"), false, "nor the AI's token");
  assert.ok(card.text.includes(COPY.en.notifyWarning), "the warning, because somebody is mentioned");
});

test("the same plain text on the file within seven days gets the repeat warning", async () => {
  const home = await makeHome();
  const box = fakeBox({
    comments: [{
      id: "4001",
      message: "A note for the file.",
      tagged_message: "A note for the file.",
      created_by: { id: "7", type: "user", login: ALEX.login, name: ALEX_BOX_NAME },
      created_at: new Date(NOW - 2 * DAY).toISOString(),
    }],
  });
  const world = await startWorld({ home, box });
  const staged = await stageComment(world, { message: "A note for the file." });
  const card = await cardOf(world, staged.id);
  assert.ok(card.text.includes(COPY.en.repeatComment.replace("{file}", "Contract.docx")), card.text.slice(0, 800));
  assert.equal(card.text.includes(COPY.en.notifyWarning), false, "nobody is emailed for a plain comment");
  // A warning is never a refusal: Approve is still there, and the request is still open.
  assert.ok(card.text.includes(COPY.en.approve));
  assert.equal(M.store.readPendingRecord({ crowHome: home, id: staged.id }).record.state, "open");
});

test("an older comment is not a repeat", async () => {
  const home = await makeHome();
  const box = fakeBox({
    comments: [{
      id: "4001",
      message: "A note for the file.",
      tagged_message: "A note for the file.",
      created_by: { id: "7", type: "user", login: ALEX.login, name: ALEX_BOX_NAME },
      created_at: new Date(NOW - 8 * DAY).toISOString(),
    }],
  });
  const world = await startWorld({ home, box });
  const staged = await stageComment(world, { message: "A note for the file." });
  const card = await cardOf(world, staged.id);
  assert.equal(card.text.includes(COPY.en.repeatComment.replace("{file}", "Contract.docx")), false, "eight days is not seven");
});

/* ---------------------------------------------------------------- the read-back */

test("a read-back that is not what was sent ends as 'check in Box'", async () => {
  const home = await makeHome();
  const box = fakeBox({ dropTaggedMessage: true, collaborations: [{ id: "u-sam", login: SAM.login, name: "Sam Lee" }] });
  const world = await startWorld({ home, box });
  const staged = await stageComment(world, { message: `Hi @{${SAM.login}}, please look.`, mentions: [SAM.login] });

  await approve(world, staged.id);
  const card = await cardOf(world, staged.id);
  assert.ok(card.text.includes(COPY.en.checkInBox), card.text.slice(0, 600));
  assert.equal(card.text.includes(COPY.en.done), false);
  assert.equal(M.store.readPendingRecord({ crowHome: home, id: staged.id }).record.state, "check_in_box");
});

test("the comment read tool returns the message and who wrote it", async () => {
  const home = await makeHome();
  const box = fakeBox({
    comments: [{
      id: "4001",
      message: "hello",
      tagged_message: "hello",
      created_by: { id: "7", type: "user", login: ALEX.login, name: ALEX_BOX_NAME },
      created_at: new Date(NOW).toISOString(),
    }],
  });
  const world = await startWorld({ home, box });
  const read = await tool(world, "box_file_comments", { file_id: "900" });
  assert.equal(read.result.isError, undefined, read.raw);
  assert.equal(read.json.comments.length, 1);
  assert.equal(read.json.comments[0].message, "hello");
  assert.deepEqual(read.json.comments[0].created_by, { id: "7", login: ALEX.login, name: ALEX_BOX_NAME });
  assert.equal(read.raw.includes("\n  "), false, "compact JSON"); 
});

/* --------------------------------------------- no tag the owner never saw (round 2) */

/**
 * An `@[<id>:<name>]` in the message IS a mention to Box. A literal one in the AI's own words is
 * therefore a tag for somebody who was never resolved through the owner's address book and never shown
 * on the card.
 */
test("a literal @[ in a comment message is refused at staging, and nothing is even staged", async () => {
  const home = await makeHome();
  const box = fakeBox({ collaborations: [{ id: "u-alex", login: ALEX.login, name: ALEX_BOX_NAME }] });
  const world = await startWorld({ home, box });

  const refused = await tool(world, "box_comment", {
    file_id: "900",
    message: "Hi @{Alex Smith} @[98765:Finance] please look.",
    mentions: ["Alex Smith"],
  });
  assert.equal(refused.result.isError, true, refused.raw);
  assert.equal(refused.json.error, "mentions", refused.raw);
  assert.equal(M.store.listPendingRecords({ crowHome: home }).records.length, 0, "nothing was staged");
  assert.deepEqual(box.writes(), [], "and nothing was sent");

  // The same rule without a mention at all: a plain comment cannot smuggle a tag either.
  const plain = await tool(world, "box_comment", { file_id: "900", message: "Thanks @[98765:Finance]" });
  assert.equal(plain.result.isError, true, plain.raw);
  assert.equal(plain.json.error, "mentions");
  assert.equal(M.store.listPendingRecords({ crowHome: home }).records.length, 0);
});

test("approve refuses a record whose words carry @[, and one whose tags outnumber the mentions", async () => {
  const home = await makeHome();
  const box = fakeBox({ collaborations: [{ id: "u-alex", login: ALEX.login, name: ALEX_BOX_NAME }] });
  const world = await startWorld({ home, box });
  const recordOf = (message, mentions) => ({
    v: 1,
    id: "a".repeat(32),
    op: "comment",
    created_at: new Date(NOW).toISOString(),
    requested_by: { kind: "owner", label: "Box tools" },
    target: { file_id: "900", message, mentions },
    seal: "",
    state: "open",
    result: null,
    settled_at: null,
  });

  // 1. A literal `@[` in the words: refused before anything is built or posted.
  const literal = await M.approvals.approvePendingWrite({
    record: recordOf("Hi @{Alex Smith} @[98765:Finance] please look.", [ALEX.login]),
    client: world.client,
    crowHome: home,
    now: NOW,
  });
  assert.equal(literal.state, "failed", JSON.stringify(literal));
  assert.equal(literal.code, "invalid");
  assert.deepEqual(box.writes(), [], "nothing was posted");

  // 2. One sealed mention, but the message resolves to TWO tags: the count after the build is what
  //    catches it, so what Box receives can never carry a tag the owner did not approve.
  const twice = await M.approvals.approvePendingWrite({
    record: recordOf("Hi @{Alex Smith} and again @{Alex Smith} please look.", [ALEX.login]),
    client: world.client,
    crowHome: home,
    now: NOW,
  });
  assert.equal(twice.state, "failed", JSON.stringify(twice));
  assert.equal(twice.code, "invalid");
  assert.deepEqual(box.writes(), [], "nothing was posted");
});

/**
 * Box's markup is built by string concatenation, so Box's own DISPLAY name for a user is a second tag in
 * the making: a colleague can set theirs to `Sam] @[12345:CEO`. The tag Crow writes carries the OWNER's
 * address-book name instead, with the four markup characters removed.
 */
test("mention markup is built from the address-book name, never from Box's display name", async () => {
  const home = await makeHome();
  const box = fakeBox({ collaborations: [{ id: "u-sam", login: SAM.login, name: "Sam] @[12345:CEO" }] });
  const world = await startWorld({ home, box });
  const staged = await stageComment(world, { message: `Hi @{${SAM.login}}, please look.`, mentions: [SAM.login] });
  // The OPEN card never draws a tag either, and it says which person it means.
  const openCard = await cardOf(world, staged.id);
  assert.equal(openCard.text.includes("@["), false, "no forged tag on the card");
  assert.ok(openCard.text.includes(SAM.login), "the login is what says who");
  box.calls.length = 0;

  await approve(world, staged.id);
  const posted = box.writes().filter((call) => call.pathname === "/2.0/comments");
  assert.equal(posted.length, 1);
  const body = JSON.parse(String(posted[0].body));
  assert.equal(body.tagged_message, `Hi @[u-sam:${SAM.name}], please look.`, "the address book's name, and ONE tag");
  assert.equal((body.tagged_message.match(/@\[/g) || []).length, 1, "exactly one tag in the text");
  assert.equal(String(posted[0].body).includes("12345"), false, "the display name never reaches Box");
  assert.equal(String(posted[0].body).includes("CEO"), false);
});

/** A message is the owner's words on a Box card: an invisible character in it is never meant. */
test("a comment message with an invisible, format or separator character is refused at staging", async () => {
  const home = await makeHome();
  const box = fakeBox();
  const world = await startWorld({ home, box });
  for (const [label, char] of [
    ["a bidi override", "\u202E"],
    ["a zero-width space", "\u200B"],
    ["a line separator", "\u2028"],
    ["a paragraph separator", "\u2029"],
    ["a carriage return", "\r"],
    ["a bell", "\u0007"],
    ["a C1 control", "\u0085"],
  ]) {
    const refused = await tool(world, "box_comment", { file_id: "900", message: `Please look${char}now.` });
    assert.equal(refused.result.isError, true, `${label}: ${refused.raw}`);
    assert.equal(refused.json.error, "message", label);
  }
  assert.equal(M.store.listPendingRecords({ crowHome: home }).records.length, 0, "nothing was staged");
  assert.deepEqual(box.writes(), []);

  // A newline and a tab ARE part of a message, and are kept.
  const kept = await stageComment(world, { message: "Line one.\n\tLine two." });
  const record = M.store.readPendingRecord({ crowHome: home, id: kept.id }).record;
  assert.equal(record.target.message, "Line one.\n\tLine two.");
});

test("the card shows a person's name with every invisible character escaped, never as itself", async () => {
  const home = await makeHome();
  // A name Box hands back is not the owner's to control: U+202E here would reverse what follows it.
  const box = fakeBox({ collaborations: [{ id: "u-sam", login: SAM.login, name: "Sam\u202ELee" }] });
  const world = await startWorld({ home, box });
  const staged = await stageComment(world, { message: `Hi @{${SAM.login}}, please look.`, mentions: [SAM.login] });

  const card = await cardOf(world, staged.id);
  assert.equal(card.text.includes("\u202E"), false, "the raw bidi override never reaches the page");
  assert.ok(card.text.includes("Sam\\u202ELee"), `it is drawn as an escape: ${card.text.slice(0, 800)}`);
  assert.ok(card.text.includes(`(${SAM.login})`), "and the login says which person it is");
});

test("the card cleans the task's own message before it draws it", async () => {
  const home = await makeHome();
  // A record sealed before the rule could carry one; the card is the last place it could be drawn.
  const detail = M.pending.taskCommentDetail({
    op: "task",
    target: { message: "Please \u202Ereview\u200B this.", completion_rule: "all_assignees", due_at: null },
  }, { desc: null, lang: "en", crowHome: home });
  assert.equal(detail.includes("\u202E"), false, "no raw bidi override in the card's message");
  assert.equal(detail.includes("\u200B"), false, "nor a zero-width space");
  assert.ok(detail.includes("Please \\u202Ereview\\u200B this."), detail);
});

/* ------------------------- every word that is sent is on the card (round 4) */

const { escapeHtml } = await import("../servers/gateway/dashboard/shared/components.js");
const TASKS = await import("../servers/gateway/box-files/tasks.js");

/**
 * The card is the owner's LAST look at what Box will receive, so NOTHING in the message may be left
 * out: a preview that cut at a fixed length could hide a mention, a closing sentence or a second
 * instruction the owner never saw. The block carries the SEALED message whole (its own cap,
 * `BOX_COMMENT_MESSAGE_MAX`), keeps the newline and the tab the AI wrote as REAL ones (shown by
 * `white-space: pre-wrap`), draws every other control/bidi/zero-width character as a visible `\uXXXX`,
 * and only SCROLLS — CSS `max-height` + `overflow:auto`, no "show all" and no truncation.
 */
test("a 9,000-character comment is shown whole, and a mention at char 8,000 is resolved", async () => {
  const home = await makeHome();
  const box = fakeBox({ collaborations: [{ id: "u-sam", login: SAM.login, name: SAM.name }] });
  const world = await startWorld({ home, box });
  const token = `@{${SAM.login}}`;
  const head = "x".repeat(8000);
  const tail = "y".repeat(9000 - head.length - token.length);
  const message = `${head}${token}${tail}`;
  assert.equal(message.length, 9000, "a comment at the top of its own cap");

  const staged = await stageComment(world, { message, mentions: [SAM.login] });
  const record = M.store.readPendingRecord({ crowHome: home, id: staged.id }).record;
  assert.equal(record.target.message, message, "the sealed message is the WHOLE message");

  // The one cleaning the card does, and it is the identity for a clean message: the text the block
  // carries IS the sealed text, with only the mention's `@{login}` drawn as the person.
  assert.equal(M.approvals.cleanDisplayMessage(record.target.message, TASKS.BOX_COMMENT_MESSAGE_MAX), message);

  const card = await cardOf(world, staged.id);
  assert.equal(card.status, 200);
  const shown = `${head}@${SAM.name} (${SAM.login})${tail}`;
  assert.ok(
    card.text.includes(`<div class="msg">${escapeHtml(shown)}</div>`),
    `the whole 9,000-character text is in the message block: ${card.text.length} bytes of card`,
  );
  assert.ok(card.text.includes(`(${SAM.login})`), "the mention says WHICH person it is");
  assert.equal(card.text.includes(token), false, "the raw markup Box would store is never shown");
  // ...and the block that carries it SCROLLS instead of truncating.
  assert.match(card.text, /\.msg\s*\{[^}]*max-height:\s*\S+/, "the message block has a max height");
  assert.match(card.text, /\.msg\s*\{[^}]*overflow:\s*auto/, "and scrolls");
  assert.match(card.text, /\.msg\s*\{[^}]*white-space:\s*pre-wrap/, "so a newline is a real line break");
  assert.equal(/show all/i.test(card.text), false, "no 'show all' button: the whole text is already there");
});

/**
 * A message may carry a newline and a tab (`messageOf` keeps exactly those two controls), and the card
 * must draw them as themselves: a message with its line breaks escaped to `\u000A` is a message nobody
 * can check. The card's whole block is compared, so a future cap cannot hide words again.
 */
test("the card's block is exactly the sealed message, with real newlines and tabs", async () => {
  const home = await makeHome();
  const world = await startWorld({ home, box: fakeBox() });
  const message = "Line one.\n\tIndented second line.\nThird line.";
  const staged = await stageComment(world, { message });
  const record = M.store.readPendingRecord({ crowHome: home, id: staged.id }).record;
  assert.equal(record.target.message, message);

  const card = await cardOf(world, staged.id);
  assert.ok(card.text.includes(`<div class="msg">${escapeHtml(message)}</div>`), card.text.slice(0, 900));
  assert.equal(card.text.includes("\\u000A"), false, "a newline is never drawn as an escape");
  assert.equal(card.text.includes("\\u0009"), false, "nor a tab");
});

/**
 * Two code points that READ like Box's mention markup are not markup: a fullwidth or small `@`, `[`, `]`
 * is a character an AI (or a person) can be fooled by, and Box's own normalisation is not something
 * Crow can see. They are refused as message text at staging, so nothing is ever staged with one.
 */
test("a comment message carrying a look-alike @ [ or ] is refused at staging", async () => {
  const home = await makeHome();
  const box = fakeBox({ collaborations: [{ id: "u-sam", login: SAM.login, name: SAM.name }] });
  const world = await startWorld({ home, box });
  const LOOKALIKES = [
    ["fullwidth at", "\uFF20"],
    ["fullwidth left bracket", "\uFF3B"],
    ["fullwidth right bracket", "\uFF3D"],
    ["small commercial at", "\uFE6B"],
    ["small left bracket", "\uFE47"],
    ["small right bracket", "\uFE48"],
  ];
  for (const [label, char] of LOOKALIKES) {
    const refused = await tool(world, "box_comment", { file_id: "900", message: `Please look ${char}98765] now.` });
    assert.equal(refused.result.isError, true, `${label}: ${refused.raw}`);
    assert.equal(refused.json.error, "message", label);
  }
  assert.equal(M.store.listPendingRecords({ crowHome: home }).records.length, 0, "nothing was staged");
  assert.deepEqual(box.writes(), [], "and nothing was sent");
});

/**
 * The same rule on the COMMENT path: the reads that decide who a mention is (the file's own folder, by
 * id) happen before the POST, so a Box failure there is a FAILURE with `request_failed` — nothing was
 * posted, the claim is released by the settle, and a second approve is refused as settled.
 */
test("a Box failure on the folder read at approve settles as failed, and nothing is posted", async () => {
  const home = await makeHome();
  const inner = fakeBox({ collaborations: [{ id: "u-sam", login: SAM.login, name: SAM.name }] });
  let failFolder = false;
  const box = {
    ...inner,
    impl: (url, init = {}) => {
      const u = new URL(String(url), BOX_TEST_API);
      if (failFolder && String(init?.method || "GET").toUpperCase() === "GET" && u.pathname === "/2.0/folders/500") {
        return Promise.resolve(new Response(JSON.stringify({ code: "internal" }), {
          status: 500, headers: { "content-type": "application/json" },
        }));
      }
      return inner.impl(url, init);
    },
  };
  const world = await startWorld({ home, box });
  const staged = await stageComment(world, { message: `Hi @{${SAM.login}}, please look.`, mentions: [SAM.login] });
  failFolder = true;
  box.calls.length = 0;

  const res = await approve(world, staged.id);
  assert.equal(res.status, 303, res.text.slice(0, 400));
  failFolder = false;

  assert.deepEqual(box.writes(), [], "nothing was posted to Box");
  const record = M.store.readPendingRecord({ crowHome: home, id: staged.id }).record;
  assert.equal(record.state, "failed", JSON.stringify(record));
  assert.equal(record.result.code, "request_failed");
  assert.equal(M.store.pendingClaimHeld({ crowHome: home, id: staged.id }), false, "the claim ended with the settle");

  const card = await cardOf(world, staged.id);
  assert.ok(card.text.includes(M.approvals.boxPendingFailureText("request_failed", "en")), card.text.slice(0, 700));

  const callsBefore = box.calls.length;
  const second = await approve(world, staged.id);
  assert.equal(second.status, 303, second.text.slice(0, 300));
  assert.equal(box.calls.length, callsBefore, "the second approve asked Box nothing");
  assert.deepEqual(box.writes(), []);
});

/**
 * The same rule at the owner's yes: a record that reached approve with a look-alike is refused there
 * too, before any Box write — and `\uFE6B[98765:Finance]` NFKC-normalises to a REAL mention tag, which
 * is why the check reads the normalised text.
 */
test("approve re-checks the look-alikes, so a doctored record posts nothing", async () => {
  const home = await makeHome();
  const box = fakeBox({ collaborations: [{ id: "u-sam", login: SAM.login, name: SAM.name }] });
  const world = await startWorld({ home, box });
  const recordOf = (message, mentions = []) => ({
    v: 1,
    id: "c".repeat(32),
    op: "comment",
    created_at: new Date(NOW).toISOString(),
    requested_by: { kind: "owner", label: "Box tools" },
    target: { file_id: "900", message, mentions },
    seal: "",
    state: "open",
    result: null,
    settled_at: null,
  });

  for (const char of ["\uFF20", "\uFF3B", "\uFF3D", "\uFE6B", "\uFE47", "\uFE48"]) {
    const out = await M.approvals.approvePendingWrite({
      record: recordOf(`Please look ${char}98765] now.`),
      client: world.client,
      crowHome: home,
      now: NOW,
    });
    assert.equal(out.state, "failed", `U+${char.codePointAt(0).toString(16).toUpperCase()}: ${JSON.stringify(out)}`);
    assert.equal(out.code, "invalid", `U+${char.codePointAt(0).toString(16).toUpperCase()}`);
  }

  // A tag written with look-alikes normalises to a tag: nothing is built and nothing is posted.
  const nfkc = await M.approvals.approvePendingWrite({
    record: recordOf("\uFE6B[98765:Finance] please look."),
    client: world.client,
    crowHome: home,
    now: NOW,
  });
  assert.equal(nfkc.state, "failed", JSON.stringify(nfkc));
  assert.equal(nfkc.code, "invalid");
  assert.deepEqual(box.writes(), [], "nothing was posted to Box");
});