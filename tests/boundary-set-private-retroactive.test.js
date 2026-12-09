// A boundary set's PRIVATE audience is RETROACTIVE, and the owner is told what a fresh `--private` already
// reached.
//
// A receipt can be replaced under a set that was ordinary until then (`boundary-set add … --private
// --replace`). Every surface that reads a run long after the run therefore re-judges the recipe revision
// that run used against the receipts AS THEY ARE NOW (`servers/gateway/reports/layer-privacy.js`):
//
//   - a public link minted while the set was ordinary stops opening (view AND comment, 404), exactly like a
//     link to a run sealed `privateLayers: true`, and `mintLinkToken` refuses a fresh one;
//   - a run whose recorded revision no row can show is refused (fail closed), and so is a recipe revision
//     that no longer parses;
//   - an ordinary recipe — no map at all — is untouched, and another set becoming private changes nothing;
//   - the owner CLI's `add … --private` names every PUBLISHED blog post whose dashboard recipe draws the set,
//     with one line telling them to unpublish it, and prints nothing extra when there is none. It never
//     writes a post.
//
// Harness: a real init-db'd scratch crow.db copied per test (the shape tests/boundary-set-private-links.test.js
// uses), the artifacts bundle's own tables for a version hold, real recipient seals through the approvals
// module, and runs/versions/sends written by hand. The CLI half runs against a fabricated instance (its own
// crow.db with the blog's tables and a conversion ledger under a fake CROW_HOME). Nothing sends anything and
// nothing starts a server.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import Database from "better-sqlite3";

const root = mkdtempSync(join(tmpdir(), "boundary-set-private-retroactive-"));
process.env.CROW_DATA_DIR = join(root, "master");
process.env.CROW_HOME = join(root, "home");
delete process.env.CROW_DB_PATH;
process.env.CROW_TASKS_DB_PATH = join(root, "master", "tasks.db");
mkdirSync(process.env.CROW_HOME, { recursive: true });
const REPO = new URL("..", import.meta.url).pathname;
const MASTER = join(root, "master", "crow.db");

const BUNDLE = join(REPO, "bundles", "artifacts", "server");
const bundleImport = (f) => import(pathToFileURL(join(BUNDLE, f)).href);
const bundleStore = await bundleImport("store.js");
const { initArtifactsTables } = await bundleImport("init-tables.js");

const { createDbClient } = await import("../servers/db.js");
const { boundaryDirFor } = await import("../servers/shared/boundary-sets.js");
const { mailSealKey } = await import("../servers/gateway/reports/mail-seal.js");
const {
  MAIL_SEAL_KEY_PREFIX, PRIVATE_LAYER, RECIPE_UNREADABLE, REPORT_GONE, artifactPrivateLayerRefusal,
  mailSealKeyOf, reportRecipeRefusal, runRecipeRefusal, sealedPrivateLayerRefusal,
} = await import("../servers/gateway/reports/layer-privacy.js");
const { mintLinkToken, resolveLinkToken } = await import("../servers/gateway/reports/links.js");
const { createDoorHandler } = await import("../servers/gateway/reports/public-door.js");
const {
  approveRecipient, liveSetFor, proposeRecipient,
} = await import("../servers/gateway/reports/approvals.js");
const { approvalSeal, newApprovalNonce } = await import("../servers/gateway/reports/seal.js");
const { sealRunFromRows, setOwnerPublicOrigin } = await import("./helpers/report-mail-seal.mjs");
const {
  createReport, getReport, saveRecipe, updateReportColumns,
} = await import("../servers/gateway/reports/store.js");
const { main: boundarySetCli } = await import("../scripts/cli/boundary-set.mjs");
const { PRIVATE_TOMBSTONE_FILENAME } = await import("../servers/gateway/reports/private-layers.js");
const { CONVERSION_LEDGER_FILENAME } = await import("../scripts/data-dashboard/apply-case-studies.mjs");

const PROJECT = 7;
const BASE = "https://crow.example.ts.net";
const RUN_ID = "rrn-0123456789abcdef";
const OWNER = Object.freeze({ kind: "owner" });
const SEED = Buffer.alloc(32, 11);
const T0 = 1_700_000_000_000;
const ARTIFACT = "art-report-1";
const SEND_ID = "rsd-00000000000000a1";
const FIXTURES = new URL("./fixtures/boundaries/", import.meta.url).pathname;
const ORDINARY = "districts";
const LATER_PRIVATE = "subdivisions-mcad";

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

