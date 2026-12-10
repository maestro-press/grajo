// Round 4: Allow writes EXACTLY the sets the owner was shown.
//
// Round 3's panel checked the posted digest against a freshly derived choice and then called
// `writeReleaseForArtifact`, which derived a SECOND time and wrote whatever it found. A version sealed in
// between — drawing a private set nobody was asked about — could therefore be released unseen.
//
// R4 binds the write to the CHECKED choice:
//   - `writeReleaseForArtifact` takes the choice the caller checked (its runs, set ids, set digests and the
//     digest itself) and writes exactly those sets; under the release ledger's own lock it re-derives the
//     choice and answers `content_changed` (string 9, nothing written) when the tuple moved;
//   - the panel passes the choice it checked, so a sealed version that drew another private set between the
//     owner's answer and the write performs NOTHING;
//   - without the race the release names the shown sets and NOT the newcomer;
//   - a writer call with no checked choice throws (a writer that derives its own answer is how a set gets
//     released unseen).
//
// Harness: an init-db'd scratch crow.db copied per test, real seals through `sealRunMail`, real receipts on
// disk, a converted bot-def era, and the artifacts bundle's panel over real HTTP behind the dashboard's
// session and CSRF rails. The race is injected at the database: one `report_versions` read inside the owner's
// check answers, and the new version is sealed before that read's caller continues. Nothing starts a bot.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import express from "express";

const root = mkdtempSync(join(tmpdir(), "private-release-r4-bound-"));
process.env.CROW_DATA_DIR = join(root, "master");
process.env.CROW_HOME = join(root, "home");
delete process.env.CROW_DB_PATH;
process.env.CROW_TASKS_DB_PATH = join(root, "master", "tasks.db");
mkdirSync(process.env.CROW_HOME, { recursive: true });
mkdirSync(join(process.env.CROW_HOME, "secrets"), { recursive: true, mode: 0o700 });
const REPO = new URL("..", import.meta.url).pathname;
const MASTER = join(root, "master", "crow.db");
const HOME = process.env.CROW_HOME;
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
const {
  artifactPrivateLayerRefusal,
} = await import("../servers/gateway/reports/layer-privacy.js");
const {
  PRIVATE_RELEASE_LEDGER_FILE, artifactReleaseChoice, listReleases, privateReleaseCovers,
  writeReleaseForArtifact,
} = await import("../servers/gateway/reports/private-release.js");
const { initArtifactsTables } = await bundleImport("init-tables.js");
const { createLocalBlobStore } = await bundleImport("blob-store.js");
const store = await bundleImport("store.js");
const runtime = await import("../servers/gateway/artifact-origin/runtime.js");
const artifactsRouter = (await import(pathToFileURL(join(REPO, "bundles/artifacts/panel/routes.js")).href)).default;

const PROJECT = 7;
const SET = "districts";
const OTHER_SET = "subdivisions";
const BOT = "bobby";
const OWNER = Object.freeze({ kind: "owner" });
const DEST = `bot:${BOT}`;
const T0 = 1_700_000_000_000;
const CSRF_SESSION = "good";
const CSRF = csrfTokenFor(CSRF_SESSION);

/**
 * The ONE read `artifactSealedRuns` opens with (`private-release.js`), and the only `report_versions` read in
 * the panel's check with this exact column list — `layer-privacy.js` asks for `"trigger"` too. The race below
 * fires when THIS read answers, i.e. after the owner's check has its rows and before the write derives again.
 */
const SEALED_RUNS_SQL = "SELECT report_id, run_id, n FROM report_versions WHERE artifact_id = ?";

const open = [];
const servers = [];

