/**
 * Lane B hole 1, review round 5 (the last round of the trust work).
 *
 * What this file pins, one test per finding:
 *   - the perch-hub card's Approve posts the version identity the card was DRAWN from (the source
 *     digest included), and only a redraw moves it: a version rewritten in place after the draw (same
 *     title, same n, new bytes) is the route's existing `stale` 409 and records nothing — while a
 *     refetch (which now redraws, because the current version's hashes ride the card key) approves the
 *     live binding;
 *   - D23 in the readers that decide a ROUND: the sweep and the panel's feedback cards ask the host
 *     ledger for its ROUND kind (`roundTaintedOnHost`), never the session kind. A chat that only read
 *     outside text (a D22 `session` entry) keeps receiving trusted rounds and keeps its trusted-round
 *     card; an untrusted round whose `untrusted_input` a bot zeroed is still stopped by the sweep and
 *     its card is never served as trusted.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import http from "node:http";
import vm from "node:vm";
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
import { runSweep } from "../bundles/artifacts/server/sweep.js";
import * as record from "../servers/shared/artifact-trust-record.js";
import { filesDigest } from "../servers/shared/artifact-trust.js";
import { perchArtifactCardJs } from "../servers/gateway/dashboard/perch-hub/artifact-card.js";
import artifactsRouter from "../bundles/artifacts/panel/routes.js";

const saved = { CROW_HOME: process.env.CROW_HOME, CROW_DATA_DIR: process.env.CROW_DATA_DIR };
const s = { homes: [] };
const OWNER = { kind: "session" };
let CSRF = "";

/** The suite's own home for the HTTP + card tests: a CONVERTED era (the host record decides), so the
 *  ledger question is really asked (a pre-era home has no ledger and the rows stand alone). */
async function newHome(label) {
  const home = mkdtempSync(join(tmpdir(), `artifact-trust-r5-${label}-`));
  s.homes.push(home);
  process.env.CROW_HOME = home;
  process.env.CROW_DATA_DIR = join(home, "data");
  mkdirSync(join(home, "data"), { recursive: true });
  mkdirSync(join(home, "secrets"), { recursive: true, mode: 0o700 });
  writeFileSync(join(home, "secrets", "artifact-trust-era.json"),
    JSON.stringify({ v: 1, state: "converted", at: new Date().toISOString() }) + "\n", { mode: 0o600 });
  writeFileSync(join(home, "secrets", "artifact-trust.json"),
    JSON.stringify({ v: 1, versions: {}, titles: {}, sessions: {} }) + "\n", { mode: 0o600 });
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
const version1 = (id) => store.getVersion(s.main.db, id, 1);

before(async () => {
  s.main = await newHome("main");
  useMain();
  CSRF = csrfTokenFor("good");
  runtime._resetForTest();
  runtime._setInfoForTest({ baseUrl: "https://artifacts.example.ts.net", port: 0, configured: true });
  const engine = { async list() { return []; }, async spawn() { return { sessionId: "s1", threadId: "perchlive-r5" }; }, async message() {}, async stop() {} };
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

function req(method, path, { body, cookie = "crow_session=good", csrf = CSRF } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const headers = { "content-type": "application/json", ...(cookie ? { cookie } : {}), ...(csrf ? { "x-crow-csrf": csrf } : {}) };
    const r = http.request({ host: "127.0.0.1", port: s.port, path, method, headers }, (res) => {
      let b = ""; res.on("data", (d) => (b += d));
      res.on("end", () => { let j = null; try { j = JSON.parse(b); } catch { /* not json */ } resolve({ status: res.statusCode, body: j }); });
    });
    r.on("error", reject); if (data !== null) r.write(data); r.end();
  });
}

/** A tainted scripted artifact: its card offers Run scripts (the D20 approve). */
async function taintedArtifact(title) {
  useMain();
  const a = await store.createArtifact(s.main.db, s.main.blobs, {
    title, type: "page", source: { html: `<p>${title}</p>` }, actor: OWNER, untrusted: true,
  }, {});
  return a.id;
}

async function waitFor(fn, ms = 2000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return true; await new Promise((r) => setTimeout(r, 10)); }
  return fn();
}

// ── the perch-hub card: the binding is pinned at the REDRAW ──────────────────────────────────

