/**
 * F1 §2.2–§2.4: the sealed outbox writer (`servers/shared/sync-outbox-seal.js`).
 *
 * A sealed row carries `entry_uuid` (UNIQUE), `author`, `outbox_mac` and `outbox_generation`, and the
 * MAC covers the canonical tuple
 *   { v, entry_uuid, table_name, op, row_sha256, lamport_ts, origin_instance_id, created_at, author,
 *     generation }
 * under `K_sync` (the HKDF "sync:outbox" key), so:
 *   - changing ANY covered field (the payload included) stops it verifying;
 *   - a MAC copied onto another uuid stops verifying;
 *   - a MAC minted under another key id is FOREIGN → held for owner review, never refused;
 *   - an unsealed row (no `outbox_mac`) is HELD, never refused;
 *   - a row whose shape is not the one the writer stores is refused before hashing (`row-types`).
 *
 * The ledger (`secrets/sync-outbox-generations.json`) records the entry BEFORE the row's INSERT, and
 * it also holds the `hw.<table>` high-water marks: `idInRange` is a safe integer in
 * `[1, min(hw + 1000, 2^40)]`, and `allocateId` is the next free id above `hw` — never an id from
 * `sqlite_sequence`, which a contained bot can write.
 *
 * Own scratch CROW_HOME/data/db; never the real ~/.crow.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, unlinkSync, existsSync, renameSync, statSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";

const REPO = join(import.meta.dirname, "..");
const dir = mkdtempSync(join(tmpdir(), "sync-outbox-seal-"));
const home = join(dir, "home");
const dbPath = join(dir, "crow.db");
mkdirSync(home, { recursive: true });
process.env.CROW_HOME = home;
process.env.CROW_DATA_DIR = dir;
process.env.CROW_DB_PATH = dbPath;
process.env.CROW_INSTANCES_JSON_PATH = join(dir, "instances.json");

let seal, boot, tokenMac, db, ensureSyncTables, dbPathMod;

before(async () => {
  execFileSync(process.execPath, ["scripts/init-db.js"], {
    env: { ...process.env, CROW_DATA_DIR: dir, CROW_DB_PATH: dbPath }, cwd: REPO, stdio: "pipe",
  });
  tokenMac = await import("../servers/shared/token-mac.js");
  boot = await import("../servers/gateway/boot/sync-outbox-key.js");
  seal = await import("../servers/shared/sync-outbox-seal.js");
  ({ ensureSyncTables } = await import("../servers/shared/sync-stamp.js"));
  ({ createDbClient: dbPathMod } = await import("../servers/db.js"));
  // The gateway boot's own first step: a master key exists, then the derived key.
  tokenMac.ensureKey({ allowCreate: true, mirrorConverted: false, h1ValuesExist: false });
  boot.ensureSyncOutboxKey();
  db = dbPathMod(dbPath);
  await ensureSyncTables(db);
});
after(() => { try { db?.close(); } catch { /* closed */ } rmSync(dir, { recursive: true, force: true }); });

const sha256 = (text) => createHash("sha256").update(text).digest("hex");
let memSeq = 100;
/** A real memories row plus the wire row an emit site would build for it. */
async function memoryRow(content = "hello") {
  memSeq += 1;
  await db.execute({ sql: "INSERT INTO memories (id, content, category, lamport_ts) VALUES (?, ?, 'general', 0)", args: [memSeq, content] });
  return { id: memSeq, content, category: "general" };
}
let outboxSeq = 0;
async function sealed(row, extra = {}) {
  outboxSeq += 1;
  return seal.insertSealed(db, { table: "memories", op: "insert", row, author: "owner", ...extra });
}
const outboxRows = async () => (await db.execute("SELECT * FROM sync_outbox ORDER BY id ASC")).rows;

// ─── the tuple and the MAC ──────────────────────────────────────────────────

