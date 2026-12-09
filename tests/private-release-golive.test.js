// GO-LIVE with a private map layer: the owner is asked, the answer is bound to what the page showed, and
// exactly the checked destinations are sealed.
//
// Harness: a real init-db'd scratch crow.db copied per test (the shape tests/reports-run.test.js uses: a
// schedule, a sealed sender and a preview run, so go-live really can complete), a scratch CROW_HOME (the
// release ledger) and a scratch CROW_DATA_DIR (the receipts).
//
// What this file pins:
//   - a first go-live answers 409-style `private_layer_choice` carrying the layers, the destinations this
//     delivery reaches, the revision, the set ids and digests, and a digest over that tuple — and writes
//     nothing (the report is not live and no release row exists);
//   - a re-post whose digest does not match what is shown now is `content_changed`, and nothing is written;
//   - a re-post that checks only some of the reached destinations is the question again, not a go-live;
//   - a re-post that checks them all goes live and seals one release per destination, which is what the
//     delivery and the link surfaces then accept;
//   - a private-reports-only project never gets the dialog (the hard refusal stands, string 10's code), and a
//     private set with no readable receipt keeps the hard refusal too: there is nothing to pin.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "private-release-golive-"));
process.env.CROW_DATA_DIR = join(root, "master");
process.env.CROW_HOME = join(root, "home");
delete process.env.CROW_DB_PATH;
process.env.CROW_TASKS_DB_PATH = join(root, "master", "tasks.db");
mkdirSync(process.env.CROW_HOME, { recursive: true });
mkdirSync(join(process.env.CROW_HOME, "secrets"), { recursive: true, mode: 0o700 });
chmodSync(join(process.env.CROW_HOME, "secrets"), 0o700);
const REPO = new URL("..", import.meta.url).pathname;
const MASTER = join(root, "master", "crow.db");
const HOME = process.env.CROW_HOME;

const { createDbClient } = await import("../servers/db.js");
const { PRIVATE_RELEASE_LEDGER_FILE } = await import("../servers/gateway/reports/private-release.js");
const { boundaryDirFor } = await import("../servers/shared/boundary-sets.js");
const { reportsPrivatePath } = await import("../servers/shared/reports-private-scope.js");
const {
  approveGoLive, updateSettings,
} = await import("../servers/gateway/reports/approvals.js");
const {
  createReport, getReport, saveRecipe, updateReportColumns,
} = await import("../servers/gateway/reports/store.js");
const {
  DEST_EMAIL_FULL, DEST_SHARE_LINK, privateReleaseCovers,
} = await import("../servers/gateway/reports/private-release.js");

const PROJECT = 7;
const SENDER = "ma-0011223344556677";
const OWNER = Object.freeze({ kind: "owner" });
const SEED = Buffer.alloc(32, 7);
const T0 = 1_700_000_000_000;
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

/* ----------------------------------------------------------------------------------- the harness */

function writeSet(id, { audience = "private", receiptText = null } = {}) {
  const dir = boundaryDirFor(PROJECT);
  mkdirSync(dir, { recursive: true });
  const body = receiptText != null ? receiptText : JSON.stringify({
    id,
    title: "Synthetic districts",
    source: "Synthetic squares",
    licence: "unverified",
    retrieved: "2026-12-07",
    joinKey: "region_id",
    features: 1,
    ...(audience ? { audience } : {}),
  });
  writeFileSync(join(dir, `${id}.provenance.json`), body, "utf8");
  writeFileSync(join(dir, `${id}.geojson`), JSON.stringify({ type: "FeatureCollection", features: [] }), "utf8");
}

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
    args: [PROJECT, "a".repeat(32), "weekly-listings", "Weekly listings"],
  });
  return db;
}

function approvalsDeps(over = {}) {
  return { loadSeed: () => ({ seed: SEED }), now: () => T0, getSecrets: () => [], senderReady: async () => true, ...over };
}

async function addSchedule(db, { cron = "0 7 * * 1", tz = "Europe/Berlin" } = {}) {
  await db.execute({
    sql: "INSERT INTO schedules (task, cron_expression, tz) VALUES ('weekly-report', ?, ?)",
    args: [cron, tz],
  });
  const { rows } = await db.execute({ sql: "SELECT last_insert_rowid() AS id", args: [] });
  return Number(rows[0].id);
}

/** A map recipe naming the sets the caller names (a `layered_map`, the block go-live scans). */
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

