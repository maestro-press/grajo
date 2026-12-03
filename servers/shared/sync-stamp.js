/**
 * Shared stamping module — sync_state / sync_outbox DDL, Lamport minting,
 * and the per-table row-stamp statement. Extracted from
 * servers/sharing/instance-sync.js (_ensureCounter/_nextLamport/
 * _advanceCounter and the emitChange row-stamp block) so a second door
 * into the db (the stdio-mounted MCP process, which has no live
 * InstanceSyncManager) can mint the same monotonic Lamport series and
 * stamp rows the same way — see the private engineering notes, "The shared emitter module".
 *
 * `mintLamport`/`advanceCounter` are the ONLY writers of sync_state.local_counter
 * outside this module; instance-sync.js's _nextLamport/_advanceCounter delegate
 * here so both doors share one source of truth. `seedCounterSql`/`bumpCounterSql`
 * are exported as standalone {sql, args} builders — not because this module
 * needs them split out (mintLamport calls them directly), but because Task 2's
 * emitOrQueue must compose ONE atomic db.batch() covering [seed, counter bump,
 * row-stamp, outbox INSERT] and needs the exact same statements this module
 * uses, not a re-derived copy.
 */

/** sync_outbox DDL — spec-verbatim. NOT in init-db.js/SCHEMA_GENERATION: a
 *  bundle-init pattern so a standalone stdio process that never runs
 *  init-db.js can still create it.
 *
 *  F1 (§2.1) adds the SEALED columns to the same module DDL, so `SCHEMA_GENERATION` never moves:
 *    entry_uuid        binds a row's MAC to that row (UNIQUE, so no uuid is ever used twice)
 *    author            who queued it here: 'owner' or 'bot:<id>'. LOCAL ONLY, never in row_json.
 *    outbox_mac        the keyed MAC over the canonical tuple (§2.2). NULL = unsealed = HELD for
 *                      owner review, never sent, never purged unseen.
 *    outbox_generation this row's generation, from the host ledger (secrets/).
 *    refused_at/refusal a DISPLAY MIRROR of a refusal; the host ledger decides (N3).
 */
const SYNC_OUTBOX_DDL = `
  CREATE TABLE IF NOT EXISTS sync_outbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,   -- drain order = local write order
    table_name TEXT NOT NULL,
    op TEXT NOT NULL,                        -- 'insert'|'update'|'delete'
    row_json TEXT NOT NULL,                  -- the row snapshot as the emit site built it
    lamport_ts INTEGER NOT NULL,             -- minted at write time (see above)
    delivered_json TEXT NOT NULL DEFAULT '{}', -- {peerId: true} per real append (see drain)
    claimed_at TEXT,                         -- drain batch claim (see below)
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    entry_uuid TEXT,                         -- F1: this row's MAC binding (UNIQUE below)
    author TEXT,                             -- F1: 'owner' | 'bot:<id>' (local only)
    outbox_mac TEXT,                         -- F1: keyed MAC; NULL = held for owner review
    outbox_generation INTEGER,               -- F1: generation from the host ledger
    refused_at TEXT,                         -- F1: display mirror of a refusal
    refusal TEXT                             -- F1: why (see the ledger)
  );
`;

// NB: the UNIQUE index over entry_uuid is NOT in the DDL above. On an OLD table (the seven-column
// shape) it would run before the guarded ALTERs have added the column and fail the whole CREATE
// batch; `ensureSyncOutboxColumns` creates it once the column is there, which also covers the fresh
// table (whose CREATE already carries it).

/**
 * The columns F1 adds to an EXISTING `sync_outbox` (guarded `ALTER`s, §2.1). Each is additive with
 * no default, so pre-F1 rows keep NULL there: they are unsealed, which is exactly how the drain
 * holds them for owner review.
 */
const SYNC_OUTBOX_ADDED_COLUMNS = Object.freeze([
  ["entry_uuid", "TEXT"],
  ["author", "TEXT"],
  ["outbox_mac", "TEXT"],
  ["outbox_generation", "INTEGER"],
  ["refused_at", "TEXT"],
  ["refusal", "TEXT"],
]);

/** The unique index over `entry_uuid` (created once the column exists). */
const SYNC_OUTBOX_UUID_INDEX = "CREATE UNIQUE INDEX IF NOT EXISTS idx_sync_outbox_entry_uuid ON sync_outbox(entry_uuid)";

/** db handle → the table already carries every sealed column. */
const _outboxColumnsReady = new WeakMap();