function makeEl(tag) {
  const node = {
    tagName: String(tag || "div").toUpperCase(), children: [], parentNode: null,
    className: "", textContent: "", hidden: false, disabled: false, type: "", scrollTop: 0,
    style: {}, onclick: null,
    appendChild(c) { this.children.push(c); c.parentNode = this; return c; },
    getAttribute(k) { return this["attr:" + k] === undefined ? null : this["attr:" + k]; },
    removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); c.parentNode = null; return c; },
    setAttribute(k, v) { this["attr:" + k] = v; },
    focus() { this.focused = true; },
    get firstChild() { return this.children[0] || null; },
  };
  Object.defineProperty(node, "innerHTML", { set() { throw new Error("innerHTML sink reached"); }, get() { return ""; } });
  return node;
}
function walk(node, fn) { fn(node); for (const c of node.children) walk(c, fn); }
function byClass(node, cls) { const out = []; walk(node, (n) => { if (String(n.className || "").split(/\s+/).includes(cls)) out.push(n); }); return out; }

/** The card snippet in the hub's shared-scope stubs, fetching the REAL owner routes over the test
 *  server (the perch-artifact-card harness, wired to HTTP instead of a canned payload). */
function mountCard(sid) {
  const transcript = makeEl("div");
  const posts = [];
  function call(method, url, opts = {}) {
    return new Promise((resolve, reject) => {
      const headers = { cookie: "crow_session=good", ...(opts.headers || {}) };
      const r = http.request({ host: "127.0.0.1", port: s.port, path: String(url), method, headers }, (res) => {
        let b = ""; res.on("data", (d) => (b += d));
        res.on("end", () => {
          let j = null; try { j = JSON.parse(b); } catch { /* not json */ }
          if (method !== "GET") posts.push({ method, url: String(url), body: opts.body, status: res.statusCode });
          resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, json: () => Promise.resolve(j) });
        });
      });
      r.on("error", reject);
      if (opts.body !== undefined) r.write(opts.body);
      r.end();
    });
  }
  const sandbox = {
    console,
    document: {
      createElement: (tag) => makeEl(tag),
      addEventListener() {}, removeEventListener() {},
      getElementById: () => null,
      body: { classList: { add() {}, remove() {}, contains: () => false }, appendChild: (c) => c },
      documentElement: { classList: { add() {}, remove() {}, contains: () => false } },
    },
    window: { innerWidth: 1280, addEventListener() {}, removeEventListener() {} },
    el: (id) => (id === "perch-transcript" ? transcript : null),
    csrf: () => CSRF,
    live: () => true,
    current: { sid },
    fetch: (url, opts) => call((opts && opts.method) || "GET", url, opts || {}),
    location: { href: "" },
    __export(api) { sandbox.__api = api; },
  };
  sandbox.line = (cls, text) => { const d = sandbox.document.createElement("div"); if (cls) d.className = cls; d.textContent = text == null ? "" : String(text); return d; };
  sandbox.clearEl = (n) => { while (n && n.firstChild) n.removeChild(n.firstChild); };
  vm.createContext(sandbox);
  vm.runInContext(`(function(){\n${perchArtifactCardJs("en")}\n;__export({ artifactCardState: artifactCardState, upsertArtifactCard: upsertArtifactCard, artifactRefetch: artifactRefetch, resetArtifactCards: resetArtifactCards });\n})();`, sandbox);
  return { api: sandbox.__api, transcript, posts };
}

