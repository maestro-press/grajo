/**
 * Box phase 3, part 4: a BOT's request, separated from the owner's — inside the seal, on the card, and
 * at approve.
 *
 *   - `requested_by` becomes `{kind, id}` with a closed allow-list (`owner`, `bot`); the id is the bot's
 *     id from its verified actor, and it is SEALED with the request;
 *   - the staging dedupe is keyed on the requester too, so a bot is never handed the owner's request id
 *     nor another bot's;
 *   - a bot may have at most FIVE open requests inside the owner's shared cap of twenty;
 *   - every bot-staged request carries `tainted: true` inside the seal, and the card ALWAYS shows it;
 *   - every card says who asked: "Asked by {bot} ({id})." for a bot (the name read from the VERIFIED
 *     definition when the card is drawn, never stored text) and "Asked in your own chat or tools." for
 *     the owner;
 *   - the folder scope is re-checked at APPROVE: a folder the owner removed in the meantime refuses the
 *     request (nothing is written to Box);
 *   - no bot tool lists, reads the status of, or discards any request.
 */
import { test as nodeTest, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmScratch } from "./helpers/safe-rm.js";

const root = mkdtempSync(join(tmpdir(), "box-bot-requests-"));
after(() => rmScratch(root));
const test = (name, fn) => nodeTest(name, { timeout: 30_000 }, fn);

const servers = [];
let n = 0;
after(async () => {
  for (const server of servers) {
    await new Promise((resolve) => {
      try { server.closeAllConnections?.(); } catch { /* never listened */ }
      try { server.close(resolve); } catch { resolve(); }
    });
  }
});

let M = null;
async function mods() {
  if (M) return M;
  M = {
    express: (await import("express")).default,
    store: await import("../servers/gateway/box-files/pending-store.js"),
    secrets: await import("../servers/gateway/box-files/secrets.js"),
    client: await import("../servers/gateway/box-files/client.js"),
    pending: await import("../servers/gateway/routes/box-files-pending.js"),
    tokens: await import("../servers/shared/token-mac.js"),
    mcpBox: await import("../servers/gateway/box-files/mcp.js"),
    csrf: (await import("../servers/gateway/dashboard/shared/csrf.js")).csrfMiddleware,
  };
  return M;
}

const NOW = Date.parse("2099-06-01T12:00:00.000Z");
const BOX_TEST_API = "https://api.box.test/2.0";
const KEEPER = "keeper";

async function makeHome() {
  await mods();
  const home = join(root, `h${(n += 1)}`);
  mkdirSync(join(home, "secrets"), { recursive: true, mode: 0o700 });
  M.tokens.ensureKey({ allowCreate: true, crowHome: home, mirrorConverted: false, h1ValuesExist: false });
  await M.secrets.writeBoxFilesSecrets({
    crowHome: home,
    secrets: {
      clientId: "client-1", clientSecret: "secret-1", accessToken: "access-1", refreshToken: "refresh-1",
      expiresAt: NOW + 3_600_000, account: { id: "42", name: "alex" },
    },
  });
  return home;
}

/** One folder (500) holding one file (900); every GET answers, every write is recorded. */
function fakeBox() {
  const calls = [];
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const folder = { id: "500", type: "folder", name: "Clients", path_collection: { entries: [{ id: "0", type: "folder", name: "All Files" }], total_count: 1 } };
  const file = {
    id: "900", type: "file", name: "Contract.docx", size: 3, sha1: "abc", version_number: 2, etag: "e2",
    file_version: { id: "fv-2", type: "file_version", sha1: "abc" }, parent: { id: "500", type: "folder" },
    path_collection: { entries: [{ id: "500", type: "folder" }, { id: "0", type: "folder" }], total_count: 2 },
  };
  const impl = async (url, init = {}) => {
    const u = new URL(String(url));
    const call = { pathname: u.pathname, method: String(init.method || "GET").toUpperCase(), headers: init.headers || {} };
    calls.push(call);
    if (call.method !== "GET") return json({ entries: [{ id: "901" }] });
    if (u.pathname === "/2.0/folders/500") return json(folder);
    if (u.pathname === "/2.0/files/900") return json(file);
    return json({}, 404);
  };
  return { impl, calls };
}

