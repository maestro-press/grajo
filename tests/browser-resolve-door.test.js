/**
 * The walled browser's name-lookup door: `POST /api/addon-doors/browser/resolve`
 * (servers/gateway/routes/addon-doors.js), and the door-list entry that lets the
 * add-on relay carry it.
 *
 * Why it exists: a walled add-on has its own network namespace with only `lo`, so
 * its /etc/resolv.conf names a resolver that does not exist there and every
 * `dns.lookup` fails. The browser's private-address gate then refuses every named
 * site (fails closed). The door answers the lookup from the gateway, which does
 * have a resolver, and hands back the RAW answers: the add-on's gate stays the
 * judge of public vs private.
 *
 * The order is the container door's: relay mark, then this spawn's browser token
 * for exactly this method and path, then the request's shape, then the caps.
 *
 * Real requests from 127.0.78.1 (Linux routes every 127/8 to lo), so the mark is
 * proven by a real source address and not by a header; every dependency is
 * injected, so no real DNS query is ever made here.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { readFileSync } from "node:fs";
import express from "express";

import {
  BROWSER_CONTAINER_PATH,
  BROWSER_RESOLVE_PATH,
  RESOLVE_MAX_INFLIGHT,
  RESOLVE_TIMEOUT_MS,
  addressList,
  addonDoorsRouter,
  createDnsResolver,
  hostNameValue,
} from "../servers/gateway/routes/addon-doors.js";
import {
  ADDON_DOORS,
  clearAddonDoorToken,
  doorPredicateFor,
  mintAddonDoorToken,
  validateAddonDoorToken,
} from "../servers/shared/addon-doors.js";
import { ADDON_RELAY_SOURCE_V4 } from "../servers/shared/bot-doors.js";

const MARK = ADDON_RELAY_SOURCE_V4;
const LOOPBACK = "127.0.0.1";
const RESOLVE_PATH = "/api/addon-doors/browser/resolve";

/** One HTTP request, optionally from a chosen source address. */
function request(port, { method = "GET", path = "/", token = null, localAddress = MARK, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = http.request({
      host: "127.0.0.1",
      port,
      method,
      path,
      localAddress,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(payload ? { "content-type": "application/json", "content-length": payload.length } : {}),
      },
    }, (res) => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { data += chunk; });
      res.on("end", () => {
        let parsed = null;
        try { parsed = JSON.parse(data); } catch { parsed = null; }
        resolve({ status: res.statusCode, body: parsed, text: data });
      });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

/** Listen on an ephemeral loopback port; close tears down every open connection. */
async function listen(app) {
  const server = http.createServer(app);
  const conns = new Set();
  server.on("connection", (conn) => { conns.add(conn); conn.on("close", () => conns.delete(conn)); });
  const close = server.close.bind(server);
  server.close = (cb) => { for (const conn of conns) conn.destroy(); return close(cb); };
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, port: server.address().port };
}

/**
 * A gateway-shaped app over the add-on door routes, with an injected resolver.
 * `lookup` records every call; `lookupTimeoutMs` keeps a hung resolver cheap.
 */
async function doorApp(t, { lookup, lookupTimeoutMs = 50 } = {}) {
  const calls = [];
  const recorded = lookup === undefined ? null : lookup;
  const resolver = recorded === null
    ? async (host) => { calls.push({ host }); return [{ address: "93.184.216.34", family: 4 }]; }
    : async (host, options) => { calls.push({ host, options }); return recorded(host, options); };
  const app = express();
  app.use(addonDoorsRouter({ lookup: resolver, lookupTimeoutMs }));
  const { server, port } = await listen(app);
  t.after(() => new Promise((resolve) => server.close(() => resolve())));
  return { port, calls };
}

// --- the door list --------------------------------------------------------

