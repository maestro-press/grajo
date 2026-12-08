/**
 * Box files, phase 1: token refresh, the 401 retry, the write-retry and the weekly keep-alive
 * (servers/gateway/box-files/client.js).
 *
 * Box ROTATES the refresh token on every refresh, so the whole response has to be written back or
 * the next refresh fails. Everything here is driven by an injected `fetch` (the fake Box), an
 * injected clock and injected timers, so no test touches the network or the event loop's real
 * timers. The rules under test:
 *   - a refresh writes the whole response (new access token, new refresh token, new expiry);
 *   - concurrent callers join ONE in-flight refresh;
 *   - a refresh POST is never cut short, and "sent but no answer" is needs-reconnect — never a
 *     retry with the old token;
 *   - a write that fails AFTER Box rotated keeps the new pair in memory, retries every minute and
 *     rings ONE owner bell;
 *   - a 401 on a call refreshes once and retries once;
 *   - no secret value ever appears in a message or a log line.
 */
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmScratch } from "./helpers/safe-rm.js";

const root = mkdtempSync(join(tmpdir(), "box-files-refresh-"));
after(() => rmScratch(root));

const { BOX_ENDPOINTS, BoxFilesError, createBoxFilesClient } = await import("../servers/gateway/box-files/client.js");
const { boxFilesSecretsPath, readBoxFilesSecrets, writeBoxFilesSecrets, writeBoxFilesSecretsUnlocked } = await import("../servers/gateway/box-files/secrets.js");

const ACCESS = "access-token-OLD";
const REFRESH = "refresh-token-OLD";
const CLIENT_SECRET = "client-secret-SECRET";

let n = 0;
beforeEach(() => { n += 1; });

/** A Crow home with this Box credential already stored, and a clock far past its expiry. */
async function seedHome(over = {}) {
  const home = join(root, `h${n}-${Math.random().toString(16).slice(2)}`);
  mkdirSync(join(home, "secrets"), { recursive: true, mode: 0o700 });
  chmodSync(join(home, "secrets"), 0o700);
  await writeBoxFilesSecrets({
    crowHome: home,
    secrets: {
      clientId: "client-id-1",
      clientSecret: CLIENT_SECRET,
      accessToken: ACCESS,
      refreshToken: REFRESH,
      expiresAt: 1_000,
      account: { id: "42", name: "alex" },
      ...over,
    },
  });
  return home;
}

/** A Box token response, as JSON. */
function tokenResponse({ access = "access-token-NEW", refresh = "refresh-token-NEW", expiresIn = 3600 } = {}) {
  return new Response(JSON.stringify({
    access_token: access, expires_in: expiresIn, token_type: "bearer", refresh_token: refresh,
  }), { status: 200, headers: { "content-type": "application/json" } });
}

/** A fetch that records every call and answers from `routes`. */
function fakeFetch(handler) {
  const calls = [];
  const impl = async (url, init = {}) => {
    const call = { url: String(url), init, body: typeof init.body === "string" ? init.body : null };
    calls.push(call);
    return handler(call, calls);
  };
  return { impl, calls };
}

const authHeader = (call) => (call.init.headers || {}).Authorization || (call.init.headers || {}).authorization || "";

/** The client under test: injectable clock, timers and bell. `realTimers` leaves the deadline
 *  timers real, for the one test that needs a timeout to actually fire. */
function makeClient(home, fetchImpl, over = {}) {
  const timers = [];
  const cleared = [];
  const bells = [];
  const lines = [];
  const { realTimers = false, ...rest } = over;
  const client = createBoxFilesClient({
    crowHome: home,
    fetchImpl,
    now: () => 5_000_000,
    notify: async (kind) => { bells.push(kind); },
    log: { warn: (line) => lines.push(String(line)), error: (line) => lines.push(String(line)) },
    ...(realTimers ? {} : {
      setTimer: (fn, ms) => {
        const handle = { fn, ms, unrefCalled: false, hasRef: () => !handle.unrefCalled, unref() { handle.unrefCalled = true; return handle; } };
        timers.push(handle);
        return handle;
      },
      clearTimer: (handle) => { cleared.push(handle); },
    }),
    ...rest,
  });
  return { client, timers, cleared, bells, lines };
}

test("a refresh writes the WHOLE response: new access token, the rotated refresh token and the expiry", async () => {
  const home = await seedHome();
  const box = fakeFetch(() => tokenResponse());
  const { client } = makeClient(home, box.impl);

  const token = await client.accessToken();
  assert.equal(token, "access-token-NEW");
  assert.equal(box.calls.length, 1);
  assert.equal(box.calls[0].url, BOX_ENDPOINTS.tokenUrl);
  const form = new URLSearchParams(box.calls[0].body);
  assert.equal(form.get("grant_type"), "refresh_token");
  assert.equal(form.get("refresh_token"), REFRESH);
  assert.equal(form.get("client_id"), "client-id-1");
  assert.equal(form.get("client_secret"), CLIENT_SECRET);

  const stored = readBoxFilesSecrets({ crowHome: home });
  assert.equal(stored.connected, true);
  assert.equal(stored.secrets.accessToken, "access-token-NEW");
  assert.equal(stored.secrets.refreshToken, "refresh-token-NEW", "the rotated token is what is stored");
  assert.equal(stored.secrets.expiresAt, 5_000_000 + 3600 * 1000);
  assert.deepEqual(stored.secrets.account, { id: "42", name: "alex" }, "the account name survives a rotation");
  assert.equal(stored.secrets.clientSecret, CLIENT_SECRET, "the client secret survives a rotation");
});

test("concurrent callers join ONE in-flight refresh", async () => {
  const home = await seedHome();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const box = fakeFetch(async () => { await gate; return tokenResponse(); });
  const { client } = makeClient(home, box.impl);

  const pending = [client.accessToken(), client.accessToken(), client.accessToken()];
  release();
  const tokens = await Promise.all(pending);
  assert.deepEqual(tokens, ["access-token-NEW", "access-token-NEW", "access-token-NEW"]);
  assert.equal(box.calls.length, 1, "one refresh POST for three callers");
});