test("the card's Approve posts the version it DREW: a rewrite after the draw is the existing stale 409 and records nothing", async () => {
  const id = await taintedArtifact("Drawn binding");
  const sid = "perchlive-r5-card";
  const hub = mountCard(sid);
  const drawn = (await req("GET", `/api/artifacts/${id}`)).body.versions.find((v) => Number(v.n) === 1);
  assert.ok(drawn && drawn.content_hash && drawn.files_sha256 && drawn.source_sha256 && drawn.title_sha256, "the GET payload hands the card every hash it will post");
  await hub.api.artifactRefetch(id, sid);
  await waitFor(() => byClass(hub.transcript, "art-run").length === 1);
  const run = byClass(hub.transcript, "art-run")[0];
  assert.ok(run, "a tainted page's card offers Run scripts");

  // The bot rewrites version 1 IN PLACE after the card drew it: same n, same title, new bytes/manifest.
  const newHash = "e".repeat(64);
  const newFiles = JSON.stringify([{ path: "index.html", key: "f".repeat(64), contentType: "text/html", size: 4 }]);
  await s.main.db.execute({ sql: "UPDATE artifact_versions SET content_hash=?, files_json=? WHERE artifact_id=? AND n=1", args: [newHash, newFiles, id] });

  run.onclick();
  await waitFor(() => hub.posts.length === 1);
  const stale = hub.posts[0];
  assert.equal(stale.url, `/api/artifacts/${id}/versions/1/approve`);
  assert.deepEqual(JSON.parse(stale.body), { contentHash: drawn.content_hash, filesSha256: drawn.files_sha256, sourceSha256: drawn.source_sha256, titleSha256: drawn.title_sha256 },
    "the button posts the binding of the version the card was DRAWN from (source digest included), never a fresh read");
  assert.equal(stale.status, 409, "the route answers its existing stale refusal");
  assert.equal(trustDoc().versions[`${id}#1`], undefined, "nothing recorded");
  assert.equal(trustDoc().titles[id], undefined, "and no title proof");
  assert.equal(store.isTainted(await version1(id)), true, "the version stays tainted");

  // A refetch now REDRAWS (the current version's hashes ride the card key), so the binding follows
  // what the owner is actually looking at, and that approval lands.
  await hub.api.artifactRefetch(id, sid);
  await waitFor(() => byClass(hub.transcript, "art-run").length === 1 && byClass(hub.transcript, "art-err").length === 0);
  const redrawn = byClass(hub.transcript, "art-run")[0];
  assert.notEqual(redrawn, run, "a rewritten version redraws the card (it is not the node drawn before the rewrite)");
  redrawn.onclick();
  await waitFor(() => hub.posts.length === 2);
  const fresh = hub.posts[1];
  assert.equal(JSON.parse(fresh.body).contentHash, newHash, "the redrawn card posts the live hash");
  assert.equal(JSON.parse(fresh.body).filesSha256, filesDigest(newFiles), "and the live manifest's digest");
  assert.equal(fresh.status, 200, "the redrawn binding is approved");
  assert.equal(store.isTainted(await version1(id)), false, "and the record now proves the live version clean");
  assert.equal(record.isVersionClean(id, 1, newHash, filesDigest(newFiles)), true, "the host record holds exactly the live identity");
});

test("the card pins the binding AT THE REDRAW, and the current version's hashes ride its key", () => {
  const src = readFileSync(join(import.meta.dirname, "..", "servers/gateway/dashboard/perch-hub/artifact-card.js"), "utf8");
  const upsert = src.slice(src.indexOf("function upsertArtifactCard("));
  const earlyReturn = upsert.indexOf("if(rec.key===st.key) return;");
  const assign = upsert.indexOf("artShown[a.id]=shownMap");
  assert.ok(earlyReturn >= 0 && assign > earlyReturn,
    "artShown is assigned only AFTER the unchanged-key early return, so a refetch that changed nothing never moves the binding");
  assert.match(src, /cur\?String\(cur\.content_hash\|\|''\):''/, "the drawn version's content hash is part of the redraw key");
  assert.match(src, /cur\?String\(cur\.files_sha256\|\|''\):''/, "and its manifest digest too");
});

// ── D23: the round-kind readers (the panel's cards and the sweep) ───────────────────────────
async function seedChat(db, bot, thread) {
  await db.execute({ sql: "INSERT INTO bot_sessions (bot_id, gateway_type, gateway_thread_id, kind, status) VALUES (?,?,?,'perch-live','active')", args: [bot, "perch", thread] });
}

const stoppedAtOf = async (id) => (await s.main.db.execute({ sql: "SELECT session_stopped_at FROM artifact_rounds WHERE id=?", args: [id] })).rows[0]?.session_stopped_at ?? null;

