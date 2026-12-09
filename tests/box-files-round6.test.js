/**
 * Box files, phase 1, round 6 (lane B review of #352): RED-first tests for four findings.
 *
 *   MED-1  Disconnect must never say "Disconnected" when the local credential was not deleted.
 *          `client.disconnect()` answers `{deleted, revoked}`; a delete that throws or a lock that
 *          cannot be taken is `deleted: false` with NO revoke attempt (the file still holds the
 *          grant — revoking it would leave a dead token on disk), and the page shows
 *          `boxFiles.notDisconnected`.
 *   MED-2  The `needs_reconnect` latch is only for a refresh that MAY have reached Box: a response
 *          (401 / 400 invalid_grant) or an answer-less timeout. A connection-phase failure
 *          (ENOTFOUND, ECONNREFUSED, a TLS handshake code…) is transient `refresh_failed`: no latch,
 *          nothing written, and the next call tries again.
 *   LOW-a  The one-time OAuth `code` never goes to the on-disk service-hash list; it is masked in
 *          this process's display set (under the Box owner) only.
 *   LOW-b  `missing_credentials` is a named entry in `BOX_FILES_ERROR_KEYS` (the existing
 *          `boxFiles.credentials` sentence) and the route answers 400 like the page's other
 *          refusals.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmScratch } from "./helpers/safe-rm.js";
import { csrfTokenFor } from "./helpers/csrf-token.mjs";

const root = mkdtempSync(join(tmpdir(), "box-files-r6-"));
after(() => rmScratch(root));

const { default: express } = await import("express");
const { csrfMiddleware } = await import("../servers/gateway/dashboard/shared/csrf.js");
const {
  boxFilesRouter, BOX_FILES_PATH, BOX_FILES_CALLBACK_PATH, BOX_FILES_COPY, BOX_FILES_ERROR_KEYS,
  BOX_FILES_STATUS_KEYS,
} = await import("../servers/gateway/routes/box-files.js");
const { createBoxFilesClient, BOX_ENDPOINTS } = await import("../servers/gateway/box-files/client.js");
const { boxFilesSecretsPath, readBoxFilesSecrets, writeBoxFilesSecrets } = await import("../servers/gateway/box-files/secrets.js");
const { cardHashOf, readServiceHashes, recordServiceSecretValues } = await import("../servers/shared/secret-values.js");

const CONFIGURED = "https://crow.example.ts.net";
const CALLBACK = `${CONFIGURED}${BOX_FILES_CALLBACK_PATH}`;
const CLIENT_ID = "client-id-1";
const CLIENT_SECRET = "client-secret-SECRET-VALUE";
const ACCESS = "access-token-abc";
const REFRESH = "refresh-token-xyz";
const CODE = "the-one-time-code";

const ORIGINAL_ENV = { gateway: process.env.CROW_GATEWAY_URL, issuer: process.env.CROW_OAUTH_ISSUER_URL };
delete process.env.CROW_OAUTH_ISSUER_URL;
process.env.CROW_GATEWAY_URL = CONFIGURED;
after(() => { process.env.CROW_GATEWAY_URL = ORIGINAL_ENV.gateway ?? ""; });

const servers = [];
let n = 0;

async function makeHome(secrets = null) {
  const home = join(root, `h${(n += 1)}`);
  mkdirSync(join(home, "secrets"), { recursive: true, mode: 0o700 });
  chmodSync(join(home, "secrets"), 0o700);
  if (secrets) await writeBoxFilesSecrets({ crowHome: home, secrets });
  return home;
}

const SAVED = () => ({
  clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, accessToken: ACCESS, refreshToken: REFRESH,
  expiresAt: 5_000_000, account: { id: "42", name: "alex" },
});

const storedRaw = (home) => JSON.parse(readFileSync(boxFilesSecretsPath(home), "utf8"));

/** A fake Box: the token URL, the current-user call and the revoke URL. */
function fakeBox({ code = CODE, revoke = () => new Response("{}", { status: 200 }) } = {}) {
  const calls = [];
  const impl = async (url, init = {}) => {
    const call = { url: String(url), init, body: typeof init.body === "string" ? init.body : null };
    calls.push(call);
    if (call.url === BOX_ENDPOINTS.tokenUrl) {
      const form = new URLSearchParams(call.body);
      if (form.get("grant_type") === "authorization_code" && form.get("code") !== code) {
        return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
      }
      return new Response(JSON.stringify({
        access_token: ACCESS, refresh_token: REFRESH, expires_in: 3600, token_type: "bearer",
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (call.url === `${BOX_ENDPOINTS.apiBaseUrl}/users/me`) {
      return new Response(JSON.stringify({ id: "42", name: "alex" }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (call.url === BOX_ENDPOINTS.revokeUrl) return revoke(call);
    return new Response("{}", { status: 404 });
  };
  return { impl, calls };
}

/**
 * One listening dashboard stand-in: the real CSRF rail, then the real box-files router over a real
 * client. `recordSecrets` writes this home's ON-DISK service-hash list (as production does), and
 * `recordDisplaySecrets` is an accumulator standing in for the process's display mask.
 */
async function startWorld({ home, box = fakeBox(), clientDeps = {}, client = null, routeDeps = {} } = {}) {
  const lines = [];
  const masked = [];
  const display = [];
  const bells = [];
  const log = { warn: (l) => lines.push(String(l)), error: (l) => lines.push(String(l)) };
  const recordSecrets = (values) => recordServiceSecretValues(values, { CROW_HOME: home });
  const recordDisplay = (values, options = {}) => { display.push({ values: [...values], options }); };
  const realClient = client || createBoxFilesClient({
    crowHome: home,
    fetchImpl: box.impl,
    now: () => 1_700_000_000_000,
    notify: async (kind) => { bells.push(kind); },
    log,
    recordSecrets,
    recordDisplaySecrets: recordDisplay,
    ...clientDeps,
  });
  const app = express();
  app.use(express.urlencoded({ extended: false }));
  const sessionGate = (req, _res, next) => {
    const cookie = String(req.headers.cookie || "");
    const m = /(?:^|;\s*)crow_session=([^;]+)/.exec(cookie);
    if (m) req.dashboardSession = m[1];
    next();
  };
  const dash = express.Router();
  dash.use("/dashboard", csrfMiddleware);
  dash.use(boxFilesRouter(sessionGate, {
    crowHome: home,
    openDb: () => ({ execute: async () => ({ rows: [] }), close() {} }),
    ownerCheck: async () => true,
    client: realClient,
    recordSecrets,
    recordDisplaySecrets: recordDisplay,
    log,
    ...routeDeps,
  }));
  app.use(dash);
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  servers.push(server);
  return { server, port: server.address().port, lines, masked, display, bells, client: realClient, responses: [] };
}

after(() => { for (const s of servers) s.close(); });

function call(world, method, path, { body, token = "session-a", csrf = true, headers = {}, host = `127.0.0.1:${world.port}`, proto = "http" } = {}) {
  const form = body === undefined ? null : (typeof body === "string" ? body : new URLSearchParams(body).toString());
  const h = { host, ...(proto ? { "x-forwarded-proto": proto } : {}), ...headers };
  if (form !== null) {
    h["content-type"] = "application/x-www-form-urlencoded";
    h["content-length"] = Buffer.byteLength(form);
  }
  if (token) h.cookie = `crow_session=${token}`;
  if (token && csrf && form !== null) {
    const params = new URLSearchParams(form);
    params.set("_csrf", csrf === true ? csrfTokenFor(token) : String(csrf));
    const withToken = params.toString();
    h["content-length"] = Buffer.byteLength(withToken);
    return send(world, method, path, h, withToken);
  }
  return send(world, method, path, h, form);
}

function send(world, method, path, headers, payload) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: world.port, method, path, headers, agent: false }, (res) => {
      let text = "";
      res.on("data", (c) => { text += c; });
      res.on("end", () => {
        world.responses.push({ path, status: res.statusCode, text, headers: res.headers });
        resolve({ status: res.statusCode, headers: res.headers, text, location: res.headers.location });
      });
    });
    req.on("error", reject);
    req.end(payload === null ? undefined : payload);
  });
}

const get = (world, path, opts) => call(world, "GET", path, opts);
const post = (world, path, body, opts) => call(world, "POST", path, { body, ...opts });

async function signIn(world) {
  const started = await post(world, `${BOX_FILES_PATH}/connect`, {}, { host: "crow.example.ts.net", proto: "https" });
  assert.equal(started.status, 302, started.text);
  const state = new URL(started.location).searchParams.get("state");
  assert.ok(state, "the authorize URL carries a state");
  return get(world, `${BOX_FILES_CALLBACK_PATH}?code=${encodeURIComponent(CODE)}&state=${encodeURIComponent(state)}`, {
    host: "crow.example.ts.net", proto: "https",
  });
}

/** A transport that records the call and fails with `err` (a connection never made). */
function failingFetch(err) {
  const calls = [];
  const impl = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    throw err;
  };
  return { impl, calls };
}

/* =====================================================================
 * MED-1 — a disconnect is only "Disconnected" when the file is really gone.
 * ===================================================================== */

test("MED-1: a delete that throws answers deleted:false, revokes NOTHING and leaves the file", async () => {
  const home = await makeHome(SAVED());
  const box = fakeBox();
  const lines = [];
  const client = createBoxFilesClient({
    crowHome: home,
    fetchImpl: box.impl,
    now: () => 1_700_000_000_000,
    log: { warn: (l) => lines.push(String(l)), error: (l) => lines.push(String(l)) },
    recordSecrets: () => {},
    recordDisplaySecrets: () => {},
    deleteSecretsUnlocked: async () => { throw Object.assign(new Error("permission denied"), { code: "EACCES" }); },
  });

  const result = await client.disconnect();
  assert.deepEqual(result, { deleted: false, revoked: false }, "the delete failed, so nothing is disconnected");
  assert.equal(box.calls.filter((c) => c.url === BOX_ENDPOINTS.revokeUrl).length, 0,
    "the grant is still on disk, so it is NOT revoked (a dead token on disk is worse)");
  const stored = readBoxFilesSecrets({ crowHome: home });
  assert.equal(stored.connected, true, "the local credential is still there");
  assert.equal(stored.secrets.refreshToken, REFRESH);
  for (const line of lines) {
    assert.ok(!line.includes(REFRESH) && !line.includes(ACCESS) && !line.includes(CLIENT_SECRET), `no secret in a log line: ${line}`);
  }
});

test("MED-1: a lock that cannot be taken answers deleted:false, revokes NOTHING and leaves the file", async () => {
  const home = await makeHome(SAVED());
  const box = fakeBox();
  const client = createBoxFilesClient({
    crowHome: home,
    fetchImpl: box.impl,
    now: () => 1_700_000_000_000,
    log: { warn: () => {}, error: () => {} },
    recordSecrets: () => {},
    recordDisplaySecrets: () => {},
    withLock: async () => { throw Object.assign(new Error("lock_timeout"), { code: "lock_timeout" }); },
  });

  const result = await client.disconnect();
  assert.deepEqual(result, { deleted: false, revoked: false });
  assert.equal(box.calls.length, 0, "no revoke was attempted");
  assert.equal(readBoxFilesSecrets({ crowHome: home }).connected, true, "the file was never touched");
});

test("MED-1: a delete that works answers deleted:true and still revokes", async () => {
  const home = await makeHome(SAVED());
  const box = fakeBox();
  const client = createBoxFilesClient({
    crowHome: home,
    fetchImpl: box.impl,
    now: () => 1_700_000_000_000,
    log: { warn: () => {}, error: () => {} },
    recordSecrets: () => {},
    recordDisplaySecrets: () => {},
  });
  assert.deepEqual(await client.disconnect(), { deleted: true, revoked: true });
  assert.equal(readBoxFilesSecrets({ crowHome: home }).reason, "missing");
  assert.equal(box.calls.filter((c) => c.url === BOX_ENDPOINTS.revokeUrl).length, 1);
});

test("MED-1: the page says 'Not disconnected' when the delete throws, and never 'Disconnected'", async () => {
  const home = await makeHome(SAVED());
  const box = fakeBox();
  const world = await startWorld({
    home,
    box,
    clientDeps: { deleteSecretsUnlocked: async () => { throw Object.assign(new Error("permission denied"), { code: "EACCES" }); } },
  });

  const res = await post(world, `${BOX_FILES_PATH}/disconnect`, {});
  assert.equal(res.status, 302);
  assert.equal(res.location, `${BOX_FILES_PATH}?boxStatus=not_disconnected`, "the route names the new outcome");
  assert.equal(box.calls.filter((c) => c.url === BOX_ENDPOINTS.revokeUrl).length, 0, "no revoke on a file that is still there");
  assert.equal(readBoxFilesSecrets({ crowHome: home }).connected, true, "the file still holds the grant");

  const page = await get(world, res.location);
  assert.ok(page.text.includes(BOX_FILES_COPY.en.notDisconnected), page.text.slice(0, 600));
  assert.ok(!page.text.includes(BOX_FILES_COPY.en.revokeOk), "the page never claims a disconnect that did not happen");
  assert.ok(!page.text.includes(BOX_FILES_COPY.en.revokeFailed), "and never the 'disconnected, could not revoke' line either");
});

test("MED-1: the page says 'Not disconnected' when the lock cannot be taken (English and Spanish)", async () => {
  const home = await makeHome(SAVED());
  const box = fakeBox();
  const world = await startWorld({
    home,
    box,
    clientDeps: { withLock: async () => { throw Object.assign(new Error("lock_timeout"), { code: "lock_timeout" }); } },
  });

  const res = await post(world, `${BOX_FILES_PATH}/disconnect`, {});
  assert.equal(res.location, `${BOX_FILES_PATH}?boxStatus=not_disconnected`);
  assert.equal(box.calls.length, 0, "no revoke was attempted");
  assert.equal(readBoxFilesSecrets({ crowHome: home }).connected, true);

  const page = await get(world, res.location);
  assert.ok(page.text.includes(BOX_FILES_COPY.en.notDisconnected));
  assert.equal(
    BOX_FILES_COPY.en.notDisconnected,
    "Not disconnected. Crow could not remove the saved Box access. Try again.",
    "the approved English sentence, verbatim",
  );
  assert.equal(
    BOX_FILES_COPY.es.notDisconnected,
    "No se desconectó. Crow no pudo borrar el acceso guardado de Box. Vuelve a intentarlo.",
    "the approved Spanish sentence, verbatim",
  );
  const spanish = await get(world, res.location, { token: null, headers: { cookie: "crow_session=session-a; crow_lang=es" } });
  assert.ok(spanish.text.includes(BOX_FILES_COPY.es.notDisconnected), spanish.text.slice(0, 600));
});

/* =====================================================================
 * MED-2 — the latch is only for a refresh that MAY have reached Box.
 * ===================================================================== */

test("MED-2: a connection-phase failure (ENOTFOUND) is transient refresh_failed and latches nothing", async () => {
  const home = await makeHome(SAVED());
  const error = Object.assign(new TypeError("fetch failed"), {
    cause: Object.assign(new Error("getaddrinfo ENOTFOUND api.box.com"), { code: "ENOTFOUND" }),
  });
  const box = failingFetch(error);
  const bells = [];
  const client = createBoxFilesClient({
    crowHome: home,
    fetchImpl: box.impl,
    now: () => 5_000_000,
    notify: async (kind) => { bells.push(kind); },
    log: { warn: () => {}, error: () => {} },
    recordSecrets: () => {},
    recordDisplaySecrets: () => {},
  });

  await assert.rejects(() => client.refreshNow(), (err) => {
    assert.equal(err.code, "refresh_failed", "a name that does not resolve is transient");
    assert.equal(err.message, "Box did not renew the access.");
    return true;
  });
  assert.deepEqual(bells, [], "no reconnect bell");
  assert.equal(client.status().needsReconnect, false);
  assert.equal("needs_reconnect" in storedRaw(home), false, "nothing was written to the file");
  assert.equal(storedRaw(home).refresh_token, REFRESH, "the pair is untouched");

  // Nothing latched: the next call tries again (and fails the same way, not with needs_reconnect).
  await assert.rejects(() => client.refreshNow(), (err) => err.code === "refresh_failed");
  assert.equal(box.calls.length, 2, "a transient failure is retried");
});

test("MED-2: ECONNREFUSED (a direct code, or inside an AggregateError cause) latches nothing", async () => {
  for (const error of [
    Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
    Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(
        new AggregateError([Object.assign(new Error("connect ECONNREFUSED ::1:443"), { code: "ECONNREFUSED" })], "connect ECONNREFUSED"),
        { code: "ECONNREFUSED" },
      ),
    }),
  ]) {
    const home = await makeHome(SAVED());
    const box = failingFetch(error);
    const client = createBoxFilesClient({
      crowHome: home,
      fetchImpl: box.impl,
      now: () => 5_000_000,
      notify: async () => { throw new Error("no bell may ring"); },
      log: { warn: () => {}, error: () => {} },
      recordSecrets: () => {},
      recordDisplaySecrets: () => {},
    });
    await assert.rejects(() => client.refreshNow(), (err) => err.code === "refresh_failed");
    assert.equal(client.status().needsReconnect, false);
    assert.equal("needs_reconnect" in storedRaw(home), false, "nothing was written");
  }
});

