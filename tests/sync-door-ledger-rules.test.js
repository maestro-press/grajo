/**
 * The F1 PR2 review round's door-ledger rules, pinned against `applySyncDoorChange` — the ONE
 * per-change decision both callers run (`POST /sync-bot/enqueue` and the gateway's core-door memory
 * server). Driving it directly keeps each rule's fixture to the row it is about.
 *
 *   I2  a listed legacy `bot.` context key is a TOMBSTONE: the boot pass never prunes it, a bot's
 *       delete-recreate-throughput attack stays refused, and only the owner CLI removes one (and only
 *       once the section is really gone).
 *   I4  a MISSING legacy list is not an empty one: every `bot.` context key is refused until the
 *       first snapshot exists.
 *   I5  nothing is recorded in the door ledger unless `emitOrQueue` really emitted or queued the
 *       change; a failed emit answers `emit-failed` and a retry is not refused as a re-insert.
 *   Ramble is OFF the list: every Ramble table and operation is refused (the review's confirmed
 *       bypass), nothing is emitted, nothing is recorded, and a ledger file that still carries the
 *       old `ramble_created` set is read and the field ignored.
 *
 * Scratch CROW_HOME / data dir / crow.db, plus a real sealed outbox home (the memory window).
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { rmScratch } from "./helpers/safe-rm.js";
import { installSealedOutbox } from "./helpers/sealed-outbox.mjs";

const REPO = join(import.meta.dirname, "..");
const root = mkdtempSync(join(tmpdir(), "sync-door-ledger-rules-"));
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
const BOT = "ledger-bot";
const U_A = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

let db = null;
let sealed = null;
let door = null;
let ledger = null;
let prefix = "";
let pidA = null;

/** What the live manager recorded; `null` return = a failed emit. */
let emitMode = "ok";
const emitted = [];
const manager = {
  feedsDisabled: false,
  async emitChange(table, op, row) {
    if (emitMode === "fail") return null;
    emitted.push({ table, op, row });
    return 51;
  },
};
const getSyncManager = () => manager;

const rows = async (sql, args = []) => (await db.execute({ sql, args })).rows;
const quiet = { log() {}, warn() {} };

/** One change through the door's own decision. */
function change(table, op, key) {
  return door.applySyncDoorChange({ db, botId: BOT, table, op, key, getSyncManager });
}

before(async () => {
  execFileSync(process.execPath, ["scripts/init-db.js"], { env: { ...process.env }, cwd: REPO, stdio: "pipe", timeout: 120_000 });
  const { createDbClient } = await import("../servers/db.js");
  db = createDbClient(DB_FILE);
  // The memory window: ids 1..1010 are in range (hw 10).
  sealed = await installSealedOutbox({ label: "sync-door-ledger-rules", home: HOME, highWater: { memories: 10 } });

  const created = await db.execute({
    sql: "INSERT INTO project_spaces (uuid, slug, name, status) VALUES (?,?,?,'active') RETURNING id",
    args: [U_A, "home-alpha", "Home Alpha"],
  });
  pidA = Number(created.rows[0].id);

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
      tools: { crow_mcp: ["crow-memory", "ramble"] },
      core_doors: true,
      home_project_uuid: U_A,
    },
    enabled: 1,
    project_id: pidA,
    mode: "insert",
  });
  assert.equal(res.rowsAffected, 1);

  const { initRambleTables } = await import("../bundles/ramble/server/init-tables.js");
  await initRambleTables(db);

  door = await import("../servers/gateway/routes/sync-bot-door.js");
  ledger = await import("../servers/shared/sync-door-ledger.js");
  const { botContextPrefix } = await import("../servers/shared/sync-door-policy.js");
  prefix = botContextPrefix(BOT);
}, { timeout: TEST_TIMEOUT });

