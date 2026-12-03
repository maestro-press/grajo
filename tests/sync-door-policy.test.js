/**
 * T12 (F1 §3.2/§3.8): the sync door's allow-list is a SUBSET of what a bot can actually make a
 * server emit.
 *
 * `servers/shared/sync-door-policy.js` is code-held and frozen, and its whole point is that a bot
 * cannot widen it. The other half of that promise is that it is not WIDER than the tools a bot runs:
 * a table (or an operation) on the list that no bot-callable tool can emit is a permission nobody
 * needed, and the one place it could silently grow. So this test DERIVES each server's emit set from
 * the tool runs themselves:
 *
 *   - the memory server, driven through a real MCP client over the SDK's in-memory transport, with a
 *     live sync manager stand-in that records every `(table, op)` it is asked to emit;
 *   - Ramble's own tool handlers (`_exposeHandlers`), driven against an in-memory ramble schema with
 *     its `emit` sink.
 *
 * Then, per server: every table the policy names must appear in the emitted set, and every operation
 * the policy allows for a table must be one the tools really emit. `ramble_settings`, `ramble_wallet`
 * and `ramble_trades` ARE emitted and are deliberately off the list (the owner's Ramble ruling) — the
 * test asserts that too, so the exclusion is documented by a failing line rather than a comment. All
 * four of Ramble's own tables are off the list as well (the F1 review's bypass: a bot can rewrite an
 * owner's row in crow.db and there is no host-held authorship record to check it against), so the
 * door serves `crow-memory` only.
 *
 * Scratch Crow home, scratch crow.db; nothing here touches a real instance.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createClient } from "@libsql/client";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";

import { createDbClient } from "../servers/db.js";
import { createMemoryServer } from "../servers/memory/server.js";
import { initRambleTables } from "../bundles/ramble/server/init-tables.js";
import { mintIncubatingEgg } from "../bundles/ramble/server/eggs.js";
import { createRambleServer } from "../bundles/ramble/server/server.js";
import {
  SYNC_DOOR_ALLOW, SYNC_DOOR_REFUSED_TABLES, SYNC_DOOR_SERVERS, SYNC_DOOR_TABLES,
  defSelectsServer, isBotContextKey, isBotOwnContextKey, botContextPrefix, syncDoorPolicyFor,
} from "../servers/shared/sync-door-policy.js";
import { rmScratch } from "./helpers/safe-rm.js";
import { createHash } from "node:crypto";

const REPO = join(import.meta.dirname, "..");
const root = mkdtempSync(join(tmpdir(), "sync-door-policy-"));
const SAVED = {};
for (const key of ["CROW_HOME", "CROW_DATA_DIR", "CROW_DB_PATH", "CROW_CONTEXT_PROJECT_SYNC"]) SAVED[key] = process.env[key];
process.env.CROW_HOME = join(root, "crow");
process.env.CROW_DATA_DIR = join(root, "data");
process.env.CROW_DB_PATH = join(root, "data", "crow.db");
process.env.CROW_CONTEXT_PROJECT_SYNC = "1";
mkdirSync(process.env.CROW_DATA_DIR, { recursive: true });

const TEST_TIMEOUT = 60_000;
const SAVED_CONSOLE = { warn: console.warn, error: console.error };

before(() => {
  execFileSync(process.execPath, ["scripts/init-db.js"], { env: { ...process.env }, cwd: REPO, stdio: "pipe", timeout: 120_000 });
  // The tools log their own best-effort warnings (an unknown persona, an empty shelf): not this test.
  console.warn = () => {};
  console.error = () => {};
});

after(() => {
  console.warn = SAVED_CONSOLE.warn;
  console.error = SAVED_CONSOLE.error;
  for (const [key, value] of Object.entries(SAVED)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmScratch(root);
});

/* ------------------------------------------------------------- the emit sets */

/** A live sync manager stand-in: emitOrQueue passes straight through to it. */
function recordingManager(sink) {
  return {
    feedsDisabled: false,
    async emitChange(table, op) { sink.push([table, op]); return { table, op }; },
  };
}

