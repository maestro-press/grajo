/**
 * T12 (F1 3.1-3.5, 3.8): THE BOT SYNC DOOR -- `POST /sync-bot/enqueue`.
 *
 * The route is mounted here the way `boot/mcp-mounts.js` mounts it (the global JSON parser, the
 * door's own router, its own db client per request, no live sync manager so `emitOrQueue` takes the
 * SEALED outbox path over a real scratch Crow home), so every assertion below is about the door the
 * gateway will serve.
 *
 * What it pins, in the design's order:
 *   - three credentials, each refused alone: the door's own token family, a signed `sync` actor, and
 *     a VERIFIED, ENABLED definition that selected the server and carries the home-project pin;
 *   - the payload is `{table, op, key}` and never a row: an extra field is a 400, and the row that
 *     reaches the outbox is the LIVE one;
 *   - `project_uuid` is overwritten with the pin (the bot cannot steer its rows into another project);
 *   - the table and operation allow-list, deletes included;
 *   - memories: home project only, no instance row, no summary / share-import / local-only source,
 *     the bot's high-water mark and the instance's id window;
 *   - context: the bot's own `bot.<hex>.` prefix, creator-only update and delete, local absence for a
 *     delete, the legacy-key list, the 200-per-project cap and the project-sync gate;
 *   - Ramble is OFF the list (the review's confirmed bypass): every Ramble table and operation is
 *     refused, so a bot's Ramble writes stay local and never reach a peer through the door;
 *   - the caps (429) and that a REFUSED call consumes no budget;
 *   - the door ledger is bounded;
 *   - `author` is `bot:<id>` locally and the wire row's `source` is untouched.
 *
 * The loopback-only rule is the route's first check (`classifyPeer`); its two halves are pinned here
 * as "a relayed socket is admitted with the door's own token" and "the owner's token never is", while
 * the peer-class tests own the classifier itself.
 *
 * Scratch CROW_HOME / data dir / crow.db; nothing here touches a real instance.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, statSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createDbClient } from "../servers/db.js";
import { writeBotDef, readVerifiedBotDef } from "../servers/shared/bot-def-store.js";
import { writeBotDefEraState } from "../servers/shared/bot-def-mac.js";
import { forgetTokenMacKey } from "../servers/shared/token-mac.js";
import { botContextPrefix } from "../servers/shared/sync-door-policy.js";
import {
  SYNC_DOOR_CTX_CAP, noteSyncDoorContext, readSyncDoorLegacyKeys, readSyncDoorLedger,
  syncDoorBotRecord, syncDoorLedgerPath, syncDoorLegacyKeysPath,
} from "../servers/shared/sync-door-ledger.js";
import { runSyncDoorLegacyKeyPass } from "../servers/gateway/boot/sync-door-legacy-keys.js";
import { writeSyncDoorLegacyKeys } from "../servers/gateway/boot/sync-door-legacy-keys.js";
import { initRambleTables } from "../bundles/ramble/server/init-tables.js";
import { _setEligibilityForTest } from "../servers/shared/sync-emit.js";
import { verifyOutboxRowSealed } from "../servers/shared/sync-outbox-seam.js";
import { installSealedOutbox } from "./helpers/sealed-outbox.mjs";
import { rmScratch } from "./helpers/safe-rm.js";

const REPO = join(import.meta.dirname, "..");
const root = mkdtempSync(join(tmpdir(), "sync-door-"));
const HOME = join(root, "crow");
const DATA = join(root, "data");
mkdirSync(HOME, { recursive: true });
mkdirSync(DATA, { recursive: true });
const SAVED = {};
for (const key of ["CROW_HOME", "CROW_DATA_DIR", "CROW_DB_PATH", "CROW_CONTEXT_PROJECT_SYNC"]) SAVED[key] = process.env[key];
process.env.CROW_HOME = HOME;
process.env.CROW_DATA_DIR = DATA;
process.env.CROW_DB_PATH = join(DATA, "crow.db");
process.env.CROW_CONTEXT_PROJECT_SYNC = "1";
const DB_FILE = process.env.CROW_DB_PATH;

const TEST_TIMEOUT = 120_000;
const RELAY = "127.0.77.1";

const BOT = "door-bot";            // memory + ramble, pinned to project A
const CAPBOT = "cap-bot";          // a second pinned memory bot (its own caps + context keys)
const MEMONLY = "memory-only-bot"; // selects crow-memory only: no Ramble table for it
const RAMBLEONLY = "ramble-only-bot"; // selects ramble only: no memory table for it
const UNPINNED = "unpinned-bot";
const MISMATCH = "mismatch-bot";
const DISABLED = "disabled-bot";
const TAMPERED = "tampered-bot";

const U_A = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const U_B = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

const BOT_PREFIX = botContextPrefix(BOT);
const CAP_PREFIX = botContextPrefix(CAPBOT);

const state = { servers: [], dbs: [] };
let db = null;
let sealed = null;
let M = {};
let gw = null;
let pidA = null;
let pidB = null;

const DEF = (extra = {}) => ({
  system_prompt: "you help",
  models: { default: "provider/model-a" },
  tools: { crow_mcp: ["crow-memory", "ramble"] },
  ...extra,
});

before(async () => {
  execFileSync(process.execPath, ["scripts/init-db.js"], { env: { ...process.env }, cwd: REPO, stdio: "pipe", timeout: 120_000 });

  // A real sealed outbox over this scratch home: the queue path (`emitOrQueue` with no live manager)
  // seals a row under `secrets/sync-outbox.key`. The memories high-water mark is low (10), so the
  // instance WINDOW is narrow (ids 1..1010) and "a jump past the window" is testable.
  sealed = await installSealedOutbox({ label: "sync-door", home: HOME, highWater: { memories: 10 } });
  // The suite exports CROW_DISABLE_INSTANCE_SYNC=1; the door's emit must take the queue path.
  _setEligibilityForTest(() => true);

  M.db = await import("../servers/db.js");
  M.store = await import("../servers/shared/bot-def-store.js");
  M.tokens = await import("../servers/gateway/local-token.js");
  M.sig = await import("../scripts/pi-bots/actor-sig.mjs");
  M.door = await import("../servers/gateway/routes/sync-bot-door.js");
  M.express = (await import("express")).default;

  db = M.db.createDbClient(DB_FILE);
  state.dbs.push(db);
  await initRambleTables(db);

  forgetTokenMacKey();
  writeBotDefEraState("converted");
  M.sig.initGatewayActorKey();
  // The boot converter's list, BEFORE any context call: a missing list is not an empty one (I4), so
  // the door refuses every `bot.` context key until the first snapshot exists. The legacy-key test
  // below deletes it to take its own snapshot.
  writeSyncDoorLegacyKeys([], process.env);

  pidA = await addProject(U_A, "home-alpha", "Home Alpha");
  pidB = await addProject(U_B, "other-bravo", "Other Bravo");

  const bots = [
    [BOT, DEF({ home_project_uuid: U_A, core_doors: true }), 1, pidA],
    [CAPBOT, DEF({ home_project_uuid: U_A, core_doors: true }), 1, pidA],
    [MEMONLY, DEF({ home_project_uuid: U_A, core_doors: true, tools: { crow_mcp: ["crow-memory"] } }), 1, pidA],
    [RAMBLEONLY, DEF({ home_project_uuid: U_A, core_doors: true, tools: { crow_mcp: ["ramble"] } }), 1, pidA],
    [UNPINNED, DEF({ core_doors: true }), 1, pidA],
    [MISMATCH, DEF({ home_project_uuid: U_B, core_doors: true }), 1, pidA],
    [DISABLED, DEF({ home_project_uuid: U_A, core_doors: true }), 0, pidA],
    [TAMPERED, DEF({ home_project_uuid: U_A, core_doors: true }), 1, pidA],
  ];
  for (const entry of bots) {
    const res = await M.store.writeBotDef(db, {
      bot_id: entry[0], display_name: entry[0], definition: entry[1], enabled: entry[2], project_id: entry[3], mode: "insert",
    });
    assert.equal(res.rowsAffected, 1, entry[0]);
  }
  // A definition changed OUTSIDE Crow: the row keeps its MAC and no longer verifies.
  await db.execute({
    sql: "UPDATE pi_bot_defs SET definition = ? WHERE bot_id = ?",
    args: [JSON.stringify(DEF({ home_project_uuid: U_A, core_doors: true, permission_policy: { write_paths: ["/"] } })), TAMPERED],
  });
  assert.equal((await readVerifiedBotDef(db, BOT)).ok, true, "the pinned bot verifies");
  assert.equal((await readVerifiedBotDef(db, TAMPERED)).ok, false, "the tampered bot does not");

  gw = await startDoor();
}, { timeout: TEST_TIMEOUT });

after(async () => {
  for (const server of state.servers) await closeServer(server);
  for (const client of state.dbs) { try { client.close(); } catch { /* ignore */ } }
  _setEligibilityForTest(null);
  if (sealed) sealed.cleanup();
  for (const entry of Object.entries(SAVED)) {
    if (entry[1] === undefined) delete process.env[entry[0]];
    else process.env[entry[0]] = entry[1];
  }
  await new Promise((resolve) => setTimeout(resolve, 0));
  rmScratch(root);
});

