/**
 * The relayed door page fetch (servers/gateway/door-page-fetch.js) behind CROW_BOT_DOOR_FETCH: a
 * contained bot's page fetch on the projects door runs gateway-side under the bot's own egress relay
 * rules, every hop. No real network: an injected resolver and an injected one-hop transport; the
 * real fetch-page guard (guarded lookup, redirects, size/time) runs around them.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { isIP } from "node:net";
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmScratch } from "./helpers/safe-rm.js";

// A scratch crow.db and CROW_HOME, set before any server module is imported.
const REPO = new URL("..", import.meta.url).pathname;
const root = mkdtempSync(join(tmpdir(), "door-page-fetch-"));
const CROW_HOME = join(root, "crow");
const DATA = join(root, "data");
mkdirSync(CROW_HOME, { recursive: true });
mkdirSync(DATA, { recursive: true });
process.env.HOME = join(root, "home");
process.env.CROW_HOME = CROW_HOME;
process.env.CROW_DATA_DIR = DATA;
delete process.env.CROW_DB_PATH;
delete process.env.CROW_BOT_DOOR_FETCH;
process.env.CROW_TASKS_DB_PATH = join(DATA, "tasks.db");
process.env.CROW_DISABLE_INSTANCE_SYNC = "1";
const DB_FILE = join(DATA, "crow.db");

const {
  createRelayedDoorFetch, createDoorFetchLimiter, createLocalTableCache, doorFetchAddressAllowed, NO_EGRESS_REASON,
} = await import("../servers/gateway/door-page-fetch.js");
const { createProjectsBotServer, coreBotDoorCaller, coreBotDoorMountAuth } = await import("../servers/gateway/core-bot-doors.js");
const { doorFetchFlagOn } = await import("../servers/shared/door-fetch-flag.js");
const { setInterfaceTableForTests } = await import("../servers/shared/ip-classify.js");
const egressMod = await import("../scripts/pi-bots/pi_egress.mjs");

const PUB = "93.184.216.34";          // a public address, as tests/pi-egress.test.js uses
const OWN_KERNEL = "93.184.216.99";   // "this host" per the kernel local table seam
const OWN_IFACE = "93.184.216.77";    // "this host" per the interface table
const OWN_V6 = "2600:1:2:3::5";       // an own global IPv6 address: its /64 is this host's network
const LOCAL = { v4: ["127.0.0.1", OWN_KERNEL], v6: ["::1", OWN_V6], onLink4: [], onLink6: [], v4Failed: false, v6Failed: false };

setInterfaceTableForTests(() => ({ eth0: [{ address: OWN_IFACE, netmask: "255.255.255.255", family: "IPv4", cidr: `${OWN_IFACE}/32` }] }));
after(() => { setInterfaceTableForTests(null); rmScratch(root); });

const NAMES = {
  "pub.test": PUB,
  "intranet.test": "10.1.2.3",
  "self.test": OWN_KERNEL,
  "iface.test": OWN_IFACE,
  "tailnet.test": "100.64.20.5",
  "allowed.example.test": PUB,
  "pub.test.": PUB,
  "bad_name.test": PUB, // resolves fine; only the relay's host shape refuses it
};
const MULTI = { "rebind.test": [PUB, "10.1.2.3"] };

function makeLookup() {
  const calls = [];
  const lookup = (hostname, options, cb) => {
    if (typeof options === "function") { cb = options; options = {}; }
    calls.push(hostname);
    const list = MULTI[hostname] || (NAMES[hostname] ? [NAMES[hostname]] : null);
    if (!list) return cb(Object.assign(new Error("not found"), { code: "ENOTFOUND" }));
    const entries = list.map((address) => ({ address, family: isIP(address) }));
    return options && options.all ? cb(null, entries) : cb(null, entries[0].address, entries[0].family);
  };
  lookup.calls = calls;
  return lookup;
}

/**
 * A one-hop transport over a route table keyed by href. A name goes through the GUARDED lookup it is
 * handed (as a socket would); an IP literal does not (Node never looks one up). Records every hop.
 */
