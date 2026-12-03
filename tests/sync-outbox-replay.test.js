/**
 * F1 §2.5 — the drain's four outcomes, as seen from the LEDGER: verify, spend, hold, refuse.
 *
 * The outbox row is a claim; the host ledger (`secrets/sync-outbox-generations.json`) is the record
 * of what really happened to it. So:
 *   - a drained row re-inserted with the same `entry_uuid` is a REPLAY (its entry is gone: `done`),
 *     and is refused — never sent twice;
 *   - `delivered_json` and `claimed_at` are bookkeeping mirrors: resetting them causes NO second
 *     send, because retries go only to the peers missing from the LEDGER's `delivered` set;
 *   - a parked peer is retried on the next pass and gets exactly one entry;
 *   - a `refused_at` the ledger did not record (an entry still `queued`/`sending`) is TAMPERING: it is
 *     counted for the bell, the mirror is dropped, and the row is re-judged from the ledger;
 *   - a queued entry whose outbox row was deleted is still caught by the sweep (pruned as "not sent").
 *
 * Own scratch CROW_HOME/data/db; never the real ~/.crow.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createDbClient } from "../servers/db.js";
import { InstanceSyncManager } from "../servers/sharing/instance-sync.js";
import { drainOnce } from "../servers/sharing/sync-outbox-drain.js";
import { _setEligibilityForTest } from "../servers/shared/sync-emit.js";
import { ensureSyncTables } from "../servers/shared/sync-stamp.js";
import * as ed from "../node_modules/@noble/ed25519/index.js";
import { installSealedOutbox } from "./helpers/sealed-outbox.mjs";

const REPO = join(import.meta.dirname, "..");
const instanceIdDir = mkdtempSync(join(tmpdir(), "crow-outbox-replay-id-"));
process.env.CROW_DATA_DIR = instanceIdDir;

const sealed = await installSealedOutbox({ label: "sync-outbox-replay", highWater: { memories: 1000 } });
_setEligibilityForTest(() => true);

const TEST_PRIV = Buffer.alloc(32, 0x7c);
const IDENTITY = { ed25519Priv: TEST_PRIV, ed25519Pubkey: Buffer.from(await ed.getPublicKey(TEST_PRIV)).toString("hex") };

after(() => {
  _setEligibilityForTest(null);
  sealed.cleanup();
  rmSync(instanceIdDir, { recursive: true, force: true });
});

function fixture(label) {
  const dir = mkdtempSync(join(tmpdir(), `crow-outbox-replay-${label}-`));
  execFileSync(process.execPath, ["scripts/init-db.js"], {
    env: { ...process.env, CROW_DATA_DIR: dir, CROW_DB_PATH: "" },
    cwd: REPO,
    stdio: "pipe",
  });
  const db = createDbClient(join(dir, "crow.db"));
  const mgr = new InstanceSyncManager(IDENTITY, db, `inst-replay-${label}`);
  mgr.feedsDisabled = false;
  return {
    db,
    mgr,
    dir,
    wire: [],
    arm(peerId) {
      mgr.outFeeds.set(peerId, { append: async (e) => this.wire.push(JSON.parse(JSON.stringify(e))) });
    },
    cleanup() {
      try { db.close(); } catch { /* closed */ }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function registerPeer(db, id, status = "active") {
  await db.execute({
    sql: "INSERT INTO crow_instances (id, name, crow_id, status, trusted) VALUES (?, ?, ?, ?, 1)",
    args: [id, id, `crow:${id}`, status],
  });
}

const ledger = () => JSON.parse(readFileSync(sealed.ledgerPath, "utf8"));

/** Queue one sealed row through the seal itself (the writer's own path). */
async function queueSealed(db, { table = "contacts", op = "insert", row, lamportTs } = {}) {
  const { insertSealed } = await import("../servers/shared/sync-outbox-seal.js");
  await ensureSyncTables(db);
  return insertSealed(db, { table, op, row: row || { crow_id: "crow:replay" }, author: "owner", lamportTs });
}

async function rowById(db, id) {
  const { rows } = await db.execute({ sql: "SELECT * FROM sync_outbox WHERE id = ?", args: [id] });
  return rows[0] || null;
}

async function firstRowId(db) {
  const { rows } = await db.execute("SELECT id FROM sync_outbox ORDER BY id ASC LIMIT 1");
  return rows[0] ? Number(rows[0].id) : null;
}

