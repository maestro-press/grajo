/**
 * S28: a synced row's integer id can poison a peer's AUTOINCREMENT sequence.
 *
 * The generic sync applier writes the WIRE id into tables whose key is
 * `INTEGER PRIMARY KEY AUTOINCREMENT`. One row with id 9223372036854775807 sets
 * the receiver's sqlite_sequence to the int64 maximum, and every later local
 * insert there fails with SQLITE_FULL, permanently. Ids above 2^53 also lose
 * precision in JavaScript, so two rows can read back as the same id.
 *
 * ONE bound, the absolute one (SYNC_ID_CEILING = 2^40), is all that remains
 * (owner decision, s28-r3). Pinned here:
 *   - inbound: a wire id that is not a positive safe integer, or is above the
 *     ceiling, is REFUSED and CONSUMED: nothing written, the sequence unchanged,
 *     one sync_conflicts row (op 'insert', so it can never be "restored"), at
 *     most one owner notice per origin peer per 24 h; a missing/null id is still
 *     applied (SQLite assigns a fresh local one);
 *   - every integer-keyed synced table whose generic apply writes the wire id;
 *   - the natural-key appliers never write the wire id at all;
 *   - outbound: emitChange never sends such a row — and, since F1, does not drop
 *     it either: the change is sealed into sync_outbox and left BLOCKED
 *     ("id-range") for the owner, and the drain re-checks it every pass and
 *     never emits it (pre-F1 / #250 consumed the row, which lost the write);
 *   - the near-cap notice, once a day, when a list's numbers pass 2^39 — which
 *     an accepted row CAN reach: a bot walking a peer's ids toward 2^40 one row
 *     at a time is the accepted limit (portable uuid keys, S27, remove integer
 *     ids from the wire);
 *   - the owner repair CLI (--check, --fix) on a poisoned scratch database:
 *     gaps between consecutive ids, escaped output, an inode-based holder scan
 *     and a 0600 backup.
 *
 * Real init-db.js schema in a tmp dir; one shared identity (as instance-sync.test.js).
 */

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, readdirSync, statSync, linkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { createDbClient } from "../servers/db.js";
import { InstanceSyncManager, SYNCED_TABLES, NATURAL_KEY_TABLES } from "../servers/sharing/instance-sync.js";
import { drainOnce } from "../servers/sharing/sync-outbox-drain.js";
import { ensureSyncTables } from "../servers/shared/sync-stamp.js";
import { outboxEntryStateSealed, outboxLedgerStateSealed, verifyOutboxRowSealed } from "../servers/shared/sync-outbox-seam.js";
import { installSealedOutbox } from "./helpers/sealed-outbox.mjs";
import { SYNC_ID_GAP_WARN, _resetSyncIdNoticesForTest } from "../servers/sharing/sync-id-bound.js";

const GAP_WARN = SYNC_ID_GAP_WARN;
const CEILING = 2 ** 40;
const NEAR_CAP = 2 ** 39;
const INT64_MAX = "9223372036854775807";

function freshDb(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  execFileSync(process.execPath, ["scripts/init-db.js"], {
    env: { ...process.env, CROW_DATA_DIR: dir },
    stdio: "pipe",
  });
  return { dir, path: join(dir, "crow.db") };
}

const main = freshDb("crow-sync-id-");
const db = createDbClient(main.path);
await ensureSyncTables(db);
after(() => { db.close(); rmSync(main.dir, { recursive: true, force: true }); });

const IDENTITY = { ed25519Priv: Buffer.alloc(32, 0xAB), ed25519Pubkey: "00".repeat(32) };
const LOCAL = "aaaaaaaa-0000-0000-0000-0000000000a1";
const mgr = new InstanceSyncManager(IDENTITY, db, LOCAL);
const REMOTE = "bbbbbbbb-0000-0000-0000-0000000000b2";

const one = async (sql, args = []) => (await db.execute({ sql, args })).rows[0];
const count = async (sql, args = []) => Number((await one(sql, args)).n);
const seqText = async (table) =>
  (await one("SELECT CAST(seq AS TEXT) AS s FROM sqlite_sequence WHERE name = ?", [table]))?.s ?? null;
