/**
 * Backlog #100: the OAuth endpoints are limited PER CLIENT, not per address.
 *
 * The old limiter (express-rate-limit, 20 / 15 min, keyed on the request
 * address) put every local MCP client in ONE bucket: all of them reach the
 * gateway from the same loopback address through the TLS front, so one client's
 * retries locked every other client out — sign-ins included — and nothing was
 * ever logged. `createOAuthLimiter` (servers/gateway/middleware/rate-limit.js)
 * replaces it with:
 *
 *   - a per-client bucket `${source}|${kind}|${client}`, 15 min, with a cap per
 *     kind (refresh 60, code 20, authorize 30, register 20, token-other 20);
 *   - a per-source ceiling, 15 min, across every kind and client, so rotating
 *     the (attacker-chosen) client_id cannot buy unlimited attempts: 300 for a
 *     LOOPBACK or PRIVATE source, 20 for a PUBLIC one. The class is taken ONCE
 *     per request from `req.ip`, the same value the buckets are keyed on;
 *   - `/register`: 20 per HOUR per source, every class (the MCP SDK's own
 *     registration limiter was hourly), its own bucket keyed by source — still
 *     counted against the source ceiling too;
 *   - every applicable budget counted for every request, all must pass;
 *   - a 429 with the old body and a `Retry-After`, logged as ONE line per bucket
 *     per window, carrying the source CLASS only (never the address, never the
 *     client_id, never a body value);
 *   - bounded in-memory maps (attacker-chosen keys must not grow them forever).
 *
 * The unit tests below drive the middleware with small fake req/res objects and
 * an injected `now` (no fake timers); a request carries `_body: true` — the
 * body-parser contract for "already parsed" — so the limiter's own urlencoded
 * parser is a no-op and no request stream is needed. The last two tests are an
 * integration run on a real Express app with the SDK's `mcpAuthRouter`: they pin
 * that the SDK's own per-address limiters are OFF on the three routes ours
 * covers, and that our parser does not break the SDK's token route.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { mcpAuthRouter } from "@modelcontextprotocol/sdk/server/auth/router.js";

import {
  createOAuthLimiter,
  OAUTH_CLIENT_LIMITS,
  OAUTH_SOURCE_MAX,
  OAUTH_PUBLIC_SOURCE_MAX,
  OAUTH_REGISTER_MAX,
  OAUTH_REGISTER_WINDOW_MS,
  OAUTH_CLIENT_KEY_CAP,
  OAUTH_LIMIT_MESSAGE,
  OAUTH_WINDOW_MS,
} from "../servers/gateway/middleware/rate-limit.js";

// ─── harness ──────────────────────────────────────────────────────────────

function mkRes() {
  return {
    statusCode: 200,
    headers: {},
    body: null,
    setHeader(name, value) { this.headers[String(name).toLowerCase()] = String(value); },
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
  };
}

/** A fake request whose body is already parsed (body-parser's `req._body`). */
function req({ url = "/token", method = "POST", ip = "127.0.0.1", body = {}, headers = {} } = {}) {
  return { originalUrl: url, method, ip, body, headers, _body: true };
}

const tokenReq = (grant, client, ip = "127.0.0.1", headers = {}) => req({
  url: "/token",
  method: "POST",
  ip,
  headers,
  body: client === undefined ? { grant_type: grant } : { grant_type: grant, client_id: client },
});

const authorizeReq = (client, ip = "127.0.0.1") => req({
  url: `/authorize?client_id=${encodeURIComponent(client)}&response_type=code`,
  method: "GET",
  ip,
  body: {},
});

const registerReq = (ip = "127.0.0.1") => req({ url: "/register", method: "POST", ip, body: {} });

function harness(clock = { t: 1_000_000 }) {
  const logs = [];
  const limiter = createOAuthLimiter({
    now: () => clock.t,
    log: (line) => logs.push(line),
    pruneIntervalMs: 0,
  });
  const send = (r) => {
    const res = mkRes();
    let nexted = false;
    limiter(r, res, () => { nexted = true; });
    return { allowed: nexted, status: nexted ? null : res.statusCode, headers: res.headers, body: res.body };
  };
  return { limiter, logs, send, clock };
}

/** Send `n` identical requests; every one must be allowed. */
function sendAllowed(send, make, n) {
  for (let i = 0; i < n; i++) {
    const r = send(make(i));
    assert.equal(r.allowed, true, `request ${i + 1} of ${n} should be allowed`);
  }
}

// ─── per-client isolation (the live failure of 12-04) ─────────────────────

