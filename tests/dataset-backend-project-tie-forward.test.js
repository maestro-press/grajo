/**
 * The caller's actor reaches an OWNER-MARKED add-on child on EVERY call.
 *
 * The gateway spawns an add-on's own child as the OPERATOR's copy: its env carries
 * `CROW_ACTOR_KIND=owner` (`servers/gateway/proxy.js` `addonStdioEnv`/`addonOwnEnv` with `ownerActor`,
 * decided once in `spawnWalledAddonChild`), and a server that reads a dataset backend
 * (`bundles/data-dashboard/server/`, `bundles/nominatim/server/`) resolves its caller from that env
 * plus the call (`actorFromEnv` + `resolveCallActor`). A per-call actor can only NARROW that base.
 *
 * So a call that forwards nothing at all hands the child its owner base. That is what both call paths
 * used to do: `servers/gateway/router.js`'s `crow_tools` dispatch and `servers/gateway/proxy.js`'s raw
 * tool surface forwarded `peerActorMeta(extra)` and nothing else, so a caller narrowed to a bot by an
 * `x-crow-actor-*` header or a `_meta` marker reached the owner-marked child with no per-call actor
 * and read the operator's data.
 *
 * What this file pins:
 *   1. `addonCallActor` (servers/gateway/addon-call-actor.js): a peer keeps the peer form (the
 *      remote-bot upgrade included, for an add-on whose manifest opted in); a non-peer's own narrowing
 *      is forwarded; and when the call carries none, the gateway STATES the actor — nothing for the
 *      operator's own verified credential, an explicit `unknown` for every other or unclassifiable
 *      request. A non-owner-marked entry gets `peerActorMeta`'s output byte for byte, as before.
 *   2. The child (`createDataDashboardServer` with the owner env) narrows on exactly what is forwarded:
 *      `unknown` has no project and is refused the shared `datasets/` folder AND its own project's
 *      file; a bot marker is bound to its verified home; nothing keeps the owner. `_meta` can never
 *      widen — a `{kind:"owner"}` claim in it resolves to `unknown`.
 *   3. Through BOTH paths, over the real `mountMcpServer` + `skipAuthForInstance` chain: a bare call on
 *      the operator's full local token and on an owner OAuth client arrives as the owner; a bare call
 *      on a path-scoped door token, on a peer bearer, on a `--no-auth` mount, or from a middleware that
 *      authenticates nothing arrives as non-owner; a header-narrowed bot and a `_meta` bot arrive as
 *      that bot; a peer arrives in the peer form exactly as before. Every recorded forward is then fed
 *      to the real child, so the entry point and the server are checked against each other.
 *
 * Harness: a scratch HOME / data dir set BEFORE any app import, a real crow.db from scripts/init-db.js,
 * stub clients on `connectedServers` (one per path, each recording what `callTool` got), and the bundle
 * server itself for the per-call semantics. No add-on process is spawned.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import Database from "better-sqlite3";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const ROOT = join(import.meta.dirname, "..");
const HOME = mkdtempSync(join(tmpdir(), "crow-dataset-forward-"));
const DATA = join(HOME, ".crow", "data");
mkdirSync(DATA, { recursive: true });
process.env.HOME = HOME;
process.env.CROW_HOME = join(HOME, ".crow");
process.env.CROW_DATA_DIR = DATA;
process.env.CROW_DB_PATH = join(DATA, "crow.db");
after(() => rmSync(HOME, { recursive: true, force: true }));

execFileSync(process.execPath, ["scripts/init-db.js"], { cwd: ROOT, env: process.env, stdio: "pipe" });
const CORE = join(DATA, "crow.db");

const actor = await import("../servers/research/actor.js");
const ds = await import("../servers/shared/sqlite-datasets.js");
const { peerActorMeta } = await import("../servers/shared/peer-label.js");
const { createDbClient } = await import("../servers/db.js");
const { connectedServers, createProxyServer } = await import("../servers/gateway/proxy.js");
const { createRouterServer } = await import("../servers/gateway/router.js");
const { mountMcpServer } = await import("../servers/gateway/routes/mcp.js");
const { SessionManager } = await import("../servers/gateway/session-manager.js");
const { addonCallActor } = await import("../servers/gateway/addon-call-actor.js");
const {
  OWNER_CREDENTIAL, PEER_CREDENTIAL, DOOR_CREDENTIAL, CALL_CREDENTIAL_KEY,
  markCallCredential, callCredential, isOwnerCallCredential,
} = await import("../servers/gateway/call-credential.js");
const { createDataDashboardServer } = await import("../bundles/data-dashboard/server/server.js");

const text = (r) => (r.content || []).map((c) => c.text).join("\n");
const raw = () => new Database(CORE);

// ---------------------------------------------------------------- the fixtures

function makeDataset(path, rows = 2) {
  mkdirSync(join(path, ".."), { recursive: true });
  const d = new Database(path);
  d.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
  const ins = d.prepare("INSERT INTO t (v) VALUES (?)");
  for (let i = 0; i < rows; i += 1) ins.run(`r${i}`);
  d.close();
  return path;
}

const A = Number(raw().prepare("INSERT INTO project_spaces (name, slug, type) VALUES ('alpha', 'alpha', 'research')").run().lastInsertRowid);
const B = Number(raw().prepare("INSERT INTO project_spaces (name, slug, type) VALUES ('bravo', 'bravo', 'research')").run().lastInsertRowid);
const A_DB = makeDataset(join(DATA, "projects", String(A), "databases", "alpha.db"));
const B_DB = makeDataset(join(DATA, "projects", String(B), "databases", "bravo.db"));
const SHARED_DB = makeDataset(join(DATA, "datasets", "shared.db"));

const BOT = "forward-bot";
raw().prepare("INSERT INTO pi_bot_defs (bot_id, display_name, definition, enabled, project_id) VALUES (?, 'Forward Bot', '{}', 1, ?)").run(BOT, A);

function insertBackend(path, projectId, name) {
  const d = raw();
  try {
    return Number(d.prepare(
      "INSERT INTO data_backends (project_id, name, backend_type, connection_ref, status) VALUES (?, ?, 'sqlite', ?, 'connected')",
    ).run(projectId, name, JSON.stringify({ path })).lastInsertRowid);
  } finally { d.close(); }
}
const A_BACKEND = insertBackend(A_DB, A, "forward-a");
const B_BACKEND = insertBackend(B_DB, B, "forward-b");
const SHARED_BACKEND = insertBackend(SHARED_DB, A, "forward-shared");

const db = createDbClient(CORE);
const OWNER_ENV = { CROW_ACTOR_KIND: "owner" };

/** The scope the owner-marked child computes for one forwarded `_meta` (or none). */
const scopeForMeta = (meta) => ds.datasetCallerScope(
  db,
  actor.resolveCallActor(actor.actorFromEnv(OWNER_ENV), meta ? { _meta: meta } : {}),
);

