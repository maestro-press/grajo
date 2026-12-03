/**
 * F1 §2.4 / N1 — EXPLICIT ids for the five integer-id tables, from the HOST ALLOCATOR.
 *
 * `sqlite_sequence` is bot-writable (crow.db is bound read-write into every contained bot), so a host
 * writer must never take its id from AUTOINCREMENT. With the seal installed, `insertMemory` asks the
 * host ledger for a slot: `allocateId("memories")` = the next value above the table's high-water mark,
 * and the sealed write then moves that mark to the id it wrote.
 *
 * What is pinned here:
 *   - a bot that sets `sqlite_sequence` to 2^62 changes NOTHING for the owner: the next memory takes
 *     hw + 1, its row verifies, and the drain still sends it;
 *   - an occupied slot is skipped (the allocator's UNIQUE retry), so an id a bot planted locally is
 *     never overwritten or reused;
 *   - concurrent writers get DISTINCT ids (the retry serialises them on the mark);
 *   - a table whose mark is unset refuses the write (`SYNC_OUTBOX_HW_UNSET`) instead of guessing from
 *     the bot-controlled sequence.
 *
 * Own scratch CROW_HOME/data/db; never the real ~/.crow.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createDbClient } from "../servers/db.js";
import { insertMemory } from "../servers/memory/memory-write.js";
import { _setEligibilityForTest } from "../servers/shared/sync-emit.js";
import {
  allocateIdSealed, maybeInstallHostOutboxSeal, outboxHighWaterSealed, outboxLedgerStateSealed,
  syncOutboxSealInstalled, verifyOutboxRowSealed,
} from "../servers/shared/sync-outbox-seam.js";
import { drainOnce } from "../servers/sharing/sync-outbox-drain.js";
import { ensureSyncTables } from "../servers/shared/sync-stamp.js";
import { InstanceSyncManager } from "../servers/sharing/instance-sync.js";
import { installSealedOutbox } from "./helpers/sealed-outbox.mjs";
import * as ed from "../node_modules/@noble/ed25519/index.js";

const REPO = join(import.meta.dirname, "..");
const instanceIdDir = mkdtempSync(join(tmpdir(), "crow-outbox-idrange-id-"));
process.env.CROW_DATA_DIR = instanceIdDir;

const sealed = await installSealedOutbox({ label: "sync-outbox-id-range", highWater: { memories: 500 } });
// The suite exports CROW_DISABLE_INSTANCE_SYNC=1, so the real eligibility gate would drop every write.
_setEligibilityForTest(() => true);

const TEST_PRIV = Buffer.alloc(32, 0x2b);
const IDENTITY = { ed25519Priv: TEST_PRIV, ed25519Pubkey: Buffer.from(await ed.getPublicKey(TEST_PRIV)).toString("hex") };
const PEER = "peer-id-range";

after(() => {
  _setEligibilityForTest(null);
  sealed.cleanup();
  rmSync(instanceIdDir, { recursive: true, force: true });
});

function fixture(label) {
  const dir = mkdtempSync(join(tmpdir(), `crow-outbox-idrange-${label}-`));
  execFileSync(process.execPath, ["scripts/init-db.js"], {
    env: { ...process.env, CROW_DATA_DIR: dir, CROW_DB_PATH: "" },
    cwd: REPO,
    stdio: "pipe",
  });
  return {
    db: createDbClient(join(dir, "crow.db")),
    cleanup() {
      try { this.db.close(); } catch { /* closed */ }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const memoryIds = async (db) =>
  (await db.execute("SELECT id FROM memories ORDER BY id")).rows.map((r) => Number(r.id));
const memorySeq = async (db) =>
  Number((await db.execute("SELECT seq FROM sqlite_sequence WHERE name = 'memories'")).rows[0]?.seq ?? 0);

/** The emit at a host write is fire-and-forget by contract: poll for the queued row. */
async function waitForOutbox(db, { tries = 60, match = null } = {}) {
  let rows = [];
  for (let i = 0; i < tries; i++) {
    try {
      rows = (await db.execute("SELECT * FROM sync_outbox WHERE table_name = 'memories' ORDER BY id")).rows;
    } catch (err) {
      // sync_outbox is created lazily by the queue path, and its emit is fire-and-forget.
      if (!/no such table/i.test(String(err?.message))) throw err;
      rows = [];
    }
    if (match ? rows.some(match) : rows.length > 0) return rows;
    await new Promise((r) => setTimeout(r, 20));
  }
  return rows;
}

/** The mark settles only once the sealed write finished — poll it too. */
async function waitForHighWater(value, { tries = 60 } = {}) {
  let mark = null;
  for (let i = 0; i < tries; i++) {
    mark = outboxHighWaterSealed("memories");
    if (mark === value) return mark;
    await new Promise((r) => setTimeout(r, 20));
  }
  return mark;
}