test("one client exhausting its refresh bucket refuses neither another client's refresh nor its own authorize", () => {
  const { send, logs } = harness();
  const clientA = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
  const clientB = "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb";

  sendAllowed(send, () => tokenReq("refresh_token", clientA), OAUTH_CLIENT_LIMITS.refresh);
  const blocked = send(tokenReq("refresh_token", clientA));
  assert.equal(blocked.allowed, false, "the 61st refresh for client A");
  assert.equal(blocked.status, 429);

  assert.equal(send(tokenReq("refresh_token", clientB)).allowed, true, "client B's refresh is untouched");
  assert.equal(send(authorizeReq(clientA)).allowed, true, "client A's own authorize is a different kind");
  assert.equal(send(tokenReq("authorization_code", clientA)).allowed, true, "and so is its code exchange");

  assert.equal(logs.length, 1, "one line for the one refused bucket");
  assert.equal(logs[0], "[oauth-limit] 429 kind=refresh scope=client source=loopback");
});

// ─── the caps, per kind ───────────────────────────────────────────────────

test("the per-client cap is the specified one for every kind", () => {
  // The spec's numbers, spelled out: a wrong table must fail here, not silently.
  assert.deepEqual({ ...OAUTH_CLIENT_LIMITS }, {
    refresh: 60, code: 20, authorize: 30, register: 20, "token-other": 20,
  });
  const cases = [
    ["refresh", 60, (ip) => [tokenReq("refresh_token", "cap-client", ip), tokenReq("refresh_token", "cap-client", ip)]],
    ["code", 20, (ip) => [tokenReq("authorization_code", "cap-client", ip), tokenReq("authorization_code", "cap-client", ip)]],
    ["token-other", 20, (ip) => [tokenReq("client_credentials", "cap-client", ip), tokenReq("client_credentials", "cap-client", ip)]],
    ["authorize", 30, (ip) => [authorizeReq("cap-client", ip), authorizeReq("cap-client", ip)]],
    ["register", 20, (ip) => [registerReq(ip), registerReq(ip)]],
  ];
  const used = new Set();
  for (const [kind, cap, make] of cases) {
    const { send, logs, clock } = harness();
    // One source per kind, so the per-source ceilings never interfere here. A
    // PRIVATE source: a public one is capped at 20 per 15 min whatever the
    // client_id (its own tests below), which would hide the per-client caps.
    clock.t = 2_000_000 + used.size * 10;
    const ip = `10.44.0.${40 + used.size}`;
    used.add(kind);
    for (let i = 0; i < cap; i++) {
      const r = send(make(ip)[0]);
      assert.equal(r.allowed, true, `${kind}: request ${i + 1} of ${cap} is allowed`);
    }
    const over = send(make(ip)[1]);
    assert.equal(over.allowed, false, `${kind}: the ${cap + 1}st request is refused`);
    assert.equal(over.status, 429);
    assert.deepEqual(over.body, { error: "Too many authentication attempts, please try again later" });
    assert.equal(logs[0], `[oauth-limit] 429 kind=${kind} scope=client source=private`);
    if (kind === "register") {
      // /register is ALSO capped per source per hour (20), so this same request
      // is refused by that bucket too: a different scope, its own line.
      assert.equal(logs.length, 2);
      assert.equal(logs[1], "[oauth-limit] 429 kind=register scope=register-hour source=private");
    } else {
      assert.equal(logs.length, 1);
    }
    assert.ok(!logs[0].includes(ip), "the address is never logged");
    assert.ok(!logs[0].includes("cap-client"), "the client_id is never logged");
    // The refusal counts against the source ceiling too (it is a request).
    assert.ok(over.headers["retry-after"], "a refused request carries Retry-After");
  }
});

// ─── the source ceiling ───────────────────────────────────────────────────

test("rotating client_id from one source still hits the 300 source ceiling", () => {
  const { send, logs } = harness();
  const ip = "100.64.20.9";
  for (let i = 0; i < OAUTH_SOURCE_MAX; i++) {
    const r = send(tokenReq("refresh_token", `rotating-${i}`, ip));
    assert.equal(r.allowed, true, `request ${i + 1} is under the ceiling`);
  }
  for (let i = 0; i < 5; i++) {
    const over = send(tokenReq("refresh_token", `rotating-late-${i}`, ip));
    assert.equal(over.allowed, false, "past the ceiling a brand-new client_id is still refused");
    assert.equal(over.status, 429);
    assert.equal(Number(over.headers["retry-after"]) > 0, true);
  }
  assert.equal(logs.length, 1, "ONE line per bucket per window, not per request");
  assert.equal(logs[0], "[oauth-limit] 429 kind=refresh scope=source source=private");
  assert.ok(!logs[0].includes(ip), "the address is never logged");
});

