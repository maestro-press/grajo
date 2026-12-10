/**
 * Box phase 3, part 6 — the two review findings folded into this phase.
 *
 * #361 L1: a comment's mention list is sealed IN THE ORDER the message names it. The order is what the
 * tagged message will carry, so it is part of what the owner approves: `@{b} … @{a}` and `@{a} … @{b}`
 * are two different comments, and a record whose mentions were reordered no longer verifies.
 *
 * #360: the approve route has a catch-all `try/catch` around `approvePendingWrite`. An unexpected
 * failure settles the request `request_failed` (Box never answered) and releases nothing it should not
 * — the owner gets the card, never a 500 with a claim held forever.
 */
import { test as nodeTest, after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmScratch } from "./helpers/safe-rm.js";

const root = mkdtempSync(join(tmpdir(), "box-bot-folded-"));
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
    csrf: (await import("../servers/gateway/dashboard/shared/csrf.js")).csrfMiddleware,
  };
  return M;
}

const NOW = Date.parse("2099-06-01T12:00:00.000Z");
const BOX_TEST_API = "https://api.box.test/2.0";
const ALEX = { name: "Alex Smith", login: "alex@example.com" };
const SAM = { name: "Sam Lee", login: "sam@example.com" };

async function makeHome() {
  await mods();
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
  writeFileSync((await import("../servers/gateway/box-files/people.js")).boxPeoplePath(home), `${JSON.stringify([ALEX, SAM])}\n`, { mode: 0o600 });
  return home;
}

/** A fake Box with one file, its folder, and the folder's people (so a mention can be resolved). */
function fakeBox({ failWrites = false } = {}) {
  const calls = [];
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const impl = async (url, init = {}) => {
    const u = new URL(String(url));
    const method = String(init.method || "GET").toUpperCase();
    calls.push({ pathname: u.pathname, method });
    if (method !== "GET" && failWrites) throw new Error("box client exploded");
    if (u.pathname === "/2.0/files/900") return json({ id: "900", type: "file", name: "Contract.docx", parent: { id: "500" } });
    if (u.pathname === "/2.0/folders/500") return json({ id: "500", type: "folder", name: "Clients", owned_by: { id: "7", type: "user", login: ALEX.login, name: "Alex" } });
    if (u.pathname === "/2.0/folders/500/collaborations") {
      return json({
        entries: [
          { accessible_by: { id: "u-alex", type: "user", login: ALEX.login, name: "Alex" }, role: "editor" },
          { accessible_by: { id: "u-sam", type: "user", login: SAM.login, name: "Sam" }, role: "editor" },
        ],
      });
    }
    if (method !== "GET") return json({ id: "c-1" });
    return json({}, 404);
  };
  return { impl, calls };
}

const stageComment = (home, { message, mentions }) => M.store.stagePendingWrite({
  crowHome: home,
  op: "comment",
  target: { file_id: "900", message, mentions },
  bytes: null,
  requestedBy: { kind: "owner", label: "Box tools" },
  now: NOW,
  notify: null,
});

/* --------------------------------------------------------------- #361: the order */

test("a comment's mention list is sealed in the order the message names it", async () => {
  const home = await makeHome();
  const message = `Hi @{${SAM.login}}, then @{${ALEX.login}}, please look.`;
  const staged = await stageComment(home, { message, mentions: [SAM.login, ALEX.login] });
  assert.equal(staged.ok, true, JSON.stringify(staged));
  const record = M.store.readPendingRecord({ crowHome: home, id: staged.id }).record;
  assert.deepEqual(record.target.mentions, [SAM.login, ALEX.login], "the message's own order, not alphabetical");
});

test("reordering the sealed mentions is a different request, and a doctored order fails the seal", async () => {
  const home = await makeHome();
  const message = `Hi @{${SAM.login}}, then @{${ALEX.login}}.`;
  const first = await stageComment(home, { message, mentions: [SAM.login, ALEX.login] });
  const record = M.store.readPendingRecord({ crowHome: home, id: first.id }).record;
  assert.deepEqual(record.target.mentions, [SAM.login, ALEX.login]);

  // One changed value — the ORDER — is a seal refusal, like any other edit.
  const path = M.store.boxPendingRecordPath(home, first.id);
  const doc = JSON.parse(readFileSync(path, "utf8"));
  doc.target.mentions = [ALEX.login, SAM.login];
  writeFileSync(path, JSON.stringify(doc), { mode: 0o600 });
  assert.equal(M.store.readPendingWrite({ crowHome: home, id: first.id }).reason, "seal");
});

/* --------------------------------------------------------------- #360: the catch-all */

async function startDash({ home, client }) {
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
    readDef: async () => ({ ok: true, def: {}, row: { enabled: 1, display_name: "Keeper" }, reason: null }),
  }));
  app.use(dash);
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  servers.push(server);
  const port = server.address().port;
  const raw = (path, { method = "GET", body = {} } = {}) => new Promise((resolve, reject) => {
    const params = new URLSearchParams(body).toString();
    const req = http.request({
      host: "127.0.0.1", port, method, path, agent: false,
      headers: method === "POST"
        ? { "content-type": "application/x-www-form-urlencoded", "content-length": Buffer.byteLength(params), cookie: "crow_session=s1" }
        : { cookie: "crow_session=s1" },
    }, (res) => {
      let text = "";
      res.on("data", (chunk) => { text += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, text, location: res.headers.location }));
    });
    req.on("error", reject);
    req.end(method === "POST" ? params : undefined);
  });
  const page = async (path, { method = "GET", body = {} } = {}) => {
    if (method !== "POST") return raw(path, { method });
    const listed = await raw(M.pending.BOX_FILES_PENDING_PATH);
    const token = /name="_csrf" value="([^"]+)"/.exec(listed.text);
    return raw(path, { method, body: { _csrf: token ? token[1] : "", ...body } });
  };
  return { port, page, lines };
}

test("an unexpected failure while approving settles request_failed instead of a 500", async () => {
  const home = await makeHome();
  const box = fakeBox({ failWrites: true });
  const client = M.client.createBoxFilesClient({ crowHome: home, fetchImpl: box.impl, now: () => NOW, notify: async () => {}, endpoints: { apiBaseUrl: BOX_TEST_API } });
  const staged = await M.store.stagePendingWrite({
    crowHome: home,
    op: "upload",
    target: { parent_id: "500", name: "note.txt" },
    bytes: Buffer.from("hi"),
    requestedBy: { kind: "owner", label: "Box tools" },
    now: NOW,
    notify: null,
  });
  assert.equal(staged.ok, true, JSON.stringify(staged));
  const dash = await startDash({ home, client });
  const res = await dash.page(`${M.pending.BOX_FILES_PENDING_PATH}/${staged.id}/approve`, { method: "POST" });
  assert.equal(res.status, 303, "the owner is redirected to the card, never a 500");
  const record = M.store.readPendingRecord({ crowHome: home, id: staged.id }).record;
  assert.equal(record.state, "failed");
  assert.equal(record.result.code, "request_failed");
  assert.equal(M.store.pendingClaimHeld({ crowHome: home, id: staged.id }), false, "the claim is released: the request can never be approved");
  const card = await dash.page(`${M.pending.BOX_FILES_PENDING_PATH}/${staged.id}`);
  assert.ok(card.text.includes("Box did not answer. Check it in Box."), card.text.slice(-800));
});