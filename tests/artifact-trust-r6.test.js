/**
 * Lane B hole 1, rev 6: the version's SOURCE is bound to the proof, and a conversion is never re-run.
 *
 * TWO HOLES THIS FILE PINS.
 *
 *   THE SOURCE. `servers/shared/history/api.js` restores a version by REPLAYING its `source_json`
 *   through the artifacts store, which writes a NEW current version. The trust record bound the
 *   content hash and the file-manifest digest, so a bot could rewrite the `source_json` of a
 *   recorded-clean version and the owner's own restore would turn the bot's text into a clean,
 *   owner-made version. Now the entry binds `source_sha256` (sha256 of the stored text, or of "" when
 *   the column is NULL) and every reader compares it: a rewritten source reads tainted, the restore
 *   refuses, the panel/viewer/card approve posts the digest the page showed, and an approve that
 *   gives no source digest at all (or a mismatched one) is the existing `stale` — nothing new is
 *   recorded clean.
 *
 *   THE CONVERSION. The pre-listen converter writes the era marker "converting" BEFORE its first
 *   version/title entry, so a boot that dies after that point never converts again: the retry only
 *   finishes the session/round copies and writes "converted". "failed" is written only when no entry
 *   write was attempted, so retrying such a boot still converts normally.
 *
 * Every home here is its own CROW_HOME (the record lives in `<home>/secrets`), exactly as
 * artifact-trust-record.test.js does it: this file's homes decide by the record, never by the columns.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import http from "node:http";
import express from "express";
import { createDbClient } from "../servers/db.js";
import { markdownBlocks } from "../servers/blog/renderer.js";
import { initArtifactsTables } from "../bundles/artifacts/server/init-tables.js";
import { createLocalBlobStore } from "../bundles/artifacts/server/blob-store.js";
import * as runtime from "../servers/gateway/artifact-origin/runtime.js";
import * as policy from "../servers/gateway/artifact-origin/policy.js";
import { csrfMiddleware } from "../servers/gateway/dashboard/shared/csrf.js";
import { csrfTokenFor } from "./helpers/csrf-token.mjs";
import artifactsRouter from "../bundles/artifacts/panel/routes.js";

const saved = { CROW_HOME: process.env.CROW_HOME, CROW_DATA_DIR: process.env.CROW_DATA_DIR };
const s = { homes: [] };
const silent = { log() {}, error() {}, warn() {} };
const OWNER = { kind: "owner" };
/** The CSRF token the router's middleware expects. Computed AFTER a home is set (the token is HMAC'd
 *  under `<CROW_HOME>/secrets/csrf.key`), so it is a function, not a constant. */
const csrf = () => csrfTokenFor("good");

let store, trust, record, era, api, seam;

/** A fresh CROW_HOME with its own crow.db. `era`: "converted" (records the marker + an empty ledger,
 *  what a gateway boot leaves behind), null (nothing: the pre-boot state) or another state string. */
async function newHome(label, { era: eraState = "converted" } = {}) {
  const home = mkdtempSync(join(tmpdir(), `artifact-trust-r6-${label}-`));
  s.homes.push(home);
  process.env.CROW_HOME = home;
  process.env.CROW_DATA_DIR = join(home, "data");
  mkdirSync(join(home, "data"), { recursive: true });
  if (eraState) {
    mkdirSync(join(home, "secrets"), { recursive: true, mode: 0o700 });
    writeFileSync(join(home, "secrets", "artifact-trust-era.json"),
      JSON.stringify({ v: 1, state: eraState, at: new Date().toISOString() }) + "\n", { mode: 0o600 });
    if (eraState === "converted") {
      writeFileSync(join(home, "secrets", "artifact-trust.json"),
        JSON.stringify({ v: 1, versions: {}, titles: {}, sessions: {} }) + "\n", { mode: 0o600 });
    }
  }
  const db = createDbClient(join(home, "crow.db"));
  await initArtifactsTables(db);
  trust.forgetArtifactTrustEraCache();
  return { home, db, blobs: createLocalBlobStore(join(home, "blobs")) };
}