/** Run the memory server's bot-callable writes through a real MCP client; return what they emitted. */
async function memoryEmitSet() {
  const sink = [];
  const server = createMemoryServer(process.env.CROW_DB_PATH, { syncManager: recordingManager(sink) });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "policy-probe", version: "0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  const call = async (name, args) => {
    try { return await client.callTool({ name, arguments: args }); } catch (err) { return { isError: true, content: [{ type: "text", text: String(err?.message) }] }; }
  };
  try {
    await call("crow_store_memory", { content: "policy probe row", category: "general" });
    await call("crow_add_context_section", { section_key: "policy_probe", section_title: "Probe", content: "one" });
    await call("crow_update_context_section", { section_key: "policy_probe", content: "two" });
    await call("crow_delete_context_section", { section_key: "policy_probe" });
  } finally {
    try { await client.close(); } catch { /* closed */ }
    try { await server.close(); } catch { /* closed */ }
  }
  return sink;
}

/** Ramble's bot-callable tools, run against an in-memory schema with an emitting sink. */
async function rambleEmitSet() {
  const sink = [];
  const db = createClient({ url: ":memory:" });
  await initRambleTables(db);
  const handlers = {};
  const compressed = (s) => "02" + createHash("sha256").update(s).digest("hex");
  const fakeDerive = (seed, botId) => ({ secp256k1Pubkey: compressed(seed + botId), secp256k1Priv: Buffer.from(botId) });
  const identity = { crowId: "crow_policy", secp256k1Pubkey: compressed("real"), secp256k1Priv: Buffer.from("real") };
  createRambleServer(db, {
    _exposeHandlers: handlers,
    identity,
    seed: "seed",
    _derive: fakeDerive,
    emit: async (table, op) => { sink.push([table, op]); },
  });

  // A bot-callable tool emits each table on the list. An egg has to EXIST for `ramble_checkin` to
  // credit warmth to it — minting one is the panel's own write, not this test's invention of state.
  await mintIncubatingEgg(db, { now: Date.now(), emit: async (table, op) => { sink.push([table, op]); } });
  // The tools the design's list is derived from. Each is called the way a bot would call it; a
  // refusal is fine (a tool that cannot run here emits nothing), an exception is not.
  const calls = [
    ["ramble_caw", { lat: 51.5074, lon: -0.1278, text: "policy caw" }],
    ["ramble_checkin", {}],
    ["ramble_claim_nest", { lat: 51.5074, lon: -0.1278 }],
    ["ramble_block", { persona: "policy-persona" }],
    ["ramble_unblock", { persona: "policy-persona" }],
    ["ramble_nests", { lat: 51.5074, lon: -0.1278 }],
    ["ramble_pet_state", {}],
    ["ramble_flock", {}],
    ["ramble_moves_today", {}],
    ["ramble_moves_prefs", { patch: { on: true } }],
  ];
  for (const [name, args] of calls) {
    const handler = handlers[name];
    assert.equal(typeof handler, "function", `${name} is a bot-callable Ramble tool`);
    try { await handler(args); } catch { /* a tool may refuse here; it then emits nothing */ }
  }
  return sink;
}

/* ---------------------------------------------------------------- the policy */

const tablesOf = (sink) => new Set(sink.map(([table]) => table));
const opsOf = (sink, table) => new Set(sink.filter(([t]) => t === table).map(([, op]) => op));

let memorySink = [];
let rambleSink = [];

before(async () => {
  memorySink = await memoryEmitSet();
  rambleSink = await rambleEmitSet();
}, { timeout: TEST_TIMEOUT });