/** sync_state DDL — verbatim copy of scripts/init-db.js's table (~:1667-1674).
 *  Duplicated here (not imported) for the same fresh-stdio-instance reason:
 *  today only init-db.js creates it, so a standalone stdio mint against a db
 *  that has never run init-db.js would silently fail without this. */
const SYNC_STATE_DDL = `
  CREATE TABLE IF NOT EXISTS sync_state (
    instance_id TEXT PRIMARY KEY,
    local_counter INTEGER DEFAULT 0,
    last_applied_seq_per_peer TEXT DEFAULT '{}',
    updated_at TEXT DEFAULT (datetime('now'))
  );
`;

/**
 * Idempotent: CREATE TABLE IF NOT EXISTS for both sync_state and sync_outbox, then the GUARDED
 * `ALTER`s that bring a table created by an older release up to the sealed shape (§2.1) — so an
 * existing install needs no migration rail and no `SCHEMA_GENERATION` bump.
 * Not marked `async` in spirit — it forwards the db client's own promises, so callers can
 * still `await ensureSyncTables(db)`.
 * @param {ReturnType<import("../db.js").createDbClient>} db
 */
export async function ensureSyncTables(db) {
  await db.executeMultiple(SYNC_STATE_DDL + SYNC_OUTBOX_DDL);
  await ensureSyncOutboxColumns(db);
  return [];
}

/**
 * Add the F1 sealed columns to an existing `sync_outbox` and create its UNIQUE `entry_uuid` index.
 *
 * `PRAGMA table_info` first, one additive `ALTER TABLE … ADD COLUMN` per missing column (tolerating
 * a concurrent writer's "duplicate column"), then the index — which SQLite allows over a table full
 * of NULLs, so every pre-F1 row simply has no uuid. Memoised per db handle; a failure (BUSY on the
 * PRAGMA, a read-only view) answers false and is retried on the next call, because each ALTER is its
 * own atomic statement and none is ever re-run.
 *
 * @returns {Promise<boolean>} true when the table carries every sealed column
 */
export async function ensureSyncOutboxColumns(db) {
  if (_outboxColumnsReady.get(db)) return true;
  try {
    const { rows } = await db.execute("PRAGMA table_info(sync_outbox)");
    if (!rows || rows.length === 0) return false; // no table yet (a read-only view, or a race)
    const have = new Set(rows.map((r) => r.name));
    for (const [name, type] of SYNC_OUTBOX_ADDED_COLUMNS) {
      if (have.has(name)) continue;
      try {
        await db.execute(`ALTER TABLE sync_outbox ADD COLUMN ${name} ${type}`);
      } catch (err) {
        // A concurrent writer added it between our PRAGMA and this ALTER: that is fine.
        if (!/duplicate column/i.test(String(err?.message))) throw err;
      }
      have.add(name);
    }
    await db.execute(SYNC_OUTBOX_UUID_INDEX);
    _outboxColumnsReady.set(db, true);
    return true;
  } catch {
    return false;
  }
}

/**
 * Build the INSERT OR IGNORE seed statement for a sync_state row. Safe to
 * run unconditionally and repeatedly — concurrent first-callers race this
 * atomically (whichever INSERT wins, the others silently no-op).
 * @param {string} instanceId
 * @returns {{sql: string, args: any[]}}
 */
export function seedCounterSql(instanceId) {
  return {
    sql: "INSERT OR IGNORE INTO sync_state (instance_id, local_counter) VALUES (?, 0)",
    args: [instanceId],
  };
}

/**
 * Build the atomic increment-and-return statement. A single
 * `UPDATE ... RETURNING` — better-sqlite3 executes each statement
 * synchronously, so no two concurrent callers can observe/increment the
 * same value (each caller's UPDATE fully completes before the next one
 * starts, even when interleaved across JS microtask boundaries).
 * @param {string} instanceId
 * @returns {{sql: string, args: any[]}}
 */
export function bumpCounterSql(instanceId) {
  return {
    sql: `UPDATE sync_state SET local_counter = local_counter + 1, updated_at = datetime('now')
          WHERE instance_id = ? RETURNING local_counter`,
    args: [instanceId],
  };
}

/**
 * Build the MAX-floor statement used to advance (never regress) the counter
 * past an incoming Lamport value. MAX(...) — not a plain SET — is the whole
 * point: a floor below the current counter must be a no-op.
 * @param {string} instanceId
 * @param {number} floorValue
 * @returns {{sql: string, args: any[]}}
 */
