/**
 * S28 lane B, R1 — END-TO-END probe: a peer's near-ceiling row, then the NEXT LOCAL OWNER WRITE,
 * for each of the five synced integer-id tables (memories, research_notes, shared_items,
 * relay_config, glasses_note_sessions).
 *
 * This file is a PROBE, not a contract: it drives the real production host writer for each table and
 * reports what that writer does once the table's ids have reached the top of the legal range. Nothing
 * in the product is stubbed except the peer transport (`_appendToPeer`), which a test cannot open.
 *
 * The scenario, per table, in the order a real box lives it:
 *
 *   0. fresh scratch crow.db (`scripts/init-db.js`) + a REAL sealed outbox over a REAL scratch Crow
 *      home, and the REAL boot converter (`runSyncOutboxMacBoot`) run over that pair — so the ledger's
 *      `hw.<table>` marks are seeded exactly as the boot converter seeds them
 *      (`min(MAX(id), 2^40)` = 0 on an empty table) and `secrets/sync-outbox-era.json` says
 *      `converted`, which is the state a live box is in;
 *   1. an INBOUND peer insert at `2^40 - 1` through the manager's own applier (`_applyInsert`, the
 *      generic applier `_applyEntry` dispatches to — the same call tests/sync-id-bound.test.js drives
 *      inbound with). The id is below the ceiling (`SYNC_ID_ABSOLUTE_MAX = 2^40`), so it is ACCEPTED
 *      and that table's `sqlite_sequence` moves to it;
 *   2. the NEXT LOCAL OWNER WRITE through the real writer, and a second one right after it.
 *
 * TWO facts shape the result, and the probe records both:
 *   - the apply's own ADVANCE of the ledger's `hw.<table>` mark is window-bounded
 *     (`advanceHighWaterForRow` → `idInRange`: only a mark already within 1000 of the id moves), so a
 *     near-ceiling row arriving after boot does NOT drag the owner's mark up: owner ids keep coming
 *     from `hw + 1` while `sqlite_sequence` sits at 2^40-1 — which is exactly what ANY AUTOINCREMENT
 *     writer in that table inherits (2^40, 2^40+1, …), i.e. an id the sync window refuses;
 *   - on a box that seeds its ledger for the FIRST time while such a row is already aboard (a pre-S28
 *     box up-grading with an old peer's row, a repaired mark), the boot converter's seed IGNORES it:
 *     the mark is `MAX(id)` over the rows at or below `SYNC_ID_NEAR_CAP` (2^39), and 0 when there are
 *     none — so the OWNER's allocator keeps a full window instead of being seeded AT the ceiling. ONE
 *     extra test below swaps step 0 and step 1 for `memories` to pin that, same writer, same pass rule.
 *
 * For every write the probe records the id the writer took and its OUTBOUND state:
 *
 *   emitted             — the live emit path reached the (stubbed) peer transport
 *   queued sealed       — a sealed sync_outbox row waits for the drain, not blocked
 *   queued BLOCKED      — a sealed row the ledger marks blocked ("id-range"): the change is held for
 *                         the owner's `sync-outbox-review --raise-hw` and will never be sent
 *   not synced at all   — that writer emits no sync change for that table (nothing sealed, no stamp)
 *   refused             — the write itself threw; no row, no id
 *
 * PASS per table = neither write was blocked: each is in range and emitted or queued sealed, OR the
 * writer does not sync that table at all. A write that a table's writer cannot complete FAILS the
 * test with the writer file, the id it took (or that it took none) and the AUTOINCREMENT/allocator
 * insert site named.
 *
 * The writers driven (each named by the task):
 *   memories              servers/memory/memory-write.js            insertMemory()
 *   research_notes        servers/research/server.js                crow_add_note (MCP tool)
 *   shared_items          servers/blog/server.js                    crow_share_post (MCP tool)
 *   relay_config          servers/sharing/tools/instances.js        crow_add_relay (handler)
 *   glasses_note_sessions bundles/meta-glasses/server/server.js     crow_glasses_start_note_session
 *
 * shared_items has a second real writer (servers/sharing/tools/share-inbox.js `crow_share_*`); it is
 * not driven here because every one of its paths needs a live peer transport (a Hyperswarm send) or
 * a clone-bundle build, and both insert sites take the same shape of id. crow_share_post reaches the
 * same table's insert with no network at all.
 *
 * Scratch dirs only: every path this file opens is under a fresh `mkdtemp` and CROW_HOME /
 * CROW_DATA_DIR / CROW_DB_PATH are pointed there for the duration. Nothing here opens a real ~/.crow.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDbClient } from "../servers/db.js";
import { InstanceSyncManager } from "../servers/sharing/instance-sync.js";
import { ensureSyncTables } from "../servers/shared/sync-stamp.js";
import { runSyncOutboxMacBoot } from "../servers/gateway/boot/sync-outbox-mac.js";
import {
  clearSyncOutboxSeal, idInRangeSealed, outboxHighWaterSealed, outboxLedgerStateSealed,
  syncOutboxSealInstalled, verifyOutboxRowSealed,
} from "../servers/shared/sync-outbox-seam.js";
import { writeSealedOutboxKey } from "./helpers/sealed-outbox.mjs";

const ROOT = join(import.meta.dirname, "..");

/** S28's absolute bound (`SYNC_ID_ABSOLUTE_MAX`), the highest id the wire still carries. */
const CEILING = 2 ** 40;
/** The highest inbound wire id still ACCEPTED: the peer row this probe lands first. */
const PEER_ROW_ID = CEILING - 1;

