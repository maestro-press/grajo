// A report artifact that draws a PRIVATE boundary layer never reaches a bot, a feedback round or a connected
// session.
//
// The reports side already keeps a private set off every public surface (`reports/private-layers.js`,
// `reports/links.js`). This file pins the ARTIFACTS side of the same rule, which is a different path: a
// report's document is an artifact in the artifacts bundle, so a bot granted it, a feedback round sent with
// it, or a connected session reading it would hand over the drawn map. The judgement is re-made at each of
// those moments (`servers/gateway/reports/layer-privacy.js`), from the artifact's OWN reports:
//
//   - its report's recipe as it stands now, and
//   - each run that wrote a version, by the `privateLayers` flag its sealed record carries and by the
//     recipe revision that run ran (so a set that only became private later is refused too);
//
// and an ordinary artifact — and an ordinary report artifact — is untouched.
//
// Harness: a real init-db'd scratch crow.db copied per test, the artifacts bundle's own tables and blob store,
// the bundle's own `deliverRound`, real panel routes over HTTP (the shape tests/artifacts-panel-routes.test.js
// uses) and the bundle's own MCP tools driven directly through a fake McpServer (the tools only ever call
// `server.tool`). Nothing starts a bot and nothing sends a mail.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import { z } from "zod";

const root = mkdtempSync(join(tmpdir(), "boundary-set-private-artifacts-"));
process.env.CROW_DATA_DIR = join(root, "master");
process.env.CROW_HOME = join(root, "home");
delete process.env.CROW_DB_PATH;
process.env.CROW_TASKS_DB_PATH = join(root, "master", "tasks.db");
mkdirSync(process.env.CROW_HOME, { recursive: true });
const REPO = new URL("..", import.meta.url).pathname;
const MASTER = join(root, "master", "crow.db");
const FIXTURES = new URL("./fixtures/boundaries/", import.meta.url).pathname;

const { createDbClient } = await import("../servers/db.js");
const { boundaryDirFor } = await import("../servers/shared/boundary-sets.js");
const { markdownBlocks } = await import("../servers/blog/renderer.js");
// A fixture bot row is UNSEALED, and the panel's own `enabledVerifiedBot` refuses an unsealed row on a
// converted box. This file's home predates the era, so its seeded `pi_bot_defs` rows verify as `pre-era`
// (`servers/shared/bot-def-mac.js`), exactly like the rows a real pre-upgrade install carries.
const { markBotDefPreEra } = await import("./helpers/bot-def-pre-era.mjs");
const { csrfMiddleware } = await import("../servers/gateway/dashboard/shared/csrf.js");
const { csrfTokenFor } = await import("./helpers/csrf-token.mjs");
const runtime = await import("../servers/gateway/artifact-origin/runtime.js");
const policy = await import("../servers/gateway/artifact-origin/policy.js");
const { createLocalBlobStore } = await import("../bundles/artifacts/server/blob-store.js");
const { initArtifactsTables } = await import("../bundles/artifacts/server/init-tables.js");
const store = await import("../bundles/artifacts/server/store.js");
const comments = await import("../bundles/artifacts/server/comments.js");
const { deliverRound } = await import("../bundles/artifacts/server/delivery.js");
const { createArtifactsMcpServer } = await import("../bundles/artifacts/server/mcp.js");
const artifactsRouter = (await import("../bundles/artifacts/panel/routes.js")).default;
const { PRIVATE_LAYER } = await import("../servers/gateway/reports/layer-privacy.js");
const {
  SEAL_UNREADABLE, VERSION_UNSEALED, artifactPrivateLayerRefusal,
} = await import("../servers/gateway/reports/layer-privacy.js");
const { mailSealKey } = await import("../servers/gateway/reports/mail-seal.js");
const { saveRecipe } = await import("../servers/gateway/reports/store.js");
const { sealRunMail } = await import("../servers/gateway/reports/mail-seal.js");

const PROJECT = 7;
const RUN_ID = "rrn-0123456789abcdef";
const T0 = 1_700_000_000_000;
const ORDINARY = "districts";
const PRIVATE = "subdivisions-mcad";
const CSRF_SESSION = "good";
const CSRF = csrfTokenFor(CSRF_SESSION);

const open = [];

after(() => {
  for (const db of open) { try { db.close(); } catch { /* closed */ } }
  rmSync(root, { recursive: true, force: true });
});

before(() => {
  mkdirSync(join(root, "master"), { recursive: true });
  markBotDefPreEra(process.env.CROW_HOME);
  execFileSync(process.execPath, ["scripts/init-db.js"], {
    env: { ...process.env, CROW_DATA_DIR: join(root, "master") },
    stdio: "pipe",
    cwd: REPO,
  });
});

/* --------------------------------------------------------------------------------- the harness */

/** One boundary set in a project's own folder, with (or without) the private audience. */
function writeSet(projectId, id, audience = null) {
  const dir = boundaryDirFor(projectId);
  mkdirSync(dir, { recursive: true });
  const fixture = JSON.parse(readFileSync(join(FIXTURES, "choropleth-3.provenance.json"), "utf8"));
  const receipt = { ...fixture, id, ...(audience ? { audience } : {}) };
  writeFileSync(join(dir, `${id}.provenance.json`), JSON.stringify(receipt), "utf8");
  writeFileSync(join(dir, `${id}.geojson`), readFileSync(join(FIXTURES, "choropleth-3.geojson")));
}

/** A `layered_map` recipe naming one set. */
function mapRecipe(setId) {
  return {
    blocks: [{
      id: "m1",
      type: "layered_map",
      settings: { title: "Search area", layers: [{ boundarySet: setId, style: "outline", label: setId }] },
    }],
  };
}

/** No map at all. */
const PLAIN_RECIPE = Object.freeze({ blocks: [] });