test("a write that fails AFTER Box rotated keeps the pair in memory, retries in a minute and rings ONE bell", async () => {
  const home = await seedHome();
  const box = fakeFetch(() => tokenResponse());
  let failWrites = true;
  const writes = [];
  const { client, timers, bells, lines } = makeClient(home, box.impl, {
    writeSecretsUnlocked: async (args) => {
      if (failWrites) throw new Error("disk full");
      writes.push(args);
      await writeBoxFilesSecretsUnlocked(args);
    },
  });

  assert.equal(await client.accessToken(), "access-token-NEW");
  // The new pair is used even though it could not be saved.
  assert.equal(await client.accessToken(), "access-token-NEW");
  assert.equal(box.calls.length, 1, "the in-memory pair is used instead of a SECOND rotation");
  assert.deepEqual(bells, ["save_failed"], "one bell, not one per attempt");
  assert.ok(timers.some((t) => t.ms === 60_000 && t.unrefCalled), "the retry timer is unref'd");
  assert.equal(readBoxFilesSecrets({ crowHome: home }).secrets.accessToken, ACCESS, "the file still holds the old pair");

  // The retry writes when the disk recovers, and rings nothing more.
  failWrites = false;
  assert.equal(await client.retryPendingWrite(), true);
  assert.equal(writes.length, 1);
  assert.equal(readBoxFilesSecrets({ crowHome: home }).secrets.refreshToken, "refresh-token-NEW");
  assert.deepEqual(bells, ["save_failed"]);

  for (const line of lines) assert.ok(!line.includes("access-token"), `no token in a log line: ${line}`);
});

test("'sent but no answer' is needs-reconnect: one POST, no retry with the old token, one bell", async () => {
  const home = await seedHome();
  const box = fakeFetch(() => { throw new TypeError("socket hang up"); });
  const { client, bells, lines } = makeClient(home, box.impl);

  await assert.rejects(() => client.accessToken(), (err) => {
    assert.ok(err instanceof BoxFilesError);
    assert.equal(err.code, "needs_reconnect");
    return true;
  });
  assert.equal(box.calls.length, 1);
  assert.deepEqual(bells, ["needs_reconnect"]);
  assert.equal(client.status().needsReconnect, true);
  assert.equal(client.status().connected, false, "the page says 'needs reconnecting', never 'connected'");
  assert.equal(readBoxFilesSecrets({ crowHome: home }).secrets.refreshToken, REFRESH, "nothing was rotated");
  for (const line of lines) assert.ok(!line.includes(REFRESH) && !line.includes(CLIENT_SECRET), line);

  // A second attempt is refused without touching Box: a dead renewal is never retried blindly.
  await assert.rejects(() => client.accessToken(), (err) => err.code === "needs_reconnect");
  assert.equal(box.calls.length, 1);
  assert.deepEqual(bells, ["needs_reconnect"], "the daily bell is not repeated");
});

test("a refresh that times out is needs-reconnect, and the timeout is long", async () => {
  const home = await seedHome();
  const box = fakeFetch(() => new Promise(() => {}));
  const { client, bells } = makeClient(home, box.impl, { refreshTimeoutMs: 30, realTimers: true });

  await assert.rejects(() => client.refreshNow(), (err) => err.code === "needs_reconnect");
  assert.deepEqual(bells, ["needs_reconnect"]);
});

test("a 401 on a call refreshes ONCE and retries ONCE with the new token", async () => {
  const home = await seedHome({ expiresAt: 9_000_000 });
  const box = fakeFetch((call, calls) => {
    if (call.url.endsWith("/oauth2/token")) return tokenResponse();
    const token = authHeader(call).replace("Bearer ", "");
    const apiCalls = calls.filter((c) => c.url.includes("/2.0/")).length;
    if (token === ACCESS) return new Response("{}", { status: 401 });
    assert.equal(token, "access-token-NEW");
    assert.equal(apiCalls, 2, "the retry carries the refreshed token");
    return new Response(JSON.stringify({ entries: [] }), { status: 200, headers: { "content-type": "application/json" } });
  });
  const { client } = makeClient(home, box.impl, { now: () => 0 });
  // The stored token is not expired yet, so the first call uses it and Box refuses it.
  const res = await client.boxFetch("/folders/0/items");
  assert.equal(res.status, 200);
  assert.equal(box.calls.filter((c) => c.url.endsWith("/oauth2/token")).length, 1);
  assert.equal(box.calls.filter((c) => c.url.includes("/2.0/")).length, 2);
});

test("a retry that is refused again is returned as-is: exactly one refresh, exactly one retry", async () => {
  const home = await seedHome({ expiresAt: 9_000_000 });
  const box = fakeFetch((call) => {
    if (call.url.endsWith("/oauth2/token")) return tokenResponse();
    if (call.url.includes("/2.0/")) return new Response("{}", { status: 401 });
    throw new Error("unexpected " + call.url);
  });
  const { client } = makeClient(home, box.impl, { now: () => 0 });
  const res = await client.boxFetch("/folders/0/items");
  assert.equal(res.status, 401);
  assert.equal(box.calls.filter((c) => c.url.endsWith("/oauth2/token")).length, 1);
  assert.equal(box.calls.filter((c) => c.url.includes("/2.0/")).length, 2);
});

test("the keep-alive is a quiet weekly refresh on an unref'd timer", async () => {
  const home = await seedHome();
  const box = fakeFetch(() => tokenResponse());
  const { client, timers, cleared } = makeClient(home, box.impl);

  client.startKeepAlive();
  const timer = timers.find((t) => t.ms === 7 * 24 * 60 * 60 * 1000);
  assert.ok(timer, "a weekly timer");
  assert.equal(timer.unrefCalled, true, "unref'd, so it never holds the process open");

  await timer.fn();
  assert.equal(box.calls.length, 1, "the tick refreshes");
  assert.equal(readBoxFilesSecrets({ crowHome: home }).secrets.refreshToken, "refresh-token-NEW");

  client.stopKeepAlive();
  const weekly = timers.filter((t) => t.ms === 7 * 24 * 60 * 60 * 1000);
  assert.equal(weekly.length, 2, "the tick schedules the next one");
  assert.ok(cleared.includes(weekly[weekly.length - 1]), "stop clears the live timer");
});

test("a keep-alive with no Box credential does nothing and rings nothing", async () => {
  const home = join(root, `empty-${n}`);
  mkdirSync(home, { recursive: true });
  const box = fakeFetch(() => { throw new Error("must not be called"); });
  const { client, timers, bells } = makeClient(home, box.impl);
  client.startKeepAlive();
  await timers.find((t) => t.ms === 7 * 24 * 60 * 60 * 1000).fn();
  assert.equal(box.calls.length, 0);
  assert.deepEqual(bells, []);
});

test("Box's own error body never reaches a message or a log line", async () => {
  const home = await seedHome();
  const box = fakeFetch(() => new Response(
    JSON.stringify({ error: "invalid_grant", error_description: `bad secret ${CLIENT_SECRET}` }),
    { status: 400, headers: { "content-type": "application/json" } },
  ));
  const { client, lines } = makeClient(home, box.impl);
  await assert.rejects(() => client.refreshNow(), (err) => {
    assert.equal(err.code, "needs_reconnect");
    assert.ok(!err.message.includes(CLIENT_SECRET), "the message is fixed text");
    assert.ok(!err.message.includes("invalid_grant"), "Box's own words are dropped");
    return true;
  });
  for (const line of lines) assert.ok(!line.includes(CLIENT_SECRET) && !line.includes("invalid_grant"), line);
});