// ---------------------------------- the `extra` shapes, exactly as the SDK hands them over

const PEER = { id: "inst-a-1a2b3c4d", name: "alpha" };
const REMOTE_ACTOR = { kind: "bot", id: "hank", name: "Hank", instanceId: PEER.id };

function callExtra({ credential = null, peer = null, remoteBot = false, headers = null, meta = null } = {}) {
  const authInfo = peer
    ? {
      token: "peer-instance",
      clientId: `instance:${peer.id}`,
      scopes: ["mcp:tools"],
      expiresAt: 0,
      extra: { peerName: peer.name, ...(remoteBot ? { remoteActor: REMOTE_ACTOR } : {}) },
    }
    : { token: "local-mcp", clientId: "local-mcp", scopes: ["mcp:tools"], expiresAt: 0 };
  if (credential) markCallCredential(authInfo, credential);
  const extra = { authInfo };
  if (headers) extra.requestInfo = { headers };
  if (meta) extra._meta = { "crow/actor": meta };
  return extra;
}

const OWNER_ADDON = Object.freeze({ ownerActor: true });

// ------------------------------------------- 1. what the gateway forwards

test("a non-owner-marked entry keeps peerActorMeta's output byte for byte", () => {
  const extras = [
    callExtra(),
    callExtra({ credential: OWNER_CREDENTIAL }),
    callExtra({ credential: DOOR_CREDENTIAL }),
    callExtra({ headers: { "x-crow-actor-kind": "bot", "x-crow-actor-id": "hank" } }),
    callExtra({ meta: { kind: "bot", id: "hank" } }),
    callExtra({ peer: PEER }),
    callExtra({ peer: PEER, remoteBot: true }),
  ];
  for (const entry of [{}, { remoteBotActor: true }, { remoteBotActor: false }, { isAddon: true }]) {
    for (const extra of extras) {
      assert.deepEqual(
        addonCallActor(extra, entry),
        peerActorMeta(extra, { allowRemoteBot: !!entry.remoteBotActor }),
        `an entry without the owner marker changed shape: ${JSON.stringify(extra)}`,
      );
    }
  }
});