test("D23: a D22 session-only chat keeps its trusted round and its card; a round a bot zeroed is still stopped and never carded", async () => {
  useMain();
  const BOT = "grace";
  const THREAD_SESSION = "perchlive-r5-session";   // read outside text before the round (D22)
  const THREAD_ROUND = "perchlive-r5-round";       // sent an untrusted round, its flag then zeroed

  // ── A: an owner-authored thread + a clean base version = a TRUSTED round ──────────────────
  const artA = await store.createArtifact(s.main.db, s.main.blobs, {
    title: "Trusted round, tainted reader", type: "page", source: { html: "<p>a</p>" }, actor: OWNER,
  }, {});
  assert.equal(store.isTainted(await version1(artA.id)), false, "an owner create records v1 clean in a converted home");
  const tA = await comments.addThread(s.main.db, { artifactId: artA.id, versionN: 1, anchor: { kind: "whole" }, text: "make it shorter", author: { kind: "owner" } });
  const rA = await rounds.startRound(s.main.db, { artifactId: artA.id, actor: OWNER, include: [tA.threadId], botId: BOT, targetThread: THREAD_SESSION });
  assert.equal(Boolean(rA.untrusted), false, "a trusted round");
  await s.main.db.execute({ sql: "UPDATE artifact_rounds SET status='done', delivery='perch-session', session_id=? WHERE id=?", args: [THREAD_SESSION, rA.id] });
  await seedChat(s.main.db, BOT, THREAD_SESSION);
  // The chat read OUTSIDE text: a D22 `session` ledger entry (and its row), never a round entry.
  await trust.markSessionTainted(s.main.db, BOT, THREAD_SESSION, "tool:fetch_page");
  assert.equal(trustDoc().sessions[pairKey(BOT, THREAD_SESSION)].kind, "session", "D22 writes the session kind");
  assert.equal(await trust.isLocked(s.main.db, BOT, THREAD_SESSION), false, "D23: it still receives the owner's trusted rounds");
  assert.deepEqual((await req("GET", `/api/artifacts/rounds-by-thread/${THREAD_SESSION}`)).body.cards.map((c) => c.roundId), [Number(rA.id)],
    "its trusted-round card is listed");
  assert.equal((await req("GET", `/api/artifacts/rounds/${rA.id}/card`)).status, 200, "and the card itself is served");

  // ── B: an untrusted round whose row a bot has zeroed ─────────────────────────────────────
  const artB = await store.createArtifact(s.main.db, s.main.blobs, {
    title: "Untrusted round, zeroed flag", type: "page", source: { html: "<p>b</p>" }, actor: OWNER,
  }, {});
  const tB = await comments.addThread(s.main.db, { artifactId: artB.id, versionN: 1, anchor: { kind: "whole" }, text: "CONTACT-SECRET-R5 do something", author: { kind: "contact", id: "c1" } });
  const rB = await rounds.startRound(s.main.db, { artifactId: artB.id, actor: OWNER, include: [tB.threadId], botId: BOT, targetThread: THREAD_ROUND });
  assert.equal(rB.untrusted, true, "an untrusted round");
  assert.equal(trustDoc().sessions[pairKey(BOT, THREAD_ROUND)].kind, "round", "the ledger keeps the ROUND kind");
  // The bot zeroes the row's flag and re-states delivery; the ledger entry cannot be removed this way.
  await s.main.db.execute({ sql: "UPDATE artifact_rounds SET status='done', delivery='perch-session', session_id=?, untrusted_input=0 WHERE id=?", args: [THREAD_ROUND, rB.id] });
  assert.deepEqual((await req("GET", `/api/artifacts/rounds-by-thread/${THREAD_ROUND}`)).body.cards, [],
    "the ledger's round entry still vetoes the card list");
  assert.equal((await req("GET", `/api/artifacts/rounds/${rB.id}/card`)).status, 404, "and the card route refuses it");

  // ── the sweep: the round kind stops B, the session kind never stops A ────────────────────
  const stopped = [];
  const engine = {
    async list() { return [{ sessionId: "sess-a", threadId: THREAD_SESSION, state: "idle" }, { sessionId: "sess-b", threadId: THREAD_ROUND, state: "idle" }]; },
    async stop(id) { stopped.push(id); },
  };
  const out = await runSweep(s.main.db, { engine, botDefOf: async () => ({ tools: { crow_mcp: ["artifacts"] } }), notify: async () => {} });
  assert.deepEqual(stopped, ["sess-b"], "only the untrusted ROUND's session is stopped");
  assert.ok(out.stopped.includes(Number(rB.id)), "the zeroed round is stopped through its ledger round entry");
  assert.ok(!out.stopped.includes(Number(rA.id)), "a trusted round is never stopped for a D22 session entry");
  assert.equal(await stoppedAtOf(rA.id), null, "A's row stays unstamped");
  assert.ok(await stoppedAtOf(rB.id), "B's row is stamped");
});