const refusedNotices = (peer) =>
  count("SELECT COUNT(*) AS n FROM notifications WHERE source = ?", [`instance-sync:id-refused:${peer}`]);

async function quiet(fn) {
  const saved = { warn: console.warn, error: console.error, log: console.log };
  const lines = [];
  console.warn = console.error = console.log = (...a) => { lines.push(a.join(" ")); };
  try { await fn(); } finally { Object.assign(console, saved); }
  return lines;
}

// _applyEntry catches whatever an applier throws (the entry is consumed); do the same.
const applyInsert = (m, table, row, ts, peer) => m._applyInsert(table, row, ts, peer).catch(() => {});

async function localMemory(content) {
  const r = await db.execute({ sql: "INSERT INTO memories (category, content) VALUES ('general', ?)", args: [content] });
  return Number(r.lastInsertRowid);
}

// ── inbound: memories ────────────────────────────────────────────────────────

test("inbound: a memory with id 2^63-1 is refused; the sequence is unchanged; later inserts work; one notice", async () => {
  const seeded = await localMemory("seed");
  const before = await seqText("memories");
  const conflictsBefore = await count("SELECT COUNT(*) AS n FROM sync_conflicts WHERE table_name = 'memories'");

  await quiet(async () => {
    // As a string (SQLite's integer affinity converts it exactly: the live shape).
    await applyInsert(mgr, "memories", { id: INT64_MAX, category: "general", content: "poison-a" }, 50, REMOTE);
    // And as the number JSON.parse makes of it.
    await applyInsert(mgr, "memories", { id: Number(INT64_MAX), category: "general", content: "poison-b" }, 51, REMOTE);
    // A third refusal from the same peer the same day raises no second notice.
    await applyInsert(mgr, "memories", { id: INT64_MAX, category: "general", content: "poison-c" }, 52, REMOTE);
  });

  assert.equal(await count("SELECT COUNT(*) AS n FROM memories WHERE content LIKE 'poison-%'"), 0, "nothing written");
  assert.equal(await seqText("memories"), before, "sqlite_sequence unchanged");
  const next = await localMemory("after");
  assert.equal(next, seeded + 1, "a later local insert takes the next ordinary id");
  assert.equal(await refusedNotices(REMOTE), 1, "exactly one owner notice for this peer");
  const recorded = await count(
    "SELECT COUNT(*) AS n FROM sync_conflicts WHERE table_name = 'memories' AND op = 'insert' AND losing_instance_id = ?",
    [REMOTE],
  );
  assert.ok(recorded >= 1, "the refusal is recorded like a sync conflict (op insert: never restorable)");
  assert.ok((await count("SELECT COUNT(*) AS n FROM sync_conflicts WHERE table_name = 'memories'")) > conflictsBefore);
  const notice = await one("SELECT title, body FROM notifications WHERE source = ?", [`instance-sync:id-refused:${REMOTE}`]);
  assert.ok(!/poison/.test(`${notice.title} ${notice.body}`), "the notice never carries the row's content");
});

test("inbound: a missing or null id is still applied (SQLite assigns a fresh local one)", async () => {
  await quiet(() => applyInsert(mgr, "memories", { category: "general", content: "no-id" }, 55, REMOTE));
  assert.equal(await count("SELECT COUNT(*) AS n FROM memories WHERE content = 'no-id'"), 1);
  await quiet(() => applyInsert(mgr, "memories", { id: null, category: "general", content: "null-id" }, 56, REMOTE));
  assert.equal(await count("SELECT COUNT(*) AS n FROM memories WHERE content = 'null-id'"), 1);
});

test("inbound: negative, zero, fractional and string ids are refused (and consumed)", async () => {
  const before = await seqText("memories");
  for (const id of [-5, 0, 1.5, "12", "abc", 2 ** 53]) {
    await quiet(() => applyInsert(mgr, "memories", { id, category: "general", content: `bad-shape-${String(id)}` }, 62, REMOTE));
  }
  assert.equal(await count("SELECT COUNT(*) AS n FROM memories WHERE content LIKE 'bad-shape-%'"), 0);
  assert.equal(await seqText("memories"), before);
});