test("a bot that sets sqlite_sequence to 2^62 does not move the owner's next id: hw + 1, and it sends", async () => {
  const fx = fixture("seq-bomb");
  try {
    // The bot's write: crow.db is bot-writable, so raising the sequence is exactly what it can do.
    await fx.db.execute({ sql: "INSERT INTO memories (content, category) VALUES ('a row from before', 'general')", args: [] });
    await fx.db.execute("UPDATE sqlite_sequence SET seq = 4611686018427387904 WHERE name = 'memories'");
    assert.ok(await memorySeq(fx.db) > 2 ** 40, "the sequence really is poisoned");

    const markBefore = outboxHighWaterSealed("memories");
    assert.equal(markBefore, 500);
    const id = await insertMemory(fx.db, { content: "an owner's memory", category: "general", importance: 5 });

    assert.equal(id, 501, "the owner's id comes from the ledger (hw + 1), not from sqlite_sequence");
    assert.ok(id <= 2 ** 40, "an id that may leave the box");

    // The sealed row verifies, and the mark advanced to the id just written.
    const rows = await waitForOutbox(fx.db, { match: (r) => JSON.parse(r.row_json).id === 501 });
    assert.equal(rows.length, 1);
    assert.equal(verifyOutboxRowSealed(rows[0]).ok, true);
    assert.equal(JSON.parse(rows[0].row_json).id, 501);
    assert.equal(await waitForHighWater(501), 501, "the write advanced the high-water mark to its own id");

    // And it still leaves: the drain delivers it to the paired peer.
    const mgr = new InstanceSyncManager(IDENTITY, fx.db, "inst-idrange-bomb");
    mgr.feedsDisabled = false;
    const wire = [];
    mgr.outFeeds.set(PEER, { append: async (e) => wire.push(JSON.parse(JSON.stringify(e))) });
    await fx.db.execute({
      sql: "INSERT INTO crow_instances (id, name, crow_id, status, trusted) VALUES (?, ?, ?, 'active', 1)",
      args: [PEER, PEER, `crow:${PEER}`],
    });
    const res = await drainOnce(mgr, fx.db, {});
    assert.equal(res.deleted, 1, JSON.stringify(res));
    assert.equal(wire.length, 1);
    assert.equal(wire[0].row.id, 501);
    assert.equal(Number(wire[0].lamport_ts), Number(rows[0].lamport_ts));
  } finally {
    fx.cleanup();
  }
});

test("an occupied slot is skipped, never overwritten: the allocator retries the next id", async () => {
  const fx = fixture("occupied");
  try {
    // A row already sits on hw + 1 (a bot planted it, or an older release wrote it).
    await fx.db.execute({ sql: "INSERT INTO memories (id, content, category) VALUES (501, 'already here', 'general')", args: [] });

    const id = await insertMemory(fx.db, { content: "the owner's own", category: "general", importance: 5 });
    assert.equal(id, 502, "the occupied slot was skipped");
    assert.deepEqual(await memoryIds(fx.db), [501, 502]);
    const planted = (await fx.db.execute({ sql: "SELECT content FROM memories WHERE id = 501", args: [] })).rows[0];
    assert.equal(planted.content, "already here", "the planted row is untouched");

    const rows = await waitForOutbox(fx.db);
    assert.equal(JSON.parse(rows.at(-1).row_json).id, 502);
    assert.equal(await waitForHighWater(502), 502);
  } finally {
    fx.cleanup();
  }
});

test("concurrent writers get distinct ids (the UNIQUE retry serialises them on the mark)", async () => {
  const fx = fixture("concurrent");
  try {
    const ids = await Promise.all([
      insertMemory(fx.db, { content: "writer one", category: "general", importance: 5 }),
      insertMemory(fx.db, { content: "writer two", category: "general", importance: 5 }),
      insertMemory(fx.db, { content: "writer three", category: "general", importance: 5 }),
    ]);
    assert.equal(new Set(ids).size, 3, `three distinct ids: ${ids.join(", ")}`);
    for (const id of ids) assert.ok(id > 500 && id <= 500 + 1000, `id ${id} is inside (hw, hw + 1000]`);
    assert.deepEqual(await memoryIds(fx.db), [...ids].sort((a, b) => a - b));

    // Every one of them queued its own sealed row.
    const rows = await waitForOutbox(fx.db, { match: () => true });
    await waitForHighWater(Math.max(...ids));
    assert.equal(rows.length, 3, `three queued rows: ${rows.length}`);
    for (const row of rows) assert.equal(verifyOutboxRowSealed(row).ok, true);
    assert.equal(outboxHighWaterSealed("memories"), Math.max(...ids), "the mark ends on the highest id written");
  } finally {
    fx.cleanup();
  }
});

