/**
 * Pre-listen boot for the sealed sync outbox (F1 §2.7): the derived key, the sealed columns, the
 * ID high-water marks, and the era record.
 *
 * ORDER. `servers/gateway/index.js` runs this right after the token-mac key boot (which created or
 * loaded the master) and long before listen. Five steps, in this order:
 *
 *   1. derive `K_sync` and write `secrets/sync-outbox.key`, then INSTALL the seal in this process —
 *      from here every `emitOrQueue` queue write in the gateway queues a SEALED row, and no earlier
 *      caller can have written an unsealed one;
 *   2. `ensureSyncTables` (the module-owned `sync_outbox` DDL and its guarded sealed columns — no
 *      `SCHEMA_GENERATION` move);
 *   3. S28's `sqlite_sequence` CHECK and the `hw.<table>` SEED, per integer-id table (§2.4 N1):
 *      `sqlite_sequence.seq` and `MAX(id)` must both be ≤ 2^40, and only then does
 *      `hw = min(MAX(id), 2^40)`. A table that fails stays UNSET, which is fail closed: `allocateId`
 *      refuses (`SYNC_OUTBOX_HW_UNSET`), so every owner insert into that table is refused rather than
 *      guessed from a value a bot controls. One bell names the repair;
 *   4. every existing row WITHOUT a valid MAC is left exactly where it is: an unsealed row is HELD for
 *      owner review by definition (never sealed here, never purged). Prod outboxes are empty;
 *   5. `secrets/sync-outbox-era.json` = `converted`, written LAST — from that moment the drain acts
 *      (§2.5). Absent, unreadable or failed means HOLD everything, which is what a box that crashed
 *      mid-way must do.
 *
 * WHY IT MUST BE PRE-LISTEN. The host writers (`insertMemory`, the four other tables' insert sites)
 * take an EXPLICIT id from `allocateId`, which fails closed while a table's mark is unset — and the
 * gateway's own memory writes take the same seal. Doing this before listen means the first request,
 * and every owner stdio server that starts after it, finds the marks already there.
 *
 * IDEMPOTENT. A re-run never lowers a mark and never re-seeds a set one; it seeds only tables that are
 * still unset (a table added to the list, or one that failed its check before a repair). "converted"
 * is final.
 *
 * NEVER TAKES THE GATEWAY DOWN. A missing key, a failed check or an unwritable ledger logs one line
 * (and rings one bell where the operator must act) and returns; the fail-closed answers are the
 * drain's HOLD and the allocator's refusal.
 */
import { ensureSyncTables } from "../../shared/sync-stamp.js";
import {
  SYNC_ID_ABSOLUTE_MAX, SYNC_ID_TABLES, maybeInstallHostOutboxSeal, outboxHighWaterSealed,
  setOutboxHighWaterSealed, syncOutboxSealInstalled,
} from "../../shared/sync-outbox-seam.js";
import { syncOutboxKeyAtBoot } from "./sync-outbox-key.js";
import { readOutboxEraState, writeOutboxEraState } from "../../shared/sync-outbox-seal.js";
import { createNotification } from "../../shared/notifications.js";
import { ringSyncOutboxBells, ringSyncOutboxSequenceBell } from "../../shared/sync-outbox-bells.js";

/** A table's `sqlite_sequence.seq`, or 0 when the table has never taken an autoincrement id. */
async function sequenceOf(db, table) {
  const { rows } = await db.execute({ sql: "SELECT seq FROM sqlite_sequence WHERE name = ?", args: [table] });
  const seq = Number(rows?.[0]?.seq ?? 0);
  return Number.isFinite(seq) ? seq : 0;
}

/** A table's `MAX(id)`, or 0 when it is empty. */
async function maxIdOf(db, table) {
  const { rows } = await db.execute(`SELECT COALESCE(MAX(id), 0) AS m FROM ${table}`);
  const max = Number(rows?.[0]?.m ?? 0);
  return Number.isFinite(max) ? max : 0;
}

/**
 * Run the boot.
 *
 * @param {{db: object, notify?: Function, lang?: string, log?: Function, warn?: Function,
 *          crowHome?: string}} o `db` is the gateway's crow.db client; `notify` and `log`/`warn` are
 *   test seams. `crowHome` overrides the Crow home the key, ledger and era live in.
 * @returns {Promise<{state: string, seeded?: Record<string, number>, sequenceFailed?: string[],
 *   heldRows?: number, reason?: string}>} never throws for an expected failure.
 */