/* --------------------------------------------------------------------------------- the harness */

/** One receipt in the project's own boundaries folder, with (or without) the private audience. */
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

/** No map at all: the ordinary report this whole file leaves alone. */
const PLAIN_RECIPE = Object.freeze({ blocks: [] });

let n = 0;

async function freshDb({ recipe = mapRecipe(ORDINARY) } = {}) {
  const dir = join(root, "t" + (++n));
  mkdirSync(dir);
  const crow = join(dir, "crow.db");
  copyFileSync(MASTER, crow);
  const db = createDbClient(crow);
  setOwnerPublicOrigin(null);
  open.push(db);
  await initArtifactsTables(db);
  await db.execute({
    sql: "INSERT INTO project_spaces (id, uuid, slug, name) VALUES (?, ?, ?, ?)",
    args: [PROJECT, "a".repeat(32), "weekly-listings", "Weekly listings"],
  });
  writeSet(PROJECT, ORDINARY);
  writeSet(PROJECT, LATER_PRIVATE);
  return { db, recipe };
}

function approvalsDeps(over = {}) {
  return { loadSeed: () => ({ seed: SEED }), now: () => T0, getSecrets: () => [], ...over };
}

function linksDeps(over = {}) {
  return { artifacts: { store: bundleStore }, approvals: approvalsDeps(), now: () => T0, ...over };
}

async function approvedRecipient(db, reportId, { address = "alex@example.com", tier = "b" } = {}) {
  const proposed = await proposeRecipient(db, approvalsDeps(), {
    reportId, address, displayName: "Alex", commentTier: tier, proposedBy: "owner",
  });
  return approveRecipient(db, approvalsDeps(), { recipientId: proposed.id, actor: OWNER });
}

/** Seal one report live over the values its row holds now (`links.js` refuses a report that is not live). */
async function goLive(db, row) {
  const saved = await saveRecipe(db, { reportId: row.id, recipe: { blocks: [] }, authorKind: "owner" });
  const fresh = await getReport(db, row.id);
  const nonce = newApprovalNonce();
  const fields = await liveSetFor(db, approvalsDeps(), fresh, { rev: saved.rev, nonce });
  await updateReportColumns(db, row.id, {
    status: "live",
    live_rev: saved.rev,
    live_nonce: nonce,
    live_seal: approvalSeal("live", fields, SEED),
  });
  return getReport(db, row.id);
}

async function addRun(db, { id = RUN_ID, reportId, recipeRev = null, trigger = "manual" } = {}) {
  await db.execute({
    sql: `INSERT INTO report_runs (id, report_id, "trigger", requested_by, status, recipe_rev, created_at)
          VALUES (?, ?, ?, 'owner', 'ok', ?, ?)`,
    args: [id, reportId, trigger, recipeRev, T0],
  });
}

async function addVersion(db, { artifactId = ARTIFACT, n = 1, reportId, runId = RUN_ID } = {}) {
  await db.execute({
    sql: "INSERT OR IGNORE INTO artifacts (id, title, type) VALUES (?, 'Weekly listings', 'document')",
    args: [artifactId],
  });
  await db.execute({
    sql: `INSERT INTO artifact_versions (artifact_id, n, state, files_json, source_json, size, content_hash, made_by)
          VALUES (?, ?, 'past', '[]', '{"markdown":"# Weekly listings"}', 0, 'abc', 'user')`,
    args: [artifactId, n],
  });
  await db.execute({
    sql: `INSERT INTO report_versions (artifact_id, n, report_id, run_id, "trigger", allowed_links_json, created_at)
          VALUES (?, ?, ?, ?, 'schedule', '[]', ?)`,
    args: [artifactId, n, reportId, runId, T0],
  });
}

async function addSend(db, { id = SEND_ID, runId = RUN_ID, reportId, recipientId, status = "sent" } = {}) {
  await db.execute({
    sql: `INSERT INTO report_sends
            (id, run_id, report_id, recipient_id, attempt, status, created_at, updated_at)
          VALUES (?, ?, ?, ?, 1, ?, ?, ?)`,
    args: [id, runId, reportId, recipientId, status, T0, T0],
  });
}

