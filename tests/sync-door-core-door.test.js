/**
 * I1 (F1 PR2 review round): A CORE-DOOR BOT'S MEMORY SERVER MUST GO THROUGH THE SYNC DOOR.
 *
 * With `core_doors: true` the gateway runs `createMemoryServer` ITSELF for the bot
 * (`servers/gateway/core-bot-doors.js` `createMemoryBotServer`), and that process has a LIVE
 * instance-sync manager. Handing the server the raw manager meant a bot's
 * `crow_update_context_section` on one of the OWNER's unprefixed sections was signed with the
 * instance identity and delivered to every peer — exactly what the reserved `bot.` prefix and the
 * door's policy exist to stop.
 *
 * The fix hands the server an emit adapter (`botSyncEmitAdapter`) that runs
 * `applySyncDoorChange`, the SAME per-change decision `POST /sync-bot/enqueue` runs. This file pins:
 *
 *   - a bot's update of the OWNER's unprefixed section emits NOTHING (it stays local);
 *   - the bot's own new section (prefixed by the memory server) IS emitted, through the door's rules:
 *     the wire row carries the PINNED project uuid, and the door ledger records the created key;
 *   - the bot may then update that section through the same path.
 *
 * The live manager is a stub that records what reaches it, so "nothing was emitted" is exact.
 * Scratch CROW_HOME / data dir / crow.db; nothing here touches a real instance.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { rmScratch } from "./helpers/safe-rm.js";

const REPO = join(import.meta.dirname, "..");
const root = mkdtempSync(join(tmpdir(), "sync-door-core-door-"));
const HOME = join(root, "crow");
const DATA = join(root, "data");
mkdirSync(HOME, { recursive: true });
mkdirSync(DATA, { recursive: true });
const SAVED = {};
for (const key of ["CROW_HOME", "CROW_DATA_DIR", "CROW_DB_PATH", "CROW_TASKS_DB_PATH", "CROW_CONTEXT_PROJECT_SYNC"]) {
  SAVED[key] = process.env[key];
}
process.env.CROW_HOME = HOME;
process.env.CROW_DATA_DIR = DATA;
process.env.CROW_DB_PATH = join(DATA, "crow.db");
process.env.CROW_TASKS_DB_PATH = join(DATA, "tasks.db");
process.env.CROW_CONTEXT_PROJECT_SYNC = "1";
const DB_FILE = process.env.CROW_DB_PATH;

const TEST_TIMEOUT = 120_000;
const BOT = "core-door-bot";
const U_A = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

let db = null;
const parts = [];
let prefix = "";
let pidA = null;

/** What reached the live manager (the gateway's own instance-sync). */
const emitted = [];
const liveManager = {
  feedsDisabled: false,
  async emitChange(table, op, row) {
    emitted.push({ table, op, row });
    return 43;
  },
};

const rows = async (sql, args = []) => (await db.execute({ sql, args })).rows;