test("an out-of-range sealed row is BLOCKED: sealed, never emitted, and the mark stays where it was", async () => {
  const fx = fixture("blocked");
  try {
    const { insertSealed } = await import("../servers/shared/sync-outbox-seal.js");
    await ensureSyncTables(fx.db);
    const markBefore = outboxHighWaterSealed("memories");
    // §2.4: a row whose id is outside [1, min(hw + 1000, 2^40)] is SEALED as usual — the writer does
    // not judge ids — but it is never emitted.
    const sealedRow = await insertSealed(fx.db, {
      table: "memories", op: "insert", row: { id: markBefore + 5000, content: "far away" }, author: "owner",
    });
    const { rows: queued } = await fx.db.execute("SELECT * FROM sync_outbox");
    assert.equal(queued.length, 1);
    assert.equal(verifyOutboxRowSealed(queued[0]).ok, true, "the row itself is sealed");
    assert.equal(outboxHighWaterSealed("memories"), markBefore, "an out-of-range id never drags the mark up");

    const mgr = new InstanceSyncManager(IDENTITY, fx.db, "inst-idrange-blocked");
    mgr.feedsDisabled = false;
    const wire = [];
    mgr.outFeeds.set(PEER, { append: async (e) => wire.push(e) });
    await fx.db.execute({
      sql: "INSERT INTO crow_instances (id, name, crow_id, status, trusted) VALUES (?, ?, ?, 'active', 1)",
      args: [PEER, PEER, `crow:${PEER}`],
    });

    const res = await drainOnce(mgr, fx.db, {});
    assert.equal(res.deleted, 0, "a blocked row is not consumed");
    assert.equal(wire.length, 0, "and nothing left the box");
    assert.equal(res.blockedIdRange, 1, "the pass counts it for the bell");
    const { rows: after } = await fx.db.execute("SELECT * FROM sync_outbox");
    assert.equal(after.length, 1, "the row waits, every pass");
    assert.equal(after[0].refused_at, null, "blocked is not refused");

    // §2.4 advance: one step moves a mark at most +1000, so 5000 never becomes reachable in one write.
    const tall = await insertSealed(fx.db, {
      table: "memories", op: "insert", row: { id: markBefore + 900, content: "close" }, author: "owner",
    });
    assert.ok(tall.lamport > 0);
    assert.equal(outboxHighWaterSealed("memories"), markBefore + 900, "an in-range id advances the mark to itself");
    const capped = await insertSealed(fx.db, {
      table: "memories", op: "insert", row: { id: markBefore + 900 + 5000, content: "still far" }, author: "owner",
    });
    assert.ok(capped.lamport > 0);
    assert.equal(outboxHighWaterSealed("memories"), markBefore + 900, "one step can never jump more than +1000");
    void sealedRow;
  } finally {
    fx.cleanup();
  }
});

test("the LIVE path blocks an out-of-range id the same way: sealed, QUEUED and blocked — never emitted, never dropped (I3)", async () => {
  const fx = fixture("live");
  try {
    await ensureSyncTables(fx.db);
    const mark = outboxHighWaterSealed("memories");
    const mgr = new InstanceSyncManager(IDENTITY, fx.db, "inst-idrange-live");
    mgr.feedsDisabled = false;
    const wire = [];
    mgr.outFeeds.set(PEER, { append: async (e) => wire.push(e) });
    await fx.db.execute({
      sql: "INSERT INTO crow_instances (id, name, crow_id, status, trusted) VALUES (?, ?, ?, 'active', 1)",
      args: [PEER, PEER, `crow:${PEER}`],
    });

    const before = (await fx.db.execute("SELECT COUNT(*) AS n FROM sync_outbox")).rows[0].n;
    const refused = await mgr.emitChange("memories", "insert", { id: mark + 40000, content: "poison", category: "general" });
    assert.equal(refused, null, "an out-of-range live emit is not emitted");
    assert.equal(wire.length, 0, "the peer got nothing");

    // §2.4's live-path rule (I3): the change is SEALED and QUEUED, and left BLOCKED — never emitted,
    // and never dropped either (the owner can --raise-hw it into range).
    const { rows: queued } = await fx.db.execute("SELECT * FROM sync_outbox ORDER BY id ASC");
    assert.equal(Number(queued.length), Number(before) + 1, "the live path queued it instead of dropping it");
    const blockedRow = queued.at(-1);
    assert.equal(verifyOutboxRowSealed(blockedRow).ok, true, "it is sealed (not an unsealed, held row)");
    const entry = outboxLedgerStateSealed().entries[blockedRow.entry_uuid];
    assert.ok(entry, "its ledger entry exists");
    assert.equal(entry.state, "queued");
    assert.equal(entry.blocked, "id-range", "and it is marked blocked, so --raise-hw can find it");
    assert.equal(outboxHighWaterSealed("memories"), mark, "an out-of-range id never drags the mark up");

    // A drain pass leaves it exactly where it is: never emitted.
    const pass = await drainOnce(mgr, fx.db, {});
    assert.equal(pass.blockedIdRange, 1, JSON.stringify(pass));
    assert.equal(wire.length, 0);

    // In range: unchanged behaviour.
    const ok = await mgr.emitChange("memories", "insert", { id: mark + 1, content: "fine", category: "general" });
    assert.equal(typeof ok, "number");
    assert.equal(wire.length, 1);
  } finally {
    fx.cleanup();
  }
});

