/**
 * Lane B hole 1, cross-review round 8 (lane C): H1, M1, L1, L2.
 *
 *   H1. An untrusted round's lock lives on the host ledger keyed by the NARROWED PERCH CHAT it was
 *       delivered to, not only by the artifact's comment-thread ids. `startRound` can only name the
 *       comment threads (a different id space), so before this the lock on the round's own chat lived
 *       only in `artifact_rounds.session_id` + its taint flag — both in crow.db, which every contained
 *       bot has read-write. `UPDATE artifact_rounds SET untrusted_input=0` (or deleting the row) then
 *       unlocked the chat for the owner's next trusted round AND stopped the sweep from stopping it.
 *       Now `delivery.js` records the (bot, chat) pair as a `round` entry before the text is sent, and
 *       the era converter copies every untrusted round's `session_id` and `target_thread` too.
 *
 *   M1. The viewer's Approve binds the version the FRAME MOUNTED. It used to read `S.versions`, which
 *       the 5 s status poll replaces during a round: a bot rewriting v n in place had its unseen bytes
 *       approved by a press on the old render. `mountFrame` now freezes the four digests and the Run
 *       button posts exactly those — a rewrite after the mount is the server's existing `stale`.
 *
 *   L1. A converted home's ledger is never recreated empty: it holds every version/title proof AND the
 *       append-only session/round taint ledger, so a missing file is restored, never started over.
 *   L2. An `unreadable` era marker is treated like `converting`: no version or title is recorded again
 *       (the rows it would read are ones a bot may have forged since).
 *
 * Every chat/session id here is DIFFERENT from every comment-thread id — that is exactly how H1 hid
 * (the older tests used the comment-thread id as the chat id). Each case makes its own CROW_HOME, so
 * the era marker and the record are the file's own, as `artifact-trust-record.test.js` does it.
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
const BOT = "bobby";
const deps = { markdownBlocks };
const csrf = () => csrfTokenFor("good");

let store, shared, sessionTrust, record, rounds, comments, delivery, sweep, era, seam;

async function newHome(label, { eraState = "converted" } = {}) {
  const home = mkdtempSync(join(tmpdir(), `artifact-trust-r8-${label}-`));
  s.homes.push(home);
  process.env.CROW_HOME = home;
  process.env.CROW_DATA_DIR = join(home, "data");
  mkdirSync(join(home, "data"), { recursive: true });
  mkdirSync(join(home, "secrets"), { recursive: true, mode: 0o700 });
  if (eraState) {
    writeFileSync(join(home, "secrets", "artifact-trust-era.json"),
      JSON.stringify({ v: 1, state: eraState, at: new Date().toISOString() }) + "\n", { mode: 0o600 });
    // A CONVERTED home always holds a readable ledger (the converter creates it once).
    if (eraState === "converted") {
      writeFileSync(join(home, "secrets", "artifact-trust.json"),
        JSON.stringify({ v: 1, versions: {}, titles: {}, sessions: {} }) + "\n", { mode: 0o600 });
    }
  }
  const db = createDbClient(join(home, "crow.db"));
  await initArtifactsTables(db);
  await db.execute({ sql: "CREATE TABLE IF NOT EXISTS bot_sessions (id INTEGER PRIMARY KEY AUTOINCREMENT, bot_id TEXT, gateway_type TEXT, gateway_thread_id TEXT, kind TEXT, status TEXT, narrowed_tools TEXT, card_id INTEGER)", args: [] });
  shared.forgetArtifactTrustEraCache();
  return { home, db, blobs: createLocalBlobStore(join(home, "blobs")) };
}

const useMain = () => {
  process.env.CROW_HOME = s.main.home;
  process.env.CROW_DATA_DIR = join(s.main.home, "data");
};
const trustFile = () => join(process.env.CROW_HOME, "secrets", "artifact-trust.json");
const eraFile = () => join(process.env.CROW_HOME, "secrets", "artifact-trust-era.json");
const trustDoc = () => JSON.parse(readFileSync(trustFile(), "utf8"));
const pairKey = (bot, thread) => `${bot}\u0000${thread}`;
const closeDb = (h) => { try { h.db.close(); } catch { /* closed */ } };

