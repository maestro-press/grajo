// A bot or a connected session that reads a report artifact drawing a private map layer is refused in words
// it can act on (the approved AI-facing string 6), and the OWNER is told once — never in a loop.
//
// Harness: a real init-db'd scratch crow.db copied per test, a scratch CROW_HOME (the notice and ask ledgers)
// and CROW_DATA_DIR (the receipts), a run sealed exactly as the run engine seals it. Nothing sends anything
// and no server starts.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const root = mkdtempSync(join(tmpdir(), "private-release-bot-notice-"));
process.env.CROW_DATA_DIR = join(root, "master");
process.env.CROW_HOME = join(root, "home");
delete process.env.CROW_DB_PATH;
process.env.CROW_TASKS_DB_PATH = join(root, "master", "tasks.db");
mkdirSync(process.env.CROW_HOME, { recursive: true });
mkdirSync(join(process.env.CROW_HOME, "secrets"), { recursive: true, mode: 0o700 });
chmodSync(join(process.env.CROW_HOME, "secrets"), 0o700);
mkdirSync(join(root, "master"), { recursive: true });
const REPO = new URL("..", import.meta.url).pathname;
const MASTER = join(root, "master", "crow.db");
const HOME = process.env.CROW_HOME;
const BUNDLE = join(REPO, "bundles", "artifacts", "server");

before(() => {
  execFileSync(process.execPath, ["scripts/init-db.js"], {
    env: { ...process.env, CROW_DATA_DIR: join(root, "master") },
    stdio: "pipe",
    cwd: REPO,
  });
});

after(() => rmSync(root, { recursive: true, force: true }));

const { createDbClient } = await import("../servers/db.js");
const { initArtifactsTables } = await import(pathToFileURL(join(BUNDLE, "init-tables.js")).href);
const { boundaryDirFor } = await import("../servers/shared/boundary-sets.js");
const { reportsPrivatePath } = await import("../servers/shared/reports-private-scope.js");
const { createReport, saveRecipe } = await import("../servers/gateway/reports/store.js");
const { boundarySetReceipt } = await import("../servers/gateway/reports/private-layers.js");
const { sealRunMail } = await import("../servers/gateway/reports/mail-seal.js");
const {
  PRIVATE_LAYER, PRIVATE_LAYER_BOT_TEXT, PRIVATE_ONLY_PROJECT, PRIVATE_ONLY_PROJECT_TEXT,
  artifactPrivateLayerRefusal,
} = await import("../servers/gateway/reports/layer-privacy.js");
const {
  botDestination, grantDestination, privateReleaseCovers, writeRelease, withdrawRelease,
} = await import("../servers/gateway/reports/private-release.js");
const { listPrivateLayerAsks } = await import("../servers/gateway/reports/private-layer-notices.js");

const PROJECT = 7;
const ARTIFACT = "art-bot-notice-1";
const RUN_ID = "rrn-0123456789abcdef";
const OWNER = Object.freeze({ kind: "owner" });
const T0 = 1_700_000_000_000;
const SET = "subdivisions";
const open = [];

after(() => {
  for (const db of open) { try { db.close(); } catch { /* closed */ } }
});

let n = 0;

/**
 * One scratch crow.db with a live report, its head revision, a sealed run whose version is `ARTIFACT`, and the
 * private receipt. The seal carries `privateLayers: true` and the set it drew, exactly as a real run does.
 */