test("browser's door set carries the resolve path beside the container path, and nothing else changed", () => {
  assert.deepEqual(ADDON_DOORS.browser, [
    { method: "POST", path: "/api/addon-doors/browser/container" },
    { method: "POST", path: "/api/addon-doors/browser/resolve" },
  ]);
  assert.equal(BROWSER_CONTAINER_PATH, "/api/addon-doors/browser/container");
  assert.equal(BROWSER_RESOLVE_PATH, RESOLVE_PATH);

  // The relay predicate the wall hands the relay: the new path passes, on POST only,
  // and the query is dropped before the door table is consulted.
  const browser = doorPredicateFor("browser");
  assert.equal(browser(RESOLVE_PATH, "POST"), true);
  assert.equal(browser(RESOLVE_PATH + "?host=example.com", "POST"), true);
  assert.equal(browser(RESOLVE_PATH, "GET"), false);
  assert.equal(browser(BROWSER_CONTAINER_PATH, "POST"), true);
  for (const path of [
    "/api/addon-doors/browser",
    "/api/addon-doors/browser/other",
    "/api/addon-doors/browser/resolve/x",
    "//api/addon-doors/browser/resolve",
    "/api/addon-doors/browser/res%6fve",
    "/api/kiosk/internal/announce",
    "/llm/v1/chat/completions",
  ]) {
    assert.equal(browser(path, "POST"), false, path);
  }

  // The rest of the table is untouched.
  assert.deepEqual(ADDON_DOORS.kiosk, [
    { method: "GET", path: "/api/kiosk/internal/displays" },
    { method: "POST", path: "/api/kiosk/internal/announce" },
    { method: "POST", path: "/api/kiosk/internal/show" },
  ]);
  assert.deepEqual(ADDON_DOORS.studio, [
    { method: "GET", path: "/api/studio/agent/songs", prefix: true },
    { method: "POST", path: "/api/studio/agent/songs", prefix: true },
  ]);
  assert.deepEqual(Object.keys(ADDON_DOORS).sort(), ["browser", "kiosk", "studio"]);

  // One token is scoped to its own add-on's set AND to the method: the browser
  // token opens the resolve door on POST, and on no other method.
  const token = mintAddonDoorToken("browser");
  assert.equal(validateAddonDoorToken(token, "browser", "POST", RESOLVE_PATH), true);
  assert.equal(validateAddonDoorToken(token, "browser", "GET", RESOLVE_PATH), false);
  assert.equal(validateAddonDoorToken(token, "kiosk", "POST", RESOLVE_PATH), false);
  clearAddonDoorToken("browser", token);
});

// --- the host field ------------------------------------------------------

test("a host must be a DNS name: no literal, no port, no scheme, no overlong label", () => {
  for (const good of ["example.com", "a-b.example.com", "sub.domain.example.test", "a".repeat(63) + ".example.com", "x"]) {
    assert.equal(hostNameValue(good), good, good);
  }
  const longest = Array.from({ length: 4 }, () => "a".repeat(62)).join(".");
  assert.equal(longest.length, 251);
  assert.equal(hostNameValue(longest), longest, "a 251-character name of four labels is a name");
  for (const bad of [
    "",
    "a".repeat(254),
    // literals are the gate's own to classify, so a lookup is never needed for one
    "10.0.0.1",
    "127.0.0.1",
    "::1",
    "[::1]",
    "fd00::1",
    // not a name's shape
    "example.com:8080",
    "http://example.com",
    "https://example.com/path",
    "example.com/path",
    "user@example.com",
    "exa mple.com",
    "example..com",
    ".example.com",
    "example.com.",
    "-example.com",
    "example-.com",
    "example.com/x",
    "example.com?x=1",
    "exam%70le.com",
    "a".repeat(64) + ".com",
    "ex\u0000ample.com",
  ]) {
    assert.equal(hostNameValue(bad), null, JSON.stringify(bad));
  }
  for (const notAString of [42, null, undefined, true, [], {}, ["example.com"]]) {
    assert.equal(hostNameValue(notAString), null, String(notAString));
  }
});

