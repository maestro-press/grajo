/**
 * F1 completion — the boot SEED must ignore a near-ceiling OUTLIER.
 *
 * `servers/gateway/boot/sync-outbox-mac.js` step 3 seeds a table's `hw.<table>` mark so the owner's
 * allocator (`allocateId`, cap = `min(hw + 1000, 2^40)`) has room above it. On an empty table that is
 * 0. But a single planted row near the ceiling — an old peer's row, a repaired mark, a bot's direct
 * write — used to drag the mark to the ceiling, leaving the allocator NO id at all: the owner's first
 * memory write after boot took the last slot and every write after it threw
 * `SYNC_OUTBOX_ID_RANGE_EXHAUSTED`.
 *
 * The rule pinned here (2^39, `SYNC_ID_NEAR_CAP`, the same number the near-cap notice uses):
 *   - the seed is `MAX(id)` over rows at or below 2^39, and 0 when there are none — a row ABOVE it
 *     contributes nothing;
 *   - one warn line names the table and the COUNT of such rows (never their content), and the
 *     existing near-cap notice rings, once a day (the dedupe is `sync-id-bound.js`'s);
 *   - the sequence check is unchanged: `seq` or `MAX(id)` above 2^40 still leaves the mark UNSET;
 *   - an already-set mark is never re-seeded, and a table with nothing above 2^39 seeds `MAX(id)`
 *     exactly as before;
 *   - with the mark seeded below the outlier, the allocator's occupied-window logic skips the planted
 *     id when the window reaches it, so the owner keeps writing.
 *
 * Own scratch CROW_HOME/data/db per test; never the real ~/.crow.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createDbClient } from "../servers/db.js";
import { runSyncOutboxMacBoot } from "../servers/gateway/boot/sync-outbox-mac.js";
import {
  clearSyncOutboxSeal, outboxHighWaterSealed, syncOutboxSealInstalled,
} from "../servers/shared/sync-outbox-seam.js";
import { withAllocatedId } from "../servers/shared/sync-id-alloc.js";
import { SYNC_ID_NEAR_CAP, _resetSyncIdNoticesForTest } from "../servers/sharing/sync-id-bound.js";
import { installSealedOutbox, writeSealedOutboxKey } from "./helpers/sealed-outbox.mjs";

const ROOT = join(import.meta.dirname, "..");
const CEILING = 2 ** 40;
const NEAR_CAP = SYNC_ID_NEAR_CAP;
const NEAR_CAP_NOTICE = "instance-sync:id-near-cap";

// ── scratch worlds ──────────────────────────────────────────────────────────

const rows = async (db, sql, args = []) => (await db.execute({ sql, args })).rows ?? [];
const count = async (db, sql, args = []) => Number((await rows(db, sql, args))[0]?.n ?? 0);
const maxId = async (db, table) => Number((await rows(db, `SELECT COALESCE(MAX(id), 0) AS m FROM ${table}`))[0]?.m ?? 0);

/** A fresh crow.db (`scripts/init-db.js`) plus a scratch Crow home holding the derived key file. */
function world(label) {
  const dir = mkdtempSync(join(tmpdir(), `crow-hw-seed-${label}-`));
  const dataDir = join(dir, "data");
  const crowHome = join(dir, "home");
  mkdirSync(dataDir, { recursive: true });
  const dbPath = join(dataDir, "crow.db");
  execFileSync(process.execPath, ["scripts/init-db.js"], {
    cwd: ROOT,
    env: { ...process.env, CROW_DATA_DIR: dataDir, CROW_DB_PATH: dbPath, CROW_HOME: crowHome },
    stdio: "pipe",
  });

  const prev = { home: process.env.CROW_HOME, data: process.env.CROW_DATA_DIR, db: process.env.CROW_DB_PATH };
  process.env.CROW_HOME = crowHome;
  process.env.CROW_DATA_DIR = dataDir;
  process.env.CROW_DB_PATH = dbPath;
  // Whatever an earlier test left installed is not this world's seal.
  clearSyncOutboxSeal();
  // Only the derived key file is planted: the BOOT converter installs the seal itself.
  writeSealedOutboxKey(crowHome);

  return {
    dir, crowHome, dbPath,
    db: createDbClient(dbPath),
    cleanup() {
      try { this.db.close(); } catch { /* already closed */ }
      clearSyncOutboxSeal();
      if (prev.home === undefined) delete process.env.CROW_HOME; else process.env.CROW_HOME = prev.home;
      if (prev.data === undefined) delete process.env.CROW_DATA_DIR; else process.env.CROW_DATA_DIR = prev.data;
      if (prev.db === undefined) delete process.env.CROW_DB_PATH; else process.env.CROW_DB_PATH = prev.db;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** One ordinary memory row (an autoincrement id), then one at `id`. */
async function memoryAt(db, id, content = `planted at ${id}`) {
  await db.execute({
    sql: "INSERT INTO memories (id, category, content, importance) VALUES (?, 'general', ?, 5)",
    args: [id, content],
  });
}

async function ordinaryMemories(db, n) {
  for (let i = 0; i < n; i += 1) {
    await db.execute({ sql: "INSERT INTO memories (category, content) VALUES ('general', ?)", args: [`ordinary ${i}`] });
  }
}

/** The boot, with its two output seams captured. */
async function boot(w, { crowHome = w.crowHome } = {}) {
  const warns = [];
  const logs = [];
  const result = await runSyncOutboxMacBoot({
    db: w.db,
    crowHome,
    notify: async () => {},
    log: (line) => logs.push(line),
    warn: (line) => warns.push(line),
  });
  return { result, warns, logs };
}

const nearCapNotices = (db) => count(db, "SELECT COUNT(*) AS n FROM notifications WHERE source = ?", [NEAR_CAP_NOTICE]);

// ── 1. the outlier is ignored ───────────────────────────────────────────────

test("the seed ignores a row at 2^40-1: hw is the largest id at or below 2^39, with one warn line and one notice", async () => {
  const w = world("outlier");
  try {
    await ordinaryMemories(w.db, 3);
    await memoryAt(w.db, CEILING - 1, "a planted near-ceiling row");
    _resetSyncIdNoticesForTest();

    const { result, warns } = await boot(w);
    assert.equal(result.state, "converted");
    assert.equal(outboxHighWaterSealed("memories"), 3,
      `the mark must be the largest id at or below 2^39 (3), not the planted ${CEILING - 1}`);
    assert.equal(result.seeded.memories, 3);
    // The other four tables are empty and seed at 0, exactly as before.
    for (const table of ["research_notes", "shared_items", "relay_config", "glasses_note_sessions"]) {
      assert.equal(result.seeded[table], 0, `${table}: an empty table seeds at 0`);
    }

    const about = warns.filter((line) => String(line).includes("memories"));
    assert.equal(about.length, 1, `exactly one warn line names memories, got: ${JSON.stringify(warns)}`);
    assert.match(about[0], /\b1 row/, "the warn line names the COUNT of rows above the near-cap mark");
    assert.match(about[0], /above/, "the warn line says the rows are above the mark");
    assert.ok(!about[0].includes("a planted near-ceiling row"), "never the row's content");

    assert.equal(await nearCapNotices(w.db), 1, "the existing near-cap notice rings once");

    // A second boot (a fresh home, so every mark is seeded again — with the dedupe's in-process latch
    // cleared) must NOT ring a second notice: the daily dedupe also holds in the notifications table.
    _resetSyncIdNoticesForTest();
    const home2 = join(w.dir, "home2");
    writeSealedOutboxKey(home2);
    const again = await boot(w, { crowHome: home2 });
    assert.equal(again.result.state, "converted");
    assert.equal(again.result.seeded.memories, 3, "a fresh ledger seeds the same value");
    assert.equal(await nearCapNotices(w.db), 1, "the near-cap notice is deduped per day");
  } finally {
    w.cleanup();
  }
});

test("an already-set mark is never re-seeded, and rows arriving above it change nothing", async () => {
  const w = world("idempotent");
  try {
    await ordinaryMemories(w.db, 2);
    await memoryAt(w.db, CEILING - 1);
    _resetSyncIdNoticesForTest();
    const first = await boot(w);
    assert.equal(first.result.seeded.memories, 2);

    // Nothing a bot can write lowers a mark: an SET mark stays, whatever the table holds now.
    await ordinaryMemories(w.db, 1); // id 3, still far below the near-cap mark
    const second = await boot(w);
    assert.equal(second.result.seeded.memories, 2, "a set mark is reported, never re-seeded");
    assert.equal(outboxHighWaterSealed("memories"), 2, "and never raised by a re-run either");
    assert.equal(second.warns.filter((line) => String(line).includes("memories")).length, 0,
      "a table whose mark is already set is not scanned, so no second warn line");
  } finally {
    w.cleanup();
  }
});

test("a table with nothing above 2^39 seeds MAX(id), exactly as before — no warn line, no notice", async () => {
  const w = world("ordinary");
  try {
    await ordinaryMemories(w.db, 5);
    _resetSyncIdNoticesForTest();
    const { result, warns } = await boot(w);
    assert.equal(result.seeded.memories, 5, "MAX(id) where every row is below the near-cap mark");
    assert.equal(outboxHighWaterSealed("memories"), 5);
    assert.deepEqual(warns.filter((line) => String(line).includes("memories")), [], "no warn line");
    assert.equal(await nearCapNotices(w.db), 0, "no near-cap notice");
    assert.equal(result.sequenceFailed.length, 0, "no table failed its sequence check");
  } finally {
    w.cleanup();
  }
});

test("the sequence check is unchanged: a MAX(id) above 2^40 still leaves the mark UNSET", async () => {
  const w = world("poisoned");
  try {
    await ordinaryMemories(w.db, 1);
    // Above the absolute bound: the table is poisoned, and the mark must stay unset (fail closed).
    await memoryAt(w.db, CEILING + 1);
    _resetSyncIdNoticesForTest();
    const { result } = await boot(w);
    assert.deepEqual(result.sequenceFailed, ["memories"], `memories must fail the check: ${JSON.stringify(result.sequenceFailed)}`);
    assert.equal(outboxHighWaterSealed("memories"), null, "no mark is seeded for a poisoned table");
    assert.equal(result.seeded.memories, undefined);
  } finally {
    w.cleanup();
  }
});

// ── 2. the allocator keeps working past the outlier ─────────────────────────

test("with hw seeded below the outlier, the allocator hands out hw+1, hw+2, then SKIPS the planted row", async () => {
  const w = world("allocator");
  const slot = NEAR_CAP - 5;
  const planted = NEAR_CAP - 2;
  const sealed = await installSealedOutbox({
    label: "hw-seed-alloc", home: w.crowHome, highWater: { memories: slot },
  });
  try {
    assert.equal(syncOutboxSealInstalled(), true, "the host allocator needs the seal installed");
    assert.equal(outboxHighWaterSealed("memories"), slot, "the mark is seeded below the outlier");

    // The planted row (a peer's, a bot's direct write): it is INSIDE the window (hw, hw + 1000].
    await memoryAt(w.db, planted, "planted inside the window");
    assert.equal(await maxId(w.db, "memories"), planted);

    const taken = [];
    for (let i = 0; i < 3; i += 1) {
      const id = await withAllocatedId("memories", async (allocated) => {
        assert.ok(Number.isSafeInteger(allocated), "the seal is installed, so the id comes from the ledger");
        await w.db.execute({
          sql: "INSERT INTO memories (id, category, content, importance) VALUES (?, 'general', ?, 5)",
          args: [allocated, `owner write ${i} at ${allocated}`],
        });
        return allocated;
      }, { db: w.db });
      taken.push(id);
    }

    assert.deepEqual(taken, [slot + 1, slot + 2, slot + 4],
      `the allocator must hand out ${slot + 1}, ${slot + 2}, then skip ${planted} to ${slot + 4}`);
    assert.equal(taken[2], planted + 1, `the planted id ${planted} is skipped, never reused`);
    assert.equal(await count(w.db, "SELECT COUNT(*) AS n FROM memories WHERE id = ?", [planted]), 1,
      "the planted row is untouched");
    assert.equal(outboxHighWaterSealed("memories"), planted + 1, "the mark follows the ids the owner wrote");
  } finally {
    sealed.cleanup();
    w.cleanup();
  }
});