test("MED-2: every TLS handshake code is transient and latches nothing", async () => {
  const codes = [
    "ERR_TLS_CERT_ALTNAME_INVALID",
    "CERT_HAS_EXPIRED",
    "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
    "DEPTH_ZERO_SELF_SIGNED_CERT",
    "SELF_SIGNED_CERT_IN_CHAIN",
  ];
  for (const code of codes) {
    const home = await makeHome(SAVED());
    const box = failingFetch(Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(new Error(code.toLowerCase()), { code }),
    }));
    const client = createBoxFilesClient({
      crowHome: home,
      fetchImpl: box.impl,
      now: () => 5_000_000,
      notify: async () => { throw new Error(`no bell may ring for ${code}`); },
      log: { warn: () => {}, error: () => {} },
      recordSecrets: () => {},
      recordDisplaySecrets: () => {},
    });
    await assert.rejects(() => client.refreshNow(), (err) => err.code === "refresh_failed", code);
    assert.equal(client.status().needsReconnect, false, `${code} latched`);
    assert.equal("needs_reconnect" in storedRaw(home), false, `${code} wrote a marker`);
  }
});

test("MED-2: a refresh that may have reached Box still latches (a post-connect timeout)", async () => {
  const home = await makeHome(SAVED());
  const box = failingFetch(Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError", code: "UND_ERR_HEADERS_TIMEOUT" }));
  const bells = [];
  const client = createBoxFilesClient({
    crowHome: home,
    fetchImpl: box.impl,
    now: () => 5_000_000,
    notify: async (kind) => { bells.push(kind); },
    log: { warn: () => {}, error: () => {} },
    recordSecrets: () => {},
    recordDisplaySecrets: () => {},
  });
  await assert.rejects(() => client.refreshNow(), (err) => err.code === "needs_reconnect");
  assert.deepEqual(bells, ["needs_reconnect"]);
  assert.equal(storedRaw(home).needs_reconnect, true, "the marker is written");

  // And a deadline that fired with no explanation at all: fail safe, latch.
  const home2 = await makeHome(SAVED());
  const hung = createBoxFilesClient({
    crowHome: home2,
    fetchImpl: () => new Promise(() => {}),
    now: () => 5_000_000,
    refreshTimeoutMs: 30,
    notify: async () => {},
    log: { warn: () => {}, error: () => {} },
    recordSecrets: () => {},
    recordDisplaySecrets: () => {},
  });
  await assert.rejects(() => hung.refreshNow(), (err) => err.code === "needs_reconnect");
  assert.equal(storedRaw(home2).needs_reconnect, true, "a silent timeout may have been sent, so it latches");
});

test("MED-2: a refusal from Box (401, or 400 invalid_grant) still latches", async () => {
  for (const response of [
    () => new Response("{}", { status: 401 }),
    () => new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400, headers: { "content-type": "application/json" } }),
  ]) {
    const home = await makeHome(SAVED());
    const box = { impl: async () => response(), calls: [] };
    const client = createBoxFilesClient({
      crowHome: home,
      fetchImpl: box.impl,
      now: () => 5_000_000,
      notify: async () => {},
      log: { warn: () => {}, error: () => {} },
      recordSecrets: () => {},
      recordDisplaySecrets: () => {},
    });
    await assert.rejects(() => client.refreshNow(), (err) => err.code === "needs_reconnect");
    assert.equal(storedRaw(home).needs_reconnect, true, "an answer from Box means the token may be spent");
  }
});

