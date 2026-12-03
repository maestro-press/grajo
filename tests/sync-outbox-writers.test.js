/**
 * F1 T4: EVERY host writer queues a SEALED row that verifies and sends.
 *
 * The queue path used to write its own unsealed `sync_outbox` INSERT. Since T4 it goes through the
 * one writer, `servers/shared/sync-outbox-seal.js` (`insertSealed`), so a host writer's change is
 *   - MAC'd under K_sync over the canonical tuple (§2.2),
 *   - recorded in the host ledger before its INSERT (§2.4),
 *   - and delivered by the drain carrying its write-time lamport (preserve mode).
 *
 * This file walks the real emit sites — memory insert/update/delete, the memory server's crow_context
 * tools, contact / group / message sync, providers, a Ramble table, a history restore, a history erase
 * (with the operator's erase-sync switch on) and the grackle D3 importer — and for each one asserts
 * the row VERIFIES and the paired peer actually receives it.
 *
 * The seal is a real one over a scratch Crow home (`tests/helpers/sealed-outbox.mjs`): a 32-byte
 * `secrets/sync-outbox.key` at 0600 in a 0700 dir, the same shape the gateway's boot writes. Nothing
 * here touches the real ~/.crow.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";

import { createDbClient } from "../servers/db.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { createMemoryServer } from "../servers/memory/server.js";
import { insertMemory, updateMemory, deleteMemory } from "../servers/memory/memory-write.js";
import { InstanceSyncManager } from "../servers/sharing/instance-sync.js";
import { drainOnce } from "../servers/sharing/sync-outbox-drain.js";
import { emitOrQueue, emitAuthor, _setEligibilityForTest } from "../servers/shared/sync-emit.js";
import { verifyOutboxRowSealed } from "../servers/shared/sync-outbox-seam.js";
import { setProviderSyncManager, upsertProvider } from "../servers/shared/providers-db.js";
import { __setEmitSinkForTest as setContactSink, emitContactChange, emitContactDelete } from "../servers/sharing/contact-sync.js";
import { __setEmitSinkForTest as setGroupSink, emitGroupUpsert, emitGroupDelete } from "../servers/sharing/group-sync.js";
import { __setEmitSinkForTest as setMessageSink, emitMessageInsert } from "../servers/sharing/message-sync.js";
import { initRambleTables } from "../bundles/ramble/server/init-tables.js";
import { withWriteContext } from "../servers/shared/history/write-context.js";
import { listVersions, restoreVersion } from "../servers/shared/history/api.js";
import { sweep } from "../servers/shared/history/sweep.js";
import { run as migrateVersions } from "../scripts/migrations/0024-item-versions.mjs";
import { phaseB } from "../scripts/ops/grackle-d3-import.mjs";
import { installSealedOutbox } from "./helpers/sealed-outbox.mjs";
import * as ed from "../node_modules/@noble/ed25519/index.js";

const REPO = join(import.meta.dirname, "..");
const sealed = await installSealedOutbox({ label: "sync-outbox-writers", highWater: { memories: 1000, research_notes: 1000 } });
// The suite exports CROW_DISABLE_INSTANCE_SYNC=1, so the real eligibility gate would drop every write
// and every assertion here would be vacuous.
_setEligibilityForTest(() => true);

// emitOrQueue's instance-id file, plus the seal's own home, are scratch paths.
const instanceIdDir = mkdtempSync(join(tmpdir(), "crow-outbox-writers-id-"));
process.env.CROW_DATA_DIR = instanceIdDir;
process.env.CROW_SKIP_CONFIRM_GATES = "1";

const TEST_PRIV = Buffer.alloc(32, 0x3c);
const IDENTITY = { ed25519Priv: TEST_PRIV, ed25519Pubkey: Buffer.from(await ed.getPublicKey(TEST_PRIV)).toString("hex") };
const PEER = "peer-writers";

after(() => {
  _setEligibilityForTest(null);
  sealed.cleanup();
  rmSync(instanceIdDir, { recursive: true, force: true });
});

/* --------------------------------------------------------------- scratch db */