/**
 * One live report over `recipe`, an approved recipient, a finished run that recorded the revision it ran,
 * the version it wrote, the send row its mail went out in — and that run SEALED (no private flag: the run
 * drew an ordinary set at the time). `boundarySets` seals the ids the run DREW, the way the engine does for a
 * run that drew a map; without it the record looks like one sealed before that key existed.
 */
async function world({ recipe = mapRecipe(ORDINARY), tier = "b", runRecipeRev = "saved", boundarySets = null } = {}) {
  const fresh = await freshDb({ recipe });
  const db = fresh.db;
  const draft = await createReport(db, { projectId: PROJECT, owner: "owner", botId: "bot-1", title: "Weekly listings" });
  const report = await goLive(db, await getReport(db, draft.id));
  const saved = await saveRecipe(db, { reportId: report.id, recipe, authorKind: "owner" });
  const recipient = await approvedRecipient(db, report.id, { tier });
  const rev = runRecipeRev === "saved" ? saved.rev : runRecipeRev;
  await addRun(db, { reportId: report.id, recipeRev: rev });
  await addVersion(db, { reportId: report.id });
  await addSend(db, { reportId: report.id, recipientId: recipient.id });
  await sealRunFromRows(db, RUN_ID, { now: T0, overrides: boundarySets ? { boundarySets } : {} });
  return { db, report, recipient, rev: saved.rev };
}

/** Mint a token for the world's one send (the public origin is an owner file). */
async function mintOne(w) {
  setOwnerPublicOrigin(BASE);
  return mintLinkToken(w.db, linksDeps(), {
    report: w.report, recipient: w.recipient, run: { id: RUN_ID }, sendId: SEND_ID,
  });
}

/** The door over the real resolver: enough deps to answer a refusal without rendering anything. */
function doorOf(w) {
  return createDoorHandler(w.db, {
    artifacts: { store: bundleStore },
    approvals: approvalsDeps(),
    loadSeed: () => ({ seed: SEED }),
    now: () => T0,
  });
}

/* ------------------------------------------------------------------ the seal key both halves name */

test("the mail-seal key this module spells out is the one mail-seal.js writes", () => {
  assert.equal(mailSealKeyOf("rrn-x"), mailSealKey("rrn-x"));
  assert.equal(mailSealKeyOf("rrn-x"), MAIL_SEAL_KEY_PREFIX + "rrn-x");
  assert.match(MAIL_SEAL_KEY_PREFIX, /^mail_seal:$/);
});

/* ------------------------------------------------------- a set that became private after the mint */

test("a link minted while the set was ordinary stops opening once its receipt says private", async () => {
  const w = await world({ tier: "a" });
  const minted = await mintOne(w);
  assert.ok(minted && minted.token, "the ordinary set mints a token");
  const ok = await resolveLinkToken(w.db, linksDeps(), minted.token);
  assert.equal(ok.status, "ok");
  assert.equal(ok.token.artifactId, ARTIFACT, "the version the mail was sent for");

  // The owner replaces the receipt under the set: `boundary-set add … --private --replace`.
  writeSet(PROJECT, ORDINARY, "private");

  assert.deepEqual(await resolveLinkToken(w.db, linksDeps(), minted.token), { status: "unknown" },
    "the same answer a run sealed `privateLayers: true` gives");
});

test("the public door answers 404 for the view and for a comment, on its own", async () => {
  const w = await world();
  const minted = await mintOne(w);
  const handle = doorOf(w);
  const open = await resolveLinkToken(w.db, linksDeps(), minted.token);
  assert.equal(open.status, "ok", "open while the set is ordinary");
  writeSet(PROJECT, ORDINARY, "private");
  assert.equal((await handle({ op: "view", token: minted.token })).status, 404);
  assert.equal((await handle({ op: "comment", token: minted.token, formNonce: "0".repeat(64), text: "hi" })).status, 404);
  setOwnerPublicOrigin(null);
});

test("minting is refused while the set is private, and no token row is written", async () => {
  const w = await world();
  writeSet(PROJECT, ORDINARY, "private");
  const minted = await mintOne(w);
  assert.equal(minted, null);
  const rows = (await w.db.execute({ sql: "SELECT COUNT(*) AS n FROM report_link_tokens", args: [] })).rows;
  assert.equal(Number(rows[0].n), 0);
  setOwnerPublicOrigin(null);
});

