/**
 * The memory server's own insert, update and delete writes, shared by the
 * crow_store_memory / crow_update_memory tools and by gateway code that files
 * a memory itself (the session summary job, servers/gateway/perch/
 * session-summary.js). One path, so every writer gets the same sync emit.
 *
 * project_uuid: put in the row (and on the wire) ONLY when it is non-null.
 * A peer that has not run migration 0020 has no such column, and the generic
 * apply path fails on a key the local table lacks. The outbound transform also
 * drops a null project_uuid; this keeps the local INSERT working on an
 * un-migrated store as well.
 *
 * EXPLICIT IDS (F1 §2.4, N1). With the sync outbox seal installed in this process — the owner's own
 * memory server holds the derived key — `insertMemory` takes its id from the host ledger's allocator
 * (`withAllocatedId` → `allocateId("memories")`), never from `sqlite_sequence`, which a contained bot
 * can write. Without a seal (a bot's stdio child) the INSERT keeps AUTOINCREMENT: that process cannot
 * seal an outbox row at all, so there is no id window to respect.
 */
import { emitOrQueue } from "../shared/sync-emit.js";
import { withAllocatedId } from "../shared/sync-id-alloc.js";

const orNull = (v) => (v === undefined ? null : v);
const hasUuid = (v) => typeof v === "string" && v.length > 0;

/**
 * INSERT one memory and emit its sync entry (non-blocking).
 * @param {object} db  a createDbClient() client
 * @param {{content:string, category:string, context?:string|null, tags?:string|null, source?:string|null,
 *   importance:number, instance_id?:string|null, project_id?:number|null, project_uuid?:string|null}} f
 * @param {{syncManager?:object|null, onStored?:(id:number, content:string)=>void,
 *   author?:string|null}} [opts] `author` is LOCAL attribution only (outbox column and host
 *   ledger), e.g. `grant:<id>`; it never enters the wire row.
 * @returns {Promise<number>} the new memory id
 */
export async function insertMemory(db, f, { syncManager = null, onStored = null, author = null } = {}) {
  const row = {
    content: f.content,
    category: f.category,
    context: orNull(f.context),
    tags: orNull(f.tags),
    source: orNull(f.source),
    importance: f.importance,
    instance_id: orNull(f.instance_id),
    project_id: orNull(f.project_id),
  };
  if (hasUuid(f.project_uuid)) row.project_uuid = f.project_uuid;
  const cols = Object.keys(row);
  const id = await withAllocatedId("memories", async (allocated) => {
    if (allocated === null) {
      const result = await db.execute({
        sql: `INSERT INTO memories (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`,
        args: cols.map((c) => row[c]),
      });
      return Number(result.lastInsertRowid);
    }
    await db.execute({
      sql: `INSERT INTO memories (id, ${cols.join(", ")}) VALUES (?, ${cols.map(() => "?").join(", ")})`,
      args: [allocated, ...cols.map((c) => row[c])],
    });
    return allocated;
  }, { db });
  if (onStored) { try { onStored(id, f.content); } catch { /* embedding is best effort */ } }
  emitOrQueue(syncManager, db, "memories", "insert", { id, ...row }, emitOpts(author)).catch(() => {});
  return id;
}

/** The local-only attribution `emitOrQueue` takes (never a wire field). */
function emitOpts(author) {
  return typeof author === "string" && author !== "" ? { author } : {};
}

/**
 * UPDATE the given fields of one memory and emit its sync entry. Fields left
 * undefined are not touched and not sent. `source` is the row's existing
 * source (the wire row carries it). Returns false when nothing was given.
 * @param {object} db
 * @param {number} id
 * @param {{content?:string, category?:string, tags?:string, importance?:number, context?:string,
 *   project_id?:number|null, project_uuid?:string|null}} f
 * @param {{syncManager?:object|null, source?:string|null, onContent?:(id:number, content:string)=>void,
 *   author?:string|null}} [opts]
 */
export async function updateMemory(db, id, f, { syncManager = null, source = null, onContent = null, author = null } = {}) {
  const fields = {};
  for (const k of ["content", "category", "tags", "importance", "context", "project_id"]) {
    if (f[k] !== undefined) fields[k] = f[k];
  }
  // A null project_uuid is written locally (the memory left its project) but
  // never sent: the wire row only ever carries a non-null uuid.
  const local = { ...fields };
  if (hasUuid(f.project_uuid)) { fields.project_uuid = f.project_uuid; local.project_uuid = f.project_uuid; }
  else if (f.project_uuid === null) local.project_uuid = null;
  const keys = Object.keys(local);
  if (keys.length === 0) return false;
  await db.execute({
    sql: `UPDATE memories SET ${keys.map((k) => `${k} = ?`).join(", ")}, updated_at = datetime('now') WHERE id = ?`,
    args: [...keys.map((k) => local[k]), id],
  });
  if (fields.content !== undefined && onContent) {
    try { onContent(id, fields.content); } catch { /* embedding is best effort */ }
  }
  emitOrQueue(syncManager, db, "memories", "update", { id, ...fields, source: source ?? null }, emitOpts(author)).catch(() => {});
  return true;
}

/**
 * DELETE one memory and emit its sync entry (the crow_delete_memory tool's
 * write, and the briefing's Forget). Returns false when there was no such row.
 * @param {object} db
 * @param {number} id
 * @param {{syncManager?:object|null, author?:string|null}} [opts]
 */
export async function deleteMemory(db, id, { syncManager = null, author = null } = {}) {
  const { rows } = await db.execute({ sql: "SELECT source FROM memories WHERE id = ?", args: [id] });
  if (!rows.length) return false;
  await db.execute({ sql: "DELETE FROM memories WHERE id = ?", args: [id] });
  emitOrQueue(syncManager, db, "memories", "delete", { id, source: rows[0].source ?? null }, emitOpts(author)).catch(() => {});
  return true;
}
