/**
 * Crow Tax — a return is marked filed, frozen, and reopened only on purpose.
 *
 * The status a return carries is the person's own statement about it: once they have sent
 * it, nothing about it may change behind their back. `saveReturn` in server.js refuses a
 * filed return, and the tools that write a return go through it; `crow_tax_generate_pdfs`
 * asks here as well, because it writes forms of its own.
 *
 * Marking is a row change plus one line in `tax_filing_log`, in one transaction: when it
 * was marked filed and when it was reopened, with no name, no amount and no detail — a log
 * that answered "what is in this return" would be a second copy of the return.
 *
 * The status is sealed as well: every write that sets it sets `status_mac`, the key's HMAC over
 * the return's own id, the status, the household it belongs to and the version of the pair
 * (`at-rest.js`), so a status edited by hand is caught when it is read instead of unfreezing a
 * return the person already sent. The version only counts up, and the protection record holds
 * the highest one this instance has written, so a copy of an earlier filed (or drafted) pair
 * cannot be put back either. The pair is written under a compare-and-swap on the version it was
 * read at, and the record's anchor follows only once the write has landed: a write that loses a
 * race writes nothing at all, instead of leaving the anchor ahead of the row.
 *
 * The columns (`filed_at`, `extension_filed`, `status_mac`, `status_v`) are added to a database
 * that predates them, so an install that has been open since before this release needs nothing
 * else. `tax_documents.doc_mac` — the seal over a document's own status, owner and type — is
 * made in the same place.
 */

import {
  nextReturnStatusVersion, readVerifiedReturn, recordReturnStatusVersion, requireStatusWrite,
  returnStatusMac, returnStatusVersionOf,
} from "./at-rest.js";

/** What every tool that would write a filed return answers, word for word. */
export const FILED_MESSAGE = "This return is marked filed and cannot be changed. Nothing was saved.";

/** Reopening a return the person already sent takes a second, explicit yes. */
const NEEDS_CONFIRM_MESSAGE =
  "Undoing 'filed' reopens a return you already sent. Call again with confirm: true to proceed.";

/**
 * The filed-return columns and the log table, made if they are not there yet. Idempotent:
 * a column that is already there is left alone, and the table is created only when missing.
 * Never fatal on its own — a caller decides what to say.
 */
export async function ensureFilingSchema(db) {
  for (const sql of [
    "ALTER TABLE tax_returns ADD COLUMN filed_at TEXT",
    "ALTER TABLE tax_returns ADD COLUMN extension_filed INTEGER",
    "ALTER TABLE tax_returns ADD COLUMN status_mac TEXT",
    "ALTER TABLE tax_returns ADD COLUMN status_v INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE tax_documents ADD COLUMN doc_mac TEXT",
  ]) {
    try {
      await db.execute({ sql, args: [] });
    } catch (err) {
      const message = String(err?.message ?? "");
      // The column is there already, or the return table is not: either way nothing to do.
      if (/duplicate column name/i.test(message) || /no such table/i.test(message)) continue;
      throw err;
    }
  }
  await db.execute({
    sql: `CREATE TABLE IF NOT EXISTS tax_filing_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts TEXT NOT NULL,
      return_id TEXT NOT NULL,
      action TEXT NOT NULL
    )`,
    args: [],
  });
}

function cleanId(returnId) {
  return String(returnId ?? "").trim();
}

function stampOf(now) {
  const moment = now instanceof Date ? now : new Date(now);
  return Number.isNaN(moment.getTime()) ? new Date().toISOString() : moment.toISOString();
}

/**
 * Mark one return filed: the moment is recorded, and an extension flag when the person
 * says one was filed. A return that is not there, that was purged, or that is already
 * marked filed is refused in plain words, and nothing is written.
 *
 * `keyring` is what seals the new status. A caller with no keyring in hand writes no seal,
 * which the next ledger setup fills in for a return that is not filed.
 *
 * The status it reads first comes from the row's own seal (`readVerifiedReturn`): a return
 * whose status or household was changed by hand is refused here rather than marked filed (or
 * read as not purged) off a column nothing checked.
 *
 * A write that loses a race with another save of the same return is refused in plain words
 * (`STATUS_CONFLICT_MESSAGE`) and nothing is written: the pair is a compare-and-swap on the
 * version read here, and the moment and the log line follow only a write that landed.
 */