function makeRequest(routes) {
  const hops = [];
  const request = (url, { lookup }) => new Promise((resolve, reject) => {
    const send = (address) => {
      hops.push({ href: url.href, address });
      const r = routes[url.href] || { status: 200, type: "text/plain", body: "hello from " + url.hostname };
      const res = Readable.from([Buffer.from(r.body || "")]);
      res.statusCode = r.status;
      res.headers = { "content-type": r.type || "text/plain", ...(r.location ? { location: r.location } : {}) };
      resolve(res);
    };
    const host = url.hostname.replace(/^\[|\]$/g, "");
    if (isIP(host)) return send(host);
    lookup(host, {}, (err, address) => (err ? reject(err) : send(address)));
  });
  request.hops = hops;
  return request;
}

function seam({ routes = {}, egressAllow = null, limiter = createDoorFetchLimiter({ max: 1000 }), env = {} } = {}) {
  const lookup = makeLookup();
  const request = makeRequest(routes);
  const fetch = createRelayedDoorFetch({ botId: "bot-a", egressAllow, env, limiter, lookup, request, egress: { local: LOCAL } });
  return { fetch, lookup, request };
}

const REFUSED_TARGETS = [
  ["loopback v4", "127.0.0.1"],
  ["loopback v6", "[::1]"],
  ["10/8", "10.1.2.3"],
  ["192.168/16", "192.168.1.20"],
  ["172.16/12", "172.20.0.1"],
  ["100.64/10 (tailnet)", "100.64.20.5"],
  ["metadata", "169.254.169.254"],
  ["link-local v6", "[fe80::1]"],
  ["ULA fc00::/7", "[fd00::1]"],
  ["v4-mapped loopback", "[::ffff:127.0.0.1]"],
  ["NAT64 metadata", "[64:ff9b::a9fe:a9fe]"],
  ["own address (kernel table)", OWN_KERNEL],
  ["own address (interface table)", OWN_IFACE],
  ["name resolving to a private address", "intranet.test"],
  ["name resolving to the tailnet", "tailnet.test"],
  ["name resolving to this host", "self.test"],
  ["rebinding answer (public + private)", "rebind.test"],
  ["decimal IPv4 loopback", "2130706433"],
  ["6to4 wrapping a private address", "[2002:a01:203::1]"],
  ["Teredo wrapping a private client address", "[2001:0:4136:e378:8000:63bf:f5fe:fdfc]"],
  ["an address in this host's own global /64", "[2600:1:2:3::99]"],
];

/* ------------------------------------------------------------------- flag and seams */

test("the flag is off unless explicitly on", () => {
  assert.equal(doorFetchFlagOn({}), false);
  assert.equal(doorFetchFlagOn({ CROW_BOT_DOOR_FETCH: "0" }), false);
  assert.equal(doorFetchFlagOn({ CROW_BOT_DOOR_FETCH: "1" }), true);
  assert.equal(doorFetchFlagOn({ CROW_BOT_DOOR_FETCH: " Yes " }), true);
});

const VERIFIED_ANY = async () => ({ ok: true, def: { core_doors: true }, row: { enabled: 1 } });
const NO_DB = () => ({ close() {} });

function built(caller, extra = {}) {
  let seen = null;
  const spy = (_p, opts) => { seen = opts; return {}; };
  const mine = async () => ({ ok: true, mine: true });
  createProjectsBotServer({ caller: { doorScope: "projects-bot", botId: "bot-a", ...caller }, createServer: spy, fetchPage: mine, webSearch: mine, createDb: NO_DB, readDef: VERIFIED_ANY, ...extra });
  return { seen, mine };
}

test("flag off: a relayed session's page fetch is refused as today", async () => {
  const { seen, mine } = built({ relayed: true }, { env: {} });
  assert.notEqual(seen.fetchPage, mine);
  const r = await seen.fetchPage(`https://pub.test/`);
  assert.equal(r.ok, false);
  assert.equal(r.reason, NO_EGRESS_REASON);
  assert.equal((await seen.webSearch({ query: "x" })).ok, false);
});

