/**
 * servers/sharing/sync-outbox-drain.js — the drain half of the stdio→gateway
 * sync outbox. Reads rows queued by servers/shared/sync-emit.js's
 * `emitOrQueue` and re-emits them through the live `InstanceSyncManager` in STRICT mode (the
 * `'appended'|'parked'|'failed'` per-peer disposition contract), deleting a row only once every
 * CURRENTLY PAIRED peer has a real, durable append recorded against it.
 *
 * WHY strict + per-peer accounting instead of "delete once emitChange resolves": a live (non-strict)
 * emitChange resolving is NOT a durability guarantee — entries can park in RAM on an unarmed feed,
 * append failures are swallowed, and a mid-batch revoke discards parked slots. The outbox row is the
 * ONLY durable record of a queued write; deleting it against that contract would convert a survivable
 * queue into permanent loss.
 *
 * SEALED ROWS, VERIFIED BY THE HOST LEDGER (F1 §2.5). Since T5 a queued row is only a CLAIM: the
 * host ledger (`secrets/sync-outbox-generations.json`, `servers/shared/sync-outbox-seal.js`) is the
 * record of what really happened. So for each claimed row:
 *
 *   - the claim filter is `outbox_mac IS NOT NULL AND refused_at IS NULL` AND — when this process
 *     knows its K_sync key id — a MAC under THAT key id: an UNSEALED row, or one sealed under another
 *     key id (a forged row, or a stale writer still holding the old key after a reset), is HELD for
 *     owner review (a Fix-it card, `scripts/cli/sync-outbox-review.mjs`) — never sent, never refused,
 *     never purged unseen — and a flood of them costs sync nothing, because it is not even claimed;
 *   - `verifyOutboxRowSealed` decides: `hold` for a PROCESS-WIDE condition (no key here, the origin
 *     unavailable) leaves the row alone and STOPS the pass; a per-row hold (`foreign-mac`) skips THAT
 *     row and the pass continues, so one forged row can never stop the owner's queue (B1); a bad MAC
 *     / wrong types / a corrupt payload is REFUSED;
 *   - the row's ledger entry must be `queued`, or `sending` with an EQUAL MAC — anything else is a
 *     REPLAY and is refused (a re-inserted drained row, a restored backup, a forged row);
 *   - `idInRange` (§2.4 N1) blocks an out-of-range id for the five integer-id tables: the entry stays
 *     `queued` with `blocked: "id-range"`, the row waits for `--raise-hw`, and nothing leaves;
 *   - the entry is SPENT (`queued` → `sending`) BEFORE the first `emitChange`, deliveries are recorded
 *     in the LEDGER's `delivered` set, and a retry goes ONLY to the peers missing from it (so a reset
 *     `delivered_json` or a cleared `claimed_at` can never cause a second send);
 *   - a delivered row is deleted and its entry removed (`done`); a parked peer leaves the row in place
 *     with `sending` + partial `delivered`, retried next pass.
 *
 * LIVENESS COMES ONLY FROM THE LEDGER (I1). The sweep at the end of every pass reads the ledger, never
 * `claimed_at`/`refused_at`: a queued/sending entry with no row after 10 minutes is pruned ("not
 * sent"), an entry stuck past 10 minutes toward a peer that is ARMED right now rings the bell, and a
 * `refused_at` the ledger contradicts (its entry still queued/sending) is TAMPERING: it is counted for
 * the bell, the mirror is dropped, and the row is re-judged from the ledger.
 */

import { ensureSyncTables } from "../shared/sync-stamp.js";
import { TRUSTED_PEER_SQL } from "../shared/peer-trust.js";
import { testTunableMs } from "../shared/test-timing.js";
import { SYNC_ID_TABLES } from "../shared/sync-outbox-seam.js";
import {
  finishOutboxEntrySealed, idInRangeSealed, markOutboxBlockedSealed, outboxEntryStateSealed,
  outboxEraStateSealed, outboxKeyIdSealed, outboxLedgerStateSealed, recordOutboxDeliverySealed,
  refuseOutboxEntrySealed, spendOutboxEntrySealed, sweepOutboxLedgerSealed, syncOutboxSealInstalled,
  verifyOutboxRowSealed,
} from "../shared/sync-outbox-seam.js";
import { BELL_ID_CAP, ringSyncOutboxBells } from "../shared/sync-outbox-bells.js";