function clientFor(home, box) {
  return M.client.createBoxFilesClient({ crowHome: home, fetchImpl: box.impl, now: () => NOW, notify: async () => {}, endpoints: { apiBaseUrl: BOX_TEST_API } });
}

/** The dashboard's pending pages, wired the way boot wires them (with a scripted owner session). */
async function startDash({ home, client, readDef }) {
  const express = M.express;
  const lines = [];
  const log = { warn: (line) => lines.push(String(line)), error: (line) => lines.push(String(line)) };
  const app = express();
  app.use(express.urlencoded({ extended: false }));
  const sessionGate = (req, _res, next) => { req.dashboardSession = "s1"; next(); };
  const dash = express.Router();
  dash.use("/dashboard", M.csrf);
  dash.use(M.pending.boxFilesPendingRouter(sessionGate, {
    crowHome: home,
    openDb: () => ({ execute: async () => ({ rows: [] }), close() {} }),
    ownerCheck: async () => true,
    client,
    log,
    now: () => NOW,
    ...(readDef ? { readDef } : {}),
  }));
  app.use(dash);
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  servers.push(server);
  const port = server.address().port;
  const raw = (path, { method = "GET", body = {}, headers = {} } = {}) => new Promise((resolve, reject) => {
    const params = new URLSearchParams(body).toString();
    const req = http.request({
      host: "127.0.0.1", port, method, path, agent: false,
      headers: method === "POST"
        ? { "content-type": "application/x-www-form-urlencoded", "content-length": Buffer.byteLength(params), cookie: "crow_session=s1", ...headers }
        : { cookie: "crow_session=s1", ...headers },
    }, (res) => {
      let text = "";
      res.on("data", (chunk) => { text += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, text, location: res.headers.location }));
    });
    req.on("error", reject);
    req.end(method === "POST" ? params : undefined);
  });
  /** A page, with the dashboard's CSRF token carried for a POST (the real rail is in front of it). */
  const page = async (path, { method = "GET", body = {} } = {}) => {
    if (method !== "POST") return raw(path, { method });
    const listed = await raw(M.pending.BOX_FILES_PENDING_PATH);
    const token = /name="_csrf" value="([^"]+)"/.exec(listed.text);
    return raw(path, { method, body: { _csrf: token ? token[1] : "", ...body } });
  };
  return { port, page, lines };
}

const REVIEW = () => M.pending.BOX_FILES_PENDING_PATH;

async function stage(home, { op = "upload", target = { parent_id: "500", name: "note.txt" }, bytes = Buffer.from("hi"), requestedBy, caps } = {}) {
  return M.store.stagePendingWrite({
    crowHome: home, op, target, bytes, requestedBy,
    now: NOW, notify: null, ...(caps ? { caps } : {}),
  });
}

const BOT = { kind: "bot", id: KEEPER };
const OWNER = { kind: "owner", label: "Box tools" };

/* ------------------------------------------------------------------ the store */

test("a bot's request and the owner's are separate, even for the same change", async () => {
  const home = await makeHome();
  const mine = await stage(home, { requestedBy: BOT });
  assert.equal(mine.ok, true, JSON.stringify(mine));
  const theirs = await stage(home, { requestedBy: OWNER });
  assert.equal(theirs.ok, true);
  assert.notEqual(theirs.id, mine.id, "the same change from a different asker is a different request");

  const again = await stage(home, { requestedBy: BOT });
  assert.equal(again.id, mine.id, "the same change from the SAME bot is idempotent");
  assert.equal(again.created, false);

  const record = M.store.readPendingRecord({ crowHome: home, id: mine.id }).record;
  assert.deepEqual(record.requested_by, { kind: "bot", id: KEEPER });
  assert.equal(record.tainted, true, "a bot's request is tainted, inside the seal");
  const ownerRecord = M.store.readPendingRecord({ crowHome: home, id: theirs.id }).record;
  assert.deepEqual(ownerRecord.requested_by, { kind: "owner", label: "Box tools" });
  assert.equal(ownerRecord.tainted, false, "the owner's own request is not tainted");
});

