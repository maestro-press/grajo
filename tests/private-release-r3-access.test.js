// Round 3, item 2: ACCESS FIRST, then the private-layer answer.
//
// A report artifact that draws a private map layer used to be refused BEFORE the access check, which let an
// unrelated bot learn that the id exists (a different answer from a missing one) and rang the owner's bell for
// a requester that could never have reached the artifact anyway. Now `store.requireAccess` asks the access
// rules first, so:
//   - an actor that could not otherwise reach the artifact gets the SAME not-found a missing id gets, with no
//     ask recorded and no notice rung;
//   - only an actor that WOULD otherwise reach it is answered the approved bot-facing sentence (string 6), and
//     that is the one case where the owner is told.
//
// Harness: an init-db'd scratch crow.db, the artifacts bundle's own tables and store, a scratch CROW_HOME (the
// ask and notice ledgers), real artifacts rows written by the store itself. Nothing starts a bot.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const root = mkdtempSync(join(tmpdir(), "private-release-r3-access-"));
process.env.CROW_DATA_DIR = join(root, "master");
process.env.CROW_HOME = join(root, "home");
delete process.env.CROW_DB_PATH;
process.env.CROW_TASKS_DB_PATH = join(root, "master", "tasks.db");
mkdirSync(process.env.CROW_HOME, { recursive: true });
const REPO = new URL("..", import.meta.url).pathname;
const MASTER = join(root, "master", "crow.db");
const HOME = process.env.CROW_HOME;
const BUNDLE = join(REPO, "bundles", "artifacts", "server");
const bundleImport = (f) => import(pathToFileURL(join(BUNDLE, f)).href);

const { createDbClient } = await import("../servers/db.js");
const { markdownBlocks } = await import("../servers/blog/renderer.js");
const { boundaryDirFor } = await import("../servers/shared/boundary-sets.js");
const { initArtifactsTables } = await bundleImport("init-tables.js");
const store = await bundleImport("store.js");
const { createLocalBlobStore } = await bundleImport("blob-store.js");
const { saveRecipe } = await import("../servers/gateway/reports/store.js");
const { sealRunMail } = await import("../servers/gateway/reports/mail-seal.js");
const {
  ASK_LEDGER_FILE, listPrivateLayerAsks,
} = await import("../servers/gateway/reports/private-layer-notices.js");
const { PRIVATE_LAYER_BOT_TEXT } = await import("../servers/gateway/reports/layer-privacy.js");

const PROJECT = 7;
const SET = "districts";
const T0 = 1_700_000_000_000;
const BOT_TEXT = PRIVATE_LAYER_BOT_TEXT;
const ASKS = () => join(HOME, "secrets", ASK_LEDGER_FILE);

const open = [];

before(() => {
  mkdirSync(join(root, "master"), { recursive: true });
  execFileSync(process.execPath, ["scripts/init-db.js"], {
    env: { ...process.env, CROW_DATA_DIR: join(root, "master") },
    stdio: "pipe",
    cwd: REPO,
  });
});