/** A report id in the store's own shape (`rpt-` and 16 hex characters), derived from a label. */
function reportIdFor(label) {
  return `rpt-${createHash("sha256").update(label).digest("hex").slice(0, 16)}`;
}

/** A run id in the store's own shape (`rrn-` and 16 hex characters), derived from a label. */
function runIdFor(label) {
  return `rrn-${createHash("sha256").update(`run:${label}`).digest("hex").slice(0, 16)}`;
}

let n = 0;

/** A fresh copy of the init-db'd database, with the artifacts tables, one project and one bot def. */
async function freshDb() {
  const dir = join(root, "t" + (++n));
  mkdirSync(dir);
  const crow = join(dir, "crow.db");
  copyFileSync(MASTER, crow);
  const db = createDbClient(crow);
  open.push(db);
  await initArtifactsTables(db);
  await db.execute({
    sql: "INSERT INTO project_spaces (id, uuid, slug, name) VALUES (?, ?, ?, ?)",
    args: [PROJECT, "a".repeat(32), "weekly-listings", "Weekly listings"],
  });
  await db.execute({
    sql: "INSERT INTO pi_bot_defs (bot_id, display_name, definition, enabled, project_id) VALUES (?, ?, ?, 1, ?)",
    args: ["bobby", "Bobby", JSON.stringify({ tools: { crow_mcp: ["artifacts"] }, project_id: PROJECT }), PROJECT],
  });
  writeSet(PROJECT, ORDINARY);
  writeSet(PROJECT, PRIVATE);
  return db;
}

/** An artifacts bundle store over a local blob directory. */
async function blobsFor(label) {
  const dir = join(root, "blobs-" + label);
  mkdirSync(dir, { recursive: true });
  return createLocalBlobStore(dir);
}

/**
 * One REPORT artifact: an artifact of `type`, a report row over `recipe` (its head, saved through the store
 * so `report_recipe_revisions` carries it), a finished run that recorded the revision it ran, the version
 * mapping row the bridge writes — and the run's mail seal.
 */
async function reportArtifact(db, {
  label = "r", type = "document", recipe = mapRecipe(ORDINARY), privateLayers = false, run = true,
  boundarySets = null, source = { markdown: "# Weekly listings" }, blobs = null,
  actor = { kind: "session" },
} = {}) {
  const blobStore = blobs ?? await blobsFor(label);
  const art = await store.createArtifact(db, blobStore, {
    title: "Weekly listings", type, source, actor,
  }, { markdownBlocks });
  const reportId = reportIdFor(label);
  await db.execute({
    sql: `INSERT INTO reports (id, project_id, owner, title, status, recipe_json, recipe_rev, delivery_mode,
                               comment_tier_default, created_at, updated_at)
          VALUES (?, ?, 'owner', 'Weekly listings', 'live', '{"blocks":[]}', 0, 'crow_only', 'c', ?, ?)`,
    args: [reportId, PROJECT, T0, T0],
  });
  const saved = await saveRecipe(db, { reportId, recipe, authorKind: "owner" });
  if (run) {
    const runId = runIdFor(label);
    await db.execute({
      sql: `INSERT INTO report_runs (id, report_id, "trigger", requested_by, status, recipe_rev, created_at)
            VALUES (?, ?, 'manual', 'owner', 'ok', ?, ?)`,
      args: [runId, reportId, saved.rev, T0],
    });
    await sealRunMail(db, {
      reportId, runId, trigger: "manual", requestedBy: "owner", title: "Weekly listings",
      projectId: PROJECT, deliveryMode: "crow_only", commentTierDefault: "c", status: "ok",
      artifactId: art.id, n: art.versionN, markdown: source.markdown ?? null, filesJson: "[]",
      allowedLinksJson: "[]", recipeRev: saved.rev, privateLayers, ...(boundarySets ? { boundarySets } : {}), now: T0,
    });
    await db.execute({
      sql: `INSERT INTO report_versions (artifact_id, n, report_id, run_id, "trigger", allowed_links_json, created_at)
            VALUES (?, ?, ?, ?, 'manual', '[]', ?)`,
      args: [art.id, art.versionN, reportId, runId, T0],
    });
  }
  return { art, reportId, rev: saved.rev, blobs: blobStore };
}

/** An ordinary artifact: a page a bot made, with no reports half at all. */
async function plainArtifact(db, { label = "p", actor = { kind: "bot", id: "bobby" } } = {}) {
  const blobs = await blobsFor(label);
  return store.createArtifact(db, blobs, {
    title: "A page", type: "page", source: { html: "<p>x</p>" }, actor,
  }, {});
}

/** File one artifact into a project's `shell_items` (the connected session's own scope rule). */
async function fileInProject(db, artifactId, projectId = PROJECT) {
  await db.execute({
    sql: `INSERT INTO shell_items (item_kind, item_ref, project_id, set_by) VALUES ('artifact', ?, ?, 'operator')`,
    args: [artifactId, projectId],
  });
}

/** A round row as the route leaves it before delivery: pending, one bot, untrusted unless the test says so. */
async function addRound(db, artifactId, { status = "pending", untrusted = 0, botId = "bobby" } = {}) {
  const inserted = await db.execute({
    sql: `INSERT INTO artifact_rounds (artifact_id, bot_id, base_version, thread_ids_json, status, untrusted_input)
          VALUES (?, ?, 1, '[]', ?, ?)`,
    args: [artifactId, botId, status, untrusted],
  });
  return Number(inserted.lastInsertRowid);
}

/* --------------------------------------------------------------------- the judgement itself */

