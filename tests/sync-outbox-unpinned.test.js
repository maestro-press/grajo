/**
 * I4 — a process with NO PINNED INSTANCE ID must not seal.
 *
 * `getOrCreateLocalInstanceId` persists `<data dir>/instance-id` only for a process that may own it.
 * A stdio process launched with a non-default CROW_HOME and neither CROW_DATA_DIR nor CROW_DB_PATH (an
 * owner's own hand-started `node servers/memory/index.js`, a research workspace whose `.mcp.json`
 * hard-codes the server path) gets a PER-PROCESS id instead, minted in memory and never written
 * anywhere. A row sealed under that id carries an `origin_instance_id` the gateway's drain cannot
 * reproduce, so every such row would come back `mac-mismatch` at the drain — refused as a forgery,
 * forever, with the owner's real change lost.
 *
 * So the seal refuses to seal it: the change is queued UNSEALED, which is exactly how a row from an
 * older release arrives — HELD for the owner's review (never sent, never purged unseen), and listed by
 * the card and `sync-outbox-review` like any other held row. One log line says why.
 *
 * Own scratch CROW_HOME / data dir / db; never the real ~/.crow.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createDbClient } from "../servers/db.js";
import { _setEligibilityForTest, emitOrQueue } from "../servers/shared/sync-emit.js";
import { outboxLedgerStateSealed, verifyOutboxRowSealed } from "../servers/shared/sync-outbox-seam.js";
import { ensureSyncTables } from "../servers/shared/sync-stamp.js";
import { installSealedOutbox } from "./helpers/sealed-outbox.mjs";

const REPO = join(import.meta.dirname, "..");

// The seal lives in a scratch Crow home (its derived key, its ledger), exactly as on a real box.
const sealed = await installSealedOutbox({ label: "sync-outbox-unpinned", highWater: { memories: 500 } });
_setEligibilityForTest(() => true);

const dataDir = mkdtempSync(join(tmpdir(), "crow-unpinned-data-"));
const dbDir = mkdtempSync(join(tmpdir(), "crow-unpinned-db-"));
execFileSync(process.execPath, ["scripts/init-db.js"], {
  env: { ...process.env, CROW_DATA_DIR: dbDir, CROW_DB_PATH: "" },
  cwd: REPO,
  stdio: "pipe",
});
const db = createDbClient(join(dbDir, "crow.db"));
await ensureSyncTables(db);

/** Run `fn` with CROW_DATA_DIR / CROW_DB_PATH unset — the "no pinned instance id" shape. */
async function withoutPinnedInstanceEnv(fn) {
  const saved = { data: process.env.CROW_DATA_DIR, dbPath: process.env.CROW_DB_PATH };
  delete process.env.CROW_DATA_DIR;
  delete process.env.CROW_DB_PATH;
  try {
    return await fn();
  } finally {
    if (saved.data !== undefined) process.env.CROW_DATA_DIR = saved.data;
    if (saved.dbPath !== undefined) process.env.CROW_DB_PATH = saved.dbPath;
  }
}

const outboxRows = async () => (await db.execute("SELECT * FROM sync_outbox ORDER BY id ASC")).rows;

after(() => {
  _setEligibilityForTest(null);
  try { db.close(); } catch { /* closed */ }
  sealed.cleanup();
  void dataDir;
  rmSync(dbDir, { recursive: true, force: true });
});

test("a process with no pinned instance id queues the change UNSEALED (held), never with a MAC the drain would refuse", async () => {
  const warns = [];
  const origWarn = console.warn;
  console.warn = (...args) => { warns.push(args.join(" ")); };
  let queued;
  try {
    await withoutPinnedInstanceEnv(async () => {
      queued = await emitOrQueue(null, db, "memories", "insert", { id: 501, content: "an owner's memory", category: "general" });
    });
  } finally {
    console.warn = origWarn;
  }
  assert.equal(queued?.queued, true, JSON.stringify(queued));
  assert.equal(queued.unsealed, true, "the write says it was queued unsealed");
  assert.equal(queued.entryUuid, undefined, "no ledger entry is planned for a row nobody sealed (N3)");
  assert.ok(warns.some((line) => line.includes("no pinned instance id")), "one line says why");

  const rows = await outboxRows();
  assert.equal(rows.length, 1);
  const row = rows[0];
  assert.equal(row.outbox_mac, null, "no MAC at all — never a MAC under an id the gateway cannot reproduce");
  assert.equal(row.entry_uuid, null, "and no ledger entry");
  const verdict = verifyOutboxRowSealed(row);
  assert.equal(verdict.ok, false);
  assert.equal(verdict.reason, "no-mac", "it is a HELD row for owner review");
  assert.equal(verdict.hold, true);
  assert.equal(verdict.reason === "mac-mismatch", false, "never mistaken for a forgery");

  const ledger = outboxLedgerStateSealed();
  assert.equal(ledger.ok, true);
  assert.deepEqual(Object.keys(ledger.entries), [], "the ledger grew nothing");
});

test("a PINNED process seals the same write normally (the rule is the unpinned id, not the emit site)", async () => {
  // This scratch instance id really is persisted, so the seal may use it.
  process.env.CROW_DATA_DIR = dataDir;
  delete process.env.CROW_DB_PATH;
  try {
    const queued = await emitOrQueue(null, db, "memories", "insert", { id: 502, content: "a sealed memory", category: "general" });
    assert.equal(queued?.queued, true, JSON.stringify(queued));
    assert.equal(queued.unsealed, undefined, "a pinned process seals");
    assert.match(String(queued.entryUuid), /^[0-9a-f]{32}$/);
    const rows = await outboxRows();
    const row = rows.at(-1);
    assert.match(String(row.outbox_mac), /^h1\.[0-9a-f]{16}\.[0-9a-f]{64}$/);
    assert.equal(verifyOutboxRowSealed(row).ok, true, "and it verifies in this process");
    assert.equal(outboxLedgerStateSealed().entries[row.entry_uuid]?.state, "queued");
  } finally {
    delete process.env.CROW_DATA_DIR;
  }
});