test("two sources are independent", () => {
  const { send } = harness();
  const a = "10.9.9.1";
  const b = "10.9.9.2";
  sendAllowed(send, () => tokenReq("refresh_token", "shared-id", a), OAUTH_CLIENT_LIMITS.refresh);
  assert.equal(send(tokenReq("refresh_token", "shared-id", a)).allowed, false, "source A is out");
  assert.equal(send(tokenReq("refresh_token", "shared-id", b)).allowed, true, "the same client from source B is not");
  // And a whole source ceiling never touches the other sources either.
  const c = "10.9.9.3";
  for (let i = 0; i < OAUTH_SOURCE_MAX; i++) {
    assert.equal(send(tokenReq("refresh_token", `c-${i}`, c)).allowed, true);
  }
  assert.equal(send(tokenReq("refresh_token", "c-over", c)).allowed, false);
  assert.equal(send(authorizeReq("a-late", "10.9.9.4")).allowed, true, "another source is unaffected");
});

// ─── the PUBLIC source ceiling (round 2) ─────────────────────────────────
//
// Round 1 loosened the public path: a source behind Caddy could reach 300 per
// 15 min by rotating client_id, where the limiter this replaces allowed 20 per
// address. A public source is not one of the operator's local clients, so it
// gets that 20 back — for EVERY kind and client at once.

test("a PUBLIC source rotating client_id on /token refresh is refused at the 21st in 15 min, allowed again after the window", () => {
  const clock = { t: 9_000_000 };
  const { send, logs } = harness(clock);
  const ip = "203.0.113.7"; // documentation range: a PUBLIC source
  assert.equal(OAUTH_PUBLIC_SOURCE_MAX, 20, "the public ceiling is 20 per window");

  for (let i = 0; i < OAUTH_PUBLIC_SOURCE_MAX; i++) {
    assert.equal(send(tokenReq("refresh_token", `public-${i}`, ip)).allowed, true, `request ${i + 1} is under the ceiling`);
  }
  for (let i = 0; i < 5; i++) {
    const over = send(tokenReq("refresh_token", `public-late-${i}`, ip));
    assert.equal(over.allowed, false, "past the ceiling a brand-new client_id is still refused");
    assert.equal(over.status, 429);
    assert.deepEqual(over.body, OAUTH_LIMIT_MESSAGE);
    assert.ok(Number(over.headers["retry-after"]) > 0);
  }
  assert.equal(logs.length, 1, "ONE line per bucket per window, not per request");
  assert.equal(logs[0], "[oauth-limit] 429 kind=refresh scope=source source=public");
  assert.ok(!logs[0].includes(ip), "the address is never logged");

  // The public ceiling uses the usual 15-minute window: exactly one window after
  // the first request is still that window (strict >), one ms more is fresh.
  clock.t += OAUTH_WINDOW_MS;
  assert.equal(send(tokenReq("refresh_token", "public-next", ip)).allowed, false, "still inside the window");
  clock.t += 1;
  assert.equal(send(tokenReq("refresh_token", "public-next", ip)).allowed, true, "allowed again after the window");
});

test("a PUBLIC source mixing kinds is refused at the 21st request in total", () => {
  const { send, logs } = harness();
  const ip = "198.51.100.23"; // documentation range: a PUBLIC source
  const shapes = [
    (i) => tokenReq("refresh_token", `mix-refresh-${i}`, ip),
    (i) => authorizeReq(`mix-authorize-${i}`, ip),
    (i) => tokenReq("authorization_code", `mix-code-${i}`, ip),
  ];
  for (let i = 0; i < OAUTH_PUBLIC_SOURCE_MAX; i++) {
    assert.equal(send(shapes[i % shapes.length](i)).allowed, true, `request ${i + 1} of ${OAUTH_PUBLIC_SOURCE_MAX}`);
  }
  assert.equal(logs.length, 0, "nothing is refused while under the ceiling");

  // The 21st — a refresh, client_id never seen before — is refused.
  const over = send(shapes[0](21));
  assert.equal(over.allowed, false, "the 21st request in total");
  assert.equal(over.status, 429);
  assert.equal(logs.length, 1, "one SHARED source bucket refused, once");
  assert.equal(logs[0], "[oauth-limit] 429 kind=refresh scope=source source=public");

  // And every other kind from that source, whatever its client_id.
  assert.equal(send(shapes[1](22)).allowed, false, "an authorize is refused too");
  assert.equal(send(shapes[2](23)).allowed, false, "and a code exchange");
  assert.equal(send(tokenReq("client_credentials", "mix-other-24", ip)).allowed, false, "and token-other");
  assert.equal(logs.length, 1, "still one line for the one bucket");
});