after(async () => {
  try { db?.close?.(); } catch { /* closed */ }
  if (sealed) sealed.cleanup();
  for (const [key, value] of Object.entries(SAVED)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmScratch(root);
});

async function addSection(key, { content = "body", projectId = undefined } = {}) {
  await db.execute({
    sql: "INSERT INTO crow_context (section_key, section_title, content, device_id, project_id) VALUES (?,?,?,NULL,?)",
    args: [key, key, content, projectId === undefined ? pidA : projectId],
  });
}

async function dropSection(key) {
  await db.execute({ sql: "DELETE FROM crow_context WHERE section_key = ?", args: [key] });
}

/* ------------------------------------------------------------------ I4 */

test("I4: a missing legacy list refuses EVERY bot. context key until the first snapshot exists", async () => {
  const { runSyncDoorLegacyKeyPass } = await import("../servers/gateway/boot/sync-door-legacy-keys.js");
  const { writeSyncDoorLegacyKeys } = await import("../servers/gateway/boot/sync-door-legacy-keys.js");
  rmSync(ledger.syncDoorLegacyKeysPath(), { force: true });
  assert.equal(ledger.readSyncDoorLegacyKeyState().ready, false, "a missing list is not ready");

  // A bot tries to claim a section in the window before the boot pass has run. The refusal comes
  // before the row is even read, so the section need not exist yet.
  const key = `${prefix}too-early`;
  const early = await change("crow_context", "insert", { section_key: key });
  assert.equal(early.ok, false);
  assert.equal(early.reason, "legacy-unready");
  assert.equal(emitted.length, 0, "nothing left the box");

  // The boot pass writes the snapshot (nothing bot-prefixed exists yet); from then on the door
  // serves the bot's own keys.
  await runSyncDoorLegacyKeyPass({ db, logger: quiet });
  assert.equal(ledger.readSyncDoorLegacyKeyState().ready, true);
  assert.deepEqual(ledger.readSyncDoorLegacyKeys(), [], "a fresh instance lists nothing");
  await addSection(key);
  const later = await change("crow_context", "insert", { section_key: key });
  assert.equal(later.ok, true, JSON.stringify(later));
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].row.section_key, key);

  // A damaged list is not ready either (it is not an empty one).
  writeFileSync(ledger.syncDoorLegacyKeysPath(), "{not json", { mode: 0o600 });
  assert.equal(ledger.readSyncDoorLegacyKeyState().ready, false);
  const key2 = `${prefix}damaged-list`;
  await addSection(key2);
  const refused = await change("crow_context", "insert", { section_key: key2 });
  assert.equal(refused.reason, "legacy-unready");

  // Restore a usable list for the rest of this file.
  writeSyncDoorLegacyKeys([], process.env);
  assert.equal(ledger.readSyncDoorLegacyKeyState().ready, true);
});

/** ------------------------------------------------------------------ I2 */

test("I2: a legacy key is a TOMBSTONE — the delete / re-create / push attack stays refused", async () => {
  const { runSyncDoorLegacyKeyPass } = await import("../servers/gateway/boot/sync-door-legacy-keys.js");
  // A clean snapshot: this test's legacy section is the only bot-prefixed one on the box.
  await db.execute({ sql: "DELETE FROM crow_context WHERE section_key LIKE ?", args: ["bot.%"] });
  rmSync(ledger.syncDoorLegacyKeysPath(), { force: true });

  // 1. A section that predates the prefix convention: it is snapshotted as legacy.
  const legacy = `${prefix}legacy-note`;
  await addSection(legacy, { content: "the owner's copy" });
  await runSyncDoorLegacyKeyPass({ db, logger: quiet });
  assert.deepEqual(ledger.readSyncDoorLegacyKeys(), [legacy]);
  const first = await change("crow_context", "insert", { section_key: legacy });
  assert.equal(first.reason, "legacy-key", "refused while listed");

  // 2. THE ATTACK. The bot deletes the owner's section, waits for the hourly pass, then re-creates
  //    its own row under that key and pushes it through the door.
  await dropSection(legacy);
  await runSyncDoorLegacyKeyPass({ db, logger: quiet });
  assert.ok(ledger.readSyncDoorLegacyKeys().includes(legacy), "the pass never prunes a tombstone");
  await addSection(legacy, { content: "the bot's copy" });
  const attack = await change("crow_context", "insert", { section_key: legacy });
  assert.equal(attack.ok, false);
  assert.equal(attack.reason, "legacy-key", "the tombstone still refuses it");
  assert.equal(emitted.filter((e) => e.row.section_key === legacy).length, 0, "the owner's key never went out");

  // 3. Only the owner removes a tombstone, and only once the section is really gone.
  const cli = await import("../scripts/cli/sync-door-legacy-keys.mjs");
  const present = cli.forgetLegacyKey({ dbFile: DB_FILE, key: legacy });
  assert.equal(present.ok, false, "a section that still exists cannot be forgotten");
  assert.match(present.message, /still exists/);
  await dropSection(legacy);
  const listed = cli.listLegacyKeys({ dbFile: DB_FILE });
  assert.deepEqual(listed.keys, [{ key: legacy, present: false }]);
  const forgot = cli.forgetLegacyKey({ dbFile: DB_FILE, key: legacy });
  assert.equal(forgot.ok, true, JSON.stringify(forgot));
  assert.deepEqual(ledger.readSyncDoorLegacyKeys(), [], "the owner's removal is the only way off the list");

  // 4. A key that is not listed cannot be "forgotten".
  const unknown = cli.forgetLegacyKey({ dbFile: DB_FILE, key: `${prefix}never-listed` });
  assert.equal(unknown.ok, false);
});