const useMain = () => {
  process.env.CROW_HOME = s.main.home;
  process.env.CROW_DATA_DIR = join(s.main.home, "data");
};
const trustFile = () => join(process.env.CROW_HOME, "secrets", "artifact-trust.json");
const eraFile = () => join(process.env.CROW_HOME, "secrets", "artifact-trust-era.json");
const trustDoc = () => JSON.parse(readFileSync(trustFile(), "utf8"));
const eraState = () => JSON.parse(readFileSync(eraFile(), "utf8")).state;
const deps = { markdownBlocks };

before(async () => {
  // Importing the record module INSTALLS it into the import-free seam — what the gateway's pre-listen
  // boot does. A process that never imports it proves nothing (every version reads tainted).
  record = await import("../servers/shared/artifact-trust-record.js");
  trust = await import("../servers/shared/artifact-trust.js");
  store = await import("../bundles/artifacts/server/store.js");
  era = await import("../servers/gateway/boot/artifact-trust-era.js");
  api = await import("../servers/shared/history/api.js");
  seam = await import("../servers/shared/artifact-trust-seam.js");

  s.main = await newHome("main");
  useMain();
  runtime._resetForTest();
  runtime._setInfoForTest({ baseUrl: "https://artifacts.example.ts.net", port: 0, configured: true });
  const dashboardAuth = (req, res, next) => (/crow_session=good/.test(req.headers.cookie || "") ? next() : res.status(401).json({ error: "login" }));
  const app = express();
  app.use(artifactsRouter(dashboardAuth, {
    db: s.main.db, blobs: s.main.blobs, runtime, policy, csrf: csrfMiddleware, renderDeps: deps,
    engine: { async list() { return []; }, async spawn() { return { sessionId: "s1", threadId: "perchlive-r6" }; }, async message() {} },
    loadBotDef: async () => ({ tools: { crow_mcp: ["artifacts/artifact_update"] } }),
    createBoardCard: null,
    emitExternal: async () => ({ delivered: true }),
    notify: async () => {},
  }));
  s.http = app.listen(0, "127.0.0.1");
  await new Promise((r) => s.http.once("listening", r));
  s.port = s.http.address().port;
  s.host = `127.0.0.1:${s.port}`;
});

after(async () => {
  if (s.http) {
    s.http.closeAllConnections?.();
    await new Promise((r) => s.http.close(r));
  }
  runtime._resetForTest();
  for (const home of s.homes) rmSync(home, { recursive: true, force: true });
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
});

function req(method, path, { body } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const headers = { "content-type": "application/json", cookie: "crow_session=good", "x-crow-csrf": csrf(), origin: `http://${s.host}` };
    const r = http.request({ host: "127.0.0.1", port: s.port, path, method, headers }, (res) => {
      let b = ""; res.on("data", (d) => (b += d));
      res.on("end", () => { let j = null; try { j = JSON.parse(b); } catch { /* not json */ } resolve({ status: res.statusCode, body: j }); });
    });
    r.on("error", reject); if (data !== null) r.write(data); r.end();
  });
}

/** A page artifact made by the OWNER in the main home: v1 is recorded clean in a converted home. */
async function cleanArtifact(title, source = { html: `<p>${title}</p>` }) {
  useMain();
  const a = await store.createArtifact(s.main.db, s.main.blobs, { title, type: "page", source, actor: OWNER }, deps);
  return a.id;
}

const version1 = (id) => store.getVersion(s.main.db, id, 1);
/** A DIRECT store call with NO binding at all: the legacy path the owner's own tooling uses. */
const storeApproved = (id, n = 1) => store.approveVersion(s.main.db, { artifactId: id, n, actor: OWNER });
const shownOf = async (id, n = 1) => (await req("GET", `/api/artifacts/${id}`)).body.versions.find((x) => Number(x.n) === Number(n));

