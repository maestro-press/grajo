// Backlog 124: PUBLISHING a report artifact that draws a private map layer asks the owner first (#347's
// releases + #216's artifact_publish).
//
// What this pins, all of it with NOTHING written on a refusal and nothing sent anywhere:
//   - a pinned publish, and a follow-latest publish, of an artifact whose VERIFIED seal names a private
//     boundary set answer `private_layer_choice` with the layers, the destination, the recipe revision and the
//     digest the owner's own page shows — and write no `artifact_publications` row, no `published_version`, no
//     audit row;
//   - once the owner's page writes the `publish` release (`writeReleaseForArtifact`, from a checked choice),
//     the same publish goes ahead;
//   - `getPublication` reports WITHHELD (`version: null, withheld: "private_layer"`) when the version a
//     publication would show draws a private set that is not covered, or whose release was withdrawn — and
//     never falls back to an older version;
//   - a private-reports-only project answers `private_only_project` (its approved sentence), and a drawn set
//     with no readable receipt (nothing to pin) answers go-live's hard `private_layer_public_link`;
//   - the MCP tool takes NO digest and NO choice from its caller (the schema has neither), and its refusal
//     carries the one model-facing line naming the owner's private map layers page — report ids only;
//   - an artifact that draws nothing private publishes exactly as before, and a bot still never publishes.
//
// Harness: an init-db'd scratch crow.db copied per test, the artifacts bundle's own tables, real mail seals
// through `sealRunMail`, real receipts on disk, a scratch CROW_HOME (the release ledger) and the artifacts MCP
// server over an in-memory transport. No server of Crow's starts and no mail is sent.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { markPreEra } from "./helpers/artifact-trust-era.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";

const root = mkdtempSync(join(tmpdir(), "artifact-publish-private-"));
process.env.CROW_DATA_DIR = join(root, "master");
process.env.CROW_HOME = join(root, "home");
delete process.env.CROW_DB_PATH;
process.env.CROW_TASKS_DB_PATH = join(root, "master", "tasks.db");
mkdirSync(join(root, "master"), { recursive: true });
mkdirSync(process.env.CROW_HOME, { recursive: true });
mkdirSync(join(process.env.CROW_HOME, "secrets"), { recursive: true, mode: 0o700 });
chmodSync(join(process.env.CROW_HOME, "secrets"), 0o700);
// The fixtures below seed raw (unrecorded) clean artifact rows: this home predates the trust record, so the
// DB columns still decide (the same additive setup tests/artifacts-publish.test.js uses).
markPreEra(process.env.CROW_HOME);

const REPO = new URL("..", import.meta.url).pathname;
const MASTER = join(root, "master", "crow.db");
const HOME = process.env.CROW_HOME;
const BUNDLE = join(REPO, "bundles", "artifacts", "server");

const { createDbClient } = await import("../servers/db.js");
const { boundaryDirFor } = await import("../servers/shared/boundary-sets.js");
const { markdownBlocks } = await import("../servers/blog/renderer.js");
const { createReport, saveRecipe } = await import("../servers/gateway/reports/store.js");
const { sealRunMail } = await import("../servers/gateway/reports/mail-seal.js");
const { PRIVATE_ONLY_PROJECT_TEXT, SEAL_UNREADABLE, VERSION_UNSEALED, artifactPrivateLayerRefusal, mailSealKeyOf } = await import("../servers/gateway/reports/layer-privacy.js");
const { PRIVATE_LAYER_CHOICE_TEXT } = await import("../servers/gateway/reports/private-layer-api-copy.js");
const {
  DEST_BLOG, DEST_PUBLISH, PRIVATE_LAYER_CHOICE, PRIVATE_RELEASE_LEDGER_FILE,
  artifactPublishRefusal, artifactReleaseChoice, artifactVersionClear, privateReleaseCovers,
  writeReleaseForArtifact, withdrawRelease,
} = await import("../servers/gateway/reports/private-release.js");
const { PRIVATE_LAYER_PUBLIC_LINK } = await import("../servers/gateway/reports/private-layers.js");
const { initArtifactsTables } = await import(pathToFileURL(join(BUNDLE, "init-tables.js")).href);
const { createLocalBlobStore } = await import(pathToFileURL(join(BUNDLE, "blob-store.js")).href);
const store = await import(pathToFileURL(join(BUNDLE, "store.js")).href);
const { createArtifactsMcpServer, privateLayerOwnerHint } = await import(pathToFileURL(join(BUNDLE, "mcp.js")).href);

const PROJECT = 7;
const SET = "districts";
const OTHER_SET = "subdivisions";
const ORDINARY = "regions";
const OWNER = Object.freeze({ kind: "owner" });
const T0 = 1_700_000_000_000;
const REPORT_ID_SHAPE = /^rpt-[0-9a-f]{16}$/;

const open = [];

