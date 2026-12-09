/**
 * The HOME LOCATION context line on CHAT and VOICE turns — and only on the owner's own (design 23e
 * §2 I1/I2, Q1a, Q5a; Review Focus 1).
 *
 * Chat: `servers/gateway/routes/chat.js` builds the line from the `ownerTurn` the dashboard's own
 * local-password rule decides (an SSO peer session, a signed peer request or a request from this
 * machine is never one) and hands it to `stampLatestUserTurn`, which rewrites the MODEL REQUEST only:
 * the `chat_messages` row keeps the owner's raw words without it.
 *
 * Voice: `servers/gateway/voice/turn.js` adds it when `!isRelayTurn(opts) && opts.ownerTurn === true`
 * and the transcript is about a place — appended to the turn's context line and its echo guard, so
 * the saved conversation keeps the plain transcript. The kiosk display's turn is the owner's own
 * (Q5a); the kiosk's internal turn check passes `ownerTurn: false`; a relay turn never gets it.
 *
 * NEVER: the model router (`injectCompanionTurnContext`, `completeText`), the pi bridge
 * (Gmail/Discord), `job_runner` or the session summary — pinned by reading their import lines.
 *
 * Every fixture place is `123 Placeholder St, Exampletown, EX 00000` (public-repo hygiene).
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import { WebSocket, WebSocketServer } from "ws";
import { createClient } from "@libsql/client";
import { markFromLaptop } from "./helpers/off-box.js";
import { harness } from "./fixtures/voice-turn-harness.mjs";

const REPO = new URL("..", import.meta.url).pathname;
const root = mkdtempSync(join(tmpdir(), "home-location-injection-"));
const CROW_HOME = join(root, "home");
const DATA = join(root, "data");
// A scratch instance: the chat route reads this home's `secrets/home-location.json`, and its DB is ours.
process.env.CROW_HOME = CROW_HOME;
process.env.CROW_DATA_DIR = DATA;
delete process.env.CROW_DB_PATH;
process.env.CROW_TASKS_DB_PATH = join(DATA, "tasks.db");
mkdirSync(CROW_HOME, { recursive: true });

/** The one fixture place this suite uses. */
const PLACE = Object.freeze({ street: "123 Placeholder St", city: "Exampletown", region: "EX", postal: "00000" });
const CITY_LINE = "[Home] The owner's home location: Exampletown, EX 00000.";
const NO_LINE = "[Home] No home location is saved. Ask the owner once for a city or ZIP; do not guess a place.";
const PLACE_TEXT = "what's the weather near me";

const OWNER_RAW = "owner-session-injection";
const SSO_RAW = "sso-session-injection";

let homeLocation;   // servers/shared/home-location.js
let db;
let chatServer;
let chatBase;
let conversationId;
let modelServer;
let modelBase;
let modelBodies = [];

/** A fake OpenAI-compatible model: records every request body, answers one short SSE round. */
async function listenModel() {
  const bodies = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      try { bodies.push(JSON.parse(body)); } catch { bodies.push(null); }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "Ok." } }] })}\n\n`);
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { server, bodies, base: `http://127.0.0.1:${server.address().port}` };
}

const cookie = (raw) => ({ cookie: `crow_session=${raw}`, "content-type": "application/json" });