test("insertSealed writes one MAC'd row and records its ledger entry BEFORE the INSERT", async () => {
  const row = await memoryRow("sealed one");
  const res = await sealed(row);
  const stored = (await outboxRows()).at(-1);

  assert.match(String(stored.entry_uuid), /^[0-9a-f]{32}$/, "entry_uuid binds the MAC to this row");
  assert.equal(stored.entry_uuid, res.entryUuid);
  assert.equal(stored.author, "owner");
  assert.match(String(stored.outbox_mac), /^h1\.[0-9a-f]{16}\.[0-9a-f]{64}$/, "an h1 MAC under the derived key");
  assert.ok(Number.isSafeInteger(stored.outbox_generation) && stored.outbox_generation >= 1);
  assert.equal(stored.outbox_generation, res.generation);
  assert.equal(Number(stored.lamport_ts), res.lamport, "the row carries the minted lamport");
  assert.equal(stored.op, "insert");
  assert.equal(stored.table_name, "memories");
  assert.equal(stored.refused_at, null);

  // The SOURCE row was stamped with the same lamport (one atomic batch with the outbox INSERT).
  const src = (await db.execute({ sql: "SELECT lamport_ts FROM memories WHERE id = ?", args: [row.id] })).rows[0];
  assert.equal(Number(src.lamport_ts), res.lamport);

  // The ledger knows the entry, its generation and its payload hash.
  const ledger = seal.readSyncOutboxLedger();
  const entry = ledger.entries[stored.entry_uuid];
  assert.ok(entry, "the ledger holds the entry");
  assert.equal(entry.state, "queued");
  assert.equal(entry.g, stored.outbox_generation);
  assert.equal(entry.table, "memories");
  assert.equal(entry.op, "insert");
  assert.equal(entry.author, "owner");
  assert.equal(entry.row_sha256, sha256(String(stored.row_json)));
  assert.ok(typeof entry.at === "string" && Number.isFinite(Date.parse(entry.at)));

  assert.deepEqual(seal.verifyOutboxRow(stored), { ok: true, reason: "mac" });
});

test("the tuple is exactly the documented one: the payload is hashed, never embedded", async () => {
  await sealed(await memoryRow("a secret memory body"));
  const stored = (await outboxRows()).at(-1);
  const tuple = JSON.parse(seal.canonicalOutboxTuple({
    ...stored,
    row_json: '{"content":"a secret memory body"}',
  }, { originInstanceId: "origin-1" }));
  assert.deepEqual(Object.keys(tuple).sort(), [
    "author", "created_at", "entry_uuid", "generation", "lamport_ts", "op", "origin_instance_id", "row_sha256",
    "table_name", "v",
  ]);
  assert.equal(tuple.v, 1);
  assert.equal(tuple.origin_instance_id, "origin-1");
  assert.equal(tuple.row_sha256, sha256('{"content":"a secret memory body"}'));
  assert.equal(JSON.stringify(tuple).includes("secret memory body"), false, "the payload never enters the MAC input");
  assert.equal(seal.SYNC_OUTBOX_MAC_DOMAIN, "crow-sync-outbox-v1\u0000");
});

test("every covered field is bound: swapping one is refused (mac-mismatch)", async () => {
  const row = await memoryRow("fields");
  await sealed(row);
  const stored = (await outboxRows()).at(-1);
  const mutations = {
    entry_uuid: "ffffffffffffffffffffffffffffffff",
    table_name: "crow_context",
    op: "update",
    row_json: JSON.stringify({ id: row.id, content: "tampered", category: "general" }),
    lamport_ts: Number(stored.lamport_ts) + 1,
    created_at: "2020-01-01 00:00:00",
    author: "bot:hank",
    outbox_generation: Number(stored.outbox_generation) + 1,
  };
  for (const [field, value] of Object.entries(mutations)) {
    const verdict = seal.verifyOutboxRow({ ...stored, [field]: value });
    assert.equal(verdict.ok, false, `${field} is covered`);
    assert.equal(verdict.reason, "mac-mismatch", field);
  }
  // A row copied in from ANOTHER box cannot verify: the origin is part of the tuple.
  assert.equal(seal.verifyOutboxRow(stored, { originInstanceId: "some-other-instance" }).reason, "mac-mismatch");
});

