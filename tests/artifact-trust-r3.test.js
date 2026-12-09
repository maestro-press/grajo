/**
 * Lane B hole 1, review round 3 (rev 3b): the second review round for the artifact trust record.
 *
 * What this file pins, one test per finding:
 *   - the Approve ROUTE requires the version identity the page showed, and a v1 approval clears the
 *     title ONLY when it also carries the title digest that still matches (otherwise it stays tainted);
 *   - a chat with only a `session` ledger entry (D22) still receives trusted rounds (not locked) while
 *     its saves read tainted; an untrusted ROUND is written as its own kind and locks;
 *   - the Perch session summary reads the host ledger too, and a missing post-era ledger reads tainted;
 *   - a LISTED pair reads tainted even when its entry's MAC is bad;
 *   - the era converter records only OWNER-MADE or OWNER-APPROVED versions and OWNER-CREATED titles
 *     (a bot-made row that merely reads clean is not evidence: it reads tainted after the conversion);
 *   - a mismatched Approve binding (or no binding at all, or a binding missing any of its three
 *     digests) is refused as stale and records nothing;
 *   - the owner's real Approve buttons (the panel, the viewer, the perch-hub card) all post the binding,
 *     source digest included.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import http from "node:http";
import express from "express";
import { createDbClient } from "../servers/db.js";
import { markdownBlocks } from "../servers/blog/renderer.js";
import { csrfMiddleware } from "../servers/gateway/dashboard/shared/csrf.js";
import { csrfTokenFor } from "./helpers/csrf-token.mjs";
import * as runtime from "../servers/gateway/artifact-origin/runtime.js";
import * as policy from "../servers/gateway/artifact-origin/policy.js";
import { createLocalBlobStore } from "../bundles/artifacts/server/blob-store.js";
import { initArtifactsTables } from "../bundles/artifacts/server/init-tables.js";
import * as store from "../bundles/artifacts/server/store.js";
import * as trust from "../bundles/artifacts/server/trust.js";
import * as rounds from "../bundles/artifacts/server/rounds.js";
import * as comments from "../bundles/artifacts/server/comments.js";
import { filesDigest, isTitleTainted } from "../servers/shared/artifact-trust.js";
import * as record from "../servers/shared/artifact-trust-record.js";
import * as era from "../servers/gateway/boot/artifact-trust-era.js";
import * as sessionSummary from "../servers/gateway/perch/session-summary.js";
import artifactsRouter from "../bundles/artifacts/panel/routes.js";

const saved = { CROW_HOME: process.env.CROW_HOME, CROW_DATA_DIR: process.env.CROW_DATA_DIR };
const s = { homes: [] };
const OWNER = { kind: "session" };
const silent = { log() {}, error() {}, warn() {} };
let CSRF = "";

/** A fresh home with its own crow.db. `era` is "converted" (default), "none" (no marker at all). */
async function newHome(label, { era: eraState = "converted" } = {}) {
  const home = mkdtempSync(join(tmpdir(), `artifact-trust-r3-${label}-`));
  s.homes.push(home);
  process.env.CROW_HOME = home;
  process.env.CROW_DATA_DIR = join(home, "data");
  mkdirSync(join(home, "data"), { recursive: true });
  mkdirSync(join(home, "secrets"), { recursive: true, mode: 0o700 });
  if (eraState) {
    writeFileSync(join(home, "secrets", "artifact-trust-era.json"),
      JSON.stringify({ v: 1, state: eraState, at: new Date().toISOString() }) + "\n", { mode: 0o600 });
    if (eraState === "converted") {
      writeFileSync(join(home, "secrets", "artifact-trust.json"),
        JSON.stringify({ v: 1, versions: {}, titles: {}, sessions: {} }) + "\n", { mode: 0o600 });
    }
  }
  const db = createDbClient(join(home, "crow.db"));
  await initArtifactsTables(db);
  await db.execute({ sql: "CREATE TABLE IF NOT EXISTS bot_sessions (id INTEGER PRIMARY KEY AUTOINCREMENT, bot_id TEXT, gateway_type TEXT, gateway_thread_id TEXT, kind TEXT, status TEXT, narrowed_tools TEXT, card_id INTEGER)", args: [] });
  return { home, db, blobs: createLocalBlobStore(join(home, "blobs")) };
}