// ── 1. the source is bound: a rewritten source_json reads tainted and cannot be replayed ──────────

test("a bot that rewrites a recorded-clean version's source_json reads TAINTED, and History will not replay it", async () => {
  const id = await cleanArtifact("Source bound");
  const clean = await version1(id);
  assert.equal(trust.isTainted(clean), false, "an owner create is recorded clean (source included)");

  // The record itself carries the digest of the stored source text.
  const entry = trustDoc().versions[`${id}#1`];
  assert.ok(entry, "one entry for the clean version");
  assert.equal(entry.source_sha256, trust.sourceDigest(clean.source_json), "the entry binds the stored source's digest");
  assert.equal(entry.source_sha256.length, 64);
  assert.equal(record.isVersionClean(id, 1, clean.content_hash, trust.filesDigest(clean.files_json), trust.sourceDigest(clean.source_json)), true,
    "the identity INCLUDING the source is what the record proves");

  // A positive control first: the CLEAN version restores (a new, clean version made by the owner).
  const okRestore = await api.restoreVersion(s.main.db, { itemType: "artifact", itemId: id, versionId: 1, artifacts: { store, blobs: s.main.blobs, renderDeps: deps } }, { authorKind: "owner" });
  assert.equal(okRestore.newVersionId, 2, "the clean version replays into a new version");
  assert.equal(trust.isTainted(await store.getVersion(s.main.db, id, 2)), false, "and that new version is proven clean, source included");
  const recorded = Object.keys(trustDoc().versions).sort();

  // THE FORGERY: the bot rewrites version 1's source in place — same hash, same manifest, new text.
  const forgedSource = JSON.stringify({ html: "<p>text the owner never wrote</p>" });
  await s.main.db.execute({ sql: "UPDATE artifact_versions SET source_json=? WHERE artifact_id=? AND n=1", args: [forgedSource, id] });
  const forged = await version1(id);
  assert.equal(forged.content_hash, clean.content_hash, "the hash and manifest did not move");
  assert.equal(trust.isTainted(forged), true, "the record no longer proves this version: its source moved");
  assert.equal(record.isVersionClean(id, 1, forged.content_hash, trust.filesDigest(forged.files_json), trust.sourceDigest(forgedSource)), false,
    "and the new source digest is not the one recorded");
  assert.notEqual(trustDoc().versions[`${id}#1`].source_sha256, trust.sourceDigest(forgedSource), "the record still holds the OLD source's digest");

  // History refuses to replay it, with the existing refusal (nothing written, nothing recorded).
  await assert.rejects(
    api.restoreVersion(s.main.db, { itemType: "artifact", itemId: id, versionId: 1, artifacts: { store, blobs: s.main.blobs, renderDeps: deps } }, { authorKind: "owner" }),
    (e) => e.code === "untrusted",
  );
  assert.equal(await store.getVersion(s.main.db, id, 3), null, "no new version was written");
  assert.deepEqual(Object.keys(trustDoc().versions).sort(), recorded, "and nothing new was recorded clean");
  assert.equal(await store.newestApprovedVersion(s.main.db, id), 2, "the last proven version is the one served");

  // The history LIST shows it as untrusted too, so a caller can refuse before asking to restore.
  const listed = await api.listVersions(s.main.db, { itemType: "artifact", itemId: id });
  assert.equal(listed.find((v) => v.id === 1).untrusted, true, "the rewritten version is listed as untrusted");
  assert.equal(listed.find((v) => v.id === 2).untrusted, false);
});