test("a resolver's answer becomes string addresses only: objects, junk and repeats are dropped", () => {
  assert.deepEqual(addressList([{ address: "93.184.216.34", family: 4 }, "2606:2800:220:1:248:1893:25c8:1946"]), [
    "93.184.216.34",
    "2606:2800:220:1:248:1893:25c8:1946",
  ]);
  assert.deepEqual(addressList([{ address: "1.2.3.4" }, { address: "1.2.3.4" }, "1.2.3.4"]), ["1.2.3.4"]);
  assert.deepEqual(addressList([null, undefined, 42, {}, { address: 42 }, "", { family: 4 }]), []);
  assert.deepEqual(addressList(null), []);
  assert.deepEqual(addressList("1.2.3.4"), []);
});

// --- the door: mark, token, request, caps --------------------------------

test("resolve door: only a marked socket", async (t) => {
  const { port, calls } = await doorApp(t);
  const token = mintAddonDoorToken("browser");
  const plain = await request(port, { method: "POST", path: RESOLVE_PATH, token, localAddress: LOOPBACK, body: { host: "example.com" } });
  assert.equal(plain.status, 403);
  assert.deepEqual(plain.body, { ok: false, error: "not an add-on door caller" });
  assert.equal(calls.length, 0, "no lookup from a non-marked socket");
});

test("resolve door: only this spawn's browser token, and only for this path", async (t) => {
  const { port, calls } = await doorApp(t);
  const browserToken = mintAddonDoorToken("browser");

  const wrong = await request(port, { method: "POST", path: RESOLVE_PATH, token: "nope", body: { host: "example.com" } });
  assert.equal(wrong.status, 401);
  assert.deepEqual(wrong.body, { ok: false, error: "unauthorized" });

  const none = await request(port, { method: "POST", path: RESOLVE_PATH, body: { host: "example.com" } });
  assert.equal(none.status, 401);

  // Another add-on's live token is worth nothing here.
  const kioskToken = mintAddonDoorToken("kiosk");
  const otherId = await request(port, { method: "POST", path: RESOLVE_PATH, token: kioskToken, body: { host: "example.com" } });
  assert.equal(otherId.status, 401);

  // A shape that is not a token at all.
  const hexish = await request(port, { method: "POST", path: RESOLVE_PATH, token: "a".repeat(64), body: { host: "example.com" } });
  assert.equal(hexish.status, 401);

  // The browser token opens this door on POST…
  const ok = await request(port, { method: "POST", path: RESOLVE_PATH, token: browserToken, body: { host: "example.com" } });
  assert.equal(ok.status, 200);
  assert.equal(calls.length, 1);

  // …and a cleared token opens nothing.
  clearAddonDoorToken("browser", browserToken);
  const cleared = await request(port, { method: "POST", path: RESOLVE_PATH, token: browserToken, body: { host: "example.com" } });
  assert.equal(cleared.status, 401);
  assert.equal(calls.length, 1, "the cleared token never reached the resolver");
});

test("resolve door: a host that is not a DNS name is 400, with no lookup", async (t) => {
  const { port, calls } = await doorApp(t);
  const token = mintAddonDoorToken("browser");
  for (const host of [
    "",
    "a".repeat(254),
    "10.0.0.1",
    "::1",
    "example.com:8080",
    "http://example.com",
    "exa mple.com",
    42,
    null,
    true,
    ["example.com"],
  ]) {
    const r = await request(port, { method: "POST", path: RESOLVE_PATH, token, body: { host } });
    assert.equal(r.status, 400, JSON.stringify(host));
    assert.deepEqual(r.body, { ok: false, error: "bad_request" });
  }
  // No host field at all, and a body that is not an object.
  for (const body of [{}, [], "example.com", null]) {
    const r = await request(port, { method: "POST", path: RESOLVE_PATH, token, body });
    assert.equal(r.status, 400, JSON.stringify(body));
  }
  assert.equal(calls.length, 0, "no lookup was ever made");
});