/* ---------------------------------------------------------------- fixtures */

async function addProject(uuid, slug, name) {
  const res = await db.execute({
    sql: "INSERT INTO project_spaces (uuid, slug, name, status) VALUES (?,?,?,'active') RETURNING id",
    args: [uuid, slug, name],
  });
  return Number(res.rows[0].id);
}

/** One memory row, written the way a bot's tool writes it (its home project, no instance_id). */
async function addMemory(id, fields = {}) {
  const row = {
    content: `memory ${id}`, category: "general", importance: 5, source: null,
    instance_id: null, project_id: pidA, project_uuid: U_A, ...fields,
  };
  await db.execute({
    sql: "INSERT INTO memories (id, content, category, importance, context, tags, source, instance_id, project_id, project_uuid) VALUES (?,?,?,?,?,?,?,?,?,?)",
    args: [id, row.content, row.category, row.importance, row.context ?? null, row.tags ?? null, row.source, row.instance_id, row.project_id, row.project_uuid],
  });
  return id;
}

/** One crow_context section (a bot's own, in its home project, unless told otherwise). */
async function addSection(sectionKey, options = {}) {
  const projectId = options.projectId === undefined ? pidA : options.projectId;
  const deviceId = options.deviceId === undefined ? null : options.deviceId;
  const content = options.content === undefined ? "section" : options.content;
  await db.execute({
    sql: "INSERT INTO crow_context (section_key, section_title, content, sort_order, enabled, device_id, project_id) VALUES (?,?,?,?,?,?,?)",
    args: [sectionKey, sectionKey, content, 100, 1, deviceId, projectId],
  });
}

async function dropSection(sectionKey, options = {}) {
  const projectId = options.projectId === undefined ? pidA : options.projectId;
  const deviceId = options.deviceId === undefined ? null : options.deviceId;
  await db.execute({
    sql: "DELETE FROM crow_context WHERE section_key = ? AND device_id IS ? AND project_id IS ?",
    args: [sectionKey, deviceId, projectId],
  });
}

/** The newest outbox row for a table, or null. */
async function latestOutbox(table) {
  try {
    const res = table
      ? await db.execute({ sql: "SELECT * FROM sync_outbox WHERE table_name = ? ORDER BY id DESC LIMIT 1", args: [table] })
      : await db.execute("SELECT * FROM sync_outbox ORDER BY id DESC LIMIT 1");
    return res.rows[0] || null;
  } catch (err) {
    if (/no such table/i.test(String(err && err.message))) return null;
    throw err;
  }
}