before(async () => {
  execFileSync(process.execPath, ["scripts/init-db.js"], { env: { ...process.env }, stdio: "pipe", cwd: REPO });
  homeLocation = await import("../servers/shared/home-location.js");
  const { createDbClient } = await import("../servers/db.js");
  const { DASHBOARD_SESSION_FAMILY, mintStoreToken } = await import("../servers/gateway/token-store.js");

  modelServer = await listenModel();
  modelBodies = modelServer.bodies;
  modelBase = modelServer.base;

  db = createDbClient();
  await db.execute({
    sql: `INSERT INTO providers (id, base_url, host, models, disabled, lamport_ts, instance_id)
          VALUES (?, ?, 'local', ?, 0, 1, 'test-instance')`,
    args: ["home-model", `${modelBase}/v1`, JSON.stringify([{ id: "m", task: "chat" }])],
  });
  // Two REAL dashboard sessions: the owner's own (scopes "dashboard") and a peer-minted SSO one.
  for (const [raw, scopes] of [[OWNER_RAW, "dashboard"], [SSO_RAW, "dashboard sso"]]) {
    const stored = await mintStoreToken(db, DASHBOARD_SESSION_FAMILY, raw);
    await db.execute({
      sql: "INSERT INTO oauth_tokens (token, token_type, client_id, scopes, expires_at) VALUES (?, 'access', 'dashboard', ?, datetime('now', '+1 hour'))",
      args: [stored, scopes],
    });
  }

  const { default: chatRouter } = await import("../servers/gateway/routes/chat.js");
  const app = express();
  app.use(express.json());
  // Out of scope here, load-bearing for a chat turn: on this Node `req.on("close")` fires when the
  // request BODY completes, which would abort the generation before its first model call.
  app.use((req, _res, next) => {
    const realOn = req.on.bind(req);
    req.on = (event, fn) => (event === "close" ? req : realOn(event, fn));
    next();
  });
  // dashboard/index.js's rails: the session names the request; a test request is from loopback, so
  // `x-test-from: laptop` plants the off-box peer class the owner rule reads (tests/helpers/off-box.js).
  app.use(chatRouter((req, res, next) => {
    const m = /(?:^|;\s*)crow_session=([^;]+)/.exec(req.headers.cookie || "");
    if (!m) return res.status(401).json({ error: "unauthorized" });
    req.dashboardSession = decodeURIComponent(m[1]);
    if (req.headers["x-test-from"] === "laptop") markFromLaptop(req);
    next();
  }));
  chatServer = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
  chatBase = `http://127.0.0.1:${chatServer.address().port}`;

  const conv = await (await fetch(`${chatBase}/api/chat/conversations`, {
    method: "POST", headers: cookie(OWNER_RAW), body: JSON.stringify({ title: "home", provider: "home-model", model: "m" }),
  })).json();
  assert.equal(conv.provider, "home-model", JSON.stringify(conv));
  conversationId = conv.id;
});

after(() => {
  chatServer?.close();
  modelServer?.server?.close();
  try { db?.close?.(); } catch { /* already closed */ }
  try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
});

/** The user message the fake model was sent last (the turn's own request). */
function lastUserMessage() {
  const sent = modelBodies.at(-1);
  assert.ok(sent && Array.isArray(sent.messages), "the model was called");
  return sent.messages.filter((m) => m.role === "user").at(-1);
}

/** One dashboard chat turn as the given session; returns the SSE body. */
async function chatTurn(raw, text, { laptop = true } = {}) {
  const before = modelBodies.length;
  const res = await fetch(`${chatBase}/api/chat/conversations/${conversationId}/messages`, {
    method: "POST",
    headers: { ...cookie(raw), ...(laptop ? { "x-test-from": "laptop" } : {}) },
    body: JSON.stringify({ content: text }),
  });
  const body = await res.text();
  assert.equal(modelBodies.length, before + 1, `the turn reached the model: ${body}`);
  return body;
}

// ─── chat ───────────────────────────────────────────────────────────────────

test("chat: the owner's own place turn carries the line in the MODEL REQUEST; chat_messages keeps the raw words", async () => {
  homeLocation.writeHomeLocation({ crowHome: CROW_HOME }, PLACE);
  const body = await chatTurn(OWNER_RAW, PLACE_TEXT);
  assert.match(body, /event: content/, body);

  const user = lastUserMessage();
  assert.ok(user.content.includes(CITY_LINE), user.content);
  assert.ok(user.content.startsWith(PLACE_TEXT), "the owner's own words are still the message: " + user.content);
  assert.equal(user.content.includes(PLACE.street), false, "Q1a: a weather question gets the city and ZIP only");

  const stored = (await db.execute({
    sql: "SELECT content FROM chat_messages WHERE conversation_id = ? AND role = 'user' ORDER BY id DESC LIMIT 1",
    args: [conversationId],
  })).rows[0];
  assert.equal(stored.content, PLACE_TEXT, "the stored row is the owner's raw words, without the line");
});