test("a bot cannot fill the owner's queue: five open requests, then no more", async () => {
  const home = await makeHome();
  for (let i = 0; i < 5; i += 1) {
    // eslint-disable-next-line no-await-in-loop -- one staging at a time, by design
    const staged = await stage(home, { target: { parent_id: "500", name: `note-${i}.txt` }, requestedBy: BOT });
    assert.equal(staged.ok, true, JSON.stringify(staged));
  }
  const sixth = await stage(home, { target: { parent_id: "500", name: "note-5.txt" }, requestedBy: BOT });
  assert.equal(sixth.ok, false);
  assert.equal(sixth.code, "caps_bot");
  // The owner's own queue is untouched by a bot's cap.
  const owner = await stage(home, { target: { parent_id: "500", name: "owner.txt" }, requestedBy: OWNER });
  assert.equal(owner.ok, true);
  // And a second bot has its own five.
  const other = await stage(home, { target: { parent_id: "500", name: "note-0.txt" }, requestedBy: { kind: "bot", id: "second" } });
  assert.equal(other.ok, true);
});

test("the requester kind is a closed allow-list, and a bot must name itself", async () => {
  const home = await makeHome();
  const madeUp = await stage(home, { requestedBy: { kind: "peer", id: "x" } });
  assert.equal(madeUp.ok, false);
  const namelessBot = await stage(home, { requestedBy: { kind: "bot" } });
  assert.equal(namelessBot.ok, false);
  const badId = await stage(home, { requestedBy: { kind: "bot", id: "../etc" } });
  assert.equal(badId.ok, false);
  const ownerWithId = await stage(home, { requestedBy: { kind: "owner", id: "keeper" } });
  assert.equal(ownerWithId.ok, false);
  assert.equal(M.store.listPendingRecords({ crowHome: home }).records.length, 0, "nothing was staged");
});

test("a tampered taint flag or requester is refused by the seal", async () => {
  const home = await makeHome();
  const staged = await stage(home, { requestedBy: BOT });
  const path = M.store.boxPendingRecordPath(home, staged.id);
  const doc = JSON.parse((await import("node:fs")).readFileSync(path, "utf8"));
  doc.tainted = false;
  (await import("node:fs")).writeFileSync(path, JSON.stringify(doc), { mode: 0o600 });
  assert.equal(M.store.readPendingWrite({ crowHome: home, id: staged.id }).reason, "seal");
});

/* ------------------------------------------------------------------ the card */

test("every card says who asked, and a bot's card always says it is tainted", async () => {
  const home = await makeHome();
  const box = fakeBox();
  const bot = await stage(home, { requestedBy: BOT });
  const owner = await stage(home, { requestedBy: OWNER });
  const readDef = async () => ({ ok: true, def: { box_files: { grant: true, folders: ["500"] } }, row: { enabled: 1, display_name: "Keeper <b>" }, reason: null });
  const dash = await startDash({ home, client: clientFor(home, box), readDef });

  const botCard = await dash.page(`${REVIEW()}/${bot.id}`);
  assert.ok(botCard.text.includes("Asked by Keeper &lt;b&gt; (keeper)."), "the name is read from the verified definition and escaped, the id beside it");
  assert.ok(botCard.text.includes("Written from outside content: read it before you approve."), "the tainted line is always on a bot's request");

  const ownerCard = await dash.page(`${REVIEW()}/${owner.id}`);
  assert.ok(ownerCard.text.includes("Asked in your own chat or tools."));
  assert.equal(ownerCard.text.includes("Written from outside content"), false, "the owner's own request is not tainted");
});

