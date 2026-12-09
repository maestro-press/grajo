// #37 step 1: the publish state and artifact_publish. Only the owner's full local token publishes;
// only an artifact made here; only an approved, decided version. Pinned or follow-latest; the
// published version is kept from pruning either way. Harness: tests/artifacts-mcp.test.js.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { markPreEra } from "./helpers/artifact-trust-era.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createDbClient } from "../servers/db.js";
import { SessionManager } from "../servers/gateway/session-manager.js";
import { mountMcpServer } from "../servers/gateway/routes/mcp.js";
import { localTokenAuthMiddleware, generateArtifactsToken, generatePhoneToken, generateLocalToken } from "../servers/gateway/local-token.js";
import { markdownBlocks } from "../servers/blog/renderer.js";
import { initArtifactsTables } from "../bundles/artifacts/server/init-tables.js";
import { createLocalBlobStore } from "../bundles/artifacts/server/blob-store.js";
import { createArtifactsMcpServer } from "../bundles/artifacts/server/mcp.js";
import * as store from "../bundles/artifacts/server/store.js";
import { LIMITS } from "../bundles/artifacts/server/limits.js";
import { initGatewayActorKey, signArtifactsActor } from "../scripts/pi-bots/actor-sig.mjs";
import { verifyArtifactsActorSig } from "../scripts/pi-bots/actor-sig.mjs";

initGatewayActorKey();
const saved = { CROW_HOME: process.env.CROW_HOME, CROW_DATA_DIR: process.env.CROW_DATA_DIR };
const s = {};

before(async () => {
  s.home = mkdtempSync(join(tmpdir(), "artifacts-publish-"));
  process.env.CROW_HOME = s.home; process.env.CROW_DATA_DIR = join(s.home, "data");
  markPreEra(s.home);
  s.db = createDbClient(join(s.home, "crow.db"));
  await s.db.executeMultiple(`
    CREATE TABLE dashboard_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT DEFAULT (datetime('now')));
    CREATE TABLE dashboard_settings_overrides (key TEXT NOT NULL, instance_id TEXT NOT NULL, value TEXT NOT NULL,
      updated_at TEXT DEFAULT (datetime('now')), lamport_ts INTEGER DEFAULT 0, PRIMARY KEY (key, instance_id));
    CREATE TABLE bot_sessions (id INTEGER PRIMARY KEY AUTOINCREMENT, bot_id TEXT, gateway_type TEXT, gateway_thread_id TEXT, kind TEXT, status TEXT, narrowed_tools TEXT, card_id INTEGER);`);
  await initArtifactsTables(s.db);
  await s.db.execute({ sql: "INSERT INTO bot_sessions (bot_id, gateway_type, gateway_thread_id, kind, status) VALUES ('bobby','perch','perchlive-1','perch-live','active')", args: [] });
  s.blobs = createLocalBlobStore(join(s.home, "blobs"));
  s.artToken = await generateArtifactsToken(s.db);
  s.phoneToken = await generatePhoneToken(s.db);
  s.fullToken = await generateLocalToken(s.db);
  const app = express();
  app.use(express.json());
  app.use(localTokenAuthMiddleware(s.db));
  const noAuth = (req, res) => res.status(401).json({ jsonrpc: "2.0", id: req.body?.id ?? null, error: { code: -32001, message: "unauthorized" } });
  mountMcpServer(app, "/artifacts", () => createArtifactsMcpServer({ db: s.db, blobs: s.blobs, McpServer, z, verifyActor: verifyArtifactsActorSig, renderDeps: { markdownBlocks },
    onVersion: async () => {}, onRoundDone: async () => {}, emitExternal: async () => ({ delivered: true }), cardMadeByOwner: async () => false }), new SessionManager(), noAuth);
  s.http = app.listen(0); await new Promise((r) => s.http.once("listening", r));
  s.port = s.http.address().port;
});
after(async () => {
  s.http.closeAllConnections?.();
  await new Promise((r) => s.http.close(r));
  try { s.db.close(); } catch {}
  rmSync(s.home, { recursive: true, force: true });
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
});

