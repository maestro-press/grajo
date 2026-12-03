/**
 * F1 §2.2: the lamport is minted BEFORE the MAC, so two writers can land in INVERTED id order
 * (id n+1, then n) — and that is harmless, because every peer resolves each row by its own lamport.
 *
 * The writer is two steps by design: `mintLamport` (one atomic UPDATE … RETURNING), then one batch
 * (floor + literal stamp + INSERT). A crash between them leaves only a gap in the counter, which
 * Lamport tolerates. What this test proves is the consequence the design accepts:
 *
 *   - two sealed rows delivered in the OPPOSITE order to their lamports both still arrive (different
 *     keys: nothing to resolve);
 *   - the same row updated twice, delivered newest-first and then with the older row last, converges
 *     on the NEWER content on a second instance — a peer that applied by arrival order would lose it.
 *
 * Two scratch Crow instances (their own data dir, db and identity), one wire in between; never the
 * real ~/.crow.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as ed from "../node_modules/@noble/ed25519/index.js";
import { sha512 } from "../node_modules/@noble/hashes/sha2.js";

// This test file has no static import of the sync stack (it loads it inside the test), and
// `getPublicKey` needs the hash wired up first — the same line satellite-protocol.js sets.
ed.etc.sha512Sync = (...m) => sha512(ed.etc.concatBytes(...m));

const REPO = fileURLToPath(new URL("..", import.meta.url));
const PRIV = Buffer.alloc(32, 0x4d);
const IDENTITY = { ed25519Priv: PRIV, ed25519Pubkey: Buffer.from(await ed.getPublicKey(PRIV)).toString("hex") };

function mkScratch(label) {
  return mkdtempSync(join(tmpdir(), `sync-outbox-lamport-${label}-`));
}
function runInitDb(dataDir) {
  execFileSync(process.execPath, ["scripts/init-db.js"], {
    cwd: REPO, env: { ...process.env, CROW_DATA_DIR: dataDir, CROW_DB_PATH: "", CROW_HOME: join(dataDir, "home") }, stdio: "pipe",
  });
}
const rows = async (db, sql, args = []) => (await db.execute({ sql, args })).rows;

test("two sealed writes in inverted id order both arrive, and the peer resolves the row by lamport", { timeout: 60_000 }, async () => {
  const dir1 = mkScratch("src");
  const dir2 = mkScratch("peer");
  runInitDb(dir1);
  runInitDb(dir2);
  mkdirSync(join(dir1, "home", "secrets"), { recursive: true, mode: 0o700 });

  const prevDataDir = process.env.CROW_DATA_DIR;
  process.env.CROW_DATA_DIR = dir1;
  process.env.CROW_HOME = join(dir1, "home");
  process.env.CROW_INSTANCES_JSON_PATH = join(dir1, "instances.json");
  let db1 = null;
  let db2 = null;
  try {
    // The gateway's two key steps: the master, then the derived outbox key.
    const tokenMac = await import("../servers/shared/token-mac.js");
    const boot = await import("../servers/gateway/boot/sync-outbox-key.js");
    tokenMac.ensureKey({ allowCreate: true, mirrorConverted: false, h1ValuesExist: false, crowHome: join(dir1, "home") });
    boot.ensureSyncOutboxKey({ crowHome: join(dir1, "home") });
    const seal = await import("../servers/shared/sync-outbox-seal.js");
    // The boot converter's two remaining steps (§2.7): seed the id high-water marks (the drain's id
    // range needs them) and record the era (without it the drain HOLDS every row).
    seal.setOutboxHighWater("memories", 200);
    seal.writeOutboxEraState("converted");
    const { createDbClient } = await import("../servers/db.js");
    const { ensureSyncTables } = await import("../servers/shared/sync-stamp.js");
    const { InstanceSyncManager } = await import("../servers/sharing/instance-sync.js");
    const { drainOnce } = await import("../servers/sharing/sync-outbox-drain.js");
    const { getOrCreateLocalInstanceId } = await import("../servers/gateway/instance-registry.js");

    db1 = createDbClient(join(dir1, "crow.db"));
    await ensureSyncTables(db1);
    const instanceId1 = getOrCreateLocalInstanceId();
    const mgr1 = new InstanceSyncManager(IDENTITY, db1, instanceId1);
    mgr1.feedsDisabled = false; // the suite exports CROW_DISABLE_INSTANCE_SYNC=1

    const PEER_ID = "peer-lamport-order";
    await db1.execute({
      sql: "INSERT INTO crow_instances (id, name, crow_id, status, trusted) VALUES (?, ?, ?, 'active', 1)",
      args: [PEER_ID, PEER_ID, `crow:${PEER_ID}`],
    });
    const wire = [];
    mgr1.outFeeds.set(PEER_ID, { append: async (e) => wire.push(JSON.parse(JSON.stringify(e))) });

    db2 = createDbClient(join(dir2, "crow.db"));
    await ensureSyncTables(db2);
    const mgr2 = new InstanceSyncManager(IDENTITY, db2, PEER_ID);
    mgr2.feedsDisabled = false;

    // ── two DIFFERENT rows, sealed in call order, then delivered in the reverse order ──
    await db1.execute({ sql: "INSERT INTO memories (id, content, category, lamport_ts) VALUES (201, 'row A', 'general', 0)" });
    await db1.execute({ sql: "INSERT INTO memories (id, content, category, lamport_ts) VALUES (202, 'row B', 'general', 0)" });
    const a = await seal.insertSealed(db1, {
      table: "memories", op: "insert", author: "owner",
      row: { id: 201, content: "row A", category: "general", source: "lamport-order" },
    });
    const b = await seal.insertSealed(db1, {
      table: "memories", op: "insert", author: "owner",
      row: { id: 202, content: "row B", category: "general", source: "lamport-order" },
    });
    assert.ok(b.lamport > a.lamport, "the second writer minted the higher lamport");
    // The inversion the design accepts: b's row goes FIRST down the drain (lower id).
    await db1.execute({ sql: "UPDATE sync_outbox SET id = 1001 WHERE entry_uuid = ?", args: [a.entryUuid] });
    await db1.execute({ sql: "UPDATE sync_outbox SET id = 1000 WHERE entry_uuid = ?", args: [b.entryUuid] });

    const drained = await drainOnce(mgr1, db1, {});
    assert.equal(drained.deleted, 2, `both sealed rows were delivered: ${JSON.stringify(drained)}`);
    assert.deepEqual(wire.map((e) => [e.op, e.row.id, Number(e.lamport_ts)]), [
      ["insert", 202, b.lamport],
      ["insert", 201, a.lamport],
    ]);
    for (const entry of wire) await mgr2._applyEntry(instanceId1, entry);
    const arrived = await rows(db2, "SELECT id FROM memories WHERE id IN (201, 202) ORDER BY id");
    assert.deepEqual(arrived.map((r) => Number(r.id)), [201, 202], "both applied on the peer despite the inversion");

    // ── the SAME row, three writes, delivered newest-first and then with the oldest LAST ──
    wire.length = 0;
    await db1.execute({ sql: "INSERT INTO memories (id, content, category, lamport_ts) VALUES (300, 'v0', 'general', 0)" });
    const write = async (content, op) => seal.insertSealed(db1, {
      table: "memories", op, author: "owner",
      row: { id: 300, content, category: "general", source: "lamport-order" },
    });
    const l0 = await write("v0", "insert");
    const l1 = await write("v1", "update");
    const l2 = await write("v2", "update");
    assert.ok(l2.lamport > l1.lamport && l1.lamport > l0.lamport);
    await db1.execute({ sql: "UPDATE sync_outbox SET id = 2000 WHERE entry_uuid = ?", args: [l0.entryUuid] });
    await db1.execute({ sql: "UPDATE sync_outbox SET id = 2001 WHERE entry_uuid = ?", args: [l2.entryUuid] });
    await db1.execute({ sql: "UPDATE sync_outbox SET id = 2002 WHERE entry_uuid = ?", args: [l1.entryUuid] });

    const drained2 = await drainOnce(mgr1, db1, {});
    assert.equal(drained2.deleted, 3, JSON.stringify(drained2));
    assert.deepEqual(wire.map((e) => Number(e.lamport_ts)), [l0.lamport, l2.lamport, l1.lamport],
      "the wire carries the newest update BEFORE the older one (the inversion)");
    for (const entry of wire) await mgr2._applyEntry(instanceId1, entry);
    const final = (await rows(db2, "SELECT content, lamport_ts FROM memories WHERE id = 300"))[0];
    assert.equal(final.content, "v2", "the peer kept the newest write even though the older one arrived last");
    assert.equal(Number(final.lamport_ts), l2.lamport, "and its lamport was never moved backward");
  } finally {
    if (prevDataDir === undefined) delete process.env.CROW_DATA_DIR;
    else process.env.CROW_DATA_DIR = prevDataDir;
    try { db1?.close(); } catch { /* closed */ }
    try { db2?.close(); } catch { /* closed */ }
    rmSync(dir1, { recursive: true, force: true });
    rmSync(dir2, { recursive: true, force: true });
  }
});