// The recurring drain cadence. CROW_TEST_SYNC_DRAIN_MS applies only inside
// the test suite's scratch env (servers/shared/test-timing.js).
const DRAIN_INTERVAL_MS = testTunableMs("CROW_TEST_SYNC_DRAIN_MS", 60_000);

const CLAIM_STALE_MINUTES = 10;
/** I1's window: a queued/sending entry older than this with no delivery is stuck (or orphaned). */
const LEDGER_STUCK_MS = 10 * 60 * 1000;
/** The tamper re-check's bind chunk: one statement per this many live ledger entries. */
const TAMPER_QUERY_CHUNK = 400;

/** Consecutive unarmed appearances a paired peer may accumulate before the
 *  drain starts logging an escalating alert (spec "The drain" —
 *  "paired-but-unarmed for >N drains is an operator-visible condition";
 *  task brief pins N=3). */
const UNARMED_ESCALATE_AFTER = 3;

/**
 * Serializes overlapping drainOnce calls. Same promise-chain pattern
 * instance-sync.js's `_chainAppendTask` uses per peer (`_appendLocks`), but
 * here at MODULE scope: there is exactly one sync_outbox per db, drained by
 * one process, so a single chain is the right granularity — an interval
 * tick must never overlap a slow prior batch, and the cross-process claim
 * (the UPDATE...RETURNING below) is only half the story: two overlapping
 * calls IN THIS PROCESS must not race each other's per-row unclaim/delete
 * follow-up statements either.
 */
let _drainChain = Promise.resolve();

/** Parse a `delivered_json` cell defensively — corrupt/empty JSON starts a
 *  fresh delivery map rather than throwing mid-drain. */
function parseDelivered(json) {
  try {
    const obj = JSON.parse(json ?? "{}");
    return obj && typeof obj === "object" && !Array.isArray(obj) ? obj : {};
  } catch {
    return {};
  }
}

/* --------------------------------------------------------- the hold notices */

const holdLoggedAt = new Map();
/** One line per reason per 24 h: the pass cannot judge anything, so nothing is sent. */
function noteHold(reason) {
  const t = Date.now();
  const last = holdLoggedAt.get(reason) || 0;
  if (t - last <= 24 * 60 * 60 * 1000) return;
  holdLoggedAt.set(reason, t);
  if (reason === "ledger-missing" || reason === "ledger-corrupt" || reason === "ledger-unsafe") {
    console.error("[sync-outbox-drain] Sync changes are on hold: the sync record in secrets/ is missing or damaged. Restore it from the instance's backups.");
    return;
  }
  console.warn(`[sync-outbox-drain] holding every queued change (${reason}); nothing is claimed, refused or purged.`);
}

/**
 * May this pass judge rows at all? A process with no seal, an era that is not recorded, or a ledger
 * that cannot be read answers "no": every row is left alone (HOLD), exactly as the strict path's
 * failure branch leaves it.
 * @returns {{ok: boolean, reason?: string}}
 */
function drainGate() {
  if (!syncOutboxSealInstalled()) return { ok: false, reason: "no-seal" };
  const era = outboxEraStateSealed().state;
  if (era !== "converted" && era !== "pre-era") return { ok: false, reason: `era-${era}` };
  const led = outboxLedgerStateSealed();
  if (!led.ok) return { ok: false, reason: led.reason };
  return { ok: true, ledger: led };
}

/**
 * The emit-target set a row must be delivered to before it can be deleted:
 * crow_instances rows passing TRUSTED_PEER_SQL (trusted=1, active/offline) — the set
 * `InstanceSyncManager.emitChange` itself broadcasts to. An 'offline' peer
 * is still a target (it retains queued rows indefinitely, by design —
 * durability over a peer that may reconnect); only 'paused'/'revoked' peers
 * drop out of the target set.
 */
async function getPairedPeerIds(db, localInstanceId) {
  const { rows } = await db.execute({
    sql: `SELECT id FROM crow_instances WHERE ${TRUSTED_PEER_SQL} AND id != ?`,
    args: [localInstanceId ?? ""],
  });
  return rows.map((r) => r.id);
}