test("an owner-marked entry: a peer keeps the peer form, everyone else's narrowings travel", () => {
  // A paired instance, exactly as before (the ordinary form, and the remote-bot upgrade an add-on
  // whose manifest opted in already received).
  const peerForm = { _meta: { "crow/actor": { kind: "peer", instance: PEER.id, from: "alpha" } } };
  assert.deepEqual(addonCallActor(callExtra({ peer: PEER }), OWNER_ADDON), peerForm);
  assert.deepEqual(addonCallActor(callExtra({ peer: PEER, remoteBot: true }), OWNER_ADDON), peerForm, "no opt-in means the peer form");
  assert.deepEqual(
    addonCallActor(callExtra({ peer: PEER, remoteBot: true }), { ownerActor: true, remoteBotActor: true }),
    { _meta: { "crow/actor": { kind: "bot", id: `hank@${PEER.id}`, name: "Hank", instance: PEER.id, from: "alpha" } } },
    "the opt-in entry keeps its remote-bot upgrade",
  );

  // The caller's own narrowing is forwarded, whatever credential it arrived on: the review's case.
  for (const extra of [
    callExtra({ credential: OWNER_CREDENTIAL, headers: { "x-crow-actor-kind": "bot", "x-crow-actor-id": "hank" } }),
    callExtra({ credential: DOOR_CREDENTIAL, headers: { "x-crow-actor-kind": "bot", "x-crow-actor-id": "hank" } }),
    callExtra({ headers: { "x-crow-actor-kind": "bot", "x-crow-actor-id": "hank" } }),
    callExtra({ credential: OWNER_CREDENTIAL, meta: { kind: "bot", id: "hank" } }),
    callExtra({ meta: { kind: "bot", id: "hank" } }),
  ]) {
    assert.deepEqual(addonCallActor(extra, OWNER_ADDON), { _meta: { "crow/actor": { kind: "bot", id: "hank" } } });
  }
});

test("an owner-marked entry: a call that narrows to nothing is stated by the gateway, never left to the child", () => {
  // The operator's own verified credential: nothing narrowing, so the child keeps its owner base.
  assert.deepEqual(addonCallActor(callExtra({ credential: OWNER_CREDENTIAL }), OWNER_ADDON), {});
  // Every other, or unclassifiable, request: an explicit non-owner marker.
  for (const extra of [
    callExtra({ credential: DOOR_CREDENTIAL }),
    callExtra({ credential: PEER_CREDENTIAL }),
    callExtra(),
    callExtra({ headers: { "x-crow-actor-kind": "owner" } }),
    callExtra({ headers: { "x-crow-actor-kind": "Owner" } }),
    callExtra({ meta: "not-an-object" }),
  ]) {
    const forwarded = addonCallActor(extra, OWNER_ADDON);
    assert.deepEqual(forwarded, { _meta: { "crow/actor": { kind: "unknown" } } }, JSON.stringify(extra));
    // And the child really does narrow on it (a `_meta` marker can never produce the owner).
    assert.equal(actor.isOwner(actor.resolveCallActor(actor.OWNER, forwarded)), false);
  }
  // A caller's own `_meta` claim travels as the claim it is: the child resolves every non-bot shape
  // in it to `unknown`, so it narrows too — a claim can never WIDEN.
  for (const claim of [{ kind: "owner" }, { kind: "session" }, { kind: "peer" }]) {
    const forwarded = addonCallActor(callExtra({ meta: claim }), OWNER_ADDON);
    assert.ok(forwarded._meta, JSON.stringify(claim));
    assert.equal(actor.isOwner(actor.resolveCallActor(actor.OWNER, forwarded)), false, JSON.stringify(claim));
  }
});

