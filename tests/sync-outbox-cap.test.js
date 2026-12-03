/**
 * F1 §2.6 — `enforceOutboxCap` counts LIVE ledger entries, and evicts only a VERIFIED victim.
 *
 * The cap exists so a flood cannot fill the outbox; it must never become a weapon. Because crow.db is
 * bot-writable, a bot can add 10 000 unsealed rows in a second — under the old rule that would evict
 * (and NULL the stamp of) whatever the owner queued first. So the cap counts only rows whose host
 * ledger entry is `queued` or `sending`, and when it fires it moves a VERIFIED victim's entry to
 * refused (`cap-evicted`) and only then NULLs the victim's source-row stamp.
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
import { _setEligibilityForTest } from "../servers/shared/sync-emit.js";
import { ensureSyncTables } from "../servers/shared/sync-stamp.js";
import { enforceOutboxCap, insertSealed } from "../servers/shared/sync-outbox-seal.js";
import { installSealedOutbox } from "./helpers/sealed-outbox.mjs";

const REPO = join(import.meta.dirname, "..");
const instanceIdDir = mkdtempSync(join(tmpdir(), "crow-outbox-cap-id-"));
process.env.CROW_DATA_DIR = instanceIdDir;

const sealed = await installSealedOutbox({ label: "sync-outbox-cap", highWater: { memories: 1000 } });
_setEligibilityForTest(() => true);

after(() => {
  _setEligibilityForTest(null);
  sealed.cleanup();
  rmSync(instanceIdDir, { recursive: true, force: true });
});

function fixture(label) {
  const dir = mkdtempSync(join(tmpdir(), `crow-outbox-cap-${label}-`));
  execFileSync(process.execPath, ["scripts/init-db.js"], {
    env: { ...process.env, CROW_DATA_DIR: dir, CROW_DB_PATH: "" },
    cwd: REPO,
    stdio: "pipe",
  });
  const db = createDbClient(join(dir, "crow.db"));
  return {
    db,
    cleanup() {
      try { db.close(); } catch { /* closed */ }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const ledger = () => JSON.parse(readFileSync(sealed.ledgerPath, "utf8"));

test("an unsealed flood of 10 000 rows never evicts a sealed row and never NULLs a stamp", async () => {
  const fx = fixture("flood");
  try {
    await ensureSyncTables(fx.db);
    // The owner's real queued change (sealed, with a source row whose stamp matters).
    await fx.db.execute({ sql: "INSERT INTO memories (id, content) VALUES (1, 'mine')" });
    const mine = await insertSealed(fx.db, { table: "memories", op: "update", row: { id: 1, content: "mine" }, author: "owner" });
    assert.ok(mine.entryUuid);

    // The bot's flood: unsealed rows, older-by-id impossible, so they are simply ignored by the cap.
    await fx.db.execute(`
      WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 10000)
      INSERT INTO sync_outbox (table_name, op, row_json, lamport_ts)
      SELECT 'memories', 'update', json_object('id', n), n FROM seq;
    `);

    // The cap runs with the real limit; only ONE live entry exists, so it does not fire at all.
    const res = await enforceOutboxCap(fx.db);
    assert.equal(res.evicted, 0, "no eviction: held rows are not counted");
    assert.equal(res.count, 1, "the count is the LIVE entry count, not the row count");
    const { rows } = await fx.db.execute("SELECT COUNT(*) AS n FROM sync_outbox");
    assert.equal(Number(rows[0].n), 10001, "nothing was purged");

    const still = ledger().entries[mine.entryUuid];
    assert.equal(still.state, "queued", "the owner's sealed row is untouched");
    const { rows: mem } = await fx.db.execute("SELECT lamport_ts FROM memories WHERE id = 1");
    assert.equal(Number(mem[0].lamport_ts), mine.lamport, "and its source row keeps the stamp");
  } finally {
    fx.cleanup();
  }
});

test("at the cap, only a VERIFIED live victim is evicted — its entry first, then its source stamp", async () => {
  const fx = fixture("evict");
  try {
    await ensureSyncTables(fx.db);
    await fx.db.execute({ sql: "INSERT INTO memories (id, content) VALUES (1, 'one')" });
    await fx.db.execute({ sql: "INSERT INTO memories (id, content) VALUES (2, 'two')" });
    // An unsealed row first, so it is the OLDEST by id: the victim must still be chosen by
    // verification, not by age.
    await fx.db.execute({
      sql: "INSERT INTO sync_outbox (table_name, op, row_json, lamport_ts) VALUES ('memories', 'update', ?, 1)",
      args: [JSON.stringify({ id: 2, content: "two" })],
    });
    const first = await insertSealed(fx.db, { table: "memories", op: "update", row: { id: 1, content: "one" }, author: "owner" });
    await insertSealed(fx.db, { table: "memories", op: "update", row: { id: 2, content: "two" }, author: "owner" });

    const res = await enforceOutboxCap(fx.db, 2);
    assert.equal(res.evicted, 1, JSON.stringify(res));
    assert.equal(res.table, "memories");

    const entries = ledger().entries;
    assert.equal(entries[first.entryUuid].state, "refused");
    assert.equal(entries[first.entryUuid].reason, "cap-evicted");

    const { rows: mem } = await fx.db.execute("SELECT id, lamport_ts FROM memories ORDER BY id");
    assert.equal(mem[0].lamport_ts, null, "the evicted change's source stamp is NULLed (never left invisibly armed)");
    assert.ok(Number(mem[1].lamport_ts) > 0, "the other live change keeps its stamp");

    const { rows: left } = await fx.db.execute("SELECT id, outbox_mac FROM sync_outbox ORDER BY id");
    assert.equal(left.filter((r) => r.outbox_mac != null).length, 1, "one sealed row left (the evicted one is gone)");
    assert.ok(left.some((r) => r.outbox_mac == null), "the unsealed flood row was never the victim");
  } finally {
    fx.cleanup();
  }
});