test("a LOOPBACK source rotating client_ids is NOT refused at 21: its per-client cap and the 300 ceiling still decide", () => {
  const { send, logs } = harness();
  const ip = "127.0.0.1";
  // 25 distinct client_ids from one loopback source: every one is allowed (a
  // local box legitimately runs many MCP clients, which is why round 1 exists).
  for (let i = 0; i < 25; i++) {
    assert.equal(send(tokenReq("refresh_token", `lo-${i}`, ip)).allowed, true, `loopback request ${i + 1}`);
  }
  assert.equal(logs.length, 0, "nothing refused yet");

  // Its own per-client budget still applies, per client_id …
  sendAllowed(send, () => tokenReq("refresh_token", "lo-one", ip), OAUTH_CLIENT_LIMITS.refresh);
  assert.equal(send(tokenReq("refresh_token", "lo-one", ip)).allowed, false, "the 61st refresh for ONE loopback client");
  assert.equal(logs.length, 1);
  assert.equal(logs[0], "[oauth-limit] 429 kind=refresh scope=client source=loopback");

  // … and the 300-per-source ceiling, not a 20 one: 25 + 61 = 86 counted so far.
  for (let i = 86; i < OAUTH_SOURCE_MAX; i++) {
    assert.equal(send(tokenReq("refresh_token", `lo-fill-${i}`, ip)).allowed, true, `request ${i + 1}`);
  }
  assert.equal(send(tokenReq("refresh_token", "lo-ceiling", ip)).allowed, false, "the 301st request is refused");
  assert.equal(logs.at(-1), "[oauth-limit] 429 kind=refresh scope=source source=loopback");
});

// ─── /register: 20 per HOUR per source, every class ──────────────────────

test("/register is 20 per HOUR per source, for a loopback source AND a public one — not 20 per 15 min", () => {
  assert.equal(OAUTH_REGISTER_MAX, 20, "the register cap is 20 per window");
  assert.equal(OAUTH_REGISTER_WINDOW_MS, 60 * 60 * 1000, "and its window is an hour");
  for (const [ip, cls] of [["127.0.0.1", "loopback"], ["203.0.113.9", "public"]]) {
    const clock = { t: 11_000_000 };
    const { send, logs } = harness(clock);
    for (let i = 0; i < OAUTH_REGISTER_MAX; i++) {
      assert.equal(send(registerReq(ip)).allowed, true, `${ip}: registration ${i + 1} of ${OAUTH_REGISTER_MAX}`);
    }
    const over = send(registerReq(ip));
    assert.equal(over.allowed, false, `${ip}: the 21st registration within the hour`);
    assert.equal(over.status, 429);
    assert.deepEqual(over.body, OAUTH_LIMIT_MESSAGE);
    const retry = Number(over.headers["retry-after"]);
    assert.ok(retry > OAUTH_WINDOW_MS / 1000, `${ip}: Retry-After comes from the HOUR window, not the 15-minute one`);
    assert.ok(retry <= OAUTH_REGISTER_WINDOW_MS / 1000, `${ip}: and no longer than that window`);

    // 15 minutes is NOT enough: the per-client and (for a public source) source
    // 15-minute buckets reset, the hour bucket does not — it is the one refusing.
    clock.t += OAUTH_WINDOW_MS + 1;
    const afterFifteen = send(registerReq(ip));
    assert.equal(afterFifteen.allowed, false, `${ip}: still refused after 15 minutes`);
    const fifteenRetry = Number(afterFifteen.headers["retry-after"]);
    assert.ok(fifteenRetry > OAUTH_WINDOW_MS / 1000, `${ip}: Retry-After still counts down the hour`);
    assert.ok(fifteenRetry <= OAUTH_REGISTER_WINDOW_MS / 1000, `${ip}: and no longer than an hour`);

    // An HOUR after the first registration is what resets it.
    clock.t += OAUTH_REGISTER_WINDOW_MS - OAUTH_WINDOW_MS;
    assert.equal(send(registerReq(ip)).allowed, true, `${ip}: allowed again after the hour (t=${clock.t})`);
  }
});