test("the credential mark is server-built: only known classes are recorded, and an unmarked call is not the owner", () => {
  const auth = { token: "local-mcp", clientId: "local-mcp", scopes: ["mcp:tools"], expiresAt: 0 };
  assert.equal(callCredential({ authInfo: auth }), null);
  assert.equal(isOwnerCallCredential({ authInfo: auth }), false);
  assert.equal(isOwnerCallCredential({}), false);
  assert.equal(isOwnerCallCredential(undefined), false);
  markCallCredential(auth, OWNER_CREDENTIAL);
  assert.equal(auth[CALL_CREDENTIAL_KEY], OWNER_CREDENTIAL);
  assert.equal(isOwnerCallCredential({ authInfo: auth }), true);
  // A class the module does not know is not recorded, and a call's own `_meta` claiming one changes nothing.
  const other = { token: "oat-x" };
  assert.equal(markCallCredential(other, "whatever"), other);
  assert.equal(other[CALL_CREDENTIAL_KEY], undefined);
  assert.equal(isOwnerCallCredential(callExtra({ meta: { kind: "owner", "crow/callCredential": OWNER_CREDENTIAL } })), false,
    "a _meta claim is not a credential");
  // The peer-naming / door-claims object (`authInfo.extra`) is left exactly as it was: its shape is
  // what peer-labelling and the door guards read.
  const peerAuth = { token: "peer-instance", extra: { peerName: "alpha" } };
  markCallCredential(peerAuth, PEER_CREDENTIAL);
  assert.deepEqual(peerAuth.extra, { peerName: "alpha" });
  assert.equal(peerAuth[CALL_CREDENTIAL_KEY], PEER_CREDENTIAL);
});

// --------------------------------------- 2. the child narrows on what is forwarded

const child = await createDataDashboardServer(CORE, { actor, env: OWNER_ENV });
const childCall = (tool, args, extra = {}) => child._registeredTools[tool].handler(args, extra);

test("the owner-marked child: nothing narrowing is the owner, `unknown` is nobody, a bot is its own project", async () => {
  // The harness's premise: this really is an owner-marked child.
  assert.deepEqual(await scopeForMeta(null), { owner: true, projectId: null });
  assert.ok(!(await childCall("crow_data_schema", { backend_id: SHARED_BACKEND })).isError, "the owner reads the shared datasets/ folder");

  // The gateway's fail-closed marker: no project of its own, so the shared folder AND every backend
  // are refused (a caller with no project reads nothing).
  const unknownMeta = { _meta: { "crow/actor": { kind: "unknown" } } };
  assert.deepEqual(await scopeForMeta(unknownMeta._meta), { owner: false, projectId: null });
  for (const backend_id of [SHARED_BACKEND, A_BACKEND, B_BACKEND]) {
    const refused = await childCall("crow_data_schema", { backend_id }, unknownMeta);
    assert.ok(refused.isError, text(refused));
    assert.match(text(refused), /no project of its own/);
  }

  // A forwarded bot: bound to its verified home project — its own file yes, the shared folder and
  // another project's file no.
  const botMeta = { _meta: { "crow/actor": { kind: "bot", id: BOT } } };
  assert.deepEqual(await scopeForMeta(botMeta._meta), { owner: false, projectId: A });
  assert.ok(!(await childCall("crow_data_schema", { backend_id: A_BACKEND }, botMeta)).isError);
  assert.ok((await childCall("crow_data_schema", { backend_id: SHARED_BACKEND }, botMeta)).isError);
  assert.ok((await childCall("crow_data_schema", { backend_id: B_BACKEND }, botMeta)).isError);

  // A widening attempt cannot widen: `_meta` never yields the owner.
  for (const claim of [{ kind: "owner" }, { kind: "session" }, { kind: "peer" }]) {
    const scope = await scopeForMeta({ "crow/actor": claim });
    assert.equal(scope.owner, false, JSON.stringify(claim));
    assert.equal(scope.projectId, null, JSON.stringify(claim));
  }

  // A forwarded GRANT over the OWNER base is the per-grant router's path (owner -> ONE project): a
  // NARROWING to the grant's own project, never a widening (and still never the owner).
  assert.deepEqual(await scopeForMeta({ "crow/actor": { kind: "grant", id: "g1", projectId: A } }),
    { owner: false, projectId: A }, "the owner base is narrowed to the grant's one project, never inherited");
});

