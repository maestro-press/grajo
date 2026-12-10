// Round 3, item 3 (the panel, from the other side): NO IMPLICIT YES anywhere, a stale answer writes nothing, and
// a bot id nobody vouched for gets nothing recorded for it.
//
// The three owner gestures that hand a report artifact to a bot — accepting a bot's link request, granting a
// bot access, and a round / @mention — each answer 409 `private_layer_choice` and perform NOTHING; the owner's
// "Allow" re-posts the same action with the digest, which is re-derived and written, and only then does the
// action happen. This file pins what the boundary-set tests do not:
//   - a STALE digest on a link request and on a mention re-post is `content_changed`, with nothing written;
//   - a bot that is unknown, disabled or whose definition does not verify is refused as a bad bot id and gets
//     no release (nothing is recorded for it);
//   - the @mention round: the comment is saved, the round is NOT started, and the Allow re-post starts it.
//
// Harness: an init-db'd scratch crow.db copied per test, a home this release has CONVERTED (so an unsealed
// `pi_bot_defs` row is refused), real definitions written through the app's one writer, and the bundle's panel
// over real HTTP behind the dashboard's session and CSRF rails. Nothing starts a bot.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import express from "express";

const root = mkdtempSync(join(tmpdir(), "private-release-r3-panel-"));
process.env.CROW_DATA_DIR = join(root, "master");
process.env.CROW_HOME = join(root, "home");
delete process.env.CROW_DB_PATH;
process.env.CROW_TASKS_DB_PATH = join(root, "master", "tasks.db");
mkdirSync(process.env.CROW_HOME, { recursive: true });
mkdirSync(join(process.env.CROW_HOME, "secrets"), { recursive: true, mode: 0o700 });
const REPO = new URL("..", import.meta.url).pathname;
const MASTER = join(root, "master", "crow.db");
const BUNDLE = join(REPO, "bundles", "artifacts", "server");
const bundleImport = (f) => import(pathToFileURL(join(BUNDLE, f)).href);

const { createDbClient } = await import("../servers/db.js");
const { markdownBlocks } = await import("../servers/blog/renderer.js");
const { boundaryDirFor } = await import("../servers/shared/boundary-sets.js");
const { csrfMiddleware } = await import("../servers/gateway/dashboard/shared/csrf.js");
const { csrfTokenFor } = await import("./helpers/csrf-token.mjs");
const { writeBotDef } = await import("../servers/shared/bot-def-store.js");
const { writeBotDefEraState } = await import("../servers/shared/bot-def-mac.js");
const { forgetTokenMacKey } = await import("../servers/shared/token-mac.js");
const { saveRecipe } = await import("../servers/gateway/reports/store.js");
const { sealRunMail } = await import("../servers/gateway/reports/mail-seal.js");
const { artifactPrivateLayerRefusal } = await import("../servers/gateway/reports/layer-privacy.js");
const { initArtifactsTables } = await bundleImport("init-tables.js");
const { createLocalBlobStore } = await bundleImport("blob-store.js");
const store = await bundleImport("store.js");
const comments = await bundleImport("comments.js");
const runtime = await import("../servers/gateway/artifact-origin/runtime.js");
const artifactsRouter = (await import(pathToFileURL(join(REPO, "bundles/artifacts/panel/routes.js")).href)).default;

const PROJECT = 7;
const SET = "districts";
const T0 = 1_700_000_000_000;
const CSRF_SESSION = "good";
const CSRF = csrfTokenFor(CSRF_SESSION);

const open = [];
const servers = [];

before(() => {
  mkdirSync(join(root, "master"), { recursive: true });
  execFileSync(process.execPath, ["scripts/init-db.js"], {
    env: { ...process.env, CROW_DATA_DIR: join(root, "master") },
    stdio: "pipe",
    cwd: REPO,
  });
  // A CONVERTED box: an unsealed `pi_bot_defs` row is refused, so "unverified" is a real state here.
  forgetTokenMacKey();
  writeBotDefEraState("converted");
});

after(() => {
  for (const db of open) { try { db.close(); } catch { /* closed */ } }
  for (const server of servers) { try { server.close(); } catch { /* closed */ } }
  rmSync(root, { recursive: true, force: true });
});

let n = 0;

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
  // One verified, enabled bot with the Artifacts tools; one verified but DISABLED.
  await writeBotDef(db, {
    bot_id: "bobby", display_name: "Bobby", enabled: 1, project_id: PROJECT, mode: "insert",
    definition: { name: "Bobby", tools: { crow_mcp: ["artifacts"] }, project_id: PROJECT },
  });
  await writeBotDef(db, {
    bot_id: "sleepy", display_name: "Sleepy", enabled: 0, project_id: PROJECT, mode: "insert",
    definition: { name: "Sleepy", tools: { crow_mcp: ["artifacts"] }, project_id: PROJECT },
  });
  return db;
}

