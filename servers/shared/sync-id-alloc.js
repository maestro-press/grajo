/**
 * EXPLICIT IDS for the five integer-id tables (F1 §2.4, N1): the HOST writer's allocator, reached
 * through the import-free seam `servers/shared/sync-outbox-seam.js`.
 *
 * WHY. `memories`, `research_notes`, `shared_items`, `relay_config` and `glasses_note_sessions` carry
 * an integer id into a peer's INSERT, and `sqlite_sequence` is bot-writable (crow.db is bound
 * read-write into every contained bot). So a host writer must never take its id from AUTOINCREMENT:
 * it asks the host ledger for the next id above that table's high-water mark (`allocateId`, the next
 * slot in `(hw, hw + 1000]`) and INSERTs with it. A bot that raises `sqlite_sequence` to 2^62 then
 * only moves ITS OWN later autoincrement ids out of range; the owner's writes continue at hw + 1.
 *
 * WHAT THIS MODULE ADDS. `allocateId` answers the next slot ABOVE the mark; a slot can still be
 * taken, though — by a row a paired PEER sent (an inbound apply writes the peer's id and never moves
 * this mark), by a row that predates the mark, or by a request that allocated the slot and has not
 * inserted yet — and two writers can pick the same slot in the same instant. So `withAllocatedId`:
 *   1. reads the ids already OCCUPIED in the window `(hw, hw + 1000]` and hands them to `allocateId`,
 *      which then names the first slot that is really free;
 *   2. retries the adjacent slot on a UNIQUE conflict — exactly the rule §2.4 states ("on a UNIQUE
 *      conflict it retries the next id, then gives up past hw + 1000"); and
 *   3. ADVANCES the mark to the id it wrote on EVERY successful insert — live (`emitChange`, which
 *      writes no outbox row, so nothing else would ever move the mark) or queued. Without this the
 *      live path handed out `hw + 1` forever: eight retries later every `crow_store_memory` threw
 *      `UNIQUE constraint failed: memories.id`.
 *
 * NO SEAL INSTALLED → AUTOINCREMENT, unchanged. That is a process with no derived key: a contained
 * bot's stdio child. It cannot write a sealed outbox row at all, so there is no id window to respect;
 * the bot's own ids are judged at the door instead (PR2).
 *
 * FAIL CLOSED when the seal IS installed but the ledger has no high-water mark for the table: the
 * boot converter seeds it after the S28 sequence check, and while it is unset no host id can be
 * proven in range, so the write is refused (`SYNC_OUTBOX_HW_UNSET`) rather than guessing from
 * `sqlite_sequence` — the very value a bot controls.
 */
import { advanceHighWaterSealed, allocateIdSealed, outboxHighWaterSealed, syncOutboxSealInstalled } from "./sync-outbox-seam.js";

/** How many adjacent slots one write may try before it gives up (well inside the 1000-id window). */
export const ID_ALLOC_ATTEMPTS = 8;

/**
 * The ids already OCCUPIED in this table's window `(hw, hw + 1000]`, or null when it cannot be read
 * (no db, no mark, an unreadable table). Passing them to `allocateId` is what keeps a local write
 * working after a peer's synced rows filled the slots right above the mark: those rows never moved
 * this instance's high-water mark, so `hw + 1` is not necessarily free.
 */
async function occupiedInWindow(db, table) {
  const hw = outboxHighWaterSealed(table);
  if (!db || typeof db.execute !== "function" || !Number.isSafeInteger(hw)) return null;
  try {
    const { rows } = await db.execute({
      sql: `SELECT id FROM ${table} WHERE id > ? AND id <= ? ORDER BY id ASC LIMIT 1000`,
      args: [hw, hw + 1000],
    });
    return (rows || []).map((r) => Number(r.id));
  } catch {
    // Not a reason to invent an id: fall back to the mark alone and let the UNIQUE retry sort out a
    // collision.
    return null;
  }
}

/** A UNIQUE/PRIMARY KEY conflict — the only failure that means "someone else has this id". */
export function isUniqueConflict(err) {
  const text = `${err?.code ?? ""} ${err?.message ?? ""}`;
  return /UNIQUE constraint failed|SQLITE_CONSTRAINT_PRIMARYKEY|SQLITE_CONSTRAINT_UNIQUE/i.test(text);
}

/**
 * Run `insert` with an id the host ledger allocated, retrying the next slot on a UNIQUE conflict.
 *
 * @param {string} table one of the five integer-id tables
 * @param {(id: number|null) => Promise<any>} insert called with the id to use; `null` means "let
 *   SQLite assign it" (no seal in this process). It must perform the INSERT itself — the caller
 *   keeps its own column list, batch shape and result handling.
 * @param {{attempts?: number, db?: object}} [opts] `db` lets the allocator skip ids already occupied
 *   in the table (a peer's synced rows, a row that predates the mark).
 * @returns {Promise<any>} whatever `insert` returned for the attempt that succeeded
 */
export async function withAllocatedId(table, insert, { attempts = ID_ALLOC_ATTEMPTS, db = null } = {}) {
  if (typeof insert !== "function") throw new TypeError("withAllocatedId needs an insert(id) function");
  if (!syncOutboxSealInstalled()) return insert(null);

  const occupied = await occupiedInWindow(db, table);
  let after;
  let lastErr = null;
  for (let i = 0; i < attempts; i += 1) {
    const opts = after === undefined ? {} : { after };
    if (occupied && occupied.length > 0) opts.occupied = occupied;
    const id = allocateIdSealed(table, opts);
    try {
      const result = await insert(id);
      // §2.4's ADVANCE, for a host insert that bypasses the seal (the live path writes no outbox row).
      advanceHighWaterSealed(table, id);
      return result;
    } catch (err) {
      if (!isUniqueConflict(err)) throw err;
      lastErr = err;
      after = id;
      if (occupied) occupied.push(id);
    }
  }
  // Every adjacent slot is taken: give up loudly rather than falling back to AUTOINCREMENT (which is
  // the value a bot can move). The owner can raise the mark (`sync-outbox-review --raise-hw`).
  throw lastErr;
}