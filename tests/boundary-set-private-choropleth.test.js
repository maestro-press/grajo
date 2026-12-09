// The `choropleth` block reads a stored boundary set too, so a PRIVATE
// set is judged by the SAME rule `layered_map` is, through the same functions in `reports/private-layers.js`.
//
//   - the block DRAWS a private set only on a run whose delivery can never mint a public `/r/<token>` link
//     (`crow_only`/`dashboard`, or a mail at tier `c`), and its answer then carries `privateLayers: true`,
//     which `runRecipe` hands to the run's mail seal;
//   - it REFUSES one (`private_layer_refused`, and no picture at all: this block's whole map IS that set) on
//     every rule that could mint a public link — and on anything this code cannot read (fail closed);
//   - a VERIFIED live set is what the judgement is made with when the run has one, never the row;
//   - GO-LIVE (`approvals.js` `requireNoPrivateLayerPublicLink`) sees a private set a `choropleth` names, and
//     so does the BLOG PUBLISH pre-pass (`privateSetInRecipe` is the one scan both call);
//   - `routes/reports-api.js` `FIXED_TEXT.private_layer_public_link` is EXACTLY the dashboard's own EN line.
//
// Harness: the real executor (`runRecipe`) with its `boundaryDirFor` test seam and a temp boundaries folder,
// a real init-db'd scratch crow.db for go-live, and a fake `CROW_HOME` for the publish (as
// tests/boundary-set-private-public.test.js does). No real boundary data and no real `~/.crow*` file.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";

import {
  REPORTS_COMMENT_WINDOW_COLUMN, REPORTS_DDL, REPORTS_RUNS_DDL, REPORTS_SEND_DDL,
} from "../servers/shared/reports-schema.js";
import { initDataDashboardTables } from "../bundles/data-dashboard/server/init-tables.js";

const root = mkdtempSync(join(tmpdir(), "boundary-set-private-choropleth-"));
process.env.CROW_DATA_DIR = join(root, "master");
process.env.CROW_HOME = join(root, "home");
delete process.env.CROW_DB_PATH;
process.env.CROW_TASKS_DB_PATH = join(root, "master", "tasks.db");
mkdirSync(process.env.CROW_HOME, { recursive: true });
mkdirSync(join(root, "master"), { recursive: true });
const REPO = new URL("..", import.meta.url).pathname;
const MASTER = join(root, "master", "crow.db");
const WORKSPACE = join(root, "workspace");
const BOUNDARIES = join(root, "boundaries");

const { runRecipe } = await import("../servers/gateway/reports/blocks/run-recipe.js");
const { assembleDocument } = await import("../servers/gateway/reports/document.js");
const { CHOROPLETH_COPY } = await import("../servers/gateway/reports/blocks/present/choropleth.js");
const {
  PRIVATE_LAYER_REFUSED, choroplethSetIds, layeredMapSetIds, privateSetInRecipe, recipeSetIdsInOrder,
} = await import("../servers/gateway/reports/private-layers.js");
const { FIXED_TEXT } = await import("../servers/gateway/routes/reports-api.js");
const { translations } = await import("../servers/gateway/dashboard/shared/i18n.js");
const { createDbClient } = await import("../servers/db.js");
const { approveGoLive } = await import("../servers/gateway/reports/approvals.js");
const { createReport, saveRecipe, updateReportColumns } = await import("../servers/gateway/reports/store.js");
const { boundaryDirFor } = await import("../servers/shared/boundary-sets.js");
const { conversionLedgerPathOf, ledgerKeyOf } = await import("../scripts/data-dashboard/apply-case-studies.mjs");
const { main: publishMain } = await import("../scripts/data-dashboard/publish-dashboard-post.mjs");

const PROJECT = 7;
const OWNER = Object.freeze({ kind: "owner" });
const SEED = Buffer.alloc(32, 11);
const T0 = 1_700_000_000_000;

const open = [];