/* =====================================================================
 * LOW-a — the one-time code never joins the on-disk service-hash list.
 * ===================================================================== */

test("LOW-a: a finished sign-in adds no hash for the one-time code to this home's list", async () => {
  const home = await makeHome();
  const box = fakeBox();
  const world = await startWorld({ home, box });

  // The app save is the value that STAYS, so its hash is on disk (and stays there).
  const saved = await post(world, `${BOX_FILES_PATH}/credentials`, { client_id: CLIENT_ID, client_secret: CLIENT_SECRET });
  assert.equal(saved.status, 302, saved.text);
  const before = readServiceHashes({ CROW_HOME: home });
  assert.ok(before.has(cardHashOf(CLIENT_SECRET)), "the client secret joins the on-disk list");

  const done = await signIn(world);
  assert.equal(done.location, `${BOX_FILES_PATH}?boxStatus=connected`, done.text);
  assert.equal(readBoxFilesSecrets({ crowHome: home }).connected, true, "the sign-in really stored the session");

  const after = readServiceHashes({ CROW_HOME: home });
  assert.equal(after.has(cardHashOf(CODE)), false, "the one-time code's hash is NOT on disk");
  assert.equal(after.size, before.size, `the on-disk hash list did not grow (${before.size} -> ${after.size})`);
  assert.ok(
    world.display.some((call) => call.options.owner === "box-files" && call.values.includes(CODE)),
    "the code goes to the Box owner's in-memory display set instead (so logs still mask it)",
  );
  for (const value of [CODE, ACCESS, REFRESH]) {
    assert.equal(after.has(cardHashOf(value)), false, "a rotating or one-time value is never a file hash");
  }
});

