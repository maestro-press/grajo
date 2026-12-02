/**
 * The bundle's own crow.db table (spec §5.6, the ramble pattern: CREATE IF NOT EXISTS, no SCHEMA_GENERATION bump).
 * `verified` (R-LIVE): a live claim-ack is never proof; a change counts as applied only after the postcondition
 * held on the SAVED file.
 */
export async function initWorkspaceTables(db) {
  await db.executeMultiple(`
CREATE TABLE IF NOT EXISTS workspace_pending_changes (
  id TEXT PRIMARY KEY, file_id INTEGER NOT NULL, path TEXT NOT NULL, seq INTEGER NOT NULL, doc_key TEXT,
  tool TEXT NOT NULL, args_json TEXT NOT NULL, precondition_json TEXT, state TEXT NOT NULL DEFAULT 'pending',
  lease_until INTEGER, lease_owner TEXT, claim_count INTEGER NOT NULL DEFAULT 0, result_json TEXT, version_id TEXT,
  inverse_json TEXT, open_by_json TEXT, requested_by TEXT, verified INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  actor_json TEXT, seal TEXT, state_seal TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_wpc_file_seq ON workspace_pending_changes(file_id, seq);
CREATE INDEX IF NOT EXISTS ix_wpc_state ON workspace_pending_changes(state);
CREATE INDEX IF NOT EXISTS ix_wpc_key ON workspace_pending_changes(doc_key);`);
  // actor_json (who queued the change, for comment authors at close time) on tables created before it. Every process
  // runs this, so two can both see it missing: the loser's "duplicate column name" is success.
  const cols = (await db.execute("PRAGMA table_info(workspace_pending_changes)")).rows.map((r) => r.name);
  if (!cols.includes("actor_json")) {
    try { await db.execute("ALTER TABLE workspace_pending_changes ADD COLUMN actor_json TEXT"); }
    catch (e) { if (!/duplicate column name/i.test(String(e?.message))) throw e; }
  }
  // `seal` (the queue stopgap): an HMAC over the columns the applier trusts — plus, since ROUND 4, the row's AGE
  // (`created_at`) and the other two columns the INSERT writes (`requested_by`, `open_by_json`) — made with
  // <CROW_HOME>/secrets/
  // workspace-queue.key by a process that can read it (never a bot: a contained bot's sandbox is never bound the secrets
  // directory). A row queued before this column existed (or by a bot, or one rewritten in bot-writable crow.db) has no
  // valid seal and is NEVER applied (queue/apply.js). Same ALTER race rules.
  if (!cols.includes("seal")) {
    try { await db.execute("ALTER TABLE workspace_pending_changes ADD COLUMN seal TEXT"); }
    catch (e) { if (!/duplicate column name/i.test(String(e?.message))) throw e; }
  }
  // `state_seal` (the queue stopgap's ROUND 3 state seal): an HMAC over `state`, `version_id`, `inverse_json`,
  // `result_json` — and, since ROUND 4, `claim_count`, `verified`, the lease columns and `open_by_json` — plus the row's
  // enqueue seal, written by the key holder on EVERY post-enqueue write (queue/store.js `cas`/`sealColumns`/
  // `markVerified`) AND, since ROUND 6, at ENQUEUE itself. The stored value is `<generation>:<hmac>`, where the
  // generation is the row's counter in the gateway-held record (queue/generations.js, outside bot-writable crow.db) that
  // every key-holder transition takes as PART of its row UPDATE (queue/generations.js `withGenerationBump`, ROUND 7: the
  // counter commits only when that UPDATE changed a row, so a lost CAS spends nothing). Every gate judges it through
  // queue/seal.js `verifyRow` before
  // reading a sealed column, so a value a bot planted there is never laundered into a freshly sealed owner change, and a
  // row rolled back to an earlier validly sealed state is refused (its generation is behind the record). A row with NO
  // state seal is refused: there is no "exactly as enqueued" branch any more. Same ALTER race rules.
  if (!cols.includes("state_seal")) {
    try { await db.execute("ALTER TABLE workspace_pending_changes ADD COLUMN state_seal TEXT"); }
    catch (e) { if (!/duplicate column name/i.test(String(e?.message))) throw e; }
  }
  // Comment loop (Phase 1, shadow mode): watch row, editor sessions, per-file scan state, and the event log.
  // Times are epoch ms except mtime (epoch s, as dav.js returns it). Never stores full comment text.
  await db.executeMultiple(`
CREATE TABLE IF NOT EXISTS workspace_comment_watch (
  id INTEGER PRIMARY KEY CHECK(id=1), mode TEXT NOT NULL DEFAULT 'off', watch_since INTEGER, lease_owner TEXT,
  lease_until INTEGER, blocked_reason TEXT, provider_ok_json TEXT
);
CREATE TABLE IF NOT EXISTS workspace_editor_sessions (
  doc_key TEXT PRIMARY KEY, file_id INTEGER NOT NULL, uids_json TEXT NOT NULL, first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_wes_file ON workspace_editor_sessions(file_id);
CREATE TABLE IF NOT EXISTS workspace_comment_state (
  file_id INTEGER PRIMARY KEY, etag TEXT, mtime INTEGER, threads_json TEXT NOT NULL DEFAULT '[]', own_put_etag TEXT,
  first_seen_at INTEGER NOT NULL, scanned_at INTEGER, skip_reason TEXT
);
CREATE TABLE IF NOT EXISTS workspace_comment_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, file_id INTEGER, kind TEXT NOT NULL, detail_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_wce_kind_at ON workspace_comment_events(kind, at);`);
}