before(() => {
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

/* ----------------------------------------------------------------------------------- the harness */

/** One boundary set on disk. `audience: "private"` is what makes its receipt hold the layer in Crow. */
function writeSet(id, { audience = "private" } = {}) {
  const dir = boundaryDirFor(PROJECT);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${id}.provenance.json`), JSON.stringify({
    id, title: `Synthetic ${id}`, source: "Synthetic squares", licence: "unverified",
    retrieved: "2026-12-07", joinKey: "region_id", features: 1, ...(audience ? { audience } : {}),
  }), "utf8");
  writeFileSync(join(dir, `${id}.geojson`), JSON.stringify({ type: "FeatureCollection", features: [] }), "utf8");
}

function mapRecipe(...ids) {
  return {
    blocks: [{
      id: "m1",
      type: "layered_map",
      settings: { title: "Search area", layers: ids.map((id) => ({ boundarySet: id, style: "outline", label: id })) },
    }],
  };
}

/** The release ledger is one file per home: no test may inherit another test's answer. */
function resetHome() {
  try { unlinkSync(join(HOME, "secrets", PRIVATE_RELEASE_LEDGER_FILE)); } catch { /* nothing there */ }
}

function writePrivateList(entries) {
  const file = join(HOME, "secrets", "reports-private-projects.json");
  if (entries == null) { try { unlinkSync(file); } catch { /* nothing there */ } return; }
  writeFileSync(file, JSON.stringify({ projects: entries }), { mode: 0o600 });
}

let seq = 0;

async function freshDb() {
  const dir = join(root, "t" + (++seq));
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
  return db;
}

let reportSeq = 0;

/** A live report whose HEAD recipe draws `sets`, made the way the reports store makes one. */
async function newReport(db, ...sets) {
  reportSeq += 1;
  const report = await createReport(db, {
    projectId: PROJECT, owner: "owner", botId: null, title: `Weekly listings ${reportSeq}`,
  });
  await saveRecipe(db, { reportId: report.id, recipe: mapRecipe(...sets), authorKind: "owner" });
  return report.id;
}

/**
 * ONE artifact version, and the report version row + SEALED run behind it: the seal is what makes a private
 * layer a fact this product acts on (it names the artifact version and the sets the run drew).
 */
async function addVersion(db, {
  artifactId, version = 1, reportId, runId, sets = [SET], privateLayers = true, rev = 1, title = "Weekly listings",
} = {}) {
  await db.execute({
    sql: `INSERT OR IGNORE INTO artifacts (id, title, type, received, title_tainted, current_version)
          VALUES (?, ?, 'document', 0, 0, ?)`,
    args: [artifactId, title, version],
  });
  await db.execute({ sql: "UPDATE artifacts SET current_version = ? WHERE id = ?", args: [version, artifactId] });
  await db.execute({
    sql: `INSERT INTO artifact_versions (artifact_id, n, state, files_json, source_json, size, content_hash, made_by, untrusted_input)
          VALUES (?, ?, 'current', '[]', '{"markdown":"# Weekly listings"}', 0, 'abc', 'user', 0)`,
    args: [artifactId, version],
  });
  await db.execute({
    sql: `INSERT INTO report_runs (id, report_id, "trigger", requested_by, status, created_at, recipe_rev)
          VALUES (?, ?, 'manual', 'owner', 'ok', ?, ?)`,
    args: [runId, reportId, T0, rev],
  });
  const sealed = await sealRunMail(db, {
    reportId, runId, trigger: "manual", requestedBy: "owner", title,
    projectId: PROJECT, deliveryMode: "email_full", commentTierDefault: "c", status: "ok",
    artifactId, n: version, markdown: "# Weekly listings", filesJson: "[]", allowedLinksJson: "[]",
    recipeRev: rev,
    privateLayers, ...(Array.isArray(sets) && sets.length ? { boundarySets: sets } : {}), now: T0,
  });
  assert.equal(sealed, true, "the run sealed");
  await db.execute({
    sql: `INSERT INTO report_versions (artifact_id, n, report_id, run_id, "trigger", allowed_links_json, created_at)
          VALUES (?, ?, ?, ?, 'manual', '[]', ?)`,
    args: [artifactId, version, reportId, runId, T0],
  });
}

/** An artifact the owner made: no reports half at all (a page, a document, a diagram). */
async function plainArtifact(db, artifactId = "art_plain", versions = 1) {
  await db.execute({
    sql: `INSERT INTO artifacts (id, title, type, received, title_tainted, current_version)
          VALUES (?, 'Plain page', 'page', 0, 0, ?)`,
    args: [artifactId, versions],
  });
  for (let n = 1; n <= versions; n += 1) {
    await db.execute({
      sql: `INSERT INTO artifact_versions (artifact_id, n, state, files_json, source_json, size, content_hash, made_by, untrusted_input)
            VALUES (?, ?, ?, '[]', ?, 0, 'abc', 'user', 0)`,
      args: [artifactId, n, n === versions ? "current" : "past", JSON.stringify({ html: `<p>v${n}</p>` })],
    });
  }
}

const publicationRows = async (db, artifactId) => (await db.execute({
  sql: "SELECT target, name FROM artifact_publications WHERE artifact_id = ? ORDER BY target", args: [artifactId],
})).rows;
const publishAudits = async (db, artifactId) => (await db.execute({
  sql: "SELECT 1 AS n FROM artifact_audit WHERE artifact_id = ? AND action = 'publish'", args: [artifactId],
})).rows;

/** The owner's own page writes the release: a CHECKED choice, then `writeReleaseForArtifact`. */
async function ownerAllows(db, artifactId, destination = DEST_PUBLISH) {
  const choice = await artifactReleaseChoice(db, { artifactId, destination });
  assert.ok(choice, "the owner is shown a private layer to allow");
  const written = await writeReleaseForArtifact(db, { artifactId, destination, actor: OWNER, choice });
  return { choice, written };
}

/** The artifacts MCP server with one fixed actor, driven over an in-memory transport. */
async function mcpFor(db, actor) {
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const server = createArtifactsMcpServer({
    db, blobs: createLocalBlobStore(join(root, "blobs-" + (++seq))), McpServer, z,
    renderDeps: { markdownBlocks }, onVersion: async () => {}, onRoundDone: async () => {},
    emitExternal: async () => ({ delivered: true }), cardMadeByOwner: async () => false,
    actorFor: () => actor,
  });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const c = new Client({ name: "artifact-publish-private-layer-test", version: "0" });
  await server.connect(serverSide);
  await c.connect(clientSide);
  const close = c.close.bind(c);
  c.close = async () => { try { await close(); } finally { try { await server.close(); } catch { /* closed */ } } };
  return c;
}

const callTool = async (c, name, args) => {
  const r = await c.callTool({ name, arguments: args });
  return { err: r.isError ? r.content[0].text : null, data: r.isError ? null : JSON.parse(r.content[0].text) };
};

/* ----------------------------------------------------------------- the publish-time gate, pinned */

test("a pinned publish of a private-layer report artifact answers private_layer_choice and writes nothing", async () => {
  resetHome();
  writeSet(SET);
  const db = await freshDb();
  const reportId = await newReport(db, SET);
  await addVersion(db, { artifactId: "art_pinned", reportId, runId: "rrn-aaaaaaaaaaaaaaa1" });
  assert.match(reportId, REPORT_ID_SHAPE, "the harness uses the report id shape the product mints");

  await assert.rejects(
    store.publishArtifact(db, { artifactId: "art_pinned", target: "app", actor: OWNER }),
    (e) => {
      assert.equal(e.code, "private_layer_choice");
      assert.equal(e.code, PRIVATE_LAYER_CHOICE);
      assert.equal(e.message, PRIVATE_LAYER_CHOICE_TEXT, "the approved sentence, never a value from a row");
      assert.deepEqual(e.choice.destinations, [DEST_PUBLISH], "the artifact public link is the `publish` destination");
      assert.deepEqual(e.choice.setIds, [SET]);
      assert.deepEqual(e.choice.layers, [{ id: SET, title: `Synthetic ${SET}` }], "the layers the owner is shown");
      assert.equal(typeof e.choice.digest, "string");
      assert.equal(e.choice.digest.length, 64, "the digest that binds the owner's answer to what was shown");
      assert.deepEqual(e.choice.runs.map((run) => run.reportId), [reportId], "the reports it would release");
      return true;
    },
  );
  const art = await store.getArtifact(db, "art_pinned");
  assert.equal(art.published_version, null, "no publish state was written");
  assert.equal(art.published_mode, null);
  assert.deepEqual(await publicationRows(db, "art_pinned"), [], "no destination row");
  assert.deepEqual(await publishAudits(db, "art_pinned"), [], "and nothing was audited as a publish");
});

test("a follow-latest publish asks the same question, and writes nothing either", async () => {
  resetHome();
  writeSet(SET);
  const db = await freshDb();
  const reportId = await newReport(db, SET);
  await addVersion(db, { artifactId: "art_latest", reportId, runId: "rrn-bbbbbbbbbbbbbbb2" });

  await assert.rejects(
    store.publishArtifact(db, { artifactId: "art_latest", target: "app", version: "latest", actor: OWNER }),
    (e) => e.code === "private_layer_choice" && e.choice.destinations.includes(DEST_PUBLISH),
  );
  assert.equal((await store.getArtifact(db, "art_latest")).published_version, null);
  assert.deepEqual(await publicationRows(db, "art_latest"), []);
  assert.deepEqual(await publishAudits(db, "art_latest"), []);
});

test("after the owner's `publish` release the same publish goes ahead", async () => {
  resetHome();
  writeSet(SET);
  const db = await freshDb();
  const reportId = await newReport(db, SET);
  await addVersion(db, { artifactId: "art_allowed", reportId, runId: "rrn-ccccccccccccccc3" });

  const { written } = await ownerAllows(db, "art_allowed");
  assert.equal(written, 1, "one release, for the one run the owner was shown");

  const publication = await store.publishArtifact(db, { artifactId: "art_allowed", target: "app", actor: OWNER });
  assert.deepEqual(publication, {
    mode: "pinned", version: 1, targets: [{ target: "app", name: "Weekly listings", icon: null }],
  });
  assert.deepEqual(await publicationRows(db, "art_allowed"), [{ target: "app", name: "Weekly listings" }]);
  assert.equal((await publishAudits(db, "art_allowed")).length, 1, "and now it is audited");
  // Follow-latest on the same artifact is covered by the same release.
  const latest = await store.publishArtifact(db, { artifactId: "art_allowed", target: "app", version: "latest", actor: OWNER });
  assert.deepEqual([latest.mode, latest.version], ["latest", 1]);
});

/* --------------------------------------------------------- the version a publication is allowed to show */

test("a later version drawing a NEW private set is withheld, not shown, until the owner allows it", async () => {
  resetHome();
  writeSet(SET);
  writeSet(OTHER_SET);
  const db = await freshDb();
  const reportId = await newReport(db, SET, OTHER_SET);
  await addVersion(db, { artifactId: "art_follow", reportId, runId: "rrn-ddddddddddddddd4" });
  await ownerAllows(db, "art_follow");
  assert.equal((await store.publishArtifact(db, { artifactId: "art_follow", target: "app", version: "latest", actor: OWNER })).version, 1);

  // A run seals version 2 while the owner is not looking, drawing a set no release names.
  await addVersion(db, { artifactId: "art_follow", version: 2, reportId, runId: "rrn-eeeeeeeeeeeeeee5", sets: [OTHER_SET] });
  const withheld = await store.getPublication(db, "art_follow");
  assert.deepEqual(withheld, {
    mode: "latest", version: null, targets: [{ target: "app", name: "Weekly listings", icon: null }],
    withheld: "private_layer",
  }, "the publication shows NOTHING — it never falls back to version 1");
  // The publish gate agrees: version 2 is not covered for `publish`.
  await assert.rejects(
    store.publishArtifact(db, { artifactId: "art_follow", target: "app", version: "latest", actor: OWNER }),
    (e) => e.code === "private_layer_choice",
  );

  await ownerAllows(db, "art_follow");
  assert.deepEqual(await store.getPublication(db, "art_follow"), {
    mode: "latest", version: 2, targets: [{ target: "app", name: "Weekly listings", icon: null }],
  }, "the owner's release moves the published page to version 2");
});

test("a withdrawn release makes a pinned publication report withheld", async () => {
  resetHome();
  writeSet(SET);
  const db = await freshDb();
  const reportId = await newReport(db, SET);
  await addVersion(db, { artifactId: "art_withdrawn", reportId, runId: "rrn-fffffffffffffff6" });
  await ownerAllows(db, "art_withdrawn");
  const published = await store.publishArtifact(db, { artifactId: "art_withdrawn", target: "app", actor: OWNER });
  assert.deepEqual([published.mode, published.version], ["pinned", 1]);

  await withdrawRelease(db, { reportId, destination: DEST_PUBLISH, recipeRev: 1, actor: OWNER });
  assert.deepEqual(await store.getPublication(db, "art_withdrawn"), {
    mode: "pinned", version: null, targets: [{ target: "app", name: "Weekly listings", icon: null }],
    withheld: "private_layer",
  }, "a pinned version is re-checked on every read, so the withdrawal withholds it");
  // And the gate refuses a fresh publish of it.
  await assert.rejects(
    store.publishArtifact(db, { artifactId: "art_withdrawn", target: "app", actor: OWNER }),
    (e) => e.code === "private_layer_choice",
  );
});

/* ------------------------------------------------------------------------ the two hard refusals */

test("a private-reports-only project answers private_only_project, and nothing is written", async () => {
  resetHome();
  writeSet(SET);
  const db = await freshDb();
  const reportId = await newReport(db, SET);
  await addVersion(db, { artifactId: "art_private", reportId, runId: "rrn-ggggggggggggggg7" });
  writePrivateList([{ id: PROJECT }]);
  try {
    await assert.rejects(
      store.publishArtifact(db, { artifactId: "art_private", target: "app", actor: OWNER }),
      (e) => {
        assert.equal(e.code, "private_only_project");
        assert.equal(e.message, PRIVATE_ONLY_PROJECT_TEXT, "the approved private-only sentence");
        return true;
      },
    );
  } finally {
    writePrivateList(null);
  }
  assert.equal((await store.getArtifact(db, "art_private")).published_version, null);
  assert.deepEqual(await publicationRows(db, "art_private"), []);
  assert.deepEqual(await publishAudits(db, "art_private"), []);
});

test("a drawn set with no readable receipt cannot be released: private_layer_public_link", async () => {
  resetHome();
  writeSet(SET);
  const db = await freshDb();
  const reportId = await newReport(db, SET, "ghostlayers");
  // `ghostlayers` passed the id rule and was sealed by the run, but no receipt is on disk: nothing can be
  // pinned, so the owner cannot be given a yes (go-live's hard refusal, and nothing offered to allow).
  await addVersion(db, { artifactId: "art_unpinnable", reportId, runId: "rrn-hhhhhhhhhhhhhhh8", sets: [SET, "ghostlayers"] });

  const choice = await artifactReleaseChoice(db, { artifactId: "art_unpinnable", destination: DEST_PUBLISH });
  assert.equal(choice.unreleasable, true, "the harness really is unpinnable");

  await assert.rejects(
    store.publishArtifact(db, { artifactId: "art_unpinnable", target: "app", actor: OWNER }),
    (e) => {
      assert.equal(e.code, PRIVATE_LAYER_PUBLIC_LINK, "go-live's hard refusal code");
      assert.equal(e.message, PRIVATE_LAYER_PUBLIC_LINK, "reusing its text");
      assert.equal(e.choice, undefined, "there is no choice to show: nothing could ever cover it");
      return true;
    },
  );
  assert.deepEqual(await publicationRows(db, "art_unpinnable"), []);
  assert.equal((await store.getPublication(db, "art_unpinnable")), null, "and it is not published");
});

/* -------------------------------------------------------------------------- the ordinary cases */

test("an artifact that draws nothing private publishes exactly as before", async () => {
  resetHome();
  writeSet(ORDINARY, { audience: null });
  const db = await freshDb();
  // (a) a plain artifact: no reports half at all.
  await plainArtifact(db, "art_plain", 2);
  assert.deepEqual(await store.publishArtifact(db, { artifactId: "art_plain", target: "app", actor: OWNER }), {
    mode: "pinned", version: 2, targets: [{ target: "app", name: "Plain page", icon: null }],
  });
  // (b) a REPORT artifact whose sealed run drew only an ordinary set: nothing to ask, published as before.
  const reportId = await newReport(db, ORDINARY);
  await addVersion(db, { artifactId: "art_ordinary", reportId, runId: "rrn-iiiiiiiiiiiiiii9", sets: [ORDINARY], privateLayers: false });
  assert.deepEqual(await store.publishArtifact(db, { artifactId: "art_ordinary", target: "app", actor: OWNER }), {
    mode: "pinned", version: 1, targets: [{ target: "app", name: "Weekly listings", icon: null }],
  });
  assert.equal((await store.getPublication(db, "art_ordinary")).withheld, undefined);
});

test("a bot still can never publish — not even to ask the private-layer question", async () => {
  resetHome();
  writeSet(SET);
  const db = await freshDb();
  const reportId = await newReport(db, SET);
  await addVersion(db, { artifactId: "art_bot", reportId, runId: "rrn-jjjjjjjjjjjjjj10" });
  await db.execute({
    sql: "INSERT OR IGNORE INTO artifact_bot_access (artifact_id, bot_id) VALUES ('art_bot', 'bobby')", args: [],
  });
  const asBot = await mcpFor(db, { kind: "bot", id: "bobby", thread: "perchlive-private", gateway: "perch" });
  try {
    const r = await callTool(asBot, "artifact_publish", { artifact_id: "art_bot", target: "app" });
    assert.match(String(r.err), /^\[forbidden\]/, "the tool refuses before the store's private-layer gate");
    assert.equal(r.data, null);
  } finally {
    await asBot.close();
  }
  assert.deepEqual(await publicationRows(db, "art_bot"), []);
  await assert.rejects(
    store.publishArtifact(db, { artifactId: "art_bot", target: "app", actor: { kind: "bot", id: "bobby", thread: "perchlive-private" } }),
    (e) => e.code === "forbidden",
  );
});

/* ------------------------------------------------------------------------------ the MCP tool's wire */

test("the MCP tool's refusal names the owner's private map layers page, one line per report", async () => {
  resetHome();
  writeSet(SET);
  const db = await freshDb();
  const reportId = await newReport(db, SET);
  await addVersion(db, { artifactId: "art_tool", reportId, runId: "rrn-kkkkkkkkkkkkk11" });
  const op = await mcpFor(db, OWNER);
  try {
    const r = await callTool(op, "artifact_publish", { artifact_id: "art_tool", target: "app" });
    assert.match(String(r.err), /^\[private_layer_choice\] /);
    assert.ok(String(r.err).includes(PRIVATE_LAYER_CHOICE_TEXT), r.err);
    const lines = String(r.err).split("\n").filter((line) => line.startsWith("Ask the owner to allow"));
    assert.deepEqual(lines, [
      `Ask the owner to allow "publish" for this report on its private map layers page: /dashboard/reports/${reportId}/private-layers`,
    ], "one line per report id the choice names, ids only");
    assert.equal(r.data, null);
  } finally {
    await op.close();
  }
  assert.deepEqual(await publicationRows(db, "art_tool"), []);
});

test("the MCP tool takes no digest and no choice from its caller", async () => {
  resetHome();
  writeSet(SET);
  const db = await freshDb();
  const reportId = await newReport(db, SET);
  await addVersion(db, { artifactId: "art_smuggle", reportId, runId: "rrn-lllllllllllll12" });
  const choice = await artifactReleaseChoice(db, { artifactId: "art_smuggle", destination: DEST_PUBLISH });
  const op = await mcpFor(db, OWNER);
  try {
    const { tools } = await op.listTools();
    const tool = tools.find((t) => t.name === "artifact_publish");
    assert.ok(tool, "artifact_publish is registered");
    const properties = Object.keys(tool.inputSchema?.properties || {});
    assert.equal(properties.includes("digest"), false, "the schema has no digest");
    assert.equal(properties.includes("choice"), false, "and no choice");
    assert.equal(properties.includes("privateLayerChoice"), false);
    // The caller brings the REAL digest anyway: the schema has no such field, so the answer is never taken.
    let smuggled;
    try {
      smuggled = await callTool(op, "artifact_publish", {
        artifact_id: "art_smuggle", target: "app",
        digest: choice.digest, choice: { digest: choice.digest, destinations: [DEST_PUBLISH] },
        privateLayerChoice: { digest: choice.digest, destinations: [DEST_PUBLISH] },
      });
    } catch (e) {
      smuggled = { err: `[rejected] ${e.message}`, data: null }; // a stricter SDK refusing the extra keys is fine
    }
    assert.equal(smuggled.data, null, "nothing was published");
    assert.equal((await store.getArtifact(db, "art_smuggle")).published_version, null);
  } finally {
    await op.close();
  }
  assert.deepEqual(await publicationRows(db, "art_smuggle"), []);
  assert.deepEqual(await publishAudits(db, "art_smuggle"), []);
});

test("the model-facing line carries report ids only, and only for the private-layer question", () => {
  const line = (id) => `Ask the owner to allow "publish" for this report on its private map layers page: /dashboard/reports/${id}/private-layers`;
  const id = "rpt-0123456789abcdef";
  assert.deepEqual(
    privateLayerOwnerHint({ code: "private_layer_choice", choice: { runs: [{ reportId: id }, { reportId: id }] } }),
    [line(id)],
    "one line per report, no repeat",
  );
  assert.deepEqual(privateLayerOwnerHint({
    code: "private_layer_choice",
    choice: { runs: [{ reportId: id }, { reportId: "rpt-0123456789abcde\u0000" }, { reportId: "<script>" }, {}, null] },
  }), [line(id)], "an id of any other shape gets no line at all");
  assert.deepEqual(privateLayerOwnerHint({ code: "forbidden" }), [], "no line for any other refusal");
  assert.deepEqual(privateLayerOwnerHint(null), []);
  assert.deepEqual(privateLayerOwnerHint({ code: "private_layer_choice" }), [], "a choice with no runs names nothing");
});

/* ------------------------------------------------- #366: deleting evidence must never open the gate */

/**
 * BOTH surfaces of the publish judgement at once: the gate answers go-live's HARD refusal (nothing offered to
 * allow, nothing written or audited), and `getPublication` shows no version at all — never an older one.
 */
async function assertPublishClosed(db, artifactId) {
  const pubs = (await publicationRows(db, artifactId)).length;
  const audits = (await publishAudits(db, artifactId)).length;
  await assert.rejects(
    store.publishArtifact(db, { artifactId, target: "app", actor: OWNER }),
    (e) => {
      assert.equal(e.code, PRIVATE_LAYER_PUBLIC_LINK, "the hard refusal, never private_layer_choice");
      assert.equal(e.message, PRIVATE_LAYER_PUBLIC_LINK, "reusing go-live's text");
      assert.equal(e.choice, undefined, "nothing to allow: no release could ever cover it");
      return true;
    },
  );
  assert.equal((await publicationRows(db, artifactId)).length, pubs, "no destination row was written");
  assert.equal((await publishAudits(db, artifactId)).length, audits, "and nothing was audited as a publish");
  const shown = await store.getPublication(db, artifactId);
  assert.ok(shown, "the artifact still has its publication row");
  assert.equal(shown.version, null, "getPublication shows no version");
  assert.equal(shown.withheld, "private_layer");
}

test("#366: the (artifact, n) mapping row a bot deleted does not clear that version", async () => {
  resetHome();
  writeSet(SET);
  const db = await freshDb();
  const reportId = await newReport(db, SET);
  await addVersion(db, { artifactId: "art_row_gone", reportId, runId: "rrn-nnnnnnnnnnnnn14" });
  await addVersion(db, {
    artifactId: "art_row_gone", version: 2, reportId, runId: "rrn-ooooooooooooooo15",
  });
  await ownerAllows(db, "art_row_gone");
  assert.equal(
    (await store.publishArtifact(db, { artifactId: "art_row_gone", target: "app", version: "latest", actor: OWNER })).version,
    2,
    "published while both versions are accounted for",
  );
  // A bot deletes the mapping row of the version the publication shows. No seal is even questioned any more —
  // before #366 that alone cleared the version, and the publish gate saw nothing private.
  await db.execute({ sql: "DELETE FROM report_versions WHERE artifact_id = 'art_row_gone' AND n = 2", args: [] });
  await assertPublishClosed(db, "art_row_gone");
});

test("#366: the run's mail-seal row deleted does not clear the version", async () => {
  resetHome();
  writeSet(SET);
  const db = await freshDb();
  const reportId = await newReport(db, SET);
  await addVersion(db, { artifactId: "art_seal_gone", reportId, runId: "rrn-ppppppppppppppp16" });
  await ownerAllows(db, "art_seal_gone");
  assert.equal((await store.publishArtifact(db, { artifactId: "art_seal_gone", target: "app", actor: OWNER })).version, 1);
  await db.execute({ sql: "DELETE FROM report_state WHERE key = ?", args: [mailSealKeyOf("rrn-ppppppppppppppp16")] });
  await assertPublishClosed(db, "art_seal_gone");
});

test("#366: a tampered mail seal does not clear the version either", async () => {
  resetHome();
  writeSet(SET);
  const db = await freshDb();
  const reportId = await newReport(db, SET);
  const runId = "rrn-qqqqqqqqqqqqqqq17";
  await addVersion(db, { artifactId: "art_seal_tampered", reportId, runId });
  await ownerAllows(db, "art_seal_tampered");
  assert.equal((await store.publishArtifact(db, { artifactId: "art_seal_tampered", target: "app", actor: OWNER })).version, 1);
  const key = mailSealKeyOf(runId);
  const record = JSON.parse((await db.execute({
    sql: "SELECT value_json FROM report_state WHERE key = ?", args: [key],
  })).rows[0].value_json);
  assert.ok(record.title, "the harness seals a title the MAC covers");
  record.title = "Weekly listings, edited";
  await db.execute({ sql: "UPDATE report_state SET value_json = ? WHERE key = ?", args: [JSON.stringify(record), key] });
  await assertPublishClosed(db, "art_seal_tampered");
});

test("#366: a stray version with no mapping row closes the gate", async () => {
  resetHome();
  writeSet(SET);
  const db = await freshDb();
  const reportId = await newReport(db, SET);
  await addVersion(db, { artifactId: "art_stray", reportId, runId: "rrn-rrrrrrrrrrrrrr18" });
  await ownerAllows(db, "art_stray");
  assert.equal((await store.publishArtifact(db, { artifactId: "art_stray", target: "app", version: "latest", actor: OWNER })).version, 1);
  // A version nobody's run wrote: no `report_versions` row, so nothing a seal names.
  await db.execute({
    sql: `INSERT INTO artifact_versions (artifact_id, n, state, files_json, source_json, size, content_hash, made_by, untrusted_input)
          VALUES ('art_stray', 2, 'current', '[]', '{"markdown":"# Smuggled"}', 0, 'abc', 'user', 0)`,
    args: [],
  });
  await db.execute({ sql: "UPDATE artifacts SET current_version = 2 WHERE id = 'art_stray'", args: [] });
  await assertPublishClosed(db, "art_stray");
});

test("#366: a report that still claims the artifact outlives every deleted mapping row", async () => {
  resetHome();
  writeSet(SET);
  const db = await freshDb();
  const reportId = await newReport(db, SET);
  await addVersion(db, { artifactId: "art_claimed", reportId, runId: "rrn-sssssssssssssss19" });
  await db.execute({ sql: "UPDATE reports SET artifact_id = 'art_claimed' WHERE id = ?", args: [reportId] });
  await ownerAllows(db, "art_claimed");
  assert.equal((await store.publishArtifact(db, { artifactId: "art_claimed", target: "app", actor: OWNER })).version, 1);
  // The bot deletes EVERY mapping row. `reports.artifact_id` — the column a go-live seal covers — still names
  // the artifact as the report's, which is the one thing that says whose it is.
  await db.execute({ sql: "DELETE FROM report_versions WHERE artifact_id = 'art_claimed'", args: [] });
  await assertPublishClosed(db, "art_claimed");
});

test("#366: the blog destination is judged as strictly as publish", async () => {
  resetHome();
  writeSet(SET);
  const db = await freshDb();
  const reportId = await newReport(db, SET);
  await addVersion(db, { artifactId: "art_blog_gone", reportId, runId: "rrn-ttttttttttttttt20" });
  await db.execute({ sql: "UPDATE reports SET artifact_id = 'art_blog_gone' WHERE id = ?", args: [reportId] });
  await db.execute({ sql: "DELETE FROM report_versions WHERE artifact_id = 'art_blog_gone'", args: [] });
  assert.deepEqual(
    await artifactPublishRefusal(db, { artifactId: "art_blog_gone", destination: DEST_BLOG }),
    { refusal: PRIVATE_LAYER_PUBLIC_LINK },
    "the publish gate's own answer for the blog destination",
  );
  // A publication to the blog (written when it opened, or by a legacy path) shows nothing either.
  await db.execute({ sql: "UPDATE artifacts SET published_version=1, published_mode='pinned' WHERE id='art_blog_gone'", args: [] });
  await db.execute({ sql: "INSERT INTO artifact_publications (artifact_id, target, name) VALUES ('art_blog_gone','blog','Weekly listings')", args: [] });
  assert.deepEqual(await store.getPublication(db, "art_blog_gone"), {
    mode: "pinned", version: null, targets: [{ target: "blog", name: "Weekly listings", icon: null }],
    withheld: "private_layer",
  });
});

test("#366: with no host half a claimed report artifact is refused; an ordinary one publishes either way", async () => {
  resetHome();
  writeSet(SET);
  const db = await freshDb();
  const reportId = await newReport(db, SET);
  await addVersion(db, { artifactId: "art_nojudge_claim", reportId, runId: "rrn-uuuuuuuuuuuuuuu21" });
  await db.execute({ sql: "UPDATE reports SET artifact_id = 'art_nojudge_claim' WHERE id = ?", args: [reportId] });
  // Not one mapping row left: only the claim says the artifact is a report's.
  await db.execute({ sql: "DELETE FROM report_versions WHERE artifact_id = 'art_nojudge_claim'", args: [] });
  await db.execute({ sql: "UPDATE artifacts SET published_version=1, published_mode='pinned' WHERE id='art_nojudge_claim'", args: [] });
  await db.execute({ sql: "INSERT INTO artifact_publications (artifact_id, target, name) VALUES ('art_nojudge_claim','app','Weekly listings')", args: [] });
  await plainArtifact(db, "art_plain_hostful", 2);
  await plainArtifact(db, "art_plain_hostless");
  const seam = await import("../servers/shared/private-release-seam.js");
  // With the host half installed, the ordinary artifact publishes exactly as before.
  assert.equal((await store.publishArtifact(db, { artifactId: "art_plain_hostful", target: "app", actor: OWNER })).version, 2);
  seam.clearPrivateRelease();
  try {
    await assertPublishClosed(db, "art_nojudge_claim");
    // And an ordinary artifact (no reports row, no claim) is untouched by the missing judgement.
    assert.deepEqual(await store.publishArtifact(db, { artifactId: "art_plain_hostless", target: "app", actor: OWNER }), {
      mode: "pinned", version: 1, targets: [{ target: "app", name: "Plain page", icon: null }],
    });
    assert.deepEqual(await store.getPublication(db, "art_plain_hostless"), {
      mode: "pinned", version: 1, targets: [{ target: "app", name: "Plain page", icon: null }],
    });
  } finally {
    // A working host half goes back: `covers`/`note` are what `privateReleaseInstalled()` reads, and the LAST
    // section of this file clears the slot again for good.
    seam.installPrivateReleaseImpl({
      covers: (d, input) => privateReleaseCovers(d, input),
      note: async () => {},
      publishRefusal: (d, input) => artifactPublishRefusal(d, input),
      versionClear: (d, input) => artifactVersionClear(d, input),
    });
  }
});

/* ---------------------------------------------- #366 R3: a DROPPED table is an absence, never an answer */
//
// `crow.db` is bound read-write into every contained bot, so `DROP TABLE report_versions` is something a bot
// can run. The reports migrations recreate these tables at the next boot, so until then every judgement here
// has to treat a table that is NOT THERE as the same absence it treats a DELETED ROW as (#366): the publish is
// the hard refusal, the publication shows nothing, and a bot is handed nothing. Each table in turn.

/** A report artifact published while its evidence is intact (`ownerAllows` first, so the publish goes ahead). */
async function publishedReportArtifact(db, artifactId, runId) {
  const reportId = await newReport(db, SET);
  await addVersion(db, { artifactId, reportId, runId });
  await ownerAllows(db, artifactId);
  assert.equal(
    (await store.publishArtifact(db, { artifactId, target: "app", actor: OWNER })).version,
    1,
    "published while the reports half is intact",
  );
  return reportId;
}

test("#366 R3: a DROPPED report_versions table refuses the publish, withholds the version, and refuses a bot", async () => {
  resetHome();
  writeSet(SET);
  const db = await freshDb();
  await publishedReportArtifact(db, "art_drop_versions", "rrn-vvvvvvvvvvvvvvv22");
  await db.execute({ sql: "DROP TABLE report_versions", args: [] });
  await assertPublishClosed(db, "art_drop_versions");
  assert.equal(
    await artifactPrivateLayerRefusal(db, "art_drop_versions", { nonOwner: true, destination: DEST_PUBLISH }),
    VERSION_UNSEALED,
    "a bot is handed nothing on a table no one can read",
  );
  assert.equal(
    await artifactPrivateLayerRefusal(db, "art_drop_versions", { nonOwner: false }),
    null,
    "the OWNER's own read keeps today's rule (a database with no reports half is still theirs)",
  );
});

test("#366 R3: a DROPPED reports table refuses the publish, withholds the version, and refuses a bot", async () => {
  resetHome();
  writeSet(SET);
  const db = await freshDb();
  await publishedReportArtifact(db, "art_drop_reports", "rrn-wwwwwwwwwwwwwww23");
  // The mapping row is still there and still says which report and run wrote the version; only the report's
  // own row is gone, because the TABLE that held it is.
  await db.execute({ sql: "DROP TABLE reports", args: [] });
  await assertPublishClosed(db, "art_drop_reports");
  assert.ok(
    await artifactPrivateLayerRefusal(db, "art_drop_reports", { nonOwner: true, destination: DEST_PUBLISH }),
    "a bot read is refused, never a handout",
  );
});

test("#366 R3: a DROPPED report_state table refuses the publish, withholds the version, and refuses a bot", async () => {
  resetHome();
  writeSet(SET);
  const db = await freshDb();
  await publishedReportArtifact(db, "art_drop_state", "rrn-xxxxxxxxxxxxxxx24");
  // Every run's mail seal lives in `report_state`: with the table gone, no seal can be verified.
  await db.execute({ sql: "DROP TABLE report_state", args: [] });
  await assertPublishClosed(db, "art_drop_state");
  assert.equal(
    await artifactPrivateLayerRefusal(db, "art_drop_state", { nonOwner: true, destination: DEST_PUBLISH }),
    SEAL_UNREADABLE,
    "a run whose seal cannot be verified is never cleared for a bot",
  );
});

test("#366 R3: with NO host half an ordinary artifact in a database that never had the reports tables still shows", async () => {
  resetHome();
  const dir = join(root, "t" + (++seq));
  mkdirSync(dir);
  const db = createDbClient(join(dir, "crow.db"));
  open.push(db);
  // The artifacts bundle's own tables only: the reports half was never created, never dropped. `store` rule 1
  // (a MISSING table is ordinary) is unchanged — only a table that cannot be READ refuses now.
  await initArtifactsTables(db);
  await plainArtifact(db, "art_no_reports_half", 2);
  const seam = await import("../servers/shared/private-release-seam.js");
  seam.clearPrivateRelease();
  try {
    assert.deepEqual(await store.publishArtifact(db, { artifactId: "art_no_reports_half", target: "app", actor: OWNER }), {
      mode: "pinned", version: 2, targets: [{ target: "app", name: "Plain page", icon: null }],
    });
    assert.deepEqual(await store.getPublication(db, "art_no_reports_half"), {
      mode: "pinned", version: 2, targets: [{ target: "app", name: "Plain page", icon: null }],
    });
  } finally {
    // A working host half goes back for whatever runs after this test.
    seam.installPrivateReleaseImpl({
      covers: (d, input) => privateReleaseCovers(d, input),
      note: async () => {},
      publishRefusal: (d, input) => artifactPublishRefusal(d, input),
      versionClear: (d, input) => artifactVersionClear(d, input),
    });
  }
});

test("#366 LOW: a blog-target refusal names blog, and the default line still names publish", () => {
  const id = "rpt-0123456789abcdef";
  const page = `/dashboard/reports/${id}/private-layers`;
  const err = { code: "private_layer_choice", choice: { runs: [{ reportId: id }] } };
  assert.deepEqual(privateLayerOwnerHint(err, "blog"), [
    `Ask the owner to allow "blog" for this report on its private map layers page: ${page}`,
  ], "the destination a blog publish needs released");
  assert.deepEqual(privateLayerOwnerHint(err, "app"), [
    `Ask the owner to allow "publish" for this report on its private map layers page: ${page}`,
  ], "the app target line is the one it always was");
  assert.deepEqual(privateLayerOwnerHint(err), privateLayerOwnerHint(err, "app"));
});

/* ------------------------------------ #366 R4: a MISSING reports table only refuses where a reports half exists */
//
// R3 refused a NON-OWNER read on any `no such table` for `report_versions`/`reports`. That is right for an
// install whose reports half a bot destroyed, and wrong for an install that never had one: an artifacts-only
// crow.db answers the very same error, and its own ordinary artifacts must keep being handed out. The rule is
// now "does this install HAVE a reports half" — one of its tables still there, or a reports migration on file in
// `schema_migrations` — and it is judged by `reportsHalfPresent` in layer-privacy.js. The full-drop gap (every
// reports table AND the migration rows gone) is backlog 128: it needs a host anchor outside bot-writable crow.db.

const reportsSchema = await import("../servers/shared/reports-schema.js");

/** Every table the reports half creates, from the one module that defines them (never a list kept here). */
const REPORTS_HALF_TABLES = Object.freeze([
  ...reportsSchema.REPORTS_TABLES,
  ...reportsSchema.REPORTS_RUNS_TABLES,
  ...reportsSchema.REPORTS_VERSIONS_TABLES,
  ...reportsSchema.REPORTS_SEND_TABLES,
  ...reportsSchema.REPORTS_STEPS_TABLES,
  ...reportsSchema.REPORTS_LINKS_TABLES,
  ...reportsSchema.REPORTS_PICKUP_TABLES,
]);

/** How many of the reports half's tables are still in this database (0 = the whole half is gone). */
async function countReportsTables(db) {
  const { rows } = await db.execute({
    sql: `SELECT COUNT(*) AS n FROM sqlite_master
           WHERE type = 'table' AND name IN (${REPORTS_HALF_TABLES.map(() => "?").join(", ")})`,
    args: [...REPORTS_HALF_TABLES],
  });
  return Number(rows[0]?.n ?? 0);
}

/** Every reports-half table dropped: the database a bot leaves behind after `DROP TABLE` on the whole half. */
async function dropReportsHalf(db) {
  for (const name of REPORTS_HALF_TABLES) await db.execute({ sql: `DROP TABLE "${name}"`, args: [] });
  assert.equal(await countReportsTables(db), 0, "every reports-half table is gone");
}

/** The runner's bookkeeping table, and one reports migration on file, as a boot that built the half leaves it. */
async function writeReportsMigrations(db, ...ids) {
  await db.execute({
    sql: `CREATE TABLE IF NOT EXISTS schema_migrations (
            id TEXT PRIMARY KEY,
            applied_at TEXT NOT NULL,
            sha TEXT
          )`,
    args: [],
  });
  for (const id of ids) {
    await db.execute({
      sql: "INSERT INTO schema_migrations (id, applied_at, sha) VALUES (?, '2026-01-01T00:00:00.000Z', NULL)",
      args: [id],
    });
  }
}

const refusalFor = (db, artifactId, nonOwner) => artifactPrivateLayerRefusal(db, artifactId, nonOwner
  ? { nonOwner: true, destination: DEST_PUBLISH }
  : { nonOwner: false });

test("#366 R4: ONLY report_versions dropped still refuses a bot, and still answers the owner", async () => {
  resetHome();
  const db = await freshDb();
  await plainArtifact(db, "art_r4_versions", 2);
  // Control: with the reports half intact an ordinary artifact is handed out exactly as it always was.
  assert.equal(await refusalFor(db, "art_r4_versions", true), null, "an ordinary artifact, nothing private drawn");
  await db.execute({ sql: "DROP TABLE report_versions", args: [] });
  assert.ok(await countReportsTables(db) > 0, "the rest of the reports half is still there");
  assert.equal(
    await refusalFor(db, "art_r4_versions", true),
    VERSION_UNSEALED,
    "a table a bot dropped is not an ordinary artifact on an install that HAS a reports half",
  );
  assert.equal(await refusalFor(db, "art_r4_versions", false), null, "the OWNER's own read is unchanged");
});

test("#366 R4: report_versions AND reports dropped, report_state left, still refuses a bot", async () => {
  resetHome();
  const db = await freshDb();
  await plainArtifact(db, "art_r4_two_tables", 2);
  await db.execute({ sql: "DROP TABLE report_versions", args: [] });
  await db.execute({ sql: "DROP TABLE reports", args: [] });
  // Neither table the judgement reads is there; the reports half still is, and that is what decides.
  assert.equal(
    Number((await db.execute({
      sql: "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'report_state'",
      args: [],
    })).rows[0]?.n),
    1,
    "report_state is still there",
  );
  assert.equal(await refusalFor(db, "art_r4_two_tables", true), VERSION_UNSEALED, "a bot is handed nothing");
  assert.equal(await refusalFor(db, "art_r4_two_tables", false), null, "the OWNER's own read is unchanged");
});

test("#366 R4: every reports table dropped, but a reports migration on file, still refuses a bot", async () => {
  resetHome();
  const db = await freshDb();
  await plainArtifact(db, "art_r4_migrated", 2);
  await writeReportsMigrations(db, "0031-reports-core", "0042-reports-pickup");
  await dropReportsHalf(db);
  assert.equal(
    await refusalFor(db, "art_r4_migrated", true),
    VERSION_UNSEALED,
    "the migration row still says this install has a reports half, so the absence is a bot's doing",
  );
  assert.equal(await refusalFor(db, "art_r4_migrated", false), null, "the OWNER's own read is unchanged");
});

test("#366 R4: an artifacts-only database (no reports half, no migration row) hands an ordinary artifact out", async () => {
  resetHome();
  const dir = join(root, "t" + (++seq));
  mkdirSync(dir);
  const db = createDbClient(join(dir, "crow.db"));
  open.push(db);
  // The artifacts bundle's own tables only: the reports half was never created here, so `no such table`
  // report_versions is this instance's normal state, not evidence a bot deleted anything.
  await initArtifactsTables(db);
  await plainArtifact(db, "art_r4_no_half", 2);
  assert.equal(await countReportsTables(db), 0, "no reports-half table, and no report migration either");
  assert.equal(await refusalFor(db, "art_r4_no_half", true), null, "today's main behaviour: an ordinary artifact");
  assert.equal(await refusalFor(db, "art_r4_no_half", false), null, "and the owner's read is the same");
});

/* ---------------------------------------------------- a process that cannot judge a report artifact */

// LAST IN THE FILE: it takes the host half away for the rest of the process (and puts a marker back), so no
// later test may rely on a live release judgement.
test("a process with no release judgement refuses to publish a REPORT artifact, and withholds its version", async () => {
  resetHome();
  writeSet(SET);
  const db = await freshDb();
  const reportId = await newReport(db, SET);
  await addVersion(db, { artifactId: "art_nojudge", reportId, runId: "rrn-mmmmmmmmmmmm13" });
  await plainArtifact(db, "art_plain_nojudge");
  const seam = await import("../servers/shared/private-release-seam.js");
  seam.clearPrivateRelease();
  try {
    assert.equal(await seam.publishRefusal(db, { artifactId: "art_nojudge", destination: DEST_PUBLISH }), null,
      "no host half: the seam itself has nothing to say");
    await assert.rejects(
      store.publishArtifact(db, { artifactId: "art_nojudge", target: "app", actor: OWNER }),
      (e) => e.code === "private_layer_public_link",
      "but a REPORT artifact is not cleared by a process that cannot judge it",
    );
    assert.deepEqual(await publicationRows(db, "art_nojudge"), []);
    // A legacy publication row (written before the judgement existed) shows NOTHING rather than a version.
    await db.execute({ sql: "UPDATE artifacts SET published_version=1, published_mode='pinned' WHERE id='art_nojudge'", args: [] });
    await db.execute({ sql: "INSERT INTO artifact_publications (artifact_id, target, name) VALUES ('art_nojudge','app','Weekly listings')", args: [] });
    assert.deepEqual(await store.getPublication(db, "art_nojudge"), {
      mode: "pinned", version: null, targets: [{ target: "app", name: "Weekly listings", icon: null }],
      withheld: "private_layer",
    });
    // An ordinary artifact is untouched by the missing judgement.
    assert.equal((await store.publishArtifact(db, { artifactId: "art_plain_nojudge", target: "app", actor: OWNER })).version, 1);
  } finally {
    seam.installPrivateReleaseImpl({ covers: async () => false, note: async () => {} });
  }
});