test("the register-hour refusal logs ONCE per hour window and never carries the address", () => {
  const clock = { t: 13_000_000 };
  const { send, logs } = harness(clock);
  const ip = "203.0.113.11";
  const bodySecret = "REG-BODY-DO-NOT-LOG";
  for (let i = 0; i < OAUTH_REGISTER_MAX; i++) {
    assert.equal(send(registerReq(ip)).allowed, true, `registration ${i + 1}`);
  }
  const posts = () => req({ url: "/register", method: "POST", ip, body: { client_name: bodySecret } });
  for (let i = 0; i < 25; i++) assert.equal(send(posts()).allowed, false, "refused once the hour bucket is spent");

  const hourLines = () => logs.filter((l) => l.includes("scope=register-hour"));
  assert.equal(hourLines().length, 1, "ONE line per hour window, not per request");
  assert.equal(hourLines()[0], "[oauth-limit] 429 kind=register scope=register-hour source=public");
  for (const forbidden of [ip, "203.0.113", bodySecret, "REG-BODY"]) {
    assert.equal(hourLines()[0].includes(forbidden), false, `the log line must not contain ${JSON.stringify(forbidden)}`);
  }

  // A fresh hour logs exactly once more.
  clock.t += OAUTH_REGISTER_WINDOW_MS + 1;
  for (let i = 0; i < OAUTH_REGISTER_MAX; i++) {
    assert.equal(send(registerReq(ip)).allowed, true, `registration ${i + 1} of the second hour`);
  }
  assert.equal(send(registerReq(ip)).allowed, false);
  assert.equal(hourLines().length, 2, "one line per hour window");
});

test("a public source's register requests count against the 15-minute source ceiling too", () => {
  const { send } = harness();
  const ip = "203.0.113.12";
  for (let i = 0; i < OAUTH_PUBLIC_SOURCE_MAX; i++) {
    assert.equal(send(registerReq(ip)).allowed, true, `registration ${i + 1}`);
  }
  assert.equal(send(tokenReq("refresh_token", "after-registers", ip)).allowed, false,
    "the 20 registrations used up the whole source ceiling for every kind");
});

test("the window resets after 15 minutes", () => {
  const clock = { t: 5_000_000 };
  const { send } = harness(clock);
  sendAllowed(send, () => tokenReq("refresh_token", "w"), OAUTH_CLIENT_LIMITS.refresh);
  assert.equal(send(tokenReq("refresh_token", "w")).allowed, false);
  clock.t += OAUTH_WINDOW_MS; // exactly one window: still the old window (strict >)
  assert.equal(send(tokenReq("refresh_token", "w")).allowed, false);
  clock.t += 1; // strictly past it
  assert.equal(send(tokenReq("refresh_token", "w")).allowed, true, "the window was reset");
});

test("a refusal carries Retry-After and the existing JSON body, and logs once per bucket per window", () => {
  const clock = { t: 7_000_000 };
  const { send, logs } = harness(clock);
  const secretClient = "SECRET-CLIENT-abc123-do-not-log";
  // A PRIVATE source: the per-client budget is what refuses here, and a private
  // source is the class whose ceiling (300) leaves that budget room to speak.
  const secretAddress = "10.45.0.42";
  sendAllowed(send, () => tokenReq("refresh_token", secretClient, secretAddress), OAUTH_CLIENT_LIMITS.refresh);

  const first = send(tokenReq("refresh_token", secretClient, secretAddress, { authorization: "Bearer TOKEN-DO-NOT-LOG" }));
  assert.equal(first.status, 429);
  assert.deepEqual(first.body, { error: "Too many authentication attempts, please try again later" });
  const retry = Number(first.headers["retry-after"]);
  assert.ok(Number.isInteger(retry) && retry > 0, "Retry-After is a positive whole number of seconds");
  assert.ok(retry <= OAUTH_WINDOW_MS / 1000, "and no longer than the window");

  // Every further refusal in the same window logs nothing more.
  for (let i = 0; i < 20; i++) send(tokenReq("refresh_token", secretClient, secretAddress));
  assert.equal(logs.length, 1);
  const line = logs[0];
  assert.equal(line, "[oauth-limit] 429 kind=refresh scope=client source=private");
  for (const forbidden of [secretClient, "SECRET", secretAddress, "10.45.0", "TOKEN-DO-NOT-LOG", "refresh_token"]) {
    assert.equal(line.includes(forbidden), false, `the log line must not contain ${JSON.stringify(forbidden)}`);
  }
  // Retry-After shrinks as the window is consumed.
  clock.t += 60_000;
  const later = send(tokenReq("refresh_token", secretClient, secretAddress));
  assert.equal(later.status, 429);
  assert.ok(Number(later.headers["retry-after"]) < retry, "Retry-After counts down");

  // A new window logs exactly once more.
  clock.t += OAUTH_WINDOW_MS + 1;
  assert.equal(send(tokenReq("refresh_token", secretClient, secretAddress)).allowed, true, "fresh window");
  sendAllowed(send, () => tokenReq("refresh_token", secretClient, secretAddress), OAUTH_CLIENT_LIMITS.refresh - 1);
  assert.equal(send(tokenReq("refresh_token", secretClient, secretAddress)).allowed, false);
  assert.equal(logs.length, 2, "one line per bucket per window");
});