/** A fully-migrated scratch crow.db (real init-db), plus a live manager and a paired peer feed. */
async function fixture(label, { history = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), `crow-outbox-writers-${label}-`));
  execFileSync(process.execPath, ["scripts/init-db.js"], {
    env: { ...process.env, CROW_DATA_DIR: dir, CROW_DB_PATH: "" },
    cwd: REPO,
    stdio: "pipe",
  });
  const dbPath = join(dir, "crow.db");
  if (history) migrateVersions({ dbPath, log: () => {} });
  const db = createDbClient(dbPath);
  const mgr = new InstanceSyncManager(IDENTITY, db, `inst-${label}`);
  mgr.feedsDisabled = false; // the suite exports CROW_DISABLE_INSTANCE_SYNC=1
  const wire = [];
  mgr.outFeeds.set(PEER, { append: async (e) => wire.push(JSON.parse(JSON.stringify(e))) });
  const fx = {
    db,
    dbPath,
    mgr,
    wire,
    cleanup() {
      try { db.close(); } catch { /* closed */ }
      rmSync(dir, { recursive: true, force: true });
    },
  };
  // The drain's "currently paired" target set comes from crow_instances, so the peer is registered
  // before any write: without it delivery accounting is vacuously complete.
  await db.execute({
    sql: "INSERT INTO crow_instances (id, name, crow_id, status, trusted) VALUES (?, ?, ?, 'active', 1)",
    args: [PEER, PEER, `crow:${PEER}`],
  });
  return fx;
}

async function latestOutbox(db, table = null) {
  try {
    const { rows } = table
      ? await db.execute({ sql: "SELECT * FROM sync_outbox WHERE table_name = ? ORDER BY id DESC LIMIT 1", args: [table] })
      : await db.execute("SELECT * FROM sync_outbox ORDER BY id DESC LIMIT 1");
    return rows[0] || null;
  } catch (err) {
    // The queue path creates sync_outbox lazily, and its emit is fire-and-forget: nothing queued yet.
    if (/no such table/i.test(String(err?.message))) return null;
    throw err;
  }
}

/** Drop the outbox's rows without assuming the table exists yet (nothing queued so far). */
async function clearOutbox(db) {
  try {
    await db.execute("DELETE FROM sync_outbox");
  } catch (err) {
    if (!/no such table/i.test(String(err?.message))) throw err;
  }
}

/**
 * The emit at a host write is fire-and-forget (`emitOrQueue(...).catch(...)`, by contract), so a test
 * polls for the queued row instead of assuming it landed with the write.
 */
async function waitForOutbox(db, table, { tries = 60 } = {}) {
  let row = null;
  for (let i = 0; i < tries; i++) {
    row = await latestOutbox(db, table);
    if (row) return row;
    await new Promise((r) => setTimeout(r, 20));
  }
  return row;
}

/**
 * The writer's row is SEALED: a `h1.` MAC that verifies under this process's K_sync, the sealed
 * columns the tuple covers, and a matching `queued` entry in the host ledger.
 */
async function expectSealed(db, { table, op, author = "owner" }) {
  const row = await waitForOutbox(db, table);
  assert.ok(row, `a ${table} ${op} row is queued`);
  assert.equal(row.op, op, `${table}: the queued op`);
  const verdict = verifyOutboxRowSealed(row);
  assert.equal(verdict.ok, true, `${table} ${op} verifies (${verdict.reason})`);
  assert.match(String(row.outbox_mac), /^h1\.[0-9a-f]{16}\.[0-9a-f]{64}$/, `${table}: an h1 MAC under the derived key`);
  assert.match(String(row.entry_uuid), /^[0-9a-f]{32}$/, `${table}: an entry uuid binds the MAC to the row`);
  assert.equal(row.author, author, `${table}: local attribution`);
  assert.ok(Number(row.outbox_generation) >= 1, `${table}: a ledger generation`);

  const ledger = JSON.parse(readFileSync(join(sealed.home, "secrets", "sync-outbox-generations.json"), "utf8"));
  const entry = ledger.entries[row.entry_uuid];
  assert.ok(entry, `${table}: the host ledger holds the entry`);
  assert.equal(entry.state, "queued", `${table}: the ledger entry is queued`);
  assert.equal(entry.g, row.outbox_generation, `${table}: the entry's generation is the row's`);
  assert.equal(entry.table, table);
  assert.equal(entry.op, op);
  return row;
}