test("an ordinary report (no map at all) is untouched, and another set going private changes nothing", async () => {
  const w = await world({ recipe: PLAIN_RECIPE });
  const minted = await mintOne(w);
  assert.ok(minted && minted.token);
  writeSet(PROJECT, ORDINARY, "private");
  writeSet(PROJECT, LATER_PRIVATE, "private");
  assert.equal((await resolveLinkToken(w.db, linksDeps(), minted.token)).status, "ok");
  setOwnerPublicOrigin(null);
});

/* ------------------------------------------------------------------------------- fail closed */

test("a run that names a revision nothing can show is refused", async () => {
  const w = await world({ runRecipeRev: 99 });
  const minted = await mintOne(w);
  assert.equal(minted, null, "no token is minted over a recipe that cannot be read");
  // And the reason is the readable one, not "private": the point is that nothing is served.
  assert.equal(await runRecipeRefusal(w.db, { reportId: w.report.id, runId: RUN_ID }), RECIPE_UNREADABLE);
  setOwnerPublicOrigin(null);
});

test("a run with no recorded revision is judged by the report's recipe as it stands now", async () => {
  const w = await world({ runRecipeRev: null });
  assert.equal(await runRecipeRefusal(w.db, { reportId: w.report.id, runId: RUN_ID }), null,
    "the report's recipe names an ordinary set");
  writeSet(PROJECT, ORDINARY, "private");
  assert.equal(await runRecipeRefusal(w.db, { reportId: w.report.id, runId: RUN_ID }), PRIVATE_LAYER);
});

test("a receipt that cannot be read counts as private, and a report that is gone is a refusal", async () => {
  const w = await world();
  writeFileSync(join(boundaryDirFor(PROJECT), `${ORDINARY}.provenance.json`), "not json", "utf8");
  assert.equal(await runRecipeRefusal(w.db, { reportId: w.report.id, runId: RUN_ID }), PRIVATE_LAYER);
  assert.equal(await reportRecipeRefusal(w.db, "rpt-0123456789abcdef"), REPORT_GONE);
});

/* ---------------------------------------------------------- an artifact of one of those runs */

test("an artifact is judged by its report's recipe and by the runs that wrote it", async () => {
  const w = await world();
  assert.equal(await artifactPrivateLayerRefusal(w.db, ARTIFACT), null,
    "an ordinary set, an ordinary artifact: nothing to refuse");
  writeSet(PROJECT, ORDINARY, "private");
  assert.equal(await artifactPrivateLayerRefusal(w.db, ARTIFACT), PRIVATE_LAYER);
  assert.equal(await artifactPrivateLayerRefusal(w.db, "art-not-a-report"), null,
    "an artifact with no report_versions row is not a report's");
});

test("a run whose seal says privateLayers is refused even when the recipe no longer names the set", async () => {
  const w = await world();
  await sealRunFromRows(w.db, RUN_ID, { now: T0, overrides: { privateLayers: true } });
  // The owner edits the recipe so it draws nothing: only the seal still knows what the run drew.
  await saveRecipe(w.db, { reportId: w.report.id, recipe: PLAIN_RECIPE, authorKind: "owner" });
  assert.equal(await reportRecipeRefusal(w.db, w.report.id), null, "the current recipe is clean");
  assert.equal(await sealedPrivateLayerRefusal(w.db, { reportId: w.report.id, runId: RUN_ID }), PRIVATE_LAYER);
  assert.equal(await artifactPrivateLayerRefusal(w.db, ARTIFACT), PRIVATE_LAYER);
});

/* ------------------------------------------------------------------- the owner's boundary-set CLI */

const BLOG_DDL = `
  CREATE TABLE IF NOT EXISTS reports (id TEXT PRIMARY KEY, project_id INTEGER, recipe_json TEXT);
  CREATE TABLE IF NOT EXISTS data_case_studies (id INTEGER PRIMARY KEY, blog_post_id INTEGER);
  CREATE TABLE IF NOT EXISTS blog_posts (id INTEGER PRIMARY KEY, slug TEXT, title TEXT, status TEXT);
`;

/**
 * A fabricated instance for the CLI: its own crow.db (the three report/blog tables the check reads), a
 * conversion ledger under a fake CROW_HOME, and one dashboard recipe in one project.
 */
