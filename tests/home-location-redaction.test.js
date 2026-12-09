/**
 * The HOME LOCATION's COPIES (design 23e §6, C1; owner decisions Q1a, Q3a, Q4a — Review Focus 2 and
 * 4). Every gateway write a model's (or a person's) text can reach stores `[home address]` instead
 * of the owner's street, and a tool whose ARGS carry the street is refused with the design's one
 * fixed sentence.
 *
 * What is covered here, one assertion block each:
 *   - the pure half: `redactHome` / `carriesHome` (`servers/shared/home-location.js`);
 *   - the chat rows written to `chat_messages` (the live stream is NOT redacted — Q4a);
 *   - the session summary: the transcript sent to the model AND the summary stored + synced;
 *   - the voice hand-off `task`;
 *   - the refusals: `crow_store_memory`, `crow_update_memory`, `board_create_item`,
 *     `board_update_item`, `board_report_result`, and a `crow_web_search` whose query carries the
 *     FULL street (Q3a — city and ZIP alone are allowed);
 *   - the gateway tool dispatch (the chat executor and the voice turn): ANY call whose args carry the
 *     street is refused before it runs, while the city and ZIP alone runs;
 *   - a `chat_messages` tool_calls row whose argument value splits the street over a line break, and
 *     the voice conversation's saved copy (the caller's own message objects are never mutated);
 *   - the notification builder and `project_audit_log`;
 *   - a city-only location (Review Focus 4: it is not the secret, so nothing is redacted);
 *   - that the gateway installs the guard its bot-reachable writers ask (`servers/shared/home-guard.js`).
 *
 * The writers are bot-reachable servers and may not import the store, so they call the import-free
 * seam and the HOST installs it: this file installs it exactly as `servers/gateway/index.js` does.
 *
 * Every fixture place is `123 Placeholder St, Exampletown, EX 00000` (public-repo hygiene).
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import Database from "better-sqlite3";
import express from "express";
import { markFromLaptop } from "./helpers/off-box.js";
import { markBotDefPreEra } from "./helpers/bot-def-pre-era.mjs";
import { harness } from "./fixtures/voice-turn-harness.mjs";
import { VOICE_HANDOFFS_DDL } from "../scripts/migrations/0018-voice-handoffs.mjs";

const REPO = new URL("..", import.meta.url).pathname;
const root = mkdtempSync(join(tmpdir(), "home-location-redaction-"));
const CROW_HOME = join(root, "home");
const DATA = join(root, "data");
// A scratch instance: the store reads THIS home's `secrets/home-location.json`, and its DB is ours.
process.env.CROW_HOME = CROW_HOME;
process.env.CROW_DATA_DIR = DATA;
delete process.env.CROW_DB_PATH;
process.env.CROW_TASKS_DB_PATH = join(DATA, "tasks.db");
mkdirSync(CROW_HOME, { recursive: true });
// The hand-off test seeds a raw (unsealed) bot definition row, which only a home that predates the
// definition seal accepts (tests/helpers/bot-def-pre-era.mjs).
markBotDefPreEra(CROW_HOME);
const DB_FILE = join(DATA, "crow.db");

/** The one fixture place this suite uses. */
const PLACE = Object.freeze({ street: "123 Placeholder St", city: "Exampletown", region: "EX", postal: "00000" });
const PLACEHOLDER = "[home address]";
const REFUSAL = "the home location cannot be written or sent by a tool";

let homeLocation;   // servers/shared/home-location.js
let guard;          // servers/shared/home-guard.js
let db;
let chatServer;
let chatBase;
let conversationId;
let modelServer;
let modelBodies = [];
let modelReply = "Ok.";
/** One scripted SSE reply per request (an array of data objects); empty means "one `modelReply` chunk". */
let modelScript = [];

const OWNER_RAW = "owner-session-redaction";
const cookie = (raw) => ({ cookie: `crow_session=${raw}`, "content-type": "application/json" });

const writePlace = () => homeLocation.writeHomeLocation({ crowHome: CROW_HOME }, PLACE);

/** A fake OpenAI-compatible model: records every request body, answers with `modelReply`. */
async function listenModel() {
  const bodies = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      try { bodies.push(JSON.parse(body)); } catch { bodies.push(null); }
      res.writeHead(200, { "content-type": "text/event-stream" });
      const events = modelScript.shift() || [{ choices: [{ delta: { content: modelReply } }] }];
      for (const ev of events) res.write(`data: ${JSON.stringify(ev)}\n\n`);
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { server, bodies, base: `http://127.0.0.1:${server.address().port}` };
}