/** How many outbox rows exist (0 when the table was never created). */
async function outboxCount() {
  try {
    const res = await db.execute("SELECT COUNT(*) AS n FROM sync_outbox");
    return Number(res.rows[0].n);
  } catch (err) {
    if (/no such table/i.test(String(err && err.message))) return 0;
    throw err;
  }
}

function closeServer(server) {
  return new Promise((resolve) => {
    let settled = false;
    const done = () => { if (!settled) { settled = true; resolve(); } };
    try { server.closeAllConnections(); } catch { /* never listened */ }
    try { server.close(done); } catch { done(); }
    setTimeout(done, 2000).unref();
  });
}

/** The gateway stand-in: the global JSON parser, the real router, one listening server. */
async function startDoor() {
  const token = await M.tokens.SYNC_BOT_TOKEN.rotate(db);
  const memoryToken = await M.tokens.MEMORY_BOT_TOKEN.rotate(db);
  const localToken = await M.tokens.generateLocalToken(db);

  const createDb = () => {
    const client = M.db.createDbClient(DB_FILE);
    state.dbs.push(client);
    return client;
  };
  const app = M.express();
  app.use(M.express.json());
  app.use(M.door.syncBotDoorRouter({ createDbClient: createDb, getSyncManager: () => null }));

  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  state.servers.push(server);
  const port = server.address().port;

  /** One POST; resolves `{status, body, raw}`. `localAddress` selects the socket's source address. */
  const post = (headers, body, options = {}) => new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request({
      host: "127.0.0.1", port, path: "/sync-bot/enqueue", method: "POST", agent: false,
      ...(options.localAddress ? { localAddress: options.localAddress } : {}),
      headers: {
        "content-type": "application/json", "content-length": Buffer.byteLength(data), ...headers,
      },
      timeout: 10_000,
    }, (res) => {
      let buf = "";
      res.setEncoding("utf8");
      res.on("data", (d) => { buf += d; });
      res.on("end", () => {
        let parsed = null;
        try { parsed = JSON.parse(buf); } catch { parsed = null; }
        resolve({ status: res.statusCode, body: parsed, raw: buf });
      });
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    req.end(data);
  });

  const signed = (who = {}) => {
    const botId = who.botId === undefined ? BOT : who.botId;
    const bearer = who.token === undefined ? token : who.token;
    const kind = who.kind === undefined ? "sync" : who.kind;
    const threadId = who.threadId === undefined ? "gmail:t-1" : who.threadId;
    const gatewayType = who.gatewayType === undefined ? "gmail" : who.gatewayType;
    const signer = kind === "memory" ? M.sig.signMemoryActor : M.sig.signSyncActor;
    return {
      Authorization: "Bearer " + bearer,
      "X-Crow-Actor-Kind": kind,
      "X-Crow-Actor-Id": botId,
      "X-Crow-Actor-Thread": threadId,
      "X-Crow-Actor-Gateway": gatewayType,
      "X-Crow-Actor-Sig": signer({ botId, threadId, gatewayType }),
    };
  };

  return { token, memoryToken, localToken, port, post, signed };
}

/** One door call with the given credentials (default: the pinned bot's own headers). */
function call(table, op, key, headers, options) {
  return gw.post(headers === undefined ? gw.signed() : headers, { table, op, key }, options);
}

/* ------------------------------------------------------------- credentials */

test("credentials: the token, the actor and the verified definition are each required alone", async () => {
  await addMemory(3);

  const cases = [
    ["no bearer", { "X-Crow-Actor-Kind": "sync" }],
    ["another family's token", { ...gw.signed(), Authorization: "Bearer " + gw.memoryToken }],
    ["the operator's full local token", { ...gw.signed(), Authorization: "Bearer " + gw.localToken }],
    ["no actor headers", { Authorization: "Bearer " + gw.token }],
    ["a broken signature", { ...gw.signed(), "X-Crow-Actor-Sig": "0".repeat(64) }],
    ["another door's actor kind", gw.signed({ kind: "memory" })],
    ["a signature for another bot", { ...gw.signed(), "X-Crow-Actor-Id": CAPBOT }],
    ["a signature for another thread", { ...gw.signed(), "X-Crow-Actor-Thread": "gmail:t-2" }],
    ["a signature for another gateway", { ...gw.signed(), "X-Crow-Actor-Gateway": "discord" }],
    ["no signature at all", { ...gw.signed(), "X-Crow-Actor-Sig": "" }],
  ];
  for (const entry of cases) {
    const r = await call("memories", "insert", { id: 3 }, entry[1]);
    assert.equal(r.status, 401, `${entry[0]}: ${r.raw}`);
  }

  // The owner's token is never admitted, on a relayed socket either.
  const relayedOwner = await call("memories", "insert", { id: 3 },
    { ...gw.signed(), Authorization: "Bearer " + gw.localToken }, { localAddress: RELAY });
  assert.equal(relayedOwner.status, 401, "the owner's token on a relayed socket");

  // The definition's own checks, each alone.
  for (const entry of [["an unknown bot", "no-such-bot"], ["changed outside Crow", TAMPERED], ["disabled", DISABLED]]) {
    const r = await call("memories", "insert", { id: 3 }, gw.signed({ botId: entry[1] }));
    assert.equal(r.status, 403, `${entry[0]}: ${r.raw}`);
  }

  // Positive control.
  const ok = await call("memories", "insert", { id: 3 });
  assert.equal(ok.status, 200, ok.raw);
  assert.deepEqual(ok.body, { ok: true, queued: true });
}, { timeout: TEST_TIMEOUT });

test("a relayed socket is admitted with the door's own token (how a contained bot calls it)", async () => {
  await addMemory(4);
  const r = await call("memories", "insert", { id: 4 }, gw.signed(), { localAddress: RELAY });
  assert.equal(r.status, 200, r.raw);
}, { timeout: TEST_TIMEOUT });