before(() => {
  mkdirSync(join(root, "master"), { recursive: true });
  execFileSync(process.execPath, ["scripts/init-db.js"], {
    env: { ...process.env, CROW_DATA_DIR: join(root, "master") },
    stdio: "pipe",
    cwd: REPO,
  });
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
  await writeBotDef(db, {
    bot_id: BOT, display_name: "Bobby", enabled: 1, project_id: PROJECT, mode: "insert",
    definition: { name: "Bobby", tools: { crow_mcp: ["artifacts"] }, project_id: PROJECT },
  });
  return db;
}

function writeSet(id) {
  const dir = boundaryDirFor(PROJECT);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${id}.provenance.json`), JSON.stringify({
    id, title: `Synthetic ${id}`, source: "Synthetic squares", licence: "unverified",
    retrieved: "2026-12-07", joinKey: "region_id", features: 1, audience: "private",
  }), "utf8");
  writeFileSync(join(dir, `${id}.geojson`), JSON.stringify({ type: "FeatureCollection", features: [] }), "utf8");
}

/** The receipt digest the release machinery names: sha256 of the exact provenance bytes on disk. */
const digestOf = (id) => createHash("sha256")
  .update(readFileSync(join(boundaryDirFor(PROJECT), `${id}.provenance.json`)))
  .digest("hex");
const drawn = (...ids) => ids.map((id) => ({ id, digest: digestOf(id) }));

function resetHome() {
  try { unlinkSync(join(HOME, "secrets", PRIVATE_RELEASE_LEDGER_FILE)); } catch { /* nothing there */ }
}

const mapRecipe = () => ({
  blocks: [{
    id: "m1",
    type: "layered_map",
    settings: { title: "Search area", layers: [{ boundarySet: SET, style: "outline", label: SET }] },
  }],
});

/** One report artifact whose version 1 came from a run whose verified seal drew the private set (SET). */
async function privateArtifact(db, { label } = {}) {
  const dir = join(root, "blobs-" + label);
  mkdirSync(dir, { recursive: true });
  const blobs = createLocalBlobStore(dir);
  const art = await store.createArtifact(db, blobs, {
    title: "Weekly listings", type: "document", source: { markdown: "# Weekly listings" },
    actor: { kind: "bot", id: BOT, thread: `perchlive-${label}`, gateway: "perch" },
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
  return { art, reportId, runId, rev: saved.rev, blobs };
}

/**
 * A NEW sealed version of the SAME artifact, written by its own run and drawing `setId`. This is what an
 * actual report run does when it seals a version while the owner is looking at the question.
 */
async function addSealedVersion(db, { artifactId, reportId, n: version, runId, setId, rev }) {
  await db.execute({
    sql: `INSERT INTO artifact_versions (artifact_id, n, state, files_json, source_json, size, content_hash, made_by)
          VALUES (?, ?, 'current', '[]', '{"markdown":"# Weekly listings"}', 0, 'abc', 'user')`,
    args: [artifactId, version],
  });
  await db.execute({
    sql: "INSERT INTO report_runs (id, report_id, \"trigger\", requested_by, status, recipe_rev, created_at) VALUES (?, ?, 'manual', 'owner', 'ok', ?, ?)",
    args: [runId, reportId, rev, T0],
  });
  const ok = await sealRunMail(db, {
    reportId, runId, trigger: "manual", requestedBy: "owner", title: "Weekly listings",
    projectId: PROJECT, deliveryMode: "crow_only", commentTierDefault: "c", status: "ok",
    artifactId, n: version, markdown: "# Weekly listings", filesJson: "[]", allowedLinksJson: "[]",
    recipeRev: rev,
    privateLayers: true, boundarySets: [setId], now: T0,
  });
  assert.equal(ok, true, "the new version sealed");
  await db.execute({
    sql: "INSERT INTO report_versions (artifact_id, n, report_id, run_id, \"trigger\", allowed_links_json, created_at) VALUES (?, ?, ?, ?, 'manual', '[]', ?)",
    args: [artifactId, version, reportId, runId, T0],
  });
}

/**
 * Wrap a database client so ONE statement can fire a callback (awaited) after it answers: the test's slot for
 * "something changed between the owner's check and the write". Everything else is the client, unchanged.
 */
function racingDb(db) {
  const state = { arm: null };
  const proxy = new Proxy(db, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (prop !== "execute") return typeof value === "function" ? value.bind(target) : value;
      return async (stmt) => {
        const out = await target.execute(stmt);
        const hook = state.arm;
        const sql = stmt && typeof stmt.sql === "string" ? stmt.sql.replace(/\s+/g, " ").trim() : "";
        if (hook && sql === SEALED_RUNS_SQL) {
          state.arm = null;
          await hook();
        }
        return out;
      };
    },
  });
  return { db: proxy, arm: (fn) => { state.arm = fn; } };
}

const releaseRows = async (db, reportId) => Number((await db.execute({
  sql: "SELECT COUNT(*) AS n FROM report_state WHERE report_id = ? AND key LIKE 'private_release:%'",
  args: [reportId],
})).rows[0].n);

const linkRequest = async (db, artifactId, thread) => Number((await db.execute({
  sql: "INSERT INTO artifact_link_requests (artifact_id, bot_id, thread_id) VALUES (?, ?, ?)",
  args: [artifactId, BOT, thread],
})).lastInsertRowid);

const requestStatus = async (db, rid) => (await db.execute({
  sql: "SELECT status FROM artifact_link_requests WHERE id = ?", args: [rid],
})).rows[0].status;

/** A fake interactive engine: it records spawns and refuses nothing. */
const fakeEngine = (spawns) => ({
  async list() { return []; },
  async spawn(options) { spawns.push(options); return { sessionId: "s1", threadId: "perchlive-r4" }; },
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

/* ------------------------------------------------- the race: a set sealed between the check and the write */

test("a sealed version that draws another private set between the owner's check and the write is content_changed", async () => {
  resetHome();
  writeSet(SET);
  writeSet(OTHER_SET);
  const db = await freshDb();
  const { art, reportId, rev, blobs } = await privateArtifact(db, { label: "race" });
  const rid = await linkRequest(db, art.id, "perchlive-race");
  const racing = racingDb(db);
  const panel = await panelFor(racing.db, blobs);
  try {
    // The panel asks: what the owner is shown is version 1's run drawing SET, and nothing else.
    const asked = await panel.request("POST", `/api/artifacts/link-requests/${rid}/decide`, { accept: true });
    assert.equal(asked.status, 409, JSON.stringify(asked.body));
    assert.equal(asked.body?.error, "private_layer_choice");
    // The refusal carries the choice itself (`wrap` spreads it into the body), which is what the page shows.
    const choice = asked.body;
    assert.match(String(choice?.digest), /^[0-9a-f]{64}$/);
    assert.deepEqual(choice.setIds, [SET], "the owner was shown the one set version 1 drew");
    assert.deepEqual(choice.destinations, [DEST]);

    // The owner answers. Between the owner's check having its rows and the writer deriving again, a THIRD run
    // seals a new version of the SAME artifact drawing another private set.
    racing.arm(() => addSealedVersion(racing.db, {
      artifactId: art.id, reportId, n: 2, runId: "rrn-r4race0000000002", setId: OTHER_SET, rev,
    }).then(() => undefined));
    const allowed = await panel.request("POST", `/api/artifacts/link-requests/${rid}/decide`, {
      accept: true, privateLayerChoice: { digest: choice.digest, destinations: [DEST] },
    });

    assert.equal(allowed.status, 409, JSON.stringify(allowed.body));
    assert.equal(allowed.body?.error, "content_changed", "string 9, not a release");
    assert.match(String(allowed.body?.message), /This report changed after you opened this, so nothing was allowed/);
    assert.equal(await releaseRows(db, reportId), 0, "no release was written");
    assert.equal(await requestStatus(db, rid), "pending", "the action was not performed");
    // And the newcomer is still something the bot may not have: nothing covers the set it drew.
    assert.equal(await artifactPrivateLayerRefusal(db, art.id, { nonOwner: true, destination: DEST }), "private_layer");
    assert.equal(await privateReleaseCovers(db, {
      report: { id: reportId, project_id: PROJECT }, destination: DEST, recipeRev: rev,
      drawnSets: drawn(SET), crowHome: HOME,
    }), false, "not even the set that WAS shown was written");
  } finally {
    await panel.close();
    runtime._resetForTest();
  }
});

/* ------------------------------------------ without the race: exactly the shown sets, and never the newcomer */

test("without the race the release names exactly the sets the owner was shown, and not a set sealed after", async () => {
  resetHome();
  writeSet(SET);
  writeSet(OTHER_SET);
  const db = await freshDb();
  const { art, reportId, rev, blobs } = await privateArtifact(db, { label: "shown" });
  const rid = await linkRequest(db, art.id, "perchlive-shown");
  const panel = await panelFor(db, blobs);
  try {
    const asked = await panel.request("POST", `/api/artifacts/link-requests/${rid}/decide`, { accept: true });
    assert.equal(asked.status, 409, JSON.stringify(asked.body));
    const choice = asked.body;
    assert.deepEqual(choice.setIds, [SET]);

    const allowed = await panel.request("POST", `/api/artifacts/link-requests/${rid}/decide`, {
      accept: true, privateLayerChoice: { digest: choice.digest, destinations: [DEST] },
    });
    assert.equal(allowed.status, 200, JSON.stringify(allowed.body));
    assert.equal(await requestStatus(db, rid), "accepted", "the action this time went ahead");
    assert.equal(await releaseRows(db, reportId), 1, "one release, at the run's revision");
    assert.equal(await artifactPrivateLayerRefusal(db, art.id, { nonOwner: true, destination: DEST }), null,
      "the bot's own reads find the shown set covered");

    // A later run seals another version of the same artifact, drawing OTHER_SET. The release names SET only,
    // so the newcomer is not covered — the write was bound to what the owner saw, not to what exists now.
    await addSealedVersion(db, {
      artifactId: art.id, reportId, n: 2, runId: "rrn-r4shown000000002", setId: OTHER_SET, rev,
    });
    const report = { id: reportId, project_id: PROJECT };
    assert.equal(await privateReleaseCovers(db, {
      report, destination: DEST, recipeRev: rev, drawnSets: drawn(SET), crowHome: HOME,
    }), true, "the shown set is covered");
    assert.equal(await privateReleaseCovers(db, {
      report, destination: DEST, recipeRev: rev, drawnSets: drawn(OTHER_SET), crowHome: HOME,
    }), false, "the set nobody was shown is not");
    assert.equal(await artifactPrivateLayerRefusal(db, art.id, { nonOwner: true, destination: DEST }), "private_layer",
      "and the artifact as a whole is private again for the bot");

    const listed = await listReleases(db, { report, crowHome: HOME });
    assert.equal(listed.entries.length, 1);
    assert.equal(listed.entries[0].verified, true);
    assert.deepEqual(listed.entries[0].layers.map((layer) => layer.id), [SET], "the release names SET, never C");
  } finally {
    await panel.close();
    runtime._resetForTest();
  }
});

/* -------------------------------------------------------- the writer will not derive its own answer */

test("the writer throws without a checked choice, and for a choice about another destination", async () => {
  resetHome();
  writeSet(SET);
  const db = await freshDb();
  const { art, reportId, rev } = await privateArtifact(db, { label: "nochoice" });

  await assert.rejects(
    () => writeReleaseForArtifact(db, { artifactId: art.id, destination: DEST, actor: OWNER }),
    (e) => e.code === "bad_input",
    "a call without the choice it checked is a programming error, never an implicit yes",
  );
  await assert.rejects(
    () => writeReleaseForArtifact(db, { artifactId: art.id, destination: DEST, actor: OWNER, choice: null }),
    (e) => e.code === "bad_input",
  );
  await assert.rejects(
    () => writeReleaseForArtifact(db, { artifactId: art.id, destination: DEST, actor: OWNER, choice: { digest: "a".repeat(64) } }),
    (e) => e.code === "bad_input",
    "no runs, no choice",
  );
  const choice = await artifactReleaseChoice(db, { artifactId: art.id, destination: DEST, crowHome: HOME });
  assert.ok(choice, "a private set the owner has not allowed");
  assert.deepEqual(choice.setIds, [SET]);
  await assert.rejects(
    () => writeReleaseForArtifact(db, {
      artifactId: art.id, destination: "bot:someone-else", actor: OWNER, choice,
    }),
    (e) => e.code === "bad_input",
    "a choice checked for one destination does not bind another",
  );
  await assert.rejects(
    () => writeReleaseForArtifact(db, {
      artifactId: art.id, destination: DEST, actor: { kind: "session", id: null }, choice,
    }),
    (e) => e.code === "owner_only",
  );
  assert.equal(await releaseRows(db, reportId), 0, "none of those wrote anything");

  // The real choice, written for the destination it was checked for: the shown set, and one release.
  assert.equal(await writeReleaseForArtifact(db, {
    artifactId: art.id, destination: DEST, actor: OWNER, choice, crowHome: HOME,
  }), 1);
  assert.equal(await privateReleaseCovers(db, {
    report: { id: reportId, project_id: PROJECT }, destination: DEST, recipeRev: rev,
    drawnSets: drawn(SET), crowHome: HOME,
  }), true);
  // A second call with the SAME checked choice finds it covered: 0, never a second generation.
  const again = await artifactReleaseChoice(db, { artifactId: art.id, destination: DEST, crowHome: HOME });
  assert.equal(again, null, "nothing is left to ask about");
});