/**
 * F1 §2.7 — the pre-listen era converter (`servers/gateway/boot/sync-outbox-mac.js`) and its bells.
 *
 * The converter is what turns a box from "hold everything" into "the drain acts":
 *   1. it derives/writes `secrets/sync-outbox.key` and installs the seal in this process;
 *   2. `ensureSyncTables`;
 *   3. it runs S28's `sqlite_sequence` check per integer-id table and seeds `hw.<table>` =
 *      `min(MAX(id), 2^40)` ONLY when that table passes (a failed table stays unset, so every owner
 *      insert into it is refused — fail closed — and one bell points at the repair rail);
 *   4. it leaves every pre-existing row without a valid MAC in place (held by definition);
 *   5. it writes `secrets/sync-outbox-era.json` = `converted` LAST;
 *   6. it rings the held bell with the held count.
 *
 * Why it must run BEFORE listen: `insertMemory` (and the other four tables' host writers) fail closed
 * with `SYNC_OUTBOX_HW_UNSET` while a table's mark is unset, and the gateway's own memory writes take
 * the seal. An owner stdio server that starts after it finds the marks already there.
 *
 * Own scratch CROW_HOME/data/db; never the real ~/.crow.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createDbClient } from "../servers/db.js";
import { insertMemory } from "../servers/memory/memory-write.js";
import { InstanceSyncManager } from "../servers/sharing/instance-sync.js";
import { drainOnce, _resetSyncOutboxHoldNoticeForTest } from "../servers/sharing/sync-outbox-drain.js";
import { _setEligibilityForTest } from "../servers/shared/sync-emit.js";
import { ensureSyncTables } from "../servers/shared/sync-stamp.js";
import {
  allocateIdSealed, maybeInstallHostOutboxSeal, outboxHighWaterSealed, verifyOutboxRowSealed,
} from "../servers/shared/sync-outbox-seam.js";
import { runSyncOutboxMacBoot } from "../servers/gateway/boot/sync-outbox-mac.js";
import { ringSyncOutboxBells } from "../servers/shared/sync-outbox-bells.js";
import * as ed from "../node_modules/@noble/ed25519/index.js";

const REPO = join(import.meta.dirname, "..");
const root = mkdtempSync(join(tmpdir(), "crow-outbox-era-"));
process.env.CROW_DATA_DIR = join(root, "data");
mkdirSync(process.env.CROW_DATA_DIR, { recursive: true });
_setEligibilityForTest(() => true);

const TEST_PRIV = Buffer.alloc(32, 0x31);
const IDENTITY = { ed25519Priv: TEST_PRIV, ed25519Pubkey: Buffer.from(await ed.getPublicKey(TEST_PRIV)).toString("hex") };

after(() => {
  _setEligibilityForTest(null);
  rmSync(root, { recursive: true, force: true });
});

let n = 0;
/** A scratch Crow home with a real master and a derived outbox key (what the boot chain leaves). */
async function makeHome(label) {
  n += 1;
  const home = join(root, `home-${n}-${label}`);
  mkdirSync(join(home, "secrets"), { recursive: true, mode: 0o700 });
  const tokenMac = await import("../servers/shared/token-mac.js");
  const bootKey = await import("../servers/gateway/boot/sync-outbox-key.js");
  tokenMac.ensureKey({ allowCreate: true, mirrorConverted: false, h1ValuesExist: false, crowHome: home });
  bootKey.ensureSyncOutboxKey({ crowHome: home });
  return home;
}

/** Run `fn` with CROW_HOME pointed at `home` (the seal resolves its files from the env per call). */
async function withHome(home, fn) {
  const prev = process.env.CROW_HOME;
  process.env.CROW_HOME = home;
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.CROW_HOME;
    else process.env.CROW_HOME = prev;
  }
}

function freshDb(label) {
  n += 1;
  const dir = join(root, `db-${n}-${label}`);
  mkdirSync(dir, { recursive: true });
  execFileSync(process.execPath, ["scripts/init-db.js"], {
    cwd: REPO,
    env: { ...process.env, CROW_DATA_DIR: dir, CROW_DB_PATH: "" },
    stdio: "pipe",
  });
  const db = createDbClient(join(dir, "crow.db"));
  return {
    db,
    cleanup() { try { db.close(); } catch { /* closed */ } },
  };
}

function recordingNotify() {
  const sent = [];
  const notify = async (_db, payload) => { sent.push(payload); return { id: sent.length, delivery: payload }; };
  return { sent, notify };
}

const eraPath = (home) => join(home, "secrets", "sync-outbox-era.json");
const ledgerPath = (home) => join(home, "secrets", "sync-outbox-generations.json");

// ── 1. the converter unblocks the owner's own writes ─────────────────────