async function unclaimRow(db, id, deliveredJson) {
  await db.execute({
    sql: "UPDATE sync_outbox SET delivered_json = ?, claimed_at = NULL WHERE id = ?",
    args: [JSON.stringify(deliveredJson), id],
  });
}

async function unclaimIds(db, ids) {
  if (ids.length === 0) return;
  await db.execute({
    sql: `UPDATE sync_outbox SET claimed_at = NULL WHERE id IN (${ids.map(() => "?").join(",")})`,
    args: ids,
  });
}

async function deleteRow(db, id) {
  await db.execute({ sql: "DELETE FROM sync_outbox WHERE id = ?", args: [id] });
}

/** The drain's own display mirror of a refusal (the host ledger decides — N3). */
async function markRefused(db, id, reason) {
  await db.execute({
    sql: "UPDATE sync_outbox SET refused_at = datetime('now'), refusal = ?, claimed_at = NULL WHERE id = ?",
    args: [String(reason || "refused"), id],
  });
}

/**
 * Claim up to batchSize SEALED, still-unjudged rows in ONE autocommit statement — no BEGIN
 * IMMEDIATE (the shared client's `batch()` is deferred-transaction and a
 * raw multi-await BEGIN would sweep concurrent gateway statements into the
 * claim). A row claimed within the last CLAIM_STALE_MINUTES is excluded (another drainer — or this
 * process's own prior batch — owns it); an older claim is presumed abandoned (crashed drain, killed
 * process) and reclaimed. Stale-reclaim double-emit is idempotent redelivery (equivalence skip at
 * apply), and the ledger's `delivered` set is what actually prevents a second send.
 *
 * The filter is §2.5's: an UNSEALED row (`outbox_mac IS NULL`) is held for owner review and a
 * REFUSED row is done with, so neither is ever scanned — a flood of them costs sync nothing.
 *
 * Returned rows are re-sorted by id in JS rather than trusted verbatim from RETURNING's row order —
 * "drain order = local write order" (ORDER BY id ASC) is a hard requirement (peer causal order), and
 * the subquery's own ORDER BY only orders the CLAIM, not necessarily the RETURNING projection.
 */
async function claimBatch(db, batchSize) {
  // Only a row sealed under the CURRENT key id may be judged here. One sealed under another key id is
  // HELD (a forged row, or a writer still holding the old key after `token-hmac.mjs --reset`): claiming
  // it every pass would let a single low-id row crowd the batch out and stop the owner's queue behind
  // it, and holding it is the review's job, not the drain's (B1). With no key here nothing can be
  // judged at all, so the plain filter stands and the verify path stops the pass (process-wide hold).
  const keyId = outboxKeyIdSealed();
  const macFilter = keyId ? `AND outbox_mac LIKE 'h1.${keyId}.%'` : "";
  const { rows } = await db.execute({
    sql: `UPDATE sync_outbox SET claimed_at = datetime('now')
          WHERE id IN (
            SELECT id FROM sync_outbox
            WHERE outbox_mac IS NOT NULL AND refused_at IS NULL ${macFilter}
              AND (claimed_at IS NULL OR claimed_at < datetime('now', '-${CLAIM_STALE_MINUTES} minutes'))
            ORDER BY id ASC LIMIT ?
          )
          RETURNING *`,
    args: [batchSize],
  });
  return [...rows].sort((a, b) => a.id - b.id);
}

/**
 * Track, per peer, consecutive drain passes in which that peer's disposition
 * came back `'parked'` (paired but unarmed — no outFeed registered; see
 * instance-sync.js's `_appendToPeer`). State lives on `mgr` (one manager per
 * drain process, same lifetime as `mgr.outFeeds`/`mgr._pendingPeerEmits`) —
 * NOT module scope, so distinct managers (tests, or a future multi-instance
 * host) never share counters.
 *
 * Only peers actually present in this pass's `dispositions` are touched:
 * `'parked'` increments the streak (and logs an escalating alert once it
 * exceeds UNARMED_ESCALATE_AFTER); any other disposition seen for that peer
 * this pass (`'appended'` or `'failed'` — both mean the feed IS armed) resets
 * it to zero. A peer not present in `dispositions` this pass (no row
 * currently targets it) is left untouched — no information, no update.
 * @param {object} mgr
 * @param {Record<string, 'appended'|'parked'|'failed'|'skipped'>} dispositions
 */
