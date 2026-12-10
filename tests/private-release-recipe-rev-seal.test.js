// Backlog 142: a private-layer release's recipe revision comes from the VERIFIED run seal, never the row.
//
// THE HOLE. `private-release.js` `runRevisionOf` read `report_runs.recipe_rev` — a crow.db column a contained
// bot has write access to — to decide WHICH revision a release must name. A bot could therefore repoint a run
// at another revision of the same report the owner had already released and carry that release across a recipe
// change, where the owner is meant to be asked again.
//
// WHAT THIS FILE PINS:
//   - `mail-seal.js` carries an OPTIONAL `recipeRev`: a record sealed without it still verifies byte for byte
//     (the key is written only for a real revision, never `null`), a record sealed with it returns it, and a
//     stored value changed after sealing — or stored as anything but a positive whole number — does not
//     verify at all;
//   - the run engine seals the revision the run EXECUTED (`run.js`'s own local value), preview included, so a
//     later rewrite of the row changes nothing the seal says;
//   - a release is covered only at the revision the SEAL names: a run whose seal says rev 2 and whose row was
//     rewritten to the released rev 1 is NOT covered (`runReleaseRefusal` / `privateReleaseCovers`), while the
//     same run with a seal that says rev 1 is (the positive control);
//   - a record sealed before the key existed (no `recipeRev`) is never covered on the row's word: the judgement
//     answers `RECIPE_UNREADABLE`, so the owner is asked again and nothing is released implicitly.
//
// Harness: an init-db'd scratch crow.db copied per test, real receipts on disk, a scratch CROW_HOME (the
// release ledger), real seals through `sealRunMail`, and a real preview run through the run engine over a
// saved recipe. Nothing sends anything and no server of Crow's starts.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const root = mkdtempSync(join(tmpdir(), "private-release-recipe-rev-"));
process.env.CROW_DATA_DIR = join(root, "master");
process.env.CROW_HOME = join(root, "home");
delete process.env.CROW_DB_PATH;
process.env.CROW_TASKS_DB_PATH = join(root, "master", "tasks.db");
mkdirSync(process.env.CROW_HOME, { recursive: true });
const REPO = new URL("..", import.meta.url).pathname;
const MASTER = join(root, "master", "crow.db");
const HOME = process.env.CROW_HOME;
const BUNDLE = join(REPO, "bundles", "artifacts", "server");

const { createDbClient } = await import("../servers/db.js");
const { boundaryDirFor } = await import("../servers/shared/boundary-sets.js");
const { createReport, saveRecipe } = await import("../servers/gateway/reports/store.js");
const { getRun, startRun } = await import("../servers/gateway/reports/run.js");
const { runWithExpected } = await import("./helpers/run-with-expected.mjs");
const {
  mailSealKey, readSealedRun, sealRunMail,
} = await import("../servers/gateway/reports/mail-seal.js");
const { PRIVATE_LAYER } = await import("../servers/gateway/reports/private-layers.js");
const { RECIPE_UNREADABLE, artifactPrivateLayerRefusal } = await import(
  "../servers/gateway/reports/layer-privacy.js");
const { listPrivateLayerAsks } = await import("../servers/gateway/reports/private-layer-notices.js");
const { initArtifactsTables } = await import(pathToFileURL(join(BUNDLE, "init-tables.js")).href);
const {
  PRIVATE_RELEASE_LEDGER_FILE, privateReleaseCovers, runRecipeRevision, runReleaseRefusal, writeRelease,
} = await import("../servers/gateway/reports/private-release.js");

const PROJECT = 7;
const SET = "districts";
const BOT = "bobby";
const DEST = `bot:${BOT}`;
const OWNER = Object.freeze({ kind: "owner" });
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