// ── 1. a re-inserted, already-drained row is a replay ────────────────────

test("a drained row re-inserted with the same entry_uuid is REFUSED, never sent twice", async () => {
  const fx = fixture("reinsert");
  try {
    await registerPeer(fx.db, "peer-replay");
    fx.arm("peer-replay");
    const sealedRow = await queueSealed(fx.db);
    const original = await rowById(fx.db, await firstRowId(fx.db));
    assert.equal(original.entry_uuid, sealedRow.entryUuid);

    const first = await drainOnce(fx.mgr, fx.db);
    assert.equal(first.deleted, 1, JSON.stringify(first));
    assert.equal(fx.wire.length, 1);
    assert.equal(ledger().entries[original.entry_uuid], undefined, "a done entry is removed from the ledger");

    // The bot's move (or a restore): put the SAME sealed row back.
    await fx.db.execute({
      sql: `INSERT INTO sync_outbox (table_name, op, row_json, lamport_ts, entry_uuid, author, outbox_mac,
              outbox_generation, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [original.table_name, original.op, original.row_json, original.lamport_ts, original.entry_uuid,
        original.author, original.outbox_mac, original.outbox_generation, original.created_at],
    });

    const second = await drainOnce(fx.mgr, fx.db);
    assert.equal(second.emitted, 0, "a replay is never emitted");
    assert.equal(fx.wire.length, 1, "the peer got exactly one entry");
    const revived = await rowById(fx.db, await firstRowId(fx.db));
    assert.ok(revived, "the refused row is kept (purged after 7 days), not delete-and-forget");
    assert.ok(revived.refused_at, "the row's display mirror says it was refused");
    assert.equal(revived.refusal, "replay");
    assert.equal(ledger().entries[original.entry_uuid], undefined, "and NOTHING was added to the ledger for it (N3)");
  } finally {
    fx.cleanup();
  }
});

// ── 2. delivered_json / claimed_at are mirrors, not the record ───────────

test("a reset delivered_json and a cleared claimed_at cause NO second send (retries read the ledger)", async () => {
  const fx = fixture("mirror");
  try {
    await registerPeer(fx.db, "peer-a");
    await registerPeer(fx.db, "peer-b");
    fx.arm("peer-a"); // peer-b stays unarmed: the row is retained after a partial delivery
    await queueSealed(fx.db);

    const first = await drainOnce(fx.mgr, fx.db);
    assert.equal(first.deleted, 0, "peer-b has not been reached yet");

    const id = await firstRowId(fx.db);
    const kept = await rowById(fx.db, id);
    assert.deepEqual(JSON.parse(kept.delivered_json), { "peer-a": true });
    const entry = ledger().entries[kept.entry_uuid];
    assert.equal(entry.state, "sending", "the row was SPENT before its first emit");
    assert.equal(entry.delivered["peer-a"], true, "the ledger owns delivery");

    // The mirror is wiped, exactly what a bot with crow.db write access can do.
    await fx.db.execute({ sql: "UPDATE sync_outbox SET delivered_json = '{}', claimed_at = NULL WHERE id = ?", args: [id] });

    const second = await drainOnce(fx.mgr, fx.db);
    assert.equal(fx.wire.filter((e) => e.row.crow_id === "crow:replay").length, 1,
      "peer-a received the change exactly once, whatever the mirror says");
    assert.equal(second.deleted, 0, "still waiting on peer-b, whose mark comes only from the ledger");

    // Now arm peer-b: the retry goes ONLY to it.
    fx.arm("peer-b");
    const third = await drainOnce(fx.mgr, fx.db);
    assert.equal(third.deleted, 1, JSON.stringify(third));
    const byPeer = fx.wire.map((e) => JSON.stringify(e.row.crow_id));
    assert.equal(byPeer.length, 2, "one append per peer, no duplicate to peer-a");
  } finally {
    fx.cleanup();
  }
});

// ── 3. a forged refused_at is tampering, re-judged from the ledger ───────

test("a refused_at the ledger did not record is tampering: counted for the bell, mirror dropped, row re-judged", async () => {
  const fx = fixture("forged");
  try {
    await registerPeer(fx.db, "peer-t");
    fx.arm("peer-t");
    await queueSealed(fx.db);
    const id = await firstRowId(fx.db);
    // A bot parks the row out of the drain's claim filter.
    await fx.db.execute({ sql: "UPDATE sync_outbox SET refused_at = datetime('now'), refusal = 'forged' WHERE id = ?", args: [id] });

    const notices = [];
    const pass = await drainOnce(fx.mgr, fx.db, { notify: async (_db, n) => notices.push(n) });
    assert.equal(pass.tampered, 1, "the sweep counts the forged marker");
    assert.equal(fx.wire.length, 1, "and the row is judged by the LEDGER (queued → sent), not by the mirror");
    assert.ok(notices.some((n) => n.metadata?.kind === "refused"), "an altered queue rings the refused bell (this module's own contract)");
    const gone = await rowById(fx.db, id);
    assert.equal(gone, null, "delivered and deleted");
  } finally {
    fx.cleanup();
  }
});

// ── 4. the sweep catches a row that vanished ─────────────────────────────

test("a queued entry whose outbox row was deleted is pruned by the sweep after 10 minutes (counted 'not sent')", async () => {
  const fx = fixture("vanished");
  try {
    await registerPeer(fx.db, "peer-v");
    fx.arm("peer-v");
    const queued = await queueSealed(fx.db);
    const id = await firstRowId(fx.db);
    const kept = await rowById(fx.db, id);

    // A bot deletes the owner's queued row; the entry stays `queued`.
    await fx.db.execute({ sql: "DELETE FROM sync_outbox WHERE id = ?", args: [id] });
    // Backdate the entry past the 10-minute orphan window.
    const led = ledger();
    led.entries[queued.entryUuid].at = new Date(Date.now() - 11 * 60 * 1000).toISOString();
    const { writeFileSync } = await import("node:fs");
    writeFileSync(sealed.ledgerPath, JSON.stringify(led) + "\n", { mode: 0o600 });

    const notices = [];
    const pass = await drainOnce(fx.mgr, fx.db, { notify: async (_db, n) => notices.push(n) });
    assert.equal(fx.wire.length, 0, "nothing was sent");
    assert.equal(pass.sweptNotSent, 1, "the sweep counts the lost change");
    assert.equal(ledger().entries[queued.entryUuid], undefined, "and prunes its entry");
    // I1: "not sent" used to be a return value only, so a bot deleting (or backdating away) the
    // owner's queued row warned nobody. It rings the stuck bell: the change really has not reached the
    // other Crows for more than 10 minutes, and it never will unless the owner acts.
    const stuck = notices.filter((n) => n.metadata?.kind === "stuck");
    assert.equal(stuck.length, 1, "a lost queued change rings the sync-outbox bell");
    assert.ok(stuck[0].metadata.count >= 1);
    assert.ok(kept, "the row really was deleted (sanity)");
  } finally {
    fx.cleanup();
  }
});

test("a REFUSED row is purged after 7 days; its ledger entry is left alone and pruned as an orphan", async () => {
  const fx = fixture("refused-purge");
  try {
    await registerPeer(fx.db, "peer-purge");
    fx.arm("peer-purge");
    const queued = await queueSealed(fx.db);
    // A wrong MAC: the row is refused on the spot. Its ledger entry is NOT touched: a row that
    // failed verification never proved it owns that entry_uuid.
    await fx.db.execute({
      sql: "UPDATE sync_outbox SET outbox_mac = ? WHERE entry_uuid = ?",
      args: [`h1.${queued.mac.split(".")[1]}.${"0".repeat(64)}`, queued.entryUuid],
    });
    await drainOnce(fx.mgr, fx.db);
    let { rows } = await fx.db.execute("SELECT refused_at, refusal FROM sync_outbox");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].refusal, "mac-mismatch");
    assert.equal(ledger().entries[queued.entryUuid].state, "queued", "the entry is not refused by an unverified row");
    // The next pass does not treat that refusal as tampering (the row does not verify).
    await drainOnce(fx.mgr, fx.db);
    ({ rows } = await fx.db.execute("SELECT refusal FROM sync_outbox"));
    assert.equal(rows[0].refusal, "mac-mismatch", "the refusal stands");

    // Eight days later the row is gone; the ledger's refused entry is pruned on the same clock.
    await fx.db.execute({ sql: "UPDATE sync_outbox SET refused_at = datetime('now', '-8 days')" });
    const led = ledger();
    led.entries[queued.entryUuid].at = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();
    const { writeFileSync } = await import("node:fs");
    writeFileSync(sealed.ledgerPath, JSON.stringify(led) + "\n", { mode: 0o600 });
    await drainOnce(fx.mgr, fx.db);
    ({ rows } = await fx.db.execute("SELECT id FROM sync_outbox"));
    assert.deepEqual(rows, [], "the refused row was purged");
    // With its row gone, the old queued entry is an orphan and the next sweep prunes it.
    await drainOnce(fx.mgr, fx.db);
    assert.equal(ledger().entries[queued.entryUuid], undefined, "and its entry is pruned as an orphan");
  } finally {
    fx.cleanup();
  }
});

// ── 5. a held row (unsealed / foreign key) is never sent and never purged ─

test("an unsealed row is HELD: the drain never claims it, never refuses it, never purges it", async () => {
  const fx = fixture("held");
  try {
    await registerPeer(fx.db, "peer-h");
    fx.arm("peer-h");
    await ensureSyncTables(fx.db);
    await fx.db.execute({
      sql: "INSERT INTO sync_outbox (table_name, op, row_json, lamport_ts) VALUES ('contacts', 'insert', ?, 7)",
      args: [JSON.stringify({ crow_id: "crow:held" })],
    });
    await drainOnce(fx.mgr, fx.db);
    const { rows } = await fx.db.execute("SELECT * FROM sync_outbox");
    assert.equal(rows.length, 1, "still there, waiting for owner review");
    assert.equal(rows[0].refused_at, null, "held is not refused");
    assert.equal(fx.wire.length, 0, "and never sent");
    assert.deepEqual(Object.keys(ledger().entries), [], "no ledger entry was invented for it (N3)");
  } finally {
    fx.cleanup();
  }
});
// ── I1: the tamper re-check is deterministic, and no flood can hide the target ─

test("5001 junk rows cannot hide the owner's tampered row from the tamper re-check (I1)", async () => {
  const fx = fixture("tamper-flood");
  try {
    await registerPeer(fx.db, "peer-flood");
    fx.arm("peer-flood");
    await ensureSyncTables(fx.db);
    // A bot parks 5001 rows as `refused` FIRST, so the owner's row is the LAST id and an unordered
    // `LIMIT 5000` read would never reach it.
    await fx.db.execute({
      sql: `INSERT INTO sync_outbox (table_name, op, row_json, lamport_ts, refused_at, refusal)
            WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 5001)
            SELECT 'research_notes', 'insert', '{"id":' || i || '}', 1, datetime('now'), 'junk' FROM n`,
    });
    const queued = await queueSealed(fx.db);
    const { rows } = await fx.db.execute({ sql: "SELECT id FROM sync_outbox WHERE entry_uuid = ?", args: [queued.entryUuid] });
    const ownerId = Number(rows[0].id);
    assert.ok(ownerId > 5000, "the owner's row really is behind the flood");
    // The bot forges the mirror on it; its ledger entry is still `queued`.
    await fx.db.execute({ sql: "UPDATE sync_outbox SET refused_at = datetime('now'), refusal = 'forged' WHERE id = ?", args: [ownerId] });

    const pass = await drainOnce(fx.mgr, fx.db);
    assert.equal(pass.tampered, 1, "the re-check reached the row the LEDGER names, behind 5001 junk rows");
    assert.equal(fx.wire.length, 1, "and it was re-judged from the ledger: queued → sent");
    assert.equal(await rowById(fx.db, ownerId), null, "delivered and deleted");
  } finally {
    fx.cleanup();
  }
});

test("a junk row naming an owner entry's uuid cannot get that entry refused", async () => {
  const fx = fixture("junk-uuid");
  try {
    await registerPeer(fx.db, "peer-junk");
    fx.arm("peer-junk");
    const queued = await queueSealed(fx.db);
    // A bot rewrites the owner's queued row into junk under the same entry_uuid (a bad MAC).
    await fx.db.execute({
      sql: "UPDATE sync_outbox SET row_json = ?, outbox_mac = ? WHERE entry_uuid = ?",
      args: ['{"id":1,"content":"junk"}', `h1.${queued.mac.split(".")[1]}.${"f".repeat(64)}`, queued.entryUuid],
    });
    await drainOnce(fx.mgr, fx.db);
    const { rows } = await fx.db.execute("SELECT refusal FROM sync_outbox");
    assert.equal(rows[0].refusal, "mac-mismatch", "the junk row is refused");
    const e = ledger().entries[queued.entryUuid];
    assert.ok(e && e.state !== "refused", "the owner's entry is never marked refused by a row that failed verification");
  } finally {
    fx.cleanup();
  }
});