before(async () => {
  execFileSync(process.execPath, ["scripts/init-db.js"], { env: { ...process.env }, stdio: "pipe", cwd: REPO });
  homeLocation = await import("../servers/shared/home-location.js");
  guard = await import("../servers/shared/home-guard.js");
  const { createDbClient } = await import("../servers/db.js");
  const { DASHBOARD_SESSION_FAMILY, mintStoreToken } = await import("../servers/gateway/token-store.js");

  // The HOST's install — the same call servers/gateway/index.js makes at boot.
  assert.equal(homeLocation.installHomeGuardSeam({ crowHome: () => CROW_HOME }), true, "the guard seam installs once");
  writePlace();

  modelServer = await listenModel();
  modelBodies = modelServer.bodies;

  db = createDbClient();
  await db.execute({
    sql: `INSERT INTO providers (id, base_url, host, models, disabled, lamport_ts, instance_id)
          VALUES (?, ?, 'local', ?, 0, 1, 'test-instance')`,
    args: ["home-model", `${modelServer.base}/v1`, JSON.stringify([{ id: "m", task: "chat" }])],
  });
  const stored = await mintStoreToken(db, DASHBOARD_SESSION_FAMILY, OWNER_RAW);
  await db.execute({
    sql: "INSERT INTO oauth_tokens (token, token_type, client_id, scopes, expires_at) VALUES (?, 'access', 'dashboard', 'dashboard', datetime('now', '+1 hour'))",
    args: [stored],
  });

  const { default: chatRouter } = await import("../servers/gateway/routes/chat.js");
  const app = express();
  app.use(express.json());
  // Load-bearing on this Node: `req.on("close")` fires when the request BODY completes, which would
  // abort the generation before its first model call.
  app.use((req, _res, next) => {
    const realOn = req.on.bind(req);
    req.on = (event, fn) => (event === "close" ? req : realOn(event, fn));
    next();
  });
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

/** One dashboard chat turn; returns the SSE body. */
async function chatTurn(text) {
  const before = modelBodies.length;
  const res = await fetch(`${chatBase}/api/chat/conversations/${conversationId}/messages`, {
    method: "POST",
    headers: { ...cookie(OWNER_RAW), "x-test-from": "laptop" },
    body: JSON.stringify({ content: text }),
  });
  const body = await res.text();
  assert.equal(modelBodies.length, before + 1, `the turn reached the model: ${body}`);
  return body;
}

/** One in-memory MCP client over a server factory (the repo's usual recipe). */
async function mcpClient(server) {
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "1" });
  await Promise.all([server.connect(b), client.connect(a)]);
  return client;
}

const textOf = (r) => (r.content || []).map((c) => c.text).join("\n");

// ─── the pure half: redaction and the deep scan ─────────────────────────────

test("redactHome: case, extra spaces, a tab and a pasted line break are all caught (Review Focus 4)", () => {
  const { redactHome } = homeLocation;
  for (const variant of [
    "You live at 123 Placeholder St.",
    "You live at 123  placeholder ST.",
    "You live at 123\tPlaceholder   St.",
    "You live at 123\nPlaceholder\nSt.",
    "YOU LIVE AT 123 PLACEHOLDER ST.",
  ]) {
    const out = redactHome(variant, PLACE);
    assert.ok(out.includes(PLACEHOLDER), `${variant} -> ${out}`);
    assert.equal(/placeholder\s+st/i.test(out), false, `${variant} -> ${out}`);
    assert.match(out, /^you live at \[home address\]\.$/i, out);
  }
  // Twice in one text: both go.
  assert.equal(redactHome("123 Placeholder St and 123 Placeholder St", PLACE), `${PLACEHOLDER} and ${PLACEHOLDER}`);
});

test("redactHome: the whole address becomes ONE placeholder; a longer address is not this one", () => {
  const { redactHome } = homeLocation;
  assert.equal(redactHome("1. He is at 123 Placeholder St, Exampletown, EX 00000 now.", PLACE),
    `1. He is at ${PLACEHOLDER} now.`);
  assert.equal(redactHome("123 Placeholder St,\nExampletown, EX 00000", PLACE), PLACEHOLDER);
  // Another address that merely starts the same way is left alone.
  assert.equal(redactHome("5123 Placeholder St", PLACE), "5123 Placeholder St");
  // A normalised suffix is the SAME address (USPS abbreviations and their expansions, both ways).
  assert.equal(redactHome("123 Placeholder Street", PLACE), PLACEHOLDER);
});

test("redactHome/carriesHome: USPS suffix and directional variants, punctuation and case (MED 1)", () => {
  const { redactHome, carriesHome } = homeLocation;
  for (const variant of [
    "123 Placeholder Street",
    "123 placeholder st.",
    "123, Placeholder St",
    "123 Placeholder\nSt",
  ]) {
    const out = redactHome(variant, PLACE);
    assert.ok(out.startsWith(PLACEHOLDER), `${variant} -> ${out}`);
    assert.equal(out.includes("Placeholder"), false, `${variant} -> ${out}`);
    assert.equal(carriesHome({ content: variant }, PLACE), true, variant);
  }
  // A saved compass word matches its full spelling and the reverse, each with an optional period.
  const directional = { ...PLACE, street: "123 N Placeholder Ave" };
  for (const variant of ["123 North Placeholder Avenue", "123 n. placeholder ave"]) {
    assert.equal(redactHome(variant, directional), PLACEHOLDER, variant);
    assert.equal(carriesHome({ content: variant }, directional), true, variant);
  }
  // A different number or a different street name is not this address.
  for (const other of ["124 Placeholder St", "123 Different St"]) {
    assert.equal(redactHome(other, PLACE), other);
    assert.equal(carriesHome({ content: other }, PLACE), false, other);
  }
});