/** The drained change reaches the paired peer, carrying the writer's own lamport. */
async function expectDelivered(fx, row, wireContentCheck = null) {
  const before = fx.wire.length;
  const res = await drainOnce(fx.mgr, fx.db, {});
  assert.ok(res.deleted >= 1, `the drain delivered the ${row.table_name} row: ${JSON.stringify(res)}`);
  assert.equal(fx.wire.length, before + 1, `exactly one entry reached the peer for ${row.table_name} ${row.op}`);
  const entry = fx.wire.at(-1);
  assert.equal(entry.table, row.table_name);
  assert.equal(entry.op, row.op);
  assert.equal(Number(entry.lamport_ts), Number(row.lamport_ts), "the drained entry keeps the WRITER's lamport (preserve mode)");
  if (wireContentCheck) wireContentCheck(entry.row);
  assert.equal(await latestOutbox(fx.db, row.table_name), null, "the delivered row is gone from the outbox");
  return entry;
}

/* ══════════════════════════════════════ servers/memory/memory-write.js */

test("memory-write: insert, update and delete each queue a sealed row that sends", async () => {
  const fx = await fixture("mem");
  try {
    const id = await insertMemory(fx.db, { content: "remember this", category: "general", importance: 5 });
    const insertRow = await expectSealed(fx.db, { table: "memories", op: "insert" });
    assert.equal(JSON.parse(insertRow.row_json).id, id);
    await expectDelivered(fx, insertRow, (row) => assert.equal(row.content, "remember this"));

    await updateMemory(fx.db, id, { content: "edited" }, { source: null });
    await waitForOutbox(fx.db, "memories");
    const updateRow = await expectSealed(fx.db, { table: "memories", op: "update" });
    assert.equal(JSON.parse(updateRow.row_json).content, "edited");
    await expectDelivered(fx, updateRow);

    await deleteMemory(fx.db, id);
    await waitForOutbox(fx.db, "memories");
    const deleteRow = await expectSealed(fx.db, { table: "memories", op: "delete" });
    assert.equal(JSON.parse(deleteRow.row_json).id, id);
    await expectDelivered(fx, deleteRow);
  } finally {
    fx.cleanup();
  }
});

/* ══════════════════════════════════ servers/memory/server.js crow_context tools */

async function withMemoryServer(dbPath, fn) {
  const server = createMemoryServer(dbPath, {});
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "sync-outbox-writers", version: "0" });
  await client.connect(clientTransport);
  try {
    return await fn(client);
  } finally {
    await client.close();
  }
}

async function waitFor(predicate, label, tries = 40) {
  for (let i = 0; i < tries; i++) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`timed out waiting for ${label}`);
}

