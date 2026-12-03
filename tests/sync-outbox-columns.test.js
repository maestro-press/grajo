/**
 * F1 §2.1: the `sync_outbox` columns the sealed outbox needs, added by MODULE DDL
 * (`ensureSyncTables`, servers/shared/sync-stamp.js) — never by init-db.js / SCHEMA_GENERATION.
 *
 * Two shapes, one outcome:
 *   - a fresh table is CREATEd with them (entry_uuid + its UNIQUE index, author, outbox_mac,
 *     outbox_generation, refused_at, refusal);
 *   - an OLD table (the seven-column shape every install has today) gains them with guarded
 *     `ALTER TABLE ADD COLUMN`s, twice in a row, keeping its rows.
 *
 * Own scratch data dir; better-sqlite3 handles are opened directly so nothing here can reach a real
 * Crow db.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { createDbClient } from "../servers/db.js";
import { ensureSyncTables } from "../servers/shared/sync-stamp.js";

const dir = mkdtempSync(join(tmpdir(), "sync-outbox-columns-"));
after(() => rmSync(dir, { recursive: true, force: true }));

let n = 0;
function dbPath(label) {
  n += 1;
  return join(dir, `${n}-${label}.db`);
}

/** The seven-column `sync_outbox` every install carries today (before F1). */
const LEGACY_DDL = `
  CREATE TABLE sync_outbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    table_name TEXT NOT NULL,
    op TEXT NOT NULL,
    row_json TEXT NOT NULL,
    lamport_ts INTEGER NOT NULL,
    delivered_json TEXT NOT NULL DEFAULT '{}',
    claimed_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`;

const ADDED = [
  ["entry_uuid", "TEXT"],
  ["author", "TEXT"],
  ["outbox_mac", "TEXT"],
  ["outbox_generation", "INTEGER"],
  ["refused_at", "TEXT"],
  ["refusal", "TEXT"],
];

function columns(path) {
  const c = new Database(path);
  try { return c.prepare("PRAGMA table_info(sync_outbox)").all(); } finally { c.close(); }
}
function indexes(path) {
  const c = new Database(path);
  try { return c.prepare("PRAGMA index_list(sync_outbox)").all(); } finally { c.close(); }
}
function run(path, sql, ...args) {
  const c = new Database(path);
  try { return c.prepare(sql).run(...args); } finally { c.close(); }
}
function all(path, sql, ...args) {
  const c = new Database(path);
  try { return c.prepare(sql).all(...args); } finally { c.close(); }
}

test("a fresh table is created with every sealed column and the unique entry_uuid index", async () => {
  const path = dbPath("fresh");
  const db = createDbClient(path);
  try { await ensureSyncTables(db); } finally { db.close(); }
  const cols = columns(path);
  for (const [name, type] of ADDED) {
    const col = cols.find((c) => c.name === name);
    assert.ok(col, `the fresh CREATE carries ${name}`);
    assert.equal(col.type, type, `${name} is ${type}`);
  }
  // The seven original columns are unchanged (same types; the two defaults survive).
  const byName = new Map(cols.map((c) => [c.name, c]));
  assert.equal(byName.get("row_json").notnull, 1);
  assert.equal(byName.get("delivered_json").dflt_value, "'{}'");
  assert.ok(/datetime\('now'\)/.test(byName.get("created_at").dflt_value));
  const idx = indexes(path).find((i) => i.name === "idx_sync_outbox_entry_uuid");
  assert.ok(idx, "idx_sync_outbox_entry_uuid exists");
  assert.equal(Number(idx.unique), 1, "and is UNIQUE");
});

test("an OLD seven-column table is upgraded in place: rows kept, columns added, second call a no-op", async () => {
  const path = dbPath("old");
  const c = new Database(path);
  c.exec(LEGACY_DDL);
  c.prepare("INSERT INTO sync_outbox (table_name, op, row_json, lamport_ts) VALUES (?,?,?,?)")
    .run("memories", "insert", '{"id":1}', 41);
  c.close();

  const db = createDbClient(path);
  try {
    await ensureSyncTables(db);
    await ensureSyncTables(db); // idempotent: no "duplicate column" throw, no second change
  } finally { db.close(); }

  const cols = columns(path);
  for (const [name] of ADDED) assert.ok(cols.find((c2) => c2.name === name), `added ${name}`);
  assert.ok(indexes(path).some((i) => i.name === "idx_sync_outbox_entry_uuid" && Number(i.unique) === 1));
  const rows = all(path, "SELECT * FROM sync_outbox");
  assert.equal(rows.length, 1, "the queued row survived");
  assert.equal(rows[0].lamport_ts, 41);
  assert.equal(rows[0].table_name, "memories");
  // A pre-F1 row is UNSEALED: no uuid, no MAC, no author, not refused.
  assert.equal(rows[0].entry_uuid, null);
  assert.equal(rows[0].outbox_mac, null);
  assert.equal(rows[0].author, null);
  assert.equal(rows[0].refused_at, null);
});

test("a PARTIALLY upgraded table gets only what it is missing", async () => {
  const path = dbPath("partial");
  const c = new Database(path);
  c.exec(LEGACY_DDL);
  c.exec("ALTER TABLE sync_outbox ADD COLUMN author TEXT");
  c.close();
  const db = createDbClient(path);
  try { await ensureSyncTables(db); } finally { db.close(); }
  const names = columns(path).map((c2) => c2.name);
  for (const [name] of ADDED) assert.ok(names.includes(name), name);
  assert.equal(names.filter((x) => x === "author").length, 1, "author is not added twice");
});

test("entry_uuid is UNIQUE for real values and free for NULL (pre-F1 rows)", async () => {
  const path = dbPath("unique");
  const db = createDbClient(path);
  try { await ensureSyncTables(db); } finally { db.close(); }
  run(path, "INSERT INTO sync_outbox (table_name, op, row_json, lamport_ts) VALUES ('memories','insert','{}',1)");
  run(path, "INSERT INTO sync_outbox (table_name, op, row_json, lamport_ts) VALUES ('memories','insert','{}',2)");
  assert.equal(all(path, "SELECT id FROM sync_outbox").length, 2, "two NULL uuids coexist");
  run(path, "INSERT INTO sync_outbox (table_name, op, row_json, lamport_ts, entry_uuid) VALUES ('memories','insert','{}',3,'u1')");
  assert.throws(
    () => run(path, "INSERT INTO sync_outbox (table_name, op, row_json, lamport_ts, entry_uuid) VALUES ('memories','insert','{}',4,'u1')"),
    /UNIQUE/i,
  );
});

test("sync_outbox stays MODULE DDL: init-db.js never creates it (no SCHEMA_GENERATION rail)", () => {
  const initDb = readFileSync(new URL("../scripts/init-db.js", import.meta.url), "utf8");
  assert.equal(/sync_outbox/i.test(initDb), false,
    "sync_outbox is module-owned (ensureSyncTables); putting it in init-db.js would mean a SCHEMA_GENERATION bump");
});