test("the log line names the source CLASS only: loopback, private range, or public", () => {
  const classes = [
    ["127.0.0.1", "loopback"],
    ["::1", "loopback"],
    ["::ffff:127.0.0.1", "loopback"],
    ["192.168.1.10", "private"],
    ["100.64.0.7", "private"],
    ["fc00::1", "private"],
    ["169.254.10.10", "private"],
    ["8.8.8.8", "public"],
    ["2001:4860:4860::8888", "public"],
  ];
  for (const [ip, cls] of classes) {
    const { send, logs } = harness();
    if (cls === "public") {
      // A PUBLIC source is capped at 20 per 15 min for the WHOLE source, so the
      // refusal that carries the class is the source scope (rotating client_id).
      for (let i = 0; i < OAUTH_PUBLIC_SOURCE_MAX; i++) {
        assert.equal(send(tokenReq("refresh_token", `class-${i}`, ip)).allowed, true, ip);
      }
      assert.equal(send(tokenReq("refresh_token", "class-over", ip)).allowed, false, ip);
      assert.equal(logs.length, 1, ip);
      assert.equal(logs[0], `[oauth-limit] 429 kind=refresh scope=source source=${cls}`, ip);
    } else {
      // loopback / private: one client's refresh budget refuses, as in round 1.
      sendAllowed(send, () => tokenReq("refresh_token", "class-client", ip), OAUTH_CLIENT_LIMITS.refresh);
      assert.equal(send(tokenReq("refresh_token", "class-client", ip)).allowed, false, ip);
      assert.equal(logs.length, 1, ip);
      assert.equal(logs[0], `[oauth-limit] 429 kind=refresh scope=client source=${cls}`, ip);
    }
    assert.ok(!logs[0].includes(ip), `${ip}: the address is never logged`);
  }
});

// ─── the client label ────────────────────────────────────────────────────

test("client_id from HTTP Basic is used when the body has none", () => {
  const { send } = harness();
  const basic = { authorization: "Basic " + Buffer.from("basic-client:its-secret").toString("base64") };
  sendAllowed(send, () => tokenReq("refresh_token", undefined, "127.0.0.1", basic), OAUTH_CLIENT_LIMITS.refresh);
  assert.equal(send(tokenReq("refresh_token", undefined, "127.0.0.1", basic)).allowed, false,
    "the 61st request under that Basic client_id is refused");
  // It really was keyed on the Basic client, not on "": a request with NO client at
  // all has its own bucket and is still allowed.
  assert.equal(send(tokenReq("refresh_token", undefined)).allowed, true);
  // A body client_id wins over Basic.
  assert.equal(send(tokenReq("refresh_token", "body-client", "127.0.0.1", basic)).allowed, true,
    "a body client_id is its own bucket, ahead of the Basic one");
  // A non-Basic authorization header contributes nothing.
  assert.equal(send(tokenReq("refresh_token", undefined, "127.0.0.1", { authorization: "Bearer abc" })).allowed, true,
    "a Bearer header is not turned into a client label");
});

test("an over-long or non-string client_id is normalized to \"\" without crashing", () => {
  const { send } = harness();
  const long = "x".repeat(5000);
  const at128 = "y".repeat(128);
  const at129 = "y".repeat(129);
  // The over-long / non-string shapes all land in the "" bucket: exhaust "" and
  // then every one of them must be refused by THAT same bucket.
  sendAllowed(send, () => tokenReq("refresh_token", undefined), OAUTH_CLIENT_LIMITS.refresh);
  for (const odd of [long, at129, ["a", "b"], { nested: "x" }, 42, null, true]) {
    const r = send(req({ url: "/token", method: "POST", ip: "127.0.0.1", body: { grant_type: "refresh_token", client_id: odd } }));
    assert.equal(r.allowed, false, `${JSON.stringify(odd)?.slice(0, 40)} is normalized to "" and refused`);
    assert.equal(r.status, 429);
  }
  // Exactly 128 characters IS a label of its own.
  assert.equal(send(req({ url: "/token", method: "POST", ip: "127.0.0.1", body: { grant_type: "refresh_token", client_id: at128 } })).allowed, true);
  sendAllowed(send, (i) => req({
    url: "/token", method: "POST", ip: "127.0.0.1", body: { grant_type: "refresh_token", client_id: at128 },
  }), OAUTH_CLIENT_LIMITS.refresh - 1);
  assert.equal(send(req({ url: "/token", method: "POST", ip: "127.0.0.1", body: { grant_type: "refresh_token", client_id: at128 } })).allowed, false,
    "a 128-char client_id has a bucket of its own, separate from \"\"");
});