test("an ordinary artifact is not a report's, and an ordinary report artifact draws nothing private", async () => {
  const db = await freshDb();
  const page = await plainArtifact(db);
  assert.equal(await store.grantSeesArtifact(db, { kind: "grant", id: "g1", projectId: PROJECT }, page.id), false,
    "not filed in the project yet, so the scope rule alone answers no");
  await fileInProject(db, page.id);
  assert.equal(await store.grantSeesArtifact(db, { kind: "grant", id: "g1", projectId: PROJECT }, page.id), true);

  const ordinary = await reportArtifact(db, { label: "ord" });
  await fileInProject(db, ordinary.art.id);
  assert.equal(await store.grantSeesArtifact(db, { kind: "grant", id: "g1", projectId: PROJECT }, ordinary.art.id), true,
    "a report artifact over an ordinary set is an ordinary artifact");
});

test("a sealed private-layer run keeps a report artifact away from a connected session", async () => {
  const db = await freshDb();
  const { art } = await reportArtifact(db, { label: "priv", privateLayers: true });
  await fileInProject(db, art.id);
  assert.equal(await store.grantSeesArtifact(db, { kind: "grant", id: "g1", projectId: PROJECT }, art.id), false);
  const listed = await store.listArtifacts(db, { kind: "grant", id: "g1", projectId: PROJECT });
  assert.deepEqual(listed.map((r) => r.id), [], "not listed");
});

test("a set that became private AFTER the run was sealed is withheld too", async () => {
  const db = await freshDb();
  const { art, reportId } = await reportArtifact(db, { label: "later" });
  await fileInProject(db, art.id);
  const grant = { kind: "grant", id: "g1", projectId: PROJECT };
  assert.equal(await store.grantSeesArtifact(db, grant, art.id), true);
  // `boundary-set add … --private --replace` over the set the recipe draws.
  writeSet(PROJECT, ORDINARY, "private");
  assert.equal(await store.grantSeesArtifact(db, grant, art.id), false);
  assert.deepEqual((await store.listArtifacts(db, grant)).map((r) => r.id), []);
  void reportId;
});

test("a report whose recipe cannot be read is withheld (fail closed)", async () => {
  const db = await freshDb();
  const { art, reportId } = await reportArtifact(db, { label: "bad" });
  await fileInProject(db, art.id);
  await db.execute({ sql: "UPDATE reports SET recipe_json = 'not json' WHERE id = ?", args: [reportId] });
  assert.equal(await store.grantSeesArtifact(db, { kind: "grant", id: "g1", projectId: PROJECT }, art.id), false);
});

/* ------------------------------------------------------------------------ the connected session's tools */

/**
 * The bundle's MCP tools, driven directly: `createArtifactsMcpServer` only ever calls `server.tool(...)`, so a
 * fake server that records the handlers is the whole seam. `actorFor` answers the GRANT actor, exactly as the
 * `/session/artifacts` mount does (servers/gateway/session-grant-doors.js).
 */
function grantTools(db, blobs, grant) {
  const tools = new Map();
  class FakeMcpServer {
    tool(name, _description, _schema, handler) { tools.set(name, handler); }
  }
  createArtifactsMcpServer({
    db, blobs, McpServer: FakeMcpServer, z, renderDeps: { markdownBlocks },
    actorFor: () => grant, emitExternal: async () => ({ delivered: true }),
  });
  const call = async (name, args) => {
    const reply = await tools.get(name)(args, {});
    if (reply?.isError) return { err: String(reply.content?.[0]?.text ?? "error"), data: null };
    const raw = reply?.content?.[0]?.text;
    return { err: null, data: raw == null ? null : JSON.parse(raw) };
  };
  return { call, tools };
}