test("redactHome/carriesHome: a saved unit still matches when it is dropped or moved (MED round 2)", () => {
  const { redactHome, carriesHome } = homeLocation;
  const unit = { ...PLACE, street: "123 N Placeholder St Apt 4" };
  for (const variant of [
    "123 North Placeholder Street Apt 4",   // already worked: normalised suffix, case
    "123 n. placeholder st., apt 4",        // normalised, punctuated (the period+comma run is LOW's too)
    "123 N Placeholder St",                 // the unit DROPPED
    "123 North Placeholder Street",         // ... and the suffix expanded too
    "Apt 4, 123 N Placeholder St",          // the unit MOVED to the front
  ]) {
    const out = redactHome(variant, unit);
    assert.ok(out.includes(PLACEHOLDER), `${variant} -> ${out}`);
    assert.equal(/placeholder\s+st/i.test(out), false, `${variant} -> ${out}`);
    assert.equal(carriesHome({ content: variant }, unit), true, variant);
  }
  // Moving the unit to the front redacts the BUILDING and leaves the unit as written.
  assert.equal(redactHome("Apt 4, 123 N Placeholder St", unit), `Apt 4, ${PLACEHOLDER}`);
  // A different house number is another address: neither the street nor its building matches.
  for (const other of ["1123 N Placeholder St", "124 N Placeholder St"]) {
    assert.equal(redactHome(other, unit), other);
    assert.equal(carriesHome({ content: other }, unit), false, other);
  }
  // A DIFFERENT unit at the same building still carries the home: the building is redacted and the
  // other unit is left as written — `[home address] Apt 45` (the building is what identifies it).
  assert.equal(redactHome("123 N Placeholder St Apt 45", unit), `${PLACEHOLDER} Apt 45`);
  assert.equal(carriesHome({ content: "123 N Placeholder St Apt 45" }, unit), true);
});

test("redactHome: every unit designator matches its other spelling, both ways (MED round 2)", () => {
  const { redactHome, carriesHome } = homeLocation;
  const pairs = [
    ["Apt", "Apartment", "4"], ["Ste", "Suite", "12"], ["Rm", "Room", "7"],
    ["Fl", "Floor", "2"], ["Bldg", "Building", "B"], ["No.", "Number", "9"], ["#", "#", "4B"],
  ];
  for (const [a, b, value] of pairs) {
    const saved = { ...PLACE, street: `123 Placeholder St ${a} ${value}` };
    const variants = [
      `123 Placeholder St ${a} ${value}`,
      `123 Placeholder St ${b} ${value}`,
    ];
    // A `#` unit is written both glued and spaced, and either way must match a saved "# 4B".
    if (a === "#") variants.push(`123 Placeholder St #${value}`);
    for (const variant of variants) {
      assert.equal(redactHome(variant, saved), PLACEHOLDER, `${saved.street}: ${variant}`);
      assert.equal(carriesHome({ content: variant }, saved), true, `${saved.street}: ${variant}`);
    }
    // The unit can be dropped: the building alone is still the saved street.
    assert.equal(redactHome("123 Placeholder St", saved), PLACEHOLDER, saved.street);
  }
  // A unit glued into ONE token when saved ("#4B") matches the spaced form in the text, and back.
  const glued = { ...PLACE, street: "123 Placeholder St #4B" };
  assert.equal(redactHome("123 Placeholder St # 4B", glued), PLACEHOLDER);
  assert.equal(redactHome("123 Placeholder St #4B", glued), PLACEHOLDER);
  assert.equal(redactHome("123 Placeholder St", glued), PLACEHOLDER);
  assert.equal(carriesHome({ content: "123 Placeholder St # 4B" }, glued), true);
});

test("redactHome: a run of periods and commas between words is one separator (LOW round 2)", () => {
  const { redactHome, carriesHome } = homeLocation;
  const unit = { ...PLACE, street: "123 N Placeholder St Apt 4" };
  for (const variant of [
    "123 N. Placeholder St., Apt 4",
    "123 N., Placeholder St., Apt 4",
    "123 N.. Placeholder St,, Apt 4",
    "123 N .,  Placeholder St .  Apt 4",
  ]) {
    assert.equal(redactHome(variant, unit), PLACEHOLDER, variant);
    assert.equal(carriesHome({ content: variant }, unit), true, variant);
  }
  // The one-character case is unchanged.
  assert.equal(redactHome("123, N Placeholder St", unit), PLACEHOLDER);
  assert.equal(redactHome("123.N Placeholder St", unit), PLACEHOLDER);
});

