// Lane A, backlog 128: the HOST ANCHOR that says "this artifact is a report's".
//
// The hole: whether an artifact came from a report run was answerable only from bot-writable crow.db
// (`report_versions` — the artifact × n → report × run map — and `reports.artifact_id`, the claim a go-live
// seal covers). A contained bot could DELETE those rows, NULL the claim, or DROP the reports tables and
// recreate them empty, and every gate that asks "is this a report artifact" (`store.publishArtifact`'s
// private-layer gate, `getPublication`'s shown-version rule, the bot read in
// `layer-privacy.js artifactPrivateLayerRefusal`) answered "an ordinary page".
//
// The answer: a `report` entry in the host record (`<CROW_HOME>/secrets/artifact-trust.json`, MAC'd, in
// the 0700 secrets dir that is never bound into a bot), written by the gateway's report bridge: the
// ARTIFACT before its version batch (an anchor never hurts) and the VERSION n after the batch committed.
// A LISTED artifact is a report's whatever the rows say, so its evidence being gone is DAMAGE.
//
// What this file pins, each case through the publish, `getPublication` and the NON-OWNER read:
//   - every mapping row deleted AND `reports.artifact_id` nulled → refusal, withheld publication;
//   - the reports tables dropped and recreated EMPTY → the same;
//   - EVERY reports table dropped AND the reports `schema_migrations` rows deleted (the #366 full-drop
//     gap) → the same;
//   - a recorded version whose mapping row is deleted → damage (the anchor names the version);
//   - an entry of kind `version` replayed into the report map cannot stand as an anchor (kind is bound
//     into the MAC, and a wrong-kind entry is a FAULT, never "not listed");
//   - 500 consecutive versions compact to ONE range and the record stays far under its cap;
//   - a missing, over-cap, unreadable or MAC-broken record post-era refuses EVERY artifact — publish,
//     `getPublication` and the non-owner read — while the owner's own read is unchanged and only the
//     owner's wording changes (lane B MED A, rev 4: a fault is never "ordinary");
//   - the era converter lists the existing report artifacts ONCE, inside its conversion step; a later boot
//     of a converted home copies NOTHING, so a bot's fake `report_versions` rows are never anchored and the
//     record stays byte-identical;
//   - that copy is CAPPED (2,000 artifacts; 200 versions and 50 report ids per artifact): past a cap it
//     stops adding, logs ONE operator line with the counts, and still reaches "converted";
//   - post-era a report-anchor write never CREATES a missing record (`allowCreate: false`), while the
//     conversion step still may;
//   - a host anchor that cannot be written FAILS THE RUN (`seal_failed`) before the version batch, so no
//     version and no `report_versions` row is written — and a process with no record installed still runs;
//   - a `converting` retry (a boot that died after its entry writes) re-runs ONLY the additive anchor
//     pass: every earlier anchor survives, no version and no title is recorded again, and rows added
//     while the marker said "converting" are anchored rather than dropped;
//   - under `converting` the record decides exactly as it does when `converted` (only `pre-era` hands the
//     judgement back to crow.db), so a DB-claimed report artifact with an unusable record is refused;
//   - the writer's ORDER: the artifact is anchored before the batch, the version only after it commits;
//   - `pruneArtifactTrustRecord` never removes an anchor (it outlives its rows by design).
//
// Harness: an init-db'd scratch crow.db copied per test, the artifacts bundle's own tables, the reports
// rows and a REAL mail seal per version (`sealRunMail`), and a scratch CROW_HOME marked "converted" (every
// home a gateway has served from is; the suite's other scratch homes write "pre-era"). No server starts.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const root = mkdtempSync(join(tmpdir(), "report-artifact-anchor-"));
process.env.CROW_DATA_DIR = join(root, "master");
process.env.CROW_HOME = join(root, "home");
delete process.env.CROW_DB_PATH;
process.env.CROW_TASKS_DB_PATH = join(root, "master", "tasks.db");
mkdirSync(join(root, "master"), { recursive: true });
mkdirSync(join(process.env.CROW_HOME, "secrets"), { recursive: true, mode: 0o700 });
chmodSync(join(process.env.CROW_HOME, "secrets"), 0o700);

const REPO = new URL("..", import.meta.url).pathname;
const MASTER = join(root, "master", "crow.db");
const HOME = process.env.CROW_HOME;
const BUNDLE = join(REPO, "bundles", "artifacts", "server");

const { createDbClient } = await import("../servers/db.js");
const { filesDigest, sourceDigest, hostRecordDecides, forgetArtifactTrustEraCache, readArtifactTrustEraState } = await import("../servers/shared/artifact-trust.js");
const { createReport, saveRecipe } = await import("../servers/gateway/reports/store.js");
const { sealRunMail } = await import("../servers/gateway/reports/mail-seal.js");
const { VERSION_UNSEALED, artifactPrivateLayerRefusal } = await import("../servers/gateway/reports/layer-privacy.js");
const { PRIVATE_LAYER_PUBLIC_LINK } = await import("../servers/gateway/reports/private-layers.js");
const { initArtifactsTables } = await import(pathToFileURL(join(BUNDLE, "init-tables.js")).href);
const { createLocalBlobStore } = await import(pathToFileURL(join(BUNDLE, "blob-store.js")).href);
const store = await import(pathToFileURL(join(BUNDLE, "store.js")).href);
const { writeRunVersion } = await import("../servers/gateway/reports/artifact-bridge.js");
const record = await import("../servers/shared/artifact-trust-record.js");
const era = await import("../servers/gateway/boot/artifact-trust-era.js");
const { reportAnchorOf } = await import("../servers/shared/artifact-trust-seam.js");
const { reportArtifactAnchor } = await import("../servers/shared/report-anchor.js");
const reportsSchema = await import("../servers/shared/reports-schema.js");
const { markdownBlocks } = await import("../servers/blog/renderer.js");

const PROJECT = 7;
const OWNER = Object.freeze({ kind: "owner" });
const BOT = "bobby";
const DEST = `bot:${BOT}`;
const T0 = 1_700_000_000_000;
const FILES = JSON.stringify([{ path: "index.html", key: "a".repeat(64), contentType: "text/html", size: 3 }]);
const PLAIN_SOURCE = '{"markdown":"# plain"}';
const REPORT_SOURCE = '{"markdown":"# Weekly listings"}';
const HASH_FOR = (n) => String(n % 10).repeat(64);
const silent = { log() {}, error() {}, warn() {} };

const open = [];

before(() => {
  execFileSync(process.execPath, ["scripts/init-db.js"], {
    env: { ...process.env, CROW_DATA_DIR: join(root, "master") }, stdio: "pipe", cwd: REPO,
  });
});

after(() => {
  for (const db of open) { try { db.close(); } catch { /* closed */ } }
  rmSync(root, { recursive: true, force: true });
});

/* ----------------------------------------------------------------------------------- the harness */

const trustPath = () => join(HOME, "secrets", "artifact-trust.json");
const eraPath = () => join(HOME, "secrets", "artifact-trust-era.json");