test("artifact_get / artifact_list / artifact_find withhold it from a connected session", async () => {
  const db = await freshDb();
  const blobs = await blobsFor("grant-tools");
  const granted = await reportArtifact(db, { label: "gpriv", privateLayers: true, blobs });
  const ordinary = await reportArtifact(db, { label: "gord", blobs });
  const page = await plainArtifact(db, { label: "gpage" });
  for (const id of [granted.art.id, ordinary.art.id, page.id]) await fileInProject(db, id);

  const grant = { kind: "grant", id: "g1", projectId: PROJECT, label: "connected session" };
  const { call } = grantTools(db, blobs, grant);

  const got = await call("artifact_get", { artifact_id: granted.art.id });
  assert.ok(got.err, "a get is refused until the owner allows it for this session");
  assert.match(got.err, /The owner has to allow this report's private map layers for you first; they have been asked\./);

  const listed = await call("artifact_list", {});
  const ids = (listed.data || []).map((r) => r.id);
  assert.ok(!ids.includes(granted.art.id), "it is not listed");
  assert.ok(ids.includes(ordinary.art.id), "the ordinary report artifact still is");
  assert.ok(ids.includes(page.id), "and so is an ordinary page");

  const found = await call("artifact_find", { ref: "Weekly" });
  const named = found.data?.candidates ? found.data.candidates.map((r) => r.id) : [found.data?.artifact?.id];
  assert.ok(!named.includes(granted.art.id), "a find never names it");

  // Same actor, same store: nothing was withheld from the owner this whole time.
  assert.equal(await store.grantSeesArtifact(db, { kind: "grant", id: "g2", projectId: PROJECT }, ordinary.art.id), true);
});

/* ---------------------------------------------------------------------------------- delivery */

/** A fake interactive engine: it records spawns and refuses nothing. */
function fakeEngine(spawns) {
  return {
    async list() { return []; },
    async spawn(options) { spawns.push(options); return { sessionId: "s1", threadId: "perchlive-x" }; },
    async message() {},
    async stop() {},
  };
}

test("deliverRound refuses a private-layer report artifact before any text leaves", async () => {
  const db = await freshDb();
  const { art } = await reportArtifact(db, { label: "deliver", privateLayers: true });
  const roundId = await addRound(db, art.id);
  const spawns = [];
  const out = await deliverRound(db, { id: roundId, status: "pending" }, {
    engine: fakeEngine(spawns), botDef: { tools: { crow_mcp: ["artifacts"] } }, choice: "new-session",
  });
  assert.equal(out.status, "failed");
  assert.equal(out.error, PRIVATE_LAYER);
  assert.equal(spawns.length, 0, "no session was spawned, so no text left");
  const row = (await db.execute({ sql: "SELECT status FROM artifact_rounds WHERE id = ?", args: [roundId] })).rows[0];
  assert.equal(row.status, "failed", "the round is settled failed with that reason");
});

test("deliverRound still delivers an ordinary artifact's round", async () => {
  const db = await freshDb();
  const { art } = await reportArtifact(db, { label: "deliverOk" });
  const roundId = await addRound(db, art.id);
  const spawns = [];
  const out = await deliverRound(db, { id: roundId, status: "pending" }, {
    engine: fakeEngine(spawns), botDef: { tools: { crow_mcp: ["artifacts"] } }, choice: "new-session",
  });
  assert.equal(out.status, "working", JSON.stringify(out));
  assert.equal(spawns.length, 1);
});

/* ------------------------------------------------------------------------------ the panel routes */

/**
 * The artifacts panel over real HTTP, with an owner session: the shape tests/artifacts-panel-routes.test.js
 * uses, over the same scratch database a test built.
 */
async function panelFor(db, blobs) {
  runtime._resetForTest();
  runtime._setInfoForTest({ baseUrl: "https://artifacts.example.ts.net", port: 0, configured: true });
  const dashboardAuth = (req, res, next) => (/crow_session=good/.test(req.headers.cookie || "")
    ? next() : res.status(401).json({ error: "login" }));
  const app = express();
  app.use(artifactsRouter(dashboardAuth, {
    db, blobs, runtime, policy, csrf: csrfMiddleware, renderDeps: { markdownBlocks },
    engine: fakeEngine([]),
    loadBotDef: async () => ({ tools: { crow_mcp: ["artifacts"] } }),
    createBoardCard: null,
    notify: async () => null,
    emitExternal: async () => ({ delivered: true }),
  }));
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const port = server.address().port;
  const request = (method, path, body) => new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const headers = {
      "content-type": "application/json", cookie: `crow_session=${CSRF_SESSION}`,
      "x-crow-csrf": CSRF, origin: `http://127.0.0.1:${port}`,
    };
    const req = http.request({ host: "127.0.0.1", port, path, method, headers }, (res) => {
      let text = "";
      res.on("data", (chunk) => { text += chunk; });
      res.on("end", () => {
        let json = null;
        try { json = JSON.parse(text); } catch { json = null; }
        resolve({ status: res.statusCode, body: json });
      });
    });
    req.on("error", reject);
    if (data) req.write(data);
    req.end();
  });
  return {
    request,
    close: async () => { server.closeAllConnections?.(); await new Promise((r) => server.close(r)); },
  };
}

test("the owner's bot grant asks first, and only the digest answer grants", async () => {
  // CHANGED (round 3, item 3): NO PATH WRITES A RELEASE BY ITSELF. The owner's press is a QUESTION until they
  // answer it with the digest of what they were shown.
  const db = await freshDb();
  const blobs = await blobsFor("panel-access");
  writeSet(PROJECT, PRIVATE, "private");
  const refused = await reportArtifact(db, {
    label: "accPriv", privateLayers: true, boundarySets: [PRIVATE], recipe: mapRecipe(PRIVATE), blobs,
  });
  const allowed = await reportArtifact(db, { label: "accOk", blobs });
  const panel = await panelFor(db, blobs);
  try {
    const asked = await panel.request("POST", `/api/artifacts/${refused.art.id}/access`, { botId: "bobby" });
    assert.equal(asked.status, 409, JSON.stringify(asked.body));
    assert.equal(asked.body?.error, "private_layer_choice");
    assert.deepEqual(asked.body?.destinations, ["bot:bobby"]);
    assert.match(asked.body?.digest, /^[0-9a-f]{64}$/);
    assert.deepEqual(asked.body?.layers.map((l) => l.id), [PRIVATE], "the layers come from the verified seal");
    assert.equal((await db.execute({
      sql: "SELECT COUNT(*) AS n FROM artifact_bot_access WHERE artifact_id = ?", args: [refused.art.id],
    })).rows[0].n, 0, "nothing was granted");
    assert.equal((await db.execute({
      sql: "SELECT COUNT(*) AS n FROM report_state WHERE report_id = ? AND key LIKE 'private_release:%'",
      args: [refused.reportId],
    })).rows[0].n, 0, "and no release was written");

    // A stale answer writes nothing.
    const stale = await panel.request("POST", `/api/artifacts/${refused.art.id}/access`, {
      botId: "bobby", privateLayerChoice: { digest: "0".repeat(64), destinations: ["bot:bobby"] },
    });
    assert.equal(stale.status, 409, JSON.stringify(stale.body));
    assert.equal(stale.body?.error, "content_changed");
    assert.equal((await db.execute({
      sql: "SELECT COUNT(*) AS n FROM artifact_bot_access WHERE artifact_id = ?", args: [refused.art.id],
    })).rows[0].n, 0, "still nothing granted");

    // The owner's own answer: the release is sealed for THAT bot, and the grant goes ahead.
    const ok = await panel.request("POST", `/api/artifacts/${refused.art.id}/access`, {
      botId: "bobby",
      privateLayerChoice: { digest: asked.body.digest, destinations: asked.body.destinations },
    });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body?.granted, "bobby");
    assert.equal((await db.execute({
      sql: "SELECT COUNT(*) AS n FROM artifact_bot_access WHERE artifact_id = ?", args: [refused.art.id],
    })).rows[0].n, 1, "the grant row was written");
    assert.equal(await artifactPrivateLayerRefusal(db, refused.art.id, {
      nonOwner: true, destination: "bot:bobby",
    }), null, "and the bot's own read finds the release");

    const plain = await panel.request("POST", `/api/artifacts/${allowed.art.id}/access`, { botId: "bobby" });
    assert.equal(plain.status, 200, JSON.stringify(plain.body));
    assert.equal(plain.body?.granted, "bobby");
  } finally {
    await panel.close();
    runtime._resetForTest();
  }
});