test("the pin: unpinned and mismatched definitions are refused", async () => {
  await addMemory(9);
  const unpinned = await call("memories", "insert", { id: 9 }, gw.signed({ botId: UNPINNED }));
  assert.equal(unpinned.status, 403, unpinned.raw);
  assert.equal(unpinned.body.error, "not-pinned");
  const mismatch = await call("memories", "insert", { id: 9 }, gw.signed({ botId: MISMATCH }));
  assert.equal(mismatch.status, 403, mismatch.raw);
  assert.equal(mismatch.body.error, "pin-mismatch");
}, { timeout: TEST_TIMEOUT });

test("the definition must SELECT the server the table needs (and Ramble is refused whatever it selects)", async () => {
  await addMemory(45);
  // `memories` needs `crow-memory`: a bot that selected only Ramble does not reach it.
  const wrongServer = await call("memories", "insert", { id: 45 }, gw.signed({ botId: RAMBLEONLY }));
  assert.equal(wrongServer.status, 403, wrongServer.raw);
  assert.equal(wrongServer.body.error, "not-allowed");

  // Ramble is off the list, so it is refused for EVERY bot — the bot whose definition does select
  // `ramble` included. That is the table, not the server selection.
  const selecting = await call("ramble_marks", "insert", { mark_id: "m-1" });
  assert.equal(selecting.status, 403, selecting.raw);
  assert.equal(selecting.body.error, "not-allowed");
  const notSelecting = await call("ramble_marks", "insert", { mark_id: "m-1" }, gw.signed({ botId: MEMONLY }));
  assert.equal(notSelecting.status, 403, notSelecting.raw);
  assert.equal(notSelecting.body.error, "not-allowed");
}, { timeout: TEST_TIMEOUT });

test("the payload is the table, the op and the key only: a row, or any extra field, is a 400", async () => {
  await addMemory(6, { content: "the live value" });

  const withRow = await gw.post(gw.signed(), {
    table: "memories", op: "insert", key: { id: 6 }, row: { id: 6, content: "a forged value" },
  });
  assert.equal(withRow.status, 400, withRow.raw);
  const noKey = await gw.post(gw.signed(), { table: "memories", op: "insert" });
  assert.equal(noKey.status, 400);
  const wrongKeyColumn = await gw.post(gw.signed(), { table: "memories", op: "insert", key: { section_key: "x" } });
  assert.equal(wrongKeyColumn.status, 400);
  const emptyKey = await gw.post(gw.signed(), { table: "memories", op: "insert", key: {} });
  assert.equal(emptyKey.status, 400);

  const queuedBefore = await outboxCount();
  for (const bad of [[], "x", 42, null]) {
    const r = await gw.post(gw.signed(), bad);
    assert.equal(r.status, 400, JSON.stringify(bad));
  }
  assert.equal(await outboxCount(), queuedBefore, "a malformed body queues nothing");

  // The real call seals the LIVE row.
  const ok = await call("memories", "insert", { id: 6 });
  assert.equal(ok.status, 200, ok.raw);
  assert.equal(await outboxCount(), queuedBefore + 1);
  const row = await latestOutbox("memories");
  assert.equal(JSON.parse(row.row_json).content, "the live value", "the live row, not the payload");
}, { timeout: TEST_TIMEOUT });

test("project_uuid is OVERWRITTEN with the pin (a bot cannot steer its rows into another project)", async () => {
  // The bot writes a memory in its home project but with the OTHER project's uuid (both columns are
  // bot-writable). The wire row must carry the pin, never the row's own uuid.
  await addMemory(7, { content: "steered", project_uuid: U_B });
  const ok = await call("memories", "insert", { id: 7 });
  assert.equal(ok.status, 200, ok.raw);
  const row = await latestOutbox("memories");
  const wire = JSON.parse(row.row_json);
  assert.equal(wire.project_uuid, U_A, "the pin, not the bot's uuid");
  assert.equal(wire.project_id, pidA);
  assert.equal(wire.instance_id, null);
  assert.equal(verifyOutboxRowSealed(row).ok, true, "the row is sealed");
}, { timeout: TEST_TIMEOUT });

test("memories: home project only, no instance row, and no summary / share-import / local-only source", async () => {
  await addMemory(20, { project_id: pidB });
  await addMemory(21, { instance_id: "instance-other" });
  await addMemory(22, { source: "session-summary:inst-1:gmail:t-9" });
  await addMemory(23, { source: "shared:something" });
  await addMemory(24, { source: "maker-lab" });

  const queuedBefore = await outboxCount();
  assert.equal((await call("memories", "insert", { id: 20 })).body.error, "project-mismatch");
  assert.equal((await call("memories", "insert", { id: 21 })).body.error, "instance-row");
  assert.equal((await call("memories", "insert", { id: 22 })).body.error, "summary-source");
  assert.equal((await call("memories", "insert", { id: 23 })).body.error, "share-import-source");
  assert.equal((await call("memories", "insert", { id: 24 })).body.error, "local-only-source");
  assert.equal(await outboxCount(), queuedBefore, "not one of them reached the outbox");
}, { timeout: TEST_TIMEOUT });

test("memories: a re-insert and a jump are refused, and an id at 2^63-1 never reaches the outbox", async () => {
  await addMemory(40);
  assert.equal((await call("memories", "insert", { id: 40 })).status, 200, "the first insert is accepted");
  await addMemory(41);
  assert.equal((await call("memories", "insert", { id: 41 })).status, 200);
  const queuedBefore = await outboxCount();

  // A jump past the instance window (hw 10 -> ids 1..1010 are in range).
  await addMemory(5000);
  const jump = await call("memories", "insert", { id: 5000 });
  assert.equal(jump.status, 403);
  assert.equal(jump.body.error, "out-of-range");

  const huge = "9223372036854775807"; // 2^63-1, bound as text so sqlite stores the exact 64-bit id
  await db.execute({
    sql: "INSERT INTO memories (id, content, category, importance, project_id, project_uuid) VALUES (?,?,?,?,?,?)",
    args: [huge, "poison", "general", 5, pidA, U_A],
  });
  const poison = await call("memories", "insert", { id: 2 ** 63 - 1 });
  // An id that is not even a safe integer is not a usable key: the door answers 400 and writes
  // nothing. Either way it never reaches the outbox, which is the rule (S28's peers refuse it too).
  assert.ok(poison.status === 400 || poison.status === 403, poison.raw);

  // The bot's own high-water mark refuses a replay of an id it already sent.
  await db.execute({ sql: "DELETE FROM memories WHERE id = ?", args: [41] });
  await addMemory(41, { content: "a second row at an id already sent" });
  const replay = await call("memories", "insert", { id: 41 });
  assert.equal(replay.status, 403);
  assert.equal(replay.body.error, "re-insert");

  assert.equal(await outboxCount(), queuedBefore, "nothing for any of the refusals");
}, { timeout: TEST_TIMEOUT });