test("redactHome/carriesHome: a 10,000-character adversarial input answers in under 50 ms", () => {
  const { redactHome, carriesHome } = homeLocation;
  const unit = { ...PLACE, street: "123 N Placeholder St Apt 4" };
  // A fully matching prefix followed by a long punctuation run (the separator's backtracking hot
  // spot), then partial words and separator runs, padded to exactly 10,000 characters.
  const longRun = `123 N Placeholder${".".repeat(2500)}x`;
  const filler = " ., 123 N Place, St";
  const adversarial = (longRun + filler.repeat(Math.ceil(10000 / filler.length) + 1)).slice(0, 10000);
  assert.equal(adversarial.length, 10000);

  const started = process.hrtime.bigint();
  const out = redactHome(adversarial, unit);
  const refused = carriesHome({ content: adversarial }, unit);
  const ms = Number(process.hrtime.bigint() - started) / 1e6;

  assert.ok(ms < 50, `10,000 characters took ${ms.toFixed(1)} ms`);
  assert.equal(out, adversarial, "a partial address is not this address, so nothing is redacted");
  assert.equal(refused, false);
});

test("redactHome: no location, no street or a non-string leaves the value as it is", () => {
  const { redactHome } = homeLocation;
  assert.equal(redactHome("123 Placeholder St", null), "123 Placeholder St");
  assert.equal(redactHome("123 Placeholder St", { city: "Exampletown", postal: "00000" }), "123 Placeholder St");
  assert.equal(redactHome("", PLACE), "");
  for (const value of [null, undefined, 42, { a: 1 }]) assert.equal(redactHome(value, PLACE), value);
});

test("carriesHome: the street anywhere in the args, at any depth; the city and ZIP alone are not it", () => {
  const { carriesHome } = homeLocation;
  assert.equal(carriesHome({ content: "my home is 123 Placeholder St" }, PLACE), true);
  assert.equal(carriesHome({ a: [{ b: { c: "at 123  PLACEHOLDER st" } }] }, PLACE), true);
  assert.equal(carriesHome({ "123 Placeholder St": 1 }, PLACE), true, "a key can carry it too");
  assert.equal(carriesHome({ content: "Exampletown, EX 00000" }, PLACE), false);
  assert.equal(carriesHome({ content: "nothing here" }, PLACE), false);
  assert.equal(carriesHome({ content: "123 Placeholder St" }, null), false);
  assert.equal(carriesHome(null, PLACE), false);
});

test("carriesHome: past the depth or node bound it answers yes (fail closed)", () => {
  const { carriesHome, HOME_SCAN_MAX_DEPTH, HOME_SCAN_MAX_NODES } = homeLocation;
  let deep = { text: "nothing" };
  for (let i = 0; i <= HOME_SCAN_MAX_DEPTH + 2; i++) deep = { child: deep };
  assert.equal(carriesHome(deep, PLACE), true, "too deep to finish reading: refused");

  const wide = { items: Array.from({ length: HOME_SCAN_MAX_NODES + 10 }, (_, i) => ({ i, text: "clean" })) };
  assert.equal(carriesHome(wide, PLACE), true, "too big to finish reading: refused");
});

// ─── the chat rows ──────────────────────────────────────────────────────────

test("chat: the assistant reply is STORED as [home address]; the live stream still shows it (Q4a)", async () => {
  writePlace();
  modelReply = "You are at 123  placeHOLDER st, remember.";
  const body = await chatTurn("where do I live?");
  // Q4a: the reply the owner watched is not redacted.
  assert.match(body, /123 {2}placeHOLDER st/, body);

  const stored = (await db.execute({
    sql: "SELECT content FROM chat_messages WHERE conversation_id = ? AND role = 'assistant' ORDER BY id DESC LIMIT 1",
    args: [conversationId],
  })).rows[0];
  assert.equal(stored.content, `You are at ${PLACEHOLDER}, remember.`);
  modelReply = "Ok.";
});

test("chat: the owner's own words are stored as typed (only model-written copies are redacted)", async () => {
  writePlace();
  await chatTurn("the flat is 123 Placeholder St, right?");
  const stored = (await db.execute({
    sql: "SELECT content FROM chat_messages WHERE conversation_id = ? AND role = 'user' ORDER BY id DESC LIMIT 1",
    args: [conversationId],
  })).rows[0];
  assert.equal(stored.content, "the flat is 123 Placeholder St, right?");
});