export async function runSyncOutboxMacBoot({
  db, notify = createNotification, lang = null, log = console.log, warn = console.warn, crowHome = null,
} = {}) {
  if (!db) throw new TypeError("runSyncOutboxMacBoot needs a crow.db client");
  const opts = crowHome ? { crowHome } : {};

  // ── 1. the derived key, and the seal in this process ───────────────────
  const key = syncOutboxKeyAtBoot({ ...opts, log, warn });
  if (!key.ok) {
    warn("[sync-outbox] no derived key, so this gateway seals nothing; queued writes stay local until it can be derived");
  }
  try {
    if (!syncOutboxSealInstalled() && !(await maybeInstallHostOutboxSeal(opts))) {
      warn("[sync-outbox] this gateway cannot seal a queued sync change; queued writes stay local until the derived key is in place");
    }
  } catch (err) {
    warn(`[sync-outbox] the seal did not install (${err?.message || err})`);
  }

  // ── 2. the tables ──────────────────────────────────────────────────────
  try {
    await ensureSyncTables(db);
  } catch (err) {
    warn(`[sync-outbox] the sync tables could not be created (${err?.message || err}); nothing is sealed`);
    return { state: "failed", reason: "tables" };
  }

  // ── 3. the sequence check, then the seed (per table) ───────────────────
  const seeded = {};
  const sequenceFailed = [];
  for (const table of SYNC_ID_TABLES) {
    const existing = outboxHighWaterSealed(table, opts);
    if (existing !== null) { seeded[table] = existing; continue; }
    let seq;
    let max;
    try {
      seq = await sequenceOf(db, table);
      max = await maxIdOf(db, table);
    } catch (err) {
      // A table we cannot read is a table we cannot judge: leave its mark unset (fail closed).
      sequenceFailed.push(table);
      warn(`[sync-outbox] ${table}: the id sequence could not be read (${err?.message || err}); its new items are refused`);
      continue;
    }
    if (!Number.isSafeInteger(seq) || !Number.isSafeInteger(max)
      || seq > SYNC_ID_ABSOLUTE_MAX || max > SYNC_ID_ABSOLUTE_MAX) {
      sequenceFailed.push(table);
      warn(`[sync-outbox] ${table}: the id sequence asks for an item number above the safe range, so no high-water mark was set; new items of that kind are refused until it is repaired`);
      continue;
    }
    try {
      seeded[table] = setOutboxHighWaterSealed(table, Math.min(max, SYNC_ID_ABSOLUTE_MAX), opts);
    } catch (err) {
      sequenceFailed.push(table);
      warn(`[sync-outbox] ${table}: the high-water mark could not be written (${err?.message || err})`);
    }
  }

  // ── 4. unsealed rows stay put (held by definition) ─────────────────────
  let heldRows = 0;
  let heldIds = [];
  try {
    const { rows } = await db.execute({
      sql: "SELECT id FROM sync_outbox WHERE outbox_mac IS NULL AND refused_at IS NULL ORDER BY id ASC LIMIT 5000",
    });
    heldIds = (rows || []).map((r) => String(r.id));
    const counted = await db.execute("SELECT COUNT(*) AS n FROM sync_outbox WHERE outbox_mac IS NULL AND refused_at IS NULL");
    heldRows = Number(counted.rows?.[0]?.n ?? heldIds.length);
  } catch {
    heldRows = 0;
  }

  // ── 5. the era, LAST ───────────────────────────────────────────────────
  const already = readOutboxEraState(opts).state === "converted";
  if (!already) {
    try {
      writeOutboxEraState("converted", {}, opts);
    } catch (err) {
      warn(`[sync-outbox] the era record could not be written (${err?.message || err}); sync stays on HOLD`);
      return { state: "held", reason: "era", seeded, sequenceFailed, heldRows };
    }
  }

  const seededNames = Object.keys(seeded);
  log(
    `[sync-outbox] era converted; ${seededNames.length} id high-water mark(s) in place` +
      (sequenceFailed.length ? `, ${sequenceFailed.length} table(s) failed the id check: ${sequenceFailed.join(", ")}` : "") +
      (heldRows ? `, ${heldRows} unsealed change(s) held for review` : ""),
  );

  // ── the bells (deduped per day, so a reboot does not nag) ──────────────
  try {
    if (heldIds.length > 0) await ringSyncOutboxBells(db, { held: heldIds, notify, lang });
    if (sequenceFailed.length > 0) await ringSyncOutboxSequenceBell(db, { tables: sequenceFailed, notify, lang });
  } catch (err) {
    warn(`[sync-outbox] the bell could not be sent (${err?.message || err})`);
  }

  return { state: "converted", seeded, sequenceFailed, heldRows, alreadyConverted: already };
}