function blobsFor(label) {
  const dir = join(root, "blobs-" + label);
  mkdirSync(dir, { recursive: true });
  return createLocalBlobStore(dir);
}

function writeSet() {
  const dir = boundaryDirFor(PROJECT);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${SET}.provenance.json`), JSON.stringify({
    id: SET, title: "Synthetic districts", source: "Synthetic squares", licence: "unverified",
    retrieved: "2026-12-07", joinKey: "region_id", features: 1, audience: "private",
  }), "utf8");
  writeFileSync(join(dir, `${SET}.geojson`), JSON.stringify({ type: "FeatureCollection", features: [] }), "utf8");
}

const mapRecipe = () => ({
  blocks: [{
    id: "m1",
    type: "layered_map",
    settings: { title: "Search area", layers: [{ boundarySet: SET, style: "outline", label: SET }] },
  }],
});

async function privateArtifact(db, { label } = {}) {
  const blobs = blobsFor(label);
  const art = await store.createArtifact(db, blobs, {
    title: "Weekly listings", type: "document", source: { markdown: "# Weekly listings" },
    actor: { kind: "bot", id: "bobby", thread: `perchlive-${label}`, gateway: "perch" },
  }, { markdownBlocks });
  const reportId = `rpt-${createHash("sha256").update(label).digest("hex").slice(0, 16)}`;
  const runId = `rrn-${createHash("sha256").update(`run:${label}`).digest("hex").slice(0, 16)}`;
  await db.execute({
    sql: "INSERT INTO reports (id, project_id, owner, title, status, recipe_json, recipe_rev, delivery_mode, comment_tier_default, created_at, updated_at) VALUES (?, ?, 'owner', 'Weekly listings', 'live', '{\"blocks\":[]}', 0, 'crow_only', 'c', ?, ?)",
    args: [reportId, PROJECT, T0, T0],
  });
  const saved = await saveRecipe(db, { reportId, recipe: mapRecipe(), authorKind: "owner" });
  await db.execute({
    sql: "INSERT INTO report_runs (id, report_id, \"trigger\", requested_by, status, recipe_rev, created_at) VALUES (?, ?, 'manual', 'owner', 'ok', ?, ?)",
    args: [runId, reportId, saved.rev, T0],
  });
  await sealRunMail(db, {
    reportId, runId, trigger: "manual", requestedBy: "owner", title: "Weekly listings",
    projectId: PROJECT, deliveryMode: "crow_only", commentTierDefault: "c", status: "ok",
    artifactId: art.id, n: art.versionN, markdown: "# Weekly listings", filesJson: "[]",
    allowedLinksJson: "[]", recipeRev: saved.rev, privateLayers: true, boundarySets: [SET], now: T0,
  });
  await db.execute({
    sql: "INSERT INTO report_versions (artifact_id, n, report_id, run_id, \"trigger\", allowed_links_json, created_at) VALUES (?, ?, ?, ?, 'manual', '[]', ?)",
    args: [art.id, art.versionN, reportId, runId, T0],
  });
  return { art, reportId, runId, blobs };
}

const releaseRows = async (db, reportId) => Number((await db.execute({
  sql: "SELECT COUNT(*) AS n FROM report_state WHERE report_id = ? AND key LIKE 'private_release:%'",
  args: [reportId],
})).rows[0].n);

/** A fake interactive engine: it records spawns and refuses nothing. */
const fakeEngine = (spawns) => ({
  async list() { return []; },
  async spawn(options) { spawns.push(options); return { sessionId: "s1", threadId: "perchlive-r3" }; },
  async message() {},
  async stop() {},
});

async function panelFor(db, blobs) {
  runtime._resetForTest();
  runtime._setInfoForTest({ baseUrl: "https://artifacts.example.ts.net", port: 0, configured: true });
  const dashboardAuth = (req, res, next) => (/crow_session=good/.test(req.headers.cookie || "")
    ? next() : res.status(401).json({ error: "login" }));
  const app = express();
  app.use(artifactsRouter(dashboardAuth, {
    db,
    blobs,
    renderDeps: { markdownBlocks },
    csrf: csrfMiddleware,
    engine: fakeEngine([]),
    emitExternal: async () => ({ delivered: true }),
  }));
  const server = app.listen(0, "127.0.0.1");
  servers.push(server);
  await new Promise((resolve) => server.once("listening", resolve));
  const port = server.address().port;
  const request = (method, path, body) => new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = http.request({
      host: "127.0.0.1", port, path, method,
      headers: {
        "content-type": "application/json", cookie: `crow_session=${CSRF_SESSION}`,
        "x-crow-csrf": CSRF, origin: `http://127.0.0.1:${port}`,
      },
    }, (res) => {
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
  return { request, close: async () => { server.closeAllConnections?.(); await new Promise((r) => server.close(r)); } };
}