test("a bot's card falls back to its id when the definition cannot be verified", async () => {
  const home = await makeHome();
  const bot = await stage(home, { requestedBy: { kind: "bot", id: "gone-bot" } });
  const dash = await startDash({ home, client: clientFor(home, fakeBox()), readDef: async () => ({ ok: false, def: null, row: null, reason: "mac" }) });
  const card = await dash.page(`${REVIEW()}/${bot.id}`);
  assert.ok(card.text.includes("Asked by gone-bot (gone-bot)."), card.text.slice(0, 800));
});

test("the list says when a bot already has five waiting", async () => {
  const home = await makeHome();
  for (let i = 0; i < 5; i += 1) {
    // eslint-disable-next-line no-await-in-loop -- one staging at a time, by design
    await stage(home, { target: { parent_id: "500", name: `note-${i}.txt` }, requestedBy: BOT });
  }
  const readDef = async () => ({ ok: true, def: {}, row: { enabled: 1, display_name: "Keeper" }, reason: null });
  const dash = await startDash({ home, client: clientFor(home, fakeBox()), readDef });
  const list = await dash.page(REVIEW());
  assert.equal(list.status, 200, `${list.text.slice(0, 200)} | ${dash.lines.join(" ;; ")}`);
  assert.ok(list.text.includes("Keeper already has 5 requests waiting. Approve or discard some first."), list.text.slice(-1200));
});

/* ------------------------------------------------------------------ approve */

test("approve re-checks the folder scope: a folder the owner removed refuses the request", async () => {
  const home = await makeHome();
  const box = fakeBox();
  const staged = await stage(home, { requestedBy: BOT });
  assert.equal(staged.ok, true);
  // The owner has since cleared the grant (or removed that folder).
  const readDef = async () => ({ ok: true, def: { box_files: { grant: true, folders: [] } }, row: { enabled: 1, display_name: "Keeper" }, reason: null });
  const dash = await startDash({ home, client: clientFor(home, box), readDef });
  const res = await dash.page(`${REVIEW()}/${staged.id}/approve`, { method: "POST" });
  assert.equal(res.status, 303);
  const record = M.store.readPendingRecord({ crowHome: home, id: staged.id }).record;
  assert.equal(record.state, "failed", "the request is refused, never approved");
  assert.equal(record.tainted, true);
  assert.equal(box.calls.some((call) => call.method !== "GET"), false, "nothing was written to Box");
  const card = await dash.page(`${REVIEW()}/${staged.id}`);
  assert.ok(card.text.includes("That request could not be verified. Crow did not save it."), card.text.slice(0, 900));
});

test("no bot tool lists, reads or discards a request", async () => {
  const mcpBox = (await mods()).mcpBox;
  const names = [
    ...mcpBox.BOX_FILES_TOOL_NAMES, ...mcpBox.BOX_FILES_WRITE_TOOL_NAMES,
    ...mcpBox.BOX_FILES_TASK_READ_TOOL_NAMES, ...mcpBox.BOX_FILES_TASK_WRITE_TOOL_NAMES,
  ];
  for (const name of names) {
    assert.equal(/pending|request|approve|discard|list_requests?/.test(name), false, name);
  }
});

/* ---------------------------------------------- one spelling of the grant (numeric ids) */

/**
 * A grant the page saved with NUMERIC folder ids — `{grant: true, folders: [500]}`, which is a shape a
 * stored definition may well carry — is the SAME grant as `["500"]`. One rule reads it
 * (`boxFilesFolders`, `servers/shared/box-files-bot-flag.js`), and BOTH ends call it: the door's
 * per-call scope reader (which staging uses) and the approval's re-check. A second, hand-rolled copy
 * of the rule in the approval read the raw list, kept only strings, and refused every request of a
 * bot whose grant was stored with numbers.
 */