async function client(token, headers = {}) {
  const t = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${s.port}/artifacts/mcp`), { requestInit: { headers: { ...headers, Authorization: `Bearer ${token}` } } });
  const c = new Client({ name: "artifacts-publish-test", version: "0" }); await c.connect(t); return c;
}
const call = async (c, name, args) => { const r = await c.callTool({ name, arguments: args }); return { err: r.isError ? r.content[0].text : null, data: r.isError ? null : JSON.parse(r.content[0].text) }; };
const botHeaders = (id, thread) => ({ "X-Crow-Actor-Kind": "bot", "X-Crow-Actor-Id": id, "X-Crow-Actor-Thread": thread, "X-Crow-Actor-Gateway": "perch",
  "X-Crow-Actor-Sig": signArtifactsActor({ botId: id, threadId: thread, gatewayType: "perch" }) });

/** An artifact the owner made, with `versions` versions (all current/past, trusted). */
async function ownerArtifact(title = "Weather", versions = 1) {
  const op = await client(s.fullToken);
  try {
    const made = await call(op, "artifact_create", { type: "page", title, source: { html: "<p>v1</p>" } });
    assert.equal(made.err, null, made.err);
    const id = made.data.id || made.data.artifact_id;
    for (let i = 2; i <= versions; i++) {
      const up = await call(op, "artifact_update", { artifact_id: id, source: { html: `<p>v${i}</p>` } });
      assert.equal(up.err, null, up.err);
    }
    return id;
  } finally { await op.close(); }
}
const row = async (id) => (await s.db.execute({ sql: "SELECT published_version, published_mode FROM artifacts WHERE id=?", args: [id] })).rows[0];
const pubs = async (id) => (await s.db.execute({ sql: "SELECT target, name, icon FROM artifact_publications WHERE artifact_id=?", args: [id] })).rows;
const audits = async (id) => (await s.db.execute({ sql: "SELECT action, target, actor_kind FROM artifact_audit WHERE artifact_id=? AND action IN ('publish','unpublish') ORDER BY id", args: [id] })).rows;

test("the default mode is pinned, written in one place", () => {
  assert.equal(store.PUBLISH_DEFAULT_MODE, "pinned");
  assert.deepEqual([...store.PUBLISH_TARGETS], ["app", "blog"]);
});

test("the owner publishes the current version as an app: pinned by default, named by the title, audited", async () => {
  const id = await ownerArtifact("Morning weather", 2);
  const op = await client(s.fullToken);
  try {
    const r = await call(op, "artifact_publish", { artifact_id: id, target: "app", icon: "sun" });
    assert.equal(r.err, null, r.err);
    assert.deepEqual(r.data.publication, { mode: "pinned", version: 2, targets: [{ target: "app", name: "Morning weather", icon: "sun" }] });
    assert.deepEqual({ ...(await row(id)) }, { published_version: 2, published_mode: "pinned" });
    assert.deepEqual((await audits(id)).map((a) => [a.action, a.target, a.actor_kind]), [["publish", "app", "session"]]);
  } finally { await op.close(); }
});

test("a pinned publish of an older version, and follow-latest, each show the right version", async () => {
  const id = await ownerArtifact("Pins", 3);
  const op = await client(s.fullToken);
  try {
    assert.equal((await call(op, "artifact_publish", { artifact_id: id, target: "app", version: 1 })).data.publication.version, 1);
    const latest = await call(op, "artifact_publish", { artifact_id: id, target: "app", version: "latest" });
    assert.deepEqual([latest.data.publication.mode, latest.data.publication.version], ["latest", 3]);
    // A newer version that is not approved is never shown by follow-latest.
    await s.db.execute({ sql: "UPDATE artifact_versions SET untrusted_input=1, trust_cleared_at=NULL WHERE artifact_id=? AND n=3", args: [id] });
    assert.equal((await store.getPublication(s.db, id)).version, 2);
    await s.db.execute({ sql: "UPDATE artifact_versions SET trust_cleared_at=datetime('now') WHERE artifact_id=? AND n=3", args: [id] });
    assert.equal((await store.getPublication(s.db, id)).version, 3, "approving it moves the published page");
  } finally { await op.close(); }
});

test("a tainted, proposed or missing version is refused, and nothing is written", async () => {
  const id = await ownerArtifact("Refusals", 2);
  await s.db.execute({ sql: "UPDATE artifact_versions SET untrusted_input=1, trust_cleared_at=NULL WHERE artifact_id=? AND n=1", args: [id] });
  await s.db.execute({ sql: "UPDATE artifact_versions SET state='proposed' WHERE artifact_id=? AND n=2", args: [id] });
  const op = await client(s.fullToken);
  try {
    assert.match((await call(op, "artifact_publish", { artifact_id: id, target: "app", version: 1 })).err, /^\[not_approved\]/);
    assert.match((await call(op, "artifact_publish", { artifact_id: id, target: "app", version: 2 })).err, /^\[not_approved\]/);
    assert.match((await call(op, "artifact_publish", { artifact_id: id, target: "app", version: 9 })).err, /^\[not_found\]/);
    assert.match((await call(op, "artifact_publish", { artifact_id: id, target: "app", version: "latest" })).err, /^\[not_approved\]/);
    assert.deepEqual({ ...(await row(id)) }, { published_version: null, published_mode: null });
    assert.equal((await pubs(id)).length, 0);
  } finally { await op.close(); }
});

test("an artifact received from a contact is never published", async () => {
  const id = await ownerArtifact("Received");
  await s.db.execute({ sql: "UPDATE artifacts SET received=1 WHERE id=?", args: [id] });
  const op = await client(s.fullToken);
  try {
    assert.match((await call(op, "artifact_publish", { artifact_id: id, target: "app" })).err, /^\[forbidden\]/);
    assert.equal((await pubs(id)).length, 0);
  } finally { await op.close(); }
});

test("an app needs a name when the title is not clean; name and icon are checked", async () => {
  const id = await ownerArtifact("Dirty title");
  await s.db.execute({ sql: "UPDATE artifacts SET title_tainted=1 WHERE id=?", args: [id] });
  const op = await client(s.fullToken);
  try {
    assert.match((await call(op, "artifact_publish", { artifact_id: id, target: "app" })).err, /^\[invalid\]/);
    assert.match((await call(op, "artifact_publish", { artifact_id: id, target: "app", name: "Ok", icon: "Bad Icon!" })).err, /^\[invalid\]/);
    assert.match((await call(op, "artifact_publish", { artifact_id: id, target: "app", name: "   " })).err, /^\[invalid\]/);
    const r = await call(op, "artifact_publish", { artifact_id: id, target: "app", name: " Allergens " });
    assert.equal(r.data.publication.targets[0].name, "Allergens");
  } finally { await op.close(); }
});

test("the blog target is refused until its post and public view exist", async () => {
  const id = await ownerArtifact("Blog later");
  const op = await client(s.fullToken);
  try {
    assert.match((await call(op, "artifact_publish", { artifact_id: id, target: "blog" })).err, /^\[not_available\]/);
    assert.equal((await pubs(id)).length, 0);
  } finally { await op.close(); }
});

test("unpublishing the last destination clears the publish state; it is audited", async () => {
  const id = await ownerArtifact("Gone");
  const op = await client(s.fullToken);
  try {
    await call(op, "artifact_publish", { artifact_id: id, target: "app" });
    const r = await call(op, "artifact_publish", { artifact_id: id, target: "app", unpublish: true });
    assert.equal(r.err, null, r.err);
    assert.deepEqual(r.data, { unpublished: true, publication: null });
    assert.deepEqual({ ...(await row(id)) }, { published_version: null, published_mode: null });
    assert.deepEqual((await audits(id)).map((a) => a.action), ["publish", "unpublish"]);
    assert.equal((await call(op, "artifact_publish", { artifact_id: id, target: "app", unpublish: true })).data.unpublished, false);
  } finally { await op.close(); }
});

test("only the owner's full token: a signed bot, an unsigned bot, the artifacts token and the phone token are refused, and nothing is written", async () => {
  const id = await ownerArtifact("Callers");
  // The bot even has access to the artifact: publishing is still the owner's alone.
  await s.db.execute({ sql: "INSERT OR IGNORE INTO artifact_bot_access (artifact_id, bot_id) VALUES (?, 'bobby')", args: [id] });
  const callers = {
    "a signed bot with access": [s.artToken, botHeaders("bobby", "perchlive-1")],
    "a signed bot on the full token": [s.fullToken, botHeaders("bobby", "perchlive-1")],
    "bot headers without a signature": [s.fullToken, { ...botHeaders("bobby", "perchlive-1"), "X-Crow-Actor-Sig": "nope" }],
    "the artifacts token with no actor": [s.artToken, {}],
    "the phone token": [s.phoneToken, {}],
  };
  for (const [name, [token, headers]] of Object.entries(callers)) {
    let c;
    try { c = await client(token, headers); } catch { continue; }   // a token this mount refuses outright is a pass
    try {
      const r = await call(c, "artifact_publish", { artifact_id: id, target: "app", name: "X" });
      assert.match(String(r.err), /^\[(forbidden|not_found)\]/, name);
      const un = await call(c, "artifact_publish", { artifact_id: id, target: "app", unpublish: true });
      assert.match(String(un.err), /^\[(forbidden|not_found)\]/, name + " (unpublish)");
    } finally { await c.close(); }
  }
  assert.equal((await pubs(id)).length, 0);
  assert.deepEqual(await audits(id), []);
});

test("the store refuses a non-owner actor on its own, so any later route keeps the rule", async () => {
  const id = await ownerArtifact("Store rule");
  for (const actor of [{ kind: "bot", id: "bobby", thread: "perchlive-1" }, { kind: "unattributed" }, null]) {
    await assert.rejects(store.publishArtifact(s.db, { artifactId: id, target: "app", actor }), (e) => e.code === "forbidden");
    await assert.rejects(store.unpublishArtifact(s.db, { artifactId: id, target: "app", actor }), (e) => e.code === "forbidden");
  }
});

test("pruning keeps the published version: pinned, and the newest approved one under follow-latest", async () => {
  const pinned = await ownerArtifact("Prune pinned", 2);
  const latest = await ownerArtifact("Prune latest", 2);
  const op = await client(s.fullToken);
  try {
    assert.equal((await call(op, "artifact_publish", { artifact_id: pinned, target: "app", version: 1 })).err, null);
    assert.equal((await call(op, "artifact_publish", { artifact_id: latest, target: "app", version: "latest" })).err, null);
    assert.deepEqual({ ...(await row(latest)) }, { published_version: null, published_mode: "latest" }, "follow-latest stores no fixed version");
    // v3 lands approved after the publish, so follow-latest now shows it; every later version is untrusted.
    for (let i = 3; i <= LIMITS.versionsKept + 4; i++) {
      for (const id of [pinned, latest]) assert.equal((await call(op, "artifact_update", { artifact_id: id, source: { html: `<p>v${i}</p>` } })).err, null);
      if (i > 3) await s.db.execute({ sql: "UPDATE artifact_versions SET untrusted_input=1, trust_cleared_at=NULL WHERE artifact_id=? AND n=?", args: [latest, i] });
      await store.prune(s.db, pinned);
      await store.prune(s.db, latest);
    }
  } finally { await op.close(); }
  assert.ok(await store.getVersion(s.db, pinned, 1), "the pinned version survives pruning");
  assert.equal(await store.getVersion(s.db, pinned, 2), null, "an unpublished old version is still pruned");
  assert.equal((await store.getPublication(s.db, latest)).version, 3);
  assert.ok(await store.getVersion(s.db, latest, 3), "the version follow-latest shows survives pruning");
});

test("a full quota names follow-latest publications among the holders too", async () => {
  const src = (await import("node:fs")).readFileSync(new URL("../bundles/artifacts/server/store.js", import.meta.url), "utf8");
  assert.match(src, /published_version IS NOT NULL OR published_mode IS NOT NULL/);
});

// ─── #216 review round 1: what follow-latest may publish ───────────────────

test("#216 M1: a flagged version is refused when pinned, and follow-latest skips it", async () => {
  const id = await ownerArtifact("Flagged newest", 3);
  const op = await client(s.fullToken);
  try {
    // The §5.1 tripwire flags the newest version.
    await store.flagVersion(s.db, { artifactId: id, n: 3, reason: "frame_escape", actor: { kind: "session" } });
    assert.equal((await call(op, "artifact_publish", { artifact_id: id, target: "app", version: 3 })).err,
      "[not_approved] approve this version before publishing it", "a pinned publish of a flagged version is refused");
    assert.equal((await call(op, "artifact_publish", { artifact_id: id, target: "app" })).err,
      "[not_approved] approve this version before publishing it", "so is the default pinned mode on a flagged current version");
    assert.deepEqual({ ...(await row(id)) }, { published_version: null, published_mode: null }, "nothing was written");
    assert.equal((await pubs(id)).length, 0);
    // Follow-latest shows the previous eligible version, here and on every read.
    const latest = await call(op, "artifact_publish", { artifact_id: id, target: "app", version: "latest" });
    assert.equal(latest.err, null, latest.err);
    assert.deepEqual([latest.data.publication.mode, latest.data.publication.version], ["latest", 2]);
    assert.equal((await store.getPublication(s.db, id)).version, 2);
  } finally { await op.close(); }
});

test("#216 L1: follow-latest never shows a version above the owner's current version", async () => {
  const id = await ownerArtifact("Current cap", 6);
  const op = await client(s.fullToken);
  try {
    assert.equal((await call(op, "artifact_publish", { artifact_id: id, target: "app", version: "latest" })).data.publication.version, 6);
    // v5 is proposed (a stale base or a round's proposal writes exactly this row)...
    await s.db.execute({ sql: "UPDATE artifact_versions SET state='proposed' WHERE artifact_id=? AND n=5", args: [id] });
    // ...and the owner accepts it: decideProposed moves current_version BACK to 5 and v6 becomes past.
    assert.deepEqual(await store.decideProposed(s.db, { artifactId: id, n: 5, accept: true, actor: { kind: "session" } }), { current: 5 });
    assert.equal(Number((await s.db.execute({ sql: "SELECT current_version AS c FROM artifacts WHERE id=?", args: [id] })).rows[0].c), 5);
    assert.equal((await s.db.execute({ sql: "SELECT state FROM artifact_versions WHERE artifact_id=? AND n=6", args: [id] })).rows[0].state, "past");
    assert.equal(await store.newestApprovedVersion(s.db, id), 5, "the one rule never returns a number above current_version");
    assert.equal((await store.getPublication(s.db, id)).version, 5, "the published page follows current_version, never MAX(n)");
    assert.equal((await call(op, "artifact_publish", { artifact_id: id, target: "app", version: "latest" })).data.publication.version, 5);
  } finally { await op.close(); }
});

test("#216 L1: prune keeps exactly the version getPublication reports, even when the newest is flagged", async () => {
  const id = await ownerArtifact("Prune follow-latest", 10);
  const { _overrideLimitsForTest } = await import("../bundles/artifacts/server/limits.js");
  // Below the history cap, so only the keep clause (not the count) can spare the shown version.
  const restore = _overrideLimitsForTest({ versionsKept: 2 });
  const op = await client(s.fullToken);
  try {
    assert.equal((await call(op, "artifact_publish", { artifact_id: id, target: "app", version: "latest" })).err, null);
    await store.flagVersion(s.db, { artifactId: id, n: 10, reason: "frame_escape", actor: { kind: "session" } });
    const shown = (await store.getPublication(s.db, id)).version;
    assert.equal(shown, 9, "follow-latest skips the flagged newest version");
    await store.prune(s.db, id);
    assert.equal((await store.getPublication(s.db, id)).version, shown);
    assert.ok(await store.getVersion(s.db, id, shown), "prune keeps the version the publication shows");
    await store.prune(s.db, id);
    assert.ok(await store.getVersion(s.db, id, shown), "and keeps it on the next prune too");
  } finally { await op.close(); restore(); }
});

test("#216 L3: publishing is never a clean tool for a D22 session", async () => {
  const { CLEAN_MCP_TOOLS, taintsSession } = await import("../scripts/pi-bots/outside-text-tools.mjs");
  const { TOOL_CLASSES } = await import("../bundles/artifacts/server/mcp.js");
  assert.ok(!CLEAN_MCP_TOOLS.includes("mcp__artifacts__artifact_publish"), "a bot can never publish, so the call must taint");
  assert.equal(taintsSession("mcp__artifacts__artifact_publish"), true);
  assert.deepEqual([...CLEAN_MCP_TOOLS].sort(), Object.keys(TOOL_CLASSES).filter((n) => n !== "artifact_publish").map((n) => "mcp__artifacts__" + n).sort());
});

test("#216 L4: the publish tool's version sentence names the real rule", async () => {
  const op = await client(s.fullToken);
  try {
    const { tools } = await op.listTools();
    const t = tools.find((x) => x.name === "artifact_publish");
    assert.ok(t, "artifact_publish is registered");
    assert.ok(t.description.includes('version: a number, or "latest" to follow the newest clean version up to the current one; omitted, the default mode applies.'), t.description);
  } finally { await op.close(); }
});

// ─── #216 after rebase: positive owner identification (`isOwner`), not "not a bot" ───────

/** An in-memory artifacts server whose every call is attributed to `actor` (the `/session` door's
 *  shape: the actor is handed in, never read from a header), and a client driving it. */
async function inMemoryArtifacts(actor) {
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const server = createArtifactsMcpServer({ db: s.db, blobs: s.blobs, McpServer, z, renderDeps: { markdownBlocks },
    onVersion: async () => {}, onRoundDone: async () => {}, emitExternal: async () => ({ delivered: true }), cardMadeByOwner: async () => false,
    actorFor: () => actor });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const c = new Client({ name: "artifacts-publish-test", version: "0" });
  await server.connect(serverSide);
  await c.connect(clientSide);
  const closeClient = c.close.bind(c);
  c.close = async () => { try { await closeClient(); } finally { try { await server.close(); } catch {} } };
  return c;
}

test("#216: a grant actor is refused by publish and unpublish, and a positive owner actor publishes", async () => {
  const id = await ownerArtifact("Owner rule");
  const grant = { kind: "grant", id: "g1", projectId: 1 };
  // The store refuses both verbs for a connected session's grant, before any read of the artifact.
  await assert.rejects(store.publishArtifact(s.db, { artifactId: id, target: "app", actor: grant }), (e) => e.code === "forbidden");
  await assert.rejects(store.unpublishArtifact(s.db, { artifactId: id, target: "app", actor: grant }), (e) => e.code === "forbidden");
  assert.equal((await pubs(id)).length, 0, "a refused grant wrote nothing");
  // The tool refuses it too, on both verbs, before it reaches the store.
  const asGrant = await inMemoryArtifacts(grant);
  try {
    assert.match(String((await call(asGrant, "artifact_publish", { artifact_id: id, target: "app" })).err), /^\[forbidden\]/);
    assert.match(String((await call(asGrant, "artifact_publish", { artifact_id: id, target: "app", unpublish: true })).err), /^\[forbidden\]/);
  } finally { await asGrant.close(); }
  assert.equal((await pubs(id)).length, 0, "the tool's refusals wrote nothing either");
  // A positive `owner` actor (the gateway's authenticated mounts) is the operator: both accept it.
  const pub = await store.publishArtifact(s.db, { artifactId: id, target: "app", actor: { kind: "owner" } });
  assert.deepEqual([pub.mode, pub.version, pub.targets.map((t) => t.target)], ["pinned", 1, ["app"]]);
  assert.deepEqual({ ...(await row(id)) }, { published_version: 1, published_mode: "pinned" });
  const asOwner = await inMemoryArtifacts({ kind: "owner" });
  try {
    const un = await call(asOwner, "artifact_publish", { artifact_id: id, target: "app", unpublish: true });
    assert.equal(un.err, null, un.err);
    assert.deepEqual(un.data, { unpublished: true, publication: null });
    const again = await call(asOwner, "artifact_publish", { artifact_id: id, target: "app" });
    assert.equal(again.err, null, again.err);
    assert.deepEqual(again.data.publication, { mode: "pinned", version: 1, targets: [{ target: "app", name: "Owner rule", icon: null }] });
  } finally { await asOwner.close(); }
  assert.deepEqual((await audits(id)).map((a) => [a.action, a.actor_kind]), [["publish", "owner"], ["unpublish", "owner"], ["publish", "owner"]]);
});