test("a POST /authorize takes its client_id from the body, a GET from the query", () => {
  const { send } = harness();
  const post = (client, body = {}) => req({
    url: "/authorize",
    method: "POST",
    ip: "127.0.0.1",
    body: { client_id: client, ...body },
  });
  sendAllowed(send, () => post("post-client"), OAUTH_CLIENT_LIMITS.authorize);
  assert.equal(send(post("post-client")).allowed, false, "the POST body's client_id was the label");
  assert.equal(send(post("other-post-client")).allowed, true);
  assert.equal(send(authorizeReq("query-client")).allowed, true);
});

// ─── bounded maps ────────────────────────────────────────────────────────

test("the per-client map stays bounded under many distinct client_ids, and past the cap the source ceiling alone decides", () => {
  const { limiter, send, logs } = harness();
  // Fill the per-client map: 250 sources × 40 distinct clients = 10,000 keys.
  for (let s = 0; s < 250; s++) {
    const ip = `10.20.${s}.1`;
    for (let c = 0; c < 40; c++) {
      assert.equal(send(tokenReq("refresh_token", `fill-${s}-${c}`, ip)).allowed, true);
    }
  }
  assert.equal(limiter._maps.perClient.size, OAUTH_CLIENT_KEY_CAP, "the per-client map is full and not larger");
  assert.equal(limiter._maps.perSource.size, 250);

  // A NEW client_id past the cap is not tracked per client: the request is judged
  // by the source ceiling only, and the map does not grow.
  const fresh = "10.21.0.1";
  assert.equal(send(tokenReq("refresh_token", "past-the-cap", fresh)).allowed, true,
    "a new key past the cap is not refused by the per-client check");
  assert.equal(limiter._maps.perClient.size, OAUTH_CLIENT_KEY_CAP, "and nothing was added");
  // The ceiling still governs that source: 300 requests, then refused.
  for (let i = 1; i < OAUTH_SOURCE_MAX; i++) {
    assert.equal(send(tokenReq("refresh_token", `past-the-cap-${i}`, fresh)).allowed, true, `request ${i + 1}`);
  }
  const over = send(tokenReq("refresh_token", "past-the-cap-over", fresh));
  assert.equal(over.allowed, false, "the source ceiling still refuses");
  assert.equal(logs.at(-1), "[oauth-limit] 429 kind=refresh scope=source source=private");
  assert.equal(limiter._maps.perClient.size, OAUTH_CLIENT_KEY_CAP);
});

test("a full per-source table refuses untracked sources (fail closed) with one line per window", () => {
  // Fill the source table with live windows (one request per source: 10,000 keys).
  const { limiter, send, logs, clock } = harness();
  for (let i = 0; i < 10_000; i++) {
    const ip = `10.30.${Math.floor(i / 250)}.${(i % 250) + 1}`;
    assert.equal(send(tokenReq("refresh_token", "x", ip)).allowed, true);
  }
  assert.equal(limiter._maps.perSource.size, 10_000);
  for (let i = 0; i < 5; i++) {
    const over = send(tokenReq("refresh_token", "y", "10.31.0.1"));
    assert.equal(over.allowed, false, "an untracked source is refused, never waved through");
    assert.equal(over.status, 429);
  }
  assert.equal(logs.length, 1, "one shared line per window for the overflow");
  assert.equal(logs[0], "[oauth-limit] 429 kind=refresh scope=source source=private");
  // A new window prunes the table: the source is tracked again.
  clock.t += OAUTH_WINDOW_MS + 1;
  assert.equal(send(tokenReq("refresh_token", "z", "10.31.0.1")).allowed, true);
  assert.ok(limiter._maps.perSource.size < 10_000, "the expired windows were dropped");
});

test("the middleware passes through a path it does not own", () => {
  const { send, logs } = harness();
  assert.equal(send(req({ url: "/revoke", method: "POST", ip: "127.0.0.1", body: {} })).allowed, true);
  assert.equal(send(req({ url: "/mcp", method: "POST", ip: "127.0.0.1" })).allowed, true);
  assert.equal(send(req({ url: "/tokenx", method: "POST", ip: "127.0.0.1" })).allowed, true);
  assert.equal(logs.length, 0);
});

// ─── integration: the real Express app shape ─────────────────────────────

/**
 * A stub OAuth provider: enough for `mcpAuthRouter` to mount (it reads
 * `clientsStore.registerClient` and `revokeToken` at mount time) and for the
 * token route to reach `exchangeAuthorizationCode` / `exchangeRefreshToken`.
 * `exchanges` records what the provider was actually handed, which is how these
 * tests prove the body reached the SDK.
 */