test("tables and operations off the list are refused with one fixed reason", async () => {
  await addMemory(50);
  const refusals = [
    ["memories", "update", { id: 50 }],
    ["memories", "delete", { id: 50 }],
    ["memories", "erase", { id: 50 }],
    ["providers", "insert", { id: 1 }],
    ["dashboard_settings", "insert", { key: "x" }],
    ["contacts", "insert", { id: 1 }],
    ["relay_config", "insert", { id: 1 }],
    ["crow_instances", "insert", { id: "x" }],
    ["ramble_settings", "insert", { key: "x" }],
    ["ramble_wallet", "insert", { key: "x" }],
    ["ramble_trades", "insert", { trade_id: "t" }],
    // Ramble's own four tables (F1 review: off the list, every op).
    ["ramble_marks", "insert", { mark_id: "m-1" }],
    ["ramble_marks", "update", { mark_id: "m-1" }],
    ["ramble_eggs", "insert", { egg_id: "e-1" }],
    ["ramble_eggs", "update", { egg_id: "e-1" }],
    ["ramble_pet", "update", { owner: "self" }],
    ["ramble_blocks", "insert", { persona: "p-1" }],
  ];
  for (const entry of refusals) {
    const r = await call(entry[0], entry[1], entry[2]);
    assert.equal(r.status, 403, `${entry[0]}.${entry[1]}: ${r.raw}`);
    assert.equal(r.body.error, "not-allowed", `${entry[0]}.${entry[1]}`);
  }
}, { timeout: TEST_TIMEOUT });

/* ------------------------------------------------------------------ context */

test("context: the bot's own prefix, no global or device sections, and never an owner key", async () => {
  // An owner section, deleted locally: the door still refuses the bot's insert under that key (the
  // delete-then-insert attack would overwrite the owner's section on every peer).
  await addSection("owner.identity", { content: "the owner's instructions" });
  await dropSection("owner.identity");
  const attack = await call("crow_context", "insert", { section_key: "owner.identity" });
  assert.equal(attack.status, 403);
  assert.equal(attack.body.error, "prefix");

  // Another bot's prefix is nobody else's.
  const otherKey = CAP_PREFIX + "mine";
  await addSection(otherKey);
  const cross = await call("crow_context", "insert", { section_key: otherKey });
  assert.equal(cross.status, 403);
  assert.equal(cross.body.error, "prefix");

  // A GLOBAL section and a DEVICE section under the bot's own prefix are not the door's row.
  await addSection(BOT_PREFIX + "global-claim", { projectId: null });
  assert.equal((await call("crow_context", "insert", { section_key: BOT_PREFIX + "global-claim" })).body.error, "no-row");
  await addSection(BOT_PREFIX + "device-claim", { deviceId: "phone" });
  assert.equal((await call("crow_context", "insert", { section_key: BOT_PREFIX + "device-claim" })).body.error, "no-row");

  // A section this bot did not create through the door is not updatable or deletable by it.
  const preExisting = BOT_PREFIX + "pre-existing";
  await addSection(preExisting);
  assert.equal((await call("crow_context", "update", { section_key: preExisting })).body.error, "not-created");
  assert.equal((await call("crow_context", "delete", { section_key: preExisting })).body.error, "not-created");

  // A missing row is refused with the same fixed answer.
  assert.equal((await call("crow_context", "insert", { section_key: BOT_PREFIX + "never-existed" })).body.error, "no-row");
}, { timeout: TEST_TIMEOUT });

test("context: the project-sync gate is the queue path's own gate", async () => {
  const key = BOT_PREFIX + "gated";
  await addSection(key);
  const saved = process.env.CROW_CONTEXT_PROJECT_SYNC;
  try {
    process.env.CROW_CONTEXT_PROJECT_SYNC = "";
    const r = await call("crow_context", "insert", { section_key: key });
    assert.equal(r.status, 403);
    assert.equal(r.body.error, "context-sync-off");
  } finally {
    if (saved === undefined) delete process.env.CROW_CONTEXT_PROJECT_SYNC;
    else process.env.CROW_CONTEXT_PROJECT_SYNC = saved;
  }
}, { timeout: TEST_TIMEOUT });

test("context: insert, a re-insert refused, update, then delete -- each sealed with the pin", async () => {
  const key = BOT_PREFIX + "lifecycle";
  await addSection(key, { content: "first" });

  const ins = await call("crow_context", "insert", { section_key: key });
  assert.equal(ins.status, 200, ins.raw);
  let row = await latestOutbox("crow_context");
  assert.equal(row.op, "insert");
  let wire = JSON.parse(row.row_json);
  assert.equal(wire.section_key, key);
  assert.equal(wire.project_uuid, U_A, "the wire carries the pin");
  assert.equal(wire.device_id, null);
  assert.equal(wire.content, "first");

  // A re-insert of a section this bot already created is an UPDATE, and refused as an insert.
  assert.equal((await call("crow_context", "insert", { section_key: key })).body.error, "re-insert");

  await db.execute({ sql: "UPDATE crow_context SET content = 'second' WHERE section_key = ?", args: [key] });
  const upd = await call("crow_context", "update", { section_key: key });
  assert.equal(upd.status, 200, upd.raw);
  row = await latestOutbox("crow_context");
  assert.equal(row.op, "update");
  wire = JSON.parse(row.row_json);
  assert.equal(wire.content, "second");

  // A delete needs the section LOCALLY ABSENT first.
  assert.equal((await call("crow_context", "delete", { section_key: key })).body.error, "row-exists");
  await dropSection(key);
  const del = await call("crow_context", "delete", { section_key: key });
  assert.equal(del.status, 200, del.raw);
  row = await latestOutbox("crow_context");
  assert.equal(row.op, "delete");
  wire = JSON.parse(row.row_json);
  assert.equal(wire.section_key, key);
  assert.equal(wire.project_uuid, U_A);

  // Once deleted it is no longer this bot's created section.
  assert.equal((await call("crow_context", "delete", { section_key: key })).body.error, "not-created");
}, { timeout: TEST_TIMEOUT });