test("an entry with no source_sha256 (an older record) proves nothing: the version reads tainted", async () => {
  // Pin the shape rule directly: the record drops an entry it could not have written in this release,
  // so a hand-edited/older entry can never stand in for a source proof.
  const id = await cleanArtifact("Old entry shape");
  assert.ok(trustDoc().versions[`${id}#1`], "the clean save was recorded");
  const kept = { ...trustDoc().versions[`${id}#1`] };
  const lowered = trustDoc();
  delete lowered.versions[`${id}#1`].source_sha256;
  writeFileSync(trustFile(), JSON.stringify(lowered), { mode: 0o600 });
  const row = await version1(id);
  try {
    assert.equal(record.isVersionClean(id, 1, row.content_hash, trust.filesDigest(row.files_json)), false,
      "an entry without the source digest is dropped, so nothing is proven");
    assert.equal(record.isVersionClean(id, 1, row.content_hash, trust.filesDigest(row.files_json), trust.sourceDigest(row.source_json)), false,
      "not even when the caller offers the right source: there is no entry left to match");
    assert.equal(trust.isTainted(row), true, "so the version reads tainted");
  } finally {
    const restored = trustDoc();
    restored.versions[`${id}#1`] = kept;
    writeFileSync(trustFile(), JSON.stringify(restored), { mode: 0o600 });
  }
  assert.equal(trust.isTainted(row), false, "the restored entry proves it again");
});

// ── 2. the owner's Approve binds the source the page showed ───────────────────────────────────────

test("the versions payload hands the panel, viewer and card a source_sha256 (never the source text)", async () => {
  const id = await cleanArtifact("Payload source");
  const v = await shownOf(id);
  assert.ok(v && typeof v.source_sha256 === "string" && v.source_sha256.length === 64, "the payload carries the source digest");
  assert.equal(v.source_sha256, trust.sourceDigest((await version1(id)).source_json), "the digest of the row's own source");
  assert.equal("source_json" in v, false, "the source text itself does not travel to the client");
  // The panel and the viewer post it with every approve.
  for (const rel of ["bundles/artifacts/panel/static/panel-client.js", "bundles/artifacts/panel/static/viewer-client.js"]) {
    const src = readFileSync(join(import.meta.dirname, "..", rel), "utf8");
    assert.match(src, /sourceSha256:\s*(shown|v)\.source_sha256/, `${rel} posts the source digest with its approve`);
  }
  // The perch-hub card keeps the three hashes its own pins require, and now REDRAWS when the source moves.
  const card = readFileSync(join(import.meta.dirname, "..", "servers/gateway/dashboard/perch-hub/artifact-card.js"), "utf8");
  assert.match(card, /cur\?String\(cur\.source_sha256\|\|''\):''/, "the drawn version's source digest is part of the card's redraw key");
});