test("memory server: crow_context insert, update and delete queue sealed rows that send", async () => {
  const fx = await fixture("ctx");
  try {
    await withMemoryServer(fx.dbPath, async (client) => {
      await client.callTool({
        name: "crow_add_context_section",
        arguments: { section_key: "custom_sec_w", section_title: "Custom", content: "hello" },
      });
      await waitFor(async () => (await latestOutbox(fx.db, "crow_context")), "the crow_context insert");
      const addRow = await expectSealed(fx.db, { table: "crow_context", op: "insert" });
      assert.equal(JSON.parse(addRow.row_json).section_key, "custom_sec_w");
      await expectDelivered(fx, addRow);

      await client.callTool({
        name: "crow_update_context_section",
        arguments: { section_key: "custom_sec_w", content: "updated" },
      });
      await waitFor(async () => {
        const r = await latestOutbox(fx.db, "crow_context");
        return r && r.op === "update";
      }, "the crow_context update");
      const updateRow = await expectSealed(fx.db, { table: "crow_context", op: "update" });
      assert.equal(JSON.parse(updateRow.row_json).content, "updated");
      await expectDelivered(fx, updateRow);

      await client.callTool({ name: "crow_delete_context_section", arguments: { section_key: "custom_sec_w" } });
      await waitFor(async () => {
        const r = await latestOutbox(fx.db, "crow_context");
        return r && r.op === "delete";
      }, "the crow_context delete");
      const deleteRow = await expectSealed(fx.db, { table: "crow_context", op: "delete" });
      assert.equal(JSON.parse(deleteRow.row_json).section_key, "custom_sec_w");
      await expectDelivered(fx, deleteRow);
    });
  } finally {
    fx.cleanup();
  }
});

/* ══════════════════════ sharing: contacts, groups, messages, providers */

test("contact-sync: an insert and a delete queue sealed rows that send", async () => {
  const fx = await fixture("contacts");
  try {
    setContactSink(null, fx.db);
    await emitContactChange("insert", { crow_id: "crow:writer-c" });
    const insertRow = await expectSealed(fx.db, { table: "contacts", op: "insert" });
    await expectDelivered(fx, insertRow, (row) => assert.equal(row.crow_id, "crow:writer-c"));

    await emitContactDelete(fx.db, "crow:writer-c", 7);
    const deleteRow = await expectSealed(fx.db, { table: "contacts", op: "delete" });
    await expectDelivered(fx, deleteRow);
  } finally {
    setContactSink(null);
    fx.cleanup();
  }
});

test("group-sync: an upsert and a delete queue sealed rows that send", async () => {
  const fx = await fixture("groups");
  try {
    await fx.db.execute({ sql: "INSERT INTO contact_groups (id, name, group_uid) VALUES (1, 'G', 'g-writer')" });
    setGroupSink(null, fx.db);
    await emitGroupUpsert(fx.db, 1);
    const upsertRow = await expectSealed(fx.db, { table: "contact_groups", op: "update" });
    await expectDelivered(fx, upsertRow, (row) => assert.equal(row.group_uid, "g-writer"));

    await emitGroupDelete("g-writer");
    const deleteRow = await expectSealed(fx.db, { table: "contact_groups", op: "delete" });
    await expectDelivered(fx, deleteRow);
  } finally {
    setGroupSink(null);
    fx.cleanup();
  }
});

test("message-sync: an insert queues a sealed row that sends", async () => {
  const fx = await fixture("messages");
  try {
    await fx.db.execute({
      sql: "INSERT INTO contacts (id, crow_id, ed25519_pubkey, secp256k1_pubkey) VALUES (1, 'crow:writer-m', '', ?)",
      args: ["a".repeat(64)],
    });
    await fx.db.execute({
      sql: "INSERT INTO messages (id, contact_id, nostr_event_id, content, direction, is_read) VALUES (1, 1, 'ev-writer', 'hi', 'sent', 1)",
    });
    setMessageSink(null);
    await emitMessageInsert(fx.db, { contactId: 1, nostrEventId: "ev-writer" });
    const row = await expectSealed(fx.db, { table: "messages", op: "insert" });
    await expectDelivered(fx, row, (wire) => assert.equal(wire.nostr_event_id, "ev-writer"));
  } finally {
    setMessageSink(null);
    fx.cleanup();
  }
});

test("providers-db: an upsert queues a sealed row that sends", async () => {
  const fx = await fixture("providers");
  try {
    setProviderSyncManager(null);
    await upsertProvider(fx.db, { id: "writer-prov", baseUrl: "http://10.0.0.99:8080", host: "remote", models: [] });
    const row = await expectSealed(fx.db, { table: "providers", op: "insert" });
    await expectDelivered(fx, row, (wire) => assert.equal(wire.id, "writer-prov"));
  } finally {
    setProviderSyncManager(null);
    fx.cleanup();
  }
});