test("inbound: a lone high id far past its neighbours still applies — no relative bound any more", async () => {
  // The owner's decision: a relative bound would have HELD this. Only the
  // absolute ceiling refuses now, so a lone high row lands and only the
  // near-cap notice flags it (see the near-cap test below).
  const d = freshDb("crow-sync-id-lone-");
  const c = createDbClient(d.path);
  try {
    const m = new InstanceSyncManager(IDENTITY, c, LOCAL);
    await c.execute({ sql: "INSERT INTO memories (category, content) VALUES ('general', 'seed')", args: [] });
    const id = 3_000_000_000; // far past row 1, far below the ceiling and below 2^39
    await quiet(() => applyInsert(m, "memories", { id, category: "general", content: "lone-high" }, 63, REMOTE));
    const { rows } = await c.execute({ sql: "SELECT COUNT(*) AS n FROM memories WHERE id = ? AND content = 'lone-high'", args: [id] });
    assert.equal(Number(rows[0].n), 1, "applied, not held");
    const { rows: conflicts } = await c.execute({ sql: "SELECT COUNT(*) AS n FROM sync_conflicts", args: [] });
    assert.equal(Number(conflicts[0].n), 0, "not turned into a conflict either");
  } finally {
    try { c.close(); } catch { /* already closed */ }
    rmSync(d.dir, { recursive: true, force: true });
  }
});

test("inbound: the absolute 2^40 ceiling holds even when this instance's own sequence was inflated", async () => {
  const d = freshDb("crow-sync-id-ceil-");
  const c = createDbClient(d.path);
  try {
    const m2 = new InstanceSyncManager(IDENTITY, c, LOCAL);
    await c.execute({ sql: "INSERT INTO memories (category, content) VALUES ('general', 'x')", args: [] });
    // A local bot inflated this receiver's own sequence past the ceiling.
    await c.execute({ sql: `UPDATE sqlite_sequence SET seq = ${2 ** 41} WHERE name = 'memories'`, args: [] });
    await quiet(() => applyInsert(m2, "memories", { id: CEILING + 5, category: "general", content: "over-ceiling" }, 5, REMOTE));
    const { rows } = await c.execute({ sql: "SELECT COUNT(*) AS n FROM memories WHERE content = 'over-ceiling'", args: [] });
    assert.equal(Number(rows[0].n), 0);
  } finally {
    c.close();
    rmSync(d.dir, { recursive: true, force: true });
  }
});

// ── inbound: every other integer-keyed table the generic applier writes ──────

const OTHER_TABLES = {
  research_notes: (id) => ({ id, content: "rn-poison", note_type: "note" }),
  glasses_note_sessions: (id) => ({ id, device_id: "dev-1", mode: "dictation", status: "active" }),
  relay_config: (id) => ({ id, relay_url: `wss://relay-${String(id).slice(-6)}.example`, relay_type: "nostr" }),
  shared_items: (id) => ({ id, contact_id: 1, share_type: "memory", item_id: 1, direction: "sent" }),
};

test("inbound: each other integer-keyed synced table refuses an int64-max id (sequence unchanged)", async () => {
  // shared_items.contact_id is a FK: give it a contact to point at.
  await db.execute({
    sql: "INSERT OR IGNORE INTO contacts (id, crow_id, ed25519_pubkey, secp256k1_pubkey) VALUES (1, 'crow:s28', 'e', 's')",
    args: [],
  });
  for (const [table, make] of Object.entries(OTHER_TABLES)) {
    const before = await seqText(table);
    await quiet(() => applyInsert(mgr, table, make(INT64_MAX), 70, REMOTE));
    assert.equal(await count(`SELECT COUNT(*) AS n FROM ${table} WHERE id > ?`, [CEILING]), 0, `${table}: nothing written`);
    assert.equal(await seqText(table), before, `${table}: sqlite_sequence unchanged`);
    // The same table still takes an ordinary row in range.
    await quiet(() => applyInsert(mgr, table, make(7), 71, REMOTE));
    assert.equal(await count(`SELECT COUNT(*) AS n FROM ${table} WHERE id = 7`), 1, `${table}: an in-range row applies`);
  }
});

