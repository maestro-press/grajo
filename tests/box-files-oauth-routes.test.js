/**
 * Box files, phase 1: the dashboard setup page and its routes
 * (servers/gateway/routes/box-files.js).
 *
 * The page and its four writes are the owner's alone, and the rails are Crow Mail's:
 * a dashboard session, the dashboard's server-bound CSRF check on every POST, a relayed
 * (contained-bot) socket refused, and Tailscale Funnel refused even on an install that has opened
 * the gateway-wide middleware. Connect refuses to start unless the page is open at this machine's
 * configured dashboard address, and says which address to open.
 *
 * The sign-in itself is the mail wizard's: a flow store that SPENDS the state before the code is
 * read (so a replay, an expired flow and another session's flow are one answer), PKCE plus the
 * client secret, and nothing stored until Box has answered.
 *
 * No secret value — the client secret, the code, the access token, the refresh token — ever
 * appears in a response body, a URL, or a log line.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmScratch } from "./helpers/safe-rm.js";
import { csrfTokenFor } from "./helpers/csrf-token.mjs";

const root = mkdtempSync(join(tmpdir(), "box-files-oauth-"));
after(() => rmScratch(root));

const { default: express } = await import("express");
const { csrfMiddleware } = await import("../servers/gateway/dashboard/shared/csrf.js");
const { createFlowStore } = await import("../servers/gateway/mail/oauth/state.js");
const {
  boxFilesRouter, BOX_FILES_PATH, BOX_FILES_CALLBACK_PATH, BOX_FILES_COPY, boxRedirectUri,
} = await import("../servers/gateway/routes/box-files.js");
const { createBoxFilesClient, BOX_ENDPOINTS } = await import("../servers/gateway/box-files/client.js");
const { boxFilesSecretsPath, readBoxFilesSecrets, writeBoxFilesSecrets } = await import("../servers/gateway/box-files/secrets.js");

const CONFIGURED = "https://crow.example.ts.net";
const CALLBACK = `${CONFIGURED}${BOX_FILES_CALLBACK_PATH}`;
const CLIENT_ID = "client-id-1";
const CLIENT_SECRET = "client-secret-SECRET-VALUE";
const ACCESS = "access-token-abc";
const REFRESH = "refresh-token-xyz";

const servers = [];
const homes = [];
let n = 0;

const ORIGINAL_ENV = { gateway: process.env.CROW_GATEWAY_URL, issuer: process.env.CROW_OAUTH_ISSUER_URL };
delete process.env.CROW_OAUTH_ISSUER_URL;
process.env.CROW_GATEWAY_URL = CONFIGURED;

after(() => { process.env.CROW_GATEWAY_URL = ORIGINAL_ENV.gateway ?? ""; });

/** A fresh Crow home (secrets/ 0700), optional pre-seeded credential. */
async function makeHome(secrets = null) {
  const home = join(root, `h${(n += 1)}`);
  mkdirSync(join(home, "secrets"), { recursive: true, mode: 0o700 });
  chmodSync(join(home, "secrets"), 0o700);
  if (secrets) await writeBoxFilesSecrets({ crowHome: home, secrets });
  homes.push(home);
  return home;
}

const SAVED = () => ({
  clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, accessToken: ACCESS, refreshToken: REFRESH,
  expiresAt: 5_000_000, account: { id: "42", name: "alex" },
});

/** A fake Box: the token URL, the current-user call and the revoke URL. */
function fakeBox({ code = "the-code", account = { id: "42", name: "alex" }, revoke = () => new Response("{}", { status: 200 }) } = {}) {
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
      return new Response(JSON.stringify(account), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (call.url === BOX_ENDPOINTS.revokeUrl) return revoke(call);
    return new Response("{}", { status: 404 });
  };
  return { impl, calls };
}