/* =====================================================================
 * Round 7 (lane B MED-3) — a reset may arrive AFTER Box rotated, so it latches;
 * and the TLS rule is handshake-time codes only, never a bare `ERR_TLS_` prefix.
 * ===================================================================== */

/** A client over a home holding SAVED(), whose refresh POST fails with `error`. */
function refreshFailingClient(home, error, bells = []) {
  const box = failingFetch(error);
  const client = createBoxFilesClient({
    crowHome: home,
    fetchImpl: box.impl,
    now: () => 5_000_000,
    notify: async (kind) => { bells.push(kind); },
    log: { warn: () => {}, error: () => {} },
    recordSecrets: () => {},
    recordDisplaySecrets: () => {},
  });
  return { client, box, bells };
}

test("MED-3 r7: ECONNRESET latches needs_reconnect and writes the marker", async () => {
  const home = await makeHome(SAVED());
  const bells = [];
  const { client, box } = refreshFailingClient(
    home,
    Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
    bells,
  );

  await assert.rejects(() => client.refreshNow(), (err) => {
    assert.equal(err.code, "needs_reconnect", "a reset can arrive after Box received the POST and rotated");
    assert.equal(err.message, "Box needs to be reconnected.");
    return true;
  });
  assert.deepEqual(bells, ["needs_reconnect"], "the owner is told once");
  assert.equal(client.status().needsReconnect, true, "the latch is in this process");
  assert.equal(storedRaw(home).needs_reconnect, true, "the marker is written, so a restart does not spend it again");
  assert.equal(storedRaw(home).refresh_token, REFRESH, "the pair itself is left as it is");

  // And the latch is real: nothing spends that token again.
  await assert.rejects(() => client.refreshNow(), (err) => err.code === "needs_reconnect");
  assert.equal(box.calls.length, 1, "no second POST with a token Box may already have replaced");
});

