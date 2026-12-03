/**
 * F1 §2.4 / N3 — the ledger only ever grows with the REAL rate of sealed writes.
 *
 * The outbox table is bot-writable, so a flood of junk rows must cost sync nothing: the drain never
 * creates a ledger entry for a row nobody recorded, refuses those rows in memory only (for the bell),
 * and the host ledger's 8 MiB cap can never be filled by them.
 *
 * Own scratch CROW_HOME/data/db; never the real ~/.crow.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createDbClient } from "../servers/db.js";
import { InstanceSyncManager } from "../servers/sharing/instance-sync.js";
import { drainOnce } from "../servers/sharing/sync-outbox-drain.js";
import { ensureSyncTables } from "../servers/shared/sync-stamp.js";
import * as ed from "../node_modules/@noble/ed25519/index.js";
import { installSealedOutbox } from "./helpers/sealed-outbox.mjs";

const REPO = join(import.meta.dirname, "..");
const instanceIdDir = mkdtempSync(join(tmpdir(), "crow-outbox-bound-id-"));
process.env.CROW_DATA_DIR = instanceIdDir;

const sealed = await installSealedOutbox({ label: "sync-outbox-ledger-bound", highWater: { memories: 1000 } });
const TEST_PRIV = Buffer.alloc(32, 0x5d);
const IDENTITY = { ed25519Priv: TEST_PRIV, ed25519Pubkey: Buffer.from(await ed.getPublicKey(TEST_PRIV)).toString("hex") };

after(() => {
  sealed.cleanup();
  rmSync(instanceIdDir, { recursive: true, force: true });
});

function fixture(label) {
  const dir = mkdtempSync(join(tmpdir(), `crow-outbox-bound-${label}-`));
  execFileSync(process.execPath, ["scripts/init-db.js"], {
    env: { ...process.env, CROW_DATA_DIR: dir, CROW_DB_PATH: "" },
    cwd: REPO,
    stdio: "pipe",
  });
  const db = createDbClient(join(dir, "crow.db"));
  const mgr = new InstanceSyncManager(IDENTITY, db, `inst-bound-${label}`);
  mgr.feedsDisabled = false;
  return {
    db,
    mgr,
    cleanup() {
      try { db.close(); } catch { /* closed */ }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const ledgerEntries = () => {
  const path = sealed.ledgerPath;
  if (!existsSync(path)) return {};
  return JSON.parse(readFileSync(path, "utf8")).entries || {};
};

test("100 000 raw / bad-MAC rows add NO ledger entries and move only the in-memory counter", async () => {
  const fx = fixture("flood");
  try {
    await fx.db.execute({
      sql: "INSERT INTO crow_instances (id, name, crow_id, status, trusted) VALUES ('peer-flood', 'peer-flood', 'crow:flood', 'active', 1)",
    });
    const wire = [];
    fx.mgr.outFeeds.set("peer-flood", { append: async (e) => wire.push(e) });
    await ensureSyncTables(fx.db);

    const before = statSync(sealed.ledgerPath).size;
    // 100 000 rows: half unsealed, half carrying a MAC-shaped string that cannot verify.
    await fx.db.execute(`
      WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 100000)
      INSERT INTO sync_outbox (table_name, op, row_json, lamport_ts, entry_uuid, author, outbox_mac, outbox_generation)
      SELECT 'contacts', 'insert', json_object('crow_id', 'crow:' || n), n,
             printf('%032x', n), 'owner',
             CASE WHEN n % 2 = 0 THEN NULL ELSE printf('h1.%016x.%064x', n, n) END,
             1
      FROM seq;
    `);
    const { rows: counted } = await fx.db.execute("SELECT COUNT(*) AS n FROM sync_outbox");
    assert.equal(Number(counted[0].n), 100000);

    const pass = await drainOnce(fx.mgr, fx.db, { batchSize: 500 });
    assert.equal(wire.length, 0, "nothing was emitted");
    assert.equal(pass.deleted, 0, "and nothing was consumed or purged unseen");

    assert.deepEqual(ledgerEntries(), {}, "the ledger holds no entry for a row nobody recorded");
    assert.ok(statSync(sealed.ledgerPath).size - before < 2048, "the ledger file did not grow");
    assert.equal((await fx.db.execute("SELECT COUNT(*) AS n FROM sync_outbox")).rows[0].n, 100000,
      "the flood is held, not destroyed");
  } finally {
    fx.cleanup();
  }
});