test("the wire-id table list covers every integer-keyed synced table the generic applier writes", async () => {
  const { WIRE_ID_TABLES } = await import("../servers/sharing/sync-id-bound.js");
  const generic = SYNCED_TABLES.filter((t) => !NATURAL_KEY_TABLES.includes(t));
  const integerKeyed = [];
  for (const t of generic) {
    const { rows } = await db.execute({ sql: `PRAGMA table_info(${t})`, args: [] });
    // Whichever INTEGER PRIMARY KEY the table has — SQLite aliases that column to
    // the rowid, and that is the number the wire id would overwrite. Only these
    // tables can move a sqlite_sequence, so only these take the wire id.
    const pk = rows.filter((r) => Number(r.pk) > 0);
    if (pk.length === 1 && /^INTEGER$/i.test(String(pk[0].type))) integerKeyed.push(t);
  }
  assert.deepEqual([...integerKeyed].sort(), [...WIRE_ID_TABLES].sort());
  assert.deepEqual([...WIRE_ID_TABLES].sort(),
    ["glasses_note_sessions", "memories", "relay_config", "research_notes", "shared_items"]);
});

// ── the natural-key appliers never write the wire id ────────────────────────

test("natural-key appliers (crow_context, contact_groups, summary memory) never write the wire id", async () => {
  await quiet(() => mgr._applyCrowContext("insert",
    { id: INT64_MAX, section_key: "s28-key", section_title: "T", content: "c" }, 80, REMOTE));
  assert.equal(await count("SELECT COUNT(*) AS n FROM crow_context WHERE section_key = 's28-key'"), 1, "applied under a local id");
  assert.equal(await count("SELECT COUNT(*) AS n FROM crow_context WHERE id > ?", [CEILING]), 0);
  assert.ok(Number(await seqText("crow_context")) < CEILING);

  await quiet(() => mgr._applyGroup("insert",
    { id: INT64_MAX, name: "g", group_uid: "11111111-2222-3333-4444-555555555555" }, 81, REMOTE));
  assert.equal(await count("SELECT COUNT(*) AS n FROM contact_groups WHERE id > ?", [CEILING]), 0);

  await quiet(() => mgr._applySummaryMemory("insert",
    { id: INT64_MAX, category: "general", content: "sum", source: `session-summary:${REMOTE}:t1` }, 82, REMOTE));
  assert.equal(await count("SELECT COUNT(*) AS n FROM memories WHERE id > ?", [CEILING]), 0);
});

// ── outbound ─────────────────────────────────────────────────────────────────

const PEER = "cccccccc-0000-0000-0000-0000000000c3";

async function withPeer(fn) {
  await db.execute({
    sql: "INSERT OR IGNORE INTO crow_instances (id, name, crow_id, status) VALUES (?, 'peer', 'crow:peer', 'active')",
    args: [PEER],
  });
  try { await db.execute({ sql: "UPDATE crow_instances SET trusted = 1 WHERE id = ?", args: [PEER] }); } catch { /* older schema */ }
  const sent = [];
  // The test env runs as a companion process (feeds off), where emitChange
  // returns null for everything: switch feeds on so a refusal means something.
  const feeds = mgr.feedsDisabled;
  mgr.feedsDisabled = false;
  const orig = mgr._appendToPeer;
  mgr._appendToPeer = async (peerId, entry) => { sent.push({ peerId, entry }); return "appended"; };
  try { return await fn(sent); } finally { mgr._appendToPeer = orig; mgr.feedsDisabled = feeds; }
}

