/**
 * The walled browser add-on's resolver: bundles/browser/server/door-resolve.js,
 * used as the private-address gate's `resolve` option.
 *
 * Walled: the add-on's network namespace has no resolver, so the gate asks the
 * gateway's door (`POST /api/addon-doors/browser/resolve`) — same relay, base URL,
 * token file and bearer header the container door uses — and the gate stays the
 * judge of public vs private on the raw answers.
 *
 * Unwalled: nothing changes. No door call is made and private-address.js keeps its
 * own `dns.promises.lookup` (patched in these tests, so no real query is made).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as dnsPromises } from "node:dns";
import { writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { checkUrl } from "../bundles/browser/server/private-address.js";
import {
  BROWSER_RESOLVE_DOOR,
  createDoorResolver,
  doorBaseUrl,
  doorTokenFile,
  privateAddressResolveOptions,
} from "../bundles/browser/server/door-resolve.js";

const TOKEN_FILE = "/run/crow-addon/door-token";
const WALLED = { CROW_ADDON_DOOR_TOKEN_FILE: TOKEN_FILE };
const TOKEN = "b".repeat(64);

/** A fetch that answers the way the gateway's door does, recording what it saw. */
function fakeDoor({ addresses = ["93.184.216.34"], status = 200, throws = null, body = null } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (throws) throw throws;
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => (body === null ? { addresses } : body),
    };
  };
  return { calls, fetchImpl };
}

/** The resolver the add-on would build for a WALLED spawn on a fake door. */
const walledOptions = (door, env = WALLED) => privateAddressResolveOptions({
  env,
  fetchImpl: door.fetchImpl,
  readToken: () => TOKEN,
  baseUrl: "http://127.0.0.1:3001",
});

/** Run `fn` with `dns.promises.lookup` replaced; always restored. */
async function withLookup(fake, fn) {
  const original = dnsPromises.lookup;
  const define = (value) => Object.defineProperty(dnsPromises, "lookup", { value, configurable: true, writable: true });
  let restore = () => { dnsPromises.lookup = original; };
  try {
    dnsPromises.lookup = fake;
    if (dnsPromises.lookup !== fake) {
      define(fake);
      restore = () => define(original);
    }
  } catch {
    define(fake);
    restore = () => define(original);
  }
  assert.equal(dnsPromises.lookup, fake, "the local resolver was replaced for this test");
  try {
    return await fn();
  } finally {
    restore();
  }
}

// --- walled detection ----------------------------------------------------

test("a spawn is walled exactly when it was given a door token file", () => {
  assert.equal(doorTokenFile({}), null);
  assert.equal(doorTokenFile({ CROW_ADDON_DOOR_TOKEN_FILE: "" }), null);
  assert.equal(doorTokenFile(WALLED), TOKEN_FILE);
  assert.deepEqual(privateAddressResolveOptions({ env: {} }), {}, "unwalled: no resolve option at all");
  assert.equal(typeof privateAddressResolveOptions({ env: WALLED }).resolve, "function");
  assert.equal(doorBaseUrl({}), "http://127.0.0.1:3001");
  assert.equal(doorBaseUrl({ PORT: "4555" }), "http://127.0.0.1:4555");
  assert.equal(doorBaseUrl({ CROW_GATEWAY_PORT: "4556" }), "http://127.0.0.1:4556");
  assert.equal(BROWSER_RESOLVE_DOOR, "/api/addon-doors/browser/resolve");
});

// --- walled: the gate goes through the door ------------------------------

test("walled: a public answer from the door is allowed, and the door was asked for that name", async () => {
  const door = fakeDoor({ addresses: ["93.184.216.34"] });
  const opts = walledOptions(door);
  const lookupCalls = [];
  await withLookup(async (host) => { lookupCalls.push(host); throw new Error("no resolver in here"); }, async () => {
    const verdict = await checkUrl("http://door-host-public.test/", { ...opts, noCache: true });
    assert.deepEqual(verdict, { ok: true });
  });
  assert.equal(lookupCalls.length, 0, "the local lookup is never used when walled");

  assert.equal(door.calls.length, 1);
  assert.equal(door.calls[0].url, "http://127.0.0.1:3001/api/addon-doors/browser/resolve");
  assert.equal(door.calls[0].init.method, "POST");
  assert.equal(door.calls[0].init.headers.Authorization, `Bearer ${TOKEN}`);
  assert.equal(door.calls[0].init.headers["Content-Type"], "application/json");
  assert.deepEqual(JSON.parse(door.calls[0].init.body), { host: "door-host-public.test" });
});

test("walled: a private answer from the door is refused by the gate, address and all", async () => {
  const door = fakeDoor({ addresses: ["10.1.2.3"] });
  const verdict = await checkUrl("http://door-host-private.test/", { ...walledOptions(door), noCache: true });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.reason, "private network");
  assert.equal(verdict.host, "door-host-private.test");
  assert.equal(verdict.address, "10.1.2.3");

  // One private answer among public ones is still a refusal (every answer must pass).
  const mixed = fakeDoor({ addresses: ["93.184.216.34", "127.0.0.1"] });
  const mixedVerdict = await checkUrl("http://door-host-mixed.test/", { ...walledOptions(mixed), noCache: true });
  assert.equal(mixedVerdict.ok, false);
  assert.equal(mixedVerdict.reason, "loopback address");

  // Metadata is never excepted, even for a name on the owner's list.
  const metadata = fakeDoor({ addresses: ["169.254.169.254"] });
  const metaVerdict = await checkUrl("http://door-host-metadata.test/", {
    ...walledOptions(metadata),
    exceptions: { hosts: new Set(["door-host-metadata.test"]), cidrs: [], rejected: [] },
    noCache: true,
  });
  assert.equal(metaVerdict.ok, false);
  assert.equal(metaVerdict.reason, "cloud metadata address");
});