// ── B2: the live path advances the mark, and an occupied slot is skipped ──

test("the LIVE path keeps working at the real seed: 20 consecutive owner inserts all succeed (B2)", async () => {
  const fx = fixture("live-many");
  try {
    // A real box seeds each mark at `min(MAX(id), 2^40)` — the boot converter, not the test helper's
    // near-2^40 default. `sealed` holds memories at a low, table-derived shape (other tests in this
    // file move it by their own writes), so this is the same tight window a live box has.
    const mark = outboxHighWaterSealed("memories");
    assert.ok(Number.isSafeInteger(mark) && mark < 2 ** 40, `a real seed, not the near-2^40 default (${mark})`);
    const mgr = new InstanceSyncManager(IDENTITY, fx.db, "inst-idrange-live-many");
    mgr.feedsDisabled = false;

    const ids = [];
    for (let i = 0; i < 20; i += 1) {
      ids.push(await insertMemory(fx.db, { content: `owner ${i}`, category: "general", importance: 5 }, { syncManager: mgr }));
    }
    assert.deepEqual(ids, Array.from({ length: 20 }, (_, i) => mark + 1 + i),
      "every insert got the next id (a live emit writes no outbox row, so the write's own advance is what moves the mark)");
    assert.equal(outboxHighWaterSealed("memories"), mark + 20, "the mark advanced to the last id written");
    assert.deepEqual((await memoryIds(fx.db)).length, 20);
    // The live path emits; it does not queue.
    assert.equal((await waitForOutbox(fx.db, { tries: 2 })).length, 0, "nothing was queued behind the live path");
  } finally {
    fx.cleanup();
  }
});

test("a peer's synced rows filling hw+1 … hw+8 are skipped: the next local insert succeeds (B2)", async () => {
  const fx = fixture("peer-occupied");
  try {
    const mark = outboxHighWaterSealed("memories");
    // A paired Crow's synced inserts leave exactly these rows here; the peer's ids never moved this
    // instance's mark, so `hw + 1` is occupied.
    for (let i = 1; i <= 8; i += 1) {
      await fx.db.execute({
        sql: "INSERT INTO memories (id, content, category, instance_id) VALUES (?, ?, 'general', ?)",
        args: [mark + i, `from the peer ${i}`, PEER],
      });
    }
    const id = await insertMemory(fx.db, { content: "the owner's own", category: "general", importance: 5 });
    assert.equal(id, mark + 9, "the allocator skipped every occupied slot in the window");
    assert.equal((await fx.db.execute({ sql: "SELECT content FROM memories WHERE id = ?", args: [mark + 1] })).rows[0].content,
      "from the peer 1", "the peer's rows are untouched");
    assert.equal(await waitForHighWater(mark + 9), mark + 9);
  } finally {
    fx.cleanup();
  }
});

test("an unset high-water mark REFUSES the write (no fallback to sqlite_sequence)", async () => {
  const fx = fixture("unset");
  try {
    // A second home whose ledger has no `hw.memories` yet — the boot converter has not seeded it.
    const unseeded = await installSealedOutbox({ label: "sync-outbox-id-range-unseeded", seedDefaults: false });
    try {
      assert.equal(syncOutboxSealInstalled(), true);
      assert.equal(outboxHighWaterSealed("memories"), null);
      assert.throws(() => allocateIdSealed("memories"), (e) => e.code === "SYNC_OUTBOX_HW_UNSET");
      await assert.rejects(
        () => insertMemory(fx.db, { content: "must not be written", category: "general", importance: 5 }),
        (e) => e.code === "SYNC_OUTBOX_HW_UNSET",
        "no id is invented when the mark is unknown",
      );
      assert.deepEqual(await memoryIds(fx.db), [], "nothing was inserted");
    } finally {
      unseeded.cleanup();
      // The unseeded cleanup cleared the slot; put the file's sealed home back.
      await maybeInstallHostOutboxSeal();
      assert.equal(syncOutboxSealInstalled(), true);
    }
  } finally {
    fx.cleanup();
  }
});