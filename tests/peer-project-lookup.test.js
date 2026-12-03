/**
 * T10 (F1 §3.1, §3.3): the read-only peer route that answers "which project does this uuid name on
 * you?" and the client the pin converter uses.
 *
 * The route is `POST /instance-sync/project-lookup`. Its caller is authenticated ONLY by an HMAC
 * under the pair's `signing_key` from `secrets/peer-tokens.json` — never by a
 * `crow_instances.auth_token_hash` bearer, which lives in bot-writable crow.db. `ts` must be within
 * ±2 min, a 2-minute nonce cache refuses a replay, and one peer may ask 30 times an hour. It is
 * refused on a relayed socket and on Funnel. Its answer is signed by the instance identity
 * (ed25519), and a project's name is capped.
 *
 * The client asks ONLY the entries in `peer-tokens.json`, dials each at its `pinned_origin` through
 * `peerUrlAllowed` with a 10 s timeout and no redirects, and checks the response's signature, nonce,
 * `requester_id` and `instance_id`. Anything that fails a check is UNREACHABLE, never "unknown".
 *
 * Real DB, real sockets, a real ed25519 identity, a real credential store in a scratch CROW_HOME.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import express from "express";
import { createDbClient } from "../servers/db.js";

const LA = "inst-alpha-0001";          // this instance (the caller)
const LB = "inst-bravo-0002";          // the paired peer
const K = randomBytes(32).toString("hex");
const UUID_KNOWN = "0123456789abcdef0123456789abcdef";
const UUID_UNKNOWN = "fedcba9876543210fedcba9876543210";
const UUID_ARCHIVED = "00112233445566778899aabbccddeeff";
const LONG_NAME = "L".repeat(250);

const SAVED = {};
for (const k of ["CROW_HOME", "CROW_DATA_DIR", "CROW_DB_PATH"]) SAVED[k] = process.env[k];

let dir, home, dbPath;
let route, identity, creds;                 // dynamic imports, resolved in before()
let instanceIdentity;
let server, base, clock;
let routerApp;

/** One request to the route app. `localAddress` is the only way to carry the relay mark. */
function request(method, path, { body = null, localAddress = "127.0.0.1", headers = {}, raw = null } = {}) {
  const url = new URL(base);
  return new Promise((resolve, reject) => {
    const data = raw !== null ? raw : body === null ? null : JSON.stringify(body);
    const req = http.request({
      host: url.hostname, port: url.port, path, method, localAddress,
      headers: {
        ...(data === null ? {} : { "content-type": "application/json", "content-length": Buffer.byteLength(data) }),
        ...headers,
      },
    }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (d) => { text += d; });
      res.on("end", () => {
        let json = null;
        try { json = JSON.parse(text); } catch { /* not JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, body: text, json });
      });
    });
    req.on("error", reject);
    req.end(data ?? undefined);
  });
}

/** A body the route accepts, overridable per test. */
function lookupBody(over = {}) {
  const req = {
    requester_id: LA,
    nonce: randomBytes(16).toString("hex"),
    ts: clock.t,
    uuids: [UUID_KNOWN],
    ...over,
  };
  req.mac = over.mac !== undefined ? over.mac : route.projectLookupMac(K, req);
  return req;
}

const post = (body, opts = {}) => request("POST", route.PROJECT_LOOKUP_PATH, { body, ...opts });

/** A bare HTTP server a client test can dial as a peer. `handler(req, res, body)` answers. */
async function stubPeer(handler) {
  const hits = [];
  const srv = http.createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    let body = null;
    try { body = raw ? JSON.parse(raw) : null; } catch { body = null; }
    hits.push({ path: req.url, body });
    handler(req, res, body);
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${srv.address().port}`,
    hits,
    close: () => new Promise((r) => { srv.closeAllConnections?.(); srv.close(() => r()); }),
  };
}

before(async () => {
  assert.ok(process.env.CROW_SUITE_SCRATCH, "runs only in the scratch suite env");
  dir = mkdtempSync(join(tmpdir(), "peer-project-lookup-"));
  home = join(dir, "home");
  dbPath = join(dir, "crow.db");
  process.env.CROW_HOME = home;
  process.env.CROW_DATA_DIR = join(home, "data");
  mkdirSync(process.env.CROW_DATA_DIR, { recursive: true });
  delete process.env.CROW_DB_PATH;
  execFileSync(process.execPath, ["scripts/init-db.js"], {
    env: { ...process.env, CROW_DATA_DIR: dir, CROW_DB_PATH: dbPath }, cwd: join(import.meta.dirname, ".."), stdio: "pipe",
  });

  const db = createDbClient(dbPath);
  try {
    const ins = "INSERT INTO project_spaces (uuid, slug, name, status, archived_at) VALUES (?, ?, ?, ?, ?)";
    await db.execute({ sql: ins, args: [UUID_KNOWN, "maple", "Maple", "active", null] });
    await db.execute({ sql: ins, args: [UUID_ARCHIVED, "old-map", "Old Map", "archived", "2026-01-02T03:04:05Z"] });
    await db.execute({ sql: ins, args: ["22222222222222222222222222222222", "long-name", LONG_NAME, "active", null] });
  } finally { try { db.close(); } catch {} }

  route = await import("../servers/gateway/routes/project-lookup.js");
  identity = await import("../servers/sharing/identity.js");
  creds = await import("../servers/shared/peer-credentials.js");
  // The instance identity is the shared owner identity: the peer signs its answer with it, and this
  // instance verifies with it (instance-sync signatures use the same pair).
  instanceIdentity = identity.deriveInstanceIdentity(randomBytes(32));

  // The store a pairing leaves: an entry for the peer we ask (its origin is pinned below, once the
  // test server is listening) and the entry the peer's side would hold for us. Both carry one key.
  creds.setPeerCreds(LB, { signing_key: K });
  creds.setPeerCreds(LA, { signing_key: K });

  clock = { t: Date.now() };
  routerApp = express();
  routerApp.use(express.json());
  routerApp.use(route.projectLookupRouter({
    createDbClient: () => createDbClient(dbPath),
    deps: {
      localId: LB,
      loadIdentity: () => instanceIdentity,
      now: () => clock.t,
    },
  }));
  server = http.createServer(routerApp);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
  // The peer's own origin, pinned the way the pairing ceremony pins it.
  assert.equal(creds.pinPeerOrigin(LB, base), true);
});

after(async () => {
  server?.closeAllConnections?.();
  await new Promise((r) => (server ? server.close(() => r()) : r()));
  rmSync(dir, { recursive: true, force: true });
  for (const [k, v] of Object.entries(SAVED)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
});

/* ------------------------------------------------------------------ the route */

test("the route answers its own path only", async () => {
  assert.equal(route.PROJECT_LOOKUP_PATH, "/instance-sync/project-lookup");
  const ok = await post(lookupBody());
  assert.equal(ok.status, 200, ok.body);
  assert.equal((await request("GET", route.PROJECT_LOOKUP_PATH)).status, 404, "POST only");
  assert.equal((await request("POST", route.PROJECT_LOOKUP_PATH + "/extra", { body: lookupBody() })).status, 404);
});

test("a valid pair HMAC is accepted: known, unknown and archived answers, with the name capped", async () => {
  const r = await post(lookupBody({ uuids: [UUID_KNOWN, UUID_UNKNOWN, UUID_ARCHIVED, "22222222222222222222222222222222"] }));
  assert.equal(r.status, 200, r.body);
  assert.equal(r.json.instance_id, LB, "the answer names the instance that gave it");
  assert.equal(r.json.requester_id, LA);
  assert.match(String(r.json.nonce), /^[0-9a-f]{32}$/);
  assert.match(String(r.json.sig), /^[0-9a-f]{128}$/, "an ed25519 signature over the answer");

  const byUuid = new Map(r.json.results.map((x) => [x.uuid, x]));
  assert.deepEqual(byUuid.get(UUID_KNOWN), { uuid: UUID_KNOWN, known: true, name: "Maple", archived: false });
  assert.deepEqual(byUuid.get(UUID_UNKNOWN), { uuid: UUID_UNKNOWN, known: false, name: null, archived: false });
  assert.deepEqual(byUuid.get(UUID_ARCHIVED), { uuid: UUID_ARCHIVED, known: true, name: "Old Map", archived: true });
  assert.equal(byUuid.get("22222222222222222222222222222222").name.length, route.PROJECT_LOOKUP_MAX_NAME,
    "a name is capped at 200 characters");
  assert.deepEqual(r.json.results.map((x) => x.uuid),
    [UUID_KNOWN, UUID_UNKNOWN, UUID_ARCHIVED, "22222222222222222222222222222222"], "in the order asked");

  // The signature is by the instance identity over the canonical answer without `sig`.
  const { sig, ...rest } = r.json;
  assert.equal(identity.verify(route.projectLookupResponsePayload(rest), sig, instanceIdentity.ed25519Pubkey), true);
});

test("a bad MAC, an unknown peer, and a bad body are all refused", async () => {
  const good = lookupBody();
  const badMac = { ...good, mac: "0".repeat(64) };
  assert.equal((await post(badMac)).status, 403, "a forged MAC");
  assert.equal((await post({ ...good, mac: "nope" })).status, 400, "a mac that is not hex is a malformed body");
  assert.equal((await post({ ...good, requester_id: "inst-zulu-9999" })).status, 403, "an unknown peer");
  // The MAC binds every field: swapping the uuid set invalidates it.
  assert.equal((await post({ ...good, uuids: [UUID_UNKNOWN] })).status, 403, "the uuids are covered");

  for (const body of [
    null, [], "x",
    { ...good, uuids: "not-an-array" },
    { ...good, uuids: [] },
    { ...good, uuids: [UUID_KNOWN.toUpperCase()] },
    { ...good, uuids: [UUID_KNOWN, UUID_KNOWN] },
    { ...good, uuids: ["not-a-uuid"] },
    { ...good, ts: "now" },
    { ...good, nonce: "short" },
    { ...good, requester_id: "" },
  ]) {
    const r = await post(body, { raw: body === null ? "" : undefined });
    assert.ok(r.status === 400, `${JSON.stringify(body)}: ${r.status} ${r.body}`);
  }
  assert.equal((await post(lookupBody(), { raw: "{not json" })).status, 400, "a broken JSON body");
});

test("caps: 20 uuids are answered, 21 are refused", async () => {
  const twenty = Array.from({ length: 20 }, (_, i) => i.toString(16).padStart(32, "0"));
  assert.equal((await post(lookupBody({ uuids: twenty }))).status, 200);
  const twentyOne = [...twenty, "f".repeat(32)];
  assert.equal((await post(lookupBody({ uuids: twentyOne }))).status, 400);
  assert.equal(route.PROJECT_LOOKUP_MAX_UUIDS, 20);
});

test("a stale or future ts is refused; the ±2 min window is inclusive", async () => {
  assert.equal(route.PROJECT_LOOKUP_SKEW_MS, 120_000);
  const t0 = 1_700_000_000_000;
  const saved = clock.t;
  try {
    clock.t = t0;
    for (const delta of [-120_000, 0, 120_000]) {
      const r = await post(lookupBody({ ts: clock.t + delta }));
      assert.equal(r.status, 200, `in window: ${delta} ${r.body}`);
    }
    for (const delta of [-180_000, -120_001, 120_001, 180_000]) {
      const r = await post(lookupBody({ ts: clock.t + delta }));
      assert.equal(r.status, 403, `outside the window: ${delta} ${r.body}`);
    }
  } finally { clock.t = saved; }
});

test("a replayed nonce inside the window is refused; a fresh nonce is not", async () => {
  const body = lookupBody();
  assert.equal((await post(body)).status, 200);
  assert.equal((await post(body)).status, 403, "the same signed request twice is a replay");
  // The nonce cache forgets after 2 minutes, but a replay then fails on ts anyway; the fresh-nonce
  // control keeps the refusal above about replay and not about anything else.
  assert.equal((await post(lookupBody())).status, 200);
});

test("the rate limit: 30 accepted calls per peer per hour, then 429", async () => {  const t0 = 1_800_000_000_000;
  const saved = clock.t;
  try {
    clock.t = t0;
    for (let i = 0; i < route.PROJECT_LOOKUP_PER_HOUR; i++) {
      const r = await post(lookupBody());
      assert.equal(r.status, 200, `call ${i + 1}: ${r.body}`);
    }
    assert.equal((await post(lookupBody())).status, 429, "the 31st call in the hour is refused");
    clock.t = t0 + 3_600_001;
    assert.equal((await post(lookupBody())).status, 200, "a new hour is a new budget");
  } finally { clock.t = saved; }
});

test("a stale ts and a replayed nonce never spend the peer's budget (checked before it)", async () => {
  // The property: neither kind of refusal may consume one of the peer's 30 calls. With the budget
  // spent first, a flood of stale or replayed requests would lock the real peer out for the hour.
  const saved = clock.t;
  try {
    for (let i = 0; i < route.PROJECT_LOOKUP_PER_HOUR + 1; i += 1) {
      const stale = lookupBody({ ts: saved + route.PROJECT_LOOKUP_SKEW_MS + 1000 });
      assert.equal((await post(stale)).status, 403, `stale request ${i + 1}`);
    }
    assert.equal((await post(lookupBody())).status, 200, "a real call still fits: the stale ones spent nothing");

    // One accepted call, then more replays of it than the budget holds.
    const body = lookupBody();
    assert.equal((await post(body)).status, 200, "the one real call");
    for (let i = 0; i < route.PROJECT_LOOKUP_PER_HOUR; i += 1) {
      assert.equal((await post(body)).status, 403, `replay ${i + 1}`);
    }
    assert.equal((await post(lookupBody())).status, 200, "and a fresh call still fits: the replays spent nothing either");
  } finally { clock.t = saved; }
});

test("a planted crow_instances bearer buys nothing: the MAC is the only caller authentication", async () => {
  const { ensurePeerKey, mintPeerInbound } = await import("../servers/gateway/peer-inbound-token.js");
  const db = createDbClient(dbPath);
  let bearer;
  try {
    await ensurePeerKey(db);
    bearer = await mintPeerInbound(db, "project-lookup-planted-bearer");
    await db.execute({
      sql: "INSERT OR REPLACE INTO crow_instances (id, name, crow_id, auth_token_hash, trusted, status) VALUES (?, ?, ?, ?, 1, 'active')",
      args: [LA, "A peer", "crow-id-alpha", bearer],
    });
    // The bearer really is a live verifier: the instance rail would accept it.
    const { validateInstanceToken } = await import("../servers/gateway/instance-registry.js");
    assert.equal((await validateInstanceToken(db, "project-lookup-planted-bearer"))?.id, LA);
  } finally { try { db.close(); } catch {} }

  const auth = { authorization: "Bearer project-lookup-planted-bearer" };
  const noMac = await post({ ...lookupBody(), mac: undefined }, { headers: auth });
  assert.ok(noMac.status >= 400 && noMac.status < 500, `a bearer with no MAC is refused: ${noMac.status} ${noMac.body}`);
  assert.equal(noMac.json?.results, undefined);
  const wrongMac = await post({ ...lookupBody(), mac: "0".repeat(64) }, { headers: auth });
  assert.equal(wrongMac.status, 403, "a bearer with a forged MAC is refused");
  assert.equal(wrongMac.json?.results, undefined);
  // Control: the same body with its real MAC and no bearer at all succeeds.
  assert.equal((await post(lookupBody())).status, 200, "the MAC alone is the credential");
});

test("trust in crow_instances is never consulted (an untrusted row is still answered)", async () => {
  // The requester's row is untrusted here, and the answer does not change.
  const db = createDbClient(dbPath);
  try {
    await db.execute({
      sql: "INSERT OR REPLACE INTO crow_instances (id, name, crow_id, auth_token_hash, trusted, status) VALUES (?, ?, ?, ?, 0, 'active')",
      args: [LA, "A peer", "crow-id-alpha", "0".repeat(64)],
    });
  } finally { try { db.close(); } catch {} }
  const r = await post(lookupBody());
  assert.equal(r.status, 200, "only the pair key in peer-tokens.json decides: " + r.body);
});

test("a relayed socket and a Funnel request are refused, whatever else the request carries", async () => {
  const body = lookupBody();
  const relayed = await post(body, { localAddress: "127.0.77.1" });
  assert.equal(relayed.status, 403, "a contained bot's relay never reaches the peer route");
  assert.equal(relayed.json?.results, undefined);

  const funnel = await post(body, { headers: { "tailscale-funnel-request": "?1" } });
  assert.equal(funnel.status, 403, "and Funnel is refused by the route itself");
  assert.equal(funnel.json?.results, undefined);

  const savedPublic = process.env.CROW_DASHBOARD_PUBLIC;
  process.env.CROW_DASHBOARD_PUBLIC = "true";
  try {
    assert.equal((await post(lookupBody(), { headers: { "tailscale-funnel-request": "?1" } })).status, 403,
      "CROW_DASHBOARD_PUBLIC opens nothing here");
  } finally {
    if (savedPublic === undefined) delete process.env.CROW_DASHBOARD_PUBLIC; else process.env.CROW_DASHBOARD_PUBLIC = savedPublic;
  }

  // Funnel is not in the public allowlist either (the gateway's middleware and this route agree).
  const { PUBLIC_FUNNEL_PREFIXES, isFunnelPublicPath } = await import("../servers/gateway/funnel.js");
  assert.equal(isFunnelPublicPath(route.PROJECT_LOOKUP_PATH), false);
  assert.ok(!PUBLIC_FUNNEL_PREFIXES.some((p) => route.PROJECT_LOOKUP_PATH.startsWith(p)));
});

test("the default identity loader reads this instance's seed file; with no identity the route answers nothing", async () => {
  // A real identity.json where the instance data dir resolves AT CALL TIME (the gateway's own shape).
  const seed = randomBytes(32);
  const fromFile = identity.deriveInstanceIdentity(seed);
  const identityPath = join(process.env.CROW_DATA_DIR, "identity.json");
  writeFileSync(identityPath, JSON.stringify({ version: 1, seed: seed.toString("hex"), ed25519Pubkey: fromFile.ed25519Pubkey }), { mode: 0o600 });
  const app = express();
  app.use(express.json());
  app.use(route.projectLookupRouter({
    createDbClient: () => createDbClient(dbPath),
    deps: { localId: LB, now: () => clock.t },   // identity and creds: the real defaults
  }));
  const srv = http.createServer(app);
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const ask = (port) => new Promise((resolve, reject) => {
    const data = JSON.stringify(lookupBody());
    const req = http.request({ host: "127.0.0.1", port, path: route.PROJECT_LOOKUP_PATH, method: "POST",
      headers: { "content-type": "application/json", "content-length": Buffer.byteLength(data) } }, (res) => {
      let text = "";
      res.on("data", (d) => { text += d; });
      res.on("end", () => { let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ } resolve({ status: res.statusCode, body: text, json }); });
    });
    req.on("error", reject);
    req.end(data);
  });
  try {
    const ok = await ask(srv.address().port);
    assert.equal(ok.status, 200, ok.body);
    const { sig, ...rest } = ok.json;
    assert.equal(identity.verify(route.projectLookupResponsePayload(rest), sig, fromFile.ed25519Pubkey), true,
      "the answer is signed by the seed the instance data dir holds");

    // The same route with the seed file gone: it cannot sign, so it answers nothing.
    rmSync(identityPath);
    const none = await ask(srv.address().port);
    assert.equal(none.status, 503, none.body);
    assert.doesNotMatch(none.body, /results/);
  } finally {
    try { rmSync(identityPath); } catch { /* already gone */ }
    srv.closeAllConnections?.();
    await new Promise((r) => srv.close(() => r()));
  }
});

/* ----------------------------------------------------------------- the client */

const client = () => import("../servers/gateway/peer-project-lookup-client.js");
const peersOnly = (ids) => {
  const all = creds.loadPeerCreds();
  return Object.fromEntries(ids.map((id) => [id, all[id]]));
};

test("the client asks only peer-tokens.json entries, at their pinned origin, and reports what it learned", async () => {
  const { lookupProjectsAcrossPeers } = await client();
  const out = await lookupProjectsAcrossPeers([UUID_KNOWN, UUID_UNKNOWN], {
    localId: LA, identity: instanceIdentity, peers: peersOnly([LB]),
  });
  assert.equal(out.everyPeerAnswered, true, JSON.stringify(out));
  assert.deepEqual(out.unreachable, []);
  assert.deepEqual(out.peers.map((p) => [p.peer_id, p.ok]), [[LB, true]]);
  const byUuid = new Map(out.results.map((r) => [r.uuid, r.peers]));
  assert.deepEqual(byUuid.get(UUID_KNOWN), [{ peer_id: LB, known: true, name: "Maple", archived: false }]);
  assert.deepEqual(byUuid.get(UUID_UNKNOWN), [{ peer_id: LB, known: false, name: null, archived: false }]);
});

test("a peer with no pinned origin is unreachable; an entry with no signing key too", async () => {
  const { lookupProjectsAcrossPeers } = await client();
  const peers = {
    ...peersOnly([LB]),
    "inst-nopin-0003": { signing_key: K },
    "inst-nokey-0004": { pinned_origin: base },
  };
  const out = await lookupProjectsAcrossPeers([UUID_KNOWN], { localId: LA, identity: instanceIdentity, peers });
  assert.equal(out.everyPeerAnswered, false);
  assert.deepEqual(out.unreachable.sort(), ["inst-nokey-0004", "inst-nopin-0003"],
    "only the unpinned and keyless entries are unreachable");
  assert.deepEqual(out.peers.filter((p) => p.ok).map((p) => p.peer_id), [LB]);
  assert.equal(out.results[0].peers.length, 1, "an unreachable peer contributes no answer");
});

test("a peer untrusted in crow_instances is still asked (the client never reads that table)", async () => {
  const db = createDbClient(dbPath);
  try {
    await db.execute({
      sql: "INSERT OR REPLACE INTO crow_instances (id, name, crow_id, gateway_url, auth_token_hash, trusted, status) VALUES (?, ?, ?, ?, ?, 0, 'active')",
      args: [LB, "Bravo", "crow-id-bravo", base, "0".repeat(64)],
    });
  } finally { try { db.close(); } catch {} }
  const { lookupProjectsAcrossPeers } = await client();
  const out = await lookupProjectsAcrossPeers([UUID_KNOWN], { localId: LA, identity: instanceIdentity, peers: peersOnly([LB]) });
  assert.equal(out.everyPeerAnswered, true, JSON.stringify(out));
  assert.equal(out.peers[0].ok, true);
});

test("a crow_instances row the store does not know is never dialled", async () => {
  const stub = await stubPeer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" }); res.end("{}");
  });
  try {
    const GHOST = "inst-ghost-0009";
    creds.setPeerCreds(GHOST, { signing_key: K });
    creds.pinPeerOrigin(GHOST, stub.url);
    const db = createDbClient(dbPath);
    try {
      await db.execute({
        sql: "INSERT OR REPLACE INTO crow_instances (id, name, crow_id, gateway_url, auth_token_hash, trusted, status) VALUES (?, ?, ?, ?, ?, 1, 'active')",
        args: [GHOST, "Ghost", "crow-id-ghost", stub.url, "0".repeat(64)],
      });
      // A crow_instances row with a plausible gateway_url, and its store entry deleted: unreachable
      // AND never dialled.
      assert.equal(creds.deletePeerCreds(GHOST), true);
      const { lookupProjectsAcrossPeers } = await client();
      const out = await lookupProjectsAcrossPeers([UUID_KNOWN], { localId: LA, identity: instanceIdentity, peers: peersOnly([LB]) });
      assert.deepEqual(out.peers.map((p) => p.peer_id), [LB], "the peer set is the store's, never the table's");
      assert.equal(stub.hits.length, 0, "the ghost's row was never used as an address");
    } finally { try { db.close(); } catch {} }
  } finally { await stub.close(); }
});

/** Sign a response the way the real route does, with optional tampering AFTER signing. */
function signedResponse(over = {}, { tamper = null } = {}) {
  const body = {
    instance_id: LB, requester_id: LA, nonce: "0".repeat(32),
    results: [{ uuid: UUID_KNOWN, known: true, name: "Maple", archived: false }],
    ...over,
  };
  body.sig = identity.sign(route.projectLookupResponsePayload(body), instanceIdentity.ed25519Priv);
  return tamper ? tamper(body) : body;
}

/** Register a stub peer at its own pinned origin and ask it through the client. */
async function askStub(handler, id = "inst-stub-0010") {
  const stub = await stubPeer(handler);
  creds.setPeerCreds(id, { signing_key: K });
  assert.equal(creds.pinPeerOrigin(id, stub.url), true);
  const { lookupProjectsAcrossPeers } = await client();
  try {
    const out = await lookupProjectsAcrossPeers([UUID_KNOWN], {
      localId: LA, identity: instanceIdentity, peers: peersOnly([id]), timeoutMs: 500,
    });
    return { out, stub, id };
  } finally { await stub.close(); }
}

test("the client checks the answer's signature: a tampered name or a foreign signer is unreachable", async () => {
  // Tampered after signing.
  let r = await askStub((req, res, body) => {
    const answer = signedResponse({ instance_id: "inst-stub-tamper", nonce: body.nonce },
      { tamper: (b) => { b.results[0].name = "evil"; return b; } });
    res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(answer));
  }, "inst-stub-tamper");
  assert.equal(r.out.everyPeerAnswered, false);
  assert.deepEqual(r.out.unreachable, ["inst-stub-tamper"]);

  // Signed correctly, but by another identity (a peer that is not this owner's Crow).
  const other = identity.deriveInstanceIdentity(randomBytes(32));
  r = await askStub((req, res, body) => {
    const answer = { instance_id: "inst-stub-foreign", requester_id: LA, nonce: body.nonce,
      results: [{ uuid: UUID_KNOWN, known: false, name: null, archived: false }] };
    answer.sig = identity.sign(route.projectLookupResponsePayload(answer), other.ed25519Priv);
    res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(answer));
  }, "inst-stub-foreign");
  assert.deepEqual(r.out.unreachable, ["inst-stub-foreign"], "a foreign identity is never an answer");
  assert.equal(r.out.results[0].peers.length, 0);
});

test("the client checks nonce, requester_id and instance_id", async () => {
  for (const [name, over] of Object.entries({
    "wrong nonce": { nonce: "1".repeat(32) },
    "wrong requester": { requester_id: "inst-other-0000" },
    "wrong instance": { instance_id: "inst-elsewhere-0000" },
  })) {
    const id = `inst-stub-${name.replace(/\s+/g, "-")}`;
    const r = await askStub((req, res, body) => {
      const answer = signedResponse({ instance_id: id, ...over, nonce: over.nonce ?? body.nonce });
      res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(answer));
    }, id);
    assert.deepEqual(r.out.unreachable, [id], name);
    assert.equal(r.out.everyPeerAnswered, false, name);
  }
  // Positive control: the same signed answer with the request's own nonce is accepted.
  let seen = null;
  const r = await askStub((req, res, body) => {
    seen = body;
    const answer = signedResponse({ instance_id: "inst-stub-control", nonce: body.nonce });
    res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(answer));
  }, "inst-stub-control");
  assert.equal(r.out.everyPeerAnswered, true, JSON.stringify(r.out));
  assert.equal(seen.requester_id, LA, "the request names the caller");
  assert.equal(seen.uuids.length, 1);
  assert.match(seen.mac, /^[0-9a-f]{64}$/, "and carries the pair-key MAC");
});

test("a redirect is refused and never followed; a timeout and junk are unreachable", async () => {
  // The redirect target would be a different address than the pinned one.
  const target = await stubPeer((req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end("{}"); });
  try {
    const r = await askStub((req, res) => {
      res.writeHead(307, { location: target.url + route.PROJECT_LOOKUP_PATH }); res.end();
    }, "inst-stub-redirect");
    assert.deepEqual(r.out.unreachable, ["inst-stub-redirect"]);
    assert.equal(target.hits.length, 0, "the redirect target was never dialled");
  } finally { await target.close(); }

  // A peer that never answers.
  const slow = await askStub(() => { /* never responds */ }, "inst-stub-slow");
  assert.deepEqual(slow.out.unreachable, ["inst-stub-slow"], "a timeout is unreachable, not unknown");

  // A body that is not JSON.
  const junk = await askStub((req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end("nope"); }, "inst-stub-junk");
  assert.deepEqual(junk.out.unreachable, ["inst-stub-junk"]);
});

test("no identity means the client can verify nothing: every peer is unreachable", async () => {
  const { lookupProjectsAcrossPeers } = await client();
  const out = await lookupProjectsAcrossPeers([UUID_KNOWN], { localId: LA, identity: null, peers: peersOnly([LB]) });
  assert.equal(out.everyPeerAnswered, false);
  assert.deepEqual(out.unreachable, [LB]);
  assert.equal(out.results[0].peers.length, 0);
});

test("no peers at all: no answers, nothing unreachable (the auto-pin case T11 reads)", async () => {
  const { lookupProjectsAcrossPeers } = await client();
  const out = await lookupProjectsAcrossPeers([UUID_KNOWN], { localId: LA, identity: instanceIdentity, peers: {} });
  assert.deepEqual(out.peers, []);
  assert.deepEqual(out.unreachable, []);
  assert.equal(out.everyPeerAnswered, true, "no peer to ask is not a failed ask");
  assert.deepEqual(out.results, [{ uuid: UUID_KNOWN, peers: [] }]);
});