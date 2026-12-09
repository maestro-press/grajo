// The two surfaces OUTSIDE a run refuse a private boundary layer up front.
//
//   - GO-LIVE (`approvals.js` `approveGoLive`): a recipe whose `layered_map` names a set whose receipt says
//     `audience: "private"` cannot go live while the report's delivery could mint a public `/r/<token>` link
//     (a mailing mode at tier `a` or `b`) — `private_layer_public_link`, 409 on the API, and the report page's
//     own EN/ES sentence. At tier `c`, and on `crow_only`/`dashboard`, it goes live like any other recipe.
//   - the BLOG PUBLISH (`scripts/data-dashboard/publish-dashboard-post.mjs`): such a dashboard is refused with
//     one clear line and nothing is written at all — no figure upload, no row.
//
// Harness: a real init-db'd scratch crow.db per test for go-live, and a FAKE `CROW_HOME` in a temp dir for the
// publish (as tests/data-dashboard-blog-republish.test.js does). No test opens a real `~/.crow*` file.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";

import {
  REPORTS_COMMENT_WINDOW_COLUMN, REPORTS_DDL, REPORTS_RUNS_DDL, REPORTS_SEND_DDL,
} from "../servers/shared/reports-schema.js";
import { initDataDashboardTables } from "../bundles/data-dashboard/server/init-tables.js";

const root = mkdtempSync(join(tmpdir(), "boundary-set-private-public-"));
process.env.CROW_DATA_DIR = join(root, "master");
process.env.CROW_HOME = join(root, "home");
delete process.env.CROW_DB_PATH;
process.env.CROW_TASKS_DB_PATH = join(root, "master", "tasks.db");
mkdirSync(process.env.CROW_HOME, { recursive: true });
const REPO = new URL("..", import.meta.url).pathname;
const MASTER = join(root, "master", "crow.db");

const { createDbClient } = await import("../servers/db.js");
const { approveGoLive } = await import("../servers/gateway/reports/approvals.js");
const { createReport, saveRecipe, updateReportColumns } = await import("../servers/gateway/reports/store.js");
const { boundaryDirFor } = await import("../servers/shared/boundary-sets.js");
const { translations } = await import("../servers/gateway/dashboard/shared/i18n.js");
const { projectReportsData } = await import("../servers/gateway/dashboard/panels/project-reports/client.js");
const { conversionLedgerPathOf, ledgerKeyOf } = await import("../scripts/data-dashboard/apply-case-studies.mjs");
const { main: publishMain } = await import("../scripts/data-dashboard/publish-dashboard-post.mjs");

const PROJECT = 7;
const OWNER = Object.freeze({ kind: "owner" });
const SEED = Buffer.alloc(32, 11);

const open = [];

after(() => {
  for (const db of open) { try { db.close(); } catch { /* closed */ } }
  rmSync(root, { recursive: true, force: true });
});

before(() => {
  mkdirSync(join(root, "master"), { recursive: true });
  execFileSync(process.execPath, ["scripts/init-db.js"], {
    env: { ...process.env, CROW_DATA_DIR: join(root, "master") },
    stdio: "pipe",
    cwd: REPO,
  });
});

/**
 * Write the boundary sets once, on first use (never from a hook: the receipt constants below are declared
 * after the hooks are registered, and a test is the only place that needs them).
 */
let setsWritten = false;
function ensureBoundarySets() {
  if (setsWritten) return;
  setsWritten = true;
  writeBoundarySets(boundaryDirFor(PROJECT));
}

/* --------------------------------------------------------------------------- the boundary sets */

const FIXTURE_RECEIPT = {
  title: "Synthetic districts",
  source: "Synthetic squares",
  licence: "unverified",
  retrieved: "2026-12-07",
  joinKey: "region_id",
  features: 1,
};

const FIXTURE_COLLECTION = {
  type: "FeatureCollection",
  features: [{
    type: "Feature",
    properties: { region_id: "001" },
    geometry: {
      type: "Polygon",
      coordinates: [[[10, 10], [11, 10], [11, 11], [10, 10]]],
    },
  }],
};

/** One set in the project's own boundaries folder, with (or without) the private audience. */
function writeSet(dir, id, audience = null) {
  mkdirSync(dir, { recursive: true });
  const receipt = { id, ...FIXTURE_RECEIPT, ...(audience ? { audience } : {}) };
  writeFileSync(join(dir, `${id}.provenance.json`), JSON.stringify(receipt), "utf8");
  writeFileSync(join(dir, `${id}.geojson`), JSON.stringify(FIXTURE_COLLECTION), "utf8");
}

function writeBoundarySets(dir) {
  writeSet(dir, "districts");
  writeSet(dir, "subdivisions", "private");
  writeSet(dir, "zips");
}