export function floorCounterSql(instanceId, floorValue) {
  return {
    sql: `UPDATE sync_state SET local_counter = MAX(local_counter, CAST(? AS INTEGER) + 1), updated_at = datetime('now')
          WHERE instance_id = ?`,
    args: [Number(floorValue) || 0, instanceId],
  };
}

/**
 * Atomically mint the next Lamport value for instanceId. Seeds the
 * sync_state row first (INSERT OR IGNORE — cheap, idempotent, safe to run
 * on every call) so a fresh install's first mint UPDATEs a real row instead
 * of matching zero rows and NULLing the caller's queue INSERT.
 *
 * sync_state is KEYED by instance_id (scripts/init-db.js ~:1667) — this
 * takes instanceId explicitly rather than assuming a single local row,
 * because tests (and the real fleet) run multiple instance managers against
 * one db file, each with its own row.
 *
 * @param {ReturnType<import("../db.js").createDbClient>} db
 * @param {string} instanceId
 * @returns {Promise<number>} the newly-minted counter value
 */
export async function mintLamport(db, instanceId) {
  await db.execute(seedCounterSql(instanceId));
  const { rows } = await db.execute(bumpCounterSql(instanceId));
  if (!rows[0]) {
    throw new Error(
      `[sync-stamp] sync_state row missing for instance ${instanceId} after seed — DB unavailable?`,
    );
  }
  return Number(rows[0].local_counter);
}

/**
 * Advance the local counter so it is greater than an incoming Lamport
 * value, without regressing it if it's already ahead (MAX-floor).
 * @param {ReturnType<import("../db.js").createDbClient>} db
 * @param {string} instanceId
 * @param {number} floorValue - Lamport timestamp to floor at (e.g. from a remote entry)
 */
export async function advanceCounter(db, instanceId, floorValue) {
  await db.execute(seedCounterSql(instanceId));
  await db.execute(floorCounterSql(instanceId, floorValue));
}

/**
 * The Ramble tables whose apply is last-writer-wins on the envelope Lamport.
 * Each row records WHICH instance wrote its current Lamport in
 * `lamport_origin`, so an equal-Lamport tie can be broken the same way on
 * every Crow (greater origin id wins; NULL loses; two NULLs keep the old
 * apply-on-tie behaviour). `ramble_cells` / `ramble_wallet` are not here:
 * they merge by MIN/MAX, which is order-independent already.
 */
export const RAMBLE_LWW_TABLES = Object.freeze([
  "ramble_marks", "ramble_settings", "ramble_blocks", "ramble_eggs", "ramble_pet", "ramble_trades",
]);

/**
 * Every table that carries `lamport_origin`: the LWW Ramble tables plus the
 * synced global `dashboard_settings` (M6 — equal-Lamport tie-break, same rule).
 * Kept apart from RAMBLE_LWW_TABLES so Ramble-only callers are unchanged.
 */
export const LAMPORT_ORIGIN_TABLES = Object.freeze([...RAMBLE_LWW_TABLES, "dashboard_settings"]);

/**
 * A stored or incoming `lamport_origin` is an instance id: real ones are 32 hex
 * characters, but a local id may be any short token (`local-cli-mcp`, a uuid in
 * a test). Anything else — not a string, empty, over 64 chars, odd characters —
 * is treated as NULL, so a hostile or corrupt value can neither win a tie by
 * length nor bloat a signed entry.
 */
const ORIGIN_SHAPE = /^[A-Za-z0-9._:-]{1,64}$/;
export function normalizeLamportOrigin(value) {
  return typeof value === "string" && ORIGIN_SHAPE.test(value) ? value : null;
}

/**
 * Pass as `stampSql`'s origin to get the pre-origin `dashboard_settings` shape
 * (no `lamport_origin` in the statement) — for a table that truly lacks the
 * column, or a preserve-mode re-stamp that must leave the stored origin alone.
 */
export const NO_ORIGIN_COLUMN = Symbol("no-lamport-origin-column");

let _failEnsureForTest = 0;
/** Test seam: make the next `n` ensureLamportOriginColumn calls report false. */
export function _failOriginEnsureForTest(n) { _failEnsureForTest = n; }

const _originColumnReady = new WeakMap(); // db -> Set<table>