test("the route serves ONLY the exact path: a trailing slash and a mixed-case spelling are 404", async () => {
  // A bot of its own, so this test leaves the other bots' high-water marks alone.
  await addMemory(5);
  const headers = gw.signed({ botId: MEMONLY });
  const post = (path) => new Promise((resolve, reject) => {
    const data = JSON.stringify({ table: "memories", op: "insert", key: { id: 5 } });
    const req = http.request({
      host: "127.0.0.1", port: gw.port, path, method: "POST", agent: false,
      headers: { "content-type": "application/json", "content-length": Buffer.byteLength(data), ...headers },
      timeout: 10_000,
    }, (res) => { res.resume(); res.on("end", () => resolve(res.statusCode)); });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    req.end(data);
  });
  // Express routes non-strictly and case-insensitively, so it reaches the handler with these; the
  // route refuses them itself, before anything else reads a credential.
  assert.equal(await post("/sync-bot/enqueue/"), 404, "a trailing slash is not the door");
  assert.equal(await post("/Sync-Bot/Enqueue"), 404, "and neither is a mixed-case spelling");
  assert.equal(await post("/sync-bot/enqueue"), 200, "the exact path is served");
}, { timeout: TEST_TIMEOUT });

test("context: a boot-listed legacy key is a TOMBSTONE: it is refused even after its section is deleted", async () => {
  const quiet = { log: () => {}, warn: () => {} };
  const legacy = BOT_PREFIX + "legacy-note";
  // The snapshot is taken once, when there is no usable list yet.
  await addSection(legacy, { content: "predates the convention" });
  const { rmSync } = await import("node:fs");
  rmSync(syncDoorLegacyKeysPath(), { force: true });
  const pass = await runSyncDoorLegacyKeyPass({ db, logger: quiet });
  assert.ok(pass.keys.includes(legacy), JSON.stringify(pass.keys));
  assert.ok(readSyncDoorLegacyKeys().includes(legacy));

  const refused = await call("crow_context", "insert", { section_key: legacy });
  assert.equal(refused.status, 403);
  assert.equal(refused.body.error, "legacy-key");

  // THE ATTACK: the bot deletes the owner's section, waits for a pass, re-creates its own row under
  // that key and pushes it. The pass never prunes, so the key keeps refusing it (I2).
  await dropSection(legacy);
  await runSyncDoorLegacyKeyPass({ db, logger: quiet });
  assert.equal(readSyncDoorLegacyKeys().includes(legacy), true, "a listed key is never pruned automatically");
  await addSection(legacy, { content: "the bot's copy" });
  const again = await call("crow_context", "insert", { section_key: legacy });
  assert.equal(again.status, 403);
  assert.equal(again.body.error, "legacy-key");
  await dropSection(legacy);

  // A fresh key under the bot's own prefix is served as always.
  const renamed = BOT_PREFIX + "renamed-note";
  await addSection(renamed, { content: "renamed" });
  const ok = await call("crow_context", "insert", { section_key: renamed });
  assert.equal(ok.status, 200, ok.raw);
}, { timeout: TEST_TIMEOUT });

test("context: the 200-per-project cap refuses the next NEW section", async () => {
  for (let i = 0; i < SYNC_DOOR_CTX_CAP; i += 1) {
    noteSyncDoorContext(CAPBOT, { projectUuid: U_A, key: CAP_PREFIX + "c" + i });
  }
  assert.equal(syncDoorBotRecord(CAPBOT).ctx_created[U_A].length, SYNC_DOOR_CTX_CAP);

  const over = CAP_PREFIX + "one-too-many";
  await addSection(over);
  const r = await call("crow_context", "insert", { section_key: over }, gw.signed({ botId: CAPBOT }));
  assert.equal(r.status, 403, r.raw);
  assert.equal(r.body.error, "context-cap");
}, { timeout: TEST_TIMEOUT });

/* ------------------------------------------------------------------- ramble */

/**
 * THE BYPASS THE REVIEW CONFIRMED, CLOSED.
 *
 * A bot writes crow.db directly, so it can rewrite an OWNER's `ramble_marks` row (whose `origin`
 * column it can set to `local` itself) or an owner's `ramble_eggs` row (which has no origin column at
 * all), then ask the door to send that natural key. The door used to accept the FIRST insert of any key
 * it had not recorded, and a peer applies a Ramble insert as an UPSERT
 * (`servers/sharing/instance-sync.js`, `ON CONFLICT DO UPDATE`), so the owner's row was overwritten on
 * every paired Crow — and the key was in the created set afterwards, so the bot's updates passed too.
 * There is no host-held authorship record for a Ramble row to check against, so the tables are OFF the
 * allow-list: a bot's Ramble writes stay local, and the door answers its fixed refusal.
 */