test("MED-3 r7: ECONNRESET inside an AggregateError latches too", async () => {
  const home = await makeHome(SAVED());
  const bells = [];
  const error = Object.assign(new TypeError("fetch failed"), {
    cause: Object.assign(
      new AggregateError([Object.assign(new Error("read ECONNRESET ::1:443"), { code: "ECONNRESET" })], "read ECONNRESET"),
      { code: "ECONNRESET" },
    ),
  });
  const { client } = refreshFailingClient(home, error, bells);

  await assert.rejects(() => client.refreshNow(), (err) => err.code === "needs_reconnect");
  assert.deepEqual(bells, ["needs_reconnect"]);
  assert.equal(client.status().needsReconnect, true);
  assert.equal(storedRaw(home).needs_reconnect, true, "the marker reaches the file, not just memory");
});

test("MED-3 r7: ERR_TLS_RENEGOTIATION_DISABLED latches (it is not a handshake-time code)", async () => {
  const home = await makeHome(SAVED());
  const bells = [];
  const error = Object.assign(new TypeError("fetch failed"), {
    cause: Object.assign(new Error("renegotiation disabled"), { code: "ERR_TLS_RENEGOTIATION_DISABLED" }),
  });
  const { client } = refreshFailingClient(home, error, bells);

  await assert.rejects(() => client.refreshNow(), (err) => {
    assert.equal(err.code, "needs_reconnect", "a renegotiation refusal happens on a live connection");
    return true;
  });
  assert.deepEqual(bells, ["needs_reconnect"]);
  assert.equal(storedRaw(home).needs_reconnect, true, "the marker is written");
});