const linkRequest = async (db, artifactId, thread) => Number((await db.execute({
  sql: "INSERT INTO artifact_link_requests (artifact_id, bot_id, thread_id) VALUES (?, ?, ?)",
  args: [artifactId, "bobby", thread],
})).lastInsertRowid);

const linkRequestFor = async (db, artifactId, botId, thread) => Number((await db.execute({
  sql: "INSERT INTO artifact_link_requests (artifact_id, bot_id, thread_id) VALUES (?, ?, ?)",
  args: [artifactId, botId, thread],
})).lastInsertRowid);

const requestStatus = async (db, rid) => (await db.execute({
  sql: "SELECT status FROM artifact_link_requests WHERE id = ?", args: [rid],
})).rows[0].status;

const roundCount = async (db, artifactId) => Number((await db.execute({
  sql: "SELECT COUNT(*) AS n FROM artifact_rounds WHERE artifact_id = ?", args: [artifactId],
})).rows[0].n);

/* ------------------------------------------------------------------- a stale digest writes nothing */

test("a stale digest on a link request and on a round is content_changed, and nothing is performed", async () => {
  writeSet();
  const db = await freshDb();
  const { art, reportId, blobs } = await privateArtifact(db, { label: "stale" });
  await db.execute({ sql: "INSERT INTO artifact_bot_access (artifact_id, bot_id) VALUES (?, ?)", args: [art.id, "bobby"] });
  const rid = await linkRequest(db, art.id, "perchlive-stale");
  const thread = await comments.addThread(db, {
    artifactId: art.id, versionN: 1, anchor: { kind: "whole" }, text: "please change this", author: { kind: "owner" },
  });
  const panel = await panelFor(db, blobs);
  try {
    const asked = await panel.request("POST", `/api/artifacts/link-requests/${rid}/decide`, { accept: true });
    assert.equal(asked.status, 409, JSON.stringify(asked.body));
    assert.equal(asked.body?.error, "private_layer_choice");

    const staleLink = await panel.request("POST", `/api/artifacts/link-requests/${rid}/decide`, {
      accept: true, privateLayerChoice: { digest: "f".repeat(64), destinations: ["bot:bobby"] },
    });
    assert.equal(staleLink.status, 409, JSON.stringify(staleLink.body));
    assert.equal(staleLink.body?.error, "content_changed");
    assert.equal(await requestStatus(db, rid), "pending", "the request was not decided");
    assert.equal(await releaseRows(db, reportId), 0, "and no release was written");

    const askedRound = await panel.request("POST", `/api/artifacts/${art.id}/rounds`,
      { include: [Number(thread.threadId)], choice: "new-session", kind: "round", botId: "bobby" });
    assert.equal(askedRound.status, 409, JSON.stringify(askedRound.body));
    const staleRound = await panel.request("POST", `/api/artifacts/${art.id}/rounds`, {
      include: [Number(thread.threadId)], choice: "new-session", kind: "round", botId: "bobby",
      privateLayerChoice: { digest: "e".repeat(64), destinations: ["bot:bobby"] },
    });
    assert.equal(staleRound.status, 409, JSON.stringify(staleRound.body));
    assert.equal(staleRound.body?.error, "content_changed");
    assert.equal(await roundCount(db, art.id), 0, "no round was started");
    assert.equal(await releaseRows(db, reportId), 0, "no release either");
  } finally {
    await panel.close();
    runtime._resetForTest();
  }
});

/* ------------------------------------------------------------ a bot nobody vouched for gets nothing */