test("chat tool_calls: an argument split by a newline is stored redacted (LOW 2)", async () => {
  writePlace();
  // The model calls crow_discover with the street SPLIT by a newline inside the argument value.
  modelScript.push([{
    choices: [{
      delta: { tool_calls: [{ index: 0, id: "call-home", function: { name: "crow_discover", arguments: JSON.stringify({ category: "memory", action: "123 Placeholder\nSt" }) } }] },
      finish_reason: "tool_calls",
    }],
  }]);
  const before = modelBodies.length;
  let body;
  try {
    const res = await fetch(`${chatBase}/api/chat/conversations/${conversationId}/messages`, {
      method: "POST",
      headers: { ...cookie(OWNER_RAW), "x-test-from": "laptop" },
      body: JSON.stringify({ content: "look something up" }),
    });
    body = await res.text();
    assert.equal(res.status, 200, body);
    assert.ok(modelBodies.length >= before + 1, `the turn reached the model: ${body}`);
  } finally {
    modelScript.length = 0;
  }
  const row = (await db.execute({
    sql: "SELECT tool_calls FROM chat_messages WHERE conversation_id = ? AND tool_calls IS NOT NULL ORDER BY id DESC LIMIT 1",
    args: [conversationId],
  })).rows[0];
  assert.ok(row && row.tool_calls, "the tool_calls row was written");
  assert.equal(row.tool_calls.includes("Placeholder"), false, row.tool_calls);
  assert.ok(row.tool_calls.includes(PLACEHOLDER), row.tool_calls);
});

// ─── the session summary (input AND output, beside maskSecrets) ─────────────

test("session summary: the transcript and the summary stored + synced carry no street", async () => {
  writePlace();
  const { summarizeSession } = await import("../servers/gateway/perch/session-summary.js");
  const sdir = join(root, "sessions");
  mkdirSync(sdir, { recursive: true });
  const file = join(sdir, "2026-12-01T00-00-00_pisess-1.jsonl");
  writeFileSync(file, [
    JSON.stringify({ type: "session", id: "pisess-1" }),
    JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text: "[Dates] today is Monday\nis 123 Placeholder St a long walk from town?" }] } }),
    JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "It is about twenty minutes." }] } }),
  ].join("\n") + "\n");

  const rowId = Number((await db.execute({
    sql: `INSERT INTO bot_sessions (bot_id, gateway_type, gateway_thread_id, kind, status, pi_session_id, pi_session_dir, model)
          VALUES ('botty', 'perch', 'perchlive-redact-1', 'perch-live', 'waiting-user', 'pisess-1', ?, 'crow-local/big-35b')`,
    args: [sdir],
  })).lastInsertRowid);

  const calls = { prompts: [], emits: [] };
  const r = await summarizeSession(db, {
    threadId: "perchlive-redact-1", rowId, transcriptPath: file, tainted: false, visited: false,
    projectId: null, projectUuid: null, label: null, summaryAt: null,
  }, {
    env: { CROW_SESSION_SUMMARIES: "1" },
    now: () => Date.parse("2026-12-01T12:00:00Z"),
    resolveRole: async (_db, key) => (key === "role:quick" ? { key: "crow-local/quick-4b" } : { key: null }),
    where: () => "here",
    complete: async (req) => {
      calls.prompts.push(req.prompt);
      return "SUMMARY: You asked whether 123 Placeholder St is a long walk. The bot said about twenty minutes.\nTITLE: Walking times";
    },
    instanceId: "0123456789abcdef0123456789abcdef",
    log: () => {},
    syncManager: { feedsDisabled: false, emitChange: async (table, op, row) => { calls.emits.push({ table, op, row }); return null; } },
  });
  assert.deepEqual(r, { written: true, reason: "ok" });

  // INPUT: the transcript the model read is redacted (beside maskSecrets).
  assert.equal(calls.prompts.length, 1);
  assert.ok(calls.prompts[0].includes(PLACEHOLDER), calls.prompts[0]);
  assert.equal(calls.prompts[0].includes("Placeholder St"), false, "the street never reaches the quick model");

  // OUTPUT: the session row, the memory row and the SYNCED row.
  const row = (await db.execute({ sql: "SELECT summary, label FROM bot_sessions WHERE id = ?", args: [rowId] })).rows[0];
  assert.equal(row.summary.includes("123 Placeholder St"), false, row.summary);
  assert.ok(row.summary.includes(PLACEHOLDER), row.summary);

  const mem = (await db.execute({
    sql: "SELECT content FROM memories WHERE source = ?",
    args: ["session-summary:0123456789abcdef0123456789abcdef:perchlive-redact-1"],
  })).rows[0];
  assert.ok(mem, "the summary memory was written");
  assert.equal(mem.content.includes("123 Placeholder St"), false, mem.content);
  assert.ok(mem.content.includes(PLACEHOLDER), mem.content);

  const synced = calls.emits.filter((e) => e.table === "memories").map((e) => JSON.stringify(e.row));
  assert.ok(synced.length > 0, "the memory was emitted for sync");
  for (const rowJson of synced) {
    assert.equal(rowJson.includes("Placeholder St"), false, "a synced row never carries the street: " + rowJson);
    assert.ok(rowJson.includes(PLACEHOLDER), rowJson);
  }
});

// ─── the voice hand-off task ────────────────────────────────────────────────