test("a MAC copied onto another uuid is refused (it binds the row, not just the payload)", async () => {
  const row = await memoryRow("copy");
  await sealed(row);
  const stored = (await outboxRows()).at(-1);
  const forged = {
    ...stored,
    entry_uuid: "0123456789abcdef0123456789abcdef",
    outbox_mac: stored.outbox_mac,
    outbox_generation: stored.outbox_generation,
  };
  assert.deepEqual(seal.verifyOutboxRow(forged), { ok: false, reason: "mac-mismatch" });
  // And a raw row a bot inserts with no MAC at all is HELD, not refused.
  assert.deepEqual(seal.verifyOutboxRow({ ...stored, outbox_mac: null }), { ok: false, reason: "no-mac", hold: true });
});

test("a MAC under ANOTHER key id is HELD for owner review (a key reset is not an attack)", async () => {
  const row = await memoryRow("foreign");
  await sealed(row);
  const stored = (await outboxRows()).at(-1);
  const foreign = stored.outbox_mac.replace(/^h1\.[0-9a-f]{16}\./, "h1.0000000000000000.");
  const verdict = seal.verifyOutboxRow({ ...stored, outbox_mac: foreign });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.hold, true);
  assert.equal(verdict.reason, "foreign-mac");
  // A malformed MAC value is refused outright (it is not a MAC anybody wrote).
  assert.equal(seal.verifyOutboxRow({ ...stored, outbox_mac: "not-a-mac" }).reason, "mac-invalid");
});

test("column types are judged BEFORE hashing (row-types), and a missing key is a hold", async () => {
  const row = await memoryRow("types");
  await sealed(row);
  const stored = (await outboxRows()).at(-1);
  for (const [field, value] of Object.entries({
    lamport_ts: String(stored.lamport_ts), outbox_generation: String(stored.outbox_generation),
    entry_uuid: null, table_name: 7, row_json: null, op: "", author: null, created_at: null,
  })) {
    assert.equal(seal.verifyOutboxRow({ ...stored, [field]: value }).reason, "row-types", field);
  }
  // With the key file gone, a verifier cannot judge: it holds.
  seal.forgetSyncOutboxKey();
  unlinkSync(join(home, "secrets", "sync-outbox.key"));
  try {
    const verdict = seal.verifyOutboxRow(stored);
    assert.equal(verdict.hold, true);
    assert.equal(verdict.reason, "key-missing");
    await assert.rejects(
      () => seal.insertSealed(db, { table: "memories", op: "insert", row: row, author: "owner" }),
      (e) => e.code === "SYNC_OUTBOX_KEY_UNAVAILABLE",
      "a writer does not write an unsealed row",
    );
  } finally {
    boot.ensureSyncOutboxKey(); // put it back for the tests below
    seal.forgetSyncOutboxKey();
  }
});

// ─── the writer's failure path ──────────────────────────────────────────────

test("a batch that fails leaves neither a row nor a stale ledger entry", async () => {
  const row = await memoryRow("fail");
  const before = Object.keys(seal.readSyncOutboxLedger().entries).length;
  await db.execute("ALTER TABLE sync_outbox RENAME TO sync_outbox_aside");
  try {
    await assert.rejects(() => seal.insertSealed(db, { table: "memories", op: "insert", row, author: "owner" }));
  } finally {
    await db.execute("ALTER TABLE sync_outbox_aside RENAME TO sync_outbox");
  }
  const after = Object.keys(seal.readSyncOutboxLedger().entries);
  assert.equal(after.length, before, "the planned entry was abandoned");
});

// ─── the id range (§2.4, N1/N5) ─────────────────────────────────────────────