test("resolve door: every address the resolver answered comes back raw", async (t) => {
  const answers = [{ address: "93.184.216.34", family: 4 }, { address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 }];
  const { port, calls } = await doorApp(t, { lookup: async () => answers });
  const token = mintAddonDoorToken("browser");
  const r = await request(port, { method: "POST", path: RESOLVE_PATH, token, body: { host: "example.com" } });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { addresses: ["93.184.216.34", "2606:2800:220:1:248:1893:25c8:1946"] });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].host, "example.com");
  assert.deepEqual(calls[0].options, { all: true, verbatim: true }, "all answers, in resolver order");

  // A private answer is handed back unchanged: the gateway is NOT the judge here.
  const priv = await doorApp(t, { lookup: async () => [{ address: "10.1.2.3", family: 4 }] });
  const privToken = mintAddonDoorToken("browser");
  const privateAnswer = await request(priv.port, { method: "POST", path: RESOLVE_PATH, token: privToken, body: { host: "intranet.example.com" } });
  assert.equal(privateAnswer.status, 200);
  assert.deepEqual(privateAnswer.body, { addresses: ["10.1.2.3"] });
});

test("resolve door: a failed lookup is 200 with no addresses, and never resolver text", async (t) => {
  const secret = "getaddrinfo ENOTFOUND internal.resolver.sock 127.0.0.53";
  for (const lookup of [
    async () => { throw new Error(secret); },
    () => { throw new Error(secret); },
    async () => null,
    async () => [],
  ]) {
    const { port } = await doorApp(t, { lookup });
    const token = mintAddonDoorToken("browser");
    const r = await request(port, { method: "POST", path: RESOLVE_PATH, token, body: { host: "example.com" } });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { addresses: [] });
    assert.equal(r.text.includes(secret), false, "no resolver error text is echoed");
    assert.equal(/error|message|ENOTFOUND/i.test(r.text), false, r.text);
    clearAddonDoorToken("browser", token);
  }
});

test("resolve door: a resolver that never answers gives up, and the door answers with nothing", async (t) => {
  const { port, calls } = await doorApp(t, { lookup: () => new Promise(() => {}), lookupTimeoutMs: 25 });
  const token = mintAddonDoorToken("browser");
  const r = await request(port, { method: "POST", path: RESOLVE_PATH, token, body: { host: "example.com" } });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { addresses: [] });
  assert.equal(calls.length, 1);
});