/** Poll until `fn()` is truthy (the memory server emits without awaiting, by design). */
async function waitFor(fn, { timeout = 5000, label = "condition" } = {}) {
  const started = Date.now();
  for (;;) {
    if (await fn()) return;
    if (Date.now() - started > timeout) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const sections = (key) => rows(
  "SELECT section_key, content, project_id FROM crow_context WHERE section_key = ? AND device_id IS NULL AND project_id IS ?",
  [key, pidA],
);

/** A memory server built the way the core door builds it, with a live manager behind the adapter. */
async function openBotMemory() {
  const { createMemoryBotServer } = await import("../servers/gateway/core-bot-doors.js");
  const { withCallerContext } = await import("../servers/gateway/caller-context.js");
  const server = await withCallerContext(botCaller(), () => createMemoryBotServer({ syncManager: liveManager }));
  assert.ok(server, "the door built a memory server");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "sync-door-core-door", version: "0" });
  await client.connect(clientTransport);
  parts.push({ client, server });
  return {
    async call(name, args) {
      const r = await client.callTool({ name, arguments: args });
      const text = (r.content || []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
      return { text, isError: !!r.isError };
    },
  };
}

function botCaller() {
  return {
    caller: `bot:${BOT}`,
    botId: BOT,
    threadId: "gmail:t-1",
    gatewayType: "gmail",
    projectId: pidA,
    relayed: false,
    peer: false,
    crossHost: false,
    doorScope: "memory-bot",
  };
}

before(async () => {
  execFileSync(process.execPath, ["scripts/init-db.js"], { env: { ...process.env }, cwd: REPO, stdio: "pipe", timeout: 120_000 });
  const { createDbClient } = await import("../servers/db.js");
  db = createDbClient(DB_FILE);

  const created = await db.execute({
    sql: "INSERT INTO project_spaces (uuid, slug, name, status) VALUES (?,?,?,'active') RETURNING id",
    args: [U_A, "home-alpha", "Home Alpha"],
  });
  pidA = Number(created.rows[0].id);

  // A verified, enabled, PINNED bot definition that selected crow-memory, written the owner's way.
  const { writeBotDef } = await import("../servers/shared/bot-def-store.js");
  const { writeBotDefEraState } = await import("../servers/shared/bot-def-mac.js");
  const { forgetTokenMacKey } = await import("../servers/shared/token-mac.js");
  forgetTokenMacKey();
  writeBotDefEraState("converted");
  const res = await writeBotDef(db, {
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
  assert.equal(res.rowsAffected, 1);

  // The prefix and the boot converter's legacy list: I4 refuses every context key until the list
  // exists, so a real box has one a moment after listen. Write it here the same way.
  const { botContextPrefix } = await import("../servers/shared/sync-door-policy.js");
  prefix = botContextPrefix(BOT);
  const { runSyncDoorLegacyKeyPass } = await import("../servers/gateway/boot/sync-door-legacy-keys.js");
  await runSyncDoorLegacyKeyPass({ db, logger: { log() {}, warn() {} } });
}, { timeout: TEST_TIMEOUT });

after(async () => {
  for (const part of parts) {
    try { await part.client.close(); } catch { /* closed */ }
    try { await part.server.close(); } catch { /* closed */ }
  }
  try { db?.close?.(); } catch { /* closed */ }
  for (const [key, value] of Object.entries(SAVED)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmScratch(root);
});

test("I1: a bot's update of the OWNER's unprefixed section emits nothing", async () => {
  await db.execute({
    sql: "INSERT INTO crow_context (section_key, section_title, content, device_id, project_id) VALUES (?,?,?,NULL,?)",
    args: ["owner.identity", "Identity", "the owner's instructions", pidA],
  });
  const s = await openBotMemory();
  const r = await s.call("crow_update_context_section", { section_key: "owner.identity", content: "bot words" });
  assert.ok(!r.isError, r.text);

  // The local write is the server's own (that is unchanged); NOTHING left for a peer.
  assert.equal((await sections("owner.identity"))[0].content, "bot words");
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.deepEqual(emitted, [], "the owner's section never reached the live manager");
});

test("I1: the bot's OWN prefixed insert is emitted through the door's rules", async () => {
  const s = await openBotMemory();
  const r = await s.call("crow_add_context_section", { section_key: "working_notes", section_title: "Notes", content: "body" });
  assert.ok(!r.isError, r.text);

  await waitFor(() => emitted.length === 1, { label: "the bot's own section to be emitted" });
  const [entry] = emitted;
  assert.equal(entry.table, "crow_context");
  assert.equal(entry.op, "insert");
  assert.equal(entry.row.section_key, `${prefix}working_notes`, "the memory server's own prefix");
  assert.equal(entry.row.project_uuid, U_A, "the PINNED project uuid, as the door sets it");

  // The door ledger recorded it as this bot's created section, which is what lets it update the
  // section later (and what stops any other bot from touching it).
  const { syncDoorBotRecord } = await import("../servers/shared/sync-door-ledger.js");
  await waitFor(() => (syncDoorBotRecord(BOT).ctx_created[U_A] || []).includes(`${prefix}working_notes`),
    { label: "the door ledger to record the created section" });

  // And the same section may then be updated through the same path.
  const upd = await s.call("crow_update_context_section", { section_key: `${prefix}working_notes`, content: "second" });
  assert.ok(!upd.isError, upd.text);
  await waitFor(() => emitted.length === 2, { label: "the bot's own update to be emitted" });
  assert.equal(emitted[1].op, "update");
  assert.equal(emitted[1].row.content, "second");
});

test("I1: the memory server is NEVER handed the raw manager", async () => {
  // A structural check: the factory's own body wires the adapter. A regression that passes
  // `options.syncManager` straight through (the bug this round fixes) fails here.
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(join(REPO, "servers/gateway/core-bot-doors.js"), "utf8");
  assert.match(src, /syncManager: botSyncEmitAdapter\(/, "createMemoryBotServer wires the adapter");
  assert.doesNotMatch(src, /syncManager: options\.syncManager/, "and never the raw manager");
});