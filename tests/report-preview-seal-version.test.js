// A PREVIEW run's mail seal names the version it wrote, so the owner's run view can inline its maps.
//
// The bug this pins (found on a real install, read-only): a preview seal was stored with
// `artifactId: null, n: null, filesSha256: null` while `docSha256`/`linksSha256` were set, because the
// artifact bridge answered no artifact id for a preview. `readSealedRun` correctly calls "no version but
// digests" a `seal_mismatch`, so `loadLayeredMapBlocks` answered null and the run page kept the plain
// `<img src="layered-map-….png">` the frame's CSP (`img-src data:`) blocks: no map in any preview.
//
// Harness: a real init-db'd scratch crow.db (copied per test), the real artifacts bundle modules with a
// real local blob store, a real LIVE report (go-live through the approvals module), and a REAL preview run
// through the run engine over a REAL recipe: a `workspace_file` source of synthetic pins plus a
// `layered_map` block grouped by nine synthetic ZIP frames. Every drawing is synthetic (`380001`,
// `380002`, …) and every host is `example.com`.
//
// What this file pins:
//   - the preview seal carries the artifact id, the version number and the sha256 of the manifest the
//     artifacts store INSERTED for that version (never a re-read), and `readSealedRun` verifies it with
//     trigger "preview";
//   - `loadReportRun` for that preview builds ALL NINE group switch blocks (`MAX_INLINE_MAPS` is 12, not 8),
//     and the owner's frame document really inlines nine figures;
//   - the preview seal still authorises NOTHING: the send door refuses `not_live`, the link mint answers
//     null, a resend sends nothing and leaves its row pending, and `verifyRunMail` refuses the version
//     (`version_changed`) because a preview version is never one a recipient may be shown.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const root = mkdtempSync(join(tmpdir(), "report-preview-seal-version-"));
process.env.CROW_DATA_DIR = join(root, "master");
process.env.CROW_HOME = join(root, "home");
delete process.env.CROW_DB_PATH;
process.env.CROW_TASKS_DB_PATH = join(root, "master", "tasks.db");
delete process.env.CROW_GATEWAY_URL;
mkdirSync(process.env.CROW_HOME, { recursive: true });
const REPO = new URL("..", import.meta.url).pathname;
const MASTER = join(root, "master", "crow.db");
const BUNDLE = join(REPO, "bundles", "artifacts", "server");
const bundleImport = (f) => import(pathToFileURL(join(BUNDLE, f)).href);
const WORKSPACE = join(root, "workspace");
const BOUNDARIES = join(root, "boundaries");

const { createDbClient } = await import("../servers/db.js");
const {
  approveGoLive, approveRecipient, ownerAuthorSealerFor, proposeRecipient, updateSettings,
} = await import("../servers/gateway/reports/approvals.js");
const { createReport, getReport, getState, saveRecipe, updateReportColumns } = await import(
  "../servers/gateway/reports/store.js");
const { getRun, startRun } = await import("../servers/gateway/reports/run.js");
const { runWithExpected } = await import("./helpers/run-with-expected.mjs");
const { makeWriteVersion } = await import("../servers/gateway/reports/artifact-bridge.js");
const { runRecipe } = await import("../servers/gateway/reports/blocks/run-recipe.js");
const { readSealedRun, verifyRunMail } = await import("../servers/gateway/reports/mail-seal.js");
const { mintLinkToken } = await import("../servers/gateway/reports/links.js");
const { deliverPending } = await import("../servers/gateway/reports/delivery.js");
const { sendReportMail } = await import("../servers/gateway/mail/reports-door.js");
const { artifactPrivateLayerRefusal, PRIVATE_LAYER } = await import(
  "../servers/gateway/reports/layer-privacy.js");
const { loadReportRun } = await import("../servers/gateway/dashboard/panels/report-run/data.js");
const { frameDocument } = await import("../servers/gateway/dashboard/panels/report-run/html.js");
const {
  MAX_INLINE_MAPS, MAX_INLINE_SVG_BYTES,
} = await import("../servers/gateway/reports/layered-map-inline.js");
const { GROUP_HEIGHT, GROUP_WIDTH } = await import(
  "../servers/gateway/reports/blocks/present/layered-map.js");