test("flag on + relayed: a public host is fetched through the door seam; web search stays refused", async () => {
  const lookup = makeLookup();
  const request = makeRequest({});
  const { seen, mine } = built({ relayed: true }, {
    env: { CROW_BOT_DOOR_FETCH: "1" },
    doorFetch: { lookup, request, egress: { local: LOCAL }, limiter: createDoorFetchLimiter({ max: 1000 }) },
  });
  assert.notEqual(seen.fetchPage, mine);
  const r = await seen.fetchPage("https://pub.test/page");
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.final_url, "https://pub.test/page");
  assert.match(r.text, /hello from pub\.test/);
  assert.deepEqual(request.hops, [{ href: "https://pub.test/page", address: PUB }]);
  assert.notEqual(seen.webSearch, mine);
  assert.equal((await seen.webSearch({ query: "x" })).ok, false);
});

test("flag on: a host-tier (not relayed) session is unchanged", () => {
  const { seen, mine } = built({ relayed: false }, { env: { CROW_BOT_DOOR_FETCH: "1" } });
  assert.equal(seen.fetchPage, mine);
  assert.equal(seen.webSearch, mine);
});

test("the door caller carries the verified egress list", () => {
  const ctx = coreBotDoorCaller("projects")({ auth: { extra: { tokenScope: "projects-bot", botId: "bot-a", egressAllow: ["a.test"] } } });
  assert.deepEqual(ctx.egressAllow, ["a.test"]);
});

/* ------------------------------------------------------------------- address classes */

for (const [label, host] of REFUSED_TARGETS) {
  test(`refused at the first hop: ${label}`, async () => {
    const { fetch, request } = seam();
    const r = await fetch(`https://${host}/`);
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.equal(request.hops.length, 0, "nothing was sent");
  });

  test(`refused as a redirect target: ${label}`, async () => {
    const { fetch, request } = seam({ routes: { "https://pub.test/go": { status: 302, location: `https://${host}/x` } } });
    const r = await fetch("https://pub.test/go");
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.deepEqual(request.hops.map((h) => h.href), ["https://pub.test/go"], "only the first hop was sent");
  });
}

test("the relay's classifier closes ranges fetch-page alone calls public", () => {
  // A cloud metadata host, a reserved /24 and an ISATAP wrapper around a private IPv4.
  for (const a of ["168.63.129.16", "192.175.48.1", "2600::5efe:a01:203"]) {
    assert.equal(doorFetchAddressAllowed(a, { local: LOCAL }), false, a);
  }
  assert.equal(doorFetchAddressAllowed(PUB, { local: LOCAL }), true);
  // An operator deny list entry is refused; an unreadable entry refuses everything.
  assert.equal(doorFetchAddressAllowed(PUB, { local: LOCAL, denyNets: ["93.184.216.0/24"] }), false);
  assert.equal(doorFetchAddressAllowed(PUB, { local: LOCAL, denyNets: ["nonsense"] }), false);
  // An own-host view that cannot be read refuses everything.
  assert.equal(doorFetchAddressAllowed(PUB, { local: { v4: [], v6: [], v4Failed: true, v6Failed: true } }), false);
});

test("the operator deny list in the env reaches the door fetch", async () => {
  const lookup = makeLookup();
  const request = makeRequest({});
  const fetch = createRelayedDoorFetch({ botId: "bot-a", env: { CROW_PI_EGRESS_DENY_NETS: "93.184.216.0/24" }, limiter: createDoorFetchLimiter(), lookup, request, egress: { local: LOCAL } });
  const r = await fetch("https://pub.test/");
  assert.equal(r.ok, false);
  assert.equal(request.hops.length, 0);
});

/* ------------------------------------------------------------------- scheme, port, list */

test("only https on the relay's port: http, another port, at the first hop and as a redirect", async () => {
  for (const url of ["http://pub.test/", "https://pub.test:8443/", "http://pub.test:443/", "ftp://pub.test/"]) {
    const { fetch, request } = seam();
    const r = await fetch(url);
    assert.equal(r.ok, false, url);
    assert.equal(request.hops.length, 0, url);
  }
  for (const location of ["http://pub.test/x", "https://pub.test:8443/x"]) {
    const { fetch, request } = seam({ routes: { "https://pub.test/go": { status: 301, location } } });
    const r = await fetch("https://pub.test/go");
    assert.equal(r.ok, false, location);
    assert.equal(request.hops.length, 1, location);
  }
  // An explicit :443 is the relay's port.
  const { fetch } = seam();
  assert.equal((await fetch("https://pub.test:443/")).ok, true);
});