const LOCAL = "aaaaaaaa-0000-0000-0000-0000000000a1";
const REMOTE = "bbbbbbbb-0000-0000-0000-0000000000b2";
const PEER = "cccccccc-0000-0000-0000-0000000000c3";
// One identity for both sides, as instance-sync tests do (`_applyInsert` verifies nothing).
const IDENTITY = { ed25519Priv: Buffer.alloc(32, 0xab), ed25519Pubkey: "00".repeat(32) };

// ── small helpers ───────────────────────────────────────────────────────────

const one = async (db, sql, args = []) => (await db.execute({ sql, args })).rows[0] ?? null;
const count = async (db, sql, args = []) => Number((await one(db, sql, args))?.n ?? 0);
const text = (r) => (r?.content || []).filter((c) => c.type === "text").map((c) => c.text).join("\n");

/** The table's `sqlite_sequence.seq` as a STRING (these numbers do not survive JSON/Number round-trips). */
const seqText = async (db, table) =>
  (await one(db, "SELECT CAST(seq AS TEXT) AS s FROM sqlite_sequence WHERE name = ?", [table]))?.s ?? null;

const maxId = async (db, table) => Number((await one(db, `SELECT COALESCE(MAX(id), 0) AS m FROM ${table}`))?.m ?? 0);

/** Run `fn` with the console silenced (the seals and emit paths log expected refusals). */
async function quiet(fn) {
  const saved = { warn: console.warn, error: console.error, log: console.log, info: console.info };
  const lines = [];
  console.warn = console.error = console.log = console.info = (...a) => { lines.push(a.join(" ")); };
  try { return await fn(); } finally { Object.assign(console, saved); }
}

// ── the scratch world: fresh crow.db + a REAL sealed outbox + the REAL boot converter ──

/**
 * A fresh scratch Crow instance for one table.
 *
 * The seal is installed by the boot converter itself (step 1 of `runSyncOutboxMacBoot`): only the key
 * file is planted first (`writeSealedOutboxKey`, the exact shape the boot writes), so the converter's
 * own seeding of `hw.<table>` runs against a ledger that does not exist yet — which is the only
 * moment it may be created (before the era record says `converted`).
 */