function trackUnarmedStreaks(mgr, dispositions) {
  if (!mgr._outboxUnarmedStreaks) mgr._outboxUnarmedStreaks = new Map();
  const streaks = mgr._outboxUnarmedStreaks;
  for (const [peerId, disposition] of Object.entries(dispositions)) {
    // `skipped` (a profile blob toward a peer that is not lk-capable) says nothing
    // about whether the feed is armed.
    if (disposition === "skipped") continue;
    if (disposition !== "parked") {
      streaks.delete(peerId);
      continue;
    }
    const streak = (streaks.get(peerId) || 0) + 1;
    streaks.set(peerId, streak);
    if (streak > UNARMED_ESCALATE_AFTER) {
      console.warn(
        `[sync-outbox-drain] ESCALATING: peer ${peerId} is paired but has been unarmed for ` +
          `${streak} consecutive drains — its outbox entries are accumulating undelivered; ` +
          `check whether its feed should still be paired.`,
      );
    }
  }
}

/** The peers whose out-feed is armed on this manager right now (I1's "currently armed"). */
function armedPeerIds(mgr) {
  const feeds = mgr && mgr.outFeeds;
  if (!feeds || typeof feeds.keys !== "function") return [];
  return [...feeds.keys()].filter((id) => {
    const feed = feeds.get(id);
    return feed && typeof feed.append === "function";
  });
}

/**
 * §2.4/§2.5's ID RANGE for the five integer-id tables: an INSERT/UPDATE payload's id must be a safe
 * integer inside `[1, min(hw + 1000, 2^40)]`. A table outside the five is not judged (true).
 *
 * A delete/erase is not judged: it carries a KEY (a memory's id, a note's uuid — often a string) that
 * names a row which is already gone here, and no peer id is inserted from it. The rule exists to keep
 * a poisoning id out of a peer's INSERT.
 */
function rowIdInRange(table, payload, op) {
  if (!SYNC_ID_TABLES.includes(table)) return true;
  if (op === "delete" || op === "erase") return true;
  const id = payload && typeof payload === "object" ? payload.id : undefined;
  if (typeof id !== "number" || !Number.isSafeInteger(id)) return false;
  return idInRangeSealed(table, id);
}