test("chat: a non-place owner turn gets no line", async () => {
  await chatTurn(OWNER_RAW, "summarise this email");
  const user = lastUserMessage();
  assert.equal(user.content.includes("[Home]"), false, user.content);
});

test("chat: an SSO session and a request from this machine are not the owner's turn — no line", async () => {
  homeLocation.writeHomeLocation({ crowHome: CROW_HOME }, PLACE);

  // A peer-minted SSO session (scopes "dashboard sso") signing in from the owner's laptop.
  await chatTurn(SSO_RAW, PLACE_TEXT);
  let user = lastUserMessage();
  assert.equal(user.content.includes("[Home]"), false, "SSO: " + user.content);
  assert.ok(user.content.startsWith(PLACE_TEXT));

  // The owner's real session, but the request starts on this box (self-origin is never the owner's turn).
  await chatTurn(OWNER_RAW, PLACE_TEXT, { laptop: false });
  user = lastUserMessage();
  assert.equal(user.content.includes("[Home]"), false, "this machine: " + user.content);

  // And the stored rows are the raw words either way.
  const rows = (await db.execute({
    sql: "SELECT content FROM chat_messages WHERE conversation_id = ? AND role = 'user' ORDER BY id DESC LIMIT 2",
    args: [conversationId],
  })).rows;
  for (const row of rows) assert.equal(row.content, PLACE_TEXT);
});

test("chat: no saved location on the owner's place turn asks once (the §4 line)", async () => {
  homeLocation.clearHomeLocation({ crowHome: CROW_HOME });
  await chatTurn(OWNER_RAW, PLACE_TEXT);
  const user = lastUserMessage();
  assert.ok(user.content.includes(NO_LINE), user.content);
  // and it never guesses a place
  assert.equal(/Placeholder|Exampletown/.test(user.content), false, user.content);
});

// ─── voice (the shared turn runner) ─────────────────────────────────────────

test("voice: a kiosk owner turn carries the line in the model request, never in the saved conversation", async () => {
  homeLocation.writeHomeLocation({ crowHome: CROW_HOME }, PLACE);
  const h = harness();
  const r = await h.runner.runVoiceTurn({ db: {}, device: h.device, transcript: PLACE_TEXT, sink: h.sink, ownerTurn: true });
  assert.equal(r.transcript, PLACE_TEXT);
  const user = h.log[0].messages.at(-1);
  assert.equal(user.role, "user");
  assert.ok(user.content.includes(CITY_LINE), user.content);
  assert.ok(user.content.includes(PLACE_TEXT));
  const saved = h.runner.convo.get(h.device.id);
  assert.equal(saved.find((m) => m.role === "user").content, PLACE_TEXT, "the saved conversation keeps the plain transcript");
});

test("voice: a relay turn never carries it, even when the caller marks ownerTurn", async () => {
  homeLocation.writeHomeLocation({ crowHome: CROW_HOME }, PLACE);
  const h = harness();
  await h.runner.runVoiceTurn({ db: {}, device: h.device, transcript: PLACE_TEXT, sink: h.sink, ownerTurn: true, relayThreadId: "thread-1" });
  assert.equal(h.log[0].messages.at(-1).content.includes("[Home]"), false, h.log[0].messages.at(-1).content);

  // An answer relay (the bot's own words, spoken back) is no relay-free exception either.
  const answer = harness();
  await answer.runner.runVoiceTurn({ db: {}, device: answer.device, transcript: PLACE_TEXT, sink: answer.sink, ownerTurn: true, relayThreadId: "thread-1", relayKind: "answer" });
  for (const sent of answer.log) assert.equal(JSON.stringify(sent.messages).includes("[Home]"), false);
});

test("voice: a turn that is not marked the owner's gets no line", async () => {
  homeLocation.writeHomeLocation({ crowHome: CROW_HOME }, PLACE);
  const h = harness();
  await h.runner.runVoiceTurn({ db: {}, device: h.device, transcript: PLACE_TEXT, sink: h.sink });
  assert.equal(h.log[0].messages.at(-1).content.includes("[Home]"), false, h.log[0].messages.at(-1).content);
});