test("after the converter runs on a fresh install, an owner insertMemory THROUGH THE SEAL succeeds", async () => {
  const home = await makeHome("fresh");
  const fx = freshDb("fresh");
  try {
    await withHome(home, async () => {
      const res = await runSyncOutboxMacBoot({ db: fx.db });
      assert.equal(res.state, "converted", JSON.stringify(res));
      assert.equal(outboxHighWaterSealed("memories"), 0, "a fresh table seeds at MAX(id)=0");

      // The write the gateway (and every owner stdio server after it) makes.
      const id = await insertMemory(fx.db, { content: "an owner memory", category: "general", importance: 5 });
      assert.equal(id, 1, "the id comes from the seeded mark, not sqlite_sequence");

      // The emit at a host write is fire-and-forget by contract: poll for the queued row.
      let rows = [];
      for (let i = 0; i < 60 && rows.length === 0; i++) {
        ({ rows } = await fx.db.execute("SELECT * FROM sync_outbox WHERE table_name = 'memories'"));
        if (rows.length === 0) await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(rows.length, 1, "and it queued a sealed row");
      assert.equal(verifyOutboxRowSealed(rows[0]).ok, true, `the row verifies (${verifyOutboxRowSealed(rows[0]).reason})`);
    });
  } finally {
    fx.cleanup();
  }
});

// ── 2. the era is what lets the drain act ────────────────────────────────

test("an ABSENT era means HOLD: the drain claims nothing, refuses nothing, purges nothing", async () => {
  const home = await makeHome("no-era");
  const fx = freshDb("no-era");
  try {
    await withHome(home, async () => {
      await maybeInstallHostOutboxSeal();
      // A queued row, sealed while the era is still absent (a writer may create the ledger pre-era).
      const { insertSealed } = await import("../servers/shared/sync-outbox-seal.js");
      await ensureSyncTables(fx.db);
      await insertSealed(fx.db, { table: "contacts", op: "insert", row: { crow_id: "crow:pre-era" }, author: "owner" });

      const mgr = new InstanceSyncManager(IDENTITY, fx.db, "inst-era-absent");
      mgr.feedsDisabled = false;
      const wire = [];
      mgr.outFeeds.set("peer-era", { append: async (e) => wire.push(e) });

      const pass = await drainOnce(mgr, fx.db);
      assert.equal(pass.heldReason, "era-absent", JSON.stringify(pass));
      assert.equal(pass.emitted, 0);
      assert.equal(wire.length, 0, "nothing left the box");
      const { rows } = await fx.db.execute("SELECT * FROM sync_outbox");
      assert.equal(rows.length, 1, "and the row is untouched");
      assert.equal(rows[0].refused_at, null);
    });
  } finally {
    fx.cleanup();
  }
});

test("a MISSING ledger on a converted box is a HOLD plus the loud line (restore it from backups)", async () => {
  const home = await makeHome("no-ledger");
  const fx = freshDb("no-ledger");
  try {
    await withHome(home, async () => {
      await maybeInstallHostOutboxSeal();
      const { insertSealed, writeOutboxEraState } = await import("../servers/shared/sync-outbox-seal.js");
      await ensureSyncTables(fx.db);
      await insertSealed(fx.db, { table: "contacts", op: "insert", row: { crow_id: "crow:no-ledger" }, author: "owner" });
      writeOutboxEraState("converted");
      unlinkSync(ledgerPath(home)); // a restore that did not bring the record back

      const mgr = new InstanceSyncManager(IDENTITY, fx.db, "inst-era-noledger");
      mgr.feedsDisabled = false;
      const lines = [];
      const origError = console.error;
      console.error = (...a) => lines.push(a.join(" "));
      let pass;
      try {
        pass = await drainOnce(mgr, fx.db);
      } finally {
        console.error = origError;
        _resetSyncOutboxHoldNoticeForTest();
      }
      assert.equal(pass.heldReason, "ledger-missing", JSON.stringify(pass));
      assert.ok(
        lines.some((l) => l.includes("sync record in secrets/ is missing or damaged") && l.includes("Restore it from the instance's backups")),
        `the loud line must be logged; got: ${JSON.stringify(lines)}`,
      );
      const { rows } = await fx.db.execute("SELECT refused_at FROM sync_outbox");
      assert.equal(rows[0].refused_at, null, "held, not refused");
    });
  } finally {
    fx.cleanup();
  }
});

// ── 3. the sequence check seeds hw, per table ────────────────────────────

test("a failed sequence check leaves THAT table's mark unset (its owner writes are refused), and seeds the others", async () => {
  const home = await makeHome("seq");
  const fx = freshDb("seq");
  try {
    await withHome(home, async () => {
      await fx.db.execute({ sql: "INSERT INTO memories (content, category) VALUES ('one', 'general')" });
      await fx.db.execute({ sql: "INSERT INTO memories (content, category) VALUES ('two', 'general')" });
      // A bot raised another table's sequence (crow.db is bot-writable): that table is poisoned.
      await fx.db.execute({
        sql: "INSERT INTO sqlite_sequence (name, seq) VALUES ('research_notes', ?)",
        args: [2 ** 62],
      });

      const res = await runSyncOutboxMacBoot({ db: fx.db });
      assert.equal(res.state, "converted");
      assert.deepEqual(res.sequenceFailed, ["research_notes"], JSON.stringify(res));

      assert.equal(outboxHighWaterSealed("memories"), 2, "a clean table seeds at MAX(id)");
      assert.equal(outboxHighWaterSealed("research_notes"), null, "the failed table is left UNSET (fail closed)");
      assert.throws(() => allocateIdSealed("research_notes"), (e) => e.code === "SYNC_OUTBOX_HW_UNSET");
      assert.equal(outboxHighWaterSealed("shared_items"), 0, "every other table is seeded");

      // memories still writes; research_notes refuses.
      const id = await insertMemory(fx.db, { content: "after the seed", category: "general" });
      assert.equal(id, 3);
    });
  } finally {
    fx.cleanup();
  }
});

// ── 4. pre-existing unsealed rows are held, and the bell counts them ─────

test("pre-existing unsealed rows are HELD (never sealed, never purged), and the held bell rings once", async () => {
  const home = await makeHome("held");
  const fx = freshDb("held");
  try {
    await withHome(home, async () => {
      await ensureSyncTables(fx.db);
      await fx.db.execute({
        sql: "INSERT INTO sync_outbox (table_name, op, row_json, lamport_ts) VALUES ('contacts', 'insert', ?, 3)",
        args: [JSON.stringify({ crow_id: "crow:legacy" })],
      });

      const rec = recordingNotify();
      const res = await runSyncOutboxMacBoot({ db: fx.db, notify: rec.notify });
      assert.equal(res.state, "converted");
      assert.equal(res.heldRows, 1, JSON.stringify(res));
      assert.equal(readFileSync(eraPath(home), "utf8").includes("converted"), true);

      const { rows } = await fx.db.execute("SELECT * FROM sync_outbox");
      assert.equal(rows.length, 1, "the legacy row is still there — held for owner review");
      assert.equal(rows[0].outbox_mac, null, "and was NOT sealed by the converter");

      const held = rec.sent.filter((p) => p.metadata && p.metadata.kind === "held");
      assert.equal(held.length, 1, `one held bell: ${JSON.stringify(rec.sent)}`);
      assert.match(String(held[0].body), /1/, "the body carries the count");

      // A second boot the same day: the ledger/bell state remembers, so nothing rings again.
      const again = recordingNotify();
      await runSyncOutboxMacBoot({ db: fx.db, notify: again.notify });
      assert.equal(again.sent.filter((p) => p.metadata && p.metadata.kind === "held").length, 0,
        "the same held rows are not re-announced within 24 h");
    });
  } finally {
    fx.cleanup();
  }
});

test("a failed sequence check rings ONE bell naming the repair rail", async () => {
  const home = await makeHome("seq-bell");
  const fx = freshDb("seq-bell");
  try {
    await withHome(home, async () => {
      await fx.db.execute({ sql: "INSERT INTO sqlite_sequence (name, seq) VALUES ('glasses_note_sessions', ?)", args: [2 ** 50] });
      const rec = recordingNotify();
      const res = await runSyncOutboxMacBoot({ db: fx.db, notify: rec.notify });
      assert.deepEqual(res.sequenceFailed, ["glasses_note_sessions"]);
      const bell = rec.sent.filter((p) => p.metadata && p.metadata.kind === "sequence");
      assert.equal(bell.length, 1, JSON.stringify(rec.sent));
      assert.deepEqual(bell[0].metadata.tables, ["glasses_note_sessions"]);
    });
  } finally {
    fx.cleanup();
  }
});

// ── 5. the bells are deduped per day, each row counted once ──────────────

test("bells ring at most once per 24 h per kind, and each row is counted once", async () => {
  const home = await makeHome("bells");
  const fx = freshDb("bells");
  try {
    await withHome(home, async () => {
      const rec = recordingNotify();
      const day1 = Date.parse("2026-03-01T09:00:00Z");
      const first = await ringSyncOutboxBells(fx.db, { held: ["1", "2"], notify: rec.notify, now: day1 });
      assert.equal(first.sent, 1);
      assert.match(String(rec.sent[0].body), /\b2\b/);

      // The same two rows again, plus one new one, the same day: counted, not re-announced.
      const second = await ringSyncOutboxBells(fx.db, { held: ["1", "2", "3"], notify: rec.notify, now: day1 + 60_000 });
      assert.equal(second.sent, 0, "one bell per kind per day");
      assert.equal(second.counts.held, 3, "the new row is still counted once");

      // The next day: a fresh bell with that day's count.
      const third = await ringSyncOutboxBells(fx.db, { held: ["3"], notify: rec.notify, now: day1 + 25 * 60 * 60 * 1000 });
      assert.equal(third.sent, 1);
      assert.match(String(rec.sent[1].body), /\b1\b/, "the next day's count starts fresh: one held row");
    });
  } finally {
    fx.cleanup();
  }
});