async function drainOnceInner(mgr, db, { batchSize, notify = null, now = Date.now() }) {
  const zero = { emitted: 0, deleted: 0, parkedPeers: [] };
  if (!mgr || mgr.feedsDisabled) {
    // A --no-auth companion shares the primary's db and must never claim or
    // drive rows meant for the owner's drain — same class of guard as
    // emitOrQueue's isDeploymentEligible / persistSyncDeploymentVerdict.
    return zero;
  }

  // A fresh install (or one that has never had a stdio/queued write) may
  // never have run emitOrQueue's ensureSyncTables — the drain must not
  // crash on "no such table: sync_outbox" every boot until the first queue
  // happens. Idempotent CREATE TABLE IF NOT EXISTS.
  await ensureSyncTables(db);

  const gate = drainGate();
  if (!gate.ok) {
    noteHold(gate.reason);
    return { ...zero, heldReason: gate.reason };
  }

  // The liveness sweep comes FIRST: a `refused_at` the ledger contradicts (tampering) is dropped here,
  // so the row it was hiding is judged by the LEDGER in this very pass, and a queued entry whose row
  // vanished is pruned before the claim. See `sweepLedger`.
  const sweep = await sweepLedger(db, mgr, { now, notify });

  const claimed = await claimBatch(db, batchSize);
  let emitted = 0;
  let deleted = 0;
  let refused = 0;
  let blockedIdRange = 0;
  let heldRows = 0;
  const parkedPeers = new Set();

  for (let i = 0; i < claimed.length; i++) {
    const row = claimed[i];

    let parsedRow;
    try {
      parsedRow = JSON.parse(row.row_json);
    } catch (err) {
      // A corrupt payload can never be applied: REFUSE it (evidence stays for the owner), never
      // delete-and-forget, and refuse its ledger entry when a writer recorded one.
      console.warn(
        `[sync-outbox-drain] corrupt row_json in sync_outbox id=${row.id} table=${row.table_name} — refusing: ${err.message}`,
      );
      // The row has not proven it owns any ledger entry (anyone can write an entry_uuid), so only
      // the row is refused; the entry it names is left to the sweep.
      await markRefused(db, row.id, "row-json");
      refused += 1;
      continue;
    }

    // ── verify (§2.2) ──────────────────────────────────────────────────────
    const verdict = verifyOutboxRowSealed(row);
    if (!verdict.ok) {
      if (verdict.hold) {
        if (verdict.reason === "foreign-mac") {
          // A PER-ROW hold: this row's MAC is not under this process's key (a forged row, or a writer
          // still holding the old key after a reset). Leave it alone — it waits for owner review —
          // unclaim it, and CARRY ON: one such row must never stop the owner's queue behind it (B1).
          await unclaimIds(db, [row.id]);
          heldRows += 1;
          continue;
        }
        // A PROCESS-WIDE condition (no key here, the origin unavailable): nothing can be judged, so
        // the pass stops exactly as the strict path's failure branch leaves it.
        await unclaimIds(db, claimed.slice(i).map((r) => r.id));
        break;
      }
      await markRefused(db, row.id, verdict.reason);
      // N3: a row that failed verification never touches the ledger. Its entry_uuid is
      // bot-writable, so refusing the entry it names would let a junk row suppress an owner's
      // queued entry. The refusal is counted in gateway memory only.
      refused += 1;
      continue;
    }

    // ── the ledger's verdict on this row (§2.4) ────────────────────────────
    const entryState = outboxEntryStateSealed(row.entry_uuid);
    if (!entryState.ok) {
      if (entryState.reason === "missing" || entryState.reason === "replay") {
        await markRefused(db, row.id, "replay");
        refused += 1;
        continue;
      }
      // The ledger could not be read for this row: HOLD the rest of the pass.
      await unclaimIds(db, claimed.slice(i).map((r) => r.id));
      noteHold(entryState.reason);
      break;
    }
    const entry = entryState.entry;
    const spendable = entry.state === "queued"
      || (entry.state === "sending" && entry.mac === row.outbox_mac);
    if (!spendable) {
      await markRefused(db, row.id, "replay");
      refuseOutboxEntrySealed(row.entry_uuid, "replay");
      refused += 1;
      continue;
    }

    // ── the id range (N1) ──────────────────────────────────────────────────
    if (!rowIdInRange(row.table_name, parsedRow, row.op)) {
      // Sealed as usual, but never emitted: the entry stays queued, blocked, and is re-checked every
      // pass. `--raise-hw` (the owner's CLI) makes it sendable.
      markOutboxBlockedSealed(row.entry_uuid, "id-range");
      await unclaimRow(db, row.id, parseDelivered(row.delivered_json));
      blockedIdRange += 1;
      continue;
    }
    if (entry.blocked) markOutboxBlockedSealed(row.entry_uuid, "");

    // ── SPEND before the first emit, then send ─────────────────────────────
    const spend = spendOutboxEntrySealed(row.entry_uuid, { mac: row.outbox_mac });
    if (!spend.ok) {
      await markRefused(db, row.id, "replay");
      refuseOutboxEntrySealed(row.entry_uuid, "replay");
      refused += 1;
      continue;
    }

    const pairedIds = await getPairedPeerIds(db, mgr.localInstanceId);
    const ledgerDelivered = spend.reason === "already" ? (outboxEntryStateSealed(row.entry_uuid).entry?.delivered || {}) : {};
    const onlyPeers = Object.keys(ledgerDelivered).length > 0
      ? pairedIds.filter((peerId) => ledgerDelivered[peerId] !== true)
      : undefined;
    if (onlyPeers && onlyPeers.length === 0) {
      // Every target is already delivered per the ledger: the row is done, no re-send.
      await deleteRow(db, row.id);
      finishOutboxEntrySealed(row.entry_uuid);
      deleted += 1;
      continue;
    }

    let result;
    try {
      result = await mgr.emitChange(row.table_name, row.op, parsedRow, {
        lamportTs: row.lamport_ts,
        strict: true,
        ...(onlyPeers ? { onlyPeers } : {}),
      });
    } catch (err) {
      // Strict emit found at least one currently-targeted peer that parked
      // or failed. MUTATION-TEST GUARD: never delete on this path, even partially — record whatever
      // DID durably append in the LEDGER, unclaim THIS row (so it retries next tick, not in 10
      // minutes), unclaim every OTHER row this batch's single claim UPDATE already grabbed but that we
      // haven't reached yet, and STOP — a later row must not be delivered ahead of one that isn't
      // durably accounted for yet.
      const dispositions = err?.dispositions || {};
      const appended = Array.isArray(err?.appended) ? err.appended : [];
      // `skipped` (device-local profile keys: a profile blob toward a peer that is not lk-capable) is
      // accounted for: credited like an append, never parked.
      const skipped = Array.isArray(err?.skipped) ? err.skipped : [];
      for (const [peerId, disposition] of Object.entries(dispositions)) {
        if (disposition !== "appended" && disposition !== "skipped") parkedPeers.add(peerId);
      }
      trackUnarmedStreaks(mgr, dispositions);
      const landed = [...appended, ...skipped];
      const rec = recordOutboxDeliverySealed(row.entry_uuid, landed);
      const delivered = rec.delivered && Object.keys(rec.delivered).length ? rec.delivered : ledgerDelivered;
      await unclaimRow(db, row.id, delivered);
      emitted++;

      const rest = claimed.slice(i + 1).map((r) => r.id);
      await unclaimIds(db, rest);
      break;
    }

    if (result === null) {
      // Belt-and-braces: a row queued before the syncability gate existed, or one whose row/table is
      // no longer syncable. Nothing to deliver, ever — drop it (and its entry) rather than let it wedge
      // claimed/reclaimed forever.
      await deleteRow(db, row.id);
      finishOutboxEntrySealed(row.entry_uuid);
      deleted += 1;
      continue;
    }

    // Success shape: { lamport, appended: [peerIds], skipped?: [peerIds] }. A `skipped` peer
    // (device-local profile keys) counts as delivered: the lk re-emit sends it the current value once
    // it is capable.
    emitted++;
    const rec = recordOutboxDeliverySealed(row.entry_uuid, [
      ...(Array.isArray(result.appended) ? result.appended : []),
      ...(Array.isArray(result.skipped) ? result.skipped : []),
    ]);
    const delivered = rec.delivered && Object.keys(rec.delivered).length ? rec.delivered : ledgerDelivered;

    // Zero-paired-peers equivalence: Array.prototype.every() over an empty array is vacuously true, so
    // a row queued with no currently paired peers deletes on its first drain pass. This is deliberate
    // LIVE-EMIT PARITY, not a gap — a live emitChange with zero paired peers also "delivers" to
    // nowhere and simply proceeds; the outbox existing at all must not manufacture a stronger
    // delivery guarantee than a live write ever had.
    const coversAll = pairedIds.every((peerId) => delivered[peerId] === true);

    if (coversAll) {
      await deleteRow(db, row.id);
      finishOutboxEntrySealed(row.entry_uuid);
      deleted += 1;
    } else {
      await unclaimRow(db, row.id, delivered);
    }
  }

  // ─── the liveness sweep's findings feed the bells (T6), and are reported here ───
  if (emitted > 0 || deleted > 0 || refused > 0 || heldRows > 0) {
    console.log(
      `[sync-outbox-drain] drained batch: emitted=${emitted} deleted=${deleted} refused=${refused}` +
        (blockedIdRange > 0 ? ` blockedIdRange=${blockedIdRange}` : "") +
        (heldRows > 0 ? ` heldForReview=${heldRows}` : "") +
        (parkedPeers.size > 0 ? ` parkedPeers=${[...parkedPeers].join(",")}` : ""),
    );
  }

  return {
    emitted,
    deleted,
    parkedPeers: [...parkedPeers],
    refused,
    blockedIdRange,
    heldRows,
    tampered: sweep.tampered,
    sweptNotSent: sweep.pruned.length,
    held: sweep.held,
  };
}

