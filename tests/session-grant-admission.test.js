/**
 * #95 PR 1 — the `/session/*` ADMISSION CHAIN (design §5, steps 1–5).
 *
 * Each case builds a request object (the same shape Express hands the middleware) and drives the REAL
 * middleware with a REAL store: a grant is issued into a scratch Crow home, and every refusal must be
 * the ONE fixed 401. `classifyPeer` is the real classifier, so the audience cases exercise the actual
 * forwarding-header / proxy-socket / declared-proxy rules, not a mock of them.
 *
 * Not covered here (it needs a listening gateway, and `tests/auth-network.test.js` owns it): the
 * Funnel middleware in front of this one — `tests/session-grant-funnel.test.js` pins that separately.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { ensureKey, forgetTokenMacKey } = await import("../servers/shared/token-mac.js");
const grants = await import("../servers/shared/session-grants.js");
const auth = await import("../servers/gateway/session-grant-auth.js");
const { resolveCallActor, isOwner } = await import("../servers/research/actor.js");
const { PROXY_SOCKET } = await import("../servers/shared/peer-class.js");

const HOME = mkdtempSync(join(tmpdir(), "crow-grant-adm-"));
const PROJECT = { id: 11, uuid: "0123456789ab-cdef-0123-456789abcdef", slug: "capstone" };
const LOOPBACK = { remoteAddress: "127.0.0.1" };

/** A db-shaped stub: one active project, and audit INSERTs as no-ops. */
function fakeDb(project = PROJECT) {
  return {
    async execute(query) {
      const text = String(query && typeof query === "object" ? query.sql : query);
      const params = (query && typeof query === "object" ? query.args : []) || [];
      if (/FROM\s+project_spaces/i.test(text)) {
        const row = project && Number(params[0]) === project.id ? project : null;
        return { rows: row ? [{ id: row.id, uuid: row.uuid, slug: row.slug }] : [] };
      }
      return { rows: [], rowsAffected: 1 };
    },
    close() {},
  };
}

/** A request, as Express would hand it over. */
function makeReq({ path = "/session/memory/mcp", bearer = null, headers = {}, query = {}, socket = LOOPBACK } = {}) {
  const h = { ...headers };
  if (bearer) h.authorization = `Bearer ${bearer}`;
  return { path, headers: h, query, socket: { ...socket } };
}

function makeRes() {
  const res = {
    statusCode: null,
    body: null,
    headersSent: false,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
    setHeader() {},
    getHeader() { return null; },
    on() {},
  };
  return res;
}

/** Run the middleware once; answers `{admitted, res, req}`. */
async function call(req, { middleware } = {}) {
  const mw = middleware || auth.sessionGrantAuthMiddleware({ createDb: () => fakeDb() });
  const res = makeRes();
  let admitted = false;
  await mw(req, res, () => { admitted = true; });
  return { admitted, res, req };
}

const UNAUTHORIZED = { jsonrpc: "2.0", id: null, error: { code: -32001, message: "unauthorized" } };

before(async () => {
  mkdirSync(join(HOME, "secrets"), { recursive: true, mode: 0o700 });
  ensureKey({ crowHome: HOME, allowCreate: true, mirrorConverted: false, h1ValuesExist: false });
});

after(() => {
  forgetTokenMacKey();
  grants.forgetSessionGrantCache();
  auth.forgetSessionGrantBindings();
  rmSync(HOME, { recursive: true, force: true });
});

