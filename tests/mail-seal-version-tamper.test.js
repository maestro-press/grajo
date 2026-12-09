// A mail-seal row that EXISTS with any other `v` is tampering, never "no seal".
//
// The distinction matters twice over:
//   - an ABSENT record means "this run was never sealed" (a preview was never sealed, and a run from before
//     the seal existed has nothing to say) — every reader then falls back to its own older rule;
//   - a record that IS there in another shape means somebody rewrote it. The `v` is part of the canonical
//     text the MAC covers, so a rewritten version cannot verify, and the private-layer judgement fails
//     closed (`SEAL_UNREADABLE`) instead of taking the no-seal path.
//
// Harness: a real init-db'd scratch crow.db copied per test, real seals through `sealRunMail`, and the
// artifacts bundle's tables for the version the seal names. Nothing sends anything and no server starts.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const root = mkdtempSync(join(tmpdir(), "mail-seal-version-tamper-"));
process.env.CROW_DATA_DIR = join(root, "master");
process.env.CROW_HOME = join(root, "home");
delete process.env.CROW_DB_PATH;
process.env.CROW_TASKS_DB_PATH = join(root, "master", "tasks.db");
mkdirSync(process.env.CROW_HOME, { recursive: true });
mkdirSync(join(root, "master"), { recursive: true });

const REPO = new URL("..", import.meta.url).pathname;
const MASTER = join(root, "master", "crow.db");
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
const {
  mailSealKey, readSealedRun, sealRunMail,
} = await import("../servers/gateway/reports/mail-seal.js");
const {
  SEAL_UNREADABLE, sealedPrivateLayerRefusal,
} = await import("../servers/gateway/reports/layer-privacy.js");
const { createReport } = await import("../servers/gateway/reports/store.js");

const PROJECT = 7;
const RUN_ID = "rrn-0123456789abcdef";
const ARTIFACT = "art-version-tamper-1";
const T0 = 1_700_000_000_000;
const open = [];

after(() => {
  for (const db of open) { try { db.close(); } catch { /* closed */ } }
});

let n = 0;

/** One scratch crow.db, its artifacts tables, and the project a report needs. */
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

/** The version the seal names, so `verifyRunMail` has rows to check when a reader asks for one. */
async function addVersion(db, reportId) {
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
    args: [ARTIFACT, reportId, RUN_ID, T0],
  });
}

async function addRun(db, reportId) {
  await db.execute({
    sql: `INSERT INTO report_runs (id, report_id, "trigger", requested_by, status, created_at, recipe_rev)
          VALUES (?, ?, 'manual', 'owner', 'ok', ?, 1)`,
    args: [RUN_ID, reportId, T0],
  });
}

/** Seal the run exactly as the run engine does, and hand back the record as it was stored. */
async function sealAndRead(db, reportId) {
  const sealedOk = await sealRunMail(db, {
    reportId, runId: RUN_ID, trigger: "manual", requestedBy: "owner", title: "Weekly listings",
    deliveryMode: "email_full", commentTierDefault: "c", status: "ok",
    artifactId: ARTIFACT, n: 1, markdown: "# Weekly listings",
    filesJson: "[]", allowedLinksJson: "[]", privateLayers: true, boundarySets: ["districts"], now: T0,
  });
  assert.equal(sealedOk, true, "the run sealed");
  const { rows } = await db.execute({
    sql: "SELECT value_json FROM report_state WHERE report_id = ? AND key = ?",
    args: [reportId, mailSealKey(RUN_ID)],
  });
  return JSON.parse(rows[0].value_json);
}

async function writeRecord(db, reportId, record) {
  await db.execute({
    sql: "UPDATE report_state SET value_json = ? WHERE report_id = ? AND key = ?",
    args: [JSON.stringify(record), reportId, mailSealKey(RUN_ID)],
  });
}

async function freshReport(db) {
  const report = await createReport(db, { projectId: PROJECT, owner: "owner", botId: null, title: "Weekly listings" });
  await addRun(db, report.id);
  await addVersion(db, report.id);
  return report;
}

test("an absent seal row is `unsealed`, which is not tampering", async () => {
  const db = await freshDb();
  const report = await freshReport(db);
  const read = await readSealedRun(db, { reportId: report.id, runId: RUN_ID });
  assert.equal(read.ok, false);
  assert.equal(read.reason, "unsealed");
  assert.equal(await sealedPrivateLayerRefusal(db, { reportId: report.id, runId: RUN_ID }), null,
    "the private-layer judgement takes its older rule instead of refusing the row");
});