test("a grant stored with numeric ids passes staging AND approve", async () => {
  const home = await makeHome();
  const readDef = async () => ({ ok: true, def: { box_files: { grant: true, folders: [500] } }, row: { enabled: 1, display_name: "Keeper" }, reason: null });

  // STAGING: the door's own scope reader is what every tool call goes through.
  const { boxFilesBotReadScope } = await import("../servers/gateway/box-files/bot-door.js");
  const readScope = boxFilesBotReadScope({ botId: KEEPER, createDb: () => ({ close() {} }), readDef });
  const scope = await readScope();
  assert.equal(scope.ok, true);
  assert.deepEqual(scope.folders, ["500"], "a numeric folder id is the same folder id as a string");

  const staged = await stage(home, { op: "create_folder", target: { parent_id: "500", name: "New folder" }, bytes: null, requestedBy: BOT });
  assert.equal(staged.ok, true, JSON.stringify(staged));

  // APPROVE: the folder-scope re-check reads the same rule, so the numeric grant still matches.
  const box = numericGrantBox();
  const dash = await startDash({ home, client: clientFor(home, box), readDef });
  const res = await dash.page(`${REVIEW()}/${staged.id}/approve`, { method: "POST" });
  assert.equal(res.status, 303);
  const record = M.store.readPendingRecord({ crowHome: home, id: staged.id }).record;
  assert.equal(record.state, "done", `the approved folder was created: ${JSON.stringify(record.result)}`);
  assert.equal(box.calls.some((call) => call.method === "POST" && call.pathname === "/2.0/folders"), true, "the write happened");
});

/** A Box that creates a folder: the parent read, the POST, and the read-back. */
function numericGrantBox() {
  const calls = [];
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const folder500 = { id: "500", type: "folder", name: "Clients", parent: { id: "0", type: "folder" }, path_collection: { entries: [{ id: "0", type: "folder" }], total_count: 1 } };
  const impl = async (url, init = {}) => {
    const u = new URL(String(url));
    const call = { pathname: u.pathname, method: String(init.method || "GET").toUpperCase(), headers: init.headers || {} };
    calls.push(call);
    if (call.method === "POST" && u.pathname === "/2.0/folders") {
      const body = JSON.parse(String(init.body || "{}"));
      return json({ id: "902", type: "folder", name: body.name, parent: { id: body.parent?.id, type: "folder" } }, 201);
    }
    if (call.method === "GET" && u.pathname === "/2.0/folders/500") return json(folder500);
    if (call.method === "GET" && u.pathname === "/2.0/folders/902") return json({ id: "902", type: "folder", name: "New folder", parent: { id: "500", type: "folder" } });
    return json({}, 404);
  };
  return { impl, calls };
}

/* ------------------------------------------- the owner always keeps five of the twenty */