test("Approve with the shown sourceSha256 proves the version; an absent, non-string or mismatched one is the existing stale refusal", async () => {
  // (a) the exact digest the page showed: approved, and the record binds the live source.
  const ok = await cleanArtifact("Approve source", { html: "<p>approve me</p>" });
  // Taint the row the way a bot's save leaves it (the columns say untrusted, nothing cleared).
  await s.main.db.execute({ sql: "UPDATE artifact_versions SET untrusted_input=1, trust_cleared_at=NULL WHERE artifact_id=? AND n=1", args: [ok] });
  const shown = await shownOf(ok);
  assert.equal(trust.isTainted(await version1(ok)), true, "a tainted save reads tainted");
  const good = await req("POST", `/api/artifacts/${ok}/versions/1/approve`, { body: { contentHash: shown.content_hash, filesSha256: shown.files_sha256, sourceSha256: shown.source_sha256 } });
  assert.equal(good.status, 200);
  assert.deepEqual(good.body, { approved: true });
  assert.equal(trust.isTainted(await version1(ok)), false, "the approval is the proof");
  const entry = trustDoc().versions[`${ok}#1`];
  assert.equal(entry.source_sha256, shown.source_sha256, "and it binds exactly the source the page showed");

  // (b) a source digest that is not the live row's: the SAME stale refusal, nothing recorded.
  const staleArt = await cleanArtifact("Approve stale source", { html: "<p>stale</p>" });
  await s.main.db.execute({ sql: "UPDATE artifact_versions SET untrusted_input=1, trust_cleared_at=NULL WHERE artifact_id=? AND n=1", args: [staleArt] });
  const staleShown = await shownOf(staleArt);
  const stale = { error: "stale", message: "the bot changed meanwhile; reload and try again" };
  const bad = await req("POST", `/api/artifacts/${staleArt}/versions/1/approve`, { body: { contentHash: staleShown.content_hash, filesSha256: staleShown.files_sha256, sourceSha256: "0".repeat(64) } });
  assert.equal(bad.status, 409);
  assert.deepEqual(bad.body, stale);
  // A present-but-not-a-string source digest is a half binding: the same refusal.
  const half = await req("POST", `/api/artifacts/${staleArt}/versions/1/approve`, { body: { contentHash: staleShown.content_hash, filesSha256: staleShown.files_sha256, sourceSha256: 42 } });
  assert.equal(half.status, 409);
  assert.deepEqual(half.body, stale);
  assert.equal(trustDoc().versions[`${staleArt}#1`].cleared_by, "save", "nothing was APPROVED: the entry is still the original save");
  assert.equal(trust.isTainted(await version1(staleArt)), true);

  // (c) THE FORGERY the binding exists for: the bot rewrites the source AFTER the page loaded, so the
  // page's digest no longer matches the row — refused stale, and the rewritten source is never blessed.
  await s.main.db.execute({ sql: "UPDATE artifact_versions SET source_json=? WHERE artifact_id=? AND n=1", args: [JSON.stringify({ html: "<p>swapped</p>" }), staleArt] });
  const swapped = await req("POST", `/api/artifacts/${staleArt}/versions/1/approve`, { body: { contentHash: staleShown.content_hash, filesSha256: staleShown.files_sha256, sourceSha256: staleShown.source_sha256 } });
  assert.equal(swapped.status, 409, "the source moved after the page loaded");
  assert.deepEqual(swapped.body, stale);
  assert.equal(trustDoc().versions[`${staleArt}#1`].cleared_by, "save", "still nothing was approved");
  assert.equal(trust.isTainted(await version1(staleArt)), true);

  // (d) Rev 7: AN APPROVE MUST BIND THE SOURCE. A request that posts the content hash and the manifest
  // digest but NO source digest (or a non-string one) is an incomplete binding: the SAME stale refusal,
  // and nothing is recorded — not the version, not the title.
  const noSource = await cleanArtifact("Approve no source digest", { html: "<p>bare</p>" });
  await s.main.db.execute({ sql: "UPDATE artifact_versions SET untrusted_input=1, trust_cleared_at=NULL WHERE artifact_id=? AND n=1", args: [noSource] });
  const bare = await shownOf(noSource);
  const noSourceApprove = await req("POST", `/api/artifacts/${noSource}/versions/1/approve`, { body: { contentHash: bare.content_hash, filesSha256: bare.files_sha256 } });
  assert.equal(noSourceApprove.status, 409, "no source digest: an incomplete binding");
  assert.deepEqual(noSourceApprove.body, stale);
  assert.equal(trustDoc().versions[`${noSource}#1`].cleared_by, "save", "nothing was approved: the entry is still the save");
  assert.equal(trust.isTainted(await version1(noSource)), true, "the version stays tainted");

  // And a half binding (a non-string source digest) is refused the same way, on the same artifact.
  const halfNoSource = await req("POST", `/api/artifacts/${noSource}/versions/1/approve`, { body: { contentHash: bare.content_hash, filesSha256: bare.files_sha256, sourceSha256: 42 } });
  assert.equal(halfNoSource.status, 409);
  assert.deepEqual(halfNoSource.body, stale);
  assert.equal(trustDoc().versions[`${noSource}#1`].cleared_by, "save", "still nothing approved");
  assert.equal(trust.isTainted(await version1(noSource)), true);

  // The direct store call with NO binding at all keeps its legacy path (the owner's own tooling): the
  // LIVE row's digest is what it records, so the proof still covers the source the row holds.
  assert.deepEqual(await storeApproved(noSource), { approved: true }, "a bare direct store call still approves");
  assert.equal(trustDoc().versions[`${noSource}#1`].source_sha256, trust.sourceDigest((await version1(noSource)).source_json),
    "the live source's digest is what was recorded");
  assert.equal(trust.isTainted(await version1(noSource)), false);
});