test("a stored version that is not this seal's reads as tampering, and the judgement fails closed", async () => {
  const db = await freshDb();
  const report = await freshReport(db);
  const sealed = await sealAndRead(db, report.id);

  // The untouched record verifies: the version is part of what the MAC covers.
  const intact = await readSealedRun(db, { reportId: report.id, runId: RUN_ID });
  assert.equal(intact.ok, true);
  assert.equal(intact.fields.privateLayers, true);

  for (const rewritten of [999, "2", 0, null]) {
    await writeRecord(db, report.id, { ...sealed, v: rewritten });
    const stored = JSON.parse((await db.execute({
      sql: "SELECT value_json FROM report_state WHERE report_id = ? AND key = ?",
      args: [report.id, mailSealKey(RUN_ID)],
    })).rows[0].value_json);
    assert.equal(stored.v, rewritten, `the row carries v=${String(rewritten)} now (was v=${String(sealed.v)})`);
    const read = await readSealedRun(db, { reportId: report.id, runId: RUN_ID });
    assert.equal(read.ok, false, `v=${String(rewritten)} is not this seal`);
    assert.equal(read.reason, "seal_mismatch", `v=${String(rewritten)} (stored v=${String(stored.v)}, sealed v=${String(sealed.v)})`);
    assert.equal(await sealedPrivateLayerRefusal(db, { reportId: report.id, runId: RUN_ID }), SEAL_UNREADABLE,
      `v=${String(rewritten)}: the private-layer judgement fails closed, never "no seal"`);
  }
});

test("a record whose MAC verifies under ANOTHER version is still refused", async () => {
  // Round 3, item 5: the version is part of what the MAC covers, and it is ALSO checked on its own after the
  // MAC, so a record a future (or an older) writer signed under its own version fails closed instead of being
  // read as this one's.
  const db = await freshDb();
  const report = await freshReport(db);
  const sealed = await sealAndRead(db, report.id);
  assert.equal(sealed.v, 2, "the record this module writes carries its own version");
  const { canonicalJson } = await import("../servers/gateway/reports/recipe-hash.js");
  const { macToken } = await import("../servers/shared/token-mac.js");
  for (const v of [1, 3, "2"]) {
    const unsigned = { ...sealed, v };
    delete unsigned.mac;
    await writeRecord(db, report.id, { ...unsigned, mac: macToken("report:mail", canonicalJson(unsigned)) });
    const read = await readSealedRun(db, { reportId: report.id, runId: RUN_ID });
    assert.equal(read.ok, false, `v=${String(v)}: a valid MAC is not enough`);
    assert.equal(read.reason, "seal_mismatch", `v=${String(v)}`);
    assert.equal(await sealedPrivateLayerRefusal(db, { reportId: report.id, runId: RUN_ID }), SEAL_UNREADABLE,
      `v=${String(v)}: and the private-layer judgement fails closed`);
  }
  // The record this module wrote still verifies: the check is about the version, not about the MAC.
  await writeRecord(db, report.id, sealed);
  assert.equal((await readSealedRun(db, { reportId: report.id, runId: RUN_ID })).ok, true);
});

test("a record whose MAC covers a rewritten version is still not this seal", async () => {
  const db = await freshDb();
  const report = await freshReport(db);
  const sealed = await sealAndRead(db, report.id);
  // Even a caller that re-signs the record cannot make another version this module's own: the reader
  // compares the canonical text of what it writes, and `v` is one of the fields the MAC covers.
  const { canonicalJson } = await import("../servers/gateway/reports/recipe-hash.js");
  const { macToken } = await import("../servers/shared/token-mac.js");
  const unsigned = { ...sealed, v: 7 };
  delete unsigned.mac;
  const forged = { ...unsigned, mac: macToken("report:mail", canonicalJson(unsigned)) };
  await writeRecord(db, report.id, forged);
  // The re-signed record names v:7, so its own fields are v:7 and the MAC over them DOES verify. Round 3's
  // version check is what refuses it: the reader only ever reads ITS OWN version's shape, so a version it did
  // not write is never taken at its word.
  const read = await readSealedRun(db, { reportId: report.id, runId: RUN_ID });
  assert.equal(read.ok, false, "a version this key signed is still not this seal");
  assert.equal(read.reason, "seal_mismatch");
  assert.notEqual(await sealedPrivateLayerRefusal(db, { reportId: report.id, runId: RUN_ID }), null,
    "either way the private-layer judgement is a refusal, never null");
});