/** One report at revision 1, ready to go live, with a preview run of that revision. */
async function prepared({ mode = "email_link", tier = "a", recipe = mapRecipe("subdivisions") } = {}) {
  const db = await freshDb();
  const scheduleId = await addSchedule(db);
  const { id } = await createReport(db, {
    projectId: PROJECT, owner: "owner", botId: null, title: "Weekly listings",
  });
  const saved = await saveRecipe(db, { reportId: id, recipe, authorKind: "owner" });
  await updateReportColumns(db, id, {
    schedule_id: scheduleId,
    sender_account_id: SENDER,
    delivery_mode: mode,
    comment_tier_default: tier,
    comment_visibility: "own",
    ai_commentary: 0,
  });
  await updateSettings(db, approvalsDeps(), {
    reportId: id, settings: { sender_account_id: SENDER }, actor: OWNER,
  });
  await db.execute({
    sql: `INSERT INTO report_runs (id, report_id, "trigger", requested_by, status, created_at, recipe_rev)
          VALUES ('prv-1', ?, 'preview', 'owner', 'ok', ?, ?)`,
    args: [id, T0, saved.rev],
  });
  const deps = approvalsDeps({
    getRun: async (_db, runId) => (runId === "prv-1"
      ? { id: "prv-1", reportId: id, kind: "preview", status: "ok", recipeRev: saved.rev }
      : null),
  });
  return { db, id, deps, rev: saved.rev };
}

/** What go-live answers, without throwing. */
async function outcome(db, deps, id, privateLayerChoice) {
  try {
    const answer = await approveGoLive(db, deps, {
      reportId: id, previewRunId: "prv-1", actor: OWNER, privateLayerChoice,
    });
    return { code: null, answer };
  } catch (err) {
    return { code: err.code, choice: err.choice };
  }
}

const releaseRows = async (db, id) => (await db.execute({
  sql: "SELECT key FROM report_state WHERE report_id = ? AND key LIKE 'private_release:%' ORDER BY key", args: [id],
})).rows.map((row) => String(row.key));

function resetHome() {
  try { unlinkSync(join(HOME, "secrets", PRIVATE_RELEASE_LEDGER_FILE)); } catch { /* nothing there */ }
  try { unlinkSync(reportsPrivatePath(HOME)); } catch { /* nothing there */ }
}

/* ---------------------------------------------------------------------------------- the dialog */

test("go-live asks first, writes nothing, and shows the destinations this delivery reaches", async () => {
  resetHome();
  writeSet("subdivisions");
  const w = await prepared({ mode: "both", tier: "a" });
  const first = await outcome(w.db, w.deps, w.id);
  assert.equal(first.code, "private_layer_choice");
  assert.deepEqual(first.choice.layers.map((layer) => [layer.id, layer.title]), [["subdivisions", "Synthetic districts"]]);
  assert.deepEqual(first.choice.destinations, [DEST_EMAIL_FULL, DEST_SHARE_LINK],
    "`both` at tier a: the email carries the report AND the link opens a public page");
  assert.equal(first.choice.recipeRev, w.rev);
  assert.deepEqual(first.choice.setIds, ["subdivisions"]);
  assert.equal(first.choice.setDigests.length, 1);
  assert.match(first.choice.setDigests[0].digest, /^[0-9a-f]{64}$/);
  assert.match(first.choice.digest, /^[0-9a-f]{64}$/);
  assert.deepEqual(await releaseRows(w.db, w.id), [], "nothing was allowed");
  const row = await getReport(w.db, w.id);
  assert.equal(row.status, "draft", "and the report is not live");

  // A tier `c` report on `email_link` reaches nobody outside Crow: no question at all.
  const quiet = await prepared({ mode: "email_link", tier: "c" });
  assert.equal((await outcome(quiet.db, quiet.deps, quiet.id)).code, null, "a dashboard link goes live as before");
  resetHome();
});

test("the answer is bound to what was shown: a moved digest is content_changed and writes nothing", async () => {
  resetHome();
  writeSet("subdivisions");
  const w = await prepared({ mode: "email_link", tier: "a" });
  const first = await outcome(w.db, w.deps, w.id);
  assert.equal(first.code, "private_layer_choice");

  // A digest that is not the one shown: nothing is allowed.
  const stale = await outcome(w.db, w.deps, w.id, { digest: "0".repeat(64), destinations: [DEST_SHARE_LINK] });
  assert.equal(stale.code, "content_changed");
  assert.deepEqual(await releaseRows(w.db, w.id), []);
  assert.equal((await getReport(w.db, w.id)).status, "draft");

  // The receipt under the set is replaced between the page and the answer: the tuple moved, so the answer the
  // owner read is no longer the answer they gave. `content_changed`, not a silent allow.
  writeSet("subdivisions", { receiptText: JSON.stringify({
    id: "subdivisions", title: "Synthetic districts", source: "Synthetic squares", licence: "unverified",
    retrieved: "2026-12-08", joinKey: "region_id", features: 2, audience: "private",
  }) });
  const moved = await outcome(w.db, w.deps, w.id, {
    digest: first.choice.digest, destinations: first.choice.destinations,
  });
  assert.equal(moved.code, "content_changed");
  assert.deepEqual(await releaseRows(w.db, w.id), [], "nothing was written");
  resetHome();
});