const { initArtifactsTables } = await bundleImport("init-tables.js");
const { createBlobStore } = await bundleImport("blob-store-minio.js");
const bundleStore = await bundleImport("store.js");
const bundleLimits = await bundleImport("limits.js");
const { markdownBlocks } = await import("../servers/blog/renderer.js");

const OWNER = Object.freeze({ kind: "owner" });
const SEED = Buffer.alloc(32, 5);
const T0 = 1_700_000_000_000;
const PROJECT = 7;
const SLUG = "garden";
const SENDER = "ma-0011223344556677";
const GROUP_FIELD = "ZIP OR POSTAL CODE";
const GROUPS = 9;

const open = [];
let copied = 0;

after(() => {
  for (const db of open) { try { db.close(); } catch { /* closed */ } }
  rmSync(root, { recursive: true, force: true });
});

/* ------------------------------------------------------------------------------- synthetic data */

/** The nine group values, in the order the pins first appear. */
const VALUES = Object.freeze(Array.from({ length: GROUPS }, (_, i) => `3800${String(i + 1).padStart(2, "0")}`));

/** A closed ring of synthetic coordinates. */
function square(cx, cy, half) {
  return [
    [cx - half, cy - half], [cx + half, cy - half], [cx + half, cy + half], [cx - half, cy + half],
    [cx - half, cy - half],
  ];
}

/** One boundary set with nine synthetic ZIP frames and one wide zone every frame is clipped to. */
function writeBoundarySet() {
  const features = VALUES.map((value, index) => {
    const centre = 10 + index * 0.2;
    return {
      type: "Feature",
      properties: { zone_id: value, ZCTA5: value },
      geometry: { type: "Polygon", coordinates: [square(centre, centre, 0.02)] },
    };
  });
  writeFileSync(join(BOUNDARIES, "zips.provenance.json"), JSON.stringify({
    id: "zips",
    title: "Synthetic ZIP frames",
    source: "Synthetic squares",
    licence: "CC0-1.0",
    retrieved: "2026-01-02",
    joinKey: "zone_id",
    features: features.length,
  }), "utf8");
  writeFileSync(
    join(BOUNDARIES, "zips.geojson"),
    JSON.stringify({ type: "FeatureCollection", features }),
    "utf8",
  );
  writeFileSync(join(BOUNDARIES, "zones.provenance.json"), JSON.stringify({
    id: "zones",
    title: "Synthetic zones",
    source: "Synthetic squares",
    licence: "CC0-1.0",
    retrieved: "2026-01-02",
    joinKey: "zone_id",
    features: 1,
  }), "utf8");
  writeFileSync(join(BOUNDARIES, "zones.geojson"), JSON.stringify({
    type: "FeatureCollection",
    features: [{
      type: "Feature",
      properties: { zone_id: "zone-all", NAME: "All zones" },
      geometry: { type: "Polygon", coordinates: [square(10.8, 10.8, 1)] },
    }],
  }), "utf8");
}

/** Nine pins, one per group, in a JSON file the recipe's `workspace_file` source reads. */
function writeItems() {
  const items = VALUES.map((value, index) => ({
    lat: 10 + index * 0.2,
    lon: 10 + index * 0.2,
    address: `${10 + index} Market Lane`,
    [GROUP_FIELD]: value,
    _map_shape: "new",
    _map_label: `A${index + 1}`,
  }));
  writeFileSync(join(WORKSPACE, "items.json"), JSON.stringify(items), "utf8");
}

/** The recipe under test: one synthetic source, then a grouped layered map over all nine frames. */
const RECIPE = Object.freeze({
  blocks: [
    { id: "src", type: "workspace_file", settings: { path: "items.json" } },
    {
      id: "g1",
      type: "layered_map",
      settings: {
        title: "Listings",
        layers: [{ boundarySet: "zones", style: "hatch", label: "Zone" }],
        points: { latField: "lat", lonField: "lon", addressField: "address" },
        groupBy: { field: GROUP_FIELD, frameSet: "zips", frameKey: "ZCTA5" },
        attribution: "Synthetic fixture data",
      },
    },
  ],
});