// ── 3. the era: a retry never re-converts ─────────────────────────────────────────────────────────

/** A db client whose `execute` throws when the statement matches `re` (a crash at a chosen step). */
function failingDb(db, re) {
  return {
    execute: async (q) => {
      if (re.test(String(q?.sql || ""))) throw new Error("simulated failure");
      return db.execute(q);
    },
  };
}

const FILES = JSON.stringify([{ path: "index.html", key: "d".repeat(64), contentType: "text/html", size: 3 }]);
const SRC = { html: "<p>row</p>" };

/** One artifact + version row, as a pre-record install's data looks (owner-made, columns clean). */
async function insertRow(db, id, { title = `Title ${id}`, untrusted = 0, cleared = null } = {}) {
  await db.execute({ sql: "INSERT INTO artifacts (id,title,type,current_version,title_tainted,received) VALUES (?,?,'page',1,0,0)", args: [id, title] });
  await db.execute({
    sql: `INSERT INTO artifact_versions (artifact_id,n,state,files_json,source_json,size,content_hash,made_by,untrusted_input,trust_cleared_at)
          VALUES (?,1,'current',?,?,1,?,'user',?,?)`,
    args: [id, FILES, JSON.stringify(SRC), "c".repeat(64), untrusted, cleared],
  });
}

test("the era marker says \"converting\" before the first entry write, and is a fail-closed state", () => {
  assert.ok(trust.ARTIFACT_TRUST_ERA_STATES.includes("converting"), "converting is a known state");
  const src = readFileSync(join(import.meta.dirname, "..", "servers/gateway/boot/artifact-trust-era.js"), "utf8");
  const mark = src.indexOf('writeEra("converting"');
  const firstEntry = src.indexOf("recordCleanEntries(");
  assert.ok(mark > 0 && firstEntry > 0, "the converter writes the marker and records entries");
  assert.ok(mark < firstEntry, "the marker is written BEFORE the first version/title entry");
});

test("absent → converting → converted; a crash after the marker leaves \"converting\" and the retry records nothing", async () => {
  const h = await newHome("era-crash", { era: null });
  try {
    await insertRow(h.db, "art_r6clean01");
    assert.equal(existsSync(eraFile()), false, "no marker yet: the pre-boot state");

    // THE CRASH: the entries are written, then the session-taint copy fails. The marker must say
    // "converting" (it was written before the entries), never "failed" and never "converted".
    const crashed = await era.runArtifactTrustEraBoot({ db: failingDb(h.db, /FROM artifact_session_taint/), log: silent });
    assert.equal(crashed.state, "converting");
    assert.equal(eraState(), "converting", "a failure after the first entry write leaves \"converting\"");
    assert.ok(trustDoc().versions["art_r6clean01#1"], "the entries it did write are there");
    assert.equal(trust.hostRecordDecides(), true, "converting is NOT pre-era: the record decides");

    // Between the boots a bot forges a row the columns call clean (owner-made, flag 0). A conversion
    // that ran again would bless it; the retry must not.
    await insertRow(h.db, "art_r6forged1", { title: "Forged while converting" });

    const resumed = await era.runArtifactTrustEraBoot({ db: h.db, log: silent });
    assert.equal(resumed.state, "converted", "the retry finishes the conversion");
    assert.equal(resumed.resumed, true);
    assert.equal(eraState(), "converted");
    assert.equal(resumed.recorded, undefined, "and records no entry at all");
    assert.equal(trustDoc().versions["art_r6forged1#1"], undefined, "the forged row was never recorded");
    assert.equal(trustDoc().titles.art_r6forged1, undefined, "nor its title");
    assert.ok(trustDoc().versions["art_r6clean01#1"], "the entry the crashed boot wrote survives");
    const forgedRow = (await h.db.execute({ sql: "SELECT * FROM artifact_versions WHERE artifact_id='art_r6forged1'", args: [] })).rows[0];
    assert.equal(trust.isTainted(forgedRow), true, "so the forged row reads tainted even though its columns say clean");
    assert.equal(record.isVersionClean("art_r6clean01", 1, "c".repeat(64), trust.filesDigest(FILES), trust.sourceDigest(JSON.stringify(SRC)), { crowHome: h.home }), true,
      "and the row the conversion did record is still proven, source included");
  } finally {
    try { h.db.close(); } catch { /* closed */ }
    useMain();
  }
});