test("a client with no Box credential says so, and never calls Box", async () => {
  const home = join(root, `none-${n}`);
  mkdirSync(join(home, "secrets"), { recursive: true, mode: 0o700 });
  chmodSync(join(home, "secrets"), 0o700);
  const box = fakeFetch(() => { throw new Error("must not be called"); });
  const { client } = makeClient(home, box.impl);
  assert.equal(client.status().connected, false);
  await assert.rejects(() => client.accessToken(), (err) => err.code === "not_connected");
  assert.equal(box.calls.length, 0);
  assert.equal(client.status().reason, "missing");
  // A credential with no tokens yet is "not connected" too: the page has saved the app, nothing more.
  writeFileSync(boxFilesSecretsPath(home), JSON.stringify({ version: 1, client_id: "a", client_secret: "b" }));
  chmodSync(boxFilesSecretsPath(home), 0o600);
  await assert.rejects(() => client.accessToken(), (err) => err.code === "not_connected");
  assert.equal(box.calls.length, 0);
});

test("code exchange and the account name: the whole session is stored, and every secret is masked", async () => {
  const home = join(root, `exchange-${n}`);
  mkdirSync(home, { recursive: true });
  const box = fakeFetch((call) => {
    if (call.url === BOX_ENDPOINTS.tokenUrl) {
      const form = new URLSearchParams(call.body);
      assert.equal(form.get("grant_type"), "authorization_code");
      assert.equal(form.get("code"), "the-code");
      assert.equal(form.get("code_verifier"), "the-verifier");
      assert.equal(form.get("redirect_uri"), "https://crow.example.ts.net/dashboard/box-files/oauth/callback");
      return tokenResponse({ access: "access-token-1", refresh: "refresh-token-1" });
    }
    if (call.url === `${BOX_ENDPOINTS.apiBaseUrl}/users/me`) {
      assert.equal(authHeader(call), "Bearer access-token-1");
      return new Response(JSON.stringify({ id: "42", name: "alex" }), { status: 200 });
    }
    throw new Error("unexpected " + call.url);
  });
  const masked = [];
  const record = (values) => { masked.push(...values); };
  const { client } = makeClient(home, box.impl, { recordSecrets: record, recordDisplaySecrets: record });

  const tokens = await client.exchangeCode({
    code: "the-code",
    verifier: "the-verifier",
    redirectUri: "https://crow.example.ts.net/dashboard/box-files/oauth/callback",
    clientId: "client-id-1",
    clientSecret: CLIENT_SECRET,
  });
  assert.equal(tokens.accessToken, "access-token-1");
  const account = await client.fetchAccount(tokens.accessToken);
  assert.deepEqual(account, { id: "42", name: "alex" });
  await client.storeSession({ clientId: "client-id-1", clientSecret: CLIENT_SECRET, tokens, account });

  const stored = readBoxFilesSecrets({ crowHome: home });
  assert.equal(stored.connected, true);
  assert.deepEqual(stored.secrets.account, { id: "42", name: "alex" });
  assert.ok(masked.includes(CLIENT_SECRET));
  assert.ok(masked.includes("access-token-1"));
  assert.ok(masked.includes("refresh-token-1"));
});

test("disconnect deletes the local file FIRST, even when the revoke never reaches Box", async () => {
  const home = await seedHome();
  const box = fakeFetch(() => { throw new TypeError("no route to host"); });
  const { client } = makeClient(home, box.impl);
  const result = await client.disconnect();
  assert.deepEqual(result, { deleted: true, revoked: false });
  assert.equal(readBoxFilesSecrets({ crowHome: home }).reason, "missing", "the local credential is gone");
  assert.equal(box.calls.length, 1, "the revoke was still attempted");
  assert.equal(box.calls[0].url, BOX_ENDPOINTS.revokeUrl);
  assert.equal(new URLSearchParams(box.calls[0].body).get("token"), REFRESH);

  // And with a revoke that answers, the page can say Box was told.
  const home2 = await seedHome();
  const ok = fakeFetch(() => new Response("{}", { status: 200 }));
  const second = makeClient(home2, ok.impl);
  assert.deepEqual(await second.client.disconnect(), { deleted: true, revoked: true });
  assert.equal(readBoxFilesSecrets({ crowHome: home2 }).reason, "missing");
});

/* =====================================================================
 * Round 3: the security review's fixes. Everything below pins one rule each: the keep-alive reads
 * `refreshed_at` from the FILE (so a restart knows how old the grant is), no stale write ever lands
 * over a newer pair, a disconnect revokes the grant Box currently honours, the gateway client masks
 * what it holds, the refresh POST can never outlive the file lock, a forced refresh adopts a pair
 * another process saved, only `invalid_grant`/401 latches needs-reconnect (and the latch is on disk),
 * and one pending sign-in exists for the whole instance.
 * ===================================================================== */
const { readFileSync } = await import("node:fs");
const { readServiceHashes, cardHashOf, getSecretValues, primeSecretValues } = await import("../servers/shared/secret-values.js");
const { withSecretsFileLock } = await import("../servers/shared/secrets-file-lock.js");
const { deleteBoxFilesSecretsUnlocked } = await import("../servers/gateway/box-files/secrets.js");
const { BOX_REFRESH_TIMEOUT_MS, boxFilesLockStaleMs } = await import("../servers/gateway/box-files/client.js");

const DAY_MS = 24 * 60 * 60 * 1000;
/** The clock `makeClient` hands the client unless a test overrides it. */
const CLOCK = 5_000_000;

/** Let the client's fire-and-forget work (the boot keep-alive check) run to completion. */
const settle = (ms = 40) => new Promise((resolve) => { setTimeout(resolve, ms).unref?.(); });