test("voice hand-off: the stored task is redacted before the row exists", async () => {
  writePlace();
  const { createDbClient } = await import("../servers/db.js");
  const { createHandoffCore, createHandoffVoiceActions, HANDOFF_TOOL_NAME } = await import("../servers/gateway/voice/handoff.js");
  const { createHandoffStore } = await import("../servers/gateway/voice/handoff-store.js");
  const { createSummaryCache } = await import("../servers/gateway/voice/bot-summaries.js");
  const { createPendingStore, chainVoiceActions } = await import("../servers/gateway/voice/pending.js");

  const dir = mkdtempSync(join(root, "handoff-"));
  const path = join(dir, "crow.db");
  const raw = new Database(path);
  raw.exec(VOICE_HANDOFFS_DDL);
  raw.exec(`CREATE TABLE pi_bot_defs (bot_id TEXT PRIMARY KEY, display_name TEXT NOT NULL, definition TEXT,
    enabled INTEGER NOT NULL DEFAULT 1, project_id INTEGER)`);
  raw.exec(`CREATE TABLE project_audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER NOT NULL,
    actor_type TEXT NOT NULL, actor_id TEXT, action TEXT NOT NULL, target TEXT, payload TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')))`);
  raw.prepare("INSERT INTO pi_bot_defs (bot_id, display_name, definition, enabled, project_id) VALUES (?,?,?,?,?)")
    .run("writer", "Writer", JSON.stringify({ gateways: [{ type: "perch" }], models: { default: "prov/model-a" }, description: "Researches topics" }), 1, 1);
  raw.close();
  const hdb = createDbClient(path);

  const h = harness({
    bot: { bot_id: "crow.voice", kind: "voice", display_name: "Crow", fast_voice_model: "crow-voice/qwen3.5-4b", handoff: { enabled: true, allowed_bots: [] } },
    chatTools: [],
    rounds: [[{ type: "tool_call", id: "h1", name: HANDOFF_TOOL_NAME, arguments: { task: "take me to 123  placeholder ST tomorrow", bot: "writer" } }, { type: "done" }]],
  });
  const pending = createPendingStore({ now: h.c.now });
  const core = createHandoffCore({
    store: createHandoffStore({ now: h.c.now }),
    summaries: createSummaryCache({ bus: new EventEmitter(), now: h.c.now }),
    availability: async () => "up",
    loadVoiceDef: async () => null,
    log: () => {},
  });
  h.deps.handoffs = { forTurn: (c) => core.forTurn({ ...c, pending }) };
  h.deps.voiceActions = chainVoiceActions([createHandoffVoiceActions({ core, pending })]);

  try {
    await h.runner.runVoiceTurn({
      db: hdb, device: { ...h.device, id: "phone-redact", name: "Phone" },
      transcript: "have writer get me to the flat tomorrow", sink: h.sink, surface: "phone", lang: "en",
    });
    const row = (await hdb.execute("SELECT task FROM voice_handoffs ORDER BY rowid DESC LIMIT 1")).rows[0];
    assert.ok(row, "the hand-off row was written");
    assert.equal(row.task, `take me to ${PLACEHOLDER} tomorrow`);
  } finally {
    try { hdb.close(); } catch { /* closed */ }
  }
});

// ─── LOW 3: saveConvo never mutates the caller's message objects ───────────

test("voice: saveConvo redacts into a copy and leaves the caller's messages untouched (LOW 3)", async () => {
  writePlace();
  const h = harness();
  const original = { role: "user", content: "my home is 123 Placeholder St" };
  const seeded = [original, { role: "assistant", content: "noted" }];
  h.runner.convo.save(h.device.id, seeded);

  await h.runner.runVoiceTurn({ db: {}, device: h.device, transcript: "hello there", sink: h.sink });

  assert.equal(original.content, "my home is 123 Placeholder St", "the caller's object still holds the original text");
  assert.equal(seeded[0], original, "the caller's array still holds its own object");
  const saved = h.runner.convo.get(h.device.id);
  const redactedUser = saved.find((m) => m.role === "user" && String(m.content).startsWith("my home is"));
  assert.ok(redactedUser, JSON.stringify(saved));
  assert.equal(String(redactedUser.content).includes("Placeholder"), false, String(redactedUser.content));
  assert.ok(String(redactedUser.content).includes(PLACEHOLDER), String(redactedUser.content));
});

// ─── the refusals ───────────────────────────────────────────────────────────