test("voice: no saved location on an owner place turn asks once, and a non-place turn gets nothing", async () => {
  homeLocation.clearHomeLocation({ crowHome: CROW_HOME });
  const missing = harness();
  await missing.runner.runVoiceTurn({ db: {}, device: missing.device, transcript: PLACE_TEXT, sink: missing.sink, ownerTurn: true });
  assert.ok(missing.log[0].messages.at(-1).content.includes(NO_LINE), missing.log[0].messages.at(-1).content);

  homeLocation.writeHomeLocation({ crowHome: CROW_HOME }, PLACE);
  const plain = harness();
  await plain.runner.runVoiceTurn({ db: {}, device: plain.device, transcript: "summarise this email", sink: plain.sink, ownerTurn: true });
  assert.equal(plain.log[0].messages.at(-1).content.includes("[Home]"), false);
});

// ─── the kiosk's own surfaces (Q5a: the display turn is the owner's; the turn check is not) ──

test("kiosk: a display turn is the owner's own (line in the model request); the internal turn check is not", async () => {
  homeLocation.writeHomeLocation({ crowHome: CROW_HOME }, PLACE);

  const { createKioskRuntime, TURN_CHECK_DEVICE } = await import("../bundles/kiosk/server/runtime.js");
  const { wrapPcmAsWav } = await import("../servers/gateway/voice/turn-helpers.js");
  const deviceStore = await import("../servers/shared/device-store.js");
  const raw = createClient({ url: "file::memory:" });
  await raw.execute("CREATE TABLE dashboard_settings (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT)");
  await raw.execute("CREATE TABLE pi_bot_defs (bot_id TEXT PRIMARY KEY, display_name TEXT, definition TEXT, enabled INTEGER)");
  const kdb = () => ({ execute: (q) => raw.execute(q), close() {} });
  const settings = new Map();

  // The REAL voice turn runner (the shared harness), so the line is asserted where the model reads it.
  const h = harness();
  h.deps.createSttAdapter = async () => ({ transcribe: async () => ({ text: PLACE_TEXT }) });
  const calls = [];
  const runtime = createKioskRuntime({
    Router: express.Router, json: express.json, WebSocketServer,
    isAllowedNetwork: () => true,
    isRelayed: () => false,
    csrfMiddleware: (req, res, next) => next(),
    openDb: kdb, deviceStore,
    settings: { readSetting: async (_d, k) => settings.get(k) ?? null, writeSetting: async (_d, k, v) => { settings.set(k, v); } },
    voice: {
      runVoiceTurn: (o) => { calls.push(o); return h.runner.runVoiceTurn(o); },
      speakText: async () => true,
    },
    sttWarmup: async () => {},
    resolveDisplayBird: async () => ({ species: "crow", seed: 0, mood: "happy", outfit: null, source: "default" }),
    themeCss: () => ":root{--k-sky:#eef1f3}",
    files: { publicDir: new URL("../bundles/kiosk/public/", import.meta.url).pathname, birdSvgPath: new URL("../bundles/ramble/server/bird-svg.cjs", import.meta.url).pathname },
    announceToken: { validate: async (_d, t) => t === "ann-ok" },
    helloTimeoutMs: 300,
    wrapPcmAsWav,
    log: () => {},
  });
  const app = express();
  app.use(runtime.router((req, res, next) => next()));
  const srv = http.createServer(app);
  runtime.attachUpgrade(srv);
  const sockets = new Set();
  srv.on("connection", (c) => { sockets.add(c); c.on("close", () => sockets.delete(c)); });
  const closeSrv = srv.close.bind(srv);
  srv.close = (cb) => { for (const c of sockets) c.destroy(); return closeSrv(cb); };
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${srv.address().port}`;

  let ws = null;
  try {
    // A real paired display: hello, then one spoken turn (the audio path, the way a kiosk asks).
    const { token } = await deviceStore.pairDevice(kdb(), { id: "kiosk-home", name: "home", device_kind: "kiosk" });
    await deviceStore.updateDeviceProfiles(kdb(), "kiosk-home", { bound_bot_id: "household" });
    ws = new WebSocket(`${base.replace("http", "ws")}/api/kiosk/session`);
    const msgs = [];
    await new Promise((r) => ws.on("open", r));
    ws.on("message", (d, bin) => { if (!bin) msgs.push(JSON.parse(d.toString())); });
    ws.send(JSON.stringify({ type: "hello", device_id: "kiosk-home", token, caps: {} }));
    for (let i = 0; i < 100 && !msgs.some((m) => m.type === "ready"); i++) await new Promise((r) => setTimeout(r, 10));
    assert.ok(msgs.some((m) => m.type === "ready"), "the display session opened");

    const beforeDisplay = calls.length;
    ws.send(JSON.stringify({ type: "turn_start", turn_id: "home-1" }));
    ws.send(Buffer.alloc(8000));
    ws.send(JSON.stringify({ type: "turn_end" }));
    for (let i = 0; i < 200 && calls.length === beforeDisplay; i++) await new Promise((r) => setTimeout(r, 10));
    const display = calls.find((c) => c.device.id === "kiosk-home");
    assert.ok(display, "the display turn ran");
    assert.equal(display.ownerTurn, true, "Q5a: a display turn is the owner's own");
    const displayRequest = h.log.map((x) => x.messages.at(-1)).find((m) => String(m.content).includes(PLACE_TEXT));
    assert.ok(displayRequest, "the display turn's transcript reached the model");
    assert.ok(String(displayRequest.content).includes(CITY_LINE), String(displayRequest.content));

    // The post-deploy turn check: fixed sentences on a display that does not exist, never the owner's turn.
    const beforeCheck = calls.length;
    const check = await fetch(`${base}/api/kiosk/internal/turn-check`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer ann-ok" },
      body: JSON.stringify({ bot_id: "household" }),
    });
    assert.equal(check.status, 200);
    await check.json();
    const checks = calls.slice(beforeCheck).filter((c) => c.device.id === TURN_CHECK_DEVICE);
    assert.ok(checks.length > 0, "the turn check ran its sentences");
    for (const c of checks) assert.equal(c.ownerTurn, false, "the turn check is nobody's own words");
  } finally {
    try { ws?.terminate(); } catch { /* already gone */ }
    runtime.stop();
    await new Promise((r) => srv.close(() => r()));
    try { await raw.close(); } catch { /* in-memory */ }
  }
});

// ─── never: the router, the bridge, job_runner, completeText, the session summary ──

/** The import specifiers a module statically imports/exports-from or dynamically imports. */
function importSpecifiers(src) {
  const specs = [];
  for (const m of src.matchAll(/^\s*(?:import|export)\b[^;]*?\bfrom\s*["']([^"']+)["']/gm)) specs.push(m[1]);
  for (const m of src.matchAll(/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g)) specs.push(m[1]);
  for (const m of src.matchAll(/\brequire\s*\(\s*["']([^"']+)["']\s*\)/g)) specs.push(m[1]);
  return specs;
}

test("never: the router (and completeText), the pi bridge, job_runner and the session summary do not import home-location", () => {
  const files = [
    ["the model router (and the module that exports completeText)", "servers/gateway/routes/llm-router.js"],
    ["the pi bridge (Gmail/Discord)", "scripts/pi-bots/bridge.mjs"],
    ["job_runner", "scripts/pi-bots/job_runner.mjs"],
    ["the session summary", "servers/gateway/perch/session-summary.js"],
  ];
  for (const [what, rel] of files) {
    const src = readFileSync(new URL(`../${rel}`, import.meta.url), "utf8");
    const specs = importSpecifiers(src);
    assert.ok(specs.length > 0, `${what}: the import lines were read`);
    for (const spec of specs) {
      assert.equal(/home-location(?:\.js)?$/.test(spec), false, `${what} imports ${spec}`);
    }
    assert.equal(src.includes("home-location"), false, `${what} never names the home-location module`);
    assert.equal(src.includes("homeContext"), false, `${what} never builds the home line`);
  }
  // The claim in that test's title, checked rather than assumed: completeText lives in the router.
  const router = readFileSync(new URL("../servers/gateway/routes/llm-router.js", import.meta.url), "utf8");
  assert.match(router, /export async function completeText\b/);
});