/**
 * I1's sweep, plus the input the bells need. Reads the LEDGER (never `claimed_at`/`refused_at`) and the
 * rows only to know which entries still have one, which rows are held, and which `refused_at` mirrors
 * the ledger contradicts.
 *
 * @returns {Promise<{pruned: string[], stuck: string[], tampered: number, held: string[],
 *   refusedRows: string[], blockedRows: string[]}>}
 */
async function sweepLedger(db, mgr, { now = Date.now(), notify = null } = {}) {
  const out = { pruned: [], stuck: [], tampered: 0, tamperedIds: [], held: [], refusedRows: [], blockedRows: [] };
  const q = async (sql, args = []) => {
    try { return (await db.execute({ sql, args })).rows || []; } catch { return []; }
  };

  const present = new Set((await q("SELECT entry_uuid FROM sync_outbox WHERE entry_uuid IS NOT NULL"))
    .map((r) => r.entry_uuid).filter((u) => typeof u === "string" && u !== ""));
  const armed = armedPeerIds(mgr);

  // A `refused_at` on a row whose entry is still queued/sending is TAMPERING (§2.4 I1): counted for the
  // bell and re-judged from the ledger — the mirror is dropped so the row is claimed again.
  // Only a row that VERIFIES can contradict the ledger: a row that failed verification was refused
  // by the drain without touching its entry (it never proved it owns that entry_uuid), so its
  // refused_at stands and the 7-day purge below clears it.
  //
  // THE READ IS BY THE LEDGER'S OWN UUIDS, not `LIMIT 5000` with no ORDER BY: that read let 5000 junk
  // rows hide the owner's tampered row for good, and it was not even deterministic. Every row that
  // could contradict the ledger names an entry the ledger still holds as queued/sending, so those
  // uuids are exactly the candidates — bounded by the live entry count, chunked for SQLite's bind
  // limit, and never dependent on row order.
  const led = outboxLedgerStateSealed();
  if (led.ok) {
    const liveUuids = Object.entries(led.entries)
      .filter(([, e]) => e.state === "queued" || e.state === "sending")
      .map(([uuid]) => uuid);
    for (let at = 0; at < liveUuids.length; at += TAMPER_QUERY_CHUNK) {
      const chunk = liveUuids.slice(at, at + TAMPER_QUERY_CHUNK);
      const suspects = await q(
        `SELECT * FROM sync_outbox WHERE refused_at IS NOT NULL AND entry_uuid IN (${chunk.map(() => "?").join(",")})`,
        chunk,
      );
      for (const row of suspects) {
        let verifies = false;
        try { verifies = verifyOutboxRowSealed(row).ok === true; } catch { verifies = false; }
        if (!verifies) continue;
        await db.execute({ sql: "UPDATE sync_outbox SET refused_at = NULL, refusal = NULL WHERE id = ?", args: [row.id] })
          .catch(() => {});
        out.tampered += 1;
        out.tamperedIds.push(String(row.id));
      }
    }
  }

  const swept = sweepOutboxLedgerSealed({ present, armed, now, orphanMs: LEDGER_STUCK_MS });
  out.pruned = swept.pruned || [];
  out.stuck = swept.stuck || [];

  // §2.5: "Refused rows are purged after 7 days" — they are forged or altered, not merely unsealed, so
  // their only value was the evidence, and the ledger keeps that (a refused entry, pruned on the same
  // clock). A row whose `refused_at` was just DROPPED above (tampering) is no longer refused.
  try {
    await db.execute("DELETE FROM sync_outbox WHERE refused_at IS NOT NULL AND refused_at < datetime('now', '-7 days')");
  } catch { /* nothing to purge */ }

  // The bell inputs. An UNSEALED row is never claimed, so the sweep is where it is counted; the id-range
  // set comes from the ledger's `blocked` marker; a forge counts in the refused bell too.
  out.held = (await q("SELECT id FROM sync_outbox WHERE outbox_mac IS NULL AND refused_at IS NULL LIMIT ?", [BELL_ID_CAP]))
    .map((r) => String(r.id));
  out.refusedRows = (await q("SELECT id FROM sync_outbox WHERE refused_at IS NOT NULL ORDER BY id ASC LIMIT ?", [BELL_ID_CAP]))
    .map((r) => String(r.id));
  if (led.ok) {
    const blockedUuids = new Set(Object.entries(led.entries)
      .filter(([, e]) => e.blocked === "id-range")
      .map(([uuid]) => uuid));
    if (blockedUuids.size > 0) {
      out.blockedRows = (await q("SELECT id, entry_uuid FROM sync_outbox WHERE outbox_mac IS NOT NULL AND refused_at IS NULL LIMIT ?", [BELL_ID_CAP]))
        .filter((r) => blockedUuids.has(r.entry_uuid))
        .map((r) => String(r.id));
    }
  }

  try {
    await ringSyncOutboxBells(db, {
      held: out.held,
      // A forged `refused_at` counts here too (this module's own contract): the mirror was dropped,
      // but SOMETHING altered the queue, and that is what this bell says.
      refused: [...out.refusedRows, ...out.tamperedIds],
      idRange: out.blockedRows,
      // I1's "not sent" — an entry whose ROW was deleted (a bot removing or backdating the owner's
      // queued change, or a crash between the ledger write and the INSERT) — rings the stuck bell: the
      // change really has not reached the other Crows for more than 10 minutes, and it never will
      // unless the owner acts. It used to be only a return value, so nothing warned anyone.
      stuck: [...out.stuck, ...out.pruned],
      ...(typeof notify === "function" ? { notify } : {}),
      now,
    });
  } catch (err) {
    console.warn(`[sync-outbox-drain] the sync-outbox bell could not be sent (${err?.message ?? err})`);
  }

  return out;
}