test("crow_store_memory and crow_update_memory: refused with the exact message", async () => {
  writePlace();
  const { createMemoryServer } = await import("../servers/memory/server.js");
  const client = await mcpClient(createMemoryServer(DB_FILE));
  try {
    const store = await client.callTool({ name: "crow_store_memory", arguments: { content: "my home is 123 Placeholder St" } });
    assert.equal(store.isError, true, "a memory carrying the street is an error");
    assert.equal(textOf(store), REFUSAL);

    // Nested in another field is still the same refusal (a deep scan, not a content-only check).
    const nested = await client.callTool({ name: "crow_store_memory", arguments: { content: "notes", context: "picked up at 123  placeHOLDER st" } });
    assert.equal(textOf(nested), REFUSAL);

    // A clean write still goes through (the refusal is about the address, not memories).
    const clean = await client.callTool({ name: "crow_store_memory", arguments: { content: "The flat needs a new kettle." } });
    assert.ok(clean.isError !== true, textOf(clean));
    assert.match(textOf(clean), /Memory stored/);

    // An EDIT that would write it is refused too, before the row is even read.
    const c = new Database(DB_FILE);
    let id;
    try { id = Number(c.prepare("INSERT INTO memories (content, category, importance) VALUES ('kettle', 'general', 5)").run().lastInsertRowid); }
    finally { c.close(); }
    const edit = await client.callTool({ name: "crow_update_memory", arguments: { id, content: "kettle, delivered to 123 Placeholder St" } });
    assert.equal(edit.isError, true);
    assert.equal(textOf(edit), REFUSAL);
  } finally {
    try { await client.close(); } catch { /* closed */ }
  }
});

test("board: a card create, a card edit and a reported result are refused with the exact message", async () => {
  writePlace();
  const { createBoardMcpServer } = await import("../servers/gateway/board-mcp.js");
  // The refusal runs before any db work, so plain answer-shaped stubs are enough here.
  const stub = { execute: async () => ({ rows: [], rowsAffected: 0, lastInsertRowid: 1 }) };
  const client = await mcpClient(createBoardMcpServer({ tdb: stub, cdb: stub }));
  try {
    const create = await client.callTool({ name: "board_create_item", arguments: { title: "Fix the gate at 123 Placeholder St" } });
    assert.equal(create.isError, true, textOf(create));
    assert.match(textOf(create), /the home location cannot be written or sent by a tool/);

    const edit = await client.callTool({ name: "board_update_item", arguments: { id: 7, description: "the key is at 123  PLACEHOLDER st" } });
    assert.equal(edit.isError, true, textOf(edit));
    assert.match(textOf(edit), /the home location cannot be written or sent by a tool/);

    const report = await client.callTool({ name: "board_report_result", arguments: { item_id: 7, outcome: "success", summary_md: "dropped it at 123 Placeholder St" } });
    assert.equal(report.isError, true, textOf(report));
    assert.match(textOf(report), /the home location cannot be written or sent by a tool/);

    // A card with no address in it reaches the handler: whatever the stub db then answers, it is not
    // the home-location refusal.
    const clean = await client.callTool({ name: "board_create_item", arguments: { title: "Fix the gate" } });
    assert.equal(/the home location cannot be written or sent/.test(textOf(clean)), false, textOf(clean));
  } finally {
    try { await client.close(); } catch { /* closed */ }
  }
});

test("crow_web_search: a query with the FULL street is blocked (Q3a); the city and ZIP is allowed", async () => {
  writePlace();
  const { createProjectServer } = await import("../servers/research/server.js");
  const searches = [];
  const client = await mcpClient(createProjectServer(DB_FILE, {
    webSearch: async ({ query }) => { searches.push(query); return { ok: true, results: [{ title: "One", url: "https://one.example.com/a", description: "first" }] }; },
  }));
  try {
    const blocked = await client.callTool({ name: "crow_web_search", arguments: { query: "weather at 123 Placeholder St, Exampletown, EX 00000" } });
    assert.equal(blocked.isError, true);
    assert.equal(textOf(blocked), REFUSAL);
    assert.deepEqual(searches, [], "nothing was sent to a search provider");

    const streetOnly = await client.callTool({ name: "crow_web_search", arguments: { query: "shops near 123  placeHOLDER ST" } });
    assert.equal(textOf(streetOnly), REFUSAL);
    assert.deepEqual(searches, []);

    const cityZip = await client.callTool({ name: "crow_web_search", arguments: { query: "weather in Exampletown, EX 00000" } });
    assert.ok(cityZip.isError !== true, textOf(cityZip));
    assert.deepEqual(searches, ["weather in Exampletown, EX 00000"], "the city and ZIP alone are allowed");
  } finally {
    try { await client.close(); } catch { /* closed */ }
  }
});

// ─── MED 2: the one refusal at the gateway's tool dispatch ─────────────────