/** Await `promise`, or fail the test instead of hanging on a seam that does not exist yet. */
async function within(promise, ms, what) {
  let timer = null;
  try {
    return await Promise.race([
      promise,
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), ms);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** The credential file as raw JSON (for the on-disk shape, marker included). */
const storedRaw = (home) => JSON.parse(readFileSync(boxFilesSecretsPath(home), "utf8"));

/* ------------------------------------------------------------------- 1. keep-alive */

test("the keep-alive reads refreshed_at: 8 days old refreshes at the first check, 2 days old does not", async () => {
  const staleHome = await seedHome({ refreshedAt: new Date(CLOCK - 8 * DAY_MS).toISOString() });
  const staleBox = fakeFetch(() => tokenResponse());
  const stale = makeClient(staleHome, staleBox.impl);
  stale.client.startKeepAlive();
  await settle();
  assert.equal(staleBox.calls.length, 1, "a pair Box last renewed 8 days ago is renewed at the first check after start");
  assert.ok(
    stale.timers.some((t) => t.ms === DAY_MS && t.unrefCalled),
    "the check runs once a day, on an unref'd timer",
  );
  assert.equal(
    readBoxFilesSecrets({ crowHome: staleHome }).secrets.refreshedAt,
    new Date(CLOCK).toISOString(),
    "the file records when the pair was renewed",
  );
  stale.client.stopKeepAlive();

  const freshHome = await seedHome({ refreshedAt: new Date(CLOCK - 2 * DAY_MS).toISOString() });
  const freshBox = fakeFetch(() => { throw new Error("must not be called"); });
  const fresh = makeClient(freshHome, freshBox.impl);
  fresh.client.startKeepAlive();
  await settle();
  assert.equal(freshBox.calls.length, 0, "a pair renewed 2 days ago is left alone");
  fresh.client.stopKeepAlive();
});

/* --------------------------------------------------- 2. no stale write over a newer pair */

test("a write retry that waited while a refresh saved a newer pair writes nothing", async () => {
  const home = await seedHome();
  let posts = 0;
  let enterSecond;
  const posting = new Promise((resolve) => { enterSecond = resolve; });
  let releaseSecond;
  const gate = new Promise((resolve) => { releaseSecond = resolve; });
  const box = fakeFetch(async () => {
    posts += 1;
    if (posts === 1) return tokenResponse({ access: "access-token-2", refresh: "refresh-token-2" });
    enterSecond();
    await gate;
    return tokenResponse({ access: "access-token-3", refresh: "refresh-token-3" });
  });
  let failWrites = true;
  const { client } = makeClient(home, box.impl, {
    writeSecretsUnlocked: async (args) => {
      if (failWrites) throw new Error("disk full");
      await writeBoxFilesSecretsUnlocked(args);
    },
  });

  // Rotation 2 lands at Box but could not be saved: it is PENDING, and the file still holds R1.
  assert.equal(await client.accessToken(), "access-token-2");
  failWrites = false;

  // Rotation 3 starts and holds the lock while its POST is in flight; the retry queues behind it.
  const rotating = client.refreshNow({ force: true });
  await posting;
  const retry = client.retryPendingWrite();
  releaseSecond();
  await rotating;

  assert.equal(await retry, false, "the pending pair was superseded, so it is not written");
  assert.equal(
    readBoxFilesSecrets({ crowHome: home }).secrets.refreshToken,
    "refresh-token-3",
    "the file keeps the newer rotation",
  );
});

test("a write retry never recreates the credential after a disconnect", async () => {
  const home = await seedHome();
  const box = fakeFetch((call) => (call.url === BOX_ENDPOINTS.revokeUrl
    ? new Response("{}", { status: 200 })
    : tokenResponse({ access: "access-token-2", refresh: "refresh-token-2" })));
  let failWrites = true;
  let enterDelete;
  const deleting = new Promise((resolve) => { enterDelete = resolve; });
  let releaseDelete;
  const deleteGate = new Promise((resolve) => { releaseDelete = resolve; });
  const { client } = makeClient(home, box.impl, {
    writeSecretsUnlocked: async (args) => {
      if (failWrites) throw new Error("disk full");
      await writeBoxFilesSecretsUnlocked(args);
    },
    deleteSecretsUnlocked: async (args) => {
      enterDelete();
      await deleteGate;
      return deleteBoxFilesSecretsUnlocked(args);
    },
  });

  await client.accessToken();
  failWrites = false;
  const going = client.disconnect();
  await within(deleting, 2000, "the disconnect to reach the credential file inside the lock");
  const retry = client.retryPendingWrite();
  releaseDelete();
  await going;

  assert.equal(await retry, false, "the pending pair belongs to a credential that is gone");
  assert.equal(readBoxFilesSecrets({ crowHome: home }).reason, "missing", "nothing recreated the file");
});

test("saving the client id and secret during a refresh keeps the rotated refresh token", async () => {
  const home = await seedHome();
  let enterPost;
  const posting = new Promise((resolve) => { enterPost = resolve; });
  let releasePost;
  const gate = new Promise((resolve) => { releasePost = resolve; });
  const box = fakeFetch(async () => {
    enterPost();
    await gate;
    return tokenResponse({ access: "access-token-3", refresh: "refresh-token-3" });
  });
  const { client } = makeClient(home, box.impl);

  const rotating = client.refreshNow({ force: true });
  await posting;
  const saving = client.saveCredentials({ clientId: "client-id-1", clientSecret: "client-secret-SECRET-2" });
  releasePost();
  await rotating;
  await saving;

  const stored = readBoxFilesSecrets({ crowHome: home });
  assert.equal(stored.secrets.clientSecret, "client-secret-SECRET-2", "the app's new secret is saved");
  assert.equal(stored.secrets.accessToken, "access-token-3", "the rotation that landed meanwhile is kept");
  assert.equal(stored.secrets.refreshToken, "refresh-token-3", "the rotated refresh token survives the save");
});

/* -------------------------------------------------------------- 3. disconnect revokes */

test("disconnect waits for a live rotation, revokes the NEW refresh token and leaves no file", async () => {
  const home = await seedHome();
  let enterPost;
  const posting = new Promise((resolve) => { enterPost = resolve; });
  let releasePost;
  const gate = new Promise((resolve) => { releasePost = resolve; });
  const box = fakeFetch(async (call) => {
    if (call.url === BOX_ENDPOINTS.revokeUrl) return new Response("{}", { status: 200 });
    enterPost();
    await gate;
    return tokenResponse({ access: "access-token-3", refresh: "refresh-token-3" });
  });
  const { client } = makeClient(home, box.impl);

  const rotating = client.refreshNow({ force: true });
  await posting;
  const going = client.disconnect();
  releasePost();
  const result = await going;
  await rotating.catch(() => {});

  assert.deepEqual(result, { deleted: true, revoked: true });
  const revoke = box.calls.filter((call) => call.url === BOX_ENDPOINTS.revokeUrl);
  assert.equal(revoke.length, 1);
  assert.equal(
    new URLSearchParams(revoke[0].body).get("token"),
    "refresh-token-3",
    "the grant Box currently honours is the one revoked",
  );
  assert.equal(readBoxFilesSecrets({ crowHome: home }).reason, "missing", "no file afterwards");
  assert.equal(client.status().connected, false);
  assert.equal(client.status().needsReconnect, false);
  await assert.rejects(() => client.boxFetch("/folders/0/items"), (err) => err.code === "not_connected");
});

/* --------------------------------------------------------------------- 4. masking */

test("both tokens are masked at first load, on every rotation and on sign-in", async () => {
  const home = await seedHome({ expiresAt: 9_000_000 });
  const masked = [];
  const record = (values) => { masked.push(...values); };
  const box = fakeFetch(() => tokenResponse({ access: "access-token-2", refresh: "refresh-token-2" }));
  const { client } = makeClient(home, box.impl, {
    recordSecrets: record,
    recordDisplaySecrets: record,
    now: () => 0,
  });

  assert.equal(await client.accessToken(), ACCESS);
  assert.equal(box.calls.length, 0, "a usable pair is loaded, not refreshed");
  assert.ok(masked.includes(ACCESS) && masked.includes(REFRESH), `the pair loaded from the file: ${masked.join(",")}`);

  await client.refreshNow({ force: true });
  assert.ok(masked.includes("access-token-2") && masked.includes("refresh-token-2"), "the rotated pair");

  await client.storeSession({
    clientId: "client-id-1",
    clientSecret: CLIENT_SECRET,
    tokens: { accessToken: "access-token-9", refreshToken: "refresh-token-9", expiresAt: 9_000_000 },
    account: { id: "42", name: "alex" },
  });
  assert.ok(masked.includes("access-token-9") && masked.includes("refresh-token-9"), "the sign-in pair");
});

test("the gateway client's default recorders use this instance's own lists", async () => {
  const home = await seedHome({ expiresAt: 9_000_000 });
  const box = fakeFetch(() => tokenResponse());
  const { client } = makeClient(home, box.impl, {
    recordSecrets: undefined,
    recordDisplaySecrets: undefined,
    now: () => 0,
  });
  await client.storeSession({
    clientId: "client-id-1",
    clientSecret: CLIENT_SECRET,
    tokens: { accessToken: "access-token-default", refreshToken: "refresh-token-default", expiresAt: 9_000_000 },
    account: { id: "42", name: "alex" },
  });
  const hashes = readServiceHashes({ CROW_HOME: home });
  assert.equal(hashes.has(cardHashOf(CLIENT_SECRET)), true, "the app's client secret joins the instance's service-secret hash list");
  const display = getSecretValues({ env: { CROW_HOME: home } });
  assert.ok(display.includes("access-token-default") && display.includes("refresh-token-default"), "the pair is in this process's display mask");
});

/* ------------------------------------------------------- 5. lock vs refresh timeout */

test("the refresh lock's stale age is longer than the refresh POST may take", async () => {
  assert.ok(
    BOX_REFRESH_TIMEOUT_MS < boxFilesLockStaleMs(BOX_REFRESH_TIMEOUT_MS),
    "the default relation: the POST timeout is shorter than the lock's stale age",
  );

  const home = await seedHome({ expiresAt: 9_000_000 });
  const seen = [];
  const box = fakeFetch(() => tokenResponse());
  const { client } = makeClient(home, box.impl, {
    refreshTimeoutMs: 5_000,
    withLock: (path, fn, options = {}) => {
      seen.push(options);
      return withSecretsFileLock(path, fn, options);
    },
  });
  await client.refreshNow({ force: true });
  assert.equal(seen.length, 1, "the refresh took the file lock exactly once");
  assert.ok(Number(seen[0].staleMs) > 5_000, `staleMs ${seen[0].staleMs} must exceed the refresh timeout`);
});

/* ------------------------------------------------- 6. a forced refresh adopts the file */

test("a forced (401) refresh adopts a pair another process saved instead of spending a rotation", async () => {
  const home = await seedHome();
  let tokenPosts = 0;
  const DISK_ACCESS = "access-token-from-disk";
  const box = fakeFetch((call) => {
    if (call.url === BOX_ENDPOINTS.tokenUrl) {
      tokenPosts += 1;
      return tokenResponse({ access: "access-token-2", refresh: "refresh-token-2" });
    }
    const token = authHeader(call).replace("Bearer ", "");
    if (token === "access-token-2") return new Response("{}", { status: 401 });
    assert.equal(token, DISK_ACCESS, "the retry carries the pair the file holds");
    return new Response(JSON.stringify({ entries: [] }), { status: 200, headers: { "content-type": "application/json" } });
  });
  const { client } = makeClient(home, box.impl);

  assert.equal(await client.accessToken(), "access-token-2");
  assert.equal(tokenPosts, 1);

  // Another process on the same home signed in and saved a pair of its own.
  await writeBoxFilesSecrets({
    crowHome: home,
    secrets: {
      clientId: "client-id-1",
      clientSecret: CLIENT_SECRET,
      accessToken: DISK_ACCESS,
      refreshToken: "refresh-token-from-disk",
      expiresAt: 9_000_000,
      account: { id: "42", name: "alex" },
    },
  });

  const res = await client.boxFetch("/folders/0/items");
  assert.equal(res.status, 200);
  assert.equal(tokenPosts, 1, "no rotation was spent: the stored pair was adopted");
  assert.equal(
    readBoxFilesSecrets({ crowHome: home }).secrets.refreshToken,
    "refresh-token-from-disk",
    "the file was not rewritten",
  );
});

/* --------------------------------------------------------------- 7. the reconnect latch */

test("invalid_grant latches needs-reconnect, writes the marker and a restart spends nothing", async () => {
  const home = await seedHome();
  const box = fakeFetch(() => new Response(
    JSON.stringify({ error: "invalid_grant" }),
    { status: 400, headers: { "content-type": "application/json" } },
  ));
  const { client, bells } = makeClient(home, box.impl);

  await assert.rejects(() => client.refreshNow(), (err) => err.code === "needs_reconnect");
  assert.deepEqual(bells, ["needs_reconnect"]);
  const raw = storedRaw(home);
  assert.equal(raw.needs_reconnect, true, "the latch is on disk, so a restart does not spend the token");
  assert.equal(raw.refresh_token, REFRESH, "the pair it could not use is kept");
  assert.equal(readBoxFilesSecrets({ crowHome: home }).secrets.needsReconnect, true);

  // A RESTART: a new client on the same home touches Box not at all.
  const restarted = fakeFetch(() => { throw new Error("must not be called"); });
  const second = makeClient(home, restarted.impl);
  assert.equal(second.client.status().needsReconnect, true);
  assert.equal(second.client.status().connected, false);
  await assert.rejects(() => second.client.accessToken(), (err) => err.code === "needs_reconnect");
  await assert.rejects(() => second.client.refreshNow({ force: true }), (err) => err.code === "needs_reconnect");
  assert.equal(restarted.calls.length, 0, "the old token is never spent again");

  // Saving the SAME app changes no grant, so it keeps the latch; a DIFFERENT app id drops the old
  // grant, and the latch with it.
  await second.client.saveCredentials({ clientId: "client-id-1", clientSecret: "client-secret-SECRET-2" });
  assert.equal(second.client.status().needsReconnect, true, "an app save keeps the latch");
  assert.equal(storedRaw(home).needs_reconnect, true);
  await second.client.saveCredentials({ clientId: "client-id-2", clientSecret: "client-secret-SECRET-2" });
  assert.equal(second.client.status().needsReconnect, false, "a new app has nothing left to reconnect");
  assert.equal(storedRaw(home).needs_reconnect, undefined);

  // Sign-in clears the latch, in memory and on disk.
  await second.client.storeSession({
    clientId: "client-id-1",
    clientSecret: CLIENT_SECRET,
    tokens: { accessToken: "access-token-9", refreshToken: "refresh-token-9", expiresAt: 9_000_000 },
    account: { id: "42", name: "alex" },
  });
  assert.equal(second.client.status().needsReconnect, false);
  assert.equal(second.client.status().connected, true);
  assert.equal(storedRaw(home).needs_reconnect, undefined, "the marker is gone after a sign-in");
});

test("429 and 5xx answer a fixed refresh_failed and latch nothing", async () => {
  for (const status of [429, 503]) {
    const home = await seedHome();
    const box = fakeFetch(() => new Response(
      JSON.stringify({ error: "server_error", error_description: REFRESH }),
      { status, headers: { "content-type": "application/json" } },
    ));
    const { client, bells, lines } = makeClient(home, box.impl);
    await assert.rejects(() => client.refreshNow(), (err) => {
      assert.ok(err instanceof BoxFilesError);
      assert.equal(err.code, "refresh_failed", `status ${status}`);
      assert.equal(err.message, "Box did not renew the access.");
      return true;
    });
    assert.deepEqual(bells, [], `status ${status} rings no reconnect bell`);
    assert.equal(client.status().needsReconnect, false);
    assert.equal(storedRaw(home).needs_reconnect, undefined, "no latch on disk");
    assert.equal(readBoxFilesSecrets({ crowHome: home }).secrets.refreshToken, REFRESH, "nothing was rotated");

    // No latch: a later attempt tries again.
    await assert.rejects(() => client.refreshNow(), (err) => err.code === "refresh_failed");
    assert.equal(box.calls.length, 2);
    for (const line of lines) assert.ok(!line.includes(REFRESH), `no token in a log line: ${line}`);
  }
});

test("a 401 from the token endpoint, and 'sent but no answer', both write the marker", async () => {
  const unauthorized = await seedHome();
  const box = fakeFetch(() => new Response("{}", { status: 401 }));
  const { client } = makeClient(unauthorized, box.impl);
  await assert.rejects(() => client.refreshNow(), (err) => err.code === "needs_reconnect");
  assert.equal(storedRaw(unauthorized).needs_reconnect, true);

  const silent = await seedHome();
  const hung = fakeFetch(() => { throw new TypeError("socket hang up"); });
  const second = makeClient(silent, hung.impl);
  await assert.rejects(() => second.client.refreshNow(), (err) => err.code === "needs_reconnect");
  assert.equal(storedRaw(silent).needs_reconnect, true);
  assert.equal(storedRaw(silent).refresh_token, REFRESH, "the pair is kept for the owner to see");
});

/* =====================================================================
 * Round 4: the re-review follow-ups.
 *   1. EVERY lock on `/box-files.json` — the refresh, the write retry, the app save, the SIGN-IN and
 *      the disconnect — carries the credential file's long stale age and a wait that outlasts a
 *      rotation; the sign-in writes inside that lock with the unlocked writer, bumping the generation
 *      BEFORE the bytes land, so a retry queued behind it can never put the older grant back.
 *   2. An app save takes the pair from the FILE read inside its lock, and uses this process's memory
 *      only while a write of its own is still pending.
 *   3. A different app id invalidates the old grant (bumping the generation), and a refresh that finds
 *      no refresh token inside the lock answers `not_connected` without a POST (never `"null"`).
 *   4. The rotating tokens are masked in memory only, replacing the pair they replaced: no hash per
 *      rotation in the on-disk service list, and a replaced pair is no longer held.
 * ===================================================================== */

/* -------------------------------------- 1. every lock outlives an in-flight rotation */

test("every lock on the credential file carries the long stale age and a wait that outlasts a rotation", async () => {
  const home = await seedHome();
  const box = fakeFetch((call) => (call.url === BOX_ENDPOINTS.revokeUrl
    ? new Response("{}", { status: 200 })
    : tokenResponse({ access: "access-token-locked", refresh: "refresh-token-locked" })));
  const seen = [];
  let failFirstWrite = true;
  const { client } = makeClient(home, box.impl, {
    refreshTimeoutMs: 5_000,
    withLock: (path, fn, options = {}) => {
      seen.push(options);
      return withSecretsFileLock(path, fn, options);
    },
    writeSecretsUnlocked: async (args) => {
      if (failFirstWrite) { failFirstWrite = false; throw new Error("disk full"); }
      await writeBoxFilesSecretsUnlocked(args);
    },
  });

  await client.refreshNow({ force: true });                           // the refresh
  await client.retryPendingWrite();                                   // the write retry
  await client.saveCredentials({ clientId: "client-id-1", clientSecret: CLIENT_SECRET });  // the app save
  await client.storeSession({                                         // the sign-in
    clientId: "client-id-1",
    clientSecret: CLIENT_SECRET,
    tokens: { accessToken: "access-token-signin", refreshToken: "refresh-token-signin", expiresAt: 9_000_000 },
    account: { id: "42", name: "alex" },
  });
  await client.disconnect();                                          // the delete

  assert.equal(seen.length, 5, "the refresh, the retry, the app save, the sign-in and the disconnect each took the file's lock");
  for (const options of seen) {
    assert.ok(Number(options.staleMs) > 5_000,
      `a lock held across a ${5_000} ms POST is never judged stale mid-rotation (staleMs ${options.staleMs})`);
    assert.ok(Number(options.waitMs) >= 5_000,
      `a waiter outlasts a whole rotation instead of timing out (waitMs ${options.waitMs})`);
  }
});

test("a retry queued behind a sign-in never writes the older grant over it", async () => {
  const home = await seedHome();
  const box = fakeFetch(() => tokenResponse({ access: "access-token-rot", refresh: "refresh-token-rot" }));
  let failWrites = true;
  let gateNextWrite = false;
  let enterWrite;
  const entered = new Promise((resolve) => { enterWrite = resolve; });
  let releaseWrite;
  const gate = new Promise((resolve) => { releaseWrite = resolve; });
  const lock = { inside: false, writes: [] };
  const { client } = makeClient(home, box.impl, {
    withLock: (path, fn, options = {}) => withSecretsFileLock(path, async () => {
      lock.inside = true;
      try { return await fn(); } finally { lock.inside = false; }
    }, options),
    writeSecretsUnlocked: async (args) => {
      if (failWrites) throw new Error("disk full");
      lock.writes.push({ inside: lock.inside, secrets: args.secrets });
      if (gateNextWrite) { enterWrite(); await gate; }
      await writeBoxFilesSecretsUnlocked(args);
    },
  });

  // A rotation Box issued that the file could not take: it is PENDING, and the file holds R1.
  await client.refreshNow({ force: true });
  failWrites = false;

  // The sign-in holds the file's lock and is inside its write; the retry queues behind it.
  gateNextWrite = true;
  const signing = client.storeSession({
    clientId: "client-id-1",
    clientSecret: CLIENT_SECRET,
    tokens: { accessToken: "access-token-signin", refreshToken: "refresh-token-signin", expiresAt: 9_000_000 },
    account: { id: "42", name: "alex" },
  });
  await within(entered, 1500, "the sign-in to reach its write inside the file's lock");
  const retry = client.retryPendingWrite();
  releaseWrite();
  await signing;

  assert.equal(await retry, false, "the pending pair is superseded: the retry writes nothing");
  const stored = readBoxFilesSecrets({ crowHome: home }).secrets;
  assert.equal(stored.refreshToken, "refresh-token-signin", "the file keeps the new sign-in");
  assert.equal(stored.accessToken, "access-token-signin");
  assert.ok(lock.writes.length >= 1, "the sign-in wrote through the client's own lock");
  for (const write of lock.writes) {
    assert.equal(write.inside, true, "a sign-in write happens INSIDE the client's lock, never beside it");
  }
});

/* ----------------------------------- 2. an app save keeps the pair the FILE holds */

test("an app save keeps the tokens another process stored, not a pair only this process remembers", async () => {
  const home = await seedHome();
  const box = fakeFetch(() => tokenResponse({ access: "access-token-R1", refresh: "refresh-token-R1" }));
  const { client } = makeClient(home, box.impl);

  // This process rotates once and SAVES it: memory holds R1, the file holds R1, nothing is pending.
  assert.equal(await client.accessToken(), "access-token-R1");
  assert.equal(box.calls.length, 1);

  // Another process on the same home rotated and saved R2.
  await writeBoxFilesSecrets({
    crowHome: home,
    secrets: {
      clientId: "client-id-1",
      clientSecret: CLIENT_SECRET,
      accessToken: "access-token-R2",
      refreshToken: "refresh-token-R2",
      expiresAt: 9_000_000,
      account: { id: "42", name: "alex" },
    },
  });

  await client.saveCredentials({ clientId: "client-id-1", clientSecret: "client-secret-SECRET-2" });

  const stored = readBoxFilesSecrets({ crowHome: home }).secrets;
  assert.equal(stored.accessToken, "access-token-R2", "the file's pair (another process) is kept");
  assert.equal(stored.refreshToken, "refresh-token-R2");
  assert.equal(stored.clientSecret, "client-secret-SECRET-2", "only the app changed");
});

test("an app save uses this process's pair while a write of its own is still pending", async () => {
  const home = await seedHome();
  const box = fakeFetch(() => tokenResponse({ access: "access-token-P", refresh: "refresh-token-P" }));
  let failWrites = true;
  const { client } = makeClient(home, box.impl, {
    writeSecretsUnlocked: async (args) => {
      if (failWrites) throw new Error("disk full");
      await writeBoxFilesSecretsUnlocked(args);
    },
  });

  // The rotation landed at Box and the write failed: the pair is PENDING and newer than the file.
  assert.equal(await client.accessToken(), "access-token-P");
  failWrites = false;
  await client.saveCredentials({ clientId: "client-id-1", clientSecret: "client-secret-SECRET-2" });

  const stored = readBoxFilesSecrets({ crowHome: home }).secrets;
  assert.equal(stored.accessToken, "access-token-P", "the pair Box just issued is saved, not the file's older one");
  assert.equal(stored.refreshToken, "refresh-token-P");
});

/* ------------------------- 3. a different app invalidates the grant, in the lock */

test("a refresh queued behind an app change spends no rotation and writes no latch", async () => {
  const home = await seedHome();
  const box = fakeFetch(() => tokenResponse());
  const { client } = makeClient(home, box.impl);

  // The save takes the lock first; the refresh queues behind it and remembers the OLD generation.
  const saving = client.saveCredentials({ clientId: "client-id-2", clientSecret: "client-secret-SECRET-2" });
  const refreshing = client.refreshNow({ force: true });
  await saving;

  await assert.rejects(() => refreshing, (err) => {
    assert.ok(err instanceof BoxFilesError);
    assert.equal(err.code, "not_connected", "the old grant is gone, so there is nothing to renew");
    return true;
  });
  assert.equal(box.calls.filter((call) => call.url === BOX_ENDPOINTS.tokenUrl).length, 0, "no token request at all");
  const raw = storedRaw(home);
  assert.equal(raw.needs_reconnect, undefined, "no latch was written");
  assert.equal(raw.client_id, "client-id-2");
  assert.ok(!raw.refresh_token, "the old app's pair was dropped");
});

test("a refresh that finds no refresh token inside the lock posts nothing and never sends 'null'", async () => {
  const home = await seedHome();
  const box = fakeFetch(() => tokenResponse());
  const { client } = makeClient(home, box.impl, {
    // While the refresh waits for the lock, another process saves the app with no sign-in at all.
    withLock: async (path, fn, options = {}) => {
      await writeBoxFilesSecrets({ crowHome: home, secrets: { clientId: "client-id-1", clientSecret: CLIENT_SECRET } }, options);
      return withSecretsFileLock(path, fn, options);
    },
  });

  await assert.rejects(() => client.refreshNow({ force: true }), (err) => {
    assert.ok(err instanceof BoxFilesError);
    assert.equal(err.code, "not_connected");
    return true;
  });
  assert.equal(box.calls.length, 0, "no POST, so no form carrying the string 'null'");
  const raw = storedRaw(home);
  assert.ok(!raw.refresh_token, "nothing was written");
  assert.equal(raw.needs_reconnect, undefined, "nothing was latched");
});

/* ---------------------------------- 4. masking a rotation does not grow a file */

test("50 rotations grow neither the on-disk hash list nor the masked set: the pair is replaced", async () => {
  const home = await seedHome({ expiresAt: 9_000_000 });
  let rotations = 0;
  const box = fakeFetch(() => {
    rotations += 1;
    return tokenResponse({ access: `access-token-mask-${rotations}`, refresh: `refresh-token-mask-${rotations}` });
  });
  const { client } = makeClient(home, box.impl, { now: () => 0 });

  assert.equal(await client.accessToken(), ACCESS, "the stored pair is loaded (and masked) once");
  const before = readServiceHashes({ CROW_HOME: home });
  for (let i = 0; i < 50; i += 1) await client.refreshNow({ force: true });
  const after = readServiceHashes({ CROW_HOME: home });

  assert.equal(rotations, 50);
  assert.equal(after.size, before.size,
    `no hash is added to the on-disk service list per rotation (${before.size} -> ${after.size})`);
  const display = getSecretValues({ env: { CROW_HOME: home } });
  assert.ok(display.includes("access-token-mask-50") && display.includes("refresh-token-mask-50"), "the current pair is masked");
  assert.ok(!display.includes("access-token-mask-49") && !display.includes("refresh-token-mask-49"),
    "the pair this rotation replaced is no longer held");
  assert.ok(!display.includes(ACCESS) && !display.includes(REFRESH), "the first pair is not held forever either");
});

/* =====================================================================
 * Round 5: the display mask is per OWNER.
 *   E. The Box pair (and the app's client secret) are recorded under the Box owner, so the
 *      keychain re-prime every secret submit / services save performs does not unmask them, and a
 *      rotation only lets go of the pair IT recorded.
 *   F. Disconnect takes its revoke snapshot from the FILE read inside the lock, and uses this
 *      process's memory only while a write of its own is still pending — the same rule as the app
 *      save. Another gateway's rotation is the grant Box honours, so that is what gets revoked.
 * ===================================================================== */

test("the Box pair is masked under the Box owner, so a keychain re-prime never unmasks it", async () => {
  const home = await seedHome({ expiresAt: 9_000_000 });
  const box = fakeFetch(() => tokenResponse({ access: "access-token-prime", refresh: "refresh-token-prime" }));
  const { client } = makeClient(home, box.impl, { now: () => 0 });

  assert.equal(await client.accessToken(), ACCESS, "the stored pair is loaded (and masked)");
  assert.ok(getSecretValues({ env: { CROW_HOME: home } }).includes(ACCESS));

  // Every secret submit / services save re-collects the keychain and re-primes the set in full.
  primeSecretValues(["keychain-fake-value-r5"], ["keychain-fake-value-r5"]);
  const values = getSecretValues({ env: { CROW_HOME: home } });
  assert.ok(values.includes(ACCESS), "the Box access token is still masked after the re-prime");
  assert.ok(values.includes(REFRESH), "and so is the Box refresh token");
  assert.ok(values.includes("keychain-fake-value-r5"), "and the newly primed value is masked too");

  // A rotation still replaces the pair it replaced (the recorded pair is let go, not accumulated).
  await client.refreshNow({ force: true });
  const rotated = getSecretValues({ env: { CROW_HOME: home } });
  assert.ok(rotated.includes("access-token-prime") && rotated.includes("refresh-token-prime"));
  assert.ok(!rotated.includes(ACCESS) && !rotated.includes(REFRESH), "the pair the rotation replaced is dropped");
});

test("the Box client hands the pair and the client secret to the Box owner's display set", async () => {
  const home = await seedHome({ expiresAt: 9_000_000 });
  const box = fakeFetch(() => tokenResponse({ access: "access-token-own", refresh: "refresh-token-own" }));
  const seen = [];
  const { client } = makeClient(home, box.impl, {
    now: () => 0,
    recordDisplaySecrets: (values, options = {}) => { seen.push({ values: [...values], options }); },
  });

  assert.equal(await client.accessToken(), ACCESS);
  await client.refreshNow({ force: true });
  await client.saveCredentials({ clientId: "client-id-1", clientSecret: "client-secret-SECRET" });

  assert.ok(seen.length >= 2, "the pair is recorded at load and on the rotation");
  for (const call of seen) {
    assert.equal(call.options.owner, "box-files", `every display value belongs to the Box owner: ${JSON.stringify(call.options)}`);
  }
  const load = seen[0];
  assert.ok(load.values.includes(ACCESS) && load.values.includes(REFRESH), "the pair loaded from the file");
  const rotation = seen.find((call) => call.values.includes("access-token-own"));
  assert.ok(rotation, "the rotated pair is recorded");
  assert.deepEqual([...rotation.options.replace].sort(), [ACCESS, REFRESH].sort(),
    "and it replaces the pair it replaced — no accumulation per rotation");
  assert.ok(seen.some((call) => call.values.includes("client-secret-SECRET") && call.options.owner === "box-files"),
    "the app's client secret goes to the Box owner's display set too");
});

test("disconnect revokes the refresh token the FILE holds, not one memory merely remembers", async () => {
  const home = await seedHome();
  const box = fakeFetch((call) => (call.url === BOX_ENDPOINTS.revokeUrl
    ? new Response("{}", { status: 200 })
    : tokenResponse({ access: "access-token-R1", refresh: "refresh-token-R1" })));
  const { client } = makeClient(home, box.impl);

  // This process rotates once and SAVES it: memory holds R1, the file holds R1, nothing is pending.
  assert.equal(await client.accessToken(), "access-token-R1");
  assert.equal(box.calls.filter((call) => call.url === BOX_ENDPOINTS.tokenUrl).length, 1);

  // Another gateway on the same home rotated and saved R2: Box honours R2 now.
  await writeBoxFilesSecrets({
    crowHome: home,
    secrets: {
      clientId: "client-id-1",
      clientSecret: CLIENT_SECRET,
      accessToken: "access-token-R2",
      refreshToken: "refresh-token-R2",
      expiresAt: 9_000_000,
      account: { id: "42", name: "alex" },
    },
  });

  assert.deepEqual(await client.disconnect(), { deleted: true, revoked: true });
  const revoke = box.calls.filter((call) => call.url === BOX_ENDPOINTS.revokeUrl);
  assert.equal(revoke.length, 1);
  assert.equal(
    new URLSearchParams(revoke[0].body).get("token"),
    "refresh-token-R2",
    "the grant Box currently honours (the file's) is the one revoked",
  );
  assert.equal(readBoxFilesSecrets({ crowHome: home }).reason, "missing", "no file afterwards");
});

test("disconnect revokes this process's PENDING pair while one is still unsaved", async () => {
  const home = await seedHome();
  const box = fakeFetch((call) => (call.url === BOX_ENDPOINTS.revokeUrl
    ? new Response("{}", { status: 200 })
    : tokenResponse({ access: "access-token-P", refresh: "refresh-token-P" })));
  const { client } = makeClient(home, box.impl, {
    writeSecretsUnlocked: async () => { throw new Error("disk full"); },
  });

  // Box rotated and the file could not take it: the pending pair is NEWER than the file.
  assert.equal(await client.accessToken(), "access-token-P");
  assert.equal(readBoxFilesSecrets({ crowHome: home }).secrets.refreshToken, REFRESH, "the file still holds R1");

  assert.deepEqual(await client.disconnect(), { deleted: true, revoked: true });
  const revoke = box.calls.filter((call) => call.url === BOX_ENDPOINTS.revokeUrl);
  assert.equal(new URLSearchParams(revoke[0].body).get("token"), "refresh-token-P",
    "a write of our own that has not landed yet is the grant Box honours");
  assert.equal(readBoxFilesSecrets({ crowHome: home }).reason, "missing", "no file afterwards");
});