function cliWorld({ projectId = 41, postStatus = "published", recipe = null } = {}) {
  const home = mkdtempSync(join(root, "cli-home-"));
  mkdirSync(join(home, "secrets"), { recursive: true, mode: 0o700 });
  const dbPath = join(home, "crow.db");
  const raw = new Database(dbPath);
  try {
    raw.exec(BLOG_DDL);
    raw.prepare("INSERT INTO reports (id, project_id, recipe_json) VALUES (?, ?, ?)")
      .run("rpt-aaaaaaaaaaaaaaaa", projectId, JSON.stringify(recipe ?? mapRecipe(LATER_PRIVATE)));
    raw.prepare("INSERT INTO data_case_studies (id, blog_post_id) VALUES (?, ?)").run(3, 12);
    raw.prepare("INSERT INTO blog_posts (id, slug, title, status) VALUES (?, ?, ?, ?)")
      .run(12, "tea-in-the-valley", "Tea in the valley", postStatus);
  } finally {
    raw.close();
  }
  writeFileSync(
    join(home, "secrets", CONVERSION_LEDGER_FILENAME),
    `${JSON.stringify({
      v: 1,
      studies: { 3: { studyId: 3, reportId: "rpt-aaaaaaaaaaaaaaaa", rev: 1, convertedAt: "2026-12-05T00:00:00.000Z" } },
    })}\n`,
    { mode: 0o600 },
  );
  return { home, dbPath };
}