test("the owner's own feedback round asks first, then starts with the digest answer", async () => {
  // CHANGED (round 3, item 3): a round hands the artifact to a bot, so it asks the OWNER first and starts
  // only on their answer. The bot it asks about is the one the OWNER named — never `created_by_bot`.
  const db = await freshDb();
  const blobs = await blobsFor("panel-round");
  writeSet(PROJECT, PRIVATE, "private");
  const asked = await reportArtifact(db, {
    label: "rndPriv", privateLayers: true, boundarySets: [PRIVATE], recipe: mapRecipe(PRIVATE), blobs,
    actor: { kind: "bot", id: "bobby" },
  });
  const allowed = await reportArtifact(db, { label: "rndOk", blobs, actor: { kind: "bot", id: "bobby" } });
  const panel = await panelFor(db, blobs);
  try {
    const thread = await comments.addThread(db, {
      artifactId: asked.art.id, versionN: 1, anchor: { kind: "whole" }, text: "please change this",
      author: { kind: "owner" },
    });
    const roundsNow = async () => Number((await db.execute({
      sql: "SELECT COUNT(*) AS n FROM artifact_rounds WHERE artifact_id = ?", args: [asked.art.id],
    })).rows[0].n);
    const refused = await panel.request("POST", `/api/artifacts/${asked.art.id}/rounds`,
      { include: [Number(thread.threadId)], choice: "new-session", kind: "round", botId: "bobby" });
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.equal(refused.body?.error, "private_layer_choice");
    assert.equal(await roundsNow(), 0, "the round was NOT started");

    const ok = await panel.request("POST", `/api/artifacts/${asked.art.id}/rounds`, {
      include: [Number(thread.threadId)], choice: "new-session", kind: "round", botId: "bobby",
      privateLayerChoice: { digest: refused.body.digest, destinations: refused.body.destinations },
    });
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    assert.equal(await roundsNow(), 1, "the round row was written on the owner's answer");

    // A round that names NO bot cannot take a release: `created_by_bot` is bot-writable, so it is never the bot
    // a release is written for (round 3, item 3).
    const unnamed = await panel.request("POST", `/api/artifacts/${asked.art.id}/rounds`,
      { include: [Number(thread.threadId)], choice: "new-session", kind: "round" });
    assert.equal(unnamed.status, 400, JSON.stringify(unnamed.body));
    assert.equal(unnamed.body?.error, "bad_request");
    assert.equal(await roundsNow(), 1, "and no round was started");

    const thread2 = await comments.addThread(db, {
      artifactId: allowed.art.id, versionN: 1, anchor: { kind: "whole" }, text: "please change this",
      author: { kind: "owner" },
    });
    const ok2 = await panel.request("POST", `/api/artifacts/${allowed.art.id}/rounds`,
      { include: [Number(thread2.threadId)], choice: "new-session", kind: "round" });
    assert.equal(ok2.status, 201, JSON.stringify(ok2.body));
  } finally {
    await panel.close();
    runtime._resetForTest();
  }
});

/* ------------------------------------------------------- a bot's EXISTING access (fix round 3) */

/**
 * The bundle's MCP tools as ONE verified bot: the same fake server `grantTools` uses, driven by the actor a
 * real mount resolves for a signed bot (mcp.js's `tool` wrapper only ever reads `actorFor(extra)`).
 */
function botTools(db, blobs, actor) {
  const tools = new Map();
  class FakeMcpServer {
    tool(name, _description, _schema, handler) { tools.set(name, handler); }
  }
  createArtifactsMcpServer({
    db, blobs, McpServer: FakeMcpServer, z, renderDeps: { markdownBlocks },
    actorFor: () => actor, emitExternal: async () => ({ delivered: true }),
  });
  const call = async (name, args) => {
    const reply = await tools.get(name)(args, {});
    if (reply?.isError) return { err: String(reply.content?.[0]?.text ?? "error"), data: null };
    const raw = reply?.content?.[0]?.text;
    return { err: null, data: raw == null ? null : JSON.parse(raw) };
  };
  return { call, tools };
}

/** Grant a bot the artifact the way the owner's own grant route writes it (a row, nothing more). */
async function grantBot(db, artifactId, botId = "bobby") {
  await db.execute({ sql: "INSERT OR IGNORE INTO artifact_bot_access (artifact_id, bot_id) VALUES (?, ?)", args: [artifactId, botId] });
}

/** How many grant rows an artifact still holds: the refusal never deletes one. */
async function grantRows(db, artifactId) {
  const rows = (await db.execute({ sql: "SELECT bot_id FROM artifact_bot_access WHERE artifact_id = ?", args: [artifactId] })).rows;
  return rows.map((r) => r.bot_id);
}