before(() => {
  mkdirSync(WORKSPACE, { recursive: true });
  mkdirSync(BOUNDARIES, { recursive: true });
  writeSets(BOUNDARIES);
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

/* ------------------------------------------------------------------------------ synthetic sets */

/** A closed square ring of synthetic coordinates. */
function square(cx, cy, half) {
  return [
    [cx - half, cy - half], [cx + half, cy - half], [cx + half, cy + half], [cx - half, cy + half],
    [cx - half, cy - half],
  ];
}

function feature(key, coordinates) {
  return {
    type: "Feature",
    properties: { region_id: key },
    geometry: { type: "Polygon", coordinates: [coordinates] },
  };
}

/** Write one boundary set (receipt + collection) into a boundaries folder. */
function writeSet(dir, id, features, { audience = null } = {}) {
  mkdirSync(dir, { recursive: true });
  const receipt = {
    id,
    title: `Set ${id}`,
    source: "Synthetic squares",
    licence: "unverified",
    retrieved: "2026-12-07",
    joinKey: "region_id",
    features: features.length,
    ...(audience ? { audience } : {}),
  };
  writeFileSync(join(dir, `${id}.provenance.json`), JSON.stringify(receipt), "utf8");
  writeFileSync(
    join(dir, `${id}.geojson`),
    JSON.stringify({ type: "FeatureCollection", features }),
    "utf8",
  );
}

function writeSets(dir) {
  writeSet(dir, "districts", [feature("001", square(10.02, 10.02, 0.01))]);
  writeSet(dir, "subdivisions", [feature("001", square(10.04, 10.04, 0.02))], { audience: "private" });
}

/* ----------------------------------------------------------------------------------- the block */

/** Something to join onto the set: a region key and a number. */
const ITEMS = Object.freeze([
  { region_id: "001", value: 5 },
]);

const SETTINGS = Object.freeze({
  boundarySet: "subdivisions",
  joinKey: "region_id",
  valueField: "value",
});

const ORDINARY_SETTINGS = Object.freeze({ ...SETTINGS, boundarySet: "districts" });

/** One run through the real executor, at the delivery rule the caller names. */
async function runBlocks(settings, { report = {}, live = null } = {}) {
  writeFileSync(join(WORKSPACE, "items.json"), JSON.stringify(ITEMS), "utf8");
  const recipe = {
    blocks: [
      { id: "src", type: "workspace_file", settings: { path: "items.json" } },
      { id: "c1", type: "choropleth", settings },
    ],
  };
  return runRecipe(null, {
    testSeams: true,
    workspaceDirFor: () => WORKSPACE,
    boundaryDirFor: () => BOUNDARIES,
  }, {
    report: {
      id: "rpt-0000000000000000",
      title: "Listings",
      project_id: PROJECT,
      delivery_mode: "email_full",
      comment_tier_default: "c",
      ...report,
    },
    recipe,
    run: { id: "rrn-0000000000000000", trigger: "manual", startedAt: T0, createdAt: T0 },
    live,
  });
}

/** The one `choropleth` section of a run. */
function sectionOf(out) {
  const section = out.sections.find((entry) => entry.type === "choropleth");
  assert.ok(section, "the block left its one section behind");
  return section;
}

/* ---------------------------------------------------------------- drawn: the owner's own case */

test("a private set is drawn for email_full at tier c, and the run is marked privateLayers", async () => {
  const out = await runBlocks(SETTINGS);
  assert.deepEqual(out.sourceErrors, []);
  assert.deepEqual(out.warnings, [], "nothing was refused");
  assert.equal(out.privateLayers, true, "the block's answer marks the run");
  const section = sectionOf(out);
  assert.match(section.markdown, /^!\[Set subdivisions\]\(choropleth-c1\.svg\)/);
  const asset = (section.assets ?? []).find((entry) => entry.path === "choropleth-c1.svg");
  assert.ok(asset, "the drawing is there");
  const svg = Buffer.from(asset.base64, "base64").toString("utf8");
  assert.ok(svg.includes("<title>Set subdivisions</title>"), "the private set's own title is on it");
  // The flag never reaches the document or the section.
  const doc = assembleDocument({ report: {}, run: {}, items: out.items, sections: out.sections });
  assert.ok(!JSON.stringify(doc).includes("privateLayers"));
  assert.ok(!JSON.stringify(section).includes("privateLayers"));
});

test("a private set is drawn where nothing is ever mailed, and where the tier is the dashboard's", async () => {
  for (const [report, live] of [
    [{ delivery_mode: "email_link", comment_tier_default: "c" }, null],
    [{ delivery_mode: "both", comment_tier_default: "c" }, null],
    [{ delivery_mode: "crow_only", comment_tier_default: "a" }, null],
    [{ delivery_mode: "dashboard", comment_tier_default: "a" }, null],
    [{ delivery_mode: "email_full" }, { deliveryMode: "email_full", commentTierDefault: "c" }],
    // A report row that could mint a link, on a run whose verified live set cannot.
    [{ delivery_mode: "email_full", comment_tier_default: "a" }, { deliveryMode: "crow_only" }],
    [{ delivery_mode: "email_full", comment_tier_default: "a" }, { deliveryMode: "email_link", commentTierDefault: "c" }],
  ]) {
    const out = await runBlocks(SETTINGS, { report, live });
    const label = `${JSON.stringify(report)} / ${JSON.stringify(live)}`;
    assert.deepEqual(out.warnings, [], label);
    assert.equal(out.privateLayers, true, `${label}: it was drawn, so the run says so`);
    assert.ok(sectionOf(out).assets.some((entry) => entry.path === "choropleth-c1.svg"), label);
  }
});

/* --------------------------------------------------------------------- refused: a public link */

test("a private set is refused for every rule that can mint a public link, and nothing is drawn", async () => {
  for (const [report, live] of [
    [{ delivery_mode: "email_link", comment_tier_default: "a" }, null],
    [{ delivery_mode: "both", comment_tier_default: "b" }, null],
    [{ delivery_mode: "email_full", comment_tier_default: "a" }, null],
    // The live set is what the judgement is made with when the run has one, never the row.
    [{ delivery_mode: "crow_only" }, { deliveryMode: "email_link", commentTierDefault: "b" }],
    [{ delivery_mode: "email_full", comment_tier_default: "c" }, { deliveryMode: "email_full", commentTierDefault: "a" }],
  ]) {
    const out = await runBlocks(SETTINGS, { report, live });
    const label = `${JSON.stringify(report)} / ${JSON.stringify(live)}`;
    assert.deepEqual(out.warnings, [{ source: "c1", message: PRIVATE_LAYER_REFUSED }], label);
    assert.equal(out.privateLayers, false, `${label}: nothing private was drawn`);
    const section = sectionOf(out);
    assert.equal(section.markdown, CHOROPLETH_COPY.en.map_not_drawn, `${label}: the one honest sentence`);
    assert.equal(section.assets, undefined, `${label}: no picture at all`);
    assert.ok(!JSON.stringify(out.sections).includes("Set subdivisions"), `${label}: not even the set's title`);
  }
});

test("an unknown delivery rule refuses the private set too (fail closed)", async () => {
  for (const report of [
    { delivery_mode: "", comment_tier_default: "c" },
    { delivery_mode: "weekly", comment_tier_default: "c" },
    { delivery_mode: "email_full", comment_tier_default: "" },
    { delivery_mode: "email_full", comment_tier_default: "d" },
    { delivery_mode: null, comment_tier_default: "c" },
  ]) {
    const out = await runBlocks(SETTINGS, { report });
    assert.deepEqual(out.warnings, [{ source: "c1", message: PRIVATE_LAYER_REFUSED }], JSON.stringify(report));
    assert.equal(out.privateLayers, false);
    assert.equal(sectionOf(out).assets, undefined);
  }
});

test("an ordinary set is drawn on every rule, and never flags the run", async () => {
  for (const report of [
    { delivery_mode: "email_full", comment_tier_default: "c" },
    { delivery_mode: "email_link", comment_tier_default: "a" },
    { delivery_mode: "both", comment_tier_default: "b" },
    { delivery_mode: "crow_only" },
  ]) {
    const out = await runBlocks(ORDINARY_SETTINGS, { report });
    assert.deepEqual(out.warnings, [], JSON.stringify(report));
    assert.equal(out.privateLayers, false, JSON.stringify(report));
    assert.ok(sectionOf(out).assets.some((entry) => entry.path === "choropleth-c1.svg"));
  }
});

test("a drawn choropleth names its one set for the seal, and a refused one names nothing", async () => {
  // The whole map IS that set, so a drawn one names it (`reports/mail-seal.js` `boundarySets`).
  const drawn = await runBlocks(SETTINGS);
  assert.deepEqual(drawn.boundarySets, ["subdivisions"]);
  const ordinary = await runBlocks(ORDINARY_SETTINGS);
  assert.deepEqual(ordinary.boundarySets, ["districts"]);

  // A set this run may not draw is never read, so the block names nothing and the run seals no key for it.
  const refused = await runBlocks(SETTINGS, { report: { delivery_mode: "email_link", comment_tier_default: "a" } });
  assert.deepEqual(refused.warnings, [{ source: "c1", message: PRIVATE_LAYER_REFUSED }]);
  assert.deepEqual(refused.boundarySets, [], "nothing was drawn, so nothing is named");

  // And a block that could not load its set at all is the same.
  const missing = await runBlocks({ ...SETTINGS, boundarySet: "no-such-set" });
  assert.deepEqual(missing.boundarySets, []);
});

/* -------------------------------------------------------------- the recipe scan both callers use */

/** A choropleth block naming one set. */
function choroplethRecipe(setId) {
  return {
    blocks: [{ id: "c1", type: "choropleth", settings: { boundarySet: setId, joinKey: "region_id", valueField: "value" } }],
  };
}

test("the recipe scan sees a choropleth's set, and the layered maps' sets, in recipe order", () => {
  const recipe = {
    blocks: [
      { id: "c1", type: "choropleth", settings: { boundarySet: "districts" } },
      { id: "m1", type: "layered_map", settings: { layers: [{ boundarySet: "zips" }] } },
      { id: "c2", type: "choropleth", settings: { boundarySet: "subdivisions" } },
      { id: "m2", type: "layered_map", settings: { groupBy: { frameSet: "zips" } } },
      { id: "t1", type: "table", settings: { boundarySet: "ignored" } },
      { id: "c3", type: "choropleth", settings: { boundarySet: "../nope" } },
    ],
  };
  assert.deepEqual(choroplethSetIds(recipe), ["districts", "subdivisions"]);
  assert.deepEqual(layeredMapSetIds(recipe), ["zips"]);
  assert.deepEqual(recipeSetIdsInOrder(recipe), ["districts", "zips", "subdivisions"]);
  assert.deepEqual(choroplethSetIds(null), []);
  assert.deepEqual(choroplethSetIds({ blocks: "nope" }), []);

  // The one scan go-live and the blog publish run answers with the private set, whichever block names it.
  assert.equal(privateSetInRecipe(recipe, BOUNDARIES), "subdivisions");
  assert.equal(privateSetInRecipe(choroplethRecipe("districts"), BOUNDARIES), null);
  assert.equal(privateSetInRecipe(choroplethRecipe("subdivisions"), BOUNDARIES), "subdivisions");
  // No readable folder is every named set private (fail closed), and an unknown set in a readable folder is
  // not private (the block cannot draw it at all).
  assert.equal(privateSetInRecipe(choroplethRecipe("districts"), null), "districts");
  assert.equal(privateSetInRecipe(choroplethRecipe("absent"), BOUNDARIES), null);
});

/* ------------------------------------------------------------------------------ the go-live rail */

let n = 0;

async function freshDb() {
  const dir = join(root, "t" + (++n));
  mkdirSync(dir);
  const crow = join(dir, "crow.db");
  copyFileSync(MASTER, crow);
  const db = createDbClient(crow);
  open.push(db);
  await db.execute({
    sql: "INSERT INTO project_spaces (id, uuid, slug, name) VALUES (?, ?, ?, ?)",
    args: [PROJECT, `${PROJECT}`.repeat(16).slice(0, 32), "weekly-listings", "Weekly listings"],
  });
  return db;
}

function approvalsDeps() {
  return { loadSeed: () => ({ seed: SEED }), now: () => T0, getSecrets: () => [] };
}

/** A saved report at `delivery_mode` / `comment_tier_default`, over the recipe given. */
async function reportWith(recipe, { mode = "email_link", tier = "c" } = {}) {
  const db = await freshDb();
  const { id } = await createReport(db, { projectId: PROJECT, owner: "owner", botId: "bot-1", title: "Weekly listings" });
  await saveRecipe(db, { reportId: id, recipe, authorKind: "owner" });
  await updateReportColumns(db, id, { delivery_mode: mode, comment_tier_default: tier });
  return { db, id };
}

async function goLiveOutcome({ db, id }) {
  try {
    await approveGoLive(db, approvalsDeps(), { reportId: id, previewRunId: "prv-x", actor: OWNER });
    return { code: null };
  } catch (err) {
    return { code: err.code, message: err.message, detail: err.detail, choice: err.choice };
  }
}

test("go-live asks the owner before a choropleth's private set may leave Crow", async () => {
  // CHANGED: a private map layer is no longer a flat refusal. Go-live answers `private_layer_choice` with what
  // the owner has to be shown (this set, the destinations this delivery reaches, the revision and the receipt
  // digest), and the owner's checked destinations become sealed releases.
  writeSets(boundaryDirFor(PROJECT));
  for (const mode of ["email_link", "both", "email_full"]) {
    for (const tier of ["a", "b"]) {
      const outcome = await goLiveOutcome(await reportWith(choroplethRecipe("subdivisions"), { mode, tier }));
      assert.equal(outcome.code, "private_layer_choice", `${mode}/${tier}`);
      assert.equal(outcome.message, "private_layer_choice", "the log line names the code only");
      assert.ok(outcome.choice, "the refusal carries what the page shows");
      assert.deepEqual(outcome.choice.layers.map((layer) => layer.id), ["subdivisions"]);
      assert.deepEqual(outcome.choice.destinations,
        mode === "email_link" ? ["share_link"] : ["email_full", "share_link"], `${mode}/${tier}`);
      assert.match(outcome.choice.digest, /^[0-9a-f]{64}$/);
      assert.deepEqual(outcome.choice.setIds, ["subdivisions"]);
      assert.equal(outcome.choice.setDigests.length, 1, "the receipt's own sha256 travels with it");
    }
  }
});

test("a choropleth over a private set still goes live at tier c on a link, and on a delivery that mails nobody", async () => {
  writeSets(boundaryDirFor(PROJECT));
  // CHANGED: `email_full` at tier c is NOT one of them any more. The mail body carries the layer, so it reaches
  // the `email_full` destination and the owner is asked; the other three reach nobody outside Crow.
  for (const [mode, tier] of [["email_link", "c"], ["crow_only", "a"], ["dashboard", "a"]]) {
    const { code } = await goLiveOutcome(await reportWith(choroplethRecipe("subdivisions"), { mode, tier }));
    assert.equal(code, "preview_missing", `${mode}/${tier}: it passes the private-set check`);
  }
  // And an ordinary set is not the private rule's business.
  for (const mode of ["email_link", "both"]) {
    const { code } = await goLiveOutcome(await reportWith(choroplethRecipe("districts"), { mode, tier: "a" }));
    assert.equal(code, "preview_missing", mode);
  }
});

/* ------------------------------------------------------------------------ the blog publish */

/** A libsql-shaped surface over a raw handle, for the bundle's own init tables. */
function asyncShim(raw) {
  const run = (arg) => {
    const sql = typeof arg === "string" ? arg : arg.sql;
    const args = typeof arg === "string" ? [] : (arg.args ?? []);
    const stmt = raw.prepare(sql);
    if (stmt.reader) {
      const rows = stmt.all(...args);
      return { rows, columns: rows.length ? Object.keys(rows[0]) : [], rowsAffected: 0, lastInsertRowid: 0 };
    }
    const info = stmt.run(...args);
    return { rows: [], columns: [], rowsAffected: info.changes, lastInsertRowid: Number(info.lastInsertRowid) };
  };
  return {
    async execute(arg) { return run(arg); },
    async executeMultiple(sql) { raw.exec(sql); return []; },
    async batch(statements) { return statements.map(run); },
  };
}

const BLOG_POSTS_DDL = `
  CREATE TABLE IF NOT EXISTS blog_posts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    slug TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL,
    content TEXT NOT NULL,
    excerpt TEXT,
    author TEXT,
    status TEXT DEFAULT 'draft',
    visibility TEXT DEFAULT 'private',
    cover_image_key TEXT,
    tags TEXT,
    nostr_event_id TEXT,
    published_at TEXT,
    created_at TEXT DEFAULT (datetime('now')),
    updated_at TEXT DEFAULT (datetime('now'))
  );
`;

const STUDY = 7;

/**
 * A fake Crow home: this instance's own `crow.db` with the reports schema and the bundle's case-study
 * tables, one owner-saved DRAFT dashboard over `recipe`, and the conversion ledger that names it.
 */
async function publishWorld(recipe) {
  const home = mkdtempSync(join(root, "publish-"));
  mkdirSync(join(home, "data"), { recursive: true });
  mkdirSync(join(home, "secrets"), { recursive: true, mode: 0o700 });
  const key = { v: 1, id: "0123456789abcdef", key: randomBytes(32).toString("base64") };
  writeFileSync(join(home, "secrets", "keychain.key"), `${JSON.stringify(key)}\n`, { mode: 0o600 });
  mkdirSync(join(home, "data", "projects", String(PROJECT), "databases"), { recursive: true });
  // The publish reads each dashboard's recipe from THIS home, so the sets it names live in this home too.
  writeSets(join(home, "data", "projects", String(PROJECT), "boundaries"));

  const raw = new Database(join(home, "data", "crow.db"));
  try {
    raw.exec(`
      CREATE TABLE IF NOT EXISTS project_spaces (
        id INTEGER PRIMARY KEY AUTOINCREMENT, slug TEXT, name TEXT, workspace_dir TEXT,
        status TEXT DEFAULT 'active'
      );
      CREATE TABLE IF NOT EXISTS data_backends (
        id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER, name TEXT, status TEXT
      );
      CREATE TABLE IF NOT EXISTS schedules (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT);
    `);
    raw.exec(BLOG_POSTS_DDL);
    raw.exec(REPORTS_DDL);
    raw.exec(REPORTS_COMMENT_WINDOW_COLUMN.ddl);
    raw.exec(REPORTS_RUNS_DDL);
    raw.exec(REPORTS_SEND_DDL);
    await initDataDashboardTables(asyncShim(raw));
    raw.prepare("INSERT INTO project_spaces (id, slug, name) VALUES (?, ?, ?)").run(PROJECT, "tea", "Tea");
    raw.prepare("INSERT INTO data_case_studies (id, project_id, title, blog_post_id) VALUES (?, ?, ?, NULL)")
      .run(STUDY, PROJECT, "Chapter X study");
  } finally {
    raw.close();
  }

  const seed = Buffer.from(key.key, "base64");
  const db = createDbClient(join(home, "data", "crow.db"));
  let reportId;
  try {
    const report = await createReport(db, {
      projectId: PROJECT, owner: "owner", botId: null, title: "Part 1", deliveryMode: "dashboard",
    });
    reportId = report.id;
    const saved = await saveRecipe(db, { reportId, recipe, authorKind: "owner", deps: { loadSeed: async () => seed } });
    assert.equal(saved.rev, 1);
  } finally {
    db.close();
  }
  writeFileSync(
    conversionLedgerPathOf(home),
    `${JSON.stringify({
      v: 1,
      studies: {
        [ledgerKeyOf(STUDY, null)]: { studyId: STUDY, reportId, rev: 1, convertedAt: "2026-12-05T00:00:00.000Z" },
      },
    })}\n`,
    { mode: 0o600 },
  );
  return { home, reportId };
}

/** Run the publish CLI against one fake home, with a fake figure sink. */
async function runPublish(home, argv) {
  const previous = {
    home: process.env.CROW_HOME, data: process.env.CROW_DATA_DIR, db: process.env.CROW_DB_PATH,
  };
  process.env.CROW_HOME = home;
  process.env.CROW_DATA_DIR = join(home, "data");
  process.env.CROW_DB_PATH = join(home, "data", "crow.db");
  let out = "";
  let err = "";
  const puts = [];
  try {
    const code = await publishMain({
      argv,
      stdout: { write: (chunk) => { out += chunk; return true; } },
      stderr: { write: (chunk) => { err += chunk; return true; } },
      deps: { putFigure: async (key, buffer) => { puts.push({ key, bytes: Buffer.from(buffer) }); } },
    });
    return { code, out, err, puts };
  } finally {
    for (const [name, value] of [["CROW_HOME", previous.home], ["CROW_DATA_DIR", previous.data], ["CROW_DB_PATH", previous.db]]) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

test("the blog publish asks the owner before a choropleth's private map may reach a blog page", async () => {
  const { home } = await publishWorld(choroplethRecipe("subdivisions"));
  const run = await runPublish(home, ["--study", String(STUDY), "--apply"]);
  // CHANGED (R2): an ask with the approved CLI line and a digest, and nothing written until --confirm.
  assert.equal(run.code, 1, run.err);
  assert.match(run.err, /This would let these private map layers leave Crow for the blog at revision 1/);
  assert.match(run.err, /--confirm [0-9a-f]{64}/);
  assert.match(run.err, /Nothing was written/);
  assert.equal(run.puts.length, 0, "no figure reached the blog's figures bucket");

  const raw = new Database(join(home, "data", "crow.db"), { readonly: true });
  try {
    assert.equal(raw.prepare("SELECT COUNT(*) AS n FROM blog_posts").get().n, 0);
    assert.equal(raw.prepare("SELECT blog_post_id FROM data_case_studies WHERE id = ?").get(STUDY).blog_post_id, null);
  } finally {
    raw.close();
  }
  assert.equal(existsSync(join(home, "data", "projects", String(PROJECT), "databases", "tea_data.db")), false);

  const digest = /--confirm ([0-9a-f]{64})/.exec(run.err)[1];
  const confirmed = await runPublish(home, ["--study", String(STUDY), "--apply", "--confirm", digest]);
  assert.ok(!/This would let these private map layers/.test(confirmed.err),
    "the same run with the digest is past the ask");
  const sealed = new Database(join(home, "data", "crow.db"), { readonly: true });
  try {
    const row = sealed.prepare("SELECT COUNT(*) AS n FROM report_state WHERE key = ?").get("private_release:blog:1");
    assert.equal(row.n, 1, "the owner's yes for the blog was sealed at that revision");
  } finally {
    sealed.close();
  }
});

test("an ordinary choropleth's dashboard is not refused by the private-set rule", async () => {
  const { home } = await publishWorld(choroplethRecipe("districts"));
  const run = await runPublish(home, ["--study", String(STUDY), "--dry-run"]);
  // It reaches the ordinary render path (which may still refuse for its own reasons); what matters here is
  // that the private-set refusal is not what stopped it.
  assert.ok(!/which is private/.test(run.err), run.err);
});

/* ---------------------------------------------------------------------- the one fixed sentence */

test("the API's fixed sentence for private_layer_public_link is exactly the dashboard's EN line", () => {
  const entry = translations["projectReports.error.privateLayerPublicLink"];
  assert.ok(entry && typeof entry.en === "string" && typeof entry.es === "string");
  assert.equal(FIXED_TEXT.private_layer_public_link, entry.en,
    "the API and the report page say the same sentence, character for character");
  assert.notEqual(entry.es, entry.en, "and the Spanish column is a translation, not the English one");
});