/* ------------------------------------------------------------------------------ the go-live rail */

let n = 0;

async function freshDb() {
  ensureBoundarySets();
  const dir = join(root, "t" + (++n));
  mkdirSync(dir);
  const crow = join(dir, "crow.db");
  copyFileSync(MASTER, crow);
  const db = createDbClient(crow);
  open.push(db);
  await db.execute({
    sql: "INSERT INTO project_spaces (id, uuid, slug, name) VALUES (?, ?, ?, ?)",
    args: [PROJECT, "a".repeat(32), "weekly-listings", "Weekly listings"],
  });
  return db;
}

function approvalsDeps() {
  return { loadSeed: () => ({ seed: SEED }), now: () => 1_700_000_000_000, getSecrets: () => [] };
}

/** A map recipe naming the sets the caller names. */
function mapRecipe(...setIds) {
  return {
    blocks: [{
      id: "m1",
      type: "layered_map",
      settings: {
        title: "Search area",
        layers: setIds.map((boundarySet) => ({ boundarySet, style: "outline", label: boundarySet })),
      },
    }],
  };
}

/** A saved report at `delivery_mode` / `comment_tier_default`, over the recipe given. */
async function reportWith(recipe, { mode = "email_link", tier = "c" } = {}) {
  const db = await freshDb();
  const { id } = await createReport(db, { projectId: PROJECT, owner: "owner", botId: "bot-1", title: "Weekly listings" });
  await saveRecipe(db, { reportId: id, recipe, authorKind: "owner" });
  await updateReportColumns(db, id, { delivery_mode: mode, comment_tier_default: tier });
  return { db, id };
}

/** What go-live answers for that report. */
async function goLiveOutcome({ db, id }) {
  try {
    await approveGoLive(db, approvalsDeps(), { reportId: id, previewRunId: "prv-x", actor: OWNER });
    return { code: null };
  } catch (err) {
    return { code: err.code, message: err.message, detail: err.detail, choice: err.choice };
  }
}

test("go-live asks the owner before a private map layer may leave Crow, for every mailing rule", async () => {
  // CHANGED: a private map layer is no longer a flat refusal. Go-live answers `private_layer_choice` with the
  // layers, the destinations this delivery reaches, the revision and the receipt digest, and the page shows
  // it; the owner's checked destinations become sealed releases (`reports/private-release.js`).
  for (const mode of ["email_link", "both", "email_full"]) {
    for (const tier of ["a", "b"]) {
      const outcome = await goLiveOutcome(await reportWith(mapRecipe("subdivisions"), { mode, tier }));
      assert.equal(outcome.code, "private_layer_choice", `${mode}/${tier}`);
      assert.equal(outcome.message, "private_layer_choice", "the log line names the code, never a value");
      assert.ok(outcome.choice, "the refusal carries what the page has to show");
      assert.deepEqual(outcome.choice.layers.map((layer) => layer.id), ["subdivisions"]);
      assert.equal(outcome.choice.layers[0].title, "Synthetic districts", "the receipt's own title is shown");
      assert.deepEqual(outcome.choice.destinations,
        mode === "email_link" ? ["share_link"] : ["email_full", "share_link"], `${mode}/${tier}`);
      assert.equal(outcome.choice.recipeRev, 1);
      assert.match(outcome.choice.digest, /^[0-9a-f]{64}$/);
    }
  }
});

test("a private layer goes live at tier c on a link, and on a delivery that mails nobody", async () => {
  // CHANGED: `email_full` at tier c is no longer in this list. The mail body carries the layer, so it reaches
  // the `email_full` destination whatever the tier is, and under the release model that destination needs the
  // owner's own yes (the old rule read the tier alone, which let a private layer leave Crow in a mail nobody
  // had allowed). The three rules below reach nobody outside Crow at all.
  for (const [mode, tier] of [["email_link", "c"], ["crow_only", "a"], ["dashboard", "a"]]) {
    const { code } = await goLiveOutcome(await reportWith(mapRecipe("subdivisions"), { mode, tier }));
    assert.equal(code, "preview_missing", `${mode}/${tier}: it passes the private-layer check`);
  }
});