/** This home as a gateway leaves it: the era marker "converted" and a READABLE (empty) record file. */
function newHome({ eraState = "converted", emptyRecord = true } = {}) {
  try { unlinkSync(trustPath()); } catch { /* nothing there */ }
  if (eraState == null) { try { unlinkSync(eraPath()); } catch { /* nothing there */ } }
  else writeFileSync(eraPath(), JSON.stringify({ v: 1, state: eraState, at: new Date().toISOString() }) + "\n", { mode: 0o600 });
  forgetArtifactTrustEraCache();
  if (emptyRecord) {
    // A converted home always holds a READABLE (possibly empty) ledger — the era converter creates it, and
    // post-r8 no other write may (`mayCreateRecord` answers false once the marker says "converted"), so the
    // fixture writes it exactly as the converter would instead of asking a write to start one over.
    if (!existsSync(trustPath())) {
      writeFileSync(trustPath(), JSON.stringify({ v: 1, versions: {}, titles: {}, sessions: {} }) + "\n", { mode: 0o600 });
      chmodSync(trustPath(), 0o600);
    }
    assert.equal(JSON.parse(readFileSync(trustPath(), "utf8")).v, 1, "the record file is readable");
  }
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

/** A report row (a `reports` row with no artifact yet), the way the reports store makes one. Its recipe
 *  draws no map at all, so nothing about it is private. */
async function newReport(db, title = `Weekly listings ${(reportSeq += 1)}`) {
  const report = await createReport(db, { projectId: PROJECT, owner: "owner", botId: null, title });
  await saveRecipe(db, { reportId: report.id, recipe: { blocks: [] }, authorKind: "owner" });
  return report;
}

/** An artifact the owner made, with one clean version (the record's own proof, as the store writes it). */
async function plainArtifact(db, artifactId, { versions = 1 } = {}) {
  await db.execute({
    sql: `INSERT INTO artifacts (id, title, type, title_tainted, received, current_version, created_by_bot)
          VALUES (?, 'Plain page', 'page', 0, 0, ?, NULL)`,
    args: [artifactId, versions],
  });
  for (let n = 1; n <= versions; n += 1) {
    await db.execute({
      sql: `INSERT INTO artifact_versions (artifact_id, n, state, files_json, source_json, size, content_hash, made_by, untrusted_input)
            VALUES (?, ?, ?, ?, '{"markdown":"# plain"}', 0, ?, 'user', 0)`,
      args: [artifactId, n, n === versions ? "current" : "past", FILES, HASH_FOR(n)],
    });
    // #367 (rev 6/7): a version entry binds its SOURCE digest too, so the proof covers what History
    // replays. Recorded exactly as the store records it.
    record.recordCleanVersion(artifactId, n, HASH_FOR(n), "save", filesDigest(FILES), sourceDigest(PLAIN_SOURCE));
  }
}

/**
 * ONE report artifact version, with the reports rows and the SEALED run behind it, PLUS the host anchor the
 * gateway's bridge writes (artifact first, version after the batch — see the writer test): a report artifact
 * is anchored by the time anything reads it.
 */
async function reportVersion(db, {
  artifactId, n = 1, report, runId, title = "Weekly listings", claim = true,
} = {}) {
  await db.execute({
    sql: `INSERT OR IGNORE INTO artifacts (id, title, type, title_tainted, received, current_version, created_by_bot)
          VALUES (?, ?, 'document', 0, 0, ?, NULL)`,
    args: [artifactId, title, n],
  });
  await db.execute({ sql: "UPDATE artifacts SET current_version = ? WHERE id = ?", args: [n, artifactId] });
  await db.execute({
    sql: `INSERT INTO artifact_versions (artifact_id, n, state, files_json, source_json, size, content_hash, made_by, untrusted_input)
          VALUES (?, ?, 'current', ?, '{"markdown":"# Weekly listings"}', 0, ?, 'user', 0)`,
    args: [artifactId, n, FILES, HASH_FOR(n)],
  });
  // #367 (rev 6/7): the source digest is part of a version's proof.
  record.recordCleanVersion(artifactId, n, HASH_FOR(n), "save", filesDigest(FILES), sourceDigest(REPORT_SOURCE));
  await db.execute({
    sql: `INSERT INTO report_runs (id, report_id, "trigger", requested_by, status, created_at, recipe_rev)
          VALUES (?, ?, 'manual', 'owner', 'ok', ?, 1)`,
    args: [runId, report.id, T0],
  });
  const sealed = await sealRunMail(db, {
    reportId: report.id, runId, trigger: "manual", requestedBy: "owner", title,
    projectId: PROJECT, deliveryMode: "email_only", commentTierDefault: "c", status: "ok",
    artifactId, n, markdown: "# Weekly listings", filesJson: FILES, allowedLinksJson: "[]",
    privateLayers: false, boundarySets: [], now: T0,
  });
  assert.equal(sealed, true, "the run sealed");
  await db.execute({
    sql: `INSERT INTO report_versions (artifact_id, n, report_id, run_id, "trigger", allowed_links_json, created_at)
          VALUES (?, ?, ?, ?, 'manual', '[]', ?)`,
    args: [artifactId, n, report.id, runId, T0],
  });
  if (claim) await db.execute({ sql: "UPDATE reports SET artifact_id = ? WHERE id = ?", args: [artifactId, report.id] });
  // THE ANCHOR, in the writer's order (the ARTIFACT before the batch, the VERSION after it committed).
  record.recordReportArtifact(artifactId, report.id);
  record.recordReportVersion(artifactId, report.id, n);
}

const publicationRows = async (db, artifactId) => (await db.execute({
  sql: "SELECT target, name FROM artifact_publications WHERE artifact_id = ? ORDER BY target", args: [artifactId],
})).rows;

/** Publish one artifact at the public link, as the owner (it is clean and its run draws no private layer). */
async function publish(db, artifactId, name = "Weekly listings") {
  return store.publishArtifact(db, { artifactId, target: "app", actor: OWNER, name });
}

const botRead = (db, artifactId) => artifactPrivateLayerRefusal(db, artifactId, { nonOwner: true, destination: DEST });

/** Run one of the reports schema's DDL strings statement by statement (the client runs one per call). */
async function execDdl(db, ddl) {
  for (const statement of String(ddl).split(";")) {
    if (statement.trim()) await db.execute({ sql: statement, args: [] });
  }
}

/** Everything the three surfaces answer for one artifact, so a damaged artifact is refused by ALL of them. */
async function assertWithheldEverywhere(db, artifactId, label) {
  await assert.rejects(
    publish(db, artifactId),
    (e) => e.code === PRIVATE_LAYER_PUBLIC_LINK,
    `${label}: the publish is the hard refusal`,
  );
  const publication = await store.getPublication(db, artifactId);
  assert.equal(publication.version, null, `${label}: the publication shows NO version`);
  assert.equal(publication.withheld, "private_layer", `${label}: and says why`);
  assert.ok(await botRead(db, artifactId), `${label}: a bot is handed nothing`);
}

/** A published report artifact: element (1) of every damage case starts from this. */
async function publishedReportArtifact(db, artifactId, runId, title = "Weekly listings") {
  const report = await newReport(db, title);
  await reportVersion(db, { artifactId, n: 1, report, runId, title });
  const publication = await publish(db, artifactId, title);
  assert.equal(publication.version, 1, "published while the reports half and the anchor are intact");
  assert.equal(await botRead(db, artifactId), null, "and the bot MAY read it: its run draws no private layer");
  return report;
}

/* ------------------------------------------------------------------ the damage the anchor closes */

test("the anchor survives every mapping row deleted and reports.artifact_id nulled", async () => {
  newHome();
  const db = await freshDb();
  await publishedReportArtifact(db, "art_rows_deleted", "rrn-1111111111111111");

  await db.execute({ sql: "DELETE FROM report_versions WHERE artifact_id = ?", args: ["art_rows_deleted"] });
  await db.execute({ sql: "UPDATE reports SET artifact_id = NULL" });
  // The rows a bot can reach are gone; the host record still says whose artifact this is.
  const anchor = reportAnchorOf("art_rows_deleted");
  assert.equal(anchor.listed, true, "the anchor lists it");
  assert.deepEqual(anchor.reportIds.length, 1);
  await assertWithheldEverywhere(db, "art_rows_deleted", "rows deleted");
  assert.equal(await botRead(db, "art_rows_deleted"), VERSION_UNSEALED, "the bot read answers the report-artifact refusal");
});

test("the anchor survives the reports tables dropped and recreated EMPTY", async () => {
  newHome();
  const db = await freshDb();
  await publishedReportArtifact(db, "art_recreated", "rrn-2222222222222222");

  await db.execute({ sql: "DROP TABLE report_versions", args: [] });
  await db.execute({ sql: "DROP TABLE reports", args: [] });
  // Recreated empty, exactly as the next boot's migrations would: the tables exist and say nothing.
  await execDdl(db, reportsSchema.REPORTS_DDL);
  await execDdl(db, reportsSchema.REPORTS_VERSIONS_DDL);
  assert.equal(Number((await db.execute({ sql: "SELECT COUNT(*) AS n FROM report_versions", args: [] })).rows[0].n), 0);
  await assertWithheldEverywhere(db, "art_recreated", "tables recreated empty");
});

test("the anchor closes the #366 full-drop gap: every reports table AND the migration rows gone", async () => {
  newHome();
  const db = await freshDb();
  await publishedReportArtifact(db, "art_full_drop", "rrn-3333333333333333");

  const tables = [
    ...reportsSchema.REPORTS_TABLES, ...reportsSchema.REPORTS_RUNS_TABLES,
    ...reportsSchema.REPORTS_VERSIONS_TABLES, ...reportsSchema.REPORTS_SEND_TABLES,
    ...reportsSchema.REPORTS_STEPS_TABLES, ...reportsSchema.REPORTS_LINKS_TABLES,
    ...reportsSchema.REPORTS_PICKUP_TABLES,
  ];
  for (const name of tables) { try { await db.execute({ sql: `DROP TABLE "${name}"`, args: [] }); } catch { /* already gone */ } }
  // ...and the bookkeeping that used to say "this install HAS a reports half".
  await db.execute({
    sql: `CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL, sha TEXT)`,
    args: [],
  });
  for (const id of ["0031-reports-core", "0032-reports-runs", "0033-reports-versions", "0034-reports-send", "0035-reports-steps", "0042-reports-pickup"]) {
    await db.execute({ sql: "DELETE FROM schema_migrations WHERE id = ?", args: [id] });
  }
  const left = Number((await db.execute({
    sql: `SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN (${tables.map(() => "?").join(", ")})`,
    args: tables,
  })).rows[0].n);
  assert.equal(left, 0, "no reports table is left, and no migration row says one ever was");
  await assertWithheldEverywhere(db, "art_full_drop", "full drop");
});

test("a recorded version whose mapping row is deleted is damage, even with every other row intact", async () => {
  newHome();
  const db = await freshDb();
  const report = await newReport(db, "Two versions");
  await reportVersion(db, { artifactId: "art_v2", n: 1, report, runId: "rrn-4444444444444441" });
  await reportVersion(db, { artifactId: "art_v2", n: 2, report, runId: "rrn-4444444444444442" });
  const publication = await store.publishArtifact(db, { artifactId: "art_v2", target: "app", actor: OWNER, name: "Two versions", version: "latest" });
  assert.equal(publication.version, 2, "the newest clean version is published");

  // THE ANCHOR'S OWN SIGNAL: the row for version 1 is deleted, and version 1 is exactly the version the
  // stray-version rule ignores (`n > 1`), so nothing in crow.db notices. The anchor does.
  await db.execute({ sql: "DELETE FROM report_versions WHERE artifact_id = ? AND n = 1", args: ["art_v2"] });
  assert.equal((await db.execute({ sql: "SELECT COUNT(*) AS n FROM report_versions WHERE artifact_id = ?", args: ["art_v2"] })).rows[0].n, 1);
  assert.equal(reportAnchorOf("art_v2").versions(1), true, "the anchor still names version 1");
  await assertWithheldEverywhere(db, "art_v2", "an anchored version's row deleted");

  // And the row for a version the artifact was PUBLISHED at: gone, so nothing may show.
  await db.execute({ sql: "DELETE FROM report_versions WHERE artifact_id = ? AND n = 2", args: ["art_v2"] });
  await assertWithheldEverywhere(db, "art_v2", "every anchored version's row deleted");
});

test("an entry of kind \"version\" replayed into the report map is a fault, never an anchor", async () => {
  newHome();
  const db = await freshDb();
  await publishedReportArtifact(db, "art_replay", "rrn-5555555555555555");

  // A genuine `version` entry (MAC'd as a version) moved into the report map under the artifact's id: the
  // kind is inside the MAC input, so it can never stand as a report anchor. The reader must not answer
  // "not listed" either — a damaged anchor may not hand a report artifact back to crow.db.
  const doc = JSON.parse(readFileSync(trustPath(), "utf8"));
  const versionEntry = doc.versions["art_replay#1"];
  assert.ok(versionEntry, "the clean-version entry is there");
  delete doc.report_artifacts["art_replay"];
  doc.report_artifacts["art_replay"] = versionEntry;
  writeFileSync(trustPath(), JSON.stringify(doc), { mode: 0o600 });
  chmodSync(trustPath(), 0o600);

  const anchor = reportAnchorOf("art_replay");
  assert.notEqual(anchor.listed, true, "it does not read as a report anchor");
  assert.equal(typeof anchor.fault, "string", "it is a fault (fail closed), never \"not listed\"");
  await assertWithheldEverywhere(db, "art_replay", "replayed entry");
});

/* ------------------------------------------------------------------- compaction, cap, prune */

test("500 consecutive versions compact to ONE range and the record stays far under its cap", async () => {
  newHome();
  for (let n = 1; n <= 500; n += 1) {
    assert.equal(record.recordReportVersion("art_busy", "rpt-0123456789abcdef", n), true, `version ${n} anchored`);
  }
  const doc = JSON.parse(readFileSync(trustPath(), "utf8"));
  assert.deepEqual(doc.report_artifacts.art_busy.ranges, [[1, 500]], "one range, not 500 entries");
  assert.ok(statSync(trustPath()).size < record.ARTIFACT_TRUST_MAX_BYTES / 100, "the file is a few hundred bytes");
  const anchor = reportAnchorOf("art_busy");
  assert.equal(anchor.listed, true);
  assert.equal(anchor.versions(1), true);
  assert.equal(anchor.versions(500), true);
  assert.equal(anchor.versions(501), false, "a version nobody anchored is not named");
});

test("pruneArtifactTrustRecord never removes a report anchor, even with every row and version gone", async () => {
  newHome();
  record.recordReportArtifact("art_orphan", "rpt-89abcdef01234567");
  record.recordReportVersion("art_orphan", "rpt-89abcdef01234567", 2);
  const before = JSON.parse(readFileSync(trustPath(), "utf8")).report_artifacts.art_orphan;
  assert.ok(before, "the anchor is recorded");

  // The artifact, its versions and its mapping rows are all deleted: `live` is empty for the prune.
  const res = record.pruneArtifactTrustRecord({ versions: [], artifacts: [] });
  assert.equal(typeof res.error, "undefined", "the prune ran");
  const after = JSON.parse(readFileSync(trustPath(), "utf8"));
  assert.deepEqual(after.report_artifacts.art_orphan, before, "the anchor is untouched: it outlives its rows");
  assert.equal(reportAnchorOf("art_orphan").listed, true);
});

/* ------------------------------------------------------- a lost/unusable record post-era */

test("a MISSING record file post-era refuses EVERY artifact, not just a report one (lane B MED A)", async () => {
  newHome();
  const db = await freshDb();
  await publishedReportArtifact(db, "art_lost", "rrn-6666666666666666");
  await plainArtifact(db, "art_plain", { versions: 1 });
  assert.equal((await publish(db, "art_plain", "Plain page")).version, 1, "an ordinary page publishes as always");

  unlinkSync(trustPath());
  assert.deepEqual(reportAnchorOf("art_lost"), { fault: "missing" }, "nothing can be proven any more");
  await assertWithheldEverywhere(db, "art_lost", "record missing");
  // A RECORD FAULT IS NEVER "ordinary" (rev 4): the evidence a bot could delete is exactly what would
  // have made this page ordinary, so publishing and non-owner reads are refused while the file is gone.
  await assertWithheldEverywhere(db, "art_plain", "record missing, ordinary artifact");
  // The OWNER's own read is unchanged: an unprovable record taints, it never locks the owner out.
  assert.equal((await store.getArtifact(db, "art_plain")).title, "Plain page");
  assert.equal(await artifactPrivateLayerRefusal(db, "art_plain"), null, "the owner's read is unchanged");
});

test("an OVER-CAP record file post-era refuses EVERY artifact, not just a report one (lane B MED A)", async () => {
  newHome();
  const db = await freshDb();
  await publishedReportArtifact(db, "art_capped", "rrn-7777777777777777");
  await plainArtifact(db, "art_plain_cap", { versions: 1 });
  assert.equal((await publish(db, "art_plain_cap", "Plain page")).version, 1);

  writeFileSync(trustPath(), JSON.stringify({ v: 1, pad: "x".repeat(record.ARTIFACT_TRUST_MAX_BYTES + 16) }), { mode: 0o600 });
  chmodSync(trustPath(), 0o600);
  assert.equal(typeof reportAnchorOf("art_capped").fault, "string", "an over-cap record proves nothing");
  await assertWithheldEverywhere(db, "art_capped", "record over its cap");
  await assertWithheldEverywhere(db, "art_plain_cap", "record over its cap, ordinary artifact");
  assert.equal(await artifactPrivateLayerRefusal(db, "art_plain_cap"), null, "the owner's read is unchanged");
});

/* ------------------------------------------------------------------------------ the converter */

test("the era converter anchors the existing report artifacts once, and is a no-op afterwards", async () => {
  newHome({ eraState: null, emptyRecord: false });
  const db = await freshDb();
  const report = await newReport(db, "Converted report");
  await reportVersion(db, {
    artifactId: "art_convert", n: 1, report, runId: "rrn-8888888888888881", title: "Converted report",
  });
  const second = await newReport(db, "Second report");
  await reportVersion(db, {
    artifactId: "art_convert2", n: 1, report: second, runId: "rrn-8888888888888882", title: "Second report",
  });
  // Back to the pre-boot state this release's predecessor leaves: rows, no host anchors, no marker.
  const seeded = JSON.parse(readFileSync(trustPath(), "utf8"));
  seeded.report_artifacts = {};
  writeFileSync(trustPath(), JSON.stringify(seeded), { mode: 0o600 });
  try { unlinkSync(eraPath()); } catch { /* already absent */ }
  forgetArtifactTrustEraCache();
  assert.deepEqual(reportAnchorOf("art_convert"), { listed: false }, "nothing is anchored before the boot");

  const first = await era.runArtifactTrustEraBoot({ db, log: silent });
  assert.equal(first.state, "converted");
  assert.ok(first.reports >= 2, `the boot anchored what the rows name (${first.reports})`);
  const doc = JSON.parse(readFileSync(trustPath(), "utf8"));
  assert.deepEqual(doc.report_artifacts.art_convert.report_ids, [report.id], "the report id the rows name");
  assert.deepEqual(doc.report_artifacts.art_convert.ranges, [[1, 1]], "and the versions they map");
  assert.equal(reportAnchorOf("art_convert").listed, true);

  // Second boot: the era is converted, and the anchor pass does NOT run again (lane B MED A): it is a
  // trust-on-first-use step of the conversion, so the file cannot move and a fake row inserted now is
  // never anchored (see the case below).
  const text = readFileSync(trustPath(), "utf8");
  forgetArtifactTrustEraCache();
  const secondBoot = await era.runArtifactTrustEraBoot({ db, log: silent });
  assert.equal(secondBoot.state, "converted");
  assert.equal(secondBoot.reports, undefined, "the converted branch copies nothing at all");
  assert.equal(readFileSync(trustPath(), "utf8"), text, "and the record is byte-identical");
});

test("a converting retry keeps every earlier anchor, records no version or title, and anchors what the crash missed", async () => {
  // The state a boot that died between its entry writes leaves behind: the marker says "converting" and
  // the anchors that boot wrote are in the record.
  newHome({ eraState: "converting", emptyRecord: false });
  const db = await freshDb();
  const report = await newReport(db, "Converting retry");
  await reportVersion(db, {
    artifactId: "art_convert_retry", n: 1, report, runId: "rrn-ccccccccccccccc1", title: "Converting retry",
  });
  const anchoredBefore = JSON.parse(readFileSync(trustPath(), "utf8")).report_artifacts;
  assert.deepEqual(anchoredBefore.art_convert_retry.ranges, [[1, 1]], "the crashed boot's anchor is there");

  // Between the boots: the mapping rows and the claim are deleted (a bot's doing), a row the columns call
  // clean is forged, and a SECOND report artifact's rows appear that the crashed boot never saw.
  await db.execute({ sql: "DELETE FROM report_versions WHERE artifact_id = ?", args: ["art_convert_retry"] });
  await db.execute({ sql: "UPDATE reports SET artifact_id = NULL" });
  await db.execute({
    sql: `INSERT INTO artifacts (id, title, type, title_tainted, received, current_version, created_by_bot)
          VALUES ('art_forged_retry', 'Forged while converting', 'page', 0, 0, 1, NULL)`,
    args: [],
  });
  await db.execute({
    sql: `INSERT INTO artifact_versions (artifact_id, n, state, files_json, source_json, size, content_hash, made_by, untrusted_input)
          VALUES ('art_forged_retry', 1, 'current', ?, '{}', 0, ?, 'user', 0)`,
    args: [FILES, HASH_FOR(7)],
  });
  const late = await newReport(db, "Late in converting");
  await db.execute({
    sql: `INSERT INTO report_versions (artifact_id, n, report_id, run_id, "trigger", allowed_links_json, created_at)
          VALUES ('art_late_in_convert', 1, ?, 'rrn-ccccccccccccccc2', 'manual', '[]', ?)`,
    args: [late.id, T0],
  });

  const retried = await era.runArtifactTrustEraBoot({ db, log: silent });
  assert.equal(retried.state, "converted", "the retry finishes the conversion");
  assert.equal(retried.resumed, true);
  assert.equal(retried.recorded, undefined, "and records no version and no title at all");

  const docAfter = JSON.parse(readFileSync(trustPath(), "utf8"));
  assert.deepEqual(docAfter.report_artifacts.art_convert_retry, anchoredBefore.art_convert_retry,
    "the anchor the crashed boot wrote is untouched: a retry never takes one back");
  assert.deepEqual(docAfter.report_artifacts.art_late_in_convert.ranges, [[1, 1]],
    "a row that appeared while the marker said \"converting\" is anchored (the pass only ADDS)");
  assert.equal(docAfter.versions["art_forged_retry#1"], undefined,
    "the forged row the columns call clean is NOT recorded by the retry");
  assert.equal(docAfter.titles.art_forged_retry, undefined, "nor is its title");
  assert.equal(reportAnchorOf("art_convert_retry").listed, true, "the artifact stays a report's");
});

test("a boot that LOSES the \"converting\" race copies no anchor and leaves the record byte-identical", async () => {
  // Lane B (LOW 1). The state: this boot read the era as absent (so it takes the conversion path) and, while
  // it was reading its rows, another writer marked the home converted. `writeEra("converting")` then returns
  // false — the marker is final — and that boot owns no trust-on-first-use step: it must copy NO report
  // anchor, so a fake `report_versions` row inserted anywhere in that window is never anchored.
  newHome({ eraState: null });
  const db = await freshDb();
  const report = await newReport(db, "Lost the race");
  await reportVersion(db, {
    artifactId: "art_race_lost", n: 1, report, runId: "rrn-eeeeeeeeeeeeeeee1", title: "Lost the race",
  });
  // Start from a record that names NO report artifact, so the only way the anchor could appear is a copy.
  const seeded = JSON.parse(readFileSync(trustPath(), "utf8"));
  seeded.report_artifacts = {};
  writeFileSync(trustPath(), JSON.stringify(seeded), { mode: 0o600 });
  chmodSync(trustPath(), 0o600);
  forgetArtifactTrustEraCache();
  assert.notEqual(reportAnchorOf("art_race_lost").listed, true, "nothing is anchored before the boot");
  const before = readFileSync(trustPath(), "utf8");

  // Another writer wins the race during the boot's own row read: the marker says "converted" from here on,
  // which is what makes this boot's `writeEra("converting")` return false.
  let flipped = false;
  const racingDb = {
    execute: async (arg) => {
      const out = await db.execute(arg);
      const sql = typeof arg === "string" ? arg : (arg?.sql || "");
      if (!flipped && /FROM artifact_versions/.test(sql)) {
        flipped = true;
        writeFileSync(eraPath(), JSON.stringify({ v: 1, state: "converted", at: new Date().toISOString() }) + "\n", { mode: 0o600 });
      }
      return out;
    },
  };

  const lost = await era.runArtifactTrustEraBoot({ db: racingDb, log: silent });
  assert.equal(flipped, true, "the race happened");
  assert.equal(lost.state, "converted");
  assert.equal(lost.resumed, true);
  assert.equal(lost.reports, 0, "a boot that did not take the conversion copies no anchor");
  assert.equal(readFileSync(trustPath(), "utf8"), before, "and the record is byte-identical");
  assert.notEqual(reportAnchorOf("art_race_lost").listed, true, "the row it saw is NOT anchored");
});

test("a boot resumed from an UNREADABLE era marker copies no anchor and leaves the record byte-identical", async () => {
  // #369 R5 (lane B). An unreadable marker is resumed exactly like "converting" — the entry writes are over,
  // the taint-only copies run and the marker moves to "converted" — but a boot that cannot READ the marker
  // cannot prove it is the FIRST boot of this conversion, so it vouches for no report artifact: the same
  // principle as the boot that lost the "converting" race. Only a readable "converting" marker (the next
  // case below) earns the additive anchor pass.
  newHome({ eraState: null });
  const db = await freshDb();
  const report = await newReport(db, "Unreadable marker");
  await reportVersion(db, {
    artifactId: "art_unreadable_era", n: 1, report, runId: "rrn-ffffffffffffffff1", title: "Unreadable marker",
  });
  // A record that names NO report artifact, so the only way an anchor could appear is a copy.
  const seeded = JSON.parse(readFileSync(trustPath(), "utf8"));
  seeded.report_artifacts = {};
  writeFileSync(trustPath(), JSON.stringify(seeded), { mode: 0o600 });
  chmodSync(trustPath(), 0o600);
  // The marker: the shape the reader accepts (0600, this user's, small) and contents no boot can read.
  writeFileSync(eraPath(), "not a marker at all\n", { mode: 0o600 });
  chmodSync(eraPath(), 0o600);
  forgetArtifactTrustEraCache();
  assert.equal(readArtifactTrustEraState().state, "unreadable", "the fixture really is an unreadable marker");
  assert.notEqual(reportAnchorOf("art_unreadable_era").listed, true, "nothing is anchored before the boot");
  const before = readFileSync(trustPath(), "utf8");

  const lines = [];
  const capture = { log: (m) => lines.push(String(m)), error: (m) => lines.push(String(m)), warn: () => {} };
  const boot = await era.runArtifactTrustEraBoot({ db, log: capture });
  assert.equal(boot.state, "converted", "the unreadable marker still finishes as \"converted\"");
  assert.equal(boot.resumed, true);
  assert.ok(lines.some((l) => /era marker could not be read/.test(l)), "the UNREADABLE branch is the one that ran");
  assert.equal(boot.reports, 0, "a boot that cannot prove it is the first copies no report anchor");
  assert.equal(readFileSync(trustPath(), "utf8"), before, "and the record is byte-identical");
  assert.notEqual(reportAnchorOf("art_unreadable_era").listed, true, "the row it saw is NOT anchored");
});

test("under \"converting\" the record decides: an unusable record refuses a report artifact the DB still claims", async () => {
  newHome({ eraState: "converting" });
  const db = await freshDb();
  await publishedReportArtifact(db, "art_convert_lost", "rrn-ddddddddddddddd1", "Converting, record gone");
  assert.equal(hostRecordDecides(), true, "converting is NOT pre-era: the host record decides");

  // The record file is gone while the boot is still converting (a crash mid-write, a restore, a bot's rm).
  unlinkSync(trustPath());
  forgetArtifactTrustEraCache();
  assert.deepEqual(reportAnchorOf("art_convert_lost"), { fault: "missing" });
  const anchor = await reportArtifactAnchor(db, "art_convert_lost");
  assert.equal(anchor.decision, "damaged", "nothing can prove it while crow.db still claims it: refuse");
  assert.equal(anchor.reason, "record_missing");
  await assertWithheldEverywhere(db, "art_convert_lost", "converting, record missing");
});

/* ------------------------------------------------------------------------- the writer's order */

/** A fake artifacts runtime: `addVersion` runs the map row's batch the way the store does, or throws. */
function fakeRuntime(db, artifactId, { fail = false, seen = [] } = {}) {
  return {
    limits: {},
    design: null,
    markdownBlocks,
    store: {
      holdVersion() {},
      async instanceUsage() { return 0; },
      async getArtifact() { return { id: artifactId }; },
      async addVersion(_db, _blobs, input) {
        // THE ORDER, observed INSIDE the batch: the artifact is already anchored, the version is not.
        const anchor = reportAnchorOf(artifactId);
        seen.push({ listed: anchor.listed === true, version: anchor.listed === true ? anchor.versions(2) : null });
        if (fail) throw Object.assign(new Error("batch failed"), { code: "store_failed" });
        for (const statement of input.extraStatements(2)) await db.execute(statement);
        return { n: 2, filesJson: FILES };
      },
    },
  };
}

test("the bridge anchors the ARTIFACT before the batch and records the VERSION only after it commits", async () => {
  newHome();
  const db = await freshDb();
  const report = await newReport(db, "Writer order");
  await reportVersion(db, { artifactId: "art_writer", n: 1, report, runId: "rrn-9999999999999991", title: "Writer order" });
  await db.execute({ sql: "UPDATE reports SET artifact_id = ? WHERE id = ?", args: ["art_writer", report.id] });
  // Strip the version anchor the harness wrote, so the writer's own order is what is observed.
  const doc = JSON.parse(readFileSync(trustPath(), "utf8"));
  assert.deepEqual(doc.report_artifacts.art_writer.ranges, [[1, 1]]);
  const row = await store.getArtifact(db, "art_writer");
  const reportRow = { ...report, artifact_id: row.id };

  const seen = [];
  const n = await writeRunVersion(db, { artifacts: fakeRuntime(db, "art_writer", { seen }) }, {
    report: reportRow, run: { id: "rrn-writer-order1", trigger: "manual" }, source: { markdown: "# written" },
  });
  assert.equal(n, 2);
  assert.deepEqual(seen, [{ listed: true, version: false }],
    "inside the batch: the artifact is anchored, the version is NOT (it is recorded after the commit)");
  assert.equal(reportAnchorOf("art_writer").versions(2), true, "and after the commit the version is anchored");
  const mapped = (await db.execute({ sql: "SELECT report_id FROM report_versions WHERE artifact_id = ? AND n = 2", args: ["art_writer"] })).rows;
  assert.equal(mapped.length, 1, "the map row committed with the batch");

  // A batch that fails records NO version — the anchor stays (an anchor never hurts; once a report's,
  // always a report's), and the reader judges the artifact by the rows that are there.
  await assert.rejects(
    writeRunVersion(db, { artifacts: fakeRuntime(db, "art_writer", { fail: true }) }, {
      report: reportRow, run: { id: "rrn-writer-order2", trigger: "manual" }, source: { markdown: "# never written" },
    }),
    (e) => e.code === "store_failed",
  );
  assert.equal(reportAnchorOf("art_writer").listed, true, "the artifact is still anchored");
  assert.equal((await db.execute({ sql: "SELECT 1 FROM report_versions WHERE artifact_id = ? AND n = 3", args: ["art_writer"] })).rows.length, 0);
});

/* -------------------------------------------------------------- pre-era: today's rule stands */

test("a pre-era home keeps the DB rule (the anchor is not consulted)", async () => {
  newHome({ eraState: "pre-era" });
  const db = await freshDb();
  const report = await newReport(db, "Pre-era report");
  await reportVersion(db, { artifactId: "art_pre", n: 1, report, runId: "rrn-aaaaaaaaaaaaaaa1", title: "Pre-era report" });
  // The anchor names it, but this home predates the record: the DB answers, exactly as before.
  await db.execute({ sql: "DELETE FROM report_versions WHERE artifact_id = ?", args: ["art_pre"] });
  await db.execute({ sql: "UPDATE reports SET artifact_id = NULL" });
  assert.equal(await botRead(db, "art_pre"), null, "pre-era: the DB rule, unchanged (rows are gone, so nothing refuses)");
});

test("a process with no host record falls back to its own rule (never \"damage\")", async () => {
  newHome();
  const db = await freshDb();
  const report = await newReport(db, "No host half");
  await reportVersion(db, { artifactId: "art_nohost", n: 1, report, runId: "rrn-bbbbbbbbbbbbbbb1", title: "No host half" });
  const seam = await import("../servers/shared/artifact-trust-seam.js");
  seam.clearArtifactTrust();
  try {
    assert.deepEqual(reportAnchorOf("art_nohost"), { fault: "uninstalled" });
    assert.equal(await botRead(db, "art_nohost"), null,
      "the rows are intact, so the row-driven judgement stands: nothing is invented about a host it does not hold");
  } finally {
    record.installArtifactTrustRecord();
    assert.equal(reportAnchorOf("art_nohost").listed, true, "the record is installed again for the rest of this file");
  }
});

/* ------------------------------------------------- lane B MED A: the copy runs ONCE, and it is CAPPED */

test("after the conversion a bot's fake report_versions rows are never anchored: the next boot copies nothing", async () => {
  newHome();
  const db = await freshDb();
  const report = await newReport(db, "Real report");
  await reportVersion(db, {
    artifactId: "art_real_anchor", n: 1, report, runId: "rrn-e00000000000001", title: "Real report",
  });
  const before = readFileSync(trustPath(), "utf8");

  // What a contained bot can write: five artifacts no report run ever wrote, each with a mapping row and a
  // claim. It cannot touch the record (the 0700 secrets dir is never bound), so it waits for a boot to pick
  // them up — which, before this fix, the next boot of a converted home did.
  for (let i = 0; i < 5; i += 1) {
    const fake = await newReport(db, `Fake ${i}`);
    await db.execute({
      sql: `INSERT INTO report_versions (artifact_id, n, report_id, run_id, "trigger", allowed_links_json, created_at)
            VALUES (?, 1, ?, ?, 'manual', '[]', ?)`,
      args: [`art_fake_${i}`, fake.id, `rrn-fake000000000${i}`, T0],
    });
    await db.execute({ sql: "UPDATE reports SET artifact_id = ? WHERE id = ?", args: [`art_fake_${i}`, fake.id] });
  }

  forgetArtifactTrustEraCache();
  const boot = await era.runArtifactTrustEraBoot({ db, log: silent });
  assert.equal(boot.state, "converted", "the boot is a normal converted boot");
  assert.equal(boot.reports, undefined, "and it copies nothing at all");
  assert.equal(readFileSync(trustPath(), "utf8"), before, "the record is byte-identical");
  for (let i = 0; i < 5; i += 1) {
    assert.equal(reportAnchorOf(`art_fake_${i}`).listed, false, `art_fake_${i} was never anchored`);
  }
  assert.equal(reportAnchorOf("art_real_anchor").listed, true, "the real artifact keeps the anchor it already had");
});

/** One `report_versions` row per artifact, in the order the copy reads them (rowid order). */
async function mappingRow(db, artifactId, reportId, n = 1) {
  await db.execute({
    sql: `INSERT INTO report_versions (artifact_id, n, report_id, run_id, "trigger", allowed_links_json, created_at)
          VALUES (?, ?, ?, ?, 'manual', '[]', ?)`,
    args: [artifactId, n, reportId, `rrn-${artifactId}`.slice(0, 20), T0],
  });
}

test("the conversion copy is capped: it anchors exactly the cap, logs ONE line, and still reaches \"converted\"", async () => {
  newHome({ eraState: null, emptyRecord: false });
  const db = await freshDb();
  const report = await newReport(db, "Cap report");
  const caps = era.REPORT_ANCHOR_COPY_CAPS;
  assert.deepEqual({ ...caps }, { artifacts: 2000, versions: 200, reportIds: 50 }, "the caps the brief states");

  // The FIRST artifact the copy sees gets a flooded history: more versions than the cap, and more report ids
  // (the `reports.artifact_id` claims) than the cap.
  for (let i = 0; i < caps.reportIds + 10; i += 1) {
    const extra = await newReport(db, `Cap claim ${i}`);
    await db.execute({ sql: "UPDATE reports SET artifact_id = ? WHERE id = ?", args: ["art_cap_hot", extra.id] });
  }
  for (let n = 1; n <= caps.versions + 50; n += 1) await mappingRow(db, "art_cap_hot", report.id, n);
  // ...and then more artifacts than the cap of them (the hot one plus one fill past the cap).
  for (let i = 0; i < caps.artifacts; i += 1) await mappingRow(db, `art_fill_${i}`, report.id);

  const lines = [];
  const boot = await era.runArtifactTrustEraBoot({
    db, log: { log: (m) => lines.push(m), warn: () => {}, error: () => {} },
  });
  assert.equal(boot.state, "converted", "the caps never cost the conversion");
  const doc = JSON.parse(readFileSync(trustPath(), "utf8"));
  const anchored = Object.keys(doc.report_artifacts);
  assert.equal(anchored.length, caps.artifacts, "exactly the cap of artifacts is anchored (the hot one included)");
  assert.ok(anchored.includes("art_cap_hot"), "the first artifact seen is anchored");
  assert.equal(anchored.includes(`art_fill_${caps.artifacts - 2}`), true, "so is the last fill inside the cap");
  assert.equal(anchored.includes(`art_fill_${caps.artifacts - 1}`), false, "and nothing past it");
  assert.deepEqual(doc.report_artifacts.art_cap_hot.ranges, [[1, caps.versions]], "versions stop at the cap");
  assert.equal(doc.report_artifacts.art_cap_hot.report_ids.length, caps.reportIds, "report ids stop at the cap");
  const capLines = lines.filter((m) => m.includes("stopped at its caps"));
  assert.equal(capLines.length, 1, "ONE operator line about the caps");
  for (const id of ["art_cap_hot", "art_fill_0"]) {
    assert.equal(capLines[0].includes(id), false, "the line names counts only, never an artifact id");
  }
  // 1 artifact past the artifact cap, 50 versions past the per-artifact cap, and 11 report ids (the
  // version rows' own report plus the 10 claims past the cap of 50).
  assert.match(capLines[0], /1 artifact row\(s\), 50 version\(s\) and 11 report id\(s\) were not copied/,
    "and it says how much was left out");
});

/* ---------------------------------- lane B MED A: a record FAULT is DAMAGED for every artifact */

/** Make one report artifact UNANCHORED and EVIDENCE-FREE, exactly as deleting the rows leaves it. */
async function stripAnchorAndEvidence(db, artifactId) {
  const doc = JSON.parse(readFileSync(trustPath(), "utf8"));
  delete doc.report_artifacts[artifactId];
  writeFileSync(trustPath(), JSON.stringify(doc), { mode: 0o600 });
  chmodSync(trustPath(), 0o600);
  await db.execute({ sql: "DELETE FROM report_versions WHERE artifact_id = ?", args: [artifactId] });
  await db.execute({ sql: "UPDATE reports SET artifact_id = NULL" });
}

test("post-era a record FAULT reads DAMAGED for EVERY artifact: an unanchored, evidence-free one included", async () => {
  const cases = [
    {
      label: "an unsafe (not-private) record file",
      breakRecord: () => chmodSync(trustPath(), 0o644),
      keepAnchor: false,
    },
    {
      label: "an over-cap record file",
      breakRecord: () => writeFileSync(trustPath(), JSON.stringify({ v: 1, pad: "x".repeat(record.ARTIFACT_TRUST_MAX_BYTES + 16) }), { mode: 0o600 }),
      keepAnchor: false,
    },
    {
      label: "a broken MAC on the artifact's own anchor",
      breakRecord: (artifactId) => {
        const doc = JSON.parse(readFileSync(trustPath(), "utf8"));
        const mac = doc.report_artifacts[artifactId].mac;
        doc.report_artifacts[artifactId].mac = `h1.${mac.split(".")[1]}.${"0".repeat(64)}`;
        writeFileSync(trustPath(), JSON.stringify(doc), { mode: 0o600 });
        chmodSync(trustPath(), 0o600);
      },
      keepAnchor: true,
    },
  ];
  let i = 0;
  for (const c of cases) {
    i += 1;
    newHome();
    const db = await freshDb();
    const artifactId = `art_fault_${i}`;
    const runId = `rrn-fa17fa17fa17fa1${i}`;
    await publishedReportArtifact(db, artifactId, runId, `Fault ${i}`);
    // The attack: the mapping rows go and the claim is nulled. With a listed anchor that is damage anyway;
    // the point of rev 4 is the artifact that is NOT listed any more.
    if (!c.keepAnchor) await stripAnchorAndEvidence(db, artifactId);
    else {
      await db.execute({ sql: "DELETE FROM report_versions WHERE artifact_id = ?", args: [artifactId] });
      await db.execute({ sql: "UPDATE reports SET artifact_id = NULL" });
    }
    c.breakRecord(artifactId);
    forgetArtifactTrustEraCache();
    const anchor = await reportArtifactAnchor(db, artifactId);
    assert.equal(anchor.decision, "damaged", `${c.label}: a fault is damage, never "ordinary"`);
    assert.match(anchor.reason, /^record_/, `${c.label}: and it says the record is why`);
    await assertWithheldEverywhere(db, artifactId, c.label);
    // The OWNER's own read keeps today's rule: their artifact is not locked away from them.
    assert.equal(await artifactPrivateLayerRefusal(db, artifactId), null, `${c.label}: the owner's read is unchanged`);
  }

  // ...and a pre-era home keeps the OLD rule for the same shape: crow.db decides, so nothing refuses.
  newHome({ eraState: "pre-era" });
  const db = await freshDb();
  const report = await newReport(db, "Pre-era fault");
  await reportVersion(db, { artifactId: "art_pre_fault", n: 1, report, runId: "rrn-fa17fa17fa17fa20", title: "Pre-era fault" });
  const publication = await publish(db, "art_pre_fault", "Pre-era fault");
  assert.equal(publication.version, 1);
  await stripAnchorAndEvidence(db, "art_pre_fault");
  writeFileSync(trustPath(), JSON.stringify({ v: 1, pad: "x".repeat(record.ARTIFACT_TRUST_MAX_BYTES + 16) }), { mode: 0o600 });
  chmodSync(trustPath(), 0o600);
  forgetArtifactTrustEraCache();
  assert.equal(await botRead(db, "art_pre_fault"), null, "pre-era: the DB rule, unchanged");
  assert.equal((await store.getPublication(db, "art_pre_fault")).version, 1, "and the publication still shows its version");
  assert.equal(await artifactPrivateLayerRefusal(db, "art_pre_fault"), null, "and the owner reads it as always");
});

/* ------------------------------------------- lane B MED B: a failed anchor write fails the run */

/** A runtime whose version batch must never be reached (it throws its own distinct error if it is). */
function unreachableRuntime(db, artifactId) {
  const base = fakeRuntime(db, artifactId);
  return { ...base, store: { ...base.store, async addVersion() { throw Object.assign(new Error("the version batch must not be reached"), { code: "batch_reached" }); } } };
}

test("a host anchor that cannot be written FAILS THE RUN: no version, no report_versions row", async () => {
  newHome();
  const db = await freshDb();
  const report = await newReport(db, "Anchor failure");
  await reportVersion(db, { artifactId: "art_anchor_fail", n: 1, report, runId: "rrn-5000000000000001", title: "Anchor failure" });
  const row = await store.getArtifact(db, "art_anchor_fail");
  const input = {
    report: { ...report, artifact_id: row.id },
    run: { id: "rrn-anchor-fail01", trigger: "manual" },
    source: { markdown: "# never written" },
  };

  // (a) the record file is GONE post-era: the anchor write is refused (`allowCreate: false`), so the run fails
  // before its version batch and writes neither a version nor a `report_versions` row.
  unlinkSync(trustPath());
  forgetArtifactTrustEraCache();
  await assert.rejects(
    writeRunVersion(db, { artifacts: unreachableRuntime(db, "art_anchor_fail") }, input),
    (e) => e.code === "seal_failed",
    "a missing record fails the run (the internal code, never owner wording)",
  );
  assert.equal((await db.execute({ sql: "SELECT 1 FROM artifact_versions WHERE artifact_id = ? AND n = 2", args: ["art_anchor_fail"] })).rows.length, 0,
    "no version is written");
  assert.equal((await db.execute({ sql: "SELECT 1 FROM report_versions WHERE artifact_id = ? AND n = 2", args: ["art_anchor_fail"] })).rows.length, 0,
    "and no map row");
  assert.equal(existsSync(trustPath()), false, "and the refused write never created the record");

  // (b) a record at its cap is the same refusal ("record full").
  newHome();
  writeFileSync(trustPath(), JSON.stringify({ v: 1, pad: "x".repeat(record.ARTIFACT_TRUST_MAX_BYTES + 16) }), { mode: 0o600 });
  chmodSync(trustPath(), 0o600);
  await assert.rejects(
    writeRunVersion(db, { artifacts: unreachableRuntime(db, "art_anchor_fail") }, input),
    (e) => e.code === "seal_failed",
  );
  assert.equal((await db.execute({ sql: "SELECT 1 FROM report_versions WHERE artifact_id = ? AND n = 2", args: ["art_anchor_fail"] })).rows.length, 0);

  // (c) a process with no record installed is NOT this rule's: it cannot anchor anything, and the run goes
  // ahead exactly as it did before this release (the rows decide).
  newHome();
  const seam = await import("../servers/shared/artifact-trust-seam.js");
  seam.clearArtifactTrust();
  try {
    assert.equal(await writeRunVersion(db, { artifacts: fakeRuntime(db, "art_anchor_fail") }, {
      ...input, run: { id: "rrn-anchor-fail02", trigger: "manual" },
    }), 2, "with no record install the version is written as before");
  } finally {
    record.installArtifactTrustRecord();
  }
});

test("post-era a report-anchor write never CREATES the record; only the conversion step may", async () => {
  newHome();
  unlinkSync(trustPath());
  assert.equal(record.recordReportArtifact("art_nocreate", "rpt-1111111111111111"), false, "the artifact anchor is refused");
  assert.equal(record.recordReportVersion("art_nocreate", "rpt-1111111111111111", 1), false, "and so is a version");
  assert.equal(existsSync(trustPath()), false, "post-era the file is never started over (cross-review L1)");

  // The conversion step is the ONE caller allowed to create it: it runs before the marker says "converted".
  newHome({ eraState: "converting", emptyRecord: false });
  assert.equal(existsSync(trustPath()), false);
  const res = record.recordReportEntries({ anchors: [{ artifactId: "art_nocreate", reportId: "rpt-1111111111111111" }] }, { allowCreate: true });
  assert.equal(res.error, undefined, "the conversion step may create it");
  assert.equal(existsSync(trustPath()), true);
  assert.equal(reportAnchorOf("art_nocreate").listed, true, "and the anchor is in it");
});