test("outbound: emitChange never sends a row above the ceiling — it is sealed, queued and BLOCKED (F1)", async () => {
  // F1's live-path rule (I3): an out-of-range change is SEALED into the outbox and left
  // BLOCKED, never emitted and never dropped, so the owner can --raise-hw it into range.
  const seal = await installSealedOutbox({ label: "sync-id-bound-outbound" });
  try {
    await ensureSyncTables(db);
    await withPeer(async (sent) => {
      let r;
      await quiet(async () => { r = await mgr.emitChange("memories", "insert", { id: INT64_MAX, category: "general", content: "out-a" }); });
      assert.equal(r, null);
      await quiet(async () => { r = await mgr.emitChange("memories", "update", { id: CEILING + 1, category: "general", content: "out-b" }); });
      assert.equal(r, null);
      assert.equal(sent.length, 0, "nothing reached a peer");

      // Held, not dropped: one sealed, BLOCKED row per refused change.
      const { rows: queued } = await db.execute("SELECT * FROM sync_outbox ORDER BY id ASC");
      assert.equal(queued.length, 2, "each out-of-range change was queued, not dropped");
      assert.deepEqual(queued.map((row) => JSON.parse(row.row_json).content), ["out-a", "out-b"]);
      const ledger = outboxLedgerStateSealed();
      for (const row of queued) {
        assert.equal(verifyOutboxRowSealed(row).ok, true, "the held row is sealed (not an unsealed, held row)");
        assert.equal(ledger.entries[row.entry_uuid]?.blocked, "id-range", "and marked blocked, so --raise-hw can find it");
        assert.equal(row.refused_at, null, "blocked is not refused");
      }

      // An ordinary local row still goes out.
      const id = await localMemory("out-ok");
      await quiet(async () => { r = await mgr.emitChange("memories", "insert", { id, category: "general", content: "out-ok" }); });
      assert.notEqual(r, null);
      assert.equal(sent.length, 1);
    });
  } finally {
    seal.cleanup();
  }
});

test("outbound: the outbox drain does not send an over-bound row — it stays queued and blocked (F1)", async () => {
  // Pre-F1 the drain CONSUMED such a row (dropping the change). F1 leaves it: sealed, blocked
  // "id-range", re-checked on every pass, never emitted.
  const seal = await installSealedOutbox({ label: "sync-id-bound-drain" });
  try {
    await ensureSyncTables(db);
    const { insertSealed } = await import("../servers/shared/sync-outbox-seal.js");
    await insertSealed(db, {
      table: "memories", op: "insert", row: { id: CEILING + 1, category: "general", content: "drain-poison" }, author: "owner",
    });
    const ok = await localMemory("drain-ok");
    await insertSealed(db, {
      table: "memories", op: "insert", row: { id: ok, category: "general", content: "drain-ok" }, author: "owner",
    });
    await withPeer(async (sent) => {
      let pass;
      await quiet(async () => { pass = await drainOnce(mgr, db); });
      assert.equal(sent.length, 1, "only the in-range row was sent");
      assert.equal(sent[0].entry.row.content, "drain-ok");
      assert.ok(Number(pass.blockedIdRange) >= 1, `the pass counts the blocked row: ${JSON.stringify(pass)}`);

      const { rows } = await db.execute({
        sql: "SELECT * FROM sync_outbox WHERE row_json LIKE '%drain-poison%'",
        args: [],
      });
      assert.equal(rows.length, 1, "not consumed: it waits for the owner's --raise-hw");
      assert.equal(rows[0].refused_at, null, "blocked is not refused");
      assert.equal(verifyOutboxRowSealed(rows[0]).ok, true, "it is sealed");
      assert.equal(outboxEntryStateSealed(rows[0].entry_uuid).entry?.blocked, "id-range", "and marked blocked");
    });
  } finally {
    seal.cleanup();
  }
});

// ── the near-cap notice ─────────────────────────────────────────────────────

test("a list whose numbers pass 2^39 rings one near-cap notice", async () => {
  const d = freshDb("crow-sync-id-nearcap-");
  const c = createDbClient(d.path);
  try {
    const m = new InstanceSyncManager(IDENTITY, c, LOCAL);
    _resetSyncIdNoticesForTest();
    await c.execute({ sql: "INSERT INTO memories (category, content) VALUES ('general', 'x')", args: [] });
    await c.execute({ sql: `UPDATE sqlite_sequence SET seq = ${NEAR_CAP} WHERE name = 'memories'`, args: [] });
    await quiet(() => applyInsert(m, "memories", { id: NEAR_CAP + 1, category: "general", content: "near-cap" }, 900, REMOTE));
    const { rows } = await c.execute({ sql: "SELECT COUNT(*) AS n FROM memories WHERE content = 'near-cap'", args: [] });
    assert.equal(Number(rows[0].n), 1, "still under the ceiling: applied (the accepted limit)");
    const { rows: notes } = await c.execute({
      sql: "SELECT COUNT(*) AS n FROM notifications WHERE source = 'instance-sync:id-near-cap'",
      args: [],
    });
    assert.equal(Number(notes[0].n), 1, "one owner notice about the growing numbers");
  } finally {
    try { c.close(); } catch { /* already closed */ }
    rmSync(d.dir, { recursive: true, force: true });
  }
});