test("the bot's egress list narrows every hop, as its relay does", async () => {
  const list = ["*.example.test"];
  const ok = seam({ egressAllow: list });
  assert.equal((await ok.fetch("https://allowed.example.test/")).ok, true);
  const off = seam({ egressAllow: list });
  assert.equal((await off.fetch("https://pub.test/")).ok, false);
  assert.equal(off.request.hops.length, 0);
  const hop = seam({ egressAllow: list, routes: { "https://allowed.example.test/go": { status: 302, location: "https://pub.test/" } } });
  assert.equal((await hop.fetch("https://allowed.example.test/go")).ok, false);
  assert.equal(hop.request.hops.length, 1);
});

test("a public redirect target is followed", async () => {
  const { fetch, request } = seam({ routes: { "https://pub.test/go": { status: 302, location: "https://allowed.example.test/end" } } });
  const r = await fetch("https://pub.test/go");
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.final_url, "https://allowed.example.test/end");
  assert.equal(request.hops.length, 2);
});

/* ------------------------------------------------------------------- rate cap */

test("the per-bot rate cap refuses over the cap with the existing refusal, per bot, per window", async () => {
  let t = 1_000_000;
  const limiter = createDoorFetchLimiter({ max: 3, windowMs: 600_000, now: () => t });
  const mk = (botId) => createRelayedDoorFetch({ botId, env: {}, limiter, lookup: makeLookup(), request: makeRequest({}), egress: { local: LOCAL } });
  const a = mk("bot-a");
  const b = mk("bot-b");
  for (let i = 0; i < 3; i++) assert.equal((await a("https://pub.test/")).ok, true, `call ${i}`);
  const over = await a("https://pub.test/");
  assert.equal(over.ok, false);
  assert.equal(over.reason, NO_EGRESS_REASON);
  assert.equal(over.fetch_status, "failed");
  assert.equal((await b("https://pub.test/")).ok, true, "another bot has its own cap");
  t += 600_001;
  assert.equal((await a("https://pub.test/")).ok, true, "the window slides");
});

test("the default cap is 30 per 10 minutes", async () => {
  const limiter = createDoorFetchLimiter({ now: () => 5 });
  for (let i = 0; i < 30; i++) assert.equal(limiter.take("bot-a"), true);
  assert.equal(limiter.take("bot-a"), false);
});

/* ------------------------------------------------------------------- URL shapes */

test("URL credentials are refused with zero hops; a trailing dot is judged as the relay normalizes it", async () => {
  const cred = seam();
  assert.equal((await cred.fetch("https://user@pub.test/")).ok, false);
  assert.equal((await cred.fetch("https://user:pw@pub.test/")).ok, false);
  assert.equal(cred.request.hops.length, 0);

  const notListed = seam({ egressAllow: ["*.example.test"] });
  assert.equal((await notListed.fetch("https://pub.test./")).ok, false);
  assert.equal(notListed.request.hops.length, 0);

  const listed = seam({ egressAllow: ["pub.test"] });
  assert.equal((await listed.fetch("https://pub.test./")).ok, true, "the relay drops one trailing dot before its list");
});

test("a host shape the relay's HOSTNAME_RE refuses is refused", async () => {
  const { fetch, request } = seam();
  assert.equal((await fetch("https://bad_name.test/")).ok, false);
  assert.equal(request.hops.length, 0);
  assert.equal(egressMod.relayConnectHost("bad_name.test"), null);
  assert.equal(egressMod.relayConnectHost("Pub.Test."), "pub.test");
});

/* ------------------------------------------------------------------- in-flight cap */