test("an ordinary recipe passes, and a set whose receipt cannot be read keeps the hard refusal", async () => {
  for (const tier of ["a", "b"]) {
    const ordinary = await reportWith(mapRecipe("districts"), { mode: "email_link", tier });
    assert.equal((await goLiveOutcome(ordinary)).code, "preview_missing");
  }
  // A receipt that IS there and cannot be read proves nothing, so it is refused like a private one — and
  // because there is no receipt to pin, there is nothing to release either: the plain refusal stands.
  const dir = mkdtempSync(join(root, "linked-"));
  const outside = join(dir, "outside.json");
  writeFileSync(outside, JSON.stringify({ id: "linked", ...FIXTURE_RECEIPT }), "utf8");
  const target = boundaryDirFor(PROJECT);
  const link = join(target, "linked.provenance.json");
  writeFileSync(join(target, "linked.geojson"), JSON.stringify(FIXTURE_COLLECTION), "utf8");
  symlinkSync(outside, link);
  try {
    const linked = await reportWith(mapRecipe("linked"), { mode: "email_link", tier: "a" });
    assert.equal((await goLiveOutcome(linked)).code, "private_layer_public_link");
  } finally {
    rmSync(link, { force: true });
    rmSync(join(target, "linked.geojson"), { force: true });
  }
  // A `groupBy` frame set is a layer too, and is judged the same way.
  const grouped = {
    blocks: [{
      id: "m1",
      type: "layered_map",
      settings: {
        title: "Search area",
        points: { latField: "lat", lonField: "lon" },
        groupBy: { field: "zip", frameSet: "subdivisions", frameKey: "region_id" },
      },
    }],
  };
  assert.equal((await goLiveOutcome(await reportWith(grouped, { mode: "email_link", tier: "b" }))).code,
    "private_layer_choice");
});

test("the API answers 409 with its own sentence, and the report page words it in EN and ES", () => {
  const source = readFileSync(join(REPO, "servers/gateway/routes/reports-api.js"), "utf8");
  assert.match(source, /private_layer_public_link: \d+,/, "the code is in the status map");
  assert.match(source, /private_layer_public_link: 409,/);
  // CHANGED (round 3, item 6): the hard refusal's owner-facing line is the approved D5 sentence; the CODE name
  // is unchanged.
  assert.match(source, /private_layer_public_link: "Nothing was allowed: a private layer this report draws has no readable record/);

  const client = readFileSync(
    join(REPO, "servers/gateway/dashboard/panels/project-reports/client.js"), "utf8",
  );
  assert.match(client, /j\.error === "private_layer_public_link"/, "the page maps the code to its own line");
  assert.match(client, /"projectReports\.error\.privateLayerPublicLink"/);

  for (const lang of ["en", "es"]) {
    const strings = projectReportsData({ project: { slug: "tea" }, lang }).strings;
    const sentence = strings["projectReports.error.privateLayerPublicLink"];
    assert.ok(typeof sentence === "string" && sentence.length > 20, `${lang}: ${sentence}`);
  }
  const entry = translations["projectReports.error.privateLayerPublicLink"];
  assert.notEqual(entry.es, entry.en, "the Spanish column is a translation, not the English one");
  assert.match(entry.en, /private/);
  assert.match(entry.es, /privad/);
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
const DATASET = "tea_data.db";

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
  const sets = join(home, "data", "projects", String(PROJECT), "boundaries");
  writeSet(sets, "districts");
  writeSet(sets, "subdivisions", "private");
  writeSet(sets, "zips");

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

test("the blog publish asks the owner before a dashboard's private map may reach a blog page", async () => {
  const { home, reportId } = await publishWorld(mapRecipe("subdivisions"));
  const run = await runPublish(home, ["--study", String(STUDY), "--apply"]);
  // CHANGED (R2): the publish no longer refuses outright. It prints what would leave Crow and a digest, and
  // writes NOTHING until the owner's own --confirm says yes (the approved CLI line).
  assert.equal(run.code, 1, run.err);
  assert.match(run.err, /This would let these private map layers leave Crow for the blog at revision 1: Synthetic districts\./);
  assert.match(run.err, new RegExp(`--confirm [0-9a-f]{64}`));
  assert.match(run.err, /Nothing was written/);
  assert.equal(run.puts.length, 0, "no figure reached the blog's figures bucket");

  // Nothing was written either: the study is still unlinked and no post exists.
  const raw = new Database(join(home, "data", "crow.db"), { readonly: true });
  try {
    assert.equal(raw.prepare("SELECT COUNT(*) AS n FROM blog_posts").get().n, 0);
    assert.equal(raw.prepare("SELECT blog_post_id FROM data_case_studies WHERE id = ?").get(STUDY).blog_post_id, null);
  } finally {
    raw.close();
  }
  assert.equal(existsSync(join(home, "data", "projects", String(PROJECT), "databases", DATASET)), false);

  // The SAME command with the digest the first run printed seals the yes for the blog and publishes.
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

test("an ordinary map's dashboard is not refused by the private-set rule", async () => {
  const { home } = await publishWorld(mapRecipe("districts"));
  const run = await runPublish(home, ["--study", String(STUDY), "--dry-run"]);
  // It reaches the ordinary render path (which may still refuse for its own reasons); what matters here is
  // that the private-set refusal is not what stopped it.
  assert.ok(!/which is private/.test(run.err), run.err);
});