test(`resolve door: ${RESOLVE_MAX_INFLIGHT} lookups in flight at once; one more is 429 busy and never reaches the resolver`, async (t) => {
  const calls = [];
  let release = null;
  const gate = new Promise((resolve) => { release = resolve; });
  const lookup = async (host) => { calls.push(host); await gate; return [{ address: "93.184.216.34", family: 4 }]; };
  const { port } = await doorApp(t, { lookup });
  const token = mintAddonDoorToken("browser");

  const inFlight = [];
  for (let i = 0; i < RESOLVE_MAX_INFLIGHT; i++) {
    inFlight.push(request(port, { method: "POST", path: RESOLVE_PATH, token, body: { host: `host${i}.example.com` } }));
  }
  for (let i = 0; i < 400 && calls.length < RESOLVE_MAX_INFLIGHT; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(calls.length, RESOLVE_MAX_INFLIGHT, "every permitted lookup is in flight");

  const over = await request(port, { method: "POST", path: RESOLVE_PATH, token, body: { host: "example.org" } });
  assert.equal(over.status, 429);
  assert.deepEqual(over.body, { ok: false, error: "busy" });
  assert.equal(calls.length, RESOLVE_MAX_INFLIGHT, "the busy request never reached the resolver");

  release();
  for (const r of await Promise.all(inFlight)) assert.equal(r.status, 200);

  // Once nothing is in flight the door answers again.
  const after = await request(port, { method: "POST", path: RESOLVE_PATH, token, body: { host: "example.net" } });
  assert.equal(after.status, 200);
  assert.deepEqual(after.body, { addresses: ["93.184.216.34"] });
  assert.equal(calls.length, RESOLVE_MAX_INFLIGHT + 1);
});

// --- the slot is the resolver's, not the answer's -------------------------
// A `dns.lookup` is getaddrinfo on a libuv threadpool thread, and the pool has
// four threads. Answering `[]` at a timeout while the thread stays busy is how a
// name whose nameserver never answers takes the gateway's whole pool (every async
// fs, zlib and crypto call queues behind it). So the door keeps the slot until the
// UNDERLYING resolution settles, and its own default resolver never touches
// getaddrinfo at all.

test("resolve door: the caps are two lookups in flight and a three-second backstop", () => {
  assert.equal(RESOLVE_MAX_INFLIGHT, 2, "the pool is small: the door may hold two resolvers at most");
  assert.equal(RESOLVE_TIMEOUT_MS, 3_000, "the answer's backstop, well inside a 2 s c-ares query");
});

test("resolve door: a lookup that never settles holds its slot until the resolver settles, not until the timeout", async (t) => {
  const pending = [];
  let open = false;
  const lookup = (host, options) => {
    if (open) return Promise.resolve([{ address: "93.184.216.34", family: 4 }]);
    return new Promise((resolve, reject) => { pending.push({ host, options, resolve, reject }); });
  };
  const { port } = await doorApp(t, { lookup, lookupTimeoutMs: 25 });
  const token = mintAddonDoorToken("browser");
  const ask = (host) => request(port, { method: "POST", path: RESOLVE_PATH, token, body: { host } });

  const [first, second] = await Promise.all([ask("one.example.com"), ask("two.example.com")]);
  assert.equal(first.status, 200);
  assert.deepEqual(first.body, { addresses: [] }, "the door still answers at its own timeout");
  assert.equal(second.status, 200);
  assert.deepEqual(second.body, { addresses: [] });
  assert.equal(pending.length, 2, "both lookups reached the resolver");

  // Both underlying resolutions are still unsettled: both slots stay taken, even
  // though the door already answered both callers.
  const over = await ask("three.example.com");
  assert.equal(over.status, 429, "the slots are still held by the unsettled resolver");
  assert.deepEqual(over.body, { ok: false, error: "busy" });
  assert.equal(pending.length, 2, "the busy request never reached the resolver");

  // The resolver settles on its own: only now is a slot free.
  open = true;
  pending[0].resolve([{ address: "93.184.216.34", family: 4 }]);
  pending[1].reject(new Error("settled late"));
  let after = null;
  for (let i = 0; i < 200; i++) {
    after = await ask("four.example.com");
    if (after.status === 200) break;
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.equal(after.status, 200, "a settled resolver frees the slot");
  assert.deepEqual(after.body, { addresses: ["93.184.216.34"] });
  clearAddonDoorToken("browser", token);
});

// --- the default resolver: c-ares, both families, never getaddrinfo -------

/** A `Resolver` stand-in: both families answer (or fail) as told, recording calls. */
function fakeResolverClass(plan, seen = { built: [], calls: [] }) {
  return class FakeResolver {
    constructor(options) { seen.built.push(options); }
    resolve4(host) {
      seen.calls.push({ family: 4, host });
      if (plan.v4 === "fail") return Promise.reject(new Error("getaddrinfo ENOTFOUND resolver.invalid"));
      return Promise.resolve(plan.v4);
    }

    resolve6(host) {
      seen.calls.push({ family: 6, host });
      if (plan.v6 === "fail") return Promise.reject(new Error("getaddrinfo ENOTFOUND resolver.invalid"));
      return Promise.resolve(plan.v6);
    }

    cancel() { seen.calls.push({ cancel: true }); }
  };
}

test("the door's default resolver asks c-ares for both families at once, and binds each query", async () => {
  assert.equal(typeof createDnsResolver, "function");
  const seen = { built: [], calls: [] };
  const resolver = createDnsResolver({
    Resolver: fakeResolverClass({
      v4: ["93.184.216.34", "93.184.216.35", "93.184.216.34"],
      v6: ["2606:2800:220:1:248:1893:25c8:1946"],
    }, seen),
  });

  const answered = resolver("example.com", { all: true, verbatim: true });
  assert.deepEqual(seen.calls.map((c) => c.family), [4, 6], "both families are asked at once, never one after the other");
  assert.deepEqual(await answered, [
    "93.184.216.34",
    "93.184.216.35",
    "2606:2800:220:1:248:1893:25c8:1946",
  ], "the union of the families, deduped");
  assert.equal(seen.built.length, 1);
  assert.deepEqual(seen.built[0], { timeout: 2_000, tries: 1 }, "a c-ares timeout and one try: bounded without the pool");
  assert.equal(seen.calls.some((c) => c.cancel === true), true, "the channel is released when the query is done");
});

test("the door's default answer does not depend on the order the families settle in, and is capped", async () => {
  const seen = { built: [], calls: [] };
  class SlowThenFast {
    resolve4() { return new Promise((r) => setTimeout(() => r(["1.1.1.1"]), 5)); }
    resolve6() { return Promise.resolve(["2606:2800:220:1:248:1893:25c8:1946"]); }
  }
  assert.deepEqual(await createDnsResolver({ Resolver: SlowThenFast })("example.com"), [
    "1.1.1.1",
    "2606:2800:220:1:248:1893:25c8:1946",
  ]);

  const many = createDnsResolver({
    Resolver: fakeResolverClass({
      v4: Array.from({ length: 20 }, (_, i) => `10.0.${i}.1`),
      v6: Array.from({ length: 20 }, (_, i) => `fd00::${i + 1}`),
    }, seen),
  });
  const capped = await many("example.com");
  assert.equal(capped.length, 32, "a resolver's answers never exceed the cap");
  assert.equal(new Set(capped).size, capped.length, "no address appears twice");
});

test("the door's default resolver: a family that fails is just no answers for that family", async (t) => {
  const cases = [
    { plan: { v4: "fail", v6: ["2606:2800:220:1:248:1893:25c8:1946"] }, want: ["2606:2800:220:1:248:1893:25c8:1946"] },
    { plan: { v4: ["93.184.216.34"], v6: "fail" }, want: ["93.184.216.34"] },
    { plan: { v4: "fail", v6: "fail" }, want: [] },
    { plan: { v4: [], v6: [] }, want: [] },
  ];
  for (const { plan, want } of cases) {
    const resolver = createDnsResolver({ Resolver: fakeResolverClass(plan) });
    assert.deepEqual(await resolver("example.com"), want, JSON.stringify(plan));
  }

  // Through the door as well: the v6 answers are what the browser is handed.
  const v6Only = createDnsResolver({ Resolver: fakeResolverClass({ v4: "fail", v6: ["2606:2800:220:1:248:1893:25c8:1946"] }) });
  const { port } = await doorApp(t, { lookup: v6Only });
  const token = mintAddonDoorToken("browser");
  const r = await request(port, { method: "POST", path: RESOLVE_PATH, token, body: { host: "example.com" } });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { addresses: ["2606:2800:220:1:248:1893:25c8:1946"] });
  clearAddonDoorToken("browser", token);

  // Both families failing is an empty answer, never resolver text.
  const none = createDnsResolver({ Resolver: fakeResolverClass({ v4: "fail", v6: "fail" }) });
  const both = await doorApp(t, { lookup: none });
  const bothToken = mintAddonDoorToken("browser");
  const empty = await request(both.port, { method: "POST", path: RESOLVE_PATH, token: bothToken, body: { host: "example.com" } });
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.body, { addresses: [] });
  assert.equal(/ENOTFOUND|resolver\.invalid/.test(empty.text), false, "no resolver text is echoed");
  clearAddonDoorToken("browser", bothToken);
});

test("the door's default resolver is never getaddrinfo: the route module calls no dns lookup", () => {
  const source = readFileSync(new URL("../servers/gateway/routes/addon-doors.js", import.meta.url), "utf8");
  assert.equal(/dnsPromises\s*\.\s*lookup/.test(source), false, "dns.promises.lookup is getaddrinfo on the libuv pool");
  assert.equal(/\bdns\s*\.\s*promises\s*\.\s*lookup\b/.test(source), false);
  assert.match(source, /dnsPromises\s*\.\s*Resolver/, "the default is a c-ares Resolver");
});