test("at most 3 fetches per bot in flight; the 4th gets the existing refusal at once", { timeout: 5000 }, async () => {
  const gates = [];
  const lookup = makeLookup();
  const inner = makeRequest({});
  const request = (url, o) => new Promise((resolve) => gates.push(() => resolve(inner(url, o))));
  const limiter = createDoorFetchLimiter({ max: 1000 });
  const mk = (botId) => createRelayedDoorFetch({ botId, env: {}, limiter, lookup, request, egress: { local: LOCAL } });
  const a = mk("bot-a");
  const running = [a("https://pub.test/1"), a("https://pub.test/2"), a("https://pub.test/3")];
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(gates.length, 3);
  const fourth = await a("https://pub.test/4");
  assert.equal(fourth.ok, false);
  assert.equal(fourth.reason, NO_EGRESS_REASON);
  const other = mk("bot-b")("https://pub.test/b");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(gates.length, 4, "another bot has its own in-flight cap");
  for (const g of gates) g();
  for (const r of await Promise.all([...running, other])) assert.equal(r.ok, true);
  assert.equal((await (async () => { const p = a("https://pub.test/5"); await new Promise((r) => setTimeout(r, 20)); gates.at(-1)(); return p; })()).ok, true, "a slot frees when a fetch ends");
});

/* ------------------------------------------------------------------- own-host view, no blocking */

test("the door fetch never takes the relay's sync kernel read", async () => {
  egressMod._resetLocalTableCacheForTest();
  let syncReads = 0;
  egressMod._setLocalTableReaderForTest(() => { syncReads++; return LOCAL; });
  try {
    const localTable = createLocalTableCache({ read: async () => LOCAL });
    const fetch = createRelayedDoorFetch({ botId: "bot-a", env: {}, limiter: createDoorFetchLimiter(), localTable, lookup: makeLookup(), request: makeRequest({}) });
    assert.equal((await fetch("https://pub.test/")).ok, true);
    assert.equal((await fetch("https://self.test/")).ok, false, "the async table's own address is refused");
    assert.equal(syncReads, 0);
  } finally {
    egressMod._setLocalTableReaderForTest(null);
    egressMod._resetLocalTableCacheForTest();
  }
});

test("a failing own-host reader refuses every address, without blocking", async () => {
  for (const read of [async () => { throw new Error("ip failed"); }, async () => "garbage", () => new Promise(() => {})]) {
    const localTable = createLocalTableCache({ read, deadlineMs: 50 });
    const request = makeRequest({});
    const fetch = createRelayedDoorFetch({ botId: "bot-a", env: {}, limiter: createDoorFetchLimiter(), localTable, lookup: makeLookup(), request });
    const r = await fetch("https://pub.test/");
    assert.equal(r.ok, false);
    assert.equal(request.hops.length, 0);
  }
  // The never-settling reader: the event loop kept turning while the fetch waited on it.
  const localTable = createLocalTableCache({ read: () => new Promise(() => {}), deadlineMs: 100 });
  const fetch = createRelayedDoorFetch({ botId: "bot-a", env: {}, limiter: createDoorFetchLimiter(), localTable, lookup: makeLookup(), request: makeRequest({}) });
  let ticks = 0;
  const timer = setInterval(() => { ticks++; }, 5);
  const r = await fetch("https://pub.test/");
  clearInterval(timer);
  assert.equal(r.ok, false);
  assert.ok(ticks >= 5, `the event loop ran during the wait (${ticks} ticks)`);
});

test("the default kernel-read path failing (no ip(8), no procfs) is an unreadable view that refuses", async () => {
  const fail = async () => { throw Object.assign(new Error("nope"), { code: "EACCES" }); };
  const table = await egressMod.readLocalTableAsync({ runAsync: fail, readFileAsync: fail });
  assert.equal(table.v4Failed, true);
  assert.equal(doorFetchAddressAllowed(PUB, { local: table }), false);
  const localTable = createLocalTableCache({ read: () => egressMod.readLocalTableAsync({ runAsync: fail, readFileAsync: fail }) });
  const request = makeRequest({});
  const fetch = createRelayedDoorFetch({ botId: "bot-a", env: {}, limiter: createDoorFetchLimiter(), localTable, lookup: makeLookup(), request });
  assert.equal((await fetch("https://pub.test/")).ok, false);
  assert.equal(request.hops.length, 0);
});

