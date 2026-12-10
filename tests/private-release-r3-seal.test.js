// Round 3, item 1 + item 4: a release is only ever taken from a VERIFIED seal that NAMES this artifact's
// version, and a seal that names no boundary sets is never covered for a non-owner.
//
// Two shapes, each of which used to be able to produce (or stand in for) a release:
//   - `report_versions` is bot-writable, so a bot can point artifact X at ANOTHER run. The release write and
//     the owner page's allow-ask both take a run only when that run's seal verifies AND names this exact
//     version (`layer-privacy.js` `sealOfVersion`) and the ask names it, so a repointed row writes nothing
//     (the go-live hard refusal) and the page answers `content_changed`.
//   - a record sealed before `boundarySets` existed names no set, and the recipe rows that could stand in for
//     it (`report_runs.recipe_rev` → `report_recipe_revisions.recipe_json`) are bot-writable. A non-owner is
//     never covered on that evidence, however many sets the owner has already released.
//
// Harness: an init-db'd scratch crow.db copied per test, the artifacts bundle's own tables, real mail seals
// through `sealRunMail`, real receipts on disk and a scratch CROW_HOME (the release ledger and the notice
// ledgers), and the owner's page mounted behind the dashboard's own CSRF middleware. Nothing sends anything
// and no server of Crow's starts.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import express from "express";

const root = mkdtempSync(join(tmpdir(), "private-release-r3-seal-"));
process.env.CROW_DATA_DIR = join(root, "master");
process.env.CROW_HOME = join(root, "home");
delete process.env.CROW_DB_PATH;
process.env.CROW_TASKS_DB_PATH = join(root, "master", "tasks.db");
mkdirSync(process.env.CROW_HOME, { recursive: true });
const REPO = new URL("..", import.meta.url).pathname;
const MASTER = join(root, "master", "crow.db");
const HOME = process.env.CROW_HOME;

const { markBotDefPreEra } = await import("./helpers/bot-def-pre-era.mjs");

const { createDbClient } = await import("../servers/db.js");
const { boundaryDirFor } = await import("../servers/shared/boundary-sets.js");
const { csrfMiddleware, csrfTokenForSession } = await import("../servers/gateway/dashboard/shared/csrf.js");
const { createReport, saveRecipe } = await import("../servers/gateway/reports/store.js");
const { sealRunMail } = await import("../servers/gateway/reports/mail-seal.js");
const { initArtifactsTables } = await import(pathToFileURL(join(REPO, "bundles/artifacts/server/init-tables.js")).href);
const {
  artifactPrivateLayerRefusal, sealOfVersion,
} = await import("../servers/gateway/reports/layer-privacy.js");
const {
  PRIVATE_RELEASE_LEDGER_FILE, artifactReleaseChoice, artifactDrawsPrivateLayer, privateReleaseCovers,
  writeRelease, writeReleaseForArtifact,
} = await import("../servers/gateway/reports/private-release.js");
const { dropPrivateLayerAsk, recordPrivateLayerAsk } = await import(
  "../servers/gateway/reports/private-layer-notices.js");
const { reportPrivateLayersRouter } = await import("../servers/gateway/routes/report-private-layers.js");

const PROJECT = 7;
const SET = "districts";
const OTHER_SET = "subdivisions";
const BOT = "bobby";
const OWNER = Object.freeze({ kind: "owner" });
const T0 = 1_700_000_000_000;
const SESSION = "owner-session-r3seal";
const CSRF = csrfTokenForSession(SESSION);
const PIN = process.env.CROW_HOME;

const open = [];
const servers = [];

before(() => {
  mkdirSync(join(root, "master"), { recursive: true });
  // Seeded `pi_bot_defs` rows are unsealed; this home predates the era, so they verify as `pre-era` and the
  // owner's page can name the requester from its own record.
  markBotDefPreEra(PIN);
  execFileSync(process.execPath, ["scripts/init-db.js"], {
    env: { ...process.env, CROW_DATA_DIR: join(root, "master") },
    stdio: "pipe",
    cwd: REPO,
  });
});

after(() => {
  for (const db of open) { try { db.close(); } catch { /* closed */ } }
  for (const server of servers) { try { server.close(); } catch { /* closed */ } }
  rmSync(root, { recursive: true, force: true });
});

/* ----------------------------------------------------------------------------------- the harness */