// ── the owner repair CLI ─────────────────────────────────────────────────────

function runCli(args) {
  return spawnSync(process.execPath, ["scripts/cli/sync-id-repair.mjs", ...args], { encoding: "utf8" });
}

// The holder scan cannot see other users' open files, so it asks before writing
// unless told to go on (see holderScan / --force-unverified-holders).
const FIX_FLAGS = ["--force-unverified-holders"];

test("repair CLI: --check flags a poisoned sequence; --fix resets it after a verified 0600 backup", () => {
  const d = freshDb("crow-sync-id-cli-");
  try {
    const raw = new Database(d.path);
    raw.prepare("INSERT INTO memories (category, content) VALUES ('general', 'a')").run();
    raw.prepare("INSERT INTO memories (category, content) VALUES ('general', 'b')").run();
    // The live hit: one row at the int64 max, the sequence with it.
    raw.prepare(`INSERT INTO memories (id, category, content) VALUES (${INT64_MAX}, 'general', 'poison')`).run();
    // A second table whose sequence ran far past its rows (no row above the ceiling).
    raw.prepare("INSERT INTO research_notes (content) VALUES ('n')").run();
    raw.prepare(`UPDATE sqlite_sequence SET seq = ${5 * GAP_WARN} WHERE name = 'research_notes'`).run();
    assert.throws(() => raw.prepare("INSERT INTO memories (category, content) VALUES ('general', 'c')").run(), /full/i);
    raw.close();

    const check = runCli(["--check", "--db", d.path]);
    assert.equal(check.status, 1, check.stdout + check.stderr);
    assert.match(check.stdout, /memories/);
    assert.match(check.stdout, /research_notes/);

    // --check is read-only.
    const peek = new Database(d.path, { readonly: true });
    assert.equal(String(peek.prepare("SELECT CAST(seq AS TEXT) AS s FROM sqlite_sequence WHERE name='memories'").get().s), INT64_MAX);
    peek.close();

    // A row above the ceiling must be named explicitly before it is removed.
    const refused = runCli(["--fix", "memories", ...FIX_FLAGS, "--db", d.path]);
    assert.notEqual(refused.status, 0, refused.stdout + refused.stderr);

    const fixed = runCli(["--fix", "memories", "--remove-rows-above-ceiling", ...FIX_FLAGS, "--db", d.path]);
    assert.equal(fixed.status, 0, fixed.stdout + fixed.stderr);
    const backups = readdirSync(d.dir).filter((f) => f.includes("sync-id-repair") && f.endsWith(".db"));
    assert.equal(backups.length, 1, "one backup written");
    assert.equal(statSync(join(d.dir, backups[0])).mode & 0o777, 0o600, "the backup is created 0600");
    const bak = new Database(join(d.dir, backups[0]), { readonly: true });
    assert.equal(bak.prepare("SELECT COUNT(*) AS n FROM memories WHERE content = 'poison'").get().n, 1, "the backup holds the removed row");
    bak.close();

    // WITHOUT --remove-rows-above-ceiling nothing is removed, so the sequence is
    // left exactly as it is: lowering it could reuse ids peers still hold.
    const fixedNotes = runCli(["--fix", "research_notes", ...FIX_FLAGS, "--db", d.path]);
    assert.equal(fixedNotes.status, 0, fixedNotes.stdout + fixedNotes.stderr);
    assert.match(fixedNotes.stdout, /left as it is/i);

    const after = new Database(d.path);
    assert.equal(Number(after.prepare("SELECT seq FROM sqlite_sequence WHERE name='memories'").get().seq), 2);
    assert.equal(Number(after.prepare("SELECT seq FROM sqlite_sequence WHERE name='research_notes'").get().seq), 5 * GAP_WARN,
      "an uninflated-by-removal sequence is left alone");
    const r = after.prepare("INSERT INTO memories (category, content) VALUES ('general', 'c')").run();
    assert.equal(Number(r.lastInsertRowid), 3, "inserts work again");
    after.close();

    const clean = runCli(["--check", "--db", d.path]);
    assert.equal(clean.status, 0, clean.stdout + clean.stderr);
  } finally {
    rmSync(d.dir, { recursive: true, force: true });
  }
});