/** One listening dashboard stand-in: the real CSRF rail, then the real box-files router. */
async function startApp({ home, box = fakeBox(), ownerCheck = async () => true, flowStore } = {}) {
  const bells = [];
  const lines = [];
  const masked = [];
  const responses = [];
  const client = createBoxFilesClient({
    crowHome: home,
    fetchImpl: box.impl,
    now: () => 1_700_000_000_000,
    notify: async (kind) => { bells.push(kind); },
    log: { warn: (l) => lines.push(String(l)), error: (l) => lines.push(String(l)) },
    recordSecrets: (values) => { masked.push(...values); },
    // The rotating pair goes to the in-memory DISPLAY mask (round 4, item 4), never to a file.
    recordDisplaySecrets: (values) => { masked.push(...values); },
  });
  const app = express();
  app.use(express.urlencoded({ extended: false }));
  app.use(express.json());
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
    ownerCheck,
    client,
    flowStore,
    recordSecrets: (values) => { masked.push(...values); },
    // ..and the display recorder (the one-time code and the rotating pair go here, never on disk).
    recordDisplaySecrets: (values) => { masked.push(...values); },
    log: { warn: (l) => lines.push(String(l)), error: (l) => lines.push(String(l)) },
  }));
  app.use(dash);
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  servers.push(server);
  return { server, port: server.address().port, bells, lines, masked, responses, client };
}

after(() => { for (const s of servers) s.close(); });

/** One request. `host`/`proto` decide which origin the request looks like it came from. */
function call(world, method, path, {
  body, token = "session-a", csrf = true, headers = {}, host = `127.0.0.1:${world.port}`, proto = "http",
  localAddress, cookie = true,
} = {}) {
  const form = body === undefined ? null : (typeof body === "string" ? body : new URLSearchParams(body).toString());
  const h = { host, ...(proto ? { "x-forwarded-proto": proto } : {}), ...headers };
  if (form !== null) {
    h["content-type"] = "application/x-www-form-urlencoded";
    h["content-length"] = Buffer.byteLength(form);
  }
  if (cookie && token) h.cookie = `crow_session=${token}`;
  if (cookie && token && csrf && form !== null) {
    const params = new URLSearchParams(form);
    params.set("_csrf", csrf === true ? csrfTokenFor(token) : String(csrf));
    const withToken = params.toString();
    h["content-length"] = Buffer.byteLength(withToken);
    return send(world, method, path, h, withToken, localAddress);
  }
  return send(world, method, path, h, form, localAddress);
}