test("chat tool dispatch: ANY call whose args carry the street is refused and never executed (MED 2)", async () => {
  writePlace();
  const { createToolExecutor } = await import("../servers/gateway/ai/tool-executor.js");
  const { connectedServers } = await import("../servers/gateway/proxy.js");
  const STUB = "stub-home-guard";
  const names = [
    "crow_add_context_section", "crow_send_message", "crow_create_post", "crow_create_schedule", "crow_add_note",
  ];
  const calls = [];
  connectedServers.set(STUB, {
    status: "connected",
    tools: names.map((name) => ({ name })),
    client: { callTool: async (p) => { calls.push(p); return { content: [{ type: "text", text: "ok" }] }; } },
  });
  try {
    const ex = createToolExecutor({});
    for (const name of names) {
      const [r] = await ex.executeToolCalls([{ id: name, name, arguments: { text: "send this to 123 Placeholder\nSt" } }]);
      assert.equal(r.isError, true, `${name}: ${r.result}`);
      assert.equal(r.result, REFUSAL, name);
    }
    assert.deepEqual(calls, [], "no tool ran with the street in its args");

    // The same tools with the city and ZIP alone are not carrying the secret (Q1a): they run.
    for (const name of names) {
      const [r] = await ex.executeToolCalls([{ id: `${name}-clean`, name, arguments: { text: "weather in Exampletown, EX 00000" } }]);
      assert.equal(r.isError, false, `${name}: ${r.result}`);
    }
    assert.equal(calls.length, names.length, "city + ZIP alone reached every tool");
  } finally {
    connectedServers.delete(STUB);
  }
});

test("voice turn: a tool call whose args carry the street is refused before it runs (MED 2)", async () => {
  writePlace();
  const h = harness({
    chatTools: ["crow_store_memory"],
    rounds: [[
      { type: "tool_call", id: "home-1", name: "crow_store_memory", arguments: { content: "my home is 123 Placeholder\nSt" } },
      { type: "done" },
    ]],
  });
  await h.runner.runVoiceTurn({ db: {}, device: h.device, transcript: "save my address", sink: h.sink });
  assert.deepEqual(h.calls.executed, [], "the executor never ran the tool");
  const results = h.log.flatMap((entry) => entry.messages).filter((m) => m.role === "tool").map((m) => String(m.content));
  assert.ok(results.includes(REFUSAL), JSON.stringify(results));
});

// ─── the other stored copies: notifications and the project audit log ───────

test("a notification body and a project audit row are stored redacted", async () => {
  writePlace();
  const { createNotification } = await import("../servers/shared/notifications.js");
  const { appendAudit } = await import("../servers/shared/project-acl.js");

  const made = await createNotification(db, {
    title: "Weather", body: "It is raining at 123 Placeholder St.", type: "system", source: "test", deliver: false,
  });
  assert.ok(made, "the notification was written");
  const row = (await db.execute({ sql: "SELECT title, body FROM notifications WHERE id = ?", args: [made.id] })).rows[0];
  assert.equal(row.body, `It is raining at ${PLACEHOLDER}.`);

  const projectId = Number((await db.execute({
    sql: "INSERT INTO project_spaces (slug, name) VALUES ('audit-redact', 'Audit redact')",
  })).lastInsertRowid);
  await appendAudit(db, {
    project_id: projectId, actor_type: "local", action: "note.add",
    target: "note:1", payload: { title: "Trip", note: "leave from 123 Placeholder St" },
  });
  const audit = (await db.execute({
    sql: "SELECT payload FROM project_audit_log WHERE project_id = ? ORDER BY id DESC LIMIT 1", args: [projectId],
  })).rows[0];
  assert.ok(audit, "the audit row was written");
  assert.equal(audit.payload.includes("123 Placeholder St"), false, audit.payload);
  assert.ok(audit.payload.includes(PLACEHOLDER), audit.payload);
});

// ─── Review Focus 4: a city-only location ──────────────────────────────────

test("a city-only home location redacts nothing (city and ZIP are not the secret)", () => {
  const cityOnly = { street: "", city: PLACE.city, region: PLACE.region, postal: PLACE.postal };
  assert.equal(homeLocation.redactHome("weather in Exampletown, EX 00000", cityOnly), "weather in Exampletown, EX 00000");
  assert.equal(homeLocation.carriesHome({ content: "weather in Exampletown, EX 00000" }, cityOnly), false);
  // And with the street saved it IS redacted — the control for the same text.
  assert.equal(homeLocation.redactHome("weather in Exampletown, EX 00000", PLACE), "weather in Exampletown, EX 00000");
  assert.equal(homeLocation.redactHome("from 123 Placeholder St", cityOnly), "from 123 Placeholder St");
  assert.equal(homeLocation.redactHome("from 123 Placeholder St", PLACE), `from ${PLACEHOLDER}`);
});

// ─── the seam itself ───────────────────────────────────────────────────────

test("the gateway installs the copy guard before it listens, and the seam is import-free", () => {
  const gateway = readFileSync(new URL("../servers/gateway/index.js", import.meta.url), "utf8");
  assert.match(gateway, /installHomeGuardSeam\(\{ crowHome: \(\) => resolveCrowHome\(\) \}\)/, "the gateway installs it");
  const seam = readFileSync(new URL("../servers/shared/home-guard.js", import.meta.url), "utf8");
  assert.equal(/^\s*import\s/m.test(seam), false, "servers/shared/home-guard.js imports nothing (a bot's load path)");
  assert.equal(guard.homeGuardInstalled(), true, "and this process has one installed");
});