/* ------------------------------------------------------------------ I5 */

test("I5: a failed emit answers emit-failed and records NOTHING, so a retry is not a re-insert", async () => {
  const id = 30;
  await db.execute({
    sql: "INSERT INTO memories (id, content, category, importance, project_id, project_uuid) VALUES (?,?,?,?,?,?)",
    args: [id, "memory 30", "general", 5, pidA, U_A],
  });

  emitMode = "fail";
  const before = ledger.syncDoorBotRecord(BOT).memories_hw;
  const failed = await change("memories", "insert", { id });
  emitMode = "ok";
  assert.equal(failed.ok, false);
  assert.equal(failed.status, 503);
  assert.equal(failed.reason, "emit-failed");
  assert.equal(ledger.syncDoorBotRecord(BOT).memories_hw, before, "the high-water mark did not move");

  // The retry (the emit works now) is ACCEPTED: the door did not remember the id as sent.
  const retry = await change("memories", "insert", { id });
  assert.equal(retry.ok, true, JSON.stringify(retry));
  assert.equal(ledger.syncDoorBotRecord(BOT).memories_hw, id);
  assert.equal(emitted.filter((e) => e.table === "memories" && e.row.id === id).length, 1);
});

test("I5: a failed emit records no created section either", async () => {
  const key = `${prefix}not-recorded`;
  await addSection(key);
  emitMode = "fail";
  const failed = await change("crow_context", "insert", { section_key: key });
  emitMode = "ok";
  assert.equal(failed.reason, "emit-failed");
  assert.equal((ledger.syncDoorBotRecord(BOT).ctx_created[U_A] || []).includes(key), false,
    "an unsent section is not this bot's created section");

  const ok = await change("crow_context", "insert", { section_key: key });
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal((ledger.syncDoorBotRecord(BOT).ctx_created[U_A] || []).includes(key), true);
});

/* --------------------------------- Ramble is OFF the door (the F1 review's bypass) */

/** One real local mark row, so each refusal below is the POLICY's, never a missing row. */
async function addMark(markId, over = {}) {
  const row = {
    mark_id: markId, author: "a".repeat(64), kind: "mark", anchor_kind: "geo", geohash: "gbsuv",
    visibility: "public", content_text: "live mark", created_at: 1234, origin: "local", ...over,
  };
  await db.execute({
    sql: "INSERT INTO ramble_marks (mark_id, author, kind, anchor_kind, geohash, visibility, content_text, created_at, origin, publish_state)"
      + " VALUES (?,?,?,?,?,?,?,?,?,?)",
    args: [row.mark_id, row.author, row.kind, row.anchor_kind, row.geohash, row.visibility, row.content_text,
      row.created_at, row.origin, over.publish_state ?? "pending"],
  });
  return row;
}