function stubProvider() {
  const exchanges = [];
  const clients = new Map();
  const provider = {
    // The SDK's own switch: validate PKCE at the provider, not here, so the
    // token route reaches exchangeAuthorizationCode with the code_verifier.
    skipLocalPkceValidation: true,
    clientsStore: {
      async getClient(clientId) {
        if (!clients.has(clientId)) clients.set(clientId, { client_id: clientId, redirect_uris: ["http://localhost/callback"] });
        return clients.get(clientId);
      },
      async registerClient(info) { clients.set(info.client_id, info); return info; },
    },
    async exchangeAuthorizationCode(client, code, codeVerifier) {
      exchanges.push({ flow: "code", client: client.client_id, code, codeVerifier });
      return { access_token: "stub-access", token_type: "Bearer", expires_in: 3600 };
    },
    async exchangeRefreshToken(client, refreshToken) {
      exchanges.push({ flow: "refresh", client: client.client_id, refresh: refreshToken });
      return { access_token: "stub-access-2", token_type: "Bearer", expires_in: 3600 };
    },
    async verifyAccessToken() { return { token: "x", clientId: "stub", scopes: ["mcp:tools"] }; },
  };
  return { provider, exchanges };
}

let server;
let base;
const { provider, exchanges } = stubProvider();

before(async () => {
  const app = express();
  // The shape servers/gateway/index.js has: ONE limiter on the three paths,
  // mounted BEFORE the SDK's own router.
  const oauthLimiter = createOAuthLimiter({ log: () => {}, pruneIntervalMs: 0 });
  app.use("/authorize", oauthLimiter);
  app.use("/token", oauthLimiter);
  app.use("/register", oauthLimiter);
  app.use(mcpAuthRouter({
    provider,
    issuerUrl: new URL("http://localhost:3399"),
    scopesSupported: ["mcp:tools"],
    authorizationOptions: { rateLimit: false },
    tokenOptions: { rateLimit: false },
    clientRegistrationOptions: { rateLimit: false },
  }));
  app.use((err, _req, res, _next) => res.status(err.status || 500).json({ error: "gauntlet", message: err.message }));
  server = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (server) await new Promise((r) => { server.close(r); server.closeAllConnections(); });
});

const postToken = (fields) => fetch(base + "/token", {
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams(fields).toString(),
});

test("integration: the token route still parses its body after our middleware", async () => {
  // Our middleware parsed this body; the SDK's own parser skipped it (req._body)
  // and the handler still saw grant_type, code and code_verifier.
  const ok = await postToken({
    grant_type: "authorization_code", code: "the-code", code_verifier: "the-verifier", client_id: "known-client",
  });
  assert.equal(ok.status, 200, `expected the grant to succeed, got ${ok.status}`);
  assert.deepEqual(await ok.json(), { access_token: "stub-access", token_type: "Bearer", expires_in: 3600 });
  const seen = exchanges.find((e) => e.flow === "code" && e.code === "the-code");
  assert.ok(seen, "the provider was handed the code from the body");
  assert.equal(seen.codeVerifier, "the-verifier", "and the verifier");
  assert.equal(seen.client, "known-client");

  // A body that arrived EMPTY (or was swallowed by a parser) would be the SDK's
  // "invalid_request"; reaching the grant switch is what proves the body survived.
  const bad = await postToken({ grant_type: "client_credentials", client_id: "known-client" });
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).error, "unsupported_grant_type",
    "the SDK read grant_type from the body our parser produced");

  // The same request shape with no body at all is the SDK's own invalid_request.
  const empty = await fetch(base + "/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" } });
  assert.equal(empty.status, 400);
  assert.equal((await empty.json()).error, "invalid_request");
});

test("integration: the SDK's per-address token limiter is off, so >50 requests from one address are not refused", async () => {
  const before = exchanges.length;
  const statuses = [];
  // 60 refresh grants from ONE address, each with its own client_id: over the
  // SDK's 50/15min default, and each well under our per-client cap of 60.
  for (let i = 0; i < 60; i++) {
    // eslint-disable-next-line no-await-in-loop -- one request at a time, 60 of them
    const r = await postToken({ grant_type: "refresh_token", refresh_token: `r-${i}`, client_id: `multi-${i}` });
    statuses.push(r.status);
  }
  assert.deepEqual([...new Set(statuses)], [200], `no refusal: saw ${JSON.stringify([...new Set(statuses)])}`);
  assert.equal(exchanges.length - before, 60, "every request reached the provider");
});