test("the async kernel read gives the sync read's exact result", async () => {
  const rows = { "route show table local": [{ dst: "127.0.0.1" }, { dst: OWN_KERNEL }], "-6 route show table local": [{ dst: "::1" }],
    "route show table main": [{ dst: "192.0.2.0/24", dev: "eth0" }], "-6 route show table main": [] };
  const run = (args) => { const v = rows[args.join(" ")]; if (!v) throw new Error("no"); return v; };
  const readFile = () => { throw Object.assign(new Error("no"), { code: "ENOENT" }); };
  const sync = egressMod.readLocalTable({ run, readFile });
  const asyncT = await egressMod.readLocalTableAsync({ runAsync: async (a) => run(a), readFileAsync: async (p) => readFile(p) });
  assert.deepEqual(asyncT, sync);
});

/* ------------------------------------------------------------------- env proxy */

test("with NODE_USE_ENV_PROXY and HTTP(S)_PROXY set, fetch-page's agent:false requests never reach the proxy", async () => {
  const hits = [];
  const proxy = http.createServer((req, res) => { hits.push(req.method + " " + req.url); res.end("proxied"); });
  proxy.on("connect", (req, sock) => { hits.push("CONNECT " + req.url); sock.end("HTTP/1.1 502 Bad Gateway\r\n\r\n"); });
  const target = http.createServer((_req, res) => { res.setHeader("content-type", "text/plain"); res.end("direct"); });
  await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
  await new Promise((r) => target.listen(0, "127.0.0.1", r));
  try {
    const fetchPageUrl = new URL("../servers/shared/fetch-page.js", import.meta.url).href;
    const tp = target.address().port;
    const child = `
      import { guardedRequest } from ${JSON.stringify(fetchPageUrl)};
      const lookup = (h, o, cb) => { if (typeof o === "function") { cb = o; o = {}; } o.all ? cb(null, [{ address: "127.0.0.1", family: 4 }]) : cb(null, "127.0.0.1", 4); };
      const out = {};
      try { const r = await guardedRequest("http://target.test:${tp}/a", { lookup, isAllowedAddress: () => true, timeoutMs: 5000 }); out.http = r.buffer.toString(); } catch (e) { out.http = "err " + e.code; }
      try { await guardedRequest("https://target.test:${tp}/b", { lookup, isAllowedAddress: () => true, timeoutMs: 5000 }); out.https = "ok"; } catch (e) { out.https = "err " + e.code; }
      console.log(JSON.stringify(out));`;
    const proxyUrl = `http://127.0.0.1:${proxy.address().port}`;
    const env = { ...process.env, NODE_USE_ENV_PROXY: "1", HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl, http_proxy: proxyUrl, https_proxy: proxyUrl, NO_PROXY: "", no_proxy: "" };
    const stdout = await new Promise((resolve, reject) => execFile(process.execPath, ["--input-type=module", "-e", child], { env, encoding: "utf8", timeout: 20000 },
      (err, out, errOut) => (err ? reject(Object.assign(err, { errOut })) : resolve(out))));
    const out = JSON.parse(stdout.trim().split("\n").pop());
    assert.equal(out.http, "direct", "plain http went straight to the target");
    assert.notEqual(out.https, "ok");
    assert.deepEqual(hits, [], "the env proxy saw nothing");
  } finally {
    proxy.close();
    target.close();
  }
});

/* ------------------------------------------------------------------- the verified egress list */

const DOOR_BOT = "door-fetch-bot";
let M = null;
let db = null;

before(async () => {
  execFileSync(process.execPath, ["scripts/init-db.js"], { env: { ...process.env }, stdio: "pipe", cwd: REPO, timeout: 120_000 });
  M = {
    db: await import("../servers/db.js"),
    store: await import("../servers/shared/bot-def-store.js"),
    mac: await import("../servers/shared/bot-def-mac.js"),
    tokenMac: await import("../servers/shared/token-mac.js"),
    settings: await import("../servers/gateway/dashboard/settings/registry.js"),
  };
  db = M.db.createDbClient(DB_FILE);
  const res = await M.store.writeBotDef(db, { bot_id: DOOR_BOT, display_name: DOOR_BOT, definition: DOOR_DEF(["*.example.test"]), enabled: 1, project_id: null, mode: "insert" });
  assert.equal(res.rowsAffected, 1);
  await M.tokenMac.markConverted(M.mac.BOT_DEF_FAMILY, { writeSetting: (k, v, o) => M.settings.writeSetting(db, k, v, o) });
  assert.equal((await M.store.readVerifiedBotDef(db, DOOR_BOT)).ok, true);
});
after(() => { try { db?.close(); } catch { /* closed */ } });