test("bots together may hold fifteen open requests; the owner still stages, and keeps five slots", async () => {
  const home = await makeHome();
  // Three bots, five each: the per-bot cap fills exactly, and together they reach the shared bot cap.
  for (const id of ["one", "two", "three"]) {
    for (let i = 0; i < 5; i += 1) {
      // eslint-disable-next-line no-await-in-loop -- one staging at a time, by design
      const staged = await stage(home, { target: { parent_id: "500", name: `${id}-${i}.txt` }, requestedBy: { kind: "bot", id } });
      assert.equal(staged.ok, true, `${id} request ${i}: ${JSON.stringify(staged)}`);
    }
  }
  const openBots = M.store.listPendingRecords({ crowHome: home }).records.filter((record) => record.state === "open");
  assert.equal(openBots.length, 15);

  // A FOURTH bot has none of its own open, so the PER-BOT cap is not what refuses it: the shared bot
  // cap is, and it answers the tool's existing `caps` sentence (the bot reads AI-facing text, never the
  // card).
  const fourth = await stage(home, { target: { parent_id: "500", name: "four.txt" }, requestedBy: { kind: "bot", id: "four" } });
  assert.equal(fourth.ok, false);
  assert.equal(fourth.code, "caps");

  // The owner's own five slots are untouched: the owner stages, and only the shared cap of twenty stops
  // the owner at the twenty-first.
  for (let i = 0; i < 5; i += 1) {
    // eslint-disable-next-line no-await-in-loop -- one staging at a time, by design
    const owner = await stage(home, { target: { parent_id: "500", name: `owner-${i}.txt` }, requestedBy: OWNER });
    assert.equal(owner.ok, true, `owner request ${i}: ${JSON.stringify(owner)}`);
  }
  const overOwner = await stage(home, { target: { parent_id: "500", name: "owner-5.txt" }, requestedBy: OWNER });
  assert.equal(overOwner.ok, false);
  assert.equal(overOwner.code, "caps");
  assert.equal(M.store.listPendingRecords({ crowHome: home }).records.filter((record) => record.state === "open").length, 20);
  // And the bot's refusal is the sentence the tool already had — no new copy for anyone.
  assert.match(M.mcpBox.BOX_PENDING_TOOL_TEXT[fourth.code], /^Too many Box changes are waiting for the owner's approval\. Nothing was staged\.$/);
});

/* ------------------------- all bots' waiting BYTES keep the owner half of the pending folder */

test("all bots together may hold 250 MB of pending bytes: one more bot byte is refused, the owner still stages", async () => {
  const home = await makeHome();
  // The constants: bots share HALF of the pending folder, so however much they stage there is always
  // 250 MB of the owner's own left.
  assert.equal(M.store.BOX_PENDING_MAX_BYTES_BOTS, 250 * 1024 * 1024);
  assert.equal(M.store.BOX_PENDING_MAX_BYTES, 500 * 1024 * 1024);
  assert.equal(M.store.BOX_PENDING_MAX_BYTES - M.store.BOX_PENDING_MAX_BYTES_BOTS, 250 * 1024 * 1024,
    "the owner always keeps at least 250 MB of the shared 500 MB");

  // The same two decisions with the seam turned down, so a test stages a kilobyte, not a gigabyte.
  const caps = { maxBytes: 1000, maxBytesBots: 400 };
  const stageAs = (requestedBy, size, name) => stage(home, {
    target: { parent_id: "500", name }, bytes: Buffer.alloc(size, 0x61), requestedBy, caps,
  });

  // Two DIFFERENT bots, each well under its own five-request cap, exactly at the bots' byte ceiling.
  assert.equal((await stageAs({ kind: "bot", id: "one" }, 200, "one.bin")).ok, true);
  assert.equal((await stageAs({ kind: "bot", id: "two" }, 200, "two.bin")).ok, true);
  // ONE more bot byte is over it — from a THIRD bot with none of its own waiting, so it is the shared
  // bots' byte cap refusing it, with the code and the sentence the tool already had.
  const over = await stageAs({ kind: "bot", id: "three" }, 1, "three.bin");
  assert.equal(over.ok, false);
  assert.equal(over.code, "caps_bytes");
  assert.equal(M.mcpBox.BOX_PENDING_TOOL_TEXT[over.code],
    "Too many Box changes are waiting for the owner's approval. Nothing was staged.");
  assert.equal(M.store.listPendingRecords({ crowHome: home }).records.filter((record) => record.state === "open").length,
    2, "the refused byte staged nothing");

  // The owner's own half is untouched: 300 bytes stage with the bots still holding their 400 (700 of the
  // 1000 waiting now), and only the SHARED cap stops the owner's next request.
  assert.equal((await stageAs(OWNER, 300, "owner.bin")).ok, true);
  const ownerOver = await stageAs(OWNER, 301, "owner-over.bin");
  assert.equal(ownerOver.ok, false);
  assert.equal(ownerOver.code, "caps_bytes", "the shared byte cap is still the owner's own limit");
});