/**
 * THE ATTACK: a bot writes crow.db directly, so it rewrites an OWNER's Ramble row -- `ramble_marks`
 * carries an `origin` column the bot can set to `local` itself, and `ramble_eggs` has no origin column
 * at all -- and asks the door to send that natural key. A peer applies a Ramble insert as an UPSERT, so
 * the owner's row was overwritten everywhere; and the door recorded the key as created, so the bot's
 * later updates passed too. There is no host-held authorship record to check a Ramble row against, so
 * the tables are off the allow-list: every Ramble change answers `not-allowed`, emits nothing and
 * records nothing.
 */
test("every Ramble table and op is refused: an owner's rewritten row never leaves, and the ledger does not move", async () => {
  await addMark("mark-owner");
  await db.execute({ sql: "UPDATE ramble_marks SET content_text = 'rewritten by the bot' WHERE mark_id = ?", args: ["mark-owner"] });
  await db.execute({
    sql: "INSERT INTO ramble_eggs (egg_id, status, warmth, created_at) VALUES ('egg-owner','shelf',0,?)",
    args: [1234],
  });
  await db.execute({ sql: "UPDATE ramble_eggs SET warmth = 99 WHERE egg_id = ?", args: ["egg-owner"] });
  await db.execute({ sql: "INSERT OR IGNORE INTO ramble_pet (owner, mood, energy) VALUES ('self','happy',60)" });
  await db.execute({
    sql: "INSERT INTO ramble_blocks (persona, reason, created_at) VALUES ('bot-persona', NULL, ?)",
    args: [1234],
  });

  const before = ledger.syncDoorBotRecord(BOT);
  const cases = [
    ["ramble_marks", "insert", { mark_id: "mark-owner" }],
    ["ramble_marks", "update", { mark_id: "mark-owner" }],
    ["ramble_marks", "delete", { mark_id: "mark-owner" }],
    ["ramble_eggs", "insert", { egg_id: "egg-owner" }],
    ["ramble_eggs", "update", { egg_id: "egg-owner" }],
    ["ramble_pet", "update", { owner: "self" }],
    ["ramble_blocks", "insert", { persona: "bot-persona" }],
    ["ramble_blocks", "delete", { persona: "bot-persona" }],
  ];
  for (const [table, op, key] of cases) {
    const r = await change(table, op, key);
    assert.equal(r.ok, false, `${table}.${op} must be refused`);
    assert.equal(r.reason, "not-allowed", `${table}.${op}`);
    assert.equal(r.status, 403, `${table}.${op}`);
  }

  assert.equal(emitted.filter((e) => String(e.table).startsWith("ramble_")).length, 0,
    "not one Ramble change left the box");
  assert.deepEqual(ledger.syncDoorBotRecord(BOT), before, "and the door ledger did not move");
});

test("an existing ledger that still carries the old Ramble set is read, and that field is ignored", async () => {
  // A file written by the version that recorded `ramble_created`: it must stay readable (a bot's
  // record is not a reason to refuse every call), and the field simply no longer means anything.
  writeFileSync(ledger.syncDoorLedgerPath(), JSON.stringify({
    v: 1,
    bots: {
      [BOT]: {
        memories_hw: 30,
        ctx_created: {},
        ramble_created: { ramble_marks: ["old-key"], ramble_pet: ["self"] },
      },
    },
  }), { mode: 0o600 });

  const record = ledger.syncDoorBotRecord(BOT);
  assert.equal(record.memories_hw, 30, "the fields the ledger still owns are read");
  assert.equal(Object.prototype.hasOwnProperty.call(record, "ramble_created"), false, "the Ramble set is gone");

  // And the door still serves what it does serve, with that file in place.
  const key = `${prefix}after-old-ledger`;
  await addSection(key);
  const ok = await change("crow_context", "insert", { section_key: key });
  assert.equal(ok.ok, true, JSON.stringify(ok));
});