test("a forwarded grant may only NARROW the owner: an unknown or header-narrowed base gains no project", async () => {
  const grantClaim = { kind: "grant", id: "g1", projectId: A };

  // An UNKNOWN base (a `--no-auth` mount): the marker must NOT hand it the project it names. It stays
  // a bound, project-less grant, so it reads nothing.
  const onUnknown = actor.resolveCallActor(actor.UNKNOWN, { _meta: { "crow/actor": grantClaim } });
  assert.equal(onUnknown.kind, "grant", "still grant-shaped (bound by the bot rules)");
  assert.equal(onUnknown.projectId, null, "an unknown base is never re-widened to the grant's project");
  assert.deepEqual(await ds.datasetCallerScope(db, onUnknown), { owner: false, projectId: null });

  // A base a request HEADER already narrowed to a bot: the grant must not re-point that bot at project
  // A (or B). No header, no `_meta` can widen; the answer is the same bound, project-less grant.
  const onHeaderBot = actor.resolveCallActor(actor.OWNER, {
    requestInfo: { headers: { "x-crow-actor-kind": "bot", "x-crow-actor-id": BOT } },
    _meta: { "crow/actor": grantClaim },
  });
  assert.equal(onHeaderBot.kind, "grant");
  assert.equal(onHeaderBot.projectId, null, "a header-narrowed bot is never re-widened by a _meta grant");
  assert.notEqual(onHeaderBot.projectId, A);
  assert.notEqual(onHeaderBot.projectId, B);
  assert.deepEqual(await ds.datasetCallerScope(db, onHeaderBot), { owner: false, projectId: null });
});

// ------------------------------- 3. through BOTH call paths, over the real mount chain

/**
 * The credential classes that can reach `/router/mcp` and `/tools/mcp`, and where each is decided.
 * Both mounts are created by `mountMcpServer` (servers/gateway/boot/mcp-mounts.js:855 `/tools`,
 * :862 `/router`), so every class below passes the same `skipAuthForInstance`:
 *
 *  - the operator's full local MCP token — `local-token.js:881` (validateLocalToken), turned into a
 *    full local-operator auth by `applyLocalTokenAuth`, carrying no `scope` → OWNER;
 *  - the operator's own OAuth client — `bearer-auth.js:68` (requireBearerAuth), the mount's fallback,
 *    refused for a relayed socket → OWNER;
 *  - a paired instance's bearer — `index.js:1146` instanceAuthMiddleware (`req.instanceAuth`, handled
 *    first in `routes/mcp.js`) → PEER;
 *  - a path-scoped door token (board/agent/phone/artifacts/secrets/sharing-bot/reports/mail-draft/
 *    report-pickup/memory-bot/projects-bot/addon-bot) — each validates ONLY on its own path regex
 *    (`local-token.js:894`–`:941`), so none reaches these two mounts today; if one ever did it would
 *    arrive with a `scope` and be classified DOOR — never the operator;
 *  - a `/session/*` grant (`csg_`) — the admission chain in `index.js:966` owns that prefix only, and
 *    its doors are memory/projects/artifacts; never these mounts;
 *  - a `--no-auth` mount (`mountMcpServer` with no authMiddleware) → no credential, no mark;
 *  - a relayed (contained-bot) socket — refused the full local token (`local-token.js:880`) and OAuth
 *    (`bearer-auth.js`), and every token it may present is one of the path-scoped doors → nothing here.
 *
 * The two that are the operator's are exactly the two that keep the child's owner base.
 */