test("the bypass: an owner's rewritten ramble_marks row cannot be pushed through the door", async () => {
  await db.execute({
    sql: "INSERT INTO ramble_marks (mark_id, author, kind, anchor_kind, geohash, visibility, content_text, created_at, origin)"
      + " VALUES (?,?,?,?,?,?,?,?,?)",
    args: ["owner-mark", "owner-pubkey", "mark", "geo", "gbsuv", "public", "the owner's caw", Date.now(), "local"],
  });
  const queuedBefore = await outboxCount();
  // The bot rewrites the owner's live row in crow.db (it is bound read-write into every sandbox).
  await db.execute({ sql: "UPDATE ramble_marks SET content_text = 'rewritten by the bot' WHERE mark_id = ?", args: ["owner-mark"] });

  const insert = await call("ramble_marks", "insert", { mark_id: "owner-mark" });
  assert.equal(insert.status, 403, insert.raw);
  assert.equal(insert.body.error, "not-allowed");
  const update = await call("ramble_marks", "update", { mark_id: "owner-mark" });
  assert.equal(update.status, 403, update.raw);
  assert.equal(update.body.error, "not-allowed");

  assert.equal(await outboxCount(), queuedBefore, "the owner's row never left the box");
  assert.equal(await latestOutbox("ramble_marks"), null, "and nothing was queued for it");
}, { timeout: TEST_TIMEOUT });

test("the bypass: an owner's rewritten ramble_eggs row cannot be pushed through the door either", async () => {
  await db.execute({
    sql: "INSERT INTO ramble_eggs (egg_id, status, warmth, created_at) VALUES ('owner-egg', 'shelf', 0, ?)",
    args: [Date.now()],
  });
  const queuedBefore = await outboxCount();
  await db.execute({ sql: "UPDATE ramble_eggs SET status = 'incubating', warmth = 99 WHERE egg_id = ?", args: ["owner-egg"] });

  for (const op of ["insert", "update", "delete"]) {
    const r = await call("ramble_eggs", op, { egg_id: "owner-egg" });
    assert.equal(r.status, 403, `${op}: ${r.raw}`);
    assert.equal(r.body.error, "not-allowed", op);
  }
  assert.equal(await outboxCount(), queuedBefore, "the owner's egg never left the box");
  assert.equal(await latestOutbox("ramble_eggs"), null);
}, { timeout: TEST_TIMEOUT });

test("a bot's own new Ramble row is refused too: every Ramble write stays local", async () => {
  // Fresh rows the bot made itself, in every table the door used to serve -- including the ones with
  // no creator record to check (which is exactly why the tables are off the list).
  await db.execute({
    sql: "INSERT INTO ramble_marks (mark_id, author, kind, anchor_kind, geohash, visibility, content_text, created_at, origin)"
      + " VALUES (?,?,?,?,?,?,?,?,?)",
    args: ["bot-mark", "bot-pubkey", "mark", "geo", "gbsuv", "public", "the bot's own caw", Date.now(), "local"],
  });
  await db.execute({
    sql: "INSERT INTO ramble_eggs (egg_id, status, warmth, created_at) VALUES ('bot-egg', 'shelf', 0, ?)",
    args: [Date.now()],
  });
  await db.execute({
    sql: "INSERT INTO ramble_blocks (persona, reason, created_at) VALUES ('bot-persona', NULL, ?)",
    args: [Date.now()],
  });
  await db.execute({ sql: "INSERT OR IGNORE INTO ramble_pet (owner, mood, energy) VALUES ('self', 'happy', 60)" });

  const queuedBefore = await outboxCount();
  const calls = [
    ["ramble_marks", "insert", { mark_id: "bot-mark" }],
    ["ramble_eggs", "insert", { egg_id: "bot-egg" }],
    ["ramble_pet", "update", { owner: "self" }],
    ["ramble_blocks", "insert", { persona: "bot-persona" }],
  ];
  for (const [table, op, key] of calls) {
    const r = await call(table, op, key);
    assert.equal(r.status, 403, `${table}.${op}: ${r.raw}`);
    assert.equal(r.body.error, "not-allowed", `${table}.${op}`);
  }
  assert.equal(await outboxCount(), queuedBefore, "not one Ramble change reached the outbox");

  // The local rows are exactly where the bot wrote them: the refusal only keeps them off the wire.
  const mark = (await db.execute({ sql: "SELECT content_text FROM ramble_marks WHERE mark_id = 'bot-mark'" })).rows[0];
  assert.equal(mark.content_text, "the bot's own caw");
}, { timeout: TEST_TIMEOUT });

/* --------------------------------------------------------------------- caps */

test("caps: a refused call consumes no budget, and the memory-insert cap answers 429", async () => {
  M.door._resetSyncDoorCaps();
  for (let i = 0; i < 40; i += 1) {
    assert.equal((await call("memories", "update", { id: 1 })).status, 403, "refusals do not spend the budget");
  }
  for (let i = 0; i < 30; i += 1) {
    const id = 100 + i;
    await addMemory(id);
    const r = await call("memories", "insert", { id }, gw.signed({ botId: CAPBOT }));
    assert.equal(r.status, 200, `insert ${i}: ${r.raw}`);
  }
  await addMemory(130);
  const capped = await call("memories", "insert", { id: 130 }, gw.signed({ botId: CAPBOT }));
  assert.equal(capped.status, 429, capped.raw);
  assert.equal(capped.body.error, "too-many");
}, { timeout: TEST_TIMEOUT });