test("MED-3 r7: the connection-phase and handshake-time codes are still transient", async () => {
  const codes = [
    "ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH", "UND_ERR_CONNECT_TIMEOUT",
    "ERR_TLS_CERT_ALTNAME_INVALID", "ERR_TLS_HANDSHAKE_TIMEOUT",
    "CERT_HAS_EXPIRED", "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN",
  ];
  for (const code of codes) {
    const home = await makeHome(SAVED());
    const bells = [];
    const { client, box } = refreshFailingClient(home, Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(new Error(code.toLowerCase()), { code }),
    }), bells);
    await assert.rejects(() => client.refreshNow(), (err) => err.code === "refresh_failed", code);
    assert.deepEqual(bells, [], `${code} rang a bell`);
    assert.equal(client.status().needsReconnect, false, `${code} latched`);
    assert.equal("needs_reconnect" in storedRaw(home), false, `${code} wrote a marker`);
    // Nothing was sent, so the next call simply tries again.
    await assert.rejects(() => client.refreshNow(), (err) => err.code === "refresh_failed", code);
    assert.equal(box.calls.length, 2, `${code} is retried, not latched`);
  }
});

/* =====================================================================
 * LOW-b — missing credentials is a named refusal, answered 400.
 * ===================================================================== */

test("LOW-b: missing_credentials is in BOX_FILES_ERROR_KEYS and answers 400 with the credentials line", async () => {
  assert.ok(BOX_FILES_ERROR_KEYS.includes("missing_credentials"), `BOX_FILES_ERROR_KEYS: ${BOX_FILES_ERROR_KEYS.join(",")}`);
  assert.ok(BOX_FILES_STATUS_KEYS.includes("not_disconnected"), `BOX_FILES_STATUS_KEYS: ${BOX_FILES_STATUS_KEYS.join(",")}`);

  const home = await makeHome();
  const world = await startWorld({ home });
  const res = await post(world, `${BOX_FILES_PATH}/connect`, {}, { host: "crow.example.ts.net", proto: "https" });
  assert.equal(res.status, 400, "the page's other refusals answer 400");
  assert.ok(res.text.includes(BOX_FILES_COPY.en.credentials), res.text.slice(0, 600));
  assert.ok(!res.text.includes("?state="), "a refusal starts no sign-in");

  // The same key is understood when it arrives as `?boxError=`.
  const page = await get(world, `${BOX_FILES_PATH}?boxError=missing_credentials`);
  assert.equal(page.status, 200);
  assert.ok(page.text.includes(BOX_FILES_COPY.en.credentials));
});