test("repair CLI: --check reports a gap wider than 10,000 and escapes what it prints", () => {
  const d = freshDb("crow-sync-id-gap-");
  try {
    const raw = new Database(d.path);
    raw.prepare("INSERT INTO memories (category, content) VALUES ('general', 'a')").run(); // id 1
    raw.prepare("INSERT INTO memories (category, content) VALUES ('general', 'b')").run(); // id 2
    // A LONE high row, well below the ceiling: only a gap check finds it.
    raw.prepare("INSERT INTO memories (id, category, content) VALUES (20000, 'general', 'lone')").run();
    raw.close();

    const out = runCli(["--check", "--db", d.path]);
    assert.equal(out.status, 1, out.stdout + out.stderr);
    assert.match(out.stdout, /gap of 19998 before id 20000/);
    // Nothing a bot wrote into sqlite_sequence's name column is ever printed (only
    // the five code-held table names are iterated), and the report is escaped
    // anyway.
    assert.ok(!out.stdout.includes("\u001b"), "no raw ESC byte ever reaches the terminal");
  } finally {
    rmSync(d.dir, { recursive: true, force: true });
  }
});

/** Resolve the test's own better-sqlite3, for a child process started in a tmp dir. */
const requireFromHere = createRequire(import.meta.url);

function waitFor(child, needle) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`the holder process never printed ${needle}`)), 30_000);
    let buf = "";
    child.stdout.on("data", (chunk) => {
      buf += String(chunk);
      if (buf.includes(needle)) { clearTimeout(timer); resolve(); }
    });
    child.once("error", reject);
    child.once("exit", (code) => { clearTimeout(timer); reject(new Error(`the holder process exited early (${code})`)); });
  });
}

test("repair CLI: --fix refuses while another process holds the database through a HARD LINK (inode, not path)", async () => {
  const d = freshDb("crow-sync-id-inode-");
  let child = null;
  try {
    // Give the table a sequence (sqlite_sequence gets a row on the first insert).
    const seed = new Database(d.path);
    seed.prepare("INSERT INTO memories (category, content) VALUES ('general', 'a')").run();
    seed.close();
    // The same FILE under a different path: a path comparison would miss it.
    const hardLink = join(d.dir, "some-other-name.db");
    linkSync(d.path, hardLink);
    const holderScript = join(d.dir, "hold-open.cjs");
    writeFileSync(holderScript, [
      "const Database = require(process.argv[2]);",
      // A kept reference matters: a temporary Database is collectable, and a
      // collected handle closes the file (the holder would hold nothing).
      "const db = new Database(process.argv[3]);",
      "db.prepare('SELECT 1 AS one').get();",
      "process.stdout.write('holding\\n');",
      "setInterval(() => db.prepare('SELECT 1 AS one').get(), 1000);",
      "",
    ].join("\n"));
    child = spawn(process.execPath, [holderScript, requireFromHere.resolve("better-sqlite3"), hardLink], {
      stdio: ["ignore", "pipe", "inherit"],
    });
    await waitFor(child, "holding");

    const refused = runCli(["--fix", "memories", ...FIX_FLAGS, "--db", d.path]);
    assert.notEqual(refused.status, 0, "a holder found by inode blocks the write");
    assert.match(refused.stdout + refused.stderr, /open in another process/i);
    assert.match(refused.stdout + refused.stderr, new RegExp(`\\b${child.pid}\\b`), "the holder's pid is named");
  } finally {
    try { child?.kill("SIGKILL"); } catch { /* already gone */ }
    rmSync(d.dir, { recursive: true, force: true });
  }
});