test("a boot that failed BEFORE any entry write says \"failed\", and the next boot converts normally", async () => {
  const h = await newHome("era-failed", { era: null });
  try {
    await insertRow(h.db, "art_r6failed1");
    // The row read itself fails: no entry write was attempted, so "failed".
    const failed = await era.runArtifactTrustEraBoot({ db: failingDb(h.db, /FROM artifact_versions/), log: silent });
    assert.equal(failed.state, "failed");
    assert.equal(eraState(), "failed", "failed-before-writing is safe to retry");

    const retried = await era.runArtifactTrustEraBoot({ db: h.db, log: silent });
    assert.equal(retried.state, "converted", "a plain retry of that boot still converts");
    assert.ok(Number(retried.recorded) >= 1, "and it records the row (its version and its title)");
    assert.ok(trustDoc().versions["art_r6failed1#1"]);
    assert.equal(trustDoc().versions["art_r6failed1#1"].source_sha256, trust.sourceDigest(JSON.stringify(SRC)), "with the source bound");
  } finally {
    try { h.db.close(); } catch { /* closed */ }
    useMain();
  }
});

test("a converted home never re-converts and never re-records, and the seam carries the source digest", async () => {
  assert.equal(seam.artifactTrustInstalled(), true);
  const h = await newHome("era-once", { era: "converted" });
  try {
    await insertRow(h.db, "art_r6late0001");
    const res = await era.runArtifactTrustEraBoot({ db: h.db, log: silent });
    assert.equal(res.state, "converted");
    assert.equal(res.recorded, undefined, "an existing marker: nothing is converted a second time");
    assert.equal(trustDoc().versions["art_r6late0001#1"], undefined, "a later insert is never blessed by a boot");
    const row = (await h.db.execute({ sql: "SELECT * FROM artifact_versions WHERE artifact_id='art_r6late0001'", args: [] })).rows[0];
    assert.equal(trust.isTainted(row), true);
    // The seam's own signature carries it: a record call with no source digest writes nothing provable.
    seam.recordCleanVersion("art_r6seam001", 1, "a".repeat(64), "save", trust.filesDigest(FILES));
    assert.equal(trustDoc().versions["art_r6seam001#1"], undefined, "a version whose source cannot be bound is not recorded");
    assert.equal(seam.isVersionClean("art_r6seam001", 1, "a".repeat(64), trust.filesDigest(FILES), trust.sourceDigest(JSON.stringify(SRC))), false);
    assert.equal(seam.recordCleanVersion("art_r6seam001", 1, "a".repeat(64), "save", trust.filesDigest(FILES), trust.sourceDigest(JSON.stringify(SRC))), true);
    assert.equal(seam.isVersionClean("art_r6seam001", 1, "a".repeat(64), trust.filesDigest(FILES), trust.sourceDigest(JSON.stringify(SRC))), true);
    assert.equal(seam.isVersionClean("art_r6seam001", 1, "a".repeat(64), trust.filesDigest(FILES), trust.sourceDigest('{"html":"<p>other</p>"}')), false,
      "a different source is not this version");
  } finally {
    try { h.db.close(); } catch { /* closed */ }
    useMain();
  }
});