/**
 * Guarded, additive `lamport_origin TEXT` on one LWW Ramble table (fix round
 * 2, I-2). Core owns it as well as the bundle's init-tables, because core's
 * stamp and apply paths depend on the column and an installed bundle copy may
 * predate it. No SCHEMA_GENERATION bump: existing rows keep NULL, which the
 * tie rule treats as "loses to any stamped write". Memoised per db handle;
 * returns false (and remembers nothing) while the table does not exist yet.
 */
export async function ensureLamportOriginColumn(db, table) {
  if (!LAMPORT_ORIGIN_TABLES.includes(table)) return false;
  if (_failEnsureForTest > 0) { _failEnsureForTest--; return false; }
  let ready = _originColumnReady.get(db);
  if (!ready) { ready = new Set(); _originColumnReady.set(db, ready); }
  if (ready.has(table)) return true;
  try {
    const { rows } = await db.execute(`PRAGMA table_info(${table})`);
    if (rows.length === 0) return false;
    if (!rows.some((r) => r.name === "lamport_origin")) {
      try {
        await db.execute(`ALTER TABLE ${table} ADD COLUMN lamport_origin TEXT`);
      } catch (err) {
        if (!/duplicate column/i.test(String(err?.message))) throw err;
      }
    }
    ready.add(table);
    return true;
  } catch {
    return false;
  }
}

/**
 * Is `lamport_origin` usable on dashboard_settings? Ensure it; on a false
 * (PRAGMA/ALTER hit BUSY, say) retry once, then probe the column directly — a
 * failed ALTER on a table that already has the column must not read as "absent".
 * False only when the column truly is not there, so callers that get false use
 * the pre-origin shape and put NO origin on the wire.
 */
export async function settingsOriginReady(db) {
  if (await ensureLamportOriginColumn(db, "dashboard_settings")) return true;
  if (await ensureLamportOriginColumn(db, "dashboard_settings")) return true;
  try {
    await db.execute("SELECT lamport_origin FROM dashboard_settings LIMIT 0");
    return true;
  } catch (err) {
    // Only a missing column means "absent". Any other failure (BUSY on the schema
    // read, say) answers true: the caller then stamps AND sends the origin in one
    // write, which either lands whole or fails whole. Answering false here would
    // stamp a new lamport beside the previous writer's origin while the wire
    // carries none, the divergence this rule exists to prevent (M6 LOW-A).
    return !/no such column/i.test(String(err?.message));
  }
}

/**
 * Does an incoming op LOSE to the local row? Strictly older loses, strictly
 * newer wins. On an equal Lamport: the greater origin id wins, a NULL origin
 * loses to a non-null one, two NULLs (or the same origin — a re-delivery)
 * keep the old behaviour and apply. Every Crow evaluates the same pair, so a
 * tie converges instead of each side taking the other's write.
 */
export function incomingLosesLww(lamportTs, localTs, incomingOrigin, localOrigin) {
  if (lamportTs < localTs) return true;
  if (lamportTs > localTs) return false;
  const inc = incomingOrigin ?? null;
  const loc = localOrigin ?? null;
  if (inc === null && loc === null) return false;
  if (inc === null) return true;
  if (loc === null) return false;
  return String(inc) < String(loc);
}

/**
 * Build the per-table row-stamp statement for a fresh Lamport value.
 * Table-specific rules (identical to the historical emitChange block):
 *   - dashboard_settings: stamped by `key`
 *   - crow_context: stamped by composite (section_key, device_id, project_id),
 *     using MAX(COALESCE(lamport_ts, 0), ?) to guard against out-of-order
 *     concurrent stamps (plain MAX(NULL, x) is NULL in SQLite)
 *   - everything else: stamped by `id`, if present
 * Returns null when the row doesn't match any known shape — in particular
 * deletes, whose row payloads (e.g. `{ crow_id }`, `{ group_uid }`) never
 * carry `key`/`section_key`/`id`. Callers must still gate on op !== "delete"
 * themselves (this function has no op parameter — it only reflects row shape).
 *
 * @param {string} table
 * @param {object} row
 * @param {number} lamportTs
 * @param {string|null} [origin] - the writing instance id, for an LWW Ramble
 *   table only; omit it (undefined) for the pre-origin stamp shape
 * @returns {{sql: string, args: any[]} | null}
 */