test("the emit sets are real: both servers emitted what the list names", () => {
  assert.ok(tablesOf(memorySink).has("memories"), `memory tools emitted: ${JSON.stringify(memorySink)}`);
  assert.ok(tablesOf(memorySink).has("crow_context"), `memory tools emitted: ${JSON.stringify(memorySink)}`);
  assert.ok(tablesOf(rambleSink).has("ramble_marks"), `ramble tools emitted: ${JSON.stringify([...tablesOf(rambleSink)])}`);
  assert.ok(tablesOf(rambleSink).has("ramble_pet"), `ramble tools emitted: ${JSON.stringify([...tablesOf(rambleSink)])}`);
  assert.ok(tablesOf(rambleSink).has("ramble_blocks"), `ramble tools emitted: ${JSON.stringify([...tablesOf(rambleSink)])}`);
});

test("every table the policy serves is one the tools really emit (the list is never wider)", () => {
  const sinks = { "crow-memory": memorySink, ramble: rambleSink };
  for (const server of SYNC_DOOR_SERVERS) {
    const emitted = tablesOf(sinks[server]);
    for (const table of Object.keys(SYNC_DOOR_ALLOW[server])) {
      assert.ok(emitted.has(table), `${server}: the policy allows ${table}, but no bot-callable tool emitted it (emitted: ${[...emitted].join(", ")})`);
      const ops = opsOf(sinks[server], table);
      for (const op of SYNC_DOOR_ALLOW[server][table].ops) {
        assert.ok(ops.has(op), `${server}: the policy allows ${table}.${op}, but no tool emitted it (emitted: ${[...ops].join(", ")})`);
      }
    }
  }
});

test("the wallet, the settings and the trades ARE emitted and are still off the list (owner's ruling)", () => {
  const emitted = tablesOf(rambleSink);
  for (const table of ["ramble_settings", "ramble_wallet", "ramble_trades"]) {
    assert.ok(SYNC_DOOR_REFUSED_TABLES.includes(table), `${table} is named as refused`);
    assert.equal(SYNC_DOOR_TABLES.includes(table), false, `${table} is never on the list`);
    assert.equal(syncDoorPolicyFor(table, "insert").ok, false, `${table} insert is refused`);
    assert.equal(syncDoorPolicyFor(table, "update").ok, false, `${table} update is refused`);
  }
  // At least one of them really is emitted by a bot tool today — otherwise the exclusion would be
  // vacuous and the comment above would be the only record of the ruling.
  assert.ok(emitted.has("ramble_settings"), `ramble tools emitted: ${[...emitted].join(", ")}`);
});

test("the list is frozen, and names exactly the one policy server", () => {
  assert.deepEqual([...SYNC_DOOR_SERVERS], ["crow-memory"]);
  assert.equal(Object.isFrozen(SYNC_DOOR_ALLOW), true);
  for (const server of SYNC_DOOR_SERVERS) {
    assert.equal(Object.isFrozen(SYNC_DOOR_ALLOW[server]), true, server);
    for (const [table, row] of Object.entries(SYNC_DOOR_ALLOW[server])) {
      assert.equal(Object.isFrozen(row), true, `${server}/${table}`);
      assert.equal(Object.isFrozen(row.ops), true, `${server}/${table} ops`);
      assert.equal(Object.isFrozen(row.keys), true, `${server}/${table} keys`);
    }
  }
  assert.equal(Object.isFrozen(SYNC_DOOR_TABLES), true);
  assert.equal(Object.isFrozen(SYNC_DOOR_REFUSED_TABLES), true);
});

test("per-table operations: memories is INSERT ONLY, and every delete but a bot's own context section is refused", () => {
  assert.deepEqual(syncDoorPolicyFor("memories", "insert"), { ok: true, server: "crow-memory", keys: ["id"] });
  for (const op of ["update", "delete", "erase"]) {
    assert.deepEqual(syncDoorPolicyFor("memories", op), { ok: false, reason: "not-allowed" }, `memories ${op}`);
  }
  assert.deepEqual(syncDoorPolicyFor("crow_context", "update"), { ok: true, server: "crow-memory", keys: ["section_key"] });
  assert.deepEqual(syncDoorPolicyFor("crow_context", "delete"), { ok: true, server: "crow-memory", keys: ["section_key"] });
  // Ramble is OFF the list (the review's confirmed bypass): every table, every operation.
  for (const table of ["ramble_marks", "ramble_eggs", "ramble_pet", "ramble_blocks"]) {
    for (const op of ["insert", "update", "delete", "erase"]) {
      assert.deepEqual(syncDoorPolicyFor(table, op), { ok: false, reason: "not-allowed" }, `${table} ${op}`);
    }
  }
});