test("hw is unset until it is seeded: every integer id is out of range, and allocateId refuses", () => {
  assert.equal(seal.outboxHighWater("memories"), null);
  assert.equal(seal.idInRange("memories", 5), false, "nothing is in range while hw is unset");
  assert.throws(() => seal.allocateId("memories"), (e) => e.code === "SYNC_OUTBOX_HW_UNSET");
  // The rule is for the five integer-id tables only; a natural-key table is not judged by it.
  assert.equal(seal.idInRange("dashboard_settings", 5), true);
  assert.deepEqual([...seal.SYNC_ID_TABLES].sort(), [
    "glasses_note_sessions", "memories", "relay_config", "research_notes", "shared_items",
  ]);
});

test("idInRange is a safe integer in [1, min(hw + 1000, 2^40)], and hw only ever rises", () => {
  assert.equal(seal.setOutboxHighWater("memories", 100), 100);
  assert.equal(seal.outboxHighWater("memories"), 100);
  assert.equal(seal.idInRange("memories", 101), true, "hw + 1");
  assert.equal(seal.idInRange("memories", 1100), true, "the +1000 step is inclusive");
  assert.equal(seal.idInRange("memories", 1101), false, "past the relative bound");
  assert.equal(seal.idInRange("memories", 0), false);
  assert.equal(seal.idInRange("memories", -5), false);
  assert.equal(seal.idInRange("memories", 1.5), false);
  assert.equal(seal.idInRange("memories", Number.MAX_SAFE_INTEGER), false);
  assert.equal(seal.idInRange("memories", "101"), false, "a numeric string is not an id");

  assert.equal(seal.setOutboxHighWater("memories", 50), 100, "a lower value never lowers hw");
  assert.equal(seal.setOutboxHighWater("memories", 2 ** 40 + 5), 2 ** 40, "capped at S28's absolute bound");
  assert.equal(seal.idInRange("memories", 2 ** 40), true, "the absolute cap itself is in range");
  assert.equal(seal.idInRange("memories", 2 ** 40 + 1), false, "and nothing above it is");
  assert.throws(() => seal.setOutboxHighWater("memories", -1), TypeError);
  assert.throws(() => seal.setOutboxHighWater("not_a_table", 1), TypeError);
});

test("allocateId answers the next free id above hw, skips an occupied one, and never passes hw + 1000", () => {
  seal.setOutboxHighWater("research_notes", 500);
  assert.equal(seal.allocateId("research_notes"), 501, "normally hw + 1");
  assert.equal(seal.allocateId("research_notes", { after: 501 }), 502, "a UNIQUE retry asks for the next one");
  assert.equal(seal.allocateId("research_notes", { after: 1499 }), 1500, "the last legal slot");
  assert.throws(() => seal.allocateId("research_notes", { after: 1500 }), (e) => e.code === "SYNC_OUTBOX_ID_RANGE_EXHAUSTED");
  seal.setOutboxHighWater("research_notes", 2000);
  assert.equal(seal.allocateId("research_notes"), 2001, "a raised hw moves the window up");
  // B2: a slot a peer's synced row (or an older release) already fills is not handed out.
  assert.equal(seal.allocateId("research_notes", { occupied: [2001, 2002] }), 2003, "an occupied slot is skipped");
  assert.equal(seal.allocateId("research_notes", { occupied: new Set([2001]) }), 2002, "a Set works too");
  assert.throws(() => seal.allocateId("research_notes", {
    occupied: Array.from({ length: 1000 }, (_, i) => 2001 + i),
  }), (e) => e.code === "SYNC_OUTBOX_ID_RANGE_EXHAUSTED", "the whole window taken is still a refusal");
});

// ─── the advance is for INSERTS only (I2) ─────────────────────────────────