function DOOR_DEF(egress) {
  return { system_prompt: "you help", models: { default: "provider/model-a" }, tools: { crow_mcp: ["crow-projects"] }, core_doors: true, permission_policy: { egress } };
}

test("the egress list arrives through the real coreBotDoorMountAuth from a sealed definition", async () => {
  const guard = coreBotDoorMountAuth("projects", { createDb: () => M.db.createDbClient(DB_FILE), validateToken: async () => true, verifyActor: () => true });
  const req = { headers: { authorization: "Bearer t", "x-crow-actor-kind": "projects", "x-crow-actor-id": DOOR_BOT, "x-crow-actor-sig": "s" }, socket: {}, query: {} };
  let status = null;
  const res = { status(n) { status = n; return { json() {} }; } };
  let nexted = false;
  await guard(req, res, () => { nexted = true; });
  assert.equal(status, null);
  assert.equal(nexted, true);
  assert.deepEqual(req.auth.extra.egressAllow, ["*.example.test"]);
  assert.deepEqual(coreBotDoorCaller("projects")(req).egressAllow, ["*.example.test"]);
});

test("the door fetch re-reads the verified egress list per call; caller-supplied fields are ignored", async () => {
  let seen = null;
  const spy = (_p, opts) => { seen = opts; return {}; };
  const request = makeRequest({});
  const callerRequest = makeRequest({});
  createProjectsBotServer({
    // A caller context that tries to widen the list or bring its own seams: none of it is read.
    caller: { doorScope: "projects-bot", botId: DOOR_BOT, relayed: true, egressAllow: null, doorFetch: { request: callerRequest, egress: { local: LOCAL } }, fetchPage: async () => ({ ok: true }) },
    env: { CROW_BOT_DOOR_FETCH: "1" }, dbPath: DB_FILE, createServer: spy,
    doorFetch: { lookup: makeLookup(), request, egress: { local: LOCAL }, limiter: createDoorFetchLimiter({ max: 1000 }), botId: "someone-else", egressAllow: null },
  });
  assert.equal((await seen.fetchPage("https://allowed.example.test/")).ok, true);
  assert.equal((await seen.fetchPage("https://pub.test/")).ok, false, "the verified list, not the caller's null");
  assert.equal(callerRequest.hops.length, 0);

  // The owner widens the list: the next fetch on the SAME session uses it.
  const cur = await M.store.readVerifiedBotDef(db, DOOR_BOT);
  await M.store.writeBotDef(db, { bot_id: DOOR_BOT, display_name: DOOR_BOT, definition: DOOR_DEF(["pub.test"]), enabled: 1, project_id: cur.row.project_id ?? null, mode: "update", ownerFullReplace: true });
  assert.equal((await seen.fetchPage("https://pub.test/")).ok, true);

  // Changed outside Crow: the definition no longer verifies, so the fetch is refused.
  await db.execute({ sql: "UPDATE pi_bot_defs SET definition = ? WHERE bot_id = ?", args: [JSON.stringify(DOOR_DEF(null)), DOOR_BOT] });
  const refused = await seen.fetchPage("https://pub.test/");
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, NO_EGRESS_REASON);
});

test("the production mount passes no door-fetch seams to the projects door", () => {
  const src = readFileSync(new URL("../servers/gateway/boot/mcp-mounts.js", import.meta.url), "utf8");
  const calls = src.match(/createProjectsBotServer\(\{[^}]*\}\)/g) || [];
  assert.equal(calls.length, 1, "one factory call");
  assert.equal(calls[0], "createProjectsBotServer({ instructions, verifyActor: verifyProjectsActorSig })");
});