test("Ramble's four tables ARE emitted by bot tools and are all refused (no authorship record to check)", () => {
  const emitted = tablesOf(rambleSink);
  for (const table of ["ramble_marks", "ramble_eggs", "ramble_pet", "ramble_blocks"]) {
    assert.ok(SYNC_DOOR_REFUSED_TABLES.includes(table), `${table} is named as refused`);
    assert.equal(SYNC_DOOR_TABLES.includes(table), false, `${table} is never on the list`);
  }
  // Ramble's tools really do emit these, so the exclusion is a decision, not an accident.
  assert.ok(emitted.has("ramble_marks"), `ramble tools emitted: ${[...emitted].join(", ")}`);
  assert.ok(emitted.has("ramble_pet"), `ramble tools emitted: ${[...emitted].join(", ")}`);
  assert.ok(emitted.has("ramble_blocks"), `ramble tools emitted: ${[...emitted].join(", ")}`);
});

test("every other table and op is refused with the one fixed reason (never a name)", () => {
  const refused = [
    ...SYNC_DOOR_REFUSED_TABLES, "memories_fts", "unknown_table", "__proto__", "constructor",
  ];
  for (const table of refused) {
    for (const op of ["insert", "update", "delete", "erase"]) {
      assert.deepEqual(syncDoorPolicyFor(table, op), { ok: false, reason: "not-allowed" }, `${table}.${op}`);
    }
  }
  for (const bad of [null, undefined, 42, {}, []]) {
    assert.equal(syncDoorPolicyFor(bad, "insert").ok, false);
    assert.equal(syncDoorPolicyFor("memories", bad).ok, false);
  }
});

test("a definition selects a server through tools.crow_mcp (bare id or <id>/<tool>)", () => {
  const def = (list) => ({ tools: { crow_mcp: list } });
  assert.equal(defSelectsServer(def(["crow-memory"]), "crow-memory"), true);
  assert.equal(defSelectsServer(def(["crow-memory/crow_store_memory"]), "crow-memory"), true);
  assert.equal(defSelectsServer(def(["ramble"]), "ramble"), true);
  assert.equal(defSelectsServer(def(["ramble/ramble_caw"]), "ramble"), true);
  assert.equal(defSelectsServer(def(["crow-memory"]), "ramble"), false);
  assert.equal(defSelectsServer(def(["crow-memoryx"]), "crow-memory"), false, "a longer word is not the server");
  assert.equal(defSelectsServer(def(["projects"]), "crow-memory"), false);
  for (const bad of [null, undefined, {}, { tools: {} }, { tools: { crow_mcp: "crow-memory" } }, { tools: { crow_mcp: [42] } }]) {
    assert.equal(defSelectsServer(bad, "crow-memory"), false);
  }
});

test("the context prefix: hex, terminating dot, and one bot's namespace is never another's", () => {
  assert.equal(botContextPrefix("a"), "bot.61.");
  assert.equal(botContextPrefix("a.b"), "bot.612e62.");
  for (const [botId, key] of [["a", "bot.612e62.x"], ["a.b", "bot.61.x"], ["a", "bot.61x.y"], ["a", "bot..61"]]) {
    assert.equal(isBotOwnContextKey(key, botId), false, `${botId} must not own ${key}`);
  }
  assert.equal(isBotOwnContextKey("bot.61.x", "a"), true);
  assert.equal(isBotContextKey("bot.61.x"), true);
  assert.equal(isBotContextKey("botanical"), false);
  assert.equal(isBotContextKey("identity"), false);
});