/* =====================================================================
 * Round 5 — the setup page's plain-text 403 body is the approved owner-only line, in the owner's
 * language (`fixit.flash.ownerOnly`), not a hard-coded English sentence.
 * ===================================================================== */

test("R5: the setup page's 403 body is the approved owner-only line, English and Spanish", async () => {
  const { t } = await import("../servers/gateway/dashboard/shared/i18n.js");
  const home = await makeHome(SAVED());
  const world = await startWorld({ home, routeDeps: { ownerCheck: async () => false } });

  const english = await get(world, BOX_FILES_PATH);
  assert.equal(english.status, 403);
  assert.equal(
    english.text,
    "Only the owner, signed in on this Crow, can do that.",
    "the approved owner-only line, verbatim",
  );
  assert.equal(english.text, t("fixit.flash.ownerOnly", "en"), "the body is the i18n key's line");

  const spanish = await get(world, BOX_FILES_PATH, {
    token: null, headers: { cookie: "crow_session=session-a; crow_lang=es" },
  });
  assert.equal(spanish.status, 403);
  assert.equal(
    spanish.text,
    "Solo el propietario, con la sesión iniciada en este Crow, puede hacer eso.",
    "the approved Spanish line, verbatim",
  );
  assert.equal(spanish.text, t("fixit.flash.ownerOnly", "es"));
});