async function scratch(label, { inboundTable = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), `crow-sync-e2e-${label}-`));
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
  // Whatever an earlier test left installed is NOT this world's seal.
  clearSyncOutboxSeal();

  const db = createDbClient(dbPath);

  // A paired peer the LIVE emit path can target, and the contact shared_items rows point at (FK).
  await db.execute({
    sql: "INSERT OR IGNORE INTO crow_instances (id, name, crow_id, status) VALUES (?, 'peer', 'crow:peer', 'active')",
    args: [PEER],
  });
  await db.execute({
    sql: `INSERT OR IGNORE INTO contacts (id, crow_id, display_name, ed25519_pubkey, secp256k1_pubkey, origin)
          VALUES (1, 'crow:e2e-contact', 'E2E Contact', 'aa', 'bb', 'remote')`,
    args: [],
  });

  const mgr = new InstanceSyncManager(IDENTITY, db, LOCAL);

  // The OTHER legitimate ordering: the peer's near-ceiling row is already in the table when this box
  // first seeds its ledger (an up-grade over a box holding an old peer's row, a repaired mark). No
  // seal is installed yet, exactly as on a pre-S28 box, so the apply advances nothing.
  let preApplied = null;
  if (inboundTable) {
    await quiet(() => mgr._applyInsert(inboundTable, INBOUND_ROW[inboundTable](PEER_ROW_ID), 100, REMOTE));
    preApplied = await one(db, `SELECT id FROM ${inboundTable} WHERE id = ?`, [PEER_ROW_ID]);
  }

  // Only the key file is planted: the BOOT CONVERTER installs the seal itself and seeds the marks.
  writeSealedOutboxKey(crowHome);
  const boot = await runSyncOutboxMacBoot({
    db, crowHome, notify: async () => {}, log: () => {}, warn: () => {},
  });
  assert.equal(boot.state, "converted", `${label}: the boot converter must reach the converted era`);
  assert.equal(syncOutboxSealInstalled(), true, `${label}: the boot converter must install the seal`);

  const sent = [];
  const inflight = [];
  // A companion process has feeds off, where emitChange returns null for everything: switch them on
  // so "emitted" means something, and stub only the peer transport.
  mgr.feedsDisabled = false;
  const origAppend = mgr._appendToPeer;
  mgr._appendToPeer = async (peerId, entry) => { sent.push({ peerId, entry }); return "appended"; };
  const origEmit = mgr.emitChange.bind(mgr);
  // The emit sites are fire-and-forget (`emitOrQueue(...).catch(() => {})`): keep the promises so the
  // probe can wait for the outbound decision before it reads the outbox.
  mgr.emitChange = (table, op, row, opts) => { const p = origEmit(table, op, row, opts); inflight.push(p); return p; };

  return {
    dir, dbPath, crowHome, db, mgr, boot, sent, inflight, preApplied,
    async close() {
      await Promise.allSettled(inflight.splice(0));
      mgr._appendToPeer = origAppend;
      mgr.emitChange = origEmit;
      try { db.close(); } catch { /* already closed */ }
      // No seal is left installed for the next test (the seal-less case depends on that).
      clearSyncOutboxSeal();
      if (prev.home === undefined) delete process.env.CROW_HOME; else process.env.CROW_HOME = prev.home;
      if (prev.data === undefined) delete process.env.CROW_DATA_DIR; else process.env.CROW_DATA_DIR = prev.data;
      if (prev.db === undefined) delete process.env.CROW_DB_PATH; else process.env.CROW_DB_PATH = prev.db;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

// ── step 1: the inbound peer row ────────────────────────────────────────────

const INBOUND_ROW = {
  memories: (id) => ({ id, category: "general", content: `peer memory at ${id}`, importance: 5 }),
  research_notes: (id) => ({ id, content: `peer note at ${id}`, note_type: "note" }),
  shared_items: (id) => ({ id, contact_id: 1, share_type: "memory", item_id: 1, direction: "sent" }),
  relay_config: (id) => ({ id, relay_url: `wss://peer-${id}.example`, relay_type: "nostr" }),
  glasses_note_sessions: (id) => ({ id, device_id: "dev-peer", mode: "dictation", status: "active" }),
};

// ── step 3: the outbound state of one write ─────────────────────────────────

async function outboundState(w, table, id) {
  await Promise.allSettled(w.inflight.splice(0));
  const ledger = outboxLedgerStateSealed();
  const outbox = (await w.db.execute({
    sql: "SELECT * FROM sync_outbox WHERE table_name = ? ORDER BY id ASC", args: [table],
  })).rows ?? [];
  const mine = id == null ? [] : outbox.filter((r) => {
    try { return Number(JSON.parse(r.row_json).id) === id; } catch { return false; }
  });
  const sentFor = id == null ? [] : w.sent.filter(
    (s) => s.entry.table === table && Number(s.entry.row?.id) === id,
  );
  const blockedOf = (row) => (ledger.ok ? (ledger.entries[row.entry_uuid]?.blocked ?? null) : "ledger-unreadable");
  const blocked = mine.map(blockedOf).filter(Boolean);
  const row = id == null ? null : await one(w.db, `SELECT * FROM ${table} WHERE id = ?`, [id]);

  let state;
  if (sentFor.length > 0) state = "emitted";
  else if (mine.length > 0) state = blocked.length > 0 ? `queued BLOCKED ("${blocked.join(",")}")` : "queued sealed";
  else state = "not synced at all";

  return {
    state,
    inRange: id == null ? false : idInRangeSealed(table, id),
    sentPeers: sentFor.map((s) => s.peerId),
    outbox: mine.map((r) => ({
      entry: r.entry_uuid,
      sealed: verifyOutboxRowSealed(r).ok,
      blocked: blockedOf(r),
      refused: r.refused_at,
    })),
    // A live emit stamps the row and writes no outbox row: a stamp with no row is the emit's trace.
    lamport: Number(row?.lamport_ts ?? 0),
    rowPresent: !!row,
    seq: await seqText(w.db, table),
  };
}

// ── step 2/3/4: the probe for one table ────────────────────────────────────

/**
 * @param {string} table
 * @param {{file: string, site: string, open: (w) => Promise<{write: (n:number)=>Promise<number|null>, close: ()=>Promise<void>}>}} spec
 * @param {{inboundBeforeBoot?: boolean}} [opts] `inboundBeforeBoot` swaps the two orderings: the peer's
 *   near-ceiling row is in the table BEFORE this box ever seeds its ledger.
 */
async function probe(table, spec, { inboundBeforeBoot = false } = {}) {
  const w = await scratch(table, { inboundTable: inboundBeforeBoot ? table : null });
  const rec = { table, writerFile: spec.file, insertSite: spec.site, writes: [], inboundBeforeBoot };
  let writer = null;
  try {
    // ── 1. the inbound peer row, through the manager's real applier ──────
    let applyErr = null;
    if (inboundBeforeBoot) {
      // Already applied by scratch(), before the seal existed.
      assert.ok(w.preApplied, `${table}: the peer row must be in the table before the boot seed`);
    } else {
      await quiet(async () => {
        try { await w.mgr._applyInsert(table, INBOUND_ROW[table](PEER_ROW_ID), 100, REMOTE); }
        catch (err) { applyErr = `${err?.code ?? ""} ${err?.message ?? err}`.trim(); }
      });
    }
    const accepted = await one(w.db, `SELECT id FROM ${table} WHERE id = ?`, [PEER_ROW_ID]);
    assert.ok(!applyErr, `${table}: the inbound applier threw: ${applyErr}`);
    assert.ok(accepted, `${table}: an inbound row at ${PEER_ROW_ID} (below the 2^40 ceiling) must be ACCEPTED`);
    rec.seqAfterInbound = await seqText(w.db, table);
    rec.hwAfterInbound = outboxHighWaterSealed(table);
    assert.equal(rec.seqAfterInbound, String(PEER_ROW_ID),
      `${table}: accepting id ${PEER_ROW_ID} must leave sqlite_sequence there (got ${rec.seqAfterInbound})`);
    if (inboundBeforeBoot) {
      // F1: the first seed over a table holding a near-ceiling row IGNORES that row. The mark is the
      // largest id at or below `SYNC_ID_NEAR_CAP` (2^39) — 0 here, since nothing else is in the table —
      // never the planted row, which would leave the owner's allocator no id at all. The row is named
      // by one near-cap notice (the dedupe is `sync-id-bound.js`'s), and stays where it is.
      assert.ok(Number(rec.hwAfterInbound) <= 2 ** 39,
        `${table}: the seed must take the largest id at or below 2^39, not ${PEER_ROW_ID} (got ${rec.hwAfterInbound})`);
      assert.equal(Number(rec.hwAfterInbound), 0,
        `${table}: nothing here is at or below 2^39, so the first seed is 0 — not ${PEER_ROW_ID} (got ${rec.hwAfterInbound})`);
      assert.equal(
        await count(w.db, "SELECT COUNT(*) AS n FROM notifications WHERE source = ?", ["instance-sync:id-near-cap"]),
        1,
        `${table}: a row at ${PEER_ROW_ID} must ring ONE near-cap notice`,
      );
      rec.plantedRow = await one(w.db, `SELECT * FROM ${table} WHERE id = ?`, [PEER_ROW_ID]);
      assert.ok(rec.plantedRow, `${table}: the peer's row at ${PEER_ROW_ID} is still in the table`);
    } else {
      // The applier's own ADVANCE (instance-sync.js `_applyInsert` → `advanceHighWaterSealed`) is bounded
      // by the same window rule as every other advance (`advanceHighWaterForRow` → `idInRange`): it only
      // moves a mark that is ALREADY within 1000 of the id. So a peer's near-ceiling row arriving after
      // the boot does NOT drag the owner's mark up — the owner's own ids keep coming from `hw + 1`
      // while `sqlite_sequence` sits at 2^40-1 (which is what the AUTOINCREMENT writers below inherit).
      assert.ok(Number(rec.hwAfterInbound) < CEILING - 1000,
        `${table}: the inbound apply must not jump the high-water mark to ${PEER_ROW_ID} (got ${rec.hwAfterInbound})`);
    }

    // ── 2/3. the owner's writes, through the real writer ────────────────
    writer = await spec.open(w);
    for (const n of [1, 2]) {
      const before = await maxId(w.db, table);
      let returnedId = null;
      let error = null;
      await quiet(async () => {
        try { returnedId = await writer.write(n); } catch (err) { error = `${err?.code ?? ""} ${err?.message ?? err}`.trim(); }
      });
      const after = await maxId(w.db, table);
      const id = returnedId ?? (after > before ? after : null);
      if (returnedId != null && after > before) {
        // The writer's own answer must be the row it left behind (a MAX(id) mismatch is its own bug).
        assert.equal(Number(returnedId), after, `${table}: the writer reported id ${returnedId} but the newest row is ${after}`);
      }
      if (error) {
        rec.writes.push({ n, id: null, before, after, error, state: "refused", inRange: false, outbox: [], sentPeers: [], lamport: 0 });
        continue;
      }
      assert.ok(id != null, `${table}: write #${n} through ${spec.file} left no row`);
      rec.writes.push({ n, id, before, after, error: null, ...(await outboundState(w, table, id)) });
    }
    if (inboundBeforeBoot) {
      // The seed works AROUND the peer's row, so the owner's writes must have left it EXACTLY as it
      // was: same id, same content, same stamps. Removing such a row is the owner's `sync-id-repair`.
      assert.deepEqual(await one(w.db, `SELECT * FROM ${table} WHERE id = ?`, [PEER_ROW_ID]), rec.plantedRow,
        `${table}: the planted row at ${PEER_ROW_ID} must be untouched by the owner's writes`);
    }
  } finally {
    try { await writer?.close(); } catch { /* already closed */ }
    await w.close();
  }
  return rec;
}

/** A write is fine when it happened and was never blocked. */
const writeOk = (wr) =>
  !wr.error && (wr.state === "emitted" || wr.state === "queued sealed" || wr.state === "not synced at all");

const describeWrite = (wr) => wr.error
  ? `write #${wr.n} was REFUSED (${wr.error}) — it took no id`
  : `write #${wr.n} took id ${wr.id} (sqlite_sequence now ${wr.seq}, lamport ${wr.lamport}), idInRange=${wr.inRange}, outbound state ${wr.state}`
    + (wr.outbox.length ? ` [outbox ${JSON.stringify(wr.outbox)}]` : "");

/**
 * The whole per-table verdict: diagnostics for every write, then one assertion whose message names
 * the writer file and the id each write took.
 */
function assertTable(t, rec) {
  t.diagnostic(`REPORT ${rec.table}${rec.inboundBeforeBoot ? " [peer row present BEFORE the first ledger seed]" : ""}: writer ${rec.writerFile}`);
  t.diagnostic(`REPORT   insert site: ${rec.insertSite}`);
  t.diagnostic(`REPORT   inbound row id ${PEER_ROW_ID} accepted; sqlite_sequence now ${rec.seqAfterInbound}; hw ${rec.hwAfterInbound}`);
  for (const wr of rec.writes) t.diagnostic(`REPORT   ${describeWrite(wr)}`);
  const bad = rec.writes.filter((wr) => !writeOk(wr));
  const notSynced = rec.writes.every((wr) => !wr.error && wr.state === "not synced at all");
  if (notSynced) {
    t.diagnostic(`REPORT   PASS with a note: ${rec.writerFile} emits no sync change for ${rec.table} at all`
      + " — nothing is sealed, nothing is stamped, and none of these ids can reach a peer through it.");
    const outOfWindow = rec.writes.filter((wr) => !wr.inRange).map((wr) => wr.id);
    if (outOfWindow.length) {
      t.diagnostic(`REPORT   LATENT: the ids it took (${outOfWindow.join(", ")}) are OUTSIDE this instance's sync window`
        + ` (hw ${rec.hwAfterInbound}, window ${Number(rec.hwAfterInbound) + 1000}, ceiling ${CEILING}): the moment this writer`
        + " emits, that change is queued BLOCKED (\"id-range\") and the drain never sends it.");
    }
  }
  assert.deepEqual(bad.map((wr) => wr.n), [], [
    `${rec.table}: the owner's write is BLOCKED at the id ceiling.`,
    `  writer: ${rec.writerFile}`,
    `  insert site: ${rec.insertSite}`,
    ...rec.writes.map((wr) => `  ${describeWrite(wr)}`),
    `  (inbound row at ${PEER_ROW_ID} is accepted and fine; the owner's NEXT write is what fails)`,
  ].join("\n"));
}

// ── the five tables ────────────────────────────────────────────────────────

const SPECS = {
  memories: {
    file: "servers/memory/memory-write.js",
    site: "servers/memory/memory-write.js:46 withAllocatedId(\"memories\") → servers/shared/sync-outbox-seal.js:508 allocateId"
      + " (AUTOINCREMENT only when no seal is installed: memory-write.js:47-52)",
    async open(w) {
      const { insertMemory } = await import("../servers/memory/memory-write.js");
      return {
        write: (n) => insertMemory(w.db, {
          content: `owner memory ${n} after the peer row`, category: "general", importance: 5,
        }, { syncManager: w.mgr }),
        close: async () => {},
      };
    },
  },

  research_notes: {
    file: "servers/research/server.js",
    // The SQL is built at :1519 without an id column and executed at :1531 → SQLite assigns
    // sqlite_sequence + 1 (AUTOINCREMENT).
    site: "servers/research/server.js:1519 (INSERT INTO research_notes, no id column) → :1531 db.execute"
      + " — AUTOINCREMENT; crow_add_note never calls emitOrQueue",
    async open(w) {
      const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
      const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
      const { createProjectServer } = await import("../servers/research/server.js");
      const { OWNER } = await import("../servers/research/actor.js");
      const server = createProjectServer(w.dbPath, { actor: OWNER });
      const [ct, st] = InMemoryTransport.createLinkedPair();
      await server.connect(st);
      const client = new Client({ name: "s28-e2e", version: "0" });
      await client.connect(ct);
      return {
        async write(n) {
          const r = await client.callTool({
            name: "crow_add_note",
            arguments: { content: `owner note ${n} after the peer row`, note_type: "note" },
          });
          const body = text(r);
          assert.ok(!r.isError, `crow_add_note failed: ${body}`);
          const m = /id: (\d+)/.exec(body);
          assert.ok(m, `crow_add_note did not report a note id: ${body}`);
          return Number(m[1]);
        },
        async close() { try { await client.close(); } catch {} try { await server.close(); } catch {} },
      };
    },
  },

  shared_items: {
    file: "servers/blog/server.js",
    site: "servers/blog/server.js:394 (INSERT INTO shared_items inside crow_share_post, no id column)"
      + " — AUTOINCREMENT; crow_share_post never calls emitOrQueue",
    async open(w) {
      const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
      const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
      const { createBlogServer } = await import("../servers/blog/server.js");
      // The post and the contact crow_share_post needs (both real rows, no network).
      const post = await w.db.execute({
        sql: `INSERT INTO blog_posts (slug, title, content, excerpt, status, visibility)
              VALUES ('s28-e2e', 'A post', 'body', 'excerpt', 'draft', 'private')`,
        args: [],
      });
      const postId = Number(post.lastInsertRowid);
      const server = createBlogServer(w.dbPath);
      const [ct, st] = InMemoryTransport.createLinkedPair();
      await server.connect(st);
      const client = new Client({ name: "s28-e2e", version: "0" });
      await client.connect(ct);
      return {
        async write(n) {
          const r = await client.callTool({
            name: "crow_share_post", arguments: { id: postId, contact: "E2E Contact" },
          });
          const body = text(r);
          assert.ok(!r.isError, `crow_share_post #${n} failed: ${body}`);
          // The tool answers no id: the row it just wrote is the table's newest.
          return maxId(w.db, "shared_items");
        },
        async close() { try { await client.close(); } catch {} try { await server.close(); } catch {} },
      };
    },
  },

  relay_config: {
    file: "servers/sharing/tools/instances.js",
    site: "servers/sharing/tools/instances.js:115 (INSERT INTO relay_config inside crow_add_relay,"
      + " no id column) — AUTOINCREMENT; crow_add_relay never calls emitOrQueue",
    async open(w) {
      const { registerInstancesTools } = await import("../servers/sharing/tools/instances.js");
      const handlers = {};
      registerInstancesTools(
        { tool: (name, _desc, _schema, fn) => { handlers[name] = fn; } },
        { db: w.db, identity: { crowId: "crow:e2e" }, nostrManager: { connectRelays: async () => {} }, instanceSyncManager: w.mgr },
      );
      return {
        async write(n) {
          // `peer` type: no Nostr connect, so nothing reaches the network.
          const r = await handlers.crow_add_relay({ url: `https://peer-${n}-${Date.now()}.example`, type: "peer" });
          const body = text(r);
          assert.ok(!r?.isError, `crow_add_relay #${n} failed: ${body}`);
          return maxId(w.db, "relay_config");
        },
        async close() {},
      };
    },
  },

  glasses_note_sessions: {
    file: "bundles/meta-glasses/server/server.js",
    site: "bundles/meta-glasses/server/server.js:191 (INSERT INTO glasses_note_sessions inside"
      + " crow_glasses_start_note_session, no id column) — AUTOINCREMENT; that writer never calls emitOrQueue",
    async open(w) {
      const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
      const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
      const { createMetaGlassesServer } = await import("../bundles/meta-glasses/server/server.js");
      const server = createMetaGlassesServer();
      const [ct, st] = InMemoryTransport.createLinkedPair();
      await server.connect(st);
      const client = new Client({ name: "s28-e2e", version: "0" });
      await client.connect(ct);
      return {
        async write(n) {
          // The bundle's tool opens its own db client from the env (createDbClient() with no path):
          // the scratch db is already there, since this scratch world set CROW_DB_PATH/CROW_DATA_DIR.
          const r = await client.callTool({
            name: "crow_glasses_start_note_session",
            arguments: { device_id: `dev-e2e-${n}`, mode: "dictation", topic: `topic ${n}` },
          });
          const body = text(r);
          assert.ok(!r?.isError, `crow_glasses_start_note_session #${n} failed: ${body}`);
          const parsed = JSON.parse(body);
          assert.ok(Number.isFinite(Number(parsed.session_id)), `no session_id in: ${body}`);
          return Number(parsed.session_id);
        },
        async close() { try { await client.close(); } catch {} try { await server.close(); } catch {} },
      };
    },
  },
};

// One `test(...)` per table (the task's shape), each naming the writer it drives.
test("memories: the next owner memory after a peer row at 2^40-1 — servers/memory/memory-write.js", async (t) => {
  assertTable(t, await probe("memories", SPECS.memories));
});

test("research_notes: the next owner note after a peer row at 2^40-1 — servers/research/server.js (crow_add_note)", async (t) => {
  // AUTOINCREMENT insert site servers/research/server.js:1519-1531 (no id column); crow_add_note does not sync this table today.
  assertTable(t, await probe("research_notes", SPECS.research_notes));
});

test("shared_items: the next owner share after a peer row at 2^40-1 — servers/blog/server.js (crow_share_post)", async (t) => {
  // AUTOINCREMENT insert site servers/blog/server.js:394 (no id column); crow_share_post does not sync this table today.
  assertTable(t, await probe("shared_items", SPECS.shared_items));
});

test("relay_config: the next owner relay after a peer row at 2^40-1 — servers/sharing/tools/instances.js (crow_add_relay)", async (t) => {
  // AUTOINCREMENT insert site servers/sharing/tools/instances.js:115 (no id column); crow_add_relay does not sync this table today.
  assertTable(t, await probe("relay_config", SPECS.relay_config));
});

test("glasses_note_sessions: the next owner session after a peer row at 2^40-1 — bundles/meta-glasses/server/server.js", async (t) => {
  // AUTOINCREMENT insert site bundles/meta-glasses/server/server.js:191 (no id column); that writer does not sync this table today.
  assertTable(t, await probe("glasses_note_sessions", SPECS.glasses_note_sessions));
});

// The OTHER legitimate ordering, same table, same writer: a box whose ledger is seeded for the first
// time AFTER the peer's near-ceiling row is already in the table (a pre-S28 box up-grading with an old
// peer's row aboard, or a mark left unset by a failed sequence check and then repaired). The boot
// converter's seed ignores that row, so the mark lands at the largest id at or below 2^39 (0 here) and
// the OWNER's allocator keeps a full window: the first AND second memory writes take 1 and 2 and reach
// the outbox, nothing is blocked, and the peer's row is left untouched.
test("memories: a near-ceiling row present before the first seed does not exhaust the owner's ids", async (t) => {
  // A box that boots is a fresh process: the near-cap notice's dedupe latch is per process, and the
  // cases above rang it for their own worlds. Reset it so "one notice" means what a real boot finds.
  const { _resetSyncIdNoticesForTest } = await import("../servers/sharing/sync-id-bound.js");
  _resetSyncIdNoticesForTest();

  const rec = await probe("memories", SPECS.memories, { inboundBeforeBoot: true });
  assertTable(t, rec);

  // The owner's ids come from the seeded mark, never from the planted row or sqlite_sequence.
  assert.deepEqual(rec.writes.map((wr) => wr.id), [1, 2],
    `the owner's first two memories must take ids 1 and 2, not ${JSON.stringify(rec.writes.map((wr) => wr.id))}`);
  assert.deepEqual(rec.writes.filter((wr) => String(wr.error ?? "").includes("SYNC_OUTBOX_ID_RANGE_EXHAUSTED")).map((wr) => wr.n), [],
    "no owner write may throw SYNC_OUTBOX_ID_RANGE_EXHAUSTED");
  for (const wr of rec.writes) {
    assert.ok(wr.inRange, `write #${wr.n} took id ${wr.id}, which is outside this instance's sync window`);
    assert.ok(wr.state === "emitted" || wr.state === "queued sealed",
      `write #${wr.n} (id ${wr.id}) must be emitted or queued sealed, got ${wr.state}`);
    assert.deepEqual(wr.outbox.filter((r) => r.blocked).map((r) => r.blocked), [],
      `write #${wr.n} (id ${wr.id}) is queued BLOCKED: ${JSON.stringify(wr.outbox)}`);
  }
  t.diagnostic(`REPORT the seeded mark is ${rec.hwAfterInbound} (not ${PEER_ROW_ID}); the owner's ids are`
    + ` ${rec.writes.map((wr) => wr.id).join(", ")}; the planted row at ${PEER_ROW_ID} is untouched`);
});

// ── F1's intended bot case: a process with no seal keeps AUTOINCREMENT ─────

test("memories: a seal-less AUTOINCREMENT writer takes 2^40 and is not emitted (F1's bot case)", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "crow-sync-e2e-sealless-"));
  const dataDir = join(dir, "data");
  mkdirSync(dataDir, { recursive: true });
  const dbPath = join(dataDir, "crow.db");
  execFileSync(process.execPath, ["scripts/init-db.js"], {
    cwd: ROOT,
    env: { ...process.env, CROW_DATA_DIR: dataDir, CROW_DB_PATH: dbPath, CROW_HOME: join(dir, "home") },
    stdio: "pipe",
  });
  const db = createDbClient(dbPath);
  // A bot's stdio child: no derived key, so no seal in this process at all.
  clearSyncOutboxSeal();
  try {
    assert.equal(syncOutboxSealInstalled(), false, "the seal-less process must have no seal");
    // The peer's row is already here (R1's inbound half), so sqlite_sequence sits at 2^40 - 1.
    const mgr = new InstanceSyncManager(IDENTITY, db, LOCAL);
    await quiet(() => mgr._applyInsert("memories", INBOUND_ROW.memories(PEER_ROW_ID), 100, REMOTE));
    assert.equal(await seqText(db, "memories"), String(PEER_ROW_ID),
      "the peer row must be accepted and move sqlite_sequence to 2^40-1");

    const { insertMemory } = await import("../servers/memory/memory-write.js");
    const { emitOrQueue } = await import("../servers/shared/sync-emit.js");
    await ensureSyncTables(db);

    let id = null;
    await quiet(async () => {
      id = await insertMemory(db, { content: "bot memory, no seal", category: "general", importance: 5 }, { syncManager: null });
    });
    // No seal → no allocator → AUTOINCREMENT (memory-write.js:47-52) → seq + 1.
    assert.equal(id, CEILING, `an AUTOINCREMENT writer must take exactly 2^40 here (took ${id})`);

    let queued = "unset";
    await quiet(async () => { queued = await emitOrQueue(null, db, "memories", "insert", { id, category: "general", content: "bot memory, no seal" }); });
    assert.equal(queued, null, "the queue door writes nothing without a seal (F1 §2.3)");
    assert.equal(await count(db, "SELECT COUNT(*) AS n FROM sync_outbox"), 0, "no outbox row is written");
    const row = await one(db, "SELECT lamport_ts FROM memories WHERE id = ?", [id]);
    assert.ok(row, "the bot's row is local");
    assert.equal(Number(row.lamport_ts ?? 0), 0, "it carries no lamport: no peer was ever told about it");
    t.diagnostic(`REPORT seal-less AUTOINCREMENT writer (servers/memory/memory-write.js:47-52) took id ${id}`
      + " (the ceiling itself, so an inbound judge would still accept it) and nothing was emitted or queued.");
  } finally {
    try { db.close(); } catch { /* already closed */ }
    rmSync(dir, { recursive: true, force: true });
  }
});