function send(world, method, path, headers, payload, localAddress) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: "127.0.0.1", port: world.port, method, path, headers, agent: false,
      ...(localAddress ? { localAddress } : {}),
    }, (res) => {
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

/** The `state` a Connect redirect carries. */
function stateOf(location) {
  const url = new URL(location);
  return url.searchParams.get("state");
}

/** Finish a sign-in: POST connect, then the callback with the state it minted. */
async function signIn(world, { token = "session-a" } = {}) {
  const started = await post(world, `${BOX_FILES_PATH}/connect`, {}, { token, host: "crow.example.ts.net", proto: "https" });
  assert.equal(started.status, 302, started.text);
  const state = stateOf(started.location);
  assert.ok(state, "the authorize URL carries a state");
  return get(world, `${BOX_FILES_CALLBACK_PATH}?code=the-code&state=${encodeURIComponent(state)}`, {
    token, host: "crow.example.ts.net", proto: "https",
  });
}

/* ------------------------------------------------------------------- the page */

test("the page carries the approved words, the redirect URI, and no secret", async () => {
  const home = await makeHome();
  const world = await startApp({ home });

  const page = await get(world, BOX_FILES_PATH);
  assert.equal(page.status, 200);
  const copy = BOX_FILES_COPY.en;
  for (const key of ["title", "intro", "step1", "step2", "step3", "connect", "noAddress", "refused", "expired", "wrongAddress"]) {
    assert.ok(copy[key], `copy.${key} exists`);
  }
  assert.ok(page.text.includes(copy.intro), "the intro sentence is on the page");
  assert.ok(page.text.includes(copy.step1));
  assert.ok(page.text.includes(copy.step2));
  assert.ok(page.text.includes(copy.step3));
  assert.ok(page.text.includes(copy.connect), "the Connect button");
  assert.ok(page.text.includes(CALLBACK), "the exact redirect URI the app must carry");
  assert.ok(!page.text.includes(CLIENT_SECRET), "no secret on the page");
  assert.equal(page.headers["cache-control"], "no-store");
});

test("the page speaks Spanish when the dashboard's language is Spanish", async () => {
  const home = await makeHome();
  const world = await startApp({ home });
  const page = await get(world, BOX_FILES_PATH, { cookie: false, headers: { cookie: "crow_session=session-a; crow_lang=es" } });
  assert.equal(page.status, 200);
  assert.ok(page.text.includes(BOX_FILES_COPY.es.intro));
  assert.ok(page.text.includes(BOX_FILES_COPY.es.step3));
  assert.ok(page.text.includes(BOX_FILES_COPY.es.connect));
});

test("a non-owner session gets the owner refusal and no page data", async () => {
  const home = await makeHome();
  const world = await startApp({ home, ownerCheck: async () => false });
  const page = await get(world, BOX_FILES_PATH);
  assert.equal(page.status, 403);
  assert.ok(!page.text.includes(CALLBACK), "no redirect URI is handed to a non-owner");
  assert.ok(!page.text.includes(CLIENT_SECRET));
});

test("a relayed (contained-bot) socket is refused", async () => {
  const home = await makeHome();
  const world = await startApp({ home });
  const page = await get(world, BOX_FILES_PATH, { localAddress: "127.0.77.1" });
  assert.equal(page.status, 403);
  assert.ok(!page.text.includes(CALLBACK));
});

test("Tailscale Funnel is refused, whatever the gateway-wide middleware says", async () => {
  const home = await makeHome();
  const world = await startApp({ home });
  const previous = process.env.CROW_DASHBOARD_PUBLIC;
  process.env.CROW_DASHBOARD_PUBLIC = "true";
  try {
    const page = await get(world, BOX_FILES_PATH, { headers: { "tailscale-funnel-request": "1" } });
    assert.equal(page.status, 403);
    const callback = await get(world, `${BOX_FILES_CALLBACK_PATH}?code=c&state=s`, {
      headers: { "tailscale-funnel-request": "1" },
    });
    assert.equal(callback.status, 403);
  } finally {
    if (previous === undefined) delete process.env.CROW_DASHBOARD_PUBLIC;
    else process.env.CROW_DASHBOARD_PUBLIC = previous;
  }
});

/* -------------------------------------------------------------- save id/secret */

test("saving the client id and secret writes the file 0600 and never echoes the secret", async () => {
  const home = await makeHome();
  const world = await startApp({ home });
  const res = await post(world, `${BOX_FILES_PATH}/credentials`, {
    client_id: CLIENT_ID, client_secret: CLIENT_SECRET,
  });
  assert.equal(res.status, 302);
  assert.equal(res.location, `${BOX_FILES_PATH}?boxStatus=saved`);
  assert.ok(!res.text.includes(CLIENT_SECRET), "the answer carries no secret");

  const stored = readBoxFilesSecrets({ crowHome: home });
  assert.equal(stored.secrets.clientId, CLIENT_ID);
  assert.equal(stored.secrets.clientSecret, CLIENT_SECRET);
  assert.equal(stored.connected, false, "no tokens yet");
  assert.ok(world.masked.includes(CLIENT_SECRET), "the secret joined the masking recorder");

  const page = await get(world, `${BOX_FILES_PATH}?boxStatus=saved`);
  assert.ok(!page.text.includes(CLIENT_SECRET), "the page shows only 'saved'");
});

test("a POST without the CSRF token is refused and writes nothing", async () => {
  const home = await makeHome();
  const world = await startApp({ home });
  const res = await post(world, `${BOX_FILES_PATH}/credentials`, {
    client_id: CLIENT_ID, client_secret: CLIENT_SECRET,
  }, { csrf: null });
  assert.equal(res.status, 403);
  assert.equal(readBoxFilesSecrets({ crowHome: home }).reason, "missing");
});

/* ------------------------------------------------------------------- connect */

test("connect refuses without a configured dashboard address, and says so", async () => {
  const home = await makeHome(SAVED());
  const world = await startApp({ home });
  delete process.env.CROW_GATEWAY_URL;
  try {
    const res = await post(world, `${BOX_FILES_PATH}/connect`, {}, { host: "crow.example.ts.net", proto: "https" });
    assert.equal(res.status, 400);
    assert.ok(res.text.includes(BOX_FILES_COPY.en.noAddress));
    assert.equal(boxRedirectUri(process.env).reason, "no_dashboard_address");
  } finally {
    process.env.CROW_GATEWAY_URL = CONFIGURED;
  }
});

test("connect refuses from the wrong address, and names the address to open", async () => {
  const home = await makeHome(SAVED());
  const world = await startApp({ home });
  const res = await post(world, `${BOX_FILES_PATH}/connect`, {}, { host: `127.0.0.1:${world.port}`, proto: "http" });
  assert.equal(res.status, 409);
  assert.ok(res.text.includes(BOX_FILES_COPY.en.wrongAddress.replace("{address}", CONFIGURED)), res.text.slice(0, 400));
});

test("connect mints a PKCE authorize URL at the configured address, and Connect with no saved app is refused", async () => {
  const home = await makeHome(SAVED());
  const world = await startApp({ home });
  const res = await post(world, `${BOX_FILES_PATH}/connect`, {}, { host: "crow.example.ts.net", proto: "https" });
  assert.equal(res.status, 302);
  const url = new URL(res.location);
  assert.equal(url.origin + url.pathname, BOX_ENDPOINTS.authorizeUrl);
  assert.equal(url.searchParams.get("client_id"), CLIENT_ID);
  assert.equal(url.searchParams.get("response_type"), "code");
  assert.equal(url.searchParams.get("redirect_uri"), CALLBACK);
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert.match(url.searchParams.get("code_challenge"), /^[A-Za-z0-9_-]{43}$/);
  assert.match(url.searchParams.get("state"), /^[A-Za-z0-9_-]{43}$/);
  assert.ok(!res.text.includes(CLIENT_SECRET));

  // A home with no saved app cannot start a sign-in (round 6: the page's other refusals answer 400).
  const bare = await makeHome();
  const second = await startApp({ home: bare });
  const refused = await post(second, `${BOX_FILES_PATH}/connect`, {}, { host: "crow.example.ts.net", proto: "https" });
  assert.equal(refused.status, 400);
  assert.ok(refused.text.includes(BOX_FILES_COPY.en.credentials));
});

/* ------------------------------------------------------------------ callback */

test("a plain localhost address is refused: it is not one Box can send a browser back to", async () => {
  const home = await makeHome(SAVED());
  const world = await startApp({ home });
  process.env.CROW_GATEWAY_URL = "http://localhost:3001";
  try {
    assert.equal(boxRedirectUri(process.env).redirectUri, null);
    assert.equal(boxRedirectUri(process.env).reason, "no_dashboard_address");
    const res = await post(world, `${BOX_FILES_PATH}/connect`, {}, { host: "localhost:3001", proto: "http" });
    assert.equal(res.status, 400);
    assert.ok(res.text.includes(BOX_FILES_COPY.en.noAddress));
  } finally {
    process.env.CROW_GATEWAY_URL = CONFIGURED;
  }
});

test("the callback trades the code, reads the account name and stores the whole session", async () => {
  const home = await makeHome({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  const box = fakeBox();
  const world = await startApp({ home, box });
  const res = await signIn(world);

  assert.equal(res.status, 302);
  assert.equal(res.location, `${BOX_FILES_PATH}?boxStatus=connected`);
  const stored = readBoxFilesSecrets({ crowHome: home });
  assert.equal(stored.connected, true);
  assert.deepEqual(stored.secrets.account, { id: "42", name: "alex" });
  assert.equal(stored.secrets.accessToken, ACCESS);
  assert.equal(stored.secrets.refreshToken, REFRESH);
  for (const value of [CLIENT_SECRET, ACCESS, REFRESH, "the-code"]) {
    assert.ok(world.masked.includes(value), `masked: ${value === "the-code" ? "the code" : "a token"}`);
    assert.ok(!res.text.includes(value));
    assert.ok(!String(res.location).includes(value));
  }

  const page = await get(world, `${BOX_FILES_PATH}?boxStatus=connected`);
  assert.ok(page.text.includes(BOX_FILES_COPY.en.connected.replace("{name}", "alex")));
  assert.ok(page.text.includes(BOX_FILES_COPY.en.disconnect));
});

test("the state is spent ONCE: a replay stores nothing and answers 'expired'", async () => {
  const home = await makeHome({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  const world = await startApp({ home });
  const started = await post(world, `${BOX_FILES_PATH}/connect`, {}, { host: "crow.example.ts.net", proto: "https" });
  const state = stateOf(started.location);
  const first = await get(world, `${BOX_FILES_CALLBACK_PATH}?code=the-code&state=${state}`, { host: "crow.example.ts.net", proto: "https" });
  assert.equal(first.location, `${BOX_FILES_PATH}?boxStatus=connected`);
  rmSync(boxFilesSecretsPath(home));
  const replay = await get(world, `${BOX_FILES_CALLBACK_PATH}?code=the-code&state=${state}`, { host: "crow.example.ts.net", proto: "https" });
  assert.equal(replay.location, `${BOX_FILES_PATH}?boxStatus=expired`);
  assert.equal(readBoxFilesSecrets({ crowHome: home }).reason, "missing", "a replay stores nothing");
});

test("another session's state, an expired state and a refusal all answer one fixed key and store nothing", async () => {
  const home = await makeHome({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  const clock = { t: 1_000 };
  const flowStore = createFlowStore({ now: () => clock.t, ttlMs: 60_000 });
  const world = await startApp({ home, flowStore });

  // Another session.
  const started = await post(world, `${BOX_FILES_PATH}/connect`, {}, { host: "crow.example.ts.net", proto: "https" });
  const state = stateOf(started.location);
  const other = await get(world, `${BOX_FILES_CALLBACK_PATH}?code=the-code&state=${state}`, {
    token: "session-b", host: "crow.example.ts.net", proto: "https",
  });
  assert.equal(other.location, `${BOX_FILES_PATH}?boxStatus=expired`);
  assert.equal(readBoxFilesSecrets({ crowHome: home }).connected, false);

  // Expired.
  const second = await post(world, `${BOX_FILES_PATH}/connect`, {}, { host: "crow.example.ts.net", proto: "https" });
  const expiredState = stateOf(second.location);
  clock.t += 120_000;
  const expired = await get(world, `${BOX_FILES_CALLBACK_PATH}?code=the-code&state=${expiredState}`, { host: "crow.example.ts.net", proto: "https" });
  assert.equal(expired.location, `${BOX_FILES_PATH}?boxStatus=expired`);

  // The person pressed Deny at Box.
  const third = await post(world, `${BOX_FILES_PATH}/connect`, {}, { host: "crow.example.ts.net", proto: "https" });
  const deniedState = stateOf(third.location);
  const denied = await get(world, `${BOX_FILES_CALLBACK_PATH}?error=access_denied&state=${deniedState}`, { host: "crow.example.ts.net", proto: "https" });
  assert.equal(denied.location, `${BOX_FILES_PATH}?boxStatus=refused`);
  assert.equal(readBoxFilesSecrets({ crowHome: home }).connected, false);
  assert.equal(flowStore.size(), 0, "every flow was spent");
});

test("an exchange Box refuses answers 'refused', with no token stored and Box's words dropped", async () => {
  const home = await makeHome({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  const box = fakeBox({ code: "a-different-code" });
  const world = await startApp({ home, box });
  const res = await signIn(world);
  assert.equal(res.location, `${BOX_FILES_PATH}?boxStatus=refused`);
  assert.equal(readBoxFilesSecrets({ crowHome: home }).connected, false);
  for (const line of world.lines) assert.ok(!line.includes("invalid_grant"), `Box's body is dropped: ${line}`);
});

test("disconnect deletes the local file first, and the page says whether Box was told", async () => {
  const home = await makeHome(SAVED());
  const reaching = await startApp({ home });
  const ok = await post(reaching, `${BOX_FILES_PATH}/disconnect`, {});
  assert.equal(ok.status, 302);
  assert.equal(ok.location, `${BOX_FILES_PATH}?boxStatus=disconnected`);
  assert.equal(readBoxFilesSecrets({ crowHome: home }).reason, "missing");
  const page = await get(reaching, ok.location);
  assert.ok(page.text.includes(BOX_FILES_COPY.en.revokeOk), page.text.slice(0, 400));

  // A revoke that never reaches Box: the local credential still goes, and the page says so.
  const home2 = await makeHome(SAVED());
  const world = await startApp({ home: home2, box: fakeBox({ revoke: () => { throw new TypeError("no route"); } }) });
  const res = await post(world, `${BOX_FILES_PATH}/disconnect`, {});
  assert.equal(res.location, `${BOX_FILES_PATH}?boxStatus=disconnected_no_revoke`);
  assert.equal(readBoxFilesSecrets({ crowHome: home2 }).reason, "missing");
  const failedPage = await get(world, res.location);
  assert.ok(failedPage.text.includes(BOX_FILES_COPY.en.revokeFailed), failedPage.text.slice(0, 400));
});

test("no secret value appears in any response body, any Location header, or any log line", async () => {
  const home = await makeHome({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  const world = await startApp({ home });
  await signIn(world);
  await post(world, `${BOX_FILES_PATH}/disconnect`, {});
  assert.ok(world.responses.length >= 3);
  const forbidden = [CLIENT_SECRET, ACCESS, REFRESH, "the-code"];
  for (const response of world.responses) {
    for (const value of forbidden) {
      assert.ok(!response.text.includes(value), `${response.path} body leaks a secret`);
      const location = String(response.headers.location || "");
      assert.ok(!location.includes(value), `${response.path} Location leaks a secret`);
    }
  }
  for (const line of world.lines) {
    for (const value of forbidden) assert.ok(!line.includes(value), `a log line leaks a secret: ${line}`);
  }
});

/* =====================================================================
 * Round 3 (security review): one pending sign-in for the whole instance, and saving the app goes
 * through the client's own read-modify-write under the file lock (so a rotation that lands while
 * the owner is pasting an app is never overwritten by the pair read a moment earlier).
 * ===================================================================== */

test("one pending sign-in for the whole instance: a second Connect invalidates the first state", async () => {
  const home = await makeHome({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  const world = await startApp({ home });
  const first = await post(world, `${BOX_FILES_PATH}/connect`, {}, { token: "session-a", host: "crow.example.ts.net", proto: "https" });
  assert.equal(first.status, 302, first.text);
  const firstState = stateOf(first.location);

  const second = await post(world, `${BOX_FILES_PATH}/connect`, {}, { token: "session-b", host: "crow.example.ts.net", proto: "https" });
  assert.equal(second.status, 302, second.text);
  const secondState = stateOf(second.location);
  assert.notEqual(firstState, secondState, "each Connect mints its own state");

  const stale = await get(world, `${BOX_FILES_CALLBACK_PATH}?code=the-code&state=${firstState}`, {
    token: "session-a", host: "crow.example.ts.net", proto: "https",
  });
  assert.equal(stale.location, `${BOX_FILES_PATH}?boxStatus=expired`, "the first Connect was replaced");
  assert.equal(readBoxFilesSecrets({ crowHome: home }).connected, false, "the stale state stores nothing");

  const fresh = await get(world, `${BOX_FILES_CALLBACK_PATH}?code=the-code&state=${secondState}`, {
    token: "session-b", host: "crow.example.ts.net", proto: "https",
  });
  assert.equal(fresh.location, `${BOX_FILES_PATH}?boxStatus=connected`, "the newest Connect is the live one");
  assert.equal(readBoxFilesSecrets({ crowHome: home }).connected, true);
});

test("the credentials POST goes through the client's own locked save", async () => {
  const home = await makeHome(SAVED());
  const saved = [];
  const fakeClient = {
    status: () => ({ connected: false, needsReconnect: false, reason: null, account: null }),
    async saveCredentials(args) { saved.push(args); },
  };
  const app = express();
  app.use(express.urlencoded({ extended: false }));
  const sessionGate = (req, _res, next) => { req.dashboardSession = "session-a"; next(); };
  app.use(boxFilesRouter(sessionGate, {
    crowHome: home,
    openDb: () => ({ execute: async () => ({ rows: [] }), close() {} }),
    ownerCheck: async () => true,
    client: fakeClient,
    log: { warn: () => {}, error: () => {} },
    recordSecrets: () => {},
  }));
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  servers.push(server);
  const world = { server, port: server.address().port, responses: [] };

  const res = await post(world, `${BOX_FILES_PATH}/credentials`, {
    client_id: CLIENT_ID, client_secret: CLIENT_SECRET,
  }, { csrf: false });
  assert.equal(res.status, 302, res.text);
  assert.equal(res.location, `${BOX_FILES_PATH}?boxStatus=saved`);
  assert.deepEqual(saved, [{ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET }], "the client's own save wrote it");
});

/* =====================================================================
 * Round 5: the client secret is masked under the Box OWNER in the display set (the same owner the
 * client records its rotating pair under), so the keychain re-prime every secret submit performs
 * never unmasks it — and the pair's rotation never drops it.
 * ===================================================================== */

test("the credentials POST registers the client secret under the Box display owner", async () => {
  const home = await makeHome(SAVED());
  const display = [];
  const fakeClient = {
    status: () => ({ connected: false, needsReconnect: false, reason: null, account: null }),
    async saveCredentials() {},
  };
  const app = express();
  app.use(express.urlencoded({ extended: false }));
  const sessionGate = (req, _res, next) => { req.dashboardSession = "session-a"; next(); };
  app.use(boxFilesRouter(sessionGate, {
    crowHome: home,
    openDb: () => ({ execute: async () => ({ rows: [] }), close() {} }),
    ownerCheck: async () => true,
    client: fakeClient,
    log: { warn: () => {}, error: () => {} },
    recordSecrets: () => {},
    recordDisplaySecrets: (values, options = {}) => { display.push({ values: [...values], options }); },
  }));
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  servers.push(server);
  const world = { server, port: server.address().port, responses: [] };

  const res = await post(world, `${BOX_FILES_PATH}/credentials`, {
    client_id: CLIENT_ID, client_secret: CLIENT_SECRET,
  }, { csrf: false });
  assert.equal(res.status, 302, res.text);
  assert.ok(
    display.some((call) => call.options.owner === "box-files" && call.values.includes(CLIENT_SECRET)),
    `the client secret joins the Box owner's display set (${JSON.stringify(display)})`,
  );
});

/* =====================================================================
 * Box phase 1, approved UI strings C: the two field labels and the credentials form's Save button
 * are their own approved strings (`boxFiles.clientIdLabel`, `boxFiles.clientSecretLabel`,
 * `boxFiles.save`), not hard-coded English and not the step 2 sentence. The step 2 paragraph stays.
 * ===================================================================== */

test("the credentials form carries its own field labels and a Save button, in both languages", async () => {
  const home = await makeHome();
  const world = await startApp({ home });

  const en = await get(world, BOX_FILES_PATH);
  assert.equal(en.status, 200);
  assert.ok(en.text.includes('<label for="box-client-id">Client ID</label>'), en.text.slice(0, 600));
  assert.ok(en.text.includes('<label for="box-client-secret">Client secret</label>'));
  assert.ok(en.text.includes('<button type="submit">Save</button>'), "the credentials form's button says Save");
  assert.ok(en.text.includes(BOX_FILES_COPY.en.step2), "the step 2 sentence stays, above the form");

  const es = await get(world, BOX_FILES_PATH, {
    cookie: false, headers: { cookie: "crow_session=session-a; crow_lang=es" },
  });
  assert.equal(es.status, 200);
  assert.ok(es.text.includes('<label for="box-client-id">ID de cliente</label>'), es.text.slice(0, 600));
  assert.ok(es.text.includes('<label for="box-client-secret">Secreto de cliente</label>'));
  assert.ok(es.text.includes('<button type="submit">Guardar</button>'), "the credentials form's button says Guardar");
  assert.ok(es.text.includes(BOX_FILES_COPY.es.step2), "the step 2 sentence stays in Spanish too");
});