function writeSet(id, { audience = "private" } = {}) {
  const dir = boundaryDirFor(PROJECT);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${id}.provenance.json`), JSON.stringify({
    id, title: `Synthetic ${id}`, source: "Synthetic squares", licence: "unverified",
    retrieved: "2026-12-07", joinKey: "region_id", features: 1, ...(audience ? { audience } : {}),
  }), "utf8");
  writeFileSync(join(dir, `${id}.geojson`), JSON.stringify({ type: "FeatureCollection", features: [] }), "utf8");
}

const digestOf = (id) => createHash("sha256")
  .update(readFileSync(join(boundaryDirFor(PROJECT), `${id}.provenance.json`)))
  .digest("hex");
const drawn = (ids = [SET]) => ids.map((id) => ({ id, digest: digestOf(id) }));

function mapRecipe(...ids) {
  return {
    blocks: [{
      id: "m1",
      type: "layered_map",
      settings: { title: "Search area", layers: ids.map((id) => ({ boundarySet: id, style: "outline", label: id })) },
    }],
  };
}

function resetHome() {
  try { unlinkSync(join(HOME, "secrets", PRIVATE_RELEASE_LEDGER_FILE)); } catch { /* nothing there */ }
}

let n = 0;

async function freshDb() {
  const dir = join(root, "t" + (++n));
  mkdirSync(dir);
  const crow = join(dir, "crow.db");
  copyFileSync(MASTER, crow);
  const db = createDbClient(crow);
  open.push(db);
  db.__path = crow;
  await initArtifactsTables(db);
  await db.execute({
    sql: "INSERT INTO project_spaces (id, uuid, slug, name) VALUES (?, ?, ?, ?)",
    args: [PROJECT, "a".repeat(32), "weekly-listings", "Weekly listings"],
  });
  await db.execute({
    sql: "INSERT INTO pi_bot_defs (bot_id, display_name, definition, enabled, project_id) VALUES (?, ?, ?, 1, ?)",
    args: [BOT, "Bobby", JSON.stringify({ name: "Bobby", tools: { crow_mcp: ["artifacts"] }, project_id: PROJECT }), PROJECT],
  });
  return db;
}

/** One artifact version, and the `report_versions` row that says which run wrote it. */
async function addArtifactVersion(db, { artifactId, reportId, runId, n: version = 1 } = {}) {
  await db.execute({
    sql: "INSERT OR IGNORE INTO artifacts (id, title, type) VALUES (?, 'Weekly listings', 'document')",
    args: [artifactId],
  });
  await db.execute({
    sql: `INSERT INTO artifact_versions (artifact_id, n, state, files_json, source_json, size, content_hash, made_by)
          VALUES (?, ?, 'current', '[]', '{"markdown":"# Weekly listings"}', 0, 'abc', 'user')`,
    args: [artifactId, version],
  });
  await db.execute({
    sql: `INSERT INTO report_versions (artifact_id, n, report_id, run_id, "trigger", allowed_links_json, created_at)
          VALUES (?, ?, ?, ?, 'manual', '[]', ?)`,
    args: [artifactId, version, reportId, runId, T0],
  });
}

/** One finished run, and its mail seal naming one artifact version (and, when asked, the sets it drew). */
async function addRun(db, {
  reportId, runId, artifactId, n: version = 1, privateLayers = true, boundarySets = [SET],
} = {}) {
  await db.execute({
    sql: `INSERT INTO report_runs (id, report_id, "trigger", requested_by, status, created_at, recipe_rev)
          VALUES (?, ?, 'manual', 'owner', 'ok', ?, 1)`,
    args: [runId, reportId, T0],
  });
  const ok = await sealRunMail(db, {
    reportId, runId, trigger: "manual", requestedBy: "owner", title: "Weekly listings",
    projectId: PROJECT, deliveryMode: "email_full", commentTierDefault: "c", status: "ok",
    artifactId, n: version, markdown: "# Weekly listings", filesJson: "[]", allowedLinksJson: "[]",
    privateLayers, recipeRev: 1, ...(boundarySets && boundarySets.length ? { boundarySets } : {}), now: T0,
  });
  assert.equal(ok, true, "the run sealed");
}

/** One live report at one recipe revision (the report's own row, and its stored recipe). */
async function addReport(db, recipe = mapRecipe(SET)) {
  const created = await createReport(db, { projectId: PROJECT, owner: "owner", botId: null, title: "Weekly listings" });
  await saveRecipe(db, { reportId: created.id, recipe, authorKind: "owner" });
  return created.id;
}

const releaseRows = async (db, reportId) => Number((await db.execute({
  sql: "SELECT COUNT(*) AS n FROM report_state WHERE report_id = ? AND key LIKE 'private_release:%'",
  args: [reportId],
})).rows[0].n);

const notices = async (db) => (await db.execute({
  sql: "SELECT body, metadata FROM notifications WHERE source = 'reports' ORDER BY id", args: [],
})).rows;

/* ------------------------------------------------------------------- item 1: a repointed version */

test("a bot that points a version at another run gets no release, and the owner's page says content_changed", async () => {
  resetHome();
  writeSet(SET);
  writeSet(OTHER_SET);
  const db = await freshDb();
  const reportId = await addReport(db, mapRecipe(SET, OTHER_SET));
  // Run A wrote artifact X and sealed the private set it drew. Run B wrote a DIFFERENT artifact.
  await addRun(db, { reportId, runId: "rrn-aaaaaaaaaaaaaaa1", artifactId: "art_report_a", n: 1 });
  await addArtifactVersion(db, { artifactId: "art_report_a", reportId, runId: "rrn-aaaaaaaaaaaaaaa1" });
  await addRun(db, { reportId, runId: "rrn-bbbbbbbbbbbbbbb2", artifactId: "art_report_b", n: 1, boundarySets: [OTHER_SET] });
  await addArtifactVersion(db, { artifactId: "art_report_b", reportId, runId: "rrn-bbbbbbbbbbbbbbb2" });
  // The bot repoints artifact X's mapping row at run B — a row it can write.
  await db.execute({
    sql: "UPDATE report_versions SET run_id = ? WHERE artifact_id = 'art_report_a'",
    args: ["rrn-bbbbbbbbbbbbbbb2"],
  });
  assert.equal((await sealOfVersion(db, {
    reportId, runId: "rrn-bbbbbbbbbbbbbbb2", artifactId: "art_report_a", n: 1,
  })).names, false, "run B's seal names another artifact");

  // Nothing is written, and the caller has no choice to hand the writer (round 4: the writer takes the choice
  // the owner's page checked; with nothing a verified seal names, there is none, and a call without one is a
  // programming error). The go-live hard refusal is the CALLER's answer — the panel asks
  // `artifactReleaseChoice` first and answers `private_layer_public_link` when it gets nothing.
  await assert.rejects(
    () => writeReleaseForArtifact(db, { artifactId: "art_report_a", destination: `bot:${BOT}`, actor: OWNER }),
    (e) => e.code === "bad_input",
  );
  assert.equal(await releaseRows(db, reportId), 0, "no release row");
  assert.equal(await artifactDrawsPrivateLayer(db, { artifactId: "art_report_a" }), false,
    "and nothing a verified seal names is left to ask about");
  assert.equal(await artifactReleaseChoice(db, { artifactId: "art_report_a", destination: `bot:${BOT}` }), null);

  // The owner's page: the ask it recorded names run B AND artifact X (the version the bot repointed), so
  // the allow-ask re-derives and refuses.
  await recordPrivateLayerAsk({
    reportId, destination: `bot:${BOT}`, runId: "rrn-bbbbbbbbbbbbbbb2", recipeRev: 1,
    layerIds: [OTHER_SET], artifactId: "art_report_a", n: 1, now: T0,
  });
  const base = await startPage(db);
  const page = await fetch(pageUrl(base, reportId), {
    redirect: "manual", headers: { cookie: `crow_session=${SESSION}` },
  });
  const html = await page.text();
  assert.doesNotMatch(html, /name="action" value="allow-ask"/,
    "an ask whose run names no version of any artifact is not offered");
  const posted = await postPage(base, reportId, {
    action: "allow-ask", digest: "0".repeat(64), destination: `bot:${BOT}`, run: "rrn-bbbbbbbbbbbbbbb2",
  });
  assert.equal(posted.status, 409);
  assert.match(await posted.text(), /This report changed after you opened this/);
  assert.equal(await releaseRows(db, reportId), 0, "and still nothing was written");
  await dropPrivateLayerAsk({ reportId, destination: `bot:${BOT}` });
});

test("a seal that names no boundary sets writes nothing, whatever the recipe rows say", async () => {
  resetHome();
  writeSet(SET);
  const db = await freshDb();
  const reportId = await addReport(db, mapRecipe(SET));
  await addRun(db, { reportId, runId: "rrn-ccccccccccccccc3", artifactId: "art_old", n: 1, boundarySets: null });
  await addArtifactVersion(db, { artifactId: "art_old", reportId, runId: "rrn-ccccccccccccccc3" });

  await assert.rejects(
    () => writeReleaseForArtifact(db, { artifactId: "art_old", destination: `bot:${BOT}`, actor: OWNER }),
    (e) => e.code === "bad_input",
    "nothing a verified seal names, so there is no checked choice to write",
  );
  assert.equal(await releaseRows(db, reportId), 0, "no release row");
  assert.equal(await artifactReleaseChoice(db, { artifactId: "art_old", destination: `bot:${BOT}` }), null);
});

/* --------------------------------------------------- item 4: a pre-R1 seal is never covered for a non-owner */

test("an old seal with no boundary sets is refused for a bot even with a release over the rewritten revision", async () => {
  resetHome();
  writeSet(SET);
  const db = await freshDb();
  const reportId = await addReport(db, mapRecipe(SET));
  await addRun(db, { reportId, runId: "rrn-ddddddddddddddd4", artifactId: "art_preseal", n: 1, boundarySets: null });
  await addArtifactVersion(db, { artifactId: "art_preseal", reportId, runId: "rrn-ddddddddddddddd4" });
  // The owner has already released this set for this bot — the exact tuple an old-record fallback would accept.
  await writeRelease(db, {
    report: { id: reportId, project_id: PROJECT }, destination: `bot:${BOT}`, recipeRev: 1,
    setIds: [SET], setDigests: drawn([SET]), actor: OWNER, now: T0,
  });
  assert.equal(await privateReleaseCovers(db, {
    report: { id: reportId, project_id: PROJECT }, destination: `bot:${BOT}`, recipeRev: 1, drawnSets: drawn([SET]),
  }), true, "the release itself covers that set");

  // A bot rewrites the revision's stored recipe to name only the set the owner already released. The seal says
  // nothing about WHICH sets it drew, so no non-owner reader may lean on that row.
  const rewritten = JSON.stringify(mapRecipe(SET));
  await db.execute({
    sql: "UPDATE report_recipe_revisions SET recipe_json = ? WHERE report_id = ? AND rev = 1",
    args: [rewritten, reportId],
  });
  assert.equal(await artifactPrivateLayerRefusal(db, "art_preseal", {
    nonOwner: true, destination: `bot:${BOT}`,
  }), "private_layer", "never covered on a bot-writable recipe row");
  const notes = await notices(db);
  assert.equal(notes.length, 1, "the owner is told once");
  assert.deepEqual(Object.keys(JSON.parse(notes[0].metadata)).sort(), ["reason", "reportId"]);
});

/* --------------------------------------------------------------------------- the owner's page harness */

async function startPage(db) {
  const app = express();
  app.use(express.urlencoded({ extended: false }));
  const auth = (req, res, next) => {
    const cookie = /(?:^|;\s*)crow_session=([^;]+)/.exec(req.headers.cookie || "");
    if (cookie) req.dashboardSession = cookie[1];
    next();
  };
  app.use("/dashboard", auth);
  app.use("/dashboard", csrfMiddleware);
  app.use(reportPrivateLayersRouter(auth, {
    // A client per request, like the real page: the router closes the one it opened.
    openDb: () => createDbClient(db.__path),
    ownerCheck: async () => true,
  }));
  const server = app.listen(0);
  servers.push(server);
  return new Promise((resolve) => {
    server.on("listening", () => resolve(`http://127.0.0.1:${server.address().port}`));
  });
}

const pageUrl = (base, id) => `${base}/dashboard/reports/${encodeURIComponent(id)}/private-layers`;
const postPage = (base, id, fields) => fetch(pageUrl(base, id), {
  method: "POST", redirect: "manual",
  headers: {
    "content-type": "application/x-www-form-urlencoded",
    "sec-fetch-site": "same-origin",
    cookie: `crow_session=${SESSION}`,
  },
  body: new URLSearchParams({ _csrf: CSRF, ...fields }).toString(),
});