test("an unknown, disabled or unverified bot is refused as a bad bot id, with nothing recorded", async () => {
  writeSet();
  const db = await freshDb();
  // A raw (UNSEALED) row on a converted box: it does not verify.
  const { art, reportId, blobs } = await privateArtifact(db, { label: "badbot" });
  await db.execute({
    sql: "INSERT INTO pi_bot_defs (bot_id, display_name, definition, enabled, project_id) VALUES (?, ?, ?, 1, ?)",
    args: ["rawbot", "Raw", JSON.stringify({ name: "Raw", tools: { crow_mcp: ["artifacts"] } }), PROJECT],
  });
  const panel = await panelFor(db, blobs);
  try {
    for (const [botId, thread] of [["nobody", "perchlive-nobody"], ["sleepy", "perchlive-sleepy"], ["rawbot", "perchlive-raw"]]) {
      await db.execute({ sql: "INSERT INTO artifact_bot_access (artifact_id, bot_id) VALUES (?, ?)", args: [art.id, botId] })
        .catch(() => {});
      const rid = await linkRequestFor(db, art.id, botId, thread);
      const out = await panel.request("POST", `/api/artifacts/link-requests/${rid}/decide`, { accept: true });
      assert.equal(out.status, 400, `${botId}: ${JSON.stringify(out.body)}`);
      assert.equal(out.body?.error, "target_no_access", botId);
      assert.equal(await requestStatus(db, rid), "pending", `${botId}: nothing was decided`);
    }
    assert.equal(await releaseRows(db, reportId), 0, "no release was written for any of them");

    // The owner's grant route refuses a disabled bot the way it always has, with no release behind it.
    const grant = await panel.request("POST", `/api/artifacts/${art.id}/access`, { botId: "sleepy" });
    assert.equal(grant.status, 400, JSON.stringify(grant.body));
    assert.equal(grant.body?.error, "bad_request");
    assert.equal(await releaseRows(db, reportId), 0);

    // A round that names a bot which does not verify is refused too, and starts nothing.
    const thread = await comments.addThread(db, {
      artifactId: art.id, versionN: 1, anchor: { kind: "whole" }, text: "please change this", author: { kind: "owner" },
    });
    const round = await panel.request("POST", `/api/artifacts/${art.id}/rounds`,
      { include: [Number(thread.threadId)], choice: "new-session", kind: "round", botId: "sleepy" });
    assert.equal(round.status, 400, JSON.stringify(round.body));
    assert.equal(round.body?.error, "target_no_access");
    assert.equal(await roundCount(db, art.id), 0);
    assert.equal(await releaseRows(db, reportId), 0);
  } finally {
    await panel.close();
    runtime._resetForTest();
  }
});

/* ------------------------------------------------------------------------------ @mention, twice */

test("an @mention asks first (the comment is kept, the round is not started), and Allow starts it", async () => {
  writeSet();
  const db = await freshDb();
  const { art, reportId, blobs } = await privateArtifact(db, { label: "mention" });
  const panel = await panelFor(db, blobs);
  try {
    const posted = await panel.request("POST", `/api/artifacts/${art.id}/threads`, {
      versionN: 1, anchor: { kind: "whole" }, text: "@bobby please tighten this",
    });
    assert.equal(posted.status, 201, JSON.stringify(posted.body));
    const mention = posted.body?.mention;
    assert.ok(mention, JSON.stringify(posted.body));
    assert.equal(mention.error, "private_layer_choice", "the round waits for the owner's answer");
    assert.equal(mention.botId, "bobby");
    assert.match(mention.choice?.digest, /^[0-9a-f]{64}$/);
    assert.equal(await roundCount(db, art.id), 0, "no round was started");
    assert.equal(await releaseRows(db, reportId), 0, "and no release was written");
    const kept = Number((await db.execute({
      sql: "SELECT COUNT(*) AS n FROM artifact_comments c JOIN artifact_threads t ON t.id = c.thread_id WHERE t.artifact_id = ? AND c.text LIKE '@bobby%'",
      args: [art.id],
    })).rows[0].n);
    assert.equal(kept, 1, "the owner's comment is kept, whatever the mention did");

    // A stale answer writes nothing and starts nothing.
    const tid = Number((await db.execute({
      sql: "SELECT id FROM artifact_threads WHERE artifact_id = ? ORDER BY id DESC LIMIT 1", args: [art.id],
    })).rows[0].id);
    const stale = await panel.request("POST", `/api/artifacts/${art.id}/threads/${tid}/mention`, {
      botId: "bobby", privateLayerChoice: { digest: "d".repeat(64), destinations: ["bot:bobby"] },
    });
    assert.equal(stale.status, 409, JSON.stringify(stale.body));
    assert.equal(stale.body?.error, "content_changed");
    assert.equal(await roundCount(db, art.id), 0);
    assert.equal(await releaseRows(db, reportId), 0);

    // The owner's own answer: the release is sealed and the mention round starts.
    const ok = await panel.request("POST", `/api/artifacts/${art.id}/threads/${tid}/mention`, {
      botId: "bobby", privateLayerChoice: { digest: mention.choice.digest, destinations: mention.choice.destinations },
    });
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    assert.ok(ok.body?.roundId, "a round exists now");
    assert.equal(await roundCount(db, art.id), 1);
    assert.equal(await releaseRows(db, reportId), 1, "the release was written");
    assert.equal(await artifactPrivateLayerRefusal(db, art.id, { nonOwner: true, destination: "bot:bobby" }), null,
      "and the bot's own reads find it covered");
  } finally {
    await panel.close();
    runtime._resetForTest();
  }
});