const fallbacks = [];
/** An OAuth fallback that must never run for a case another credential already answered. */
const mustNotRun = (req, res, next) => {
  fallbacks.push(String(req.path));
  next(new Error("the OAuth fallback must not run for this case"));
};

const credentialClasses = Object.freeze({
  "the operator's full local token": {
    before: (req, _res, next) => { req.localTokenAuth = { token: "local-mcp" }; next(); }, auth: mustNotRun,
  },
  "the operator's own OAuth client": {
    auth: (req, _res, next) => {
      req.auth = { token: "oat-owner", clientId: "owner-oauth", scopes: ["mcp:tools"], expiresAt: 1 };
      next();
    },
  },
  "a path-scoped door token": {
    before: (req, _res, next) => { req.localTokenAuth = { token: "local-mcp", scope: "board" }; next(); }, auth: mustNotRun,
  },
  "a paired instance's bearer": {
    before: (req, _res, next) => { req.instanceAuth = { instance: { id: PEER.id }, peerName: PEER.name }; next(); },
    auth: mustNotRun, peer: true,
  },
  "a --no-auth mount (no credential at all)": { auth: null },
  "an auth middleware that authenticates nothing": { auth: (_req, _res, next) => next() },
});

const added = [];
/** A stub add-on source: connected, the owner's own child, and it records every callTool. */
function stubSource(id, toolName) {
  const calls = [];
  connectedServers.set(id, {
    client: { async callTool(params) { calls.push(params); return { content: [{ type: "text", text: `recorded:${params.name}` }] }; } },
    tools: [{ name: toolName, description: "probe", inputSchema: { type: "object", properties: {} } }],
    status: "connected",
    isAddon: true,
    ownerActor: true,
  });
  added.push(id);
  return calls;
}

const PROXY_SOURCE = "forward-proxy-source";
const PROXY_TOOL = "ds_probe_proxy";
const ROUTER_SOURCE = "forward-router-source";
const ROUTER_TOOL = "ds_probe_router";
const proxyCalls = stubSource(PROXY_SOURCE, PROXY_TOOL);
const routerCalls = stubSource(ROUTER_SOURCE, ROUTER_TOOL);
after(() => { for (const id of added) connectedServers.delete(id); });

/** Call one tool through the REAL mount chain (mountMcpServer + skipAuthForInstance) on loopback. */
async function callThrough({ prefix, factory, credential, headers = null, meta = null, tool, args = {} }) {
  const cls = credentialClasses[credential];
  const app = express();
  app.use(express.json());
  if (cls.before) app.use(cls.before);
  mountMcpServer(app, prefix, factory, new SessionManager(), cls.auth === undefined ? null : cls.auth);
  const http = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => http.once("listening", resolve));
  const url = new URL(`http://127.0.0.1:${http.address().port}${prefix}/mcp`);
  const client = new Client({ name: "dataset-forward-test", version: "0" });
  try {
    await client.connect(new StreamableHTTPClientTransport(url, headers ? { requestInit: { headers } } : undefined));
    return await client.callTool({ name: tool, arguments: args, ...(meta ? { _meta: { "crow/actor": meta } } : {}) });
  } finally {
    await client.close().catch(() => {});
    await new Promise((resolve) => http.close(resolve));
  }
}

const PATHS = [
  {
    name: "/tools/mcp (proxy.js createProxyServer)",
    call: (opts) => callThrough({
      prefix: "/tools",
      factory: () => createProxyServer({ allowSources: [PROXY_SOURCE] }),
      tool: PROXY_TOOL,
      ...opts,
    }),
    calls: proxyCalls,
  },
  {
    name: "/router/mcp (router.js crow_tools)",
    call: (opts) => callThrough({
      prefix: "/router",
      factory: () => createRouterServer({ instructions: "forward test", actor: actor.OWNER }),
      tool: "crow_tools",
      args: { action: ROUTER_TOOL, params: {} },
      ...opts,
    }),
    calls: routerCalls,
  },
];