test("every reached destination has to be checked, or the question stands", async () => {
  resetHome();
  writeSet("subdivisions");
  const w = await prepared({ mode: "both", tier: "a" });
  const first = await outcome(w.db, w.deps, w.id);
  const partial = await outcome(w.db, w.deps, w.id, {
    digest: first.choice.digest, destinations: [DEST_EMAIL_FULL],
  });
  assert.equal(partial.code, "private_layer_choice", "one box of two is not an answer");
  assert.deepEqual(partial.choice.destinations, first.choice.destinations);
  assert.deepEqual(await releaseRows(w.db, w.id), []);
  assert.equal((await getReport(w.db, w.id)).status, "draft");
  resetHome();
});

test("go-live seals one release per checked destination, and they are what the surfaces accept", async () => {
  resetHome();
  writeSet("subdivisions");
  const w = await prepared({ mode: "both", tier: "b" });
  const first = await outcome(w.db, w.deps, w.id);
  assert.equal(first.code, "private_layer_choice");
  const live = await outcome(w.db, w.deps, w.id, {
    digest: first.choice.digest, destinations: [DEST_EMAIL_FULL, DEST_SHARE_LINK],
  });
  assert.equal(live.code, null, JSON.stringify(live));
  assert.equal((await getReport(w.db, w.id)).status, "live");
  assert.deepEqual(await releaseRows(w.db, w.id), [
    `private_release:${DEST_EMAIL_FULL}:${w.rev}`,
    `private_release:${DEST_SHARE_LINK}:${w.rev}`,
  ]);

  // Both destinations are covered for exactly the sets the owner was shown.
  const report = await getReport(w.db, w.id);
  const drawn = first.choice.setDigests;
  for (const destination of [DEST_EMAIL_FULL, DEST_SHARE_LINK]) {
    assert.equal(await privateReleaseCovers(w.db, {
      report, destination, recipeRev: w.rev, drawnSets: drawn,
    }), true, destination);
  }
  // A destination nobody released is not covered, and neither is a set the release does not name.
  assert.equal(await privateReleaseCovers(w.db, {
    report, destination: DEST_SHARE_LINK, recipeRev: w.rev + 1, drawnSets: drawn,
  }), false);
  resetHome();
});

test("a private-reports-only project keeps its hard refusal, never the dialog", async () => {
  resetHome();
  writeSet("subdivisions");
  // The list goes in AFTER the report is prepared: the settings save that seals the sender is itself held to
  // the private-project rule, so a listed project could not be set up at all.
  const listed = () => writeFileSync(reportsPrivatePath(HOME), JSON.stringify({
    projects: [{ id: PROJECT, uuid: "a".repeat(32), slug: "weekly-listings" }],
  }), { mode: 0o600 });

  // A delivery that would take the report outside Crow is refused by the private-project rule before the
  // private-layer question is even asked: there is no dialog to show and nothing to release.
  for (const [mode, tier, code] of [
    ["email_link", "a", "private_project_public_tier"],
    ["email_full", "c", "private_project_full_email"],
  ]) {
    const w = await prepared({ mode, tier });
    listed();
    const refused = await outcome(w.db, w.deps, w.id);
    assert.equal(refused.code, code, `${mode}/${tier}`);
    assert.equal(refused.choice, undefined, "no dialog: string 10's refusal, and the project stays in Crow");
    assert.deepEqual(await releaseRows(w.db, w.id), [], `${mode}/${tier}: nothing was written`);
    assert.equal((await getReport(w.db, w.id)).status, "draft");
    resetHome();
  }
  // A private-only project's allowed delivery (a dashboard link at tier c) reaches nobody outside Crow, so it
  // goes live as it always did — with no release, because nothing leaves.
  const quiet = await prepared({ mode: "email_link", tier: "c" });
  listed();
  assert.equal((await outcome(quiet.db, quiet.deps, quiet.id)).code, null);
  assert.deepEqual(await releaseRows(quiet.db, quiet.id), []);
  resetHome();
});

test("a private set with no readable receipt keeps the hard refusal: nothing to pin", async () => {
  resetHome();
  // A receipt that is there and cannot be read is private (`private-layers.js`), and a set with no receipt at
  // all is private too, but neither has a digest a release could name.
  writeSet("subdivisions", { receiptText: "not json" });
  const w = await prepared({ mode: "email_link", tier: "a" });
  const refused = await outcome(w.db, w.deps, w.id);
  assert.equal(refused.code, "private_layer_public_link");
  assert.deepEqual(await releaseRows(w.db, w.id), []);
  resetHome();
});