after(() => {
  for (const db of open) { try { db.close(); } catch { /* closed */ } }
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
  return db;
}

function blobsFor(label) {
  const dir = join(root, "blobs-" + label);
  mkdirSync(dir, { recursive: true });
  return createLocalBlobStore(dir);
}

function mapRecipe() {
  return {
    blocks: [{
      id: "m1",
      type: "layered_map",
      settings: { title: "Search area", layers: [{ boundarySet: SET, style: "outline", label: SET }] },
    }],
  };
}

function writeSet() {
  const dir = boundaryDirFor(PROJECT);
  mkdirSync(dir, { recursive: true });
  const receipt = JSON.stringify({
    id: SET, title: "Synthetic districts", source: "Synthetic squares", licence: "unverified",
    retrieved: "2026-12-07", joinKey: "region_id", features: 1, audience: "private",
  });
  writeFileSync(join(dir, `${SET}.provenance.json`), receipt, "utf8");
  writeFileSync(join(dir, `${SET}.geojson`), JSON.stringify({ type: "FeatureCollection", features: [] }), "utf8");
}

/**
 * One REPORT artifact whose run sealed a private boundary set: the artifact, its version, the report, the run,
 * the mapping row and the seal.
 */
async function privateArtifact(db, { label, creator = { kind: "bot", id: "bobby" } } = {}) {
  const blobs = blobsFor(label);
  const art = await store.createArtifact(db, blobs, {
    title: "Weekly listings", type: "document", source: { markdown: "# Weekly listings" }, actor: creator,
  }, { markdownBlocks });
  const reportId = `rpt-${label.padEnd(16, "0").replace(/[^0-9a-f]/g, "0")}`.slice(0, 20);
  const runId = `rrn-${reportId.slice(4)}`;
  await db.execute({
    sql: "INSERT INTO reports (id, project_id, owner, title, status, recipe_json, recipe_rev, delivery_mode, comment_tier_default, created_at, updated_at) VALUES (?, ?, 'owner', 'Weekly listings', 'live', '{\"blocks\":[]}', 0, 'crow_only', 'c', ?, ?)",
    args: [reportId, PROJECT, T0, T0],
  });
  const saved = await saveRecipe(db, { reportId, recipe: mapRecipe(), authorKind: "owner" });
  await db.execute({
    sql: "INSERT INTO report_runs (id, report_id, \"trigger\", requested_by, status, recipe_rev, created_at) VALUES (?, ?, 'manual', 'owner', 'ok', ?, ?)",
    args: [runId, reportId, saved.rev, T0],
  });
  const ok = await sealRunMail(db, {
    reportId, runId, trigger: "manual", requestedBy: "owner", title: "Weekly listings",
    projectId: PROJECT, deliveryMode: "crow_only", commentTierDefault: "c", status: "ok",
    artifactId: art.id, n: art.versionN, markdown: "# Weekly listings", filesJson: "[]",
    allowedLinksJson: "[]", privateLayers: true, boundarySets: [SET], recipeRev: saved.rev, now: T0,
  });
  assert.equal(ok, true, "the run sealed");
  await db.execute({
    sql: "INSERT INTO report_versions (artifact_id, n, report_id, run_id, \"trigger\", allowed_links_json, created_at) VALUES (?, ?, ?, ?, 'manual', '[]', ?)",
    args: [art.id, art.versionN, reportId, runId, T0],
  });
  return { art, reportId, runId, blobs };
}

const notifications = async (db) => (await db.execute({
  sql: "SELECT COUNT(*) AS n FROM notifications WHERE source = 'reports'", args: [],
})).rows[0].n;
const askFileRows = () => {
  if (!existsSync(ASKS())) return 0;
  try {
    const doc = JSON.parse(readFileSync(ASKS(), "utf8"));
    return Object.keys(doc.entries || {}).length;
  } catch {
    return -1;
  }
};

test("a bot that could not reach the artifact gets the missing-id answer, with no ask and no notice", async () => {
  writeSet();
  const db = await freshDb();
  const { art, reportId } = await privateArtifact(db, { label: "accpriv" });
  const eve = { kind: "bot", id: "eve", thread: "perchlive-eve", gateway: "perch" };

  let missing = null;
  try { await store.requireAccess(db, eve, "art_missing000"); } catch (e) { missing = e; }
  let withheld = null;
  try { await store.requireAccess(db, eve, art.id); } catch (e) { withheld = e; }
  assert.ok(missing && withheld, "both refuse");
  assert.equal(withheld.code, missing.code, "the same code a missing id answers");
  assert.equal(withheld.message, missing.message, "and the same sentence");
  assert.equal(withheld.message, "no such artifact", "the plain not-found, never the private-layer sentence");
  assert.notEqual(withheld.message, BOT_TEXT);

  assert.equal(askFileRows(), 0, "no ask was recorded");
  assert.equal(await notifications(db), 0, "and the owner was not told");
  assert.deepEqual(await listPrivateLayerAsks({ reportId }), { asks: [], fault: null });
});

test("a connected session with no filing in the project gets the missing-id answer too", async () => {
  writeSet();
  const db = await freshDb();
  const { art } = await privateArtifact(db, { label: "accgrant" });
  const grant = { kind: "grant", id: "g-unrelated", projectId: PROJECT };
  let missing = null;
  try { await store.requireAccess(db, grant, "art_missing111"); } catch (e) { missing = e; }
  let withheld = null;
  try { await store.requireAccess(db, grant, art.id); } catch (e) { withheld = e; }
  assert.equal(withheld.code, missing.code);
  assert.equal(withheld.message, missing.message);
  assert.equal(askFileRows(), 0, "not filed in its project, so nothing was asked");
  assert.equal(await notifications(db), 0);
});

test("a bot that WOULD otherwise reach it is answered string 6, and the owner is told once", async () => {
  writeSet();
  const db = await freshDb();
  // `bobby` made this artifact, so the access rules admit it — the private layer is the only thing left.
  const { art, reportId } = await privateArtifact(db, { label: "accowner" });
  const bobby = { kind: "bot", id: "bobby", thread: "perchlive-bobby", gateway: "perch" };
  let refused = null;
  try { await store.requireAccess(db, bobby, art.id); } catch (e) { refused = e; }
  assert.ok(refused, "it is refused");
  assert.equal(refused.code, "not_found", "the established code, so there is still no existence oracle");
  assert.equal(refused.message, BOT_TEXT, "with the approved AI-facing sentence");
  assert.equal(askFileRows(), 1, "the question is recorded for the owner's page");
  assert.equal(await notifications(db), 1, "and the owner is told once");
  const listed = await listPrivateLayerAsks({ reportId });
  assert.equal(listed.asks.length, 1);
  assert.equal(listed.asks[0].destination, "bot:bobby");
  assert.equal(listed.asks[0].runId, `rrn-${reportId.slice(4)}`);
  assert.equal(listed.asks[0].artifactId, art.id, "the ask names the artifact version the seal names");
  assert.equal(listed.asks[0].n, 1);

  // A grant the owner writes for a bot it never let read: the bot now reaches the access rules, and is answered
  // with the same sentence (never a plain not-found), because the owner has something to decide.
  await db.execute({ sql: "INSERT INTO artifact_bot_access (artifact_id, bot_id) VALUES (?, ?)", args: [art.id, "eve"] });
  let eveRefused = null;
  try { await store.requireAccess(db, { kind: "bot", id: "eve" }, art.id); } catch (e) { eveRefused = e; }
  assert.equal(eveRefused.message, BOT_TEXT);
  assert.equal(askFileRows(), 2, "one ask per requester");
});