/** Test seam: forget the once-per-24-h hold notice (a later test's hold must still log). */
export function _resetSyncOutboxHoldNoticeForTest() {
  holdLoggedAt.clear();
}

/**
 * Drain up to batchSize queued sync_outbox rows. Refuses (no-op, zero
 * counts, no db touch) when the manager's feeds are disabled. Serialized
 * against any other in-flight drainOnce call in this process via the
 * module-level `_drainChain` — mirrors instance-sync.js's per-peer
 * `_appendLocks` pattern, at outbox granularity instead of per-peer.
 * @param {object} mgr - InstanceSyncManager (or manager-shaped stub: feedsDisabled, emitChange, localInstanceId)
 * @param {object} db - db client
 * @param {{batchSize?: number, notify?: Function, now?: number}} [opts] `notify` is the
 *   createNotification-shaped seam the bells use (tests); production leaves it unset.
 * @returns {Promise<{emitted: number, deleted: number, parkedPeers: string[]}>}
 */
export async function drainOnce(mgr, db, { batchSize = 100, notify = null, now = Date.now() } = {}) {
  const prior = _drainChain;
  const next = prior.catch(() => {}).then(() => drainOnceInner(mgr, db, { batchSize, notify, now }));
  _drainChain = next.catch(() => {});
  return next;
}