async function freshWorld({ boundarySets = [SET] } = {}) {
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
  const dirPath = boundaryDirFor(PROJECT);
  mkdirSync(dirPath, { recursive: true });
  writeFileSync(join(dirPath, `${SET}.provenance.json`), JSON.stringify({
    id: SET, title: "Synthetic districts", source: "Synthetic squares", licence: "unverified",
    retrieved: "2026-12-07", joinKey: "region_id", features: 1, audience: "private",
  }), "utf8");
  writeFileSync(join(dirPath, `${SET}.geojson`), JSON.stringify({ type: "FeatureCollection", features: [] }), "utf8");

  const report = await createReport(db, { projectId: PROJECT, owner: "owner", botId: null, title: "Weekly listings" });
  const saved = await saveRecipe(db, {
    reportId: report.id,
    authorKind: "owner",
    recipe: {
      blocks: [{
        id: "m1", type: "layered_map",
        settings: { title: "Search area", layers: [{ boundarySet: SET, style: "outline", label: SET }] },
      }],
    },
  });
  const fresh = { ...report, recipe_rev: saved.rev };
  await db.execute({
    sql: `INSERT INTO report_runs (id, report_id, "trigger", requested_by, status, created_at, recipe_rev)
          VALUES (?, ?, 'schedule', 'owner', 'ok', ?, ?)`,
    args: [RUN_ID, report.id, T0, saved.rev],
  });
  await db.execute({
    sql: "INSERT OR IGNORE INTO artifacts (id, title, type) VALUES (?, 'Weekly listings', 'document')",
    args: [ARTIFACT],
  });
  await db.execute({
    sql: `INSERT INTO artifact_versions (artifact_id, n, state, files_json, source_json, size, content_hash, made_by)
          VALUES (?, 1, 'past', '[]', '{"markdown":"# Weekly listings"}', 0, 'abc', 'user')`,
    args: [ARTIFACT],
  });
  await db.execute({
    sql: `INSERT INTO report_versions (artifact_id, n, report_id, run_id, "trigger", allowed_links_json, created_at)
          VALUES (?, 1, ?, ?, 'schedule', '[]', ?)`,
    args: [ARTIFACT, report.id, RUN_ID, T0],
  });
  assert.equal(await sealRunMail(db, {
    reportId: report.id, runId: RUN_ID, trigger: "schedule", requestedBy: "owner",
    title: "Weekly listings", projectId: PROJECT, deliveryMode: "email_full", commentTierDefault: "c",
    status: "ok", artifactId: ARTIFACT, n: 1, markdown: "# Weekly listings", filesJson: "[]",
    allowedLinksJson: "[]", privateLayers: true, boundarySets, recipeRev: saved.rev, now: T0,
  }), true);
  return { db, report: fresh, rev: saved.rev, drawn: [{ id: SET, digest: boundarySetReceipt(dirPath, SET).digest }] };
}

/** The owner notices this world's bell has rung. */
async function noticesOf(db) {
  const { rows } = await db.execute({
    sql: "SELECT title, body, metadata FROM notifications ORDER BY id", args: [],
  });
  return rows;
}

test("a bot is refused in the approved AI-facing words, and the owner is told ONCE in 24 h", async () => {
  const { db, report, rev, drawn } = await freshWorld();
  const destination = botDestination("bobby");
  assert.equal(await artifactPrivateLayerRefusal(db, ARTIFACT, { nonOwner: true, destination }), PRIVATE_LAYER);
  assert.equal(PRIVATE_LAYER_BOT_TEXT,
    "The owner has to allow this report's private map layers for you first; they have been asked.");
  let notices = await noticesOf(db);
  assert.equal(notices.length, 1, "the owner is told");
  assert.match(String(notices[0].body), /draws private map layers \(Synthetic districts\)/);
  assert.match(String(notices[0].body), /the bot bobby/);
  assert.match(String(notices[0].metadata), new RegExp(report.id), "and the notice names only the report");
  assert.ok(!String(notices[0].body).includes("bot:bobby"), "no code word in an owner sentence");

  // A second refusal inside the day records the ask but does not ring again.
  assert.equal(await artifactPrivateLayerRefusal(db, ARTIFACT, { nonOwner: true, destination }), PRIVATE_LAYER);
  notices = await noticesOf(db);
  assert.equal(notices.length, 1, "one notice, not two");
  const asks = await listPrivateLayerAsks({ reportId: report.id });
  assert.equal(asks.asks.length, 1);
  assert.equal(asks.asks[0].destination, destination, "and the page still has the question");

  // The owner's yes for THAT bot covers it (and nothing else).
  await writeRelease(db, { report, destination, recipeRev: rev, setIds: [SET], setDigests: drawn, actor: OWNER });
  assert.equal(await privateReleaseCovers(db, {
    report, destination, recipeRev: rev, drawnSets: drawn,
  }), true);
  assert.equal(await artifactPrivateLayerRefusal(db, ARTIFACT, { nonOwner: true, destination }), null);

  // Withdrawing it closes the read again.
  await withdrawRelease(db, { reportId: report.id, destination, recipeRev: rev, actor: OWNER });
  assert.equal(await artifactPrivateLayerRefusal(db, ARTIFACT, { nonOwner: true, destination }), PRIVATE_LAYER);
});