/** Run the CLI with captured output against one fabricated instance. */
async function cli(home, dbPath, ...argv) {
  const saved = { home: process.env.CROW_HOME, db: process.env.CROW_DB_PATH };
  process.env.CROW_HOME = home;
  process.env.CROW_DB_PATH = dbPath;
  const stdout = { text: "", write(chunk) { this.text += chunk; return true; } };
  const stderr = { text: "", write(chunk) { this.text += chunk; return true; } };
  try {
    const code = await boundarySetCli({ argv, stdout, stderr });
    return { code, out: stdout.text, err: stderr.text };
  } finally {
    for (const [name, value] of [["CROW_HOME", saved.home], ["CROW_DB_PATH", saved.db]]) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

const ADDFLAGS = [
  "--title", "Example subdivisions", "--source", "Example appraisal district, Subdivisions layer",
  "--licence", "terms not stated", "--join-key", "region_id", "--retrieved", "2026-12-07",
];

test("add --private names the published post whose dashboard draws the set, and says what to do", async () => {
  const { home, dbPath } = cliWorld();
  const added = await cli(home, dbPath, "add", "41", join(FIXTURES, "choropleth-3.geojson"),
    "--id", LATER_PRIVATE, ...ADDFLAGS, "--private", "--replace");
  assert.equal(added.code, 0, added.err);
  assert.match(added.out, /^added subdivisions-mcad: /m);
  assert.match(added.out, /^published blog post 12 "Tea in the valley" \(tea-in-the-valley\) draws subdivisions-mcad$/m);
  assert.match(added.out, /^Unpublish it, or publish it again from a dashboard that does not draw the set: a private set may not appear on a public page\.$/m);
  // READ-ONLY: the post is still published, and its row is untouched.
  const raw = new Database(dbPath, { readonly: true });
  try {
    assert.equal(raw.prepare("SELECT status FROM blog_posts WHERE id = 12").get().status, "published");
    assert.equal(raw.prepare("SELECT COUNT(*) AS n FROM blog_posts").get().n, 1, "no row was written");
  } finally {
    raw.close();
  }
});

test("add --private prints nothing extra when no published post draws the set", async () => {
  // A DRAFT post is not published, so it is not named.
  const draft = cliWorld({ postStatus: "draft" });
  const draftRun = await cli(draft.home, draft.dbPath, "add", "41", join(FIXTURES, "choropleth-3.geojson"),
    "--id", LATER_PRIVATE, ...ADDFLAGS, "--private", "--replace");
  assert.equal(draftRun.code, 0, draftRun.err);
  assert.doesNotMatch(draftRun.out, /published blog post/);
  assert.doesNotMatch(draftRun.out, /Unpublish/);
  assert.equal(draftRun.err, "", "and nothing is said about a check that succeeded");

  // A published post whose dashboard draws a DIFFERENT set is not named either.
  const other = cliWorld({ recipe: mapRecipe(ORDINARY) });
  const otherRun = await cli(other.home, other.dbPath, "add", "41", join(FIXTURES, "choropleth-3.geojson"),
    "--id", LATER_PRIVATE, ...ADDFLAGS, "--private", "--replace");
  assert.equal(otherRun.code, 0, otherRun.err);
  assert.doesNotMatch(otherRun.out, /published blog post/);

  // Another project's dashboard: the sets are per project, so it is not this set.
  const elsewhere = cliWorld({ projectId: 42 });
  const elsewhereRun = await cli(elsewhere.home, elsewhere.dbPath, "add", "41",
    join(FIXTURES, "choropleth-3.geojson"), "--id", LATER_PRIVATE, ...ADDFLAGS, "--private", "--replace");
  assert.equal(elsewhereRun.code, 0, elsewhereRun.err);
  assert.doesNotMatch(elsewhereRun.out, /published blog post/);
});

test("add WITHOUT --private prints only what it always printed", async () => {
  const { home, dbPath } = cliWorld();
  const added = await cli(home, dbPath, "add", "41", join(FIXTURES, "choropleth-3.geojson"),
    "--id", LATER_PRIVATE, ...ADDFLAGS, "--replace");
  assert.equal(added.code, 0, added.err);
  assert.match(added.out, /^added subdivisions-mcad: /m);
  assert.doesNotMatch(added.out, /published blog post/);
  assert.doesNotMatch(added.out, /Unpublish/);
});

test("a set added private on a box with no crow.db yet is silent about posts", async () => {
  const home = mkdtempSync(join(root, "cli-empty-"));
  const added = await cli(home, join(home, "no-such-db"), "add", "43",
    join(FIXTURES, "choropleth-3.geojson"), "--id", LATER_PRIVATE, ...ADDFLAGS, "--private", "--replace");
  assert.equal(added.code, 0, added.err);
  assert.doesNotMatch(added.out, /published blog post/);
  assert.equal(added.err, "", "a box with nothing published says nothing at all");
  assert.ok(existsSync(join(boundaryDirFor(43), `${LATER_PRIVATE}.provenance.json`)), "the set itself was written");
});

test("a ledger that cannot be read says it could not check, rather than saying nothing", async () => {
  const { home, dbPath } = cliWorld();
  writeFileSync(join(home, "secrets", CONVERSION_LEDGER_FILENAME), "not json", { mode: 0o600 });
  const added = await cli(home, dbPath, "add", "44", join(FIXTURES, "choropleth-3.geojson"),
    "--id", LATER_PRIVATE, ...ADDFLAGS, "--private");
  assert.equal(added.code, 0, added.err);
  assert.doesNotMatch(added.out, /published blog post/);
  assert.match(added.err, /could not check which published blog posts draw subdivisions-mcad/);
  assert.match(added.err, /review the blog before you rely on this set staying private/);
});

test("the CLI's escaping keeps a bot-written title out of the terminal", async () => {
  const { home, dbPath } = cliWorld();
  const raw = new Database(dbPath);
  try {
    raw.prepare("UPDATE blog_posts SET title = ? WHERE id = 12").run("Bad\u001b[31mtitle");
  } finally {
    raw.close();
  }
  const added = await cli(home, dbPath, "add", "41", join(FIXTURES, "choropleth-3.geojson"),
    "--id", LATER_PRIVATE, ...ADDFLAGS, "--private", "--replace");
  assert.equal(added.code, 0, added.err);
  assert.match(added.out, /"Bad\\u001b\[31mtitle"/, "the escape is printed, never the escape sequence");
  assert.ok(!added.out.includes("\u001b"), "no raw control character reaches the output");
});

test("the boundary-set receipt the CLI writes is the one the CLI's own check reads", async () => {
  const { home, dbPath } = cliWorld();
  await cli(home, dbPath, "add", "41", join(FIXTURES, "choropleth-3.geojson"),
    "--id", LATER_PRIVATE, ...ADDFLAGS, "--private", "--replace");
  const receipt = JSON.parse(readFileSync(join(boundaryDirFor(41), `${LATER_PRIVATE}.provenance.json`), "utf8"));
  assert.equal(receipt.audience, "private");
});

/* ------------------------------------- the sets a run was SEALED as drawing, and the tombstone file */

/**
 * The CLI as this file's own instance runs it: `CROW_DATA_DIR` is already the scratch data dir, and `remove`
 * (and an `add` WITHOUT `--private`) write only into it.
 */
async function cliOwn(...argv) {
  const stdout = { text: "", write(chunk) { this.text += chunk; return true; } };
  const stderr = { text: "", write(chunk) { this.text += chunk; return true; } };
  const code = await boundarySetCli({ argv, stdout, stderr });
  return { code, out: stdout.text, err: stderr.text };
}

/** The tombstone file this project's boundary sets keep (`private-layers.js` reads it). */
function tombstonesPath() {
  return join(boundaryDirFor(PROJECT), PRIVATE_TOMBSTONE_FILENAME);
}

/** Leave exactly one revision of the report: the clean one a bot "repointed" the run at. */
async function keepOnlyRevision(db, reportId, rev) {
  await db.execute({
    sql: "DELETE FROM report_recipe_revisions WHERE report_id = ? AND rev <> ?",
    args: [reportId, rev],
  });
}

test("a run sealed with the sets it drew stays refused when every recipe row is repointed", async () => {
  const w = await world({ tier: "a", boundarySets: [ORDINARY] });
  const minted = await mintOne(w);
  assert.ok(minted && minted.token, "an ordinary set mints a token");
  assert.equal((await resolveLinkToken(w.db, linksDeps(), minted.token)).status, "ok");

  // A set this run did NOT draw becoming private changes nothing: the seal says what the run drew, and this
  // is the whole point of sealing the list.
  writeSet(PROJECT, LATER_PRIVATE, "private");
  assert.equal((await resolveLinkToken(w.db, linksDeps(), minted.token)).status, "ok");

  // Now the set it DID draw becomes private, and a bot repoints the run and the report at a clean revision and
  // deletes every revision that names the set: the recipe rows say nothing at all now.
  writeSet(PROJECT, ORDINARY, "private");
  const clean = await saveRecipe(w.db, { reportId: w.report.id, recipe: PLAIN_RECIPE, authorKind: "bot" });
  await w.db.execute({ sql: "UPDATE report_runs SET recipe_rev = ? WHERE id = ?", args: [clean.rev, RUN_ID] });
  await keepOnlyRevision(w.db, w.report.id, clean.rev);
  assert.equal(await reportRecipeRefusal(w.db, w.report.id), null, "the rows are clean");

  // The SEAL still says what the run drew, and that set is private now: judged on sealed data alone.
  assert.equal(await runRecipeRefusal(w.db, { reportId: w.report.id, runId: RUN_ID }), PRIVATE_LAYER);
  assert.deepEqual(await resolveLinkToken(w.db, linksDeps(), minted.token), { status: "unknown" });
  setOwnerPublicOrigin(null);
});

test("an older seal (no boundarySets) is refused while ANY stored revision names the set", async () => {
  const w = await world({ tier: "a" });
  const minted = await mintOne(w);
  assert.ok(minted && minted.token);

  // A clean head, the run repointed at it — and the set becomes private afterwards.
  const clean = await saveRecipe(w.db, { reportId: w.report.id, recipe: PLAIN_RECIPE, authorKind: "bot" });
  await w.db.execute({ sql: "UPDATE report_runs SET recipe_rev = ? WHERE id = ?", args: [clean.rev, RUN_ID] });
  writeSet(PROJECT, ORDINARY, "private");

  // The record has no `boundarySets` (it was sealed before that key existed), so the residual read answers —
  // and it is deliberately strict: ANY stored revision of the report that names the set keeps it refused.
  assert.equal(await runRecipeRefusal(w.db, { reportId: w.report.id, runId: RUN_ID }), PRIVATE_LAYER);
  assert.deepEqual(await resolveLinkToken(w.db, linksDeps(), minted.token), { status: "unknown" });

  // With every revision that names the set gone, there is nothing left to find.
  await keepOnlyRevision(w.db, w.report.id, clean.rev);
  assert.equal(await runRecipeRefusal(w.db, { reportId: w.report.id, runId: RUN_ID }), null);
  setOwnerPublicOrigin(null);
});

test("a sealed run that named a set nothing can account for is refused", async () => {
  const w = await world({ tier: "a", boundarySets: ["never-added"] });
  assert.equal(await runRecipeRefusal(w.db, { reportId: w.report.id, runId: RUN_ID }), PRIVATE_LAYER);
  assert.equal(await mintOne(w), null, "no token opens a run whose drawn set can no longer be read");
  setOwnerPublicOrigin(null);
});

test("removing a set that was NOT private remembers nothing, and the link still opens", async () => {
  rmSync(tombstonesPath(), { force: true });
  const w = await world({ tier: "a" });
  const minted = await mintOne(w);
  assert.ok(minted && minted.token);
  const removed = await cliOwn("remove", String(PROJECT), ORDINARY);
  assert.equal(removed.code, 0, removed.err);
  assert.match(removed.out, new RegExp(`^removed ${ORDINARY}$`, "m"));
  assert.doesNotMatch(removed.out, /recorded that/);
  assert.equal(existsSync(tombstonesPath()), false, "an ordinary set leaves no tombstone behind");
  assert.equal(await runRecipeRefusal(w.db, { reportId: w.report.id, runId: RUN_ID }), null);
  assert.equal((await resolveLinkToken(w.db, linksDeps(), minted.token)).status, "ok");
  writeSet(PROJECT, ORDINARY);
  setOwnerPublicOrigin(null);
});

test("removing a PRIVATE set tombstones it, and the old link stays refused with nothing else saying so", async () => {
  rmSync(tombstonesPath(), { force: true });
  const w = await world({ tier: "a" });
  const minted = await mintOne(w);
  assert.ok(minted && minted.token);
  try {
    writeSet(PROJECT, ORDINARY, "private");
    assert.equal((await resolveLinkToken(w.db, linksDeps(), minted.token)).status, "unknown");
    const removed = await cliOwn("remove", String(PROJECT), ORDINARY);
    assert.equal(removed.code, 0, removed.err);
    assert.match(removed.out, new RegExp(`^recorded that ${ORDINARY} was private: .*without --private$`, "m"));
    // The receipt is gone, so nothing in the set's own folder says "private" any more — the TOMBSTONE does.
    assert.equal(existsSync(join(boundaryDirFor(PROJECT), `${ORDINARY}.provenance.json`)), false);
    assert.deepEqual(JSON.parse(readFileSync(tombstonesPath(), "utf8")), { v: 1, ids: [ORDINARY] });
    assert.equal(await runRecipeRefusal(w.db, { reportId: w.report.id, runId: RUN_ID }), PRIVATE_LAYER);
    assert.deepEqual(await resolveLinkToken(w.db, linksDeps(), minted.token), { status: "unknown" });
  } finally {
    rmSync(tombstonesPath(), { force: true });
    writeSet(PROJECT, ORDINARY);
    setOwnerPublicOrigin(null);
  }
});

test("a replace without --private makes the set public and writes no tombstone", async () => {
  rmSync(tombstonesPath(), { force: true });
  writeSet(PROJECT, ORDINARY, "private");
  const replaced = await cliOwn("add", String(PROJECT), join(FIXTURES, "choropleth-3.geojson"),
    "--id", ORDINARY, ...ADDFLAGS, "--replace");
  assert.equal(replaced.code, 0, replaced.err);
  assert.doesNotMatch(replaced.out, /recorded that/);
  assert.equal(existsSync(tombstonesPath()), false, "the owner made it public: nothing is remembered");
  const receipt = JSON.parse(readFileSync(join(boundaryDirFor(PROJECT), `${ORDINARY}.provenance.json`), "utf8"));
  assert.equal(Object.hasOwn(receipt, "audience"), false);
});

test("re-adding a tombstoned id WITHOUT --private clears the mark and says so", async () => {
  rmSync(tombstonesPath(), { force: true });
  try {
    writeSet(PROJECT, ORDINARY, "private");
    assert.match((await cliOwn("remove", String(PROJECT), ORDINARY)).out,
      new RegExp(`^recorded that ${ORDINARY} was private:`, "m"));
    assert.deepEqual(JSON.parse(readFileSync(tombstonesPath(), "utf8")).ids, [ORDINARY]);

    const added = await cliOwn("add", String(PROJECT), join(FIXTURES, "choropleth-3.geojson"),
      "--id", ORDINARY, ...ADDFLAGS, "--replace");
    assert.equal(added.code, 0, added.err);
    assert.match(added.out, new RegExp(`^cleared the earlier private mark on ${ORDINARY}: it is an ordinary set again$`, "m"));
    assert.deepEqual(JSON.parse(readFileSync(tombstonesPath(), "utf8")).ids, [], "the id is no longer tombstoned");

    // And a run that drew it is ordinary again: the set is on disk as an ordinary set, and nothing remembers it.
    const w = await world({ tier: "a" });
    assert.equal(await runRecipeRefusal(w.db, { reportId: w.report.id, runId: RUN_ID }), null);
  } finally {
    rmSync(tombstonesPath(), { force: true });
    writeSet(PROJECT, ORDINARY);
    setOwnerPublicOrigin(null);
  }
});