test("caps: the per-table cap (60 context inserts), and no Ramble budget to spend", async () => {
  M.door._resetSyncDoorCaps();
  for (let i = 0; i < 60; i += 1) {
    const key = BOT_PREFIX + "cap" + i;
    await addSection(key);
    const r = await call("crow_context", "insert", { section_key: key });
    assert.equal(r.status, 200, `context ${i}: ${r.raw}`);
  }
  const extraKey = BOT_PREFIX + "cap-over";
  await addSection(extraKey);
  const tableCapped = await call("crow_context", "insert", { section_key: extraKey });
  assert.equal(tableCapped.status, 429, tableCapped.raw);

  // NO RAMBLE BUDGET (the review's allow-list change): a bot's window can no longer be spent on
  // Ramble calls, so one bot is accepted at most 60 `crow_context` calls plus 30 memory inserts (90)
  // per window -- well inside the 120-call cap, which a wider allow-list would be needed to reach.
  M.door._resetSyncDoorCaps();
  for (let i = 0; i < 60; i += 1) {
    const key = BOT_PREFIX + "win" + i;
    await addSection(key);
    const r = await call("crow_context", "insert", { section_key: key });
    assert.equal(r.status, 200, `context ${i}: ${r.raw}`);
  }
  for (let i = 0; i < 30; i += 1) {
    // A bot of its own, so the memory high-water mark these inserts raise is not the one the later
    // tests' fixtures sit under.
    const id = 950 + i;
    await addMemory(id);
    const r = await call("memories", "insert", { id }, gw.signed({ botId: CAPBOT }));
    assert.equal(r.status, 200, `memory ${i}: ${r.raw}`);
  }
  await db.execute({
    sql: "INSERT INTO ramble_marks (mark_id, author, kind, anchor_kind, geohash, visibility, content_text, created_at) VALUES (?,?,?,?,?,?,?,?)",
    args: ["window-x", "author-x", "mark", "geo", "gbsuv", "public", "w", Date.now()],
  });
  const ramble = await call("ramble_marks", "insert", { mark_id: "window-x" });
  assert.equal(ramble.status, 403, `a Ramble call is refused by the list, not the budget: ${ramble.raw}`);
  assert.equal(ramble.body.error, "not-allowed");
  // The table cap and the memory-insert cap are spent, so the next acceptable call is refused.
  const extraKey2 = BOT_PREFIX + "win-over";
  await addSection(extraKey2);
  assert.equal((await call("crow_context", "insert", { section_key: extraKey2 })).status, 429);
  await addMemory(985);
  assert.equal((await call("memories", "insert", { id: 985 }, gw.signed({ botId: CAPBOT }))).status, 429);
}, { timeout: TEST_TIMEOUT });

test("caps: the in-flight bound holds under a concurrent burst", async () => {
  // A second door on the same database whose sync manager BLOCKS inside the emit, which is where an
  // in-flight slot is held: with the slot held, the burst must be refused.
  M.door._resetSyncDoorCaps();
  let release = null;
  const gate = new Promise((resolve) => { release = resolve; });
  const blockedManager = {
    feedsDisabled: false,
    async emitChange(table, op) { await gate; return { table, op }; },
  };
  const app = M.express();
  app.use(M.express.json());
  app.use(M.door.syncBotDoorRouter({
    createDbClient: () => M.db.createDbClient(DB_FILE),
    getSyncManager: () => blockedManager,
  }));
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  state.servers.push(server);
  const port = server.address().port;

  const post = (id) => new Promise((resolve, reject) => {
    const data = JSON.stringify({ table: "memories", op: "insert", key: { id } });
    const req = http.request({
      host: "127.0.0.1", port, path: "/sync-bot/enqueue", method: "POST", agent: false,
      headers: { "content-type": "application/json", "content-length": Buffer.byteLength(data), ...gw.signed() },
      timeout: 10_000,
    }, (res) => {
      let buf = "";
      res.setEncoding("utf8");
      res.on("data", (d) => { buf += d; });
      res.on("end", () => resolve({ status: res.statusCode, body: buf }));
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    req.end(data);
  });

  for (let i = 0; i < 6; i += 1) await addMemory(600 + i);
  const pending = Promise.all(Array.from({ length: 6 }, (unused, i) => post(600 + i)));
  // Let the first requests reach the emit, then release them all.
  await new Promise((resolve) => setTimeout(resolve, 250));
  release();
  const outcomes = await pending;
  const statuses = outcomes.map((o) => o.status);
  const { syncDoorBotRecord } = await import("../servers/shared/sync-door-ledger.js");
  const shown = outcomes.map((o) => `${o.status} ${o.body}`).join(" | ")
    + ` (bot memories_hw ${syncDoorBotRecord(BOT).memories_hw})`;
  assert.ok(statuses.includes(429), `over the in-flight bound (4): ${shown}`);
  assert.ok(statuses.includes(200), `and the door still serves the ones inside it: ${shown}`);
}, { timeout: TEST_TIMEOUT });

/* ---------------------------------------------------------------- the ledger */

test("the door ledger is bounded: no per-row record, and the context set caps", () => {
  const sizeBefore = statSync(syncDoorLedgerPath()).size;
  // Many accepted context creations for one project: the set stops at the cap, so the file cannot
  // grow with the number of calls (the design's "bounded under 100 000 calls" is structural: this
  // file holds a high-water mark and a capped key set, never one record per call).
  for (let i = 0; i < SYNC_DOOR_CTX_CAP * 2; i += 1) {
    noteSyncDoorContext(BOT, { projectUuid: U_A, key: BOT_PREFIX + "bulk" + i });
  }
  const record = syncDoorBotRecord(BOT);
  assert.ok(record.ctx_created[U_A].length <= SYNC_DOOR_CTX_CAP, "the created set is capped");
  const sizeAfter = statSync(syncDoorLedgerPath()).size;
  assert.ok(sizeAfter < 64 * 1024, `the ledger stays small (${sizeBefore} -> ${sizeAfter} bytes)`);
  assert.ok(Object.keys(readSyncDoorLedger().bots).length <= 8, "one entry per bot, never per call");
}, { timeout: TEST_TIMEOUT });

/* ------------------------------------------------------------ attribution */

test("the author is bot:<id> locally, and the wire row's source is untouched", async () => {
  await addMemory(700, { content: "attributed", source: "gmail" });
  const r = await call("memories", "insert", { id: 700 });
  assert.equal(r.status, 200, r.raw);
  const row = await latestOutbox("memories");
  assert.equal(row.author, "bot:" + BOT, "local attribution only");
  const wire = JSON.parse(row.row_json);
  assert.equal(wire.source, "gmail", "no bot:<id> on the wire (Q2(a))");
  assert.equal(JSON.stringify(wire).includes("bot:"), false, "and nothing else names the bot");
  assert.equal(verifyOutboxRowSealed(row).ok, true);
}, { timeout: TEST_TIMEOUT });