test("a bot granted BEFORE the set became private is refused: no get, no comments, no list, no find", async () => {
  const db = await freshDb();
  const blobs = await blobsFor("bot-grant");
  const { art } = await reportArtifact(db, { label: "botGrant", blobs });
  const page = await plainArtifact(db, { label: "botPage" });
  await grantBot(db, art.id);
  const actor = { kind: "bot", id: "bobby", thread: "perchlive-bot-grant", gateway: "perch" };
  const { call } = botTools(db, blobs, actor);

  // The grant works while the set is ordinary.
  assert.equal(await store.canAccess(db, actor, await store.getArtifact(db, art.id)), true);
  assert.equal((await call("artifact_get", { artifact_id: art.id })).data?.id, art.id);

  // `boundary-set add … --private --replace` over the set the report's recipe draws.
  writeSet(PROJECT, ORDINARY, "private");

  assert.equal(await store.canAccess(db, actor, await store.getArtifact(db, art.id)), false,
    "the bot branch refuses it like a missing artifact");
  const got = await call("artifact_get", { artifact_id: art.id });
  assert.ok(got.err, "a get hands over no version");
  assert.match(got.err, /The owner has to allow this report's private map layers for you first; they have been asked\./);
  const com = await call("artifact_comments", { artifact_id: art.id });
  assert.ok(com.err, "and no comment does either");
  assert.match(com.err, /The owner has to allow this report's private map layers for you first; they have been asked\./);

  const ids = (await call("artifact_list", {})).data.map((r) => r.id);
  assert.ok(!ids.includes(art.id), "not listed");
  assert.ok(ids.includes(page.id), "the ordinary page it owns is untouched");

  const byId = await call("artifact_find", { ref: art.id });
  assert.ok(byId.err, "a find by id finds nothing");
  assert.match(byId.err, /The owner has to allow this report's private map layers for you first; they have been asked\./);
  const byTitle = await call("artifact_find", { ref: "Weekly" });
  assert.ok(byTitle.err, "and neither does a find by its title");
  assert.match(byTitle.err, /no such artifact/);

  // NOTHING was revoked: the row is still there, and removing the private layer brings the access back.
  assert.deepEqual(await grantRows(db, art.id), ["bobby"], "the grant row is kept");
  writeSet(PROJECT, ORDINARY);
  assert.equal((await call("artifact_get", { artifact_id: art.id })).data?.id, art.id, "the same grant works again");
  assert.ok((await call("artifact_list", {})).data.map((r) => r.id).includes(art.id), "and it is listed again");
});

test("a bot that CREATED the report artifact is refused it too", async () => {
  const db = await freshDb();
  const blobs = await blobsFor("bot-creator");
  const made = await reportArtifact(db, { label: "botMade", blobs, actor: { kind: "bot", id: "bobby" } });
  const ordinary = await plainArtifact(db, { label: "creatorPage" });
  const actor = { kind: "bot", id: "bobby", thread: "perchlive-bot-creator", gateway: "perch" };
  const { call } = botTools(db, blobs, actor);
  assert.equal((await call("artifact_get", { artifact_id: made.art.id })).data?.id, made.art.id, "its own artifact while ordinary");

  writeSet(PROJECT, ORDINARY, "private");
  const got = await call("artifact_get", { artifact_id: made.art.id });
  assert.ok(got.err, "the creator branch is refused as well");
  assert.match(got.err, /The owner has to allow this report's private map layers for you first; they have been asked\./);
  assert.ok((await call("artifact_comments", { artifact_id: made.art.id })).err);
  const listed = (await call("artifact_list", {})).data.map((r) => r.id);
  assert.ok(!listed.includes(made.art.id), "its own report artifact is not listed");
  assert.ok(listed.includes(ordinary.id), "an ordinary artifact it made still is");

  // A run SEALED private from the start is refused the same way, with no receipt change at all.
  const sealed = await reportArtifact(db, {
    label: "botSealed", blobs, privateLayers: true, actor: { kind: "bot", id: "bobby" },
  });
  assert.equal(await store.canAccess(db, actor, await store.getArtifact(db, sealed.art.id)), false);
  assert.match((await call("artifact_get", { artifact_id: sealed.art.id })).err, /The owner has to allow this report's private map layers for you first; they have been asked\./);
});

test("a report artifact whose report cannot be judged is refused (fail closed)", async () => {
  const db = await freshDb();
  const blobs = await blobsFor("bot-failclosed");
  const { art, reportId } = await reportArtifact(db, { label: "botBad", blobs });
  await grantBot(db, art.id);
  const actor = { kind: "bot", id: "bobby", thread: "perchlive-bot-bad", gateway: "perch" };
  assert.equal(await store.canAccess(db, actor, await store.getArtifact(db, art.id)), true);
  // The report row is gone: nothing can prove what the run drew, so the bot gets nothing. The run's own
  // sealed record is still there, so the refusal is the fail-closed judgement, not a missing record.
  const sealed = (await db.execute({ sql: "SELECT value_json FROM report_state WHERE report_id = ?", args: [reportId] })).rows;
  assert.equal(sealed.length, 1, "the run's sealed record is still there");
  await db.execute({ sql: "DELETE FROM reports WHERE id = ?", args: [reportId] });
  assert.equal(await store.canAccess(db, actor, await store.getArtifact(db, art.id)), false);
  const { call } = botTools(db, blobs, actor);
  assert.match((await call("artifact_get", { artifact_id: art.id })).err, /The owner has to allow this report's private map layers for you first; they have been asked\./);
});

/* ------------------------------------------------- the link request a bot already asked for */

/** A pending `artifact_attach` request, the row the owner's decide route reads. */
async function linkRequest(db, artifactId, thread, botId = "bobby") {
  const out = await db.execute({
    sql: "INSERT INTO artifact_link_requests (artifact_id, bot_id, thread_id) VALUES (?,?,?)",
    args: [artifactId, botId, thread],
  });
  return Number(out.lastInsertRowid);
}

async function linkRows(db, artifactId) {
  const rows = (await db.execute({
    sql: "SELECT bot_id, thread_id FROM artifact_links WHERE artifact_id = ? AND unlinked_at IS NULL", args: [artifactId],
  })).rows;
  return rows.map((r) => `${r.bot_id}:${r.thread_id}`);
}

test("accepting a bot's link request asks for the owner's answer first, and links only on the digest", async () => {
  // CHANGED (round 3, item 3): the request's `bot_id` is bot-written, so a private layer is never released for
  // it by the owner's Yes alone. The Yes is a question; the digest answer is what links.
  const db = await freshDb();
  const blobs = await blobsFor("bot-link");
  writeSet(PROJECT, PRIVATE, "private");
  const asked = await reportArtifact(db, {
    label: "linkPriv", privateLayers: true, boundarySets: [PRIVATE], recipe: mapRecipe(PRIVATE), blobs,
  });
  // A report that draws no map at all: the ordinary artifact this test leaves alone.
  const allowed = await reportArtifact(db, { label: "linkOk", blobs, recipe: PLAIN_RECIPE });
  await grantBot(db, asked.art.id);
  await grantBot(db, allowed.art.id);
  const askedReq = await linkRequest(db, asked.art.id, "perchlive-link-priv");
  const allowedReq = await linkRequest(db, allowed.art.id, "perchlive-link-ok");
  const panel = await panelFor(db, blobs);
  try {
    const statusOf = async (rid) => (await db.execute({
      sql: "SELECT status FROM artifact_link_requests WHERE id = ?", args: [rid],
    })).rows[0].status;
    const linkFree = async () => linkRows(db, asked.art.id);

    const askedOut = await panel.request("POST", `/api/artifacts/link-requests/${askedReq}/decide`, { accept: true });
    assert.equal(askedOut.status, 409, JSON.stringify(askedOut.body));
    assert.equal(askedOut.body?.error, "private_layer_choice");
    assert.deepEqual(askedOut.body?.destinations, ["bot:bobby"]);
    assert.equal(await statusOf(askedReq), "pending", "the request was NOT decided");
    assert.deepEqual(await linkFree(), [], "and nothing was linked");

    const accepted = await panel.request("POST", `/api/artifacts/link-requests/${askedReq}/decide`, {
      accept: true,
      privateLayerChoice: { digest: askedOut.body.digest, destinations: askedOut.body.destinations },
    });
    assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
    assert.equal(accepted.body?.decided, "accepted");
    assert.equal(await statusOf(askedReq), "accepted");
    assert.deepEqual(await linkFree(), ["bobby:perchlive-link-priv"]);
    assert.equal(await artifactPrivateLayerRefusal(db, asked.art.id, {
      nonOwner: true, destination: "bot:bobby",
    }), null, "the bot's own reads find the release");

    // A DECLINE is still a plain answer.
    const declined = await panel.request("POST", `/api/artifacts/link-requests/${allowedReq}/decide`, { accept: false });
    assert.equal(declined.status, 200, JSON.stringify(declined.body));
    assert.equal(declined.body?.decided, "declined");
  } finally {
    await panel.close();
    runtime._resetForTest();
  }
});

/* --------------------------------------------------- no verifiable seal: a bot is refused, the owner is not */

/**
 * One more ARTIFACT VERSION under the same artifact, mapped to no report run: the row a bot can write, and the
 * row it can delete from `report_versions` to try to turn a report artifact into an ordinary one.
 */
async function addStrayVersion(db, artifactId, n = 2) {
  await db.execute({
    sql: `INSERT INTO artifact_versions (artifact_id, n, state, files_json, source_json, size, content_hash, made_by)
          VALUES (?, ?, 'past', '[]', '{"markdown":"# stray"}', 0, 'abc', 'user')`,
    args: [artifactId, n],
  });
}

test("a report artifact whose seal row is gone is refused to a bot and still readable by the owner", async () => {
  const db = await freshDb();
  const blobs = await blobsFor("bot-no-seal");
  const { art, reportId } = await reportArtifact(db, { label: "noSeal", blobs });
  await grantBot(db, art.id);
  const actor = { kind: "bot", id: "bobby", thread: "perchlive-bot-no-seal", gateway: "perch" };
  assert.equal(await store.canAccess(db, actor, await store.getArtifact(db, art.id)), true, "the grant works");

  // The run's sealed record is gone: nothing says what it drew, so a NON-OWNER gets nothing at all.
  await db.execute({ sql: "DELETE FROM report_state WHERE report_id = ?", args: [reportId] });
  assert.equal(await store.canAccess(db, actor, await store.getArtifact(db, art.id)), false);
  const { call } = botTools(db, blobs, actor);
  assert.match((await call("artifact_get", { artifact_id: art.id })).err, /The owner has to allow this report's private map layers for you first; they have been asked\./);

  // The OWNER's own judgement of the same artifact is unchanged: an absent record is the old, recipe-based read.
  assert.equal(await artifactPrivateLayerRefusal(db, art.id), null);
  assert.equal(await artifactPrivateLayerRefusal(db, art.id, { nonOwner: true }), SEAL_UNREADABLE);
});

test("a seal a bot edited (the MAC no longer covers it) is refused, never read as clean", async () => {
  const db = await freshDb();
  const blobs = await blobsFor("bot-forged");
  const { art, reportId } = await reportArtifact(db, { label: "forged", blobs });
  await grantBot(db, art.id);
  const actor = { kind: "bot", id: "bobby", thread: "perchlive-bot-forged", gateway: "perch" };
  assert.equal(await store.canAccess(db, actor, await store.getArtifact(db, art.id)), true);

  // A bot rewrites the record. The JSON still parses and still says `privateLayers: false` — the MAC just no
  // longer covers what it says.
  const [stored] = (await db.execute({
    sql: "SELECT value_json FROM report_state WHERE report_id = ? AND key = ?",
    args: [reportId, mailSealKey(runIdFor("forged"))],
  })).rows;
  const record = JSON.parse(String(stored.value_json));
  assert.equal(record.privateLayers, undefined, "the run drew nothing private, so the key is simply absent");
  await db.execute({
    sql: "UPDATE report_state SET value_json = ? WHERE report_id = ? AND key = ?",
    args: [JSON.stringify({ ...record, title: "A different report" }), reportId, mailSealKey(runIdFor("forged"))],
  });

  assert.equal(await store.canAccess(db, actor, await store.getArtifact(db, art.id)), false,
    "a record that does not verify is not a fact to read");
  const { call } = botTools(db, blobs, actor);
  assert.match((await call("artifact_get", { artifact_id: art.id })).err, /The owner has to allow this report's private map layers for you first; they have been asked\./);
  // The owner's own read is untouched (it never consults this judgement), and the owner's GRANT judgement
  // refuses rather than guessing (the panel's own path).
  assert.equal(await store.canAccess(db, { kind: "session" }, await store.getArtifact(db, art.id)), true);
  assert.equal(await artifactPrivateLayerRefusal(db, art.id), SEAL_UNREADABLE);
});

test("a version no report_versions row maps is refused to a bot, and not to the owner", async () => {
  const db = await freshDb();
  const blobs = await blobsFor("bot-stray");
  const { art } = await reportArtifact(db, { label: "stray", blobs });
  await grantBot(db, art.id);
  const actor = { kind: "bot", id: "bobby", thread: "perchlive-bot-stray", gateway: "perch" };
  assert.equal(await store.canAccess(db, actor, await store.getArtifact(db, art.id)), true);

  // A version with no `report_versions` row (or one whose row a bot deleted): no seal accounts for it.
  await addStrayVersion(db, art.id, 2);
  assert.equal(await store.canAccess(db, actor, await store.getArtifact(db, art.id)), false);
  assert.equal(await artifactPrivateLayerRefusal(db, art.id, { nonOwner: true }), VERSION_UNSEALED);
  assert.equal(await artifactPrivateLayerRefusal(db, art.id), null, "the owner's own read is unchanged");
});

test("deleting the only mapping row does not make a report's artifact ordinary", async () => {
  const db = await freshDb();
  const blobs = await blobsFor("bot-unmapped");
  const { art, reportId } = await reportArtifact(db, { label: "unmapped", blobs });
  await grantBot(db, art.id);
  // The report names this artifact as its own, the way a go-live does (`reports.artifact_id`).
  await db.execute({ sql: "UPDATE reports SET artifact_id = ? WHERE id = ?", args: [art.id, reportId] });
  const actor = { kind: "bot", id: "bobby", thread: "perchlive-bot-unmapped", gateway: "perch" };
  assert.equal(await store.canAccess(db, actor, await store.getArtifact(db, art.id)), true);

  await db.execute({ sql: "DELETE FROM report_versions WHERE artifact_id = ?", args: [art.id] });
  assert.equal(await artifactPrivateLayerRefusal(db, art.id, { nonOwner: true }), VERSION_UNSEALED,
    "the row that said whose artifact this is was deleted, so nothing is accounted for");
  assert.equal(await store.canAccess(db, actor, await store.getArtifact(db, art.id)), false);
  assert.equal(await artifactPrivateLayerRefusal(db, art.id), null, "and the owner is not locked out of it");
});

test("a mapping row a bot added for a sealed run does not open that version", async () => {
  const db = await freshDb();
  const blobs = await blobsFor("bot-bolted");
  const { art, reportId } = await reportArtifact(db, { label: "bolted", blobs });
  await grantBot(db, art.id);
  const actor = { kind: "bot", id: "bobby", thread: "perchlive-bot-bolted", gateway: "perch" };
  assert.equal(await store.canAccess(db, actor, await store.getArtifact(db, art.id)), true);

  // Version 2 exists AND carries a `report_versions` row naming the sealed run — but the seal names version 1.
  await addStrayVersion(db, art.id, 2);
  await db.execute({
    sql: `INSERT INTO report_versions (artifact_id, n, report_id, run_id, "trigger", allowed_links_json, created_at)
          VALUES (?, 2, ?, ?, 'manual', '[]', ?)`,
    args: [art.id, reportId, runIdFor("bolted"), T0],
  });
  assert.equal(await artifactPrivateLayerRefusal(db, art.id, { nonOwner: true }), VERSION_UNSEALED);
  assert.equal(await store.canAccess(db, actor, await store.getArtifact(db, art.id)), false);
  assert.equal(await artifactPrivateLayerRefusal(db, art.id), null, "and the owner is not locked out of it");
});

test("a version whose row a bot flips to `preview` is still judged by the seal that names it", async () => {
  const db = await freshDb();
  const blobs = await blobsFor("bot-flip");
  const { art } = await reportArtifact(db, { label: "flip", blobs, privateLayers: true });
  await grantBot(db, art.id);
  const actor = { kind: "bot", id: "bobby", thread: "perchlive-bot-flip", gateway: "perch" };
  assert.equal(await store.canAccess(db, actor, await store.getArtifact(db, art.id)), false,
    "refused while the record says the run drew a private layer");

  // The bot flips the mapping row's trigger, hoping the version will then be judged as a preview (current
  // recipe only). The record names THIS version, so the record decides and the flip changes nothing.
  await db.execute({
    sql: `UPDATE report_versions SET "trigger" = 'preview' WHERE artifact_id = ?`,
    args: [art.id],
  });
  assert.equal(await artifactPrivateLayerRefusal(db, art.id, { nonOwner: true }), PRIVATE_LAYER);
  assert.equal(await store.canAccess(db, actor, await store.getArtifact(db, art.id)), false);
});

/* ------------------------------------------------------------------- the owner's strings, EN and ES */

test("the viewer's refusal is worded in English and Spanish", async () => {
  const page = readFileSync(join(REPO, "bundles/artifacts/panel/viewer-page.js"), "utf8");
  assert.match(page, /why_private_layer: "This artifact comes from a report that draws a private map layer/);
  assert.match(page, /why_private_layer: "Este artefacto viene de un informe que dibuja una capa de mapa privada/);
  const client = readFileSync(join(REPO, "bundles/artifacts/panel/static/viewer-client.js"), "utf8");
  assert.match(client, /T\["why_" \+ e\.code\]/, "the grant dialog shows the translated line, not the raw code");
  const routes = readFileSync(join(REPO, "bundles/artifacts/panel/routes.js"), "utf8");
  assert.match(routes, /private_layer: 409/, "the refusal has its own status");
});