test("walled: a door that fails means \"host did not resolve\", never a pass", async () => {
  const failures = [
    fakeDoor({ throws: new Error("connect ECONNREFUSED 127.0.0.1:3001") }),
    fakeDoor({ throws: new TypeError("fetch failed") }),
    fakeDoor({ status: 403 }),
    fakeDoor({ status: 401 }),
    fakeDoor({ status: 429 }),
    fakeDoor({ status: 500 }),
    fakeDoor({ addresses: [] }),
    fakeDoor({ body: { ok: true } }),
    // A door answer that is not the documented shape at all.
    { fetchImpl: async () => ({ ok: true, status: 200, json: async () => null }) },
    { fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ addresses: "93.184.216.34" }) }) },
  ];
  for (const [i, door] of failures.entries()) {
    const verdict = await checkUrl(`http://door-host-fail-${i}.test/`, { ...walledOptions(door), noCache: true });
    assert.equal(verdict.ok, false, `case ${i}`);
    assert.equal(verdict.reason, "host did not resolve", `case ${i}`);
  }
});

test("walled: no token file content, an unreadable token, or no token file at all is a closed door", async () => {
  const door = fakeDoor();
  const noToken = createDoorResolver({
    env: WALLED, fetchImpl: door.fetchImpl, readToken: () => { throw new Error("EACCES"); }, baseUrl: "http://127.0.0.1:3001",
  });
  assert.deepEqual(await noToken("example.com"), []);
  const emptyToken = createDoorResolver({
    env: WALLED, fetchImpl: door.fetchImpl, readToken: () => "  \n", baseUrl: "http://127.0.0.1:3001",
  });
  assert.deepEqual(await emptyToken("example.com"), []);
  const unwalled = createDoorResolver({ env: {}, fetchImpl: door.fetchImpl, readToken: () => TOKEN });
  assert.deepEqual(await unwalled("example.com"), []);
  assert.equal(door.calls.length, 0, "nothing was ever asked of the door");

  // And through the gate: a token it cannot read is a lookup that failed.
  const verdict = await checkUrl("http://door-host-notoken.test/", {
    resolve: noToken, noCache: true,
  });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.reason, "host did not resolve");
});

test("walled: a real token file is read from the path the spawn named", async () => {
  const dir = mkdtempSync(join(tmpdir(), "crow-door-resolve-"));
  try {
    const file = join(dir, "door-token");
    writeFileSync(file, `${TOKEN}\n`, { mode: 0o400 });
    const door = fakeDoor();
    const resolver = createDoorResolver({
      env: { CROW_ADDON_DOOR_TOKEN_FILE: file }, fetchImpl: door.fetchImpl, baseUrl: "http://127.0.0.1:3001",
    });
    assert.deepEqual(await resolver("example.com"), ["93.184.216.34"]);
    assert.equal(door.calls[0].init.headers.Authorization, `Bearer ${TOKEN}`, "the newline is trimmed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("walled: the gate's name cache still holds, so a page's sub-requests resolve once", async () => {
  const door = fakeDoor({ addresses: ["93.184.216.34"] });
  const opts = walledOptions(door);
  assert.deepEqual(await checkUrl("http://door-host-cached.test/", opts), { ok: true });
  assert.deepEqual(await checkUrl("http://door-host-cached.test/other", opts), { ok: true });
  assert.deepEqual(await checkUrl("http://door-host-cached.test/third", opts), { ok: true });
  assert.equal(door.calls.length, 1, "one door call covers the cached window");
});

// --- unwalled: exactly today's behaviour ---------------------------------

test("unwalled: dns.promises.lookup is still used, and the door is never called", async () => {
  const door = fakeDoor();
  const opts = privateAddressResolveOptions({ env: {}, fetchImpl: door.fetchImpl, readToken: () => TOKEN });
  assert.deepEqual(opts, {});

  const seen = [];
  const verdict = await withLookup(async (host, options) => { seen.push({ host, options }); return [{ address: "93.184.216.34", family: 4 }]; },
    async () => checkUrl("http://unwalled-public.test/", { ...opts, noCache: true }));
  assert.deepEqual(verdict, { ok: true });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].host, "unwalled-public.test");
  assert.deepEqual(seen[0].options, { all: true, verbatim: true });
  assert.equal(door.calls.length, 0);

  // And a private answer from the local lookup is refused by the same gate.
  const refused = await withLookup(async () => [{ address: "192.168.1.10", family: 4 }],
    async () => checkUrl("http://unwalled-private.test/", { ...opts, noCache: true }));
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, "private network");
  assert.equal(door.calls.length, 0, "still never asked the door");
});

test("unwalled: a failing local lookup is still \"host did not resolve\"", async () => {
  const door = fakeDoor({ addresses: ["93.184.216.34"] });
  const opts = privateAddressResolveOptions({ env: {}, fetchImpl: door.fetchImpl, readToken: () => TOKEN });
  const verdict = await withLookup(async () => { throw new Error("getaddrinfo ENOTFOUND"); },
    async () => checkUrl("http://unwalled-nolookup.test/", { ...opts, noCache: true }));
  assert.equal(verdict.ok, false);
  assert.equal(verdict.reason, "host did not resolve");
  assert.equal(door.calls.length, 0);
});