/** The block registry the run's source gate reads: only the source flag of each type it names. */
const REGISTRY = Object.freeze({
  workspace_file: { sourceBearing: true },
  layered_map: { sourceBearing: false },
});

/* ------------------------------------------------------------------------------------ the harness */

async function freshDb() {
  const dir = join(root, "t" + (++copied));
  mkdirSync(dir);
  const crow = join(dir, "crow.db");
  copyFileSync(MASTER, crow);
  const db = createDbClient(crow);
  open.push(db);
  return db;
}

/** The artifacts runtime the bridge takes: the real bundle modules and a real local blob store. */
async function runtime(db) {
  await initArtifactsTables(db);
  const dataDir = join(root, "blobs", String(++copied));
  mkdirSync(dataDir, { recursive: true });
  const blobs = await createBlobStore(db, dataDir, { forceKind: "local" });
  return { store: bundleStore, initArtifactsTables, blobs, markdownBlocks, limits: bundleLimits.LIMITS };
}

function approvalsDeps(over = {}) {
  return {
    loadSeed: () => ({ seed: SEED }),
    now: () => T0,
    getRun: async () => null,
    senderReady: async () => true,
    registry: REGISTRY,
    getSecrets: () => [],
    ...over,
  };
}

async function addSchedule(db) {
  await db.execute({
    sql: "INSERT INTO schedules (task, cron_expression, tz) VALUES ('weekly-report', '0 7 * * 1', 'Europe/Berlin')",
    args: [],
  });
  const { rows } = await db.execute({ sql: "SELECT last_insert_rowid() AS id", args: [] });
  return Number(rows[0].id);
}

/** A PNG header of the group size, so no native renderer is needed and the asset is a real image's shape. */
function fakePng(width = GROUP_WIDTH, height = GROUP_HEIGHT) {
  const png = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0);
  png.writeUInt32BE(13, 8);
  png.write("IHDR", 12, "latin1");
  png.writeUInt32BE(width, 16);
  png.writeUInt32BE(height, 20);
  return png;
}

/**
 * A LIVE report over this recipe, its own project row (the run page reads it by slug), an approved
 * recipient and one `pending` send row for the run the caller will start.
 */