const useMain = () => {
  process.env.CROW_HOME = s.main.home;
  process.env.CROW_DATA_DIR = join(s.main.home, "data");
};
const trustFile = () => join(process.env.CROW_HOME, "secrets", "artifact-trust.json");
const trustDoc = () => JSON.parse(readFileSync(trustFile(), "utf8"));
const pairKey = (bot, thread) => `${bot}\u0000${thread}`;

before(async () => {
  s.main = await newHome("main");
  useMain();
  CSRF = csrfTokenFor("good");
  runtime._resetForTest();
  runtime._setInfoForTest({ baseUrl: "https://artifacts.example.ts.net", port: 0, configured: true });
  const engine = { async list() { return []; }, async spawn() { return { sessionId: "s1", threadId: "perchlive-r3" }; }, async message() {} };
  const dashboardAuth = (req, res, next) => (/crow_session=good/.test(req.headers.cookie || "") ? next() : res.status(401).json({ error: "login" }));
  const app = express();
  app.use(artifactsRouter(dashboardAuth, {
    db: s.main.db, blobs: s.main.blobs, runtime, policy, csrf: csrfMiddleware, renderDeps: { markdownBlocks }, engine,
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

function req(method, path, { body, cookie = "crow_session=good", csrf = CSRF, origin = `http://${s.host}` } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const headers = { "content-type": "application/json", ...(cookie ? { cookie } : {}), ...(csrf ? { "x-crow-csrf": csrf } : {}), ...(origin ? { origin } : {}) };
    const r = http.request({ host: "127.0.0.1", port: s.port, path, method, headers }, (res) => {
      let b = ""; res.on("data", (d) => (b += d));
      res.on("end", () => { let j = null; try { j = JSON.parse(b); } catch { /* not json */ } resolve({ status: res.statusCode, body: j }); });
    });
    r.on("error", reject); if (data !== null) r.write(data); r.end();
  });
}

async function taintedArtifact(title) {
  useMain();
  const a = await store.createArtifact(s.main.db, s.main.blobs, {
    title, type: "page", source: { html: `<p>${title}</p>` }, actor: OWNER, untrusted: true,
  }, {});
  return a.id;
}
const version1 = (id) => store.getVersion(s.main.db, id, 1);
const approvePath = (id, n = 1) => `/api/artifacts/${id}/versions/${n}/approve`;

// ── finding 1: the route requires the binding, the title needs its own digest ─────────────────

test("the Approve route refuses a missing or non-string contentHash / filesSha256 / sourceSha256 (the existing stale error)", async () => {
  const id = await taintedArtifact("Route binding");
  const v = (await req("GET", `/api/artifacts/${id}`)).body.versions.find((x) => Number(x.n) === 1);
  assert.ok(v && v.files_sha256 && v.source_sha256 && v.title_sha256, "the document hands the client every digest server-side");
  const stale = { error: "stale", message: "the bot changed meanwhile; reload and try again" };
  for (const body of [
    undefined, {}, { contentHash: v.content_hash }, { filesSha256: v.files_sha256 },
    // Rev 7: ALL THREE OR NONE — contentHash + filesSha256 with no source digest is an incomplete
    // binding, refused exactly like a missing hash.
    { contentHash: v.content_hash, filesSha256: v.files_sha256 },
    { contentHash: 42, filesSha256: v.files_sha256, sourceSha256: v.source_sha256 },
    { contentHash: v.content_hash, filesSha256: ["x"], sourceSha256: v.source_sha256 },
    { contentHash: v.content_hash, filesSha256: v.files_sha256, sourceSha256: 42 },
  ]) {
    const r = await req("POST", approvePath(id), body === undefined ? {} : { body });
    assert.equal(r.status, 409, `${JSON.stringify(body)} must be refused`);
    assert.deepEqual(r.body, stale, "the SAME existing owner-facing words, no new text");
  }
  assert.equal(store.isTainted(await version1(id)), true, "nothing was approved");
});

test("a v1 approve records the title ONLY with the matching titleSha256; otherwise it stays tainted", async () => {
  // (a) version binding with NO title digest: the version clears, the title does not.
  const noTitle = await taintedArtifact("Title not shown");
  const vNo = (await req("GET", `/api/artifacts/${noTitle}`)).body.versions.find((x) => Number(x.n) === 1);
  const rNo = await req("POST", approvePath(noTitle), { body: { contentHash: vNo.content_hash, filesSha256: vNo.files_sha256, sourceSha256: vNo.source_sha256 } });
  assert.equal(rNo.status, 200);
  assert.deepEqual(rNo.body, { approved: true });
  assert.equal(store.isTainted(await version1(noTitle)), false, "the version approval stands");
  assert.equal(isTitleTainted(await store.getArtifact(s.main.db, noTitle)), true, "the title stays tainted");
  assert.equal(trustDoc().titles[noTitle], undefined, "and no title proof was written");

  // (b) a WRONG title digest: same answer.
  const wrong = await taintedArtifact("Title moved");
  const vWrong = (await req("GET", `/api/artifacts/${wrong}`)).body.versions.find((x) => Number(x.n) === 1);
  const rWrong = await req("POST", approvePath(wrong), { body: { contentHash: vWrong.content_hash, filesSha256: vWrong.files_sha256, sourceSha256: vWrong.source_sha256, titleSha256: "0".repeat(64) } });
  assert.equal(rWrong.status, 200);
  assert.equal(store.isTainted(await version1(wrong)), false);
  assert.equal(isTitleTainted(await store.getArtifact(s.main.db, wrong)), true, "a stale title digest records no title");
  assert.equal(trustDoc().titles[wrong], undefined);

  // (c) the exact title digest the page showed: the title is proven too.
  const right = await taintedArtifact("Title shown");
  const vRight = (await req("GET", `/api/artifacts/${right}`)).body.versions.find((x) => Number(x.n) === 1);
  const rRight = await req("POST", approvePath(right), { body: { contentHash: vRight.content_hash, filesSha256: vRight.files_sha256, sourceSha256: vRight.source_sha256, titleSha256: vRight.title_sha256 } });
  assert.equal(rRight.status, 200);
  assert.equal(store.isTainted(await version1(right)), false);
  assert.equal(isTitleTainted(await store.getArtifact(s.main.db, right)), false, "the matching title digest proves the title");
  assert.ok(trustDoc().titles[right], "the title entry is in the host record");
});

// ── finding 2: session (D22) does not lock; round does, and is its own ledger kind ──────────────

async function seedChat(db, bot, thread) {
  await db.execute({ sql: "INSERT INTO bot_sessions (bot_id, gateway_type, gateway_thread_id, kind, status) VALUES (?,?,?,'perch-live','active')", args: [bot, "perch", thread] });
}

test("a session-only (D22) chat is NOT locked for trusted rounds but its saves read tainted; a round locks", async () => {
  useMain();
  const BOT = "grace", THREAD = "perchlive-r3-session";
  await seedChat(s.main.db, BOT, THREAD);
  assert.equal(await trust.sessionIsClean(s.main.db, BOT, THREAD), true, "fresh chat");
  await trust.markSessionTainted(s.main.db, BOT, THREAD, "tool:fetch_page");
  assert.equal(trustDoc().sessions[pairKey(BOT, THREAD)].kind, "session", "D22 writes the session kind");
  assert.equal(await trust.isTainted(s.main.db, BOT, THREAD), true, "its saves are tainted");
  assert.equal(await trust.isLocked(s.main.db, BOT, THREAD), false, "but it still receives trusted rounds (D23 split)");
  assert.equal(await trust.sessionIsClean(s.main.db, BOT, THREAD), false);

  // An untrusted ROUND on another pair is written as its own kind and LOCKS.
  const art = await store.createArtifact(s.main.db, s.main.blobs, {
    title: "Round pair", type: "page", source: { html: "<p>round</p>" }, actor: OWNER,
  }, {});
  const t = await comments.addThread(s.main.db, {
    artifactId: art.id, versionN: 1, anchor: { kind: "whole" }, text: "serve this to my other bot", author: { kind: "contact", id: "c1" },
  });
  const round = await rounds.startRound(s.main.db, { artifactId: art.id, actor: OWNER, include: [t.threadId], botId: BOT });
  assert.equal(round.untrusted, true);
  await seedChat(s.main.db, BOT, String(t.threadId));
  const entry = trustDoc().sessions[pairKey(BOT, String(t.threadId))];
  assert.equal(entry.kind, "round", "an untrusted round is kind \"round\", not \"session\"");
  assert.equal(await trust.isLocked(s.main.db, BOT, String(t.threadId)), true, "the round ledger entry locks the chat");
  assert.equal(await trust.isTainted(s.main.db, BOT, String(t.threadId)), true, "and its saves are tainted");
});

// ── finding 3: the Perch session summary reads the ledger ─────────────────────────────────────

test("session-summary reads the host ledger, and a missing post-era ledger reads tainted", async () => {
  const h = await newHome("summary");
  try {
    const BOT = "bobby", THREAD = "perchlive-r3-summary";
    assert.equal(await sessionSummary.sessionTainted(h.db, BOT, THREAD), false, "a readable ledger that does not list the pair");
    assert.equal(record.recordSessionTaint(BOT, THREAD), true);
    assert.equal(await sessionSummary.sessionTainted(h.db, BOT, THREAD), true, "the LEDGER alone taints the session (no DB row)");
    const rows = (await h.db.execute({ sql: "SELECT 1 FROM artifact_session_taint WHERE bot_id=? AND thread_id=?", args: [BOT, THREAD] })).rows;
    assert.equal(rows.length, 0, "and there is no artifact_session_taint row to explain it");
    renameSync(trustFile(), `${trustFile()}.bak`);
    assert.equal(await sessionSummary.sessionTainted(h.db, BOT, "perchlive-r3-other"), true, "missing ledger post-era: tainted");
  } finally {
    try { h.db.close(); } catch { /* closed */ }
    useMain();
  }
});

// ── finding 4: a listed pair is tainted whatever its MAC says ────────────────────────────────

test("a listed session or round pair reads tainted even when its entry's MAC fails", async () => {
  const home = mkdtempSync(join(tmpdir(), "artifact-trust-r3-mac-"));
  s.homes.push(home);
  const BOT = "mallory", SESSION = "perchlive-r3-badmac", ROUND = "perchlive-r3-badmac-round";
  try {
    assert.equal(record.recordSessionTaint(BOT, SESSION, { crowHome: home }), true);
    assert.equal(record.recordRoundTaint(BOT, ROUND, { crowHome: home }), true);
    const path = join(home, "secrets", "artifact-trust.json");
    const doc = JSON.parse(readFileSync(path, "utf8"));
    doc.sessions[pairKey(BOT, SESSION)].mac = "h1.0.deadbeef";
    doc.sessions[pairKey(BOT, ROUND)].mac = "h1.0.deadbeef";
    writeFileSync(path, JSON.stringify(doc), { mode: 0o600 });
    chmodSync(path, 0o600);
    assert.equal(record.isSessionTaintedOnHost(BOT, SESSION, { crowHome: home }), true, "a bad-MAC session entry is still listed");
    assert.equal(record.isSessionTaintedOnHost(BOT, ROUND, { crowHome: home }), true, "the session reader sees the round kind too");
    assert.equal(record.isRoundTaintedOnHost(BOT, ROUND, { crowHome: home }), true, "a bad-MAC round entry still locks");
    assert.equal(record.isRoundTaintedOnHost(BOT, SESSION, { crowHome: home }), false, "a session entry is not a round");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// ── review round 4: the converter's evidence rule ───────────────────────────────────────────

const FILES = JSON.stringify([{ path: "index.html", key: "d".repeat(64), contentType: "text/html", size: 3 }]);
const HASH = "d".repeat(64);

/** Insert an artifact + v1 the way a writer leaves them: `madeByBot` / `createdByBot` NULL = the owner. */
async function insertRow(db, id, title, { madeByBot = null, createdByBot = null, untrusted = 0, cleared = null, titleTainted = 0 } = {}) {
  await db.execute({
    sql: "INSERT INTO artifacts (id,title,type,current_version,title_tainted,received,created_by_bot) VALUES (?,?,'page',1,?,0,?)",
    args: [id, title, titleTainted, createdByBot],
  });
  await db.execute({
    sql: `INSERT INTO artifact_versions (artifact_id,n,state,files_json,source_json,size,content_hash,made_by,made_by_bot,untrusted_input,trust_cleared_at)
          VALUES (?,1,'current',?,'{}',3,?,?,?,?,?)`,
    args: [id, FILES, HASH, madeByBot ? "bot" : "user", madeByBot, untrusted, cleared],
  });
}
const v1Row = async (db, id) => (await db.execute({ sql: "SELECT * FROM artifact_versions WHERE artifact_id=? AND n=1", args: [id] })).rows[0];

test("the converter records OWNER-MADE or OWNER-APPROVED versions only, and OWNER-CREATED titles only", async () => {
  const h = await newHome("era-rule", { era: null });
  try {
    // (a) a BOT-made version the columns call clean, with no approval: NOT evidence.
    await insertRow(h.db, "art_botclean01", "Bot title reads clean", { madeByBot: "bobby", createdByBot: "bobby", untrusted: 0 });
    // (b) an owner-made clean version, and the owner-created title that shipped with it.
    await insertRow(h.db, "art_ownermade", "Owner title", { untrusted: 0 });
    // (c) a BOT-made version the owner approved before the deploy: evidence (its title is not).
    await insertRow(h.db, "art_botappr01", "Bot title, approved version", { madeByBot: "bobby", createdByBot: "bobby", untrusted: 1, cleared: "2026-12-01 10:00:00", titleTainted: 1 });
    const res = await era.runArtifactTrustEraBoot({ db: h.db, log: silent });
    assert.equal(res.state, "converted");
    assert.equal(res.versions, 2, "the owner-made and the owner-approved version, never the bot's clean-reading one");
    assert.equal(res.titles, 1, "the owner-created title only");

    // (a) the bot-made clean row is NOT recorded, and READS TAINTED after the conversion.
    assert.equal(record.isVersionClean("art_botclean01", 1, HASH, filesDigest(FILES), { crowHome: h.home }), false, "a bot-made clean-reading version is not recorded");
    assert.equal(store.isTainted(await v1Row(h.db, "art_botclean01")), true, "after the conversion it reads tainted until the owner approves it");
    assert.equal(record.isTitleClean("art_botclean01", "Bot title reads clean", { crowHome: h.home }), false, "a bot-created title is never recorded");

    // (b) the owner-made version and its owner-created title ARE recorded.
    assert.equal(record.isVersionClean("art_ownermade", 1, HASH, filesDigest(FILES), { crowHome: h.home }), true);
    assert.equal(store.isTainted(await v1Row(h.db, "art_ownermade")), false);
    assert.equal(record.isTitleClean("art_ownermade", "Owner title", { crowHome: h.home }), true);

    // (c) the owner-approved bot version is recorded as an approval; its bot-created title is not.
    assert.equal(record.isVersionClean("art_botappr01", 1, HASH, filesDigest(FILES), { crowHome: h.home }), true, "an owner-approved version IS evidence");
    assert.equal(trustDoc().versions["art_botappr01#1"].cleared_by, "approve");
    assert.equal(store.isTainted(await v1Row(h.db, "art_botappr01")), false);
    assert.equal(record.isTitleClean("art_botappr01", "Bot title, approved version", { crowHome: h.home }), false, "approving a version never proves a bot-created title");
  } finally {
    try { h.db.close(); } catch { /* closed */ }
    useMain();
  }
});

// ── review round 4: the Approve binding, end to end ──────────────────────────────────────────

test("an Approve with no body, a mismatched contentHash, filesSha256 or sourceSha256 is STALE and records nothing", async () => {
  const id = await taintedArtifact("Mismatch approve");
  const shown = (await req("GET", `/api/artifacts/${id}`)).body.versions.find((x) => Number(x.n) === 1);
  const stale = { error: "stale", message: "the bot changed meanwhile; reload and try again" };
  assert.equal(trustDoc().versions[`${id}#1`], undefined, "nothing recorded before the approvals");

  // No body at all: the route refuses before the store is reached.
  const none = await req("POST", approvePath(id), { body: undefined });
  assert.equal(none.status, 409);
  assert.deepEqual(none.body, stale);

  // A content hash that is not the live row's.
  const badHash = await req("POST", approvePath(id), { body: { contentHash: "0".repeat(64), filesSha256: shown.files_sha256, sourceSha256: shown.source_sha256 } });
  assert.equal(badHash.status, 409);
  assert.deepEqual(badHash.body, stale);

  // A manifest digest that is not the live row's.
  const badFiles = await req("POST", approvePath(id), { body: { contentHash: shown.content_hash, filesSha256: "0".repeat(64), sourceSha256: shown.source_sha256 } });
  assert.equal(badFiles.status, 409);
  assert.deepEqual(badFiles.body, stale);

  // Nothing was recorded by any of the three: no version proof, no title proof, still tainted.
  assert.equal(trustDoc().versions[`${id}#1`], undefined, "a refused approve writes no version entry");
  assert.equal(trustDoc().titles[id], undefined, "and no title entry");
  assert.equal(store.isTainted(await version1(id)), true);
  assert.equal(isTitleTainted(await store.getArtifact(s.main.db, id)), true);
});

// ── review round 4: every owner-facing Approve button posts the binding ──────────────────────

test("the panel, the viewer and the perch-hub card all approve with contentHash, filesSha256 AND sourceSha256", () => {
  const root = join(import.meta.dirname, "..");
  const read = (rel) => readFileSync(join(root, rel), "utf8");
  // The two bundle clients post the three digests the versions list handed them (rev 7: the source is
  // part of the binding, so an approve without it is the route's stale refusal).
  for (const rel of ["bundles/artifacts/panel/static/panel-client.js", "bundles/artifacts/panel/static/viewer-client.js"]) {
    const src = read(rel);
    assert.match(src, /\/approve"?,\s*\{[^}]*contentHash:[^}]*filesSha256:[^}]*sourceSha256:/, `${rel} posts contentHash, filesSha256 and sourceSha256 with its approve`);
  }
  // The perch-hub card's Run button is the D20 approve: it fills the binding from the LAST
  // GET /api/artifacts/:id payload it drew the card from (artShown), never from a fresh read and never
  // from anything it invented — the same content_hash / files_sha256 / source_sha256 / title_sha256 the
  // server computed beside its own trust answer for that payload.
  const card = read("servers/gateway/dashboard/perch-hub/artifact-card.js");
  assert.match(card, /artShown\[aid\]&&artShown\[aid\]\[vn\]/s, "the card reads the version it displayed");
  assert.match(card, /body=\{contentHash:shown\.content_hash,filesSha256:shown\.files_sha256,sourceSha256:shown\.source_sha256,titleSha256:shown\.title_sha256\}/, "from that payload's own hashes, source digest included");
  assert.match(card, /shownVs=\(row&&Array\.isArray\(row\.versions\)\)\?row\.versions:\[\]/, "...which is the payload the card was drawn from");
});