test("an UPDATE or a DELETE of a far-ahead id never moves the high-water mark; an INSERT does (I2)", async () => {
  // `shared_items` is untouched by the rest of this file, so its mark starts wherever this test puts it.
  seal.setOutboxHighWater("shared_items", 500);
  const farAhead = 1400; // inside (hw, hw + 1000], so `idInRange` holds — the mark is the only question
  assert.equal(seal.idInRange("shared_items", farAhead), true);

  await seal.insertSealed(db, { table: "shared_items", op: "update", row: { id: farAhead, title: "edited" }, author: "owner" });
  assert.equal(seal.outboxHighWater("shared_items"), 500, "an update inserts nothing, so it moves nothing");

  await seal.insertSealed(db, { table: "shared_items", op: "delete", row: { id: farAhead }, author: "owner" });
  assert.equal(seal.outboxHighWater("shared_items"), 500, "nor does a delete");

  await seal.insertSealed(db, { table: "shared_items", op: "insert", row: { id: farAhead, title: "real" }, author: "owner" });
  assert.equal(seal.outboxHighWater("shared_items"), farAhead, "an insert at that id does move it");
});

// ─── the deploy-window snapshot's shape (a damaged record is a HOLD) ───────

test("a window_set of the wrong shape reads as DAMAGE, never as an empty snapshot", () => {
  const ledgerPath = seal.syncOutboxLedgerPath();
  const before = readFileSync(ledgerPath, "utf8");
  const restored = () => writeFileSync(ledgerPath, before, { mode: 0o600 });
  const digest = "a".repeat(64);
  try {
    for (const [label, windowSet] of [
      ["an array", [{ id: "1", digest }]],
      ["a non-hex digest", { 1: "zz" }],
      ["a non-decimal id", { "0x10": digest }],
      ["a non-string digest", { 1: 7 }],
      ["too many entries", Object.fromEntries(Array.from({ length: 5001 }, (_, i) => [String(i + 1), digest]))],
      ["a string", "nope"],
    ]) {
      writeFileSync(ledgerPath, JSON.stringify({ v: 1, next: 1, entries: {}, hw: { memories: 5 }, window_set: windowSet }), { mode: 0o600 });
      assert.equal(seal.readSyncOutboxLedger().corrupt, true, `${label} is damaged`);
      assert.equal(seal.outboxLedgerState().ok, false, `${label}: the drain holds`);
      assert.equal(seal.readOutboxWindowSet().ok, false, `${label}: so does the review`);
    }
    // The shape this module writes is fine, and reads back verbatim.
    writeFileSync(ledgerPath, JSON.stringify({ v: 1, next: 1, entries: {}, hw: { memories: 5 }, window_set: { 7: digest } }), { mode: 0o600 });
    assert.equal(seal.readSyncOutboxLedger().corrupt, false);
    assert.deepEqual(seal.readOutboxWindowSet(), { ok: true, windowSet: { 7: digest } });
    assert.deepEqual(seal.readSyncOutboxLedger().window_set, { 7: digest });
  } finally {
    restored();
  }
});

// ─── the era (the missing-file rule's other half) ─────────────────────────────

test("the era record: absent by default, 'converted' is final, and a missing ledger is then restored, never started over", () => {
  assert.deepEqual(seal.readOutboxEraState().state, "absent");
  const eraPath = seal.syncOutboxEraPath();
  assert.equal(seal.writeOutboxEraState("converted", { reason: "host-ledger test" }), true);
  assert.equal(seal.readOutboxEraState().state, "converted");
  assert.equal(statSync(eraPath).mode & 0o777, 0o600, "the era record is 0600, like every host record");
  assert.equal(seal.writeOutboxEraState("pre-era"), false, "converted is final");
  assert.equal(seal.readOutboxEraState().state, "converted");

  const ledgerPath = seal.syncOutboxLedgerPath();
  renameSync(ledgerPath, `${ledgerPath}.aside`);
  try {
    assert.throws(() => seal.setOutboxHighWater("memories", 5), (e) => e.code === "SYNC_OUTBOX_LEDGER_MISSING");
    assert.equal(existsSync(ledgerPath), false, "nothing started the ledger over after the era");
  } finally {
    renameSync(`${ledgerPath}.aside`, ledgerPath);
  }
});