const lastForward = (calls) => calls[calls.length - 1];
/** Feed one recorded forward to the real owner-marked child: may it read the shared `datasets/` file? */
const childReadsShared = async (forwarded) => (await scopeForMeta(forwarded._meta)).owner;

for (const path of PATHS) {
  test(`${path.name}: a bare call on the operator's credential arrives as the owner`, async () => {
    for (const credential of ["the operator's full local token", "the operator's own OAuth client"]) {
      const r = await path.call({ credential });
      assert.ok(!r.isError, text(r));
      const forwarded = lastForward(path.calls);
      assert.equal("_meta" in forwarded, false, `${credential}: nothing narrowing travels`);
      assert.equal(await childReadsShared(forwarded), true, `${credential}: the child keeps its owner base`);
    }
    assert.deepEqual(fallbacks, [], "the OAuth fallback never answered a case another credential owned");
  });

  test(`${path.name}: a bare call on any other credential arrives as non-owner`, async () => {
    for (const credential of [
      "a path-scoped door token",
      "a paired instance's bearer",
      "a --no-auth mount (no credential at all)",
      "an auth middleware that authenticates nothing",
    ]) {
      await path.call({ credential });
      const forwarded = lastForward(path.calls);
      assert.ok(forwarded._meta, `${credential}: the gateway must state an actor`);
      if (credentialClasses[credential].peer) {
        assert.deepEqual(forwarded._meta["crow/actor"], { kind: "peer", instance: PEER.id, from: PEER.name },
          "a peer arrives in the peer form, exactly as before");
      } else {
        assert.deepEqual(forwarded._meta["crow/actor"], { kind: "unknown" }, credential);
        assert.equal(await childReadsShared(forwarded), false, `${credential}: the child must not be the owner`);
      }
    }
    assert.deepEqual(fallbacks, [], "the OAuth fallback never answered a case another credential owned");
  });

  test(`${path.name}: a header-narrowed bot and a _meta bot arrive as that bot`, async () => {
    // The review's case: the operator's own credential, narrowed to a bot for this call.
    await path.call({ credential: "the operator's full local token", headers: { "x-crow-actor-kind": "bot", "x-crow-actor-id": BOT } });
    const byHeader = lastForward(path.calls);
    assert.deepEqual(byHeader._meta["crow/actor"], { kind: "bot", id: BOT });
    assert.deepEqual(await scopeForMeta(byHeader._meta), { owner: false, projectId: A },
      "the child binds the forwarded bot to its verified project");

    // The same narrowing stated in the call's `_meta` (the SDK hands it over as `extra._meta`).
    await path.call({ credential: "the operator's full local token", meta: { kind: "bot", id: BOT } });
    const byMeta = lastForward(path.calls);
    assert.deepEqual(byMeta._meta["crow/actor"], { kind: "bot", id: BOT });
    assert.deepEqual(await scopeForMeta(byMeta._meta), { owner: false, projectId: A });

    // …and on a credential that is NOT the operator's, a `_meta` bot is still only a bot.
    await path.call({ credential: "a path-scoped door token", meta: { kind: "bot", id: BOT } });
    const onDoor = lastForward(path.calls);
    assert.deepEqual(onDoor._meta["crow/actor"], { kind: "bot", id: BOT });
    assert.deepEqual(await scopeForMeta(onDoor._meta), { owner: false, projectId: A });
  });
}

test("each path reached its own stub source, so neither test above is the other's", () => {
  assert.ok(proxyCalls.length > 0 && routerCalls.length > 0, "both paths were exercised");
  assert.deepEqual(proxyCalls.map((p) => p.name), proxyCalls.map(() => PROXY_TOOL));
  assert.deepEqual(routerCalls.map((p) => p.name), routerCalls.map(() => ROUTER_TOOL));
});