test("a connected session asks as its own grant, and a private-only project offers no choice", async () => {
  const { db, report, rev, drawn } = await freshWorld();
  const destination = grantDestination("sg_abcdefghijklmnopqrstuv");
  assert.equal(await artifactPrivateLayerRefusal(db, ARTIFACT, { nonOwner: true, destination }), PRIVATE_LAYER);
  const sessionNotice = (await noticesOf(db)).find((row) => /the connected session/.test(String(row.body)));
  assert.ok(sessionNotice, "the notice names the session in the owner's words");

  await writeRelease(db, { report, destination, recipeRev: rev, setIds: [SET], setDigests: drawn, actor: OWNER });
  assert.equal(await artifactPrivateLayerRefusal(db, ARTIFACT, { nonOwner: true, destination }), null);
  assert.equal(await artifactPrivateLayerRefusal(db, ARTIFACT, {
    nonOwner: true, destination: botDestination("another-bot"),
  }), PRIVATE_LAYER, "one session's yes opens nothing for a bot");

  // Private-reports-only: the string-10 refusal, and no ask is recorded for it (there is no choice to offer).
  const before = (await listPrivateLayerAsks({ reportId: report.id })).asks.length;
  writeFileSync(reportsPrivatePath(HOME), JSON.stringify({
    projects: [{ id: PROJECT, uuid: "a".repeat(32), slug: "weekly-listings" }],
  }), { mode: 0o600 });
  try {
    assert.equal(await artifactPrivateLayerRefusal(db, ARTIFACT, { nonOwner: true, destination }), PRIVATE_ONLY_PROJECT);
    assert.equal(PRIVATE_ONLY_PROJECT_TEXT, "This project is private-only, so its reports can't leave Crow.");
    assert.equal((await listPrivateLayerAsks({ reportId: report.id })).asks.length, before,
      "no choice is offered, so nothing is asked");
  } finally {
    rmSync(reportsPrivatePath(HOME), { force: true });
  }
});

test("a run that sealed no set is refused to a bot even when a release covers its revision: one notice, no ask", async () => {
  const { db, report, rev, drawn } = await freshWorld({ boundarySets: [] });
  const destination = botDestination("bobby");
  assert.equal(await artifactPrivateLayerRefusal(db, ARTIFACT, { nonOwner: true, destination }), PRIVATE_LAYER);
  // The owner's yes for this bot at this revision IS written, and it really does cover the revision — and still it
  // opens nothing: the run's record names no set, and no bot-writable recipe row may stand in for one.
  await writeRelease(db, { report, destination, recipeRev: rev, setIds: [SET], setDigests: drawn, actor: OWNER });
  assert.equal(await privateReleaseCovers(db, { report, destination, recipeRev: rev, drawnSets: drawn }), true,
    "the release covers the revision");
  assert.equal(await artifactPrivateLayerRefusal(db, ARTIFACT, { nonOwner: true, destination }), PRIVATE_LAYER,
    "a run that sealed no set is never covered for a non-owner reader");
  // The owner is told once and no question is recorded: there is no tuple to allow, so the page offers nothing.
  const notices = await noticesOf(db);
  assert.equal(notices.length, 1, "one notice, not one per read");
  assert.match(String(notices[0].body), /the bot bobby/);
  assert.equal((await listPrivateLayerAsks({ reportId: report.id })).asks.length, 0,
    "no ask, because there is nothing to allow");
});