before(async () => {
  // Importing the record module INSTALLS it into the import-free seam — what the gateway's pre-listen
  // boot does. Nothing installed proves nothing, so these cases load it, exactly like r3/r6 do.
  record = await import("../servers/shared/artifact-trust-record.js");
  shared = await import("../servers/shared/artifact-trust.js");
  sessionTrust = await import("../bundles/artifacts/server/trust.js");
  store = await import("../bundles/artifacts/server/store.js");
  rounds = await import("../bundles/artifacts/server/rounds.js");
  comments = await import("../bundles/artifacts/server/comments.js");
  delivery = await import("../bundles/artifacts/server/delivery.js");
  sweep = await import("../bundles/artifacts/server/sweep.js");
  era = await import("../servers/gateway/boot/artifact-trust-era.js");
  seam = await import("../servers/shared/artifact-trust-seam.js");

  s.main = await newHome("main");
  useMain();
  runtime._resetForTest();
  runtime._setInfoForTest({ baseUrl: "https://artifacts.example.ts.net", port: 0, configured: true });
  const dashboardAuth = (req, res, next) => (/crow_session=good/.test(req.headers.cookie || "") ? next() : res.status(401).json({ error: "login" }));
  const app = express();
  app.use(artifactsRouter(dashboardAuth, {
    db: s.main.db, blobs: s.main.blobs, runtime, policy, csrf: csrfMiddleware, renderDeps: deps,
    engine: { async list() { return []; }, async spawn() { return { sessionId: "sid-main", threadId: "perchlive-r8-main" }; }, async message() {} },
    loadBotDef: async () => ({ tools: { crow_mcp: ["artifacts"] } }),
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

const seedSession = (db, bot, thread, narrowedTools = null) =>
  db.execute({ sql: "INSERT INTO bot_sessions (bot_id, gateway_type, gateway_thread_id, kind, status, narrowed_tools) VALUES (?,?,?,'perch-live','active',?)", args: [bot, "perch", thread, narrowedTools] });

/** A page artifact. `contact: true` opens a thread a CONTACT wrote, which makes a round UNTRUSTED. */
async function makeArtifact(db, blobs, title, { actor = OWNER, contact = false, untrusted = undefined } = {}) {
  const a = await store.createArtifact(db, blobs, {
    title, type: "page", source: { html: `<p>${title}</p>` }, actor,
    ...(untrusted === undefined ? {} : { untrusted }),
  }, deps);
  const t = await comments.addThread(db, {
    artifactId: a.id, versionN: 1, anchor: { kind: "whole" }, text: `${title} feedback`,
    author: contact ? { kind: "contact", id: "c1" } : { kind: "owner" },
  });
  return { art: a, threadId: String(t.threadId) };
}

// ── H1: the untrusted round's own CHAT is on the ledger ─────────────────────────────────────

test("H1: an untrusted round delivered through the REAL delivery path locks its narrowed chat, and zeroing or deleting the round row changes nothing", async () => {
  const h = await newHome("h1-delivery");
  const CHAT = "perchlive-r8-chat-alpha";   // the Perch chat the round lands in
  const SID = "sid-r8-chat-alpha";
  try {
    const { art, threadId } = await makeArtifact(h.db, h.blobs, "Round in its own chat", { contact: true });
    assert.notEqual(CHAT, threadId, "the chat id and the comment-thread id are different id spaces");

    const round = await rounds.startRound(h.db, { artifactId: art.id, actor: OWNER, include: [Number(threadId)], botId: BOT });
    assert.equal(round.untrusted, true, "contact text makes the round untrusted");
    // `startRound` only knows the comment threads: the CHAT is not on the ledger yet.
    assert.equal(record.isRoundTaintedOnHost(BOT, CHAT, { crowHome: h.home }), false, "the chat is not recorded before delivery");

    const sent = [];
    const engine = {
      sessions: [{ sessionId: SID, botId: BOT, threadId: CHAT, state: "idle" }],
      stopped: [],
      async list() { return this.sessions; },
      async spawn() { return { sessionId: SID, threadId: CHAT }; },
      async message(id, text) { sent.push([id, text]); },
      async stop(id) { this.stopped.push(id); this.sessions = []; },
    };
    const out = await delivery.deliverRound(h.db, round, { engine, botDef: { tools: { crow_mcp: ["artifacts"] } }, choice: "new-session" });
    assert.equal(out.status, "working");
    assert.equal(out.threadId, CHAT, "the untrusted round runs in the narrowed chat");
    assert.equal(sent.length, 1);
    assert.equal(sent[0][0], SID);

    // The ledger now holds the (bot, CHAT) pair as the ROUND kind — the one isLocked and the sweep read.
    const entry = trustDoc().sessions[pairKey(BOT, CHAT)];
    assert.ok(entry, "the delivered chat is on the host ledger");
    assert.equal(entry.kind, "round", "as an untrusted ROUND, not a session entry");
    assert.equal(record.isRoundTaintedOnHost(BOT, CHAT, { crowHome: h.home }), true);

    // The chat itself is a NORMAL (narrowed, not `crow:locked`) session: the ledger is what locks it.
    await seedSession(h.db, BOT, CHAT, JSON.stringify(rounds.UNTRUSTED_ALLOW));
    assert.equal(await sessionTrust.isLocked(h.db, BOT, CHAT), true, "the round's own chat is locked");

    // THE FORGERY, step 1: zero the row's taint flag and finish it.
    await h.db.execute({ sql: "UPDATE artifact_rounds SET untrusted_input=0, status='done' WHERE id=?", args: [round.id] });
    const zeroed = (await h.db.execute({ sql: "SELECT untrusted_input FROM artifact_rounds WHERE id=?", args: [round.id] })).rows[0];
    assert.equal(Number(zeroed.untrusted_input), 0, "the row now claims trusted");
    assert.equal(await sessionTrust.isLocked(h.db, BOT, CHAT), true, "the LEDGER still locks the chat");
    assert.equal(await sessionTrust.sessionIsClean(h.db, BOT, CHAT), false, "and it still writes tainted");

    // …and the sweep still STOPS the narrowed session (the row says trusted; the ledger says round).
    const engine2 = {
      sessions: [{ sessionId: SID, botId: BOT, threadId: CHAT, state: "idle" }],
      stopped: [],
      async list() { return this.sessions; },
      async spawn() { return { sessionId: SID, threadId: CHAT }; },
      async message() {},
      async stop(id) { this.stopped.push(id); this.sessions = []; },
    };
    const swept = await sweep.runSweep(h.db, { engine: engine2, notify: async () => {}, botDefOf: async () => ({ tools: { crow_mcp: ["artifacts"] } }) });
    assert.deepEqual(swept.stopped, [Number(round.id)], "the sweep stops the zeroed round's session");
    assert.deepEqual(engine2.stopped, [SID], "and it really stopped it");
    const stamped = (await h.db.execute({ sql: "SELECT session_stopped_at FROM artifact_rounds WHERE id=?", args: [round.id] })).rows[0];
    assert.ok(stamped.session_stopped_at, "the stop is stamped");

    // THE FORGERY, step 2: delete the row outright. The ledger still locks the chat.
    await h.db.execute({ sql: "DELETE FROM artifact_rounds WHERE id=?", args: [round.id] });
    assert.equal((await h.db.execute({ sql: "SELECT COUNT(*) AS n FROM artifact_rounds", args: [] })).rows[0].n, 0, "no round row left");
    assert.equal(await sessionTrust.isLocked(h.db, BOT, CHAT), true, "the chat is still locked with no row at all");

    // …so the owner's next TRUSTED round to that chat is refused by name, and nothing is sent. A fresh
    // artifact of the same bot, with an owner thread and this chat as its verified target.
    const other = await makeArtifact(h.db, h.blobs, "Trusted art");
    await h.db.execute({ sql: "INSERT INTO artifact_bot_access (artifact_id, bot_id) VALUES (?, ?)", args: [other.art.id, BOT] });
    await h.db.execute({ sql: "INSERT INTO artifact_links (artifact_id,bot_id,thread_id,linked_by) VALUES (?,?,?,'owner-yes')", args: [other.art.id, BOT, CHAT] });
    const trusted = await rounds.startRound(h.db, { artifactId: other.art.id, actor: OWNER, include: [Number(other.threadId)], botId: BOT, targetThread: CHAT });
    assert.equal(trusted.untrusted, false, "an owner thread over a proven-clean version is a trusted round");
    const engine3 = {
      sessions: [{ sessionId: SID, botId: BOT, threadId: CHAT, state: "idle" }],
      stopped: [], sent: [],
      async list() { return this.sessions; },
      async spawn() { return { sessionId: "sid-other", threadId: "perchlive-r8-elsewhere" }; },
      async message(id) { this.sent.push(id); },
      async stop() {},
    };
    const refused = await delivery.deliverRound(h.db, trusted, { engine: engine3, botDef: { tools: { crow_mcp: ["artifacts"] } }, choice: "chat" });
    assert.deepEqual([refused.status, refused.error], ["failed", "target_locked"], "the owner's trusted round never reaches the locked chat");
    assert.deepEqual(engine3.sent, [], "nothing was sent");
  } finally {
    closeDb(h);
    useMain();
  }
});

test("H1: the paired SESSION entry is written too, so the chat's own writes read tainted", async () => {
  const h = await newHome("h1-session");
  const CHAT = "perchlive-r8-chat-beta";
  try {
    const { art, threadId } = await makeArtifact(h.db, h.blobs, "Taint too", { contact: true });
    const round = await rounds.startRound(h.db, { artifactId: art.id, actor: OWNER, include: [Number(threadId)], botId: BOT });
    const engine = {
      async list() { return []; },
      async spawn() { return { sessionId: "sid-r8-beta", threadId: CHAT }; },
      async message() {}, async stop() {},
    };
    await delivery.deliverRound(h.db, round, { engine, botDef: { tools: { crow_mcp: ["artifacts"] } }, choice: "new-session" });
    assert.equal(record.isSessionTaintedOnHost(BOT, CHAT, { crowHome: h.home }), true, "the chat is tainted, not only locked");
    assert.equal(trustDoc().sessions[pairKey(BOT, CHAT)].kind, "round", "one entry, strengthened to the round kind");
    await h.db.execute({ sql: "DELETE FROM artifact_session_taint", args: [] });
    await h.db.execute({ sql: "DELETE FROM artifact_rounds", args: [] });
    await seedSession(h.db, BOT, CHAT);
    assert.equal(await sessionTrust.isTainted(h.db, BOT, CHAT), true, "an unreachable row cannot clean it");
    assert.equal(await sessionTrust.isLocked(h.db, BOT, CHAT), true);
  } finally {
    closeDb(h);
    useMain();
  }
});

// ── H1: the era converter copies the chat ids too ───────────────────────────────────────────

test("H1: the era converter copies an untrusted round's session_id and target_thread as ROUND entries", async () => {
  const h = await newHome("h1-era", { eraState: null });
  const CHAT = "perchlive-r8-era-chat";
  const TARGET = "perchlive-r8-era-target";
  try {
    const filesJson = JSON.stringify([{ path: "index.html", key: "d".repeat(64), contentType: "text/html", size: 3 }]);
    await h.db.execute({ sql: "INSERT INTO artifacts (id,title,type,current_version,title_tainted,received) VALUES ('art_r8era00001','Era round','page',1,0,0)", args: [] });
    await h.db.execute({
      sql: `INSERT INTO artifact_versions (artifact_id,n,state,files_json,source_json,size,content_hash,made_by,untrusted_input)
            VALUES ('art_r8era00001',1,'current',?,'{}',1,?,'user',0)`,
      args: [filesJson, "d".repeat(64)],
    });
    await h.db.execute({
      sql: `INSERT INTO artifact_rounds (artifact_id,kind,base_version,thread_ids_json,untrusted_input,bot_id,status,deadline,session_id,target_thread)
            VALUES ('art_r8era00001','round',1,'[411,412]',1,?,'done',1,?,?)`,
      args: [BOT, CHAT, TARGET],
    });

    const res = await era.runArtifactTrustEraBoot({ db: h.db, log: silent });
    assert.equal(res.state, "converted");
    const doc = trustDoc();
    for (const id of [CHAT, TARGET]) {
      const entry = doc.sessions[pairKey(BOT, id)];
      assert.ok(entry, `${id} is on the host ledger`);
      assert.equal(entry.kind, "round", `${id} is the ROUND kind (what isLocked reads)`);
      assert.equal(record.isRoundTaintedOnHost(BOT, id, { crowHome: h.home }), true);
    }
    // The comment-thread ids are copied too (they are the round's threads), and nothing else is invented.
    for (const id of ["411", "412"]) assert.equal(record.isRoundTaintedOnHost(BOT, id, { crowHome: h.home }), true);
    assert.equal(record.isRoundTaintedOnHost(BOT, "perchlive-r8-era-other", { crowHome: h.home }), false);

    // A second boot (a converted home) copies nothing more and changes no entry.
    const again = await era.runArtifactTrustEraBoot({ db: h.db, log: silent });
    assert.equal(again.state, "converted");
    assert.deepEqual(trustDoc().sessions, doc.sessions, "the ledger is untouched");
  } finally {
    closeDb(h);
    useMain();
  }
});

// ── M1: the viewer approves the version the FRAME mounted ───────────────────────────────────

test("M1: the digests captured at mount are refused as stale once the version is rewritten in place", async () => {
  useMain();
  const a = await store.createArtifact(s.main.db, s.main.blobs, {
    title: "Rewrite during the round", type: "page", source: { html: "<p>v1</p>" }, actor: OWNER, untrusted: true,
  }, deps);
  // What the viewer does at mountFrame: freeze the four digests out of the payload it drew.
  const mounted = (await req("GET", `/api/artifacts/${a.id}`)).body.versions.find((v) => Number(v.n) === 1);
  assert.ok(mounted && mounted.content_hash && mounted.files_sha256 && mounted.source_sha256 && mounted.title_sha256,
    "the payload carries the four digests the frame mounts");
  // The bot rewrites v1 in place while the owner is looking at it (a 5 s poll would pick this up).
  await s.main.db.execute({
    sql: "UPDATE artifact_versions SET content_hash=?, files_json=?, source_json=? WHERE artifact_id=? AND n=1",
    args: ["f".repeat(64), "[]", JSON.stringify({ html: "<p>swapped</p>" }), a.id],
  });
  const stale = { error: "stale", message: "the bot changed meanwhile; reload and try again" };
  const posted = await req("POST", `/api/artifacts/${a.id}/versions/1/approve`, {
    body: { contentHash: mounted.content_hash, filesSha256: mounted.files_sha256, sourceSha256: mounted.source_sha256, titleSha256: mounted.title_sha256 },
  });
  assert.equal(posted.status, 409, "the mounted (unseen-now) bytes are never approved");
  assert.deepEqual(posted.body, stale);
  assert.equal(trustDoc().versions[`${a.id}#1`], undefined, "nothing was recorded clean");
  assert.equal(store.isTainted(await store.getVersion(s.main.db, a.id, 1)), true);

  // Control: the SAME press bound to what is live now succeeds — so the refusal above is the binding.
  const live = (await req("GET", `/api/artifacts/${a.id}`)).body.versions.find((v) => Number(v.n) === 1);
  const ok = await req("POST", `/api/artifacts/${a.id}/versions/1/approve`, {
    body: { contentHash: live.content_hash, filesSha256: live.files_sha256, sourceSha256: live.source_sha256, titleSha256: live.title_sha256 },
  });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body, { approved: true });
  assert.equal(store.isTainted(await store.getVersion(s.main.db, a.id, 1)), false);
});

test("M1: viewer-client freezes the four digests in mountFrame and its Run button posts THAT snapshot, never S.versions", () => {
  // No DOM harness exists for viewer-client.js (its other tests pin the source the same way: the R1
  // textContent invariant, the poll flag, the approve binding), so the binding is pinned at the source
  // and the end-to-end answer above proves the server refuses a rewritten version.
  const src = readFileSync(join(import.meta.dirname, "..", "bundles/artifacts/panel/static/viewer-client.js"), "utf8");
  const mountStart = src.indexOf("function mountFrame()");
  const runStart = src.indexOf('runBtn.addEventListener("click"');
  assert.ok(mountStart > 0 && runStart > mountStart, "both blocks are found");
  const mountBlock = src.slice(mountStart, runStart);
  const runBlock = src.slice(runStart, src.indexOf("// ── status, proposed versions, polling ──", runStart));
  assert.match(mountBlock,
    /S\.mounted = \{ n: n, content_hash: v\.content_hash, files_sha256: v\.files_sha256, source_sha256: v\.source_sha256, title_sha256: v\.title_sha256 \};/,
    "mountFrame freezes exactly the four digests of the version it mounts");
  assert.ok(mountBlock.indexOf("S.mounted = null") < mountBlock.indexOf("S.mounted = { n: n,"),
    "the snapshot is cleared first, so a failed mount never leaves a stale binding");
  assert.match(runBlock, /var shown = S\.mounted && Number\(S\.mounted\.n\) === Number\(S\.n\) \? S\.mounted : \{\};/,
    "the approve reads the mounted snapshot");
  assert.match(runBlock, /contentHash: shown\.content_hash, filesSha256: shown\.files_sha256, sourceSha256: shown\.source_sha256, titleSha256: shown\.title_sha256/,
    "and posts its digests");
  assert.doesNotMatch(runBlock, /version\(S\.n\)/, "the approve never reads the poll-updated version list");
  assert.match(runBlock, /banner\(T\.cant_show, "warn"\)/, "and uses the EXISTING cant_show string (no new owner-visible text) when there is no mounted binding");
  assert.match(runBlock, /T\.approve_stale/, "a stale refusal shows the owner-approved approve_stale string (B32)");
});

// ── L1: a converted home's ledger is never recreated empty ──────────────────────────────────

test("L1: with the era converted, a deleted ledger is NOT recreated and everything reads tainted", async () => {
  const h = await newHome("l1-converted");
  try {
    rmSync(trustFile(), { force: true });
    assert.equal(existsSync(trustFile()), false, "the file is gone");

    // A save (a version + a title) writes nothing and creates nothing.
    const a = await makeArtifact(h.db, h.blobs, "No ledger to write to");
    assert.equal(existsSync(trustFile()), false, "a clean save must never start the record over");

    // The pair ledger refuses too, so a bot cannot launder taint by deleting the file.
    assert.equal(record.recordSessionTaint(BOT, "perchlive-r8-l1", { crowHome: h.home }), false);
    assert.equal(record.recordRoundTaint(BOT, "perchlive-r8-l1", { crowHome: h.home }), false);
    assert.equal(existsSync(trustFile()), false, "and it never reappears");

    // Reads fail closed: the version and the title are unproven, the pair is tainted.
    const row = await store.getVersion(h.db, a.art.id, 1);
    assert.equal(store.isTainted(row), true, "no record, no proof");
    assert.equal(record.isVersionClean(a.art.id, 1, row.content_hash, shared.filesDigest(row.files_json), shared.sourceDigest(row.source_json), { crowHome: h.home }), false);
    assert.equal(record.isSessionTaintedOnHost(BOT, "perchlive-r8-l1", { crowHome: h.home }), true);
    assert.equal(record.isRoundTaintedOnHost(BOT, "perchlive-r8-l1", { crowHome: h.home }), true);

    // The boot says so in ONE line and does not repair it either.
    const before = existsSync(trustFile());
    const res = await era.runArtifactTrustEraBoot({ db: h.db, log: silent });
    assert.equal(res.state, "converted");
    assert.equal(before, false);
    assert.equal(existsSync(trustFile()), false, "the boot never starts a converted home's ledger over");
  } finally {
    closeDb(h);
    useMain();
  }
});

test("L1: BEFORE the era converts (no marker yet) the record IS created — that is the gate, not a blanket refusal", async () => {
  const h = await newHome("l1-absent", { eraState: null });
  try {
    assert.equal(existsSync(trustFile()), false);
    const a = await makeArtifact(h.db, h.blobs, "First save, no era yet");
    assert.equal(existsSync(trustFile()), true, "a pre-era home's first clean save creates the file");
    assert.ok(trustDoc().versions[`${a.art.id}#1`], "and records the proof");
    assert.equal(store.isTainted(await store.getVersion(h.db, a.art.id, 1)), false);
  } finally {
    closeDb(h);
    useMain();
  }
});

// ── L2: an unreadable era marker is treated like "converting" ──────────────────────────────

test("L2: an unreadable era marker records NO version and NO title, and writes \"converted\"", async () => {
  const h = await newHome("l2-unreadable", { eraState: null });
  const filesJson = JSON.stringify([{ path: "index.html", key: "d".repeat(64), contentType: "text/html", size: 3 }]);
  try {
    // A readable record (so the file itself is not the problem) and a marker that exists but cannot be read.
    writeFileSync(trustFile(), JSON.stringify({ v: 1, versions: {}, titles: {}, sessions: {} }) + "\n", { mode: 0o600 });
    writeFileSync(eraFile(), "this is not the era document\n", { mode: 0o600 });
    shared.forgetArtifactTrustEraCache();
    assert.equal(shared.readArtifactTrustEraState().state, "unreadable");

    // A row a bot could have forged since (owner-made columns, clean flags, never recorded).
    await h.db.execute({ sql: "INSERT INTO artifacts (id,title,type,current_version,title_tainted,received) VALUES ('art_r8unread01','Forged while unreadable','page',1,0,0)", args: [] });
    await h.db.execute({
      sql: `INSERT INTO artifact_versions (artifact_id,n,state,files_json,source_json,size,content_hash,made_by,untrusted_input)
            VALUES ('art_r8unread01',1,'current',?,'{}',1,?,'user',0)`,
      args: [filesJson, "d".repeat(64)],
    });

    const res = await era.runArtifactTrustEraBoot({ db: h.db, log: silent });
    assert.equal(res.state, "converted", "the boot finishes as a retry, never as a fresh conversion");
    assert.equal(res.resumed, true);
    assert.equal(res.recorded, undefined, "and records no entry at all");
    const doc = trustDoc();
    assert.equal(doc.versions["art_r8unread01#1"], undefined, "the version is NOT blessed");
    assert.equal(doc.titles.art_r8unread01, undefined, "nor the title");
    const row = (await h.db.execute({ sql: "SELECT * FROM artifact_versions WHERE artifact_id='art_r8unread01'", args: [] })).rows[0];
    assert.equal(store.isTainted(row), true, "so the row reads tainted despite its clean columns");
    assert.equal(record.isVersionClean("art_r8unread01", 1, "d".repeat(64), shared.filesDigest(filesJson), shared.sourceDigest("{}"), { crowHome: h.home }), false);
    assert.equal(JSON.parse(readFileSync(eraFile(), "utf8")).state, "converted", "the marker is repaired to a readable state");
  } finally {
    closeDb(h);
    useMain();
  }
});

test("L2: a \"failed\" marker is still retried as a conversion (only unreadable is treated as converting)", async () => {
  const h = await newHome("l2-failed", { eraState: "failed" });
  const filesJson = JSON.stringify([{ path: "index.html", key: "d".repeat(64), contentType: "text/html", size: 3 }]);
  try {
    await h.db.execute({ sql: "INSERT INTO artifacts (id,title,type,current_version,title_tainted,received) VALUES ('art_r8failed01','Owner made','page',1,0,0)", args: [] });
    await h.db.execute({
      sql: `INSERT INTO artifact_versions (artifact_id,n,state,files_json,source_json,size,content_hash,made_by,untrusted_input)
            VALUES ('art_r8failed01',1,'current',?,'{}',1,?,'user',0)`,
      args: [filesJson, "d".repeat(64)],
    });
    const res = await era.runArtifactTrustEraBoot({ db: h.db, log: silent });
    assert.equal(res.state, "converted");
    assert.equal(Number(res.recorded), 2, "the version and the title (a failed boot wrote no entry)");
    assert.ok(trustDoc().versions["art_r8failed01#1"]);
    assert.ok(trustDoc().titles.art_r8failed01);
  } finally {
    closeDb(h);
    useMain();
  }
});

// ── the seam is still the one installed (a sanity check for this file's own assumptions) ───

test("the record seam is installed in this process (the H1/L1 cases above depend on it)", () => {
  assert.equal(seam.artifactTrustInstalled(), true);
});