let counter = 0;
/** Issue a grant of its own into its own directory (so cases cannot poison each other). */
async function issue({ doors = ["memory", "projects"], audience = "loopback", project = PROJECT, label } = {}) {
  counter += 1;
  const dir = join(HOME, "secrets", `adm-${counter}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  grants.forgetSessionGrantIssueRate();
  const issued = await grants.issueSessionGrant({
    db: fakeDb(project),
    project: { id: project.id, uuid: project.uuid, slug: project.slug },
    doors, audience, holder: "local",
    label: label || `case ${counter}`,
    createdVia: "cli",
    at: Date.now(),
    dir, crowHome: HOME,
  });
  assert.equal(issued.ok, true, issued.reason);
  grants.forgetSessionGrantCache();
  return { ...issued, loc: { dir, crowHome: HOME } };
}

/** The middleware for one grant's own store. */
function mwFor(loc, extra = {}) {
  return auth.sessionGrantAuthMiddleware({ createDb: () => fakeDb(), ...extra, store: (token) => grants.findSessionGrantByToken(token, loc) });
}

test("admission: a relayed (contained-bot) socket is refused before any lookup", async () => {
  const g = await issue();
  let looked = false;
  const mw = auth.sessionGrantAuthMiddleware({
    isRelayed: () => true,
    createDb: () => fakeDb(),
    store: () => { looked = true; return { ok: false, reason: "record-missing" }; },
  });
  const r = await call(makeReq({ bearer: g.token }), { middleware: mw });
  assert.equal(r.admitted, false);
  assert.equal(r.res.statusCode, 401);
  assert.deepEqual(r.res.body, UNAUTHORIZED, "every refusal is the ONE fixed body");
  assert.equal(looked, false, "the refused socket never reached the store");
});

test("admission: a proxied loopback socket is refused for each forwarding header, the proxy socket and a declared proxy", async () => {
  const g = await issue();
  const mw = mwFor(g.loc);
  const proxied = [
    { "x-forwarded-for": "10.1.2.3" },
    { forwarded: "for=10.1.2.3" },
    { "x-real-ip": "10.1.2.3" },
    { "tailscale-user-login": "alex@example" },
    { "x-forwarded-proto": "https" },
  ];
  for (const headers of proxied) {
    const r = await call(makeReq({ bearer: g.token, headers }), { middleware: mw });
    assert.equal(r.admitted, false, `refused with ${Object.keys(headers)[0]}`);
    assert.deepEqual(r.res.body, UNAUTHORIZED);
  }
  // The systemd-owned Caddy proxy socket: a unix socket, no peer address, a trusted front — never a
  // DIRECT loopback socket.
  const proxySocketReq = makeReq({ bearer: g.token });
  proxySocketReq.socket = { remoteAddress: undefined, [PROXY_SOCKET]: true };
  const viaSocket = await call(proxySocketReq, { middleware: mw });
  assert.equal(viaSocket.admitted, false, "a connection on the proxy socket is not direct loopback");

  // A loopback address the operator DECLARED as a trusted proxy is a proxy, not the local socket.
  process.env.CROW_TRUSTED_PROXIES = "loopback";
  try {
    const declared = await call(makeReq({ bearer: g.token }), { middleware: mw });
    assert.equal(declared.admitted, false, "a declared loopback proxy is never a direct loopback peer");
  } finally {
    delete process.env.CROW_TRUSTED_PROXIES;
  }
  // ...and the grant still works on a plain loopback socket afterwards.
  const plain = await call(makeReq({ bearer: g.token }), { middleware: mw });
  assert.equal(plain.admitted, true, "the direct loopback socket is the accepted case");
});

test("admission: the full local token (and every other credential) is refused on /session/*", async () => {
  const g = await issue();
  const mw = mwFor(g.loc);
  const otherCredentials = [
    "a".repeat(64), // the full local token's shape
    "csg_" + "a".repeat(43), // a well-formed but unknown grant
    "", // no bearer at all
  ];
  for (const bearer of otherCredentials) {
    const r = await call(makeReq({ bearer }), { middleware: mw });
    assert.equal(r.admitted, false, `refused: ${bearer.slice(0, 8)}`);
    assert.equal(r.res.statusCode, 401);
    assert.deepEqual(r.res.body, UNAUTHORIZED);
  }
  // A csg_ token is not a credential anywhere else either: off the /session prefix this middleware
  // does not even look at it.
  const elsewhere = await call(makeReq({ path: "/memory/mcp", bearer: g.token }), { middleware: mw });
  assert.equal(elsewhere.admitted, true, "a non-/session path falls through untouched");
  assert.equal(elsewhere.req.sessionGrant, undefined, "and nothing was authenticated as a grant");
});

test("admission: a valid grant is admitted with the frozen grant actor and the door's claims", async () => {
  const g = await issue();
  const r = await call(makeReq({ bearer: g.token }), { middleware: mwFor(g.loc) });
  assert.equal(r.admitted, true);
  assert.equal(r.res.statusCode, null, "no refusal was written");
  assert.equal(r.req.sessionGrant.id, g.grant.id);
  assert.equal(r.req.sessionGrant.door, "memory");
  assert.equal(r.req.sessionGrant.actor.kind, "grant");
  assert.equal(Object.isFrozen(r.req.sessionGrant.actor), true, "the base actor is frozen");
  assert.equal(r.req.auth.clientId, `grant:${g.grant.id}`, "the MCP session owner is the grant");
  assert.equal(r.req.auth.extra.tokenScope, "session-grant");
  assert.equal(r.req.auth.extra.projectId, PROJECT.id);
  assert.deepEqual(r.req.auth.extra.doors, g.grant.doors);
  // The scope `applyLocalTokenAuth` reads, so the door mount keeps THIS auth instead of an owner's.
  assert.deepEqual(r.req.localTokenAuth, { token: "local-mcp", scope: "session-grant" });
  // A grant is never the owner, and its kind is never `session`.
  assert.equal(isOwner(r.req.sessionGrant.actor), false);
  assert.notEqual(r.req.sessionGrant.actor.kind, "session");
});

test("admission: a header or `_meta` cannot widen the grant actor", async () => {
  const g = await issue();
  const r = await call(makeReq({
    bearer: g.token,
    headers: { "x-crow-actor-kind": "bot", "x-crow-actor-id": "some-bot" },
  }), { middleware: mwFor(g.loc) });
  assert.equal(r.admitted, true);
  const narrowed = resolveCallActor(r.req.sessionGrant.actor, {
    _meta: { "crow/actor": { kind: "bot", id: "some-bot" } },
    requestInfo: { headers: { "x-crow-actor-kind": "bot", "x-crow-actor-id": "some-bot" } },
  });
  assert.deepEqual(narrowed, r.req.sessionGrant.actor, "the grant base returns FIRST");
  assert.equal(narrowed.kind, "grant");
  assert.equal(narrowed.projectId, PROJECT.id);
  // Even `unknown` in `_meta` cannot narrow it away.
  const unknownMeta = resolveCallActor(r.req.sessionGrant.actor, { _meta: { "crow/actor": { kind: "unknown" } } });
  assert.deepEqual(unknownMeta, r.req.sessionGrant.actor);
});

test("admission: a door the path names must be in the grant's `doors`", async () => {
  const g = await issue({ doors: ["memory"] });
  const mw = mwFor(g.loc);
  assert.equal((await call(makeReq({ path: "/session/memory/mcp", bearer: g.token }), { middleware: mw })).admitted, true);
  const board = await call(makeReq({ path: "/session/board/mcp", bearer: g.token }), { middleware: mw });
  assert.equal(board.admitted, false);
  assert.deepEqual(board.res.body, UNAUTHORIZED);
});

test("LOW: a /SESSION path is matched case-insensitively, so it still hits the chain and its door", async () => {
  const g = await issue({ doors: ["memory"] });
  const mw = mwFor(g.loc);
  // No bearer: the chain owns the path and answers its 401 (it does not fall through to Express).
  const anonymous = await call(makeReq({ path: "/SESSION/memory/mcp" }), { middleware: mw });
  assert.equal(anonymous.admitted, false);
  assert.deepEqual(anonymous.res.body, UNAUTHORIZED);
  // With the grant: admitted, and the DOOR was recognised (a grant without `memory` would be refused).
  const admitted = await call(makeReq({ path: "/SESSION/MEMORY/mcp", bearer: g.token }), { middleware: mw });
  assert.equal(admitted.admitted, true);
  assert.equal(admitted.req.sessionGrant.door, "memory", "the door segment is compared case-insensitively too");
  const noDoor = await issue({ doors: ["projects"] });
  const refused = await call(makeReq({ path: "/Session/memory/mcp", bearer: noDoor.token }), { middleware: mwFor(noDoor.loc) });
  assert.equal(refused.admitted, false, "the door check still applies under a mixed-case spelling");
});

test("admission: an MCP session id belongs to the grant that opened it", async () => {
  auth.forgetSessionGrantBindings();
  const a = await issue();
  const b = await issue();
  const mwA = mwFor(a.loc);
  const mwB = mwFor(b.loc);

  // The transport hands the session id out on the INITIALIZE response; the middleware binds it when
  // the response finishes, so the next request on that id is checked.
  const initRes = makeRes();
  initRes.getHeader = (name) => (String(name).toLowerCase() === "mcp-session-id" ? "sid-shared" : null);
  initRes.on = (event, fn) => { if (event === "finish") fn(); };
  let initialised = false;
  await mwA(makeReq({ bearer: a.token }), initRes, () => { initialised = true; });
  assert.equal(initialised, true);
  assert.equal(auth.sessionGrantOfSession("sid-shared"), a.grant.id, "the initialize response bound the session to its grant");

  // Grant A's own session continues (same grant, same id).
  const again = await call(makeReq({ bearer: a.token, headers: { "mcp-session-id": "sid-shared" } }), { middleware: mwA });
  assert.equal(again.admitted, true, "the same grant may continue its own session");

  // Grant B naming A's session id is refused.
  const stolen = await call(makeReq({ bearer: b.token, headers: { "mcp-session-id": "sid-shared" } }), { middleware: mwB });
  assert.equal(stolen.admitted, false);
  assert.deepEqual(stolen.res.body, UNAUTHORIZED, "one grant cannot ride another grant's session");

  // Two session id sources on one request are refused outright.
  const both = await call(makeReq({ bearer: a.token, headers: { "mcp-session-id": "sid-shared" }, query: { sessionId: "sid-shared" } }), { middleware: mwA });
  assert.equal(both.admitted, false);
  // A session id no grant ever opened is simply unknown (its own session, bound to THIS grant).
  const fresh = await call(makeReq({ bearer: b.token, headers: { "mcp-session-id": "sid-brand-new" } }), { middleware: mwB });
  assert.equal(fresh.admitted, true);
});

test("admission: a revoked grant is refused on the next call, and a stale project triple too", async () => {
  const g = await issue();
  const mw = mwFor(g.loc);
  assert.equal((await call(makeReq({ bearer: g.token }), { middleware: mw })).admitted, true);
  const revoked = await grants.revokeSessionGrant({ db: fakeDb(), id: g.grant.id, via: "cli", ...g.loc });
  assert.equal(revoked.ok, true, revoked.reason);
  grants.forgetSessionGrantCache();
  const after = await call(makeReq({ bearer: g.token }), { middleware: mw });
  assert.equal(after.admitted, false, "revocation takes effect on the next request");
  assert.deepEqual(after.res.body, UNAUTHORIZED);

  // Cross-project: the grant names project 11, but the project row no longer matches its uuid.
  const moved = await issue();
  const movedMw = auth.sessionGrantAuthMiddleware({
    createDb: () => fakeDb({ ...PROJECT, id: moved.grant.project.id, uuid: "ffffffff-0000-0000-0000-000000000000", slug: PROJECT.slug }),
    store: (t) => grants.findSessionGrantByToken(t, moved.loc),
  });
  const crossed = await call(makeReq({ bearer: moved.token }), { middleware: movedMw });
  assert.equal(crossed.admitted, false, "a project triple that moved is refused");
  assert.deepEqual(crossed.res.body, UNAUTHORIZED);

  // ...and a project that is gone (inactive) too.
  const goneMw = auth.sessionGrantAuthMiddleware({
    createDb: () => fakeDb(null),
    store: (t) => grants.findSessionGrantByToken(t, moved.loc),
  });
  assert.equal((await call(makeReq({ bearer: moved.token }), { middleware: goneMw })).admitted, false);
});

test("admission: a Funnel-marked request is refused even before the store is read", async () => {
  const g = await issue();
  const r = await call(makeReq({ bearer: g.token, headers: { "tailscale-funnel-request": "?1" } }), { middleware: mwFor(g.loc) });
  assert.equal(r.admitted, false);
  assert.deepEqual(r.res.body, UNAUTHORIZED);
});

test("admission: an `origin:` grant needs the configured origin AND its own front", async () => {
  const g = await issue({ audience: "origin:https://sessions.example.ts.net" });
  const withoutConfig = await call(makeReq({ bearer: g.token }), { middleware: mwFor(g.loc) });
  assert.equal(withoutConfig.admitted, false, "no CROW_SESSION_ORIGIN: refused");
  process.env.CROW_SESSION_ORIGIN = "https://sessions.example.ts.net";
  try {
    const loopbackOrigin = await call(makeReq({ bearer: g.token }), { middleware: mwFor(g.loc) });
    assert.equal(loopbackOrigin.admitted, false, "a plain loopback socket is not that front");
  } finally {
    delete process.env.CROW_SESSION_ORIGIN;
  }
});