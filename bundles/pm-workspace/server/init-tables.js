/**
 * PM Workspace — table initialization.
 *
 * Idempotent (CREATE TABLE IF NOT EXISTS / CREATE INDEX IF NOT EXISTS
 * everywhere). Safe to re-run on every server start.
 */

/** Add a column only when it is missing (SQLite has no ADD COLUMN IF NOT EXISTS). Additive only. */
async function addColumnIfMissing(db, table, column, decl) {
  const present = async () => (await db.execute({ sql: `PRAGMA table_info(${table})`, args: [] })).rows.some((r) => r.name === column);
  if (await present()) return;
  try {
    await db.execute({ sql: `ALTER TABLE ${table} ADD COLUMN ${column} ${decl}`, args: [] });
  } catch (err) {
    // Two starts at once (the gateway's panel and the server child) can both see the column
    // missing; the second ALTER then fails. That is fine once the column is really there.
    if (/duplicate column name/i.test(String(err?.message)) && await present()) return;
    console.error(`[pm-workspace init] ${table}.${column}:`, err.message);
    throw err;
  }
}

async function initTable(db, label, sql) {
  try {
    await db.executeMultiple(sql);
  } catch (err) {
    console.error(`[pm-workspace init] ${label}:`, err.message);
    throw err;
  }
}

export async function initPmTables(db) {
  await initTable(db, "pm_notes", `
    CREATE TABLE IF NOT EXISTS pm_notes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT,
      kind TEXT CHECK(kind IN ('markdown','drawing')),
      content_md TEXT,
      strokes_json TEXT,
      image_path TEXT,
      ocr_text TEXT,
      ocr_status TEXT DEFAULT 'n/a',
      memory_id INTEGER,
      board_ref TEXT,
      tags TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_pm_notes_kind ON pm_notes(kind);
    CREATE INDEX IF NOT EXISTS idx_pm_notes_updated ON pm_notes(updated_at DESC);
  `);

  await initTable(db, "pm_notes FTS index", `
    CREATE VIRTUAL TABLE IF NOT EXISTS pm_notes_fts USING fts5(
      title, content_md, ocr_text, tags,
      content=pm_notes,
      content_rowid=id
    );
  `);

  await initTable(db, "pm_notes FTS triggers", `
    CREATE TRIGGER IF NOT EXISTS pm_notes_ai AFTER INSERT ON pm_notes BEGIN
      INSERT INTO pm_notes_fts(rowid, title, content_md, ocr_text, tags)
      VALUES (new.id, new.title, new.content_md, new.ocr_text, new.tags);
    END;

    CREATE TRIGGER IF NOT EXISTS pm_notes_ad AFTER DELETE ON pm_notes BEGIN
      INSERT INTO pm_notes_fts(pm_notes_fts, rowid, title, content_md, ocr_text, tags)
      VALUES ('delete', old.id, old.title, old.content_md, old.ocr_text, old.tags);
    END;

    CREATE TRIGGER IF NOT EXISTS pm_notes_au AFTER UPDATE ON pm_notes BEGIN
      INSERT INTO pm_notes_fts(pm_notes_fts, rowid, title, content_md, ocr_text, tags)
      VALUES ('delete', old.id, old.title, old.content_md, old.ocr_text, old.tags);
      INSERT INTO pm_notes_fts(rowid, title, content_md, ocr_text, tags)
      VALUES (new.id, new.title, new.content_md, new.ocr_text, new.tags);
    END;
  `);

  await initTable(db, "pm_digests", `
    CREATE TABLE IF NOT EXISTS pm_digests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      digest_date TEXT UNIQUE,
      html TEXT,
      summary TEXT,
      sources_json TEXT,
      sent_at TEXT,
      sent_via TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );
  `);

  // The send state of today's digest, reserved BEFORE the transport is handed the message:
  // 'sending' -> 'sent' | 'failed' (retried, bounded) | 'unknown' (the server may have it; never
  // resent). NULL is a row from before these columns (or a copy that did not send). send_code is a
  // fixed code from mailer.js, never a server's text. Added in place: an existing install keeps
  // every row it has.
  await addColumnIfMissing(db, "pm_digests", "send_status", "TEXT");
  await addColumnIfMissing(db, "pm_digests", "send_attempts", "INTEGER NOT NULL DEFAULT 0");
  await addColumnIfMissing(db, "pm_digests", "send_code", "TEXT");
  await addColumnIfMissing(db, "pm_digests", "reserved_at", "TEXT");

  // A bot's copy of this server never sends mail: crow_pm_digest_send there queues one of these,
  // and the owner's copy (the gateway-supervised one) picks it up. The row carries no subject,
  // body or address — nothing a bot writes reaches the message. requester_claimed is what the
  // bot's env said; nothing checks it. crow.db is writable by contained bots, so this table is
  // never trusted for a decision: the file ledger (send-ledger.js) decides every send.
  await initTable(db, "pm_send_requests", `
    CREATE TABLE IF NOT EXISTS pm_send_requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL DEFAULT 'digest',
      requested_at TEXT NOT NULL,
      requester_claimed TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      result_code TEXT,
      digest_date TEXT,
      handled_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_pm_send_requests_status ON pm_send_requests(status, id);
  `);

  await initTable(db, "pm_sync_state", `
    CREATE TABLE IF NOT EXISTS pm_sync_state (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source TEXT,
      board_id TEXT,
      item_id TEXT,
      local_kind TEXT,
      local_id INTEGER,
      content_hash TEXT,
      monday_updated_at TEXT,
      last_synced_at TEXT,
      UNIQUE(board_id, item_id)
    );

    CREATE INDEX IF NOT EXISTS idx_pm_sync_state_local ON pm_sync_state(local_kind, local_id);
  `);

  await initTable(db, "pm_planned_events", `
    CREATE TABLE IF NOT EXISTS pm_planned_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      uid TEXT UNIQUE,
      title TEXT NOT NULL,
      start_utc TEXT NOT NULL,
      end_utc TEXT NOT NULL,
      location TEXT,
      body TEXT,
      source TEXT,
      source_ref TEXT,
      status TEXT DEFAULT 'proposed'
        CHECK(status IN ('proposed','approved','rejected','exported','confirmed','cancelled')),
      decided_at TEXT,
      decided_via TEXT,
      exported_at TEXT,
      feed_file TEXT,
      confirmed_at TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_pm_planned_events_status ON pm_planned_events(status, start_utc);
  `);

  // Keep in sync with the identical DDL string in dispatch.js (DISPATCH_DDL).
  await initTable(db, "pm_bot_dispatches", `
    CREATE TABLE IF NOT EXISTS pm_bot_dispatches (
      dispatch_id INTEGER PRIMARY KEY AUTOINCREMENT,
      job_id TEXT NOT NULL UNIQUE,
      bot_id TEXT NOT NULL,
      duty TEXT NOT NULL,
      card_id INTEGER,
      model TEXT,
      verdict TEXT,
      scan_status TEXT,
      disposition TEXT,
      boundary_violation INTEGER NOT NULL DEFAULT 0,
      disposition_notes TEXT,
      dispatched_at TEXT NOT NULL DEFAULT (datetime('now')),
      disposition_at TEXT
    );
  `);

  await initTable(db, "pm_sync_log", `
    CREATE TABLE IF NOT EXISTS pm_sync_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_at TEXT DEFAULT (datetime('now')),
      direction TEXT,
      board_id TEXT,
      action TEXT,
      item_ref TEXT,
      detail TEXT,
      ok INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_pm_sync_log_run ON pm_sync_log(run_at DESC);
  `);
}
