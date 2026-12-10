/**
 * THE APPROVE TESTS HAND ONE CLOCK TO BOTH HALVES.
 *
 * The pending router takes a clock seam (`deps.now`) and the Box client takes its own (`deps.now`). A
 * test that pins the first and not the second gets two clocks: the record's expiry is judged at the
 * injected time, and the access token's expiry at the REAL one — so a token that is valid at the
 * injected time reads as expired, `boxFetch` tries to renew it, and the fake Box answers the renewal
 * (there is nothing to renew against). The approval then settles "failed" without doing the write it
 * was given, which is what happened to the phase-3 tests whose fixed clock went stale: their fake
 * token was valid for one hour AT THEIR OWN NOW.
 *
 * So the rule these tests must keep is a TEST rule, not a production one: a test that injects a clock
 * injects it into BOTH halves. Production is untouched — its router and its Box client both read
 * `Date.now` by default, so a real approval always has exactly one clock.
 *
 * This test pins the contract. It builds the client the way the fixed tests do (client and router
 * share the injected clock), pins the whole approval FAR in the past — 2001 — with a token valid for
 * an hour at that injected time, and asserts the write completes and that the client never asked Box
 * to renew anything. It passes with production unchanged: it is the test pattern that is guarded here.
 */
import { test as nodeTest, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmScratch } from "./helpers/safe-rm.js";

const root = mkdtempSync(join(tmpdir(), "box-approve-clock-"));
after(() => rmScratch(root));
const test = (name, fn) => nodeTest(name, { timeout: 30_000 }, fn);

const servers = [];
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

/**
 * The clock this approval is judged at: FAR in the past relative to the real clock. It is deliberately
 * NOT called `NOW` — a test's ordinary `NOW` constant must be far in the FUTURE so the suite never goes
 * stale (see `box-files-test-clock-guard.test.js`); a past clock is only for a test that injects it.
 */
const INJECTED_NOW = Date.parse("2001-01-01T00:00:00.000Z");
const BOX_TEST_API = "https://api.box.test/2.0";

async function makeHome() {
  await mods();
  const home = join(root, "h");
  mkdirSync(join(home, "secrets"), { recursive: true, mode: 0o700 });
  M.tokens.ensureKey({ allowCreate: true, crowHome: home, mirrorConverted: false, h1ValuesExist: false });
  await M.secrets.writeBoxFilesSecrets({
    crowHome: home,
    secrets: {
      clientId: "client-1", clientSecret: "secret-1", accessToken: "access-1", refreshToken: "refresh-1",
      // VALID AT THE INJECTED CLOCK: one hour from 2001-01-01T00:00:00Z.
      expiresAt: INJECTED_NOW + 3_600_000, account: { id: "42", name: "alex" },
    },
  });
  return home;
}

/** A Box that takes the upload: the folder read, the upload, and the read-back. Every call is kept. */
function fakeBox(bytes) {
  const calls = [];
  const digest = createHash("sha1").update(bytes).digest("hex");
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const folder = {
    id: "500", type: "folder", name: "Clients",
    path_collection: { entries: [{ id: "0", type: "folder", name: "All Files" }], total_count: 1 },
  };
  const impl = async (url, init = {}) => {
    const u = new URL(String(url));
    const call = { pathname: u.pathname, method: String(init.method || "GET").toUpperCase() };
    calls.push(call);
    if (call.pathname === "/api/2.0/files/content" && call.method === "POST") {
      return json({ total_count: 1, entries: [{ id: "901", type: "file", name: "note.txt" }] });
    }
    if (call.pathname === "/2.0/folders/500" && call.method === "GET") return json(folder);
    if (call.pathname === "/2.0/files/901" && call.method === "GET") {
      return json({ id: "901", type: "file", name: "note.txt", size: bytes.length, sha1: digest, file_version: { id: "fv-1", type: "file_version", sha1: digest } });
    }
    return json({ code: "not_found" }, 404);
  };
  return { impl, calls };
}

/** The pending pages, wired the way boot wires them — with the approval's OWN clock, and a client
 *  built exactly as the fixed phase-3 tests build one: the SAME injected clock. */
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
    now: () => INJECTED_NOW,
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
  return { page, lines };
}

test("an approval judged at an injected past clock renews nothing and writes the file", async () => {
  const home = await makeHome();
  const bytes = Buffer.from("hi");
  const staged = await M.store.stagePendingWrite({
    crowHome: home,
    op: "upload",
    target: { parent_id: "500", name: "note.txt" },
    bytes,
    requestedBy: { kind: "owner", label: "Box tools" },
    now: INJECTED_NOW,
    notify: null,
  });
  assert.equal(staged.ok, true, JSON.stringify(staged));

  const box = fakeBox(bytes);
  // The client is built the way the fixed tests build one: the SAME clock the router is handed.
  const client = M.client.createBoxFilesClient({
    crowHome: home, fetchImpl: box.impl, now: () => INJECTED_NOW, notify: async () => {},
    endpoints: { apiBaseUrl: BOX_TEST_API },
  });
  const dash = await startDash({ home, client });

  const res = await dash.page(`${M.pending.BOX_FILES_PENDING_PATH}/${staged.id}/approve`, { method: "POST" });
  assert.equal(res.status, 303, `${res.text.slice(0, 300)} | ${dash.lines.join(" ;; ")}`);

  // NOTHING WAS RENEWED: the token is valid at the clock the approval was given, and the approval must
  // read the same clock. A renewal here is the token read as expired on the real clock.
  assert.equal(box.calls.some((call) => call.pathname === "/oauth2/token"), false,
    `the approval never renews the token: ${JSON.stringify(box.calls)}`);

  const record = M.store.readPendingRecord({ crowHome: home, id: staged.id }).record;
  assert.equal(record.state, "done", `the approved upload was written: ${JSON.stringify(record.result)}`);
  assert.equal(box.calls.some((call) => call.pathname === "/api/2.0/files/content" && call.method === "POST"), true,
    "the write happened");
});