/**
 * Boot pass + recurring interval drain. `boot/mcp-mounts.js` has no
 * shutdown hook to clear this in (spec-noted), so the interval timer is
 * unref()'d — it must never by itself keep the process alive.
 * @param {object} mgr
 * @param {object} db
 * @param {{intervalMs?: number}} [opts]
 * @returns {{stop(): void}}
 */
export function startOutboxDrain(mgr, db, { intervalMs = DRAIN_INTERVAL_MS } = {}) {
  const tick = () => {
    drainOnce(mgr, db).catch((err) => {
      console.warn(`[sync-outbox-drain] drain pass failed: ${err?.message ?? err}`);
    });
  };
  tick(); // boot pass
  const timer = setInterval(tick, intervalMs);
  timer.unref?.();
  return {
    stop() {
      clearInterval(timer);
    },
  };
}

/**
 * Health surface: outbox depth + oldest-row age (spec "Observability" —
 * "health surface gains outbox depth + oldest-row age").
 * @param {object} db
 * @returns {Promise<{depth: number, oldestAgeMs: number|null}>}
 */
export async function getStats(db) {
  await ensureSyncTables(db); // same fresh-install guard as drainOnceInner
  const { rows } = await db.execute(
    "SELECT COUNT(*) AS depth, MIN(created_at) AS oldest FROM sync_outbox",
  );
  const depth = Number(rows[0]?.depth ?? 0);
  const oldest = rows[0]?.oldest ?? null;
  const oldestAgeMs = oldest ? Date.now() - new Date(String(oldest).replace(" ", "T") + "Z").getTime() : null;
  return { depth, oldestAgeMs };
}