export function stampSql(table, row, lamportTs, origin) {
  // For an LWW Ramble table, also record WHO wrote this Lamport — but only
  // when the caller says (emitChange / the queue door pass the local instance
  // id; the outbox cap's NULL re-stamp passes none and leaves it alone). The
  // origin is always the SECOND placeholder, after the lamport, so
  // sync-emit's subselect swap of args[0] still lines up.
  const noColumn = origin === NO_ORIGIN_COLUMN;
  const withOrigin = !noColumn && origin !== undefined && LAMPORT_ORIGIN_TABLES.includes(table);
  // A dashboard_settings stamp with no origin NEVER leaves a foreign origin
  // behind (M6 LOW-2). In practice only the outbox cap's NULL re-stamp reaches
  // this: it clears the lamport and the origin together.
  const clearOrigin = !noColumn && origin === undefined && table === "dashboard_settings";
  const o = withOrigin ? ", lamport_origin = ?" : clearOrigin ? ", lamport_origin = NULL" : "";
  const oa = withOrigin ? [origin ?? null] : [];
  if (table === "dashboard_settings" && row.key !== undefined) {
    return {
      sql: `UPDATE dashboard_settings SET lamport_ts = ?${o} WHERE key = ?`,
      args: [lamportTs, ...oa, row.key],
    };
  }
  if (table === "crow_context" && row.section_key !== undefined) {
    return {
      sql: `UPDATE crow_context SET lamport_ts = MAX(COALESCE(lamport_ts, 0), ?)
            WHERE section_key = ? AND device_id IS ? AND project_id IS ?`,
      args: [lamportTs, row.section_key, row.device_id ?? null, row.project_id ?? null],
    };
  }
  // Ramble's two id-less natural-key tables (R9). Without these branches they
  // fall through to the generic by-`id` shape, find no `id` column, return null
  // and are never stamped — the outbox row would carry the lamport while the
  // source row kept 0, making the apply side's last-writer-wins one-sided
  // (an incoming remote op would beat a strictly newer local edit forever).
  if (table === "ramble_settings" && row.key !== undefined) {
    return {
      sql: `UPDATE ramble_settings SET lamport_ts = ?${o} WHERE key = ?`,
      args: [lamportTs, ...oa, row.key],
    };
  }
  if (table === "ramble_blocks" && row.persona !== undefined) {
    return {
      sql: `UPDATE ramble_blocks SET lamport_ts = ?${o} WHERE persona = ?`,
      args: [lamportTs, ...oa, row.persona],
    };
  }
  // Same story for the flock tables (Task 6): `ramble_eggs` is keyed on
  // `egg_id` and `ramble_pet` on `owner` (always 'self'); NEITHER has an `id`
  // column, so without these branches the generic shape below returns null and
  // the source row is never stamped while its outbox entry carries the lamport.
  if (table === "ramble_eggs" && row.egg_id !== undefined) {
    return {
      sql: `UPDATE ramble_eggs SET lamport_ts = ?${o} WHERE egg_id = ?`,
      args: [lamportTs, ...oa, row.egg_id],
    };
  }
  if (table === "ramble_pet" && row.owner !== undefined) {
    return {
      sql: `UPDATE ramble_pet SET lamport_ts = ?${o} WHERE owner = ?`,
      args: [lamportTs, ...oa, row.owner],
    };
  }
  // Phase 3: swaps are keyed on trade_id (no `id` column) — same story.
  if (table === "ramble_trades" && row.trade_id !== undefined) {
    return {
      sql: `UPDATE ramble_trades SET lamport_ts = ?${o} WHERE trade_id = ?`,
      args: [lamportTs, ...oa, row.trade_id],
    };
  }
  // Phase 1 of the reward economy: both new tables are id-less natural-key
  // tables (`cell`, and the pair `kind`+`key`), so without these branches the
  // local row would never be stamped while applyRambleCell/applyRambleWallet
  // write a real lamport to remote ones.
  if (table === "ramble_cells" && row.cell !== undefined) {
    return { sql: `UPDATE ramble_cells SET lamport_ts = ? WHERE cell = ?`, args: [lamportTs, row.cell] };
  }
  if (table === "ramble_wallet" && row.kind !== undefined && row.key !== undefined) {
    return { sql: `UPDATE ramble_wallet SET lamport_ts = ? WHERE kind = ? AND key = ?`, args: [lamportTs, row.kind, row.key] };
  }
  if (row.id !== undefined) {
    return {
      sql: `UPDATE ${table} SET lamport_ts = ?${o} WHERE id = ?`,
      args: [lamportTs, ...oa, row.id],
    };
  }
  return null;
}