function writeSet(id) {
  const dir = boundaryDirFor(PROJECT);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${id}.provenance.json`), JSON.stringify({
    id, title: `Synthetic ${id}`, source: "Synthetic squares", licence: "unverified",
    retrieved: "2026-12-07", joinKey: "region_id", features: 1, audience: "private",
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

/** The release ledger is a host file, so one test's releases must not leak into the next. */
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
  await db.execute({
    sql: "INSERT INTO project_spaces (id, uuid, slug, name) VALUES (?, ?, ?, ?)",
    args: [PROJECT, "a".repeat(32), "weekly-listings", "Weekly listings"],
  });
  return db;
}

/** One report at one saved recipe revision, its row returned by `createReport`. */
async function addReport(db, recipe = mapRecipe(SET)) {
  const created = await createReport(db, {
    projectId: PROJECT, owner: "owner", botId: null, title: "Weekly listings",
  });
  await saveRecipe(db, { reportId: created.id, recipe, authorKind: "owner" });
  return created.id;
}

/** One finished run row plus its mail seal (no artifact version: nothing here reads one). */
async function addRun(db, {
  reportId, runId, recipeRev, rowRecipeRev = recipeRev, boundarySets = [SET], trigger = "manual",
} = {}) {
  await db.execute({
    sql: `INSERT INTO report_runs (id, report_id, "trigger", requested_by, status, created_at, recipe_rev)
          VALUES (?, ?, ?, 'owner', 'ok', ?, ?)`,
    args: [runId, reportId, trigger, T0, rowRecipeRev == null ? null : rowRecipeRev],
  });
  const ok = await sealRunMail(db, {
    reportId, runId, trigger, requestedBy: "owner", title: "Weekly listings",
    projectId: PROJECT, deliveryMode: "email_full", commentTierDefault: "c", status: "ok",
    ...(recipeRev == null ? {} : { recipeRev }),
    ...(boundarySets && boundarySets.length ? { boundarySets } : {}), now: T0,
  });
  assert.equal(ok, true, "the run sealed");
}

const storedSeal = async (db, reportId, runId) => JSON.parse((await db.execute({
  sql: "SELECT value_json FROM report_state WHERE report_id = ? AND key = ?",
  args: [reportId, mailSealKey(runId)],
})).rows[0].value_json);

/**
 * A report artifact whose version ONE sealed run wrote, so a NON-OWNER read reaches `nonOwnerReleaseRefusal`:
 * the artifact, its version, the `report_versions` mapping row, the run row (with `rowRecipeRev`, which a bot
 * rewrites) and the run's real seal (with `sealRecipeRev`, the revision the run EXECUTED).
 */
async function freshArtifactWorld({
  artifactId, runId, sealRecipeRev = 2, rowRecipeRev = 1, boundarySets = [SET], privateLayers = true,
} = {}) {
  const db = await freshDb();
  await initArtifactsTables(db);
  const reportId = await addReport(db, mapRecipe(SET));
  await db.execute({
    sql: "INSERT INTO report_runs (id, report_id, \"trigger\", requested_by, status, created_at, recipe_rev)\n          VALUES (?, ?, 'manual', 'owner', 'ok', ?, ?)",
    args: [runId, reportId, T0, rowRecipeRev],
  });
  await db.execute({
    sql: "INSERT OR IGNORE INTO artifacts (id, title, type) VALUES (?, 'Weekly listings', 'document')",
    args: [artifactId],
  });
  await db.execute({
    sql: `INSERT INTO artifact_versions (artifact_id, n, state, files_json, source_json, size, content_hash, made_by)
          VALUES (?, 1, 'past', '[]', '{"markdown":"# Weekly listings"}', 0, 'abc', 'user')`,
    args: [artifactId],
  });
  await db.execute({
    sql: `INSERT INTO report_versions (artifact_id, n, report_id, run_id, "trigger", allowed_links_json, created_at)
          VALUES (?, 1, ?, ?, 'manual', '[]', ?)`,
    args: [artifactId, reportId, runId, T0],
  });
  const ok = await sealRunMail(db, {
    reportId, runId, trigger: "manual", requestedBy: "owner", title: "Weekly listings",
    projectId: PROJECT, deliveryMode: "email_full", commentTierDefault: "c", status: "ok",
    artifactId, n: 1, markdown: "# Weekly listings", filesJson: "[]", allowedLinksJson: "[]",
    ...(privateLayers ? { privateLayers: true } : {}),
    ...(boundarySets && boundarySets.length ? { boundarySets } : {}),
    ...(sealRecipeRev == null ? {} : { recipeRev: sealRecipeRev }), now: T0,
  });
  assert.equal(ok, true, "the run's version sealed");
  return { db, reportId };
}

/** Rewrite the seal's `recipeRev` to another stored value, as a bot with crow.db write access would. */
async function retype(db, reportId, runId, from, to) {
  const record = await storedSeal(db, reportId, runId);
  const text = JSON.stringify(record);
  const token = `"recipeRev":${JSON.stringify(from)}`;
  assert.ok(text.includes(token), `the seal carries ${token}`);
  await db.execute({
    sql: "UPDATE report_state SET value_json = ? WHERE report_id = ? AND key = ?",
    args: [text.replace(token, `"recipeRev":${JSON.stringify(to)}`), reportId, mailSealKey(runId)],
  });
}

/* -------------------------------------------------- item 1: the seal's OPTIONAL recipe revision */

test("a seal without recipeRev still verifies, and one sealed with it returns it", async () => {
  const db = await freshDb();
  const reportId = await addReport(db);

  await addRun(db, { reportId, runId: "rrn-aaaaaaaaaaaaaaa1", recipeRev: null });
  const older = await readSealedRun(db, { reportId, runId: "rrn-aaaaaaaaaaaaaaa1" });
  assert.equal(older.ok, true, "a record sealed before the key existed verifies exactly as it did");
  assert.equal(Object.hasOwn(older.fields, "recipeRev"), false, "the key is written only for a real revision");
  assert.equal(Object.hasOwn(await storedSeal(db, reportId, "rrn-aaaaaaaaaaaaaaa1"), "recipeRev"), false,
    "and never as `null`");

  await addRun(db, { reportId, runId: "rrn-aaaaaaaaaaaaaaa2", recipeRev: 3 });
  const sealed = await readSealedRun(db, { reportId, runId: "rrn-aaaaaaaaaaaaaaa2" });
  assert.equal(sealed.ok, true);
  assert.equal(sealed.fields.recipeRev, 3, "the reader hands the revision back");
  assert.equal((await storedSeal(db, reportId, "rrn-aaaaaaaaaaaaaaa2")).recipeRev, 3);
});

test("a stored recipeRev changed after sealing does not verify", async () => {
  const db = await freshDb();
  const reportId = await addReport(db);
  await addRun(db, { reportId, runId: "rrn-bbbbbbbbbbbbbbb3", recipeRev: 2 });
  assert.equal((await readSealedRun(db, { reportId, runId: "rrn-bbbbbbbbbbbbbbb3" })).ok, true);

  await retype(db, reportId, "rrn-bbbbbbbbbbbbbbb3", 2, 1);
  const verdict = await readSealedRun(db, { reportId, runId: "rrn-bbbbbbbbbbbbbbb3" });
  assert.equal(verdict.ok, false, "the revision is inside the MAC, so a moved one breaks the record");
  assert.equal(verdict.reason, "seal_mismatch");
});

test("a stored recipeRev that is not a positive whole number does not verify", async () => {
  const db = await freshDb();
  const reportId = await addReport(db);

  for (const [runId, bogus] of [
    ["rrn-ccccccccccccccc4", 2.5],
    ["rrn-ccccccccccccccc5", "2"],
    ["rrn-ccccccccccccccc6", 0],
    ["rrn-ccccccccccccccc7", null],
  ]) {
    await addRun(db, { reportId, runId, recipeRev: 2 });
    await retype(db, reportId, runId, 2, bogus);
    const verdict = await readSealedRun(db, { reportId, runId });
    assert.equal(verdict.ok, false, `${JSON.stringify(bogus)} is not a sealed revision`);
    assert.equal(verdict.reason, "seal_mismatch", `${JSON.stringify(bogus)} breaks the record`);
  }
});

/* ------------------------------------------- items 2 + 3: the release is scoped to the SEALED revision */

test("a release at the row's revision does not cover a run whose seal says another one", async () => {
  resetHome();
  writeSet(SET);
  const db = await freshDb();
  const reportId = await addReport(db, mapRecipe(SET));
  // The owner released this set for this bot at revision 1.
  await writeRelease(db, {
    report: { id: reportId, project_id: PROJECT }, destination: DEST, recipeRev: 1,
    setIds: [SET], setDigests: drawn([SET]), actor: OWNER, now: T0,
  });
  assert.equal(await privateReleaseCovers(db, {
    report: { id: reportId, project_id: PROJECT }, destination: DEST, recipeRev: 1, drawnSets: drawn([SET]),
  }), true, "the release itself covers that set at revision 1");

  // This run EXECUTED revision 2 and sealed it; a bot then repoints its row at the released revision.
  await addRun(db, { reportId, runId: "rrn-ddddddddddddddd8", recipeRev: 2, rowRecipeRev: 1 });
  assert.equal(await runRecipeRevision(db, { reportId, runId: "rrn-ddddddddddddddd8" }), 2,
    "the revision comes from the seal, never the rewritten row");
  assert.equal(await runReleaseRefusal(db, { reportId, runId: "rrn-ddddddddddddddd8", destination: DEST }),
    PRIVATE_LAYER, "the run at revision 2 is not covered by a release at revision 1");
  assert.equal(await privateReleaseCovers(db, {
    report: { id: reportId, project_id: PROJECT }, destination: DEST, recipeRev: 2, drawnSets: drawn([SET]),
  }), false, "and there is no release at the revision the seal names");
});

test("positive control: a seal that says the released revision is covered by it", async () => {
  resetHome();
  writeSet(SET);
  const db = await freshDb();
  const reportId = await addReport(db, mapRecipe(SET));
  await writeRelease(db, {
    report: { id: reportId, project_id: PROJECT }, destination: DEST, recipeRev: 1,
    setIds: [SET], setDigests: drawn([SET]), actor: OWNER, now: T0,
  });
  // The same run, sealed at revision 1 (the row says something else, and that changes nothing).
  await addRun(db, { reportId, runId: "rrn-eeeeeeeeeeeeeee9", recipeRev: 1, rowRecipeRev: 2 });
  assert.equal(await runRecipeRevision(db, { reportId, runId: "rrn-eeeeeeeeeeeeeee9" }), 1);
  assert.equal(await privateReleaseCovers(db, {
    report: { id: reportId, project_id: PROJECT }, destination: DEST, recipeRev: 1, drawnSets: drawn([SET]),
  }), true);
  assert.equal(await runReleaseRefusal(db, { reportId, runId: "rrn-eeeeeeeeeeeeeee9", destination: DEST }), null,
    "the owner's yes at exactly this revision covers it");
});

test("an old seal with no recipeRev is never covered on the row's word: RECIPE_UNREADABLE", async () => {
  resetHome();
  writeSet(SET);
  const db = await freshDb();
  const reportId = await addReport(db, mapRecipe(SET));
  await writeRelease(db, {
    report: { id: reportId, project_id: PROJECT }, destination: DEST, recipeRev: 1,
    setIds: [SET], setDigests: drawn([SET]), actor: OWNER, now: T0,
  });
  // A record sealed before the key existed, with the row naming the released revision — the tuple an old
  // fallback would have accepted.
  await addRun(db, { reportId, runId: "rrn-fffffffffffffffa", recipeRev: null, rowRecipeRev: 1 });
  assert.equal(await runRecipeRevision(db, { reportId, runId: "rrn-fffffffffffffffa" }), null);
  assert.equal(await runReleaseRefusal(db, { reportId, runId: "rrn-fffffffffffffffa", destination: DEST }),
    RECIPE_UNREADABLE, "nothing is ever released implicitly: the owner is asked again");
});

/* ------------------------- item 3: the NON-OWNER read path (a bot / a session) takes the same revision */

const ARTIFACT = "art-recipe-rev-seal";

/** The owner released this set for this bot at revision 1, and the run's seal says something else. */
async function releaseAtOne(db, reportId) {
  await writeRelease(db, {
    report: { id: reportId, project_id: PROJECT }, destination: DEST, recipeRev: 1,
    setIds: [SET], setDigests: drawn([SET]), actor: OWNER, now: T0,
  });
}

test("a non-owner read is judged at the SEAL's revision: a rewrite of the row releases nothing", async () => {
  resetHome();
  writeSet(SET);
  const { db, reportId } = await freshArtifactWorld({
    artifactId: ARTIFACT, runId: "rrn-ggggggggggggg01", sealRecipeRev: 2, rowRecipeRev: 1,
  });
  await releaseAtOne(db, reportId);

  // The run EXECUTED revision 2 and sealed it; a bot then repoints its row at the released revision 1. The
  // release is at 1, so the version is NOT covered: the bot is refused, and the ask names revision 2.
  assert.equal(await artifactPrivateLayerRefusal(db, ARTIFACT, { nonOwner: true, destination: DEST }),
    PRIVATE_LAYER, "the release at the row's revision does not cover the revision the seal names");
  const { asks } = await listPrivateLayerAsks({ reportId });
  assert.equal(asks.length, 1, "the owner is asked again");
  assert.equal(asks[0].recipeRev, "2", "and the question is scoped to the SEALED revision, never the row's");
});

test("positive control: a non-owner read at the revision the seal names IS covered", async () => {
  resetHome();
  writeSet(SET);
  // The same row (it says 2) and the same release (at 1): only the SEAL differs, and it says 1.
  const { db, reportId } = await freshArtifactWorld({
    artifactId: ARTIFACT, runId: "rrn-ggggggggggggg02", sealRecipeRev: 1, rowRecipeRev: 2,
  });
  await releaseAtOne(db, reportId);

  assert.equal(await artifactPrivateLayerRefusal(db, ARTIFACT, { nonOwner: true, destination: DEST }), null,
    "the owner's yes at exactly the revision the run sealed covers the bot's read");
});

test("a seal that names no revision is refused to a non-owner reader, and no ask is recorded", async () => {
  resetHome();
  writeSet(SET);
  const { db, reportId } = await freshArtifactWorld({
    artifactId: ARTIFACT, runId: "rrn-ggggggggggggg03", sealRecipeRev: null, rowRecipeRev: 1,
  });
  await releaseAtOne(db, reportId);

  assert.equal(await artifactPrivateLayerRefusal(db, ARTIFACT, { nonOwner: true, destination: DEST }),
    RECIPE_UNREADABLE, "nothing is released on a revision no seal names, whatever the row says");
  assert.equal((await listPrivateLayerAsks({ reportId })).asks.length, 0,
    "no ask: there is no revision to name");
});

/* ------------------------------------------------ item 2: the run engine seals the revision it EXECUTED */

test("a preview run's seal carries the revision it executed, whatever the row says afterwards", async () => {
  const db = await freshDb();
  const created = await createReport(db, {
    projectId: PROJECT, owner: "owner", botId: null, title: "Weekly listings",
  });
  await saveRecipe(db, { reportId: created.id, recipe: mapRecipe(SET), authorKind: "owner" });
  await saveRecipe(db, { reportId: created.id, recipe: mapRecipe(SET, "zips"), authorKind: "owner" });

  const deps = { now: () => T0, getSecrets: () => [], runBlocks: async () => ({ items: [], sourceErrors: [] }) };
  const { runId } = await startRun(db, deps, {
    reportId: created.id, trigger: "preview", requestedBy: "owner",
  });
  const outcome = await runWithExpected(db, deps, runId);
  assert.equal(outcome.status, "empty", "the preview ran");

  const runRow = await getRun(db, runId);
  assert.equal(runRow.recipeRev, 2, "the preview recorded revision 2");
  const sealed = await readSealedRun(db, { reportId: created.id, runId });
  assert.equal(sealed.ok, true, "the preview seal verifies");
  assert.equal(sealed.fields.trigger, "preview");
  assert.equal(sealed.fields.recipeRev, 2, "and it carries the revision the preview executed");

  // A bot repoints the row: the seal is a fact about the run and does not move with it.
  await db.execute({ sql: "UPDATE report_runs SET recipe_rev = 1 WHERE id = ?", args: [runId] });
  assert.equal((await readSealedRun(db, { reportId: created.id, runId })).fields.recipeRev, 2);
  assert.equal(await runRecipeRevision(db, { reportId: created.id, runId }), 2);
});