export async function markFiled(db, { returnId, extensionFiled = false, now = new Date(), keyring = null } = {}) {
  const id = cleanId(returnId);
  if (id === "") {
    return { ok: false, message: "No return was named, so nothing was marked filed." };
  }
  await ensureFilingSchema(db);

  const verified = await readVerifiedReturn(db, keyring, id);
  if (!verified) {
    return { ok: false, message: `Return ${id} was not found, so it cannot be marked filed.` };
  }
  const status = verified.status;
  if (status === "purged") {
    return { ok: false, message: `Return ${id} was purged, so it cannot be marked filed.` };
  }
  if (status === "filed") {
    return { ok: false, message: `Return ${id} is already marked filed. Nothing was changed.` };
  }

  const filedAt = stampOf(now);
  const household = verified.householdId;
  const previousVersion = returnStatusVersionOf(verified.row);
  const version = keyring ? nextReturnStatusVersion(keyring, id, previousVersion) : previousVersion;
  // The log line is written only beside the filed pair this call wrote: the EXISTS pins the same
  // id and version the UPDATE above had to land on.
  const written = await db.batch([
    {
      sql: `UPDATE tax_returns
               SET status = 'filed', status_mac = ?, status_v = ?, filed_at = ?, extension_filed = ?, updated_at = datetime('now')
             WHERE id = ? AND status_v = ?`,
      args: [keyring ? returnStatusMac(keyring, id, "filed", household, version) : null, version, filedAt, extensionFiled ? 1 : 0, id, previousVersion],
    },
    {
      sql: "INSERT INTO tax_filing_log (ts, return_id, action) SELECT ?, ?, 'mark_filed' WHERE EXISTS (SELECT 1 FROM tax_returns WHERE id = ? AND status = 'filed' AND status_v = ?)",
      args: [filedAt, id, id, version],
    },
  ]);
  requireStatusWrite(written?.[0]);
  if (keyring) recordReturnStatusVersion(keyring, id, version);
  return { ok: true, filedAt, extensionFiled: extensionFiled === true };
}

/**
 * Reopen a return that was marked filed. The status goes back to what the stored columns
 * can support: a return with a saved result is `calculated` again, one without is `draft`.
 * Without `confirm: true` nothing is touched, and the answer asks for it. The status it
 * reopens is the one the row's own seal holds, so a status or household changed by hand is
 * refused here instead of reopening (or holding) a return on a column nothing checked.
 */
export async function undoMarkFiled(db, { returnId, confirm, now = new Date(), keyring = null } = {}) {
  const id = cleanId(returnId);
  if (confirm !== true) {
    return { ok: false, needsConfirm: true, message: NEEDS_CONFIRM_MESSAGE };
  }
  if (id === "") {
    return { ok: false, message: "No return was named, so nothing was reopened." };
  }
  await ensureFilingSchema(db);

  const verified = await readVerifiedReturn(db, keyring, id, ["result"]);
  if (!verified) {
    return { ok: false, message: `Return ${id} was not found, so nothing was reopened.` };
  }
  if (verified.status !== "filed") {
    return { ok: false, message: `Return ${id} is not marked filed, so nothing was reopened.` };
  }

  const storedResult = verified.row.result;
  const hasResult = storedResult !== null && storedResult !== undefined && storedResult !== "";
  const status = hasResult ? "calculated" : "draft";
  const reopenedAt = stampOf(now);
  const household = verified.householdId;
  const previousVersion = returnStatusVersionOf(verified.row);
  const version = keyring ? nextReturnStatusVersion(keyring, id, previousVersion) : previousVersion;
  const written = await db.batch([
    {
      sql: `UPDATE tax_returns
               SET status = ?, status_mac = ?, status_v = ?, filed_at = NULL, updated_at = datetime('now')
             WHERE id = ? AND status_v = ?`,
      args: [status, keyring ? returnStatusMac(keyring, id, status, household, version) : null, version, id, previousVersion],
    },
    {
      sql: "INSERT INTO tax_filing_log (ts, return_id, action) SELECT ?, ?, 'undo_mark_filed' WHERE EXISTS (SELECT 1 FROM tax_returns WHERE id = ? AND status = ? AND status_v = ?)",
      args: [reopenedAt, id, id, status, version],
    },
  ]);
  requireStatusWrite(written?.[0]);
  if (keyring) recordReturnStatusVersion(keyring, id, version);
  return { ok: true, status, reopenedAt };
}

/**
 * The log of one return, oldest first: when it was marked filed and when it was reopened.
 * Each row is the moment, the return id and the action — nothing about the person.
 */
export async function readFilingLog(db, returnId) {
  const id = cleanId(returnId);
  if (id === "") return [];
  await ensureFilingSchema(db);
  const rows = (await db.execute({
    sql: "SELECT ts, return_id, action FROM tax_filing_log WHERE return_id = ? ORDER BY ts, id",
    args: [id],
  })).rows;
  return rows.map((row) => ({
    ts: String(row.ts),
    return_id: String(row.return_id),
    action: String(row.action),
  }));
}