async function world() {
  const db = await freshDb();
  const rt = await runtime(db);
  await db.execute({
    sql: "INSERT INTO project_spaces (id, uuid, slug, name) VALUES (?, ?, ?, ?)",
    args: [PROJECT, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", SLUG, "Garden"],
  });
  const scheduleId = await addSchedule(db);
  const { id } = await createReport(db, {
    projectId: PROJECT, owner: "owner", botId: "bot-1", title: "Weekly listings",
  });
  // The owner's save carries the author seal the preview gate's owner-history path reads.
  const saved = await saveRecipe(db, {
    reportId: id,
    recipe: RECIPE,
    authorKind: "owner",
    registry: REGISTRY,
    authorSeal: ownerAuthorSealerFor({ loadSeed: () => ({ seed: SEED }) }),
  });
  await updateReportColumns(db, id, {
    schedule_id: scheduleId,
    sender_account_id: SENDER,
    delivery_mode: "email_link",
    comment_tier_default: "c",
    comment_visibility: "own",
    ai_commentary: 0,
  });
  await updateSettings(db, approvalsDeps(), {
    reportId: id, settings: { sender_account_id: SENDER }, actor: OWNER,
  });
  // Go live through the approvals module's own door, on the preview run it approves.
  const approvalPreview = { id: "prv-1", reportId: id, kind: "preview", status: "ok", recipeRev: saved.rev };
  await approveGoLive(db, approvalsDeps({
    getRun: async (_db, runId) => (runId === "prv-1" ? approvalPreview : null),
  }), { reportId: id, previewRunId: "prv-1", actor: OWNER });
  const recipient = await proposeRecipient(db, approvalsDeps(), {
    reportId: id, address: "alex@example.com", displayName: "Alex", proposedBy: "owner",
  });
  const approved = await approveRecipient(db, approvalsDeps(), { recipientId: recipient.id, actor: OWNER });
  return { db, rt, reportId: id, recipientId: approved.id, deps: runDeps(rt) };
}

/** The run engine's deps: the real recipe executor over test seams, the real artifact bridge. */
function runDeps(rt) {
  return {
    approvals: approvalsDeps(),
    now: () => T0,
    getSecrets: () => [],
    deliver: async () => {},
    writeVersion: makeWriteVersion({ artifacts: rt }),
    runBlocks: (args) => runRecipe(args.db, {
      testSeams: true,
      workspaceDirFor: () => WORKSPACE,
      boundaryDirFor: () => BOUNDARIES,
      svgToPng: async () => ({ ok: true, png: fakePng() }),
      approvals: approvalsDeps(),
      now: () => T0,
      getSecrets: () => [],
    }, args),
  };
}

/** One `pending` send row, the way delivery inserts them, for the caller's run. */
async function sendRow(db, { runId, reportId, recipientId }) {
  const id = "rsd-0000000000000001";
  await db.execute({
    sql: `INSERT INTO report_sends
            (id, run_id, report_id, recipient_id, attempt, account_id, status, claim_token,
             gateway_run_id, created_at, updated_at)
          VALUES (?, ?, ?, ?, 1, NULL, 'pending', NULL, NULL, ?, ?)`,
    args: [id, runId, reportId, recipientId, T0, T0],
  });
  return id;
}

/** `sha256`, the way `mail-seal.js` digests a document and a manifest. */
const sha256Hex = (value) => createHash("sha256").update(String(value), "utf8").digest("hex");

/** One plain read against the test's own database. */
async function rowsOf(db, sql, args = []) {
  return (await db.execute({ sql, args })).rows;
}

before(() => {
  mkdirSync(join(root, "master"), { recursive: true });
  mkdirSync(WORKSPACE, { recursive: true });
  mkdirSync(BOUNDARIES, { recursive: true });
  writeBoundarySet();
  writeItems();
  execFileSync(process.execPath, ["scripts/init-db.js"], {
    env: { ...process.env, CROW_DATA_DIR: join(root, "master") },
    stdio: "pipe",
    cwd: REPO,
  });
});

/* ------------------------------------------------- a real preview run over a nine-group map */

/** Run one preview of the report to its end and answer the run id and the engine's own answer. */
async function previewRun(db, deps, reportId) {
  const started = await startRun(db, deps, { reportId, trigger: "preview", requestedBy: "owner" });
  const out = await runWithExpected(db, deps, started.runId);
  return { runId: started.runId, out };
}

test("a preview run seals the artifact id, the version and the manifest of the version it wrote", async () => {
  const { db, reportId, deps } = await world();
  const { runId, out } = await previewRun(db, deps, reportId);
  assert.equal(out.status, "ok", "the preview ran the recipe to its end");

  // The preview wrote into the report's own preview artifact, never the sealed one.
  const previewState = await getState(db, reportId, "preview_artifact_id");
  assert.match(previewState.artifactId, /^art_/, "a preview artifact exists for a sealed report");

  const mapped = (await rowsOf(db,
    `SELECT artifact_id, n FROM report_versions WHERE run_id = ? AND report_id = ?`, [runId, reportId]))[0];
  assert.ok(mapped, "the preview's own report_versions row exists");
  assert.equal(mapped.artifact_id, previewState.artifactId);
  const n = Number(mapped.n);

  const stored = (await rowsOf(db,
    "SELECT source_json, files_json FROM artifact_versions WHERE artifact_id = ? AND n = ?",
    [previewState.artifactId, n]))[0];
  assert.ok(stored, "the version the preview wrote is stored");

  const sealed = await readSealedRun(db, { reportId, runId });
  assert.equal(sealed.ok, true, "a preview's own seal verifies");
  assert.equal(sealed.fields.trigger, "preview", "and still says it is a preview");
  assert.equal(sealed.fields.artifactId, previewState.artifactId,
    "the seal names the artifact the preview wrote into");
  assert.equal(sealed.fields.n, n, "and the version number");
  assert.equal(sealed.fields.filesSha256, sha256Hex(stored.files_json),
    "and the digest of the manifest the store inserted");
  const markdown = JSON.parse(stored.source_json).markdown;
  assert.equal(sealed.fields.docSha256, sha256Hex(markdown), "and the digest of the document");

  // The version's manifest really carries one SVG per group: nine maps, not one.
  const files = JSON.parse(stored.files_json);
  const svgs = files.filter((file) => /^layered-map-g1--[0-9]+\.svg$/.test(String(file.path)));
  assert.equal(svgs.length, GROUPS, "the version ships a drawing for every group");
});

test("the run view builds all nine group switch blocks for that preview", async () => {
  assert.equal(MAX_INLINE_MAPS, 12, "the owner page inlines up to twelve maps");
  assert.equal(MAX_INLINE_SVG_BYTES, 400 * 1024, "and the block's own size budget is unchanged");

  const { db, rt, reportId, deps } = await world();
  const { runId } = await previewRun(db, deps, reportId);
  const loaded = await loadReportRun(db, {
    slug: SLUG, reportId, runId, deps: { artifacts: rt },
  });
  assert.ok(loaded, "the run page found the run");
  assert.ok(loaded.version, "and the version the preview wrote");
  const maps = loaded.version.layeredMaps;
  assert.ok(maps instanceof Map, "the seal let the page read the version's manifest");
  assert.equal(maps.size, GROUPS, "every group of the nine is inlined, not the first eight");
  for (const value of VALUES) {
    assert.ok(maps.has(`g1--${value}`), `the ${value} group's switch block is there`);
  }

  // ... and the owner's frame document really carries nine drawings.
  const document = frameDocument(loaded.version.markdown, { layeredMaps: maps });
  assert.equal((document.match(/<figure class="lm-figure">/g) || []).length, GROUPS,
    "nine inlined drawings reach the frame");
  assert.ok(!document.includes("LMSWITCH"), "no placeholder token was left behind");
});

test("a preview seal still authorises nothing: no send, no link, no resend", async () => {
  const { db, rt, reportId, recipientId, deps } = await world();
  const { runId } = await previewRun(db, deps, reportId);
  const sendId = await sendRow(db, { runId, reportId, recipientId });

  // The seal itself is fine; what it may authorise is not.
  const verified = await verifyRunMail(db, { reportId, runId, run: await getRun(db, runId) });
  assert.deepEqual(verified, { ok: false, reason: "version_changed" },
    "a preview version is never one a recipient may be shown");

  // The link mint answers nothing at all.
  const token = await mintLinkToken(db, { artifacts: rt }, {
    report: await getReport(db, reportId),
    recipient: { id: recipientId, state: "approved" },
    run: await getRun(db, runId),
    sendId,
  });
  assert.equal(token, null, "a preview mints no public link");

  // A resend ("Send to the rest") sends nothing and touches no row.
  const counts = await deliverPending(db, { now: () => T0 }, { reportId, runId });
  assert.deepEqual(counts, { sent: 0, refused: 0, failed: 0, unknown: 0, skipped: 0 });
  const afterResend = (await rowsOf(db, "SELECT status FROM report_sends WHERE id = ?", [sendId]))[0];
  assert.equal(afterResend.status, "pending", "the pending row was left exactly as it was");

  // Nor does the seal make the preview version one a bot may be handed: a preview's own record still answers
  // the judgement a preview version always got.
  const previewArtifactId = (await getState(db, reportId, "preview_artifact_id")).artifactId;
  assert.equal(await artifactPrivateLayerRefusal(db, previewArtifactId, {
    nonOwner: true, destination: "bot:bot-1",
  }), PRIVATE_LAYER, "a preview version is still private to every non-owner reader");

  // The send door refuses the run by its sealed trigger, not by a broken seal.
  const doorOut = await sendReportMail(db, {
    approvals: approvalsDeps(),
    getSecrets: () => [],
    now: () => T0,
  }, { sendId, subject: "Your weekly listings", text: "Here is your report", fromName: "Weekly listings" });
  assert.deepEqual(doorOut, { status: "refused", reason: "not_live" },
    "the send door refuses a preview run as it always did");
});