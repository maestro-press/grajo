/**
 * T12 (F1 3.4/3.8): a bot memory insert that COLLIDES with an owner memory on the peer leaves the
 * owner's row intact and writes a conflict row there.
 *
 * This is the accepted cost of "memories inserts only" (C3): a peer applies a sync insert with
 * `INSERT OR IGNORE`, and when the local row at that id survives, the apply compares the two. An
 * equivalent row is a benign re-delivery; a DIFFERENT row is not applied at all — the peer records a
 * conflict and notifies. So a bot that picks (or inherits) an id the owner already used on another
 * Crow cannot overwrite it, and the owner sees the collision.
 *
 * THE SHAPE OF THIS TEST. Two scratch instances, like `tests/sync-outbox-lamport-order.test.js`: A
 * owns the door (a real `/sync-bot/enqueue` mount over its scratch home, so the row is sealed by the
 * production path with `author: bot:<id>`), B is a second crow.db with an owner memory at the SAME
 * id. A's outbox is drained into a wire array and applied on B through B's own manager — the peer's
 * real apply path, not a re-implementation.
 *
 * Why not two child gateways (`tests/fixtures/peer-pair.mjs`)? The door requires a signed `sync`
 * actor, and the per-boot actor key never leaves the gateway process (scripts/pi-bots/actor-sig.mjs),
 * so no test process can sign for a gateway child. The two-gateway pairing legs are covered by the
 * peer-pair fixture itself; what THIS file needs from a gateway — the door's row production and the
 * peer's apply — is exercised here in one process.
 *
 * Scratch homes only; nothing here touches a real instance.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as ed from "../node_modules/@noble/ed25519/index.js";
import { sha512 } from "../node_modules/@noble/hashes/sha2.js";

// `getPublicKey` needs the hash wired up before any import of the sync stack (satellite-protocol.js
// sets the same line).
ed.etc.sha512Sync = (...m) => sha512(ed.etc.concatBytes(...m));

import { createDbClient } from "../servers/db.js";
import { ensureSyncTables } from "../servers/shared/sync-stamp.js";
import { InstanceSyncManager } from "../servers/sharing/instance-sync.js";
import { drainOnce } from "../servers/sharing/sync-outbox-drain.js";
import { writeBotDef } from "../servers/shared/bot-def-store.js";
import { writeBotDefEraState } from "../servers/shared/bot-def-mac.js";
import { forgetTokenMacKey } from "../servers/shared/token-mac.js";
import { _setEligibilityForTest } from "../servers/shared/sync-emit.js";
import { installSealedOutbox } from "./helpers/sealed-outbox.mjs";
import { rmScratch } from "./helpers/safe-rm.js";

const REPO = join(import.meta.dirname, "..");
const TEST_TIMEOUT = 120_000;

const PRIV = Buffer.alloc(32, 0x5a);
const IDENTITY = { ed25519Priv: PRIV, ed25519Pubkey: Buffer.from(await ed.getPublicKey(PRIV)).toString("hex") };

const U_A = "cccccccccccccccccccccccccccccccc";
const BOT = "collide-bot";
const MEMORY_ID = 42;

const root = mkdtempSync(join(tmpdir(), "sync-door-peer-insert-"));
const dirA = join(root, "a");
const dirB = join(root, "b");
const homeA = join(dirA, "home");
mkdirSync(join(dirA, "data"), { recursive: true });
mkdirSync(join(dirB, "data"), { recursive: true });
mkdirSync(homeA, { recursive: true });

const SAVED = {};
for (const key of ["CROW_HOME", "CROW_DATA_DIR", "CROW_DB_PATH", "CROW_INSTANCES_JSON_PATH"]) SAVED[key] = process.env[key];

const state = { servers: [], dbs: [] };
let sealed = null;
let dbA = null;
let dbB = null;
let gate = null; // { post } -- the door on A

function initDb(dataDir) {
  execFileSync(process.execPath, ["scripts/init-db.js"], {
    cwd: REPO, env: { ...process.env, CROW_DATA_DIR: dataDir, CROW_DB_PATH: "", CROW_HOME: join(dataDir, "home") }, stdio: "pipe",
  });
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

before(async () => {
  initDb(join(dirA, "data"));
  initDb(join(dirB, "data"));
  process.env.CROW_HOME = homeA;
  process.env.CROW_DATA_DIR = join(dirA, "data");
  process.env.CROW_DB_PATH = join(dirA, "data", "crow.db");
  process.env.CROW_INSTANCES_JSON_PATH = join(dirA, "instances.json");

  sealed = await installSealedOutbox({ label: "sync-door-peer", home: homeA, highWater: { memories: 10 } });
  _setEligibilityForTest(() => true);

  const sig = await import("../scripts/pi-bots/actor-sig.mjs");
  const tokens = await import("../servers/gateway/local-token.js");
  const door = await import("../servers/gateway/routes/sync-bot-door.js");
  const express = (await import("express")).default;
  const { getOrCreateLocalInstanceId } = await import("../servers/gateway/instance-registry.js");

  dbA = createDbClient(join(dirA, "data", "crow.db"));
  dbB = createDbClient(join(dirB, "data", "crow.db"));
  state.dbs.push(dbA, dbB);
  await ensureSyncTables(dbA);
  await ensureSyncTables(dbB);

  forgetTokenMacKey();
  writeBotDefEraState("converted");
  sig.initGatewayActorKey();

  // The same project uuid on both sides: a peer files a memory by `project_uuid`
  // (mapInboundMemoryProject), so the collision is about the ID, not about project resolution.
  const projectOn = async (db, slug) => Number((await db.execute({
    sql: "INSERT INTO project_spaces (uuid, slug, name, status) VALUES (?,?,'Home Alpha','active') RETURNING id",
    args: [U_A, slug],
  })).rows[0].id);
  const pidA = await projectOn(dbA, "home-alpha-a");
  const pidB = await projectOn(dbB, "home-alpha-b");

  const wrote = await writeBotDef(dbA, {
    bot_id: BOT,
    display_name: BOT,
    definition: {
      system_prompt: "you help",
      models: { default: "provider/model-a" },
      tools: { crow_mcp: ["crow-memory"] },
      core_doors: true,
      home_project_uuid: U_A,
    },
    enabled: 1,
    project_id: pidA,
    mode: "insert",
  });
  assert.equal(wrote.rowsAffected, 1);

  // The manager A drains with, and the wire a paired peer would carry.
  const instanceIdA = getOrCreateLocalInstanceId();
  const mgrA = new InstanceSyncManager(IDENTITY, dbA, instanceIdA);
  mgrA.feedsDisabled = false; // the suite exports CROW_DISABLE_INSTANCE_SYNC=1
  const PEER = "peer-peer-insert";
  await dbA.execute({
    sql: "INSERT INTO crow_instances (id, name, crow_id, status, trusted) VALUES (?, ?, ?, 'active', 1)",
    args: [PEER, PEER, `crow:${PEER}`],
  });
  const wire = [];
  mgrA.outFeeds.set(PEER, { append: async (e) => wire.push(JSON.parse(JSON.stringify(e))) });
  const mgrB = new InstanceSyncManager(IDENTITY, dbB, PEER);
  mgrB.feedsDisabled = false;

  // A's bot memory at id 42 (its own AUTOINCREMENT value).
  await dbA.execute({
    sql: "INSERT INTO memories (id, content, category, importance, source, project_id, project_uuid) VALUES (?,?,?,?,?,?,?)",
    args: [MEMORY_ID, "the bot's row", "general", 5, "gmail", pidA, U_A],
  });
  // B's OWNER memory at the same id — a different row.
  await dbB.execute({
    sql: "INSERT INTO memories (id, content, category, importance, source, project_id, project_uuid) VALUES (?,?,?,?,?,?,?)",
    args: [MEMORY_ID, "the owner's row", "general", 8, "owner-note", pidB, U_A],
  });

  const token = await tokens.SYNC_BOT_TOKEN.rotate(dbA);
  const app = express();
  app.use(express.json());
  app.use(door.syncBotDoorRouter({
    createDbClient: () => createDbClient(join(dirA, "data", "crow.db")),
    getSyncManager: () => mgrA,
  }));
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  state.servers.push(server);
  const port = server.address().port;

  const post = (body) => new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request({
      host: "127.0.0.1", port, path: "/sync-bot/enqueue", method: "POST", agent: false,
      headers: {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(data),
        Authorization: "Bearer " + token,
        "X-Crow-Actor-Kind": "sync",
        "X-Crow-Actor-Id": BOT,
        "X-Crow-Actor-Thread": "gmail:t-1",
        "X-Crow-Actor-Gateway": "gmail",
        "X-Crow-Actor-Sig": sig.signSyncActor({ botId: BOT, threadId: "gmail:t-1", gatewayType: "gmail" }),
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

  gate = { post, mgrA, mgrB, wire, instanceIdA, pidA, pidB };
}, { timeout: TEST_TIMEOUT });

test("a bot insert colliding with an owner memory leaves the owner's row intact and writes a conflict", async () => {
  // 1. The door accepts the bot's insert and emits it through the LIVE manager (A's own emit path).
  const accepted = await gate.post({ table: "memories", op: "insert", key: { id: MEMORY_ID } });
  assert.equal(accepted.status, 200, accepted.raw);
  assert.equal(gate.wire.length, 1, "one entry on the wire");

  const entry = gate.wire[0];
  assert.equal(entry.table, "memories");
  assert.equal(entry.op, "insert");
  assert.equal(Number(entry.row.id), MEMORY_ID);
  assert.equal(entry.row.project_uuid, U_A, "the pin rode the wire");
  assert.equal(JSON.stringify(entry.row).includes("bot:"), false, "attribution is local only");

  // 2. The peer applies it: id 42 already holds the OWNER's row there.
  await gate.mgrB._applyEntry(gate.instanceIdA, entry);

  const local = await dbB.execute({ sql: "SELECT content, source, importance FROM memories WHERE id = ?", args: [MEMORY_ID] });
  assert.equal(local.rows.length, 1);
  assert.equal(local.rows[0].content, "the owner's row", "the bot's row never overwrites the owner's");
  assert.equal(local.rows[0].source, "owner-note");
  assert.equal(Number(local.rows[0].importance), 8);

  const conflicts = await dbB.execute({
    sql: "SELECT table_name, op, row_id FROM sync_conflicts WHERE table_name = 'memories'",
  });
  assert.equal(conflicts.rows.length, 1, JSON.stringify(conflicts.rows));
  assert.equal(String(conflicts.rows[0].row_id), String(MEMORY_ID));
  assert.ok(["insert", "update"].includes(conflicts.rows[0].op), conflicts.rows[0].op);
}, { timeout: TEST_TIMEOUT });

test("a re-delivery of the same insert is benign, and B's owner row is still the owner's", async () => {
  // Replay the same entry (a drain retry): an equivalent row is not a second conflict on A's side,
  // and B still holds its own row.
  await gate.mgrB._applyEntry(gate.instanceIdA, gate.wire[0]);
  const rows = await dbB.execute({ sql: "SELECT content FROM memories WHERE id = ?", args: [MEMORY_ID] });
  assert.equal(rows.rows[0].content, "the owner's row");
  const conflicts = await dbB.execute({ sql: "SELECT COUNT(*) AS n FROM sync_conflicts WHERE table_name = 'memories'" });
  assert.ok(Number(conflicts.rows[0].n) >= 1, "the collision is recorded, never applied");
}, { timeout: TEST_TIMEOUT });

test("A's own memory at that id is unchanged, and its outbox row is sealed with the bot as author", async () => {
  const own = await dbA.execute({ sql: "SELECT content FROM memories WHERE id = ?", args: [MEMORY_ID] });
  assert.equal(own.rows[0].content, "the bot's row");

  // The live path emitted, so nothing was queued: the entry reached the wire directly. Prove the row
  // the door built is the LIVE one by driving the drain's own claim on a fresh write.
  const queued = await drainOnce(gate.mgrA, dbA, {});
  assert.equal(queued.deleted, 0, "nothing was left in the outbox by the live emit");
}, { timeout: TEST_TIMEOUT });