/* ══════════════════════════════════════════════════ Ramble's emit door */

test("ramble: a bundle emit queues a sealed row that sends", async () => {
  const fx = await fixture("ramble");
  try {
    await initRambleTables(fx.db);
    const row = { egg_id: "egg-writer", owner: "self", species: "magpie", laid_at: "2026-01-01T00:00:00Z" };
    const res = await emitOrQueue(null, fx.db, "ramble_eggs", "insert", row);
    assert.ok(res && res.queued === true, "Ramble's queue door sealed the change");
    const sealedRow = await expectSealed(fx.db, { table: "ramble_eggs", op: "insert" });
    await expectDelivered(fx, sealedRow, (wire) => assert.equal(wire.egg_id, "egg-writer"));
  } finally {
    fx.cleanup();
  }
});

/* ═══════════════════════════════════════════════ history: restore and erase */

const OWNER = { authorKind: "owner", authorId: "abcd1234", jobId: "session:abcd1234" };

test("history restore: a restore queues a sealed update that sends", async () => {
  const fx = await fixture("restore", { history: true });
  try {
    const id = await withWriteContext(OWNER, async () => {
      const inserted = await fx.db.execute({ sql: "INSERT INTO memories (content) VALUES (?)", args: ["first draft"] });
      const memoryId = Number(inserted.lastInsertRowid);
      await fx.db.execute({ sql: "UPDATE memories SET content = ? WHERE id = ?", args: ["second draft", memoryId] });
      return memoryId;
    });
    await clearOutbox(fx.db); // only the restore's row matters here

    const version = (await listVersions(fx.db, { itemType: "memory", itemId: id })).at(-1);
    assert.equal(version.snapshot.content, "first draft");
    const res = await restoreVersion(fx.db, { versionId: version.id, syncManager: null }, OWNER);
    assert.equal(res.unchanged, false);
    assert.equal(res.synced, true, "the restore reached the queue door");

    const row = await expectSealed(fx.db, { table: "memories", op: "update" });
    assert.equal(JSON.parse(row.row_json).content, "first draft");
    await expectDelivered(fx, row);
  } finally {
    fx.cleanup();
  }
});

test("history erase: with the operator's erase-sync switch on, an erase queues a sealed row that sends", async () => {
  const fx = await fixture("erase", { history: true });
  try {
    const id = await withWriteContext(OWNER, async () => {
      const inserted = await fx.db.execute({ sql: "INSERT INTO memories (content) VALUES (?)", args: ["erase me"] });
      return Number(inserted.lastInsertRowid);
    });
    await withWriteContext(OWNER, () => fx.db.execute({ sql: "DELETE FROM memories WHERE id = ?", args: [id] }));
    await clearOutbox(fx.db);
    await fx.db.execute({
      sql: `INSERT INTO dashboard_settings (key, value) VALUES ('history.erase_sync', '1')
            ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      args: [],
    });

    // The Trash period passes: the sweep erases the item and announces it.
    const swept = await sweep(fx.db, { now: new Date(Date.now() + 40 * 86_400_000), trashDays: 30, syncManager: null });
    assert.deepEqual(swept.erased.map((e) => e.itemId), [String(id)]);
    assert.equal(swept.eraseEvents, 1, "the erase reached the queue door");

    const row = await expectSealed(fx.db, { table: "memories", op: "erase" });
    assert.equal(String(JSON.parse(row.row_json).id), String(id));
    await expectDelivered(fx, row);
  } finally {
    fx.cleanup();
  }
});

/* ═══════════════════════════════════════ scripts/ops/grackle-d3-import.mjs */

test("grackle-d3-import: phase B queues a sealed row that verifies", async () => {
  const dir = mkdtempSync(join(tmpdir(), "crow-outbox-writers-grackle-"));
  try {
    execFileSync(process.execPath, ["scripts/init-db.js"], {
      env: { ...process.env, CROW_DATA_DIR: dir, CROW_DB_PATH: "" },
      cwd: REPO,
      stdio: "pipe",
    });
    const tgt = new Database(join(dir, "crow.db"));
    try {
      tgt.prepare("INSERT INTO memories (id, content, category, lamport_ts) VALUES (4242, 'from grackle', 'general', 0)").run();
      const emits = {
        items: [{ table: "memories", key: { id: 4242 }, status: "pending", lamport: null }],
        gates: { memories: { open: true } },
      };
      await phaseB(tgt, emits, { emitOrQueue }, () => {});
      assert.equal(emits.items[0].status, "queued", `phase B queued the item: ${JSON.stringify(emits.items[0])}`);
      const queued = tgt.prepare("SELECT * FROM sync_outbox WHERE table_name = 'memories'").all();
      assert.equal(queued.length, 1);
      const verdict = verifyOutboxRowSealed(queued[0]);
      assert.equal(verdict.ok, true, `the importer's row verifies (${verdict.reason})`);
      assert.equal(Number(queued[0].lamport_ts), Number(emits.items[0].lamport), "the report carries the sealed lamport");
    } finally {
      tgt.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("local attribution: the author is the owner unless the actor env names a usable bot", async () => {
  assert.equal(emitAuthor({}), "owner");
  assert.equal(emitAuthor({ CROW_ACTOR_KIND: "bot", CROW_ACTOR_BOT_ID: "hank" }), "bot:hank");
  assert.equal(emitAuthor({ CROW_ACTOR_KIND: "owner" , CROW_ACTOR_BOT_ID: "hank" }), "owner");
  assert.equal(emitAuthor({ CROW_ACTOR_KIND: "bot", CROW_ACTOR_BOT_ID: "../etc" }), "owner", "an unusable id is never attributed");
  assert.equal(emitAuthor({ CROW_ACTOR_KIND: "bot" }), "owner");

  const fx = await fixture("author");
  try {
    await emitOrQueue(null, fx.db, "contacts", "insert", { crow_id: "crow:author" }, { author: "bot:hank" });
    const row = await expectSealed(fx.db, { table: "contacts", op: "insert", author: "bot:hank" });
    assert.equal(row.author, "bot:hank", "the caller's author is what the row (and the ledger) record");
  } finally {
    fx.cleanup();
  }
});

/* ═════════════════════════════════════════════ no writer writes unsealed */

test("with no seal in this process the queue path writes NOTHING and says so once", async () => {
  const fx = await fixture("noseal");
  try {
    const { clearSyncOutboxSeal } = await import("../servers/shared/sync-outbox-seam.js");
    const { _resetNoSealNoticeForTest } = await import("../servers/shared/sync-emit.js");
    clearSyncOutboxSeal();
    _resetNoSealNoticeForTest();
    const lines = [];
    const orig = console.warn;
    console.warn = (...a) => lines.push(a.join(" "));
    let first;
    let second;
    try {
      first = await emitOrQueue(null, fx.db, "contacts", "insert", { crow_id: "crow:noseal" });
      second = await emitOrQueue(null, fx.db, "contacts", "update", { crow_id: "crow:noseal" });
    } finally {
      console.warn = orig;
    }
    assert.equal(first, null);
    assert.equal(second, null);
    assert.equal(await latestOutbox(fx.db, "contacts"), null, "no unsealed row was written");
    const noSeal = lines.filter((l) => l.includes("no sync outbox seal"));
    assert.equal(noSeal.length, 1, "one line per 24 h, not one per write");
  } finally {
    // Re-install the seal for any later file-level cleanup assertions.
    const { maybeInstallHostOutboxSeal } = await import("../servers/shared/sync-outbox-seam.js");
    await maybeInstallHostOutboxSeal();
    fx.cleanup();
  }
});