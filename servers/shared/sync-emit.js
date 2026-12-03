/**
 * `emitOrQueue` — the single door every server-side write goes through to
 * reach cross-instance sync. Extracted so a process with no live
 * `InstanceSyncManager` (the stdio-mounted MCP server has none) can still
 * durably queue the write for the feeds-owning gateway's drain to deliver
 * later, instead of the write silently vanishing (today's defect). See
 * the private engineering notes, "The
 * shared emitter module".
 *
 * Call sites that HAVE a live manager keep calling it — `emitOrQueue` is a
 * drop-in wrapper: pass-through when the manager is live, queue when it
 * isn't (missing OR feeds-disabled — a `--no-auth` companion's manager
 * still exists but must never be treated as live, spec round-2 finding).
 *
 * THE QUEUE PATH IS SEALED (F1 §2.3). A `sync_outbox` row is what every paired peer receives as
 * this instance's signed change, and crow.db is bound read-write into every contained bot, so the
 * queue path no longer writes an INSERT of its own: it asks `servers/shared/sync-outbox-seal.js`
 * (host-only; holds K_sync and the host ledger) through the import-free seam
 * `servers/shared/sync-outbox-seam.js` to seal one row (mint the lamport, record the ledger entry,
 * MAC the tuple, write the row). There is no unsealed fallback:
 *
 *   - a process with the derived key (`secrets/sync-outbox.key`) installs the seal at its entry
 *     (the gateway's boot, the memory/sharing/Ramble stdio entries, the operator CLIs);
 *   - a process WITHOUT it — a contained bot's stdio child — queues NOTHING and says so once per
 *     24 h. Its writes stay local until the bot's own door exists (PR2). Writing an unsealed row
 *     instead would hand every peer a change it must hold for owner review, and a silent
 *     `console.warn` per write would flood the log.
 */

import { readSetting } from "../gateway/dashboard/settings/registry.js";
import { SYNCED_TABLES, shouldSyncRow, shouldInitInstanceSync, stripLocalOnlyColumns } from "../sharing/instance-sync.js";
import { eraseSyncEnabled } from "./history/erase.js";
import { stripProfileKeysFromSettingRow } from "./profile-key-settings.js";
import { ensureSyncTables } from "./sync-stamp.js";
import {
  SYNC_OUTBOX_SEAL_UNAVAILABLE, enforceOutboxCapSealed, insertSealed, syncOutboxSealInstalled,
} from "./sync-outbox-seam.js";
import {
  SYNC_DOOR_ENV, SYNC_DOOR_ENV_NAMES, SYNC_DOOR_PATH, syncDoorPolicyFor,
} from "./sync-door-policy.js";

/** Spec-verbatim: outbox depth should never reach this on a healthy instance. */
const OUTBOX_CAP = 10000;
/** The cap's own hold notice, at most once an hour. */
let _capHoldLoggedAt = 0;

/* ------------------------------------------------------------- the author */

/** The shape a bot id may take in the local `author` column (never on the wire). */
const AUTHOR_BOT_ID = /^[A-Za-z0-9._:@-]{1,128}$/;

/**
 * Who is queuing this change in THIS process: `"owner"`, or `"bot:<id>"` when the bot engine's actor
 * env names a bot (scripts/pi-bots/actor-env.mjs). It is LOCAL attribution only — it never enters
 * `row_json` — so it is what the drained row's `author` column and the host ledger record.
 *
 * A bot actor in the env does NOT let a bot queue anything: a contained bot has no derived key, so
 * it never reaches this function's caller's write at all. It labels the cases where the owner's own
 * spawn carries a bot's actor env.
 */
export function emitAuthor(env = process.env) {
  const id = env && env.CROW_ACTOR_KIND === "bot" ? env.CROW_ACTOR_BOT_ID : null;
  return typeof id === "string" && AUTHOR_BOT_ID.test(id) ? `bot:${id}` : "owner";
}

/* --------------------------------------------------------- no-seal notice */

let noSealLoggedAt = 0;
/** One line per 24 h: this process cannot seal, so its changes stay local. */
function noteNoSeal() {
  const t = Date.now();
  if (t - noSealLoggedAt <= 24 * 60 * 60 * 1000) return;
  noSealLoggedAt = t;
  console.warn(
    "[sync-emit] no sync outbox seal in this process (its secrets dir has no sync-outbox.key), so the "
    + "change was NOT queued and stays on this box; the gateway seals and drains the owner's writes",
  );
}
/** Test seam: forget the once-per-24-h notice. */
export function _resetNoSealNoticeForTest() {
  noSealLoggedAt = 0;
}

/* -------------------------------------------------------------- the door (PR2)
 *
 * F1 §3.6. A sandboxed stdio child has no derived key, so it cannot seal. When the bot engine
 * minted the door's three names onto this block (`scripts/pi-bots/mcp_writer.mjs`), the write leaves
 * the box the one way it may: a `POST {table, op, key}` to this instance's own `/sync-bot/enqueue`.
 * The GATEWAY re-reads the live row from crow.db and emits THAT — which is why nothing but the key
 * travels: no row, no content, no lamport. The door's frozen allow-list
 * (`sync-door-policy.js`) also decides here what is even worth a request, so an op the door would
 * refuse (a memory update, a table off the list) simply stays local, quietly.
 *
 * The URL is judged before anything is sent: this box's loopback, http, the exact door path, no
 * query, no fragment, no credentials in it. A block whose value is anything else is no door (one
 * line, and the change stays local).
 */

/** How long one door request may take (one shot, never a retry storm). */
export const SYNC_DOOR_TIMEOUT_MS = 5000;
/** The hosts that ARE this box's loopback (the catalog always mints 127.0.0.1). */
const SYNC_DOOR_HOSTS = Object.freeze(["127.0.0.1", "::1", "[::1]", "localhost"]);
/** A bearer token as the gateway writes it: one non-empty run of printable, non-space chars. */
const DOOR_TOKEN_RE = /^[!-~]{1,4096}$/;

let doorFailureLoggedAt = 0;
/** One line per 24 h for a door that is unreachable or refusing (never the token, never a key). */
function noteDoorFailure(reason) {
  const t = Date.now();
  if (t - doorFailureLoggedAt <= 24 * 60 * 60 * 1000) return;
  doorFailureLoggedAt = t;
  console.warn(
    `[sync-emit] the bot sync door did not take this change (${reason}), so it stays on this box; `
    + "the gateway's /sync-bot/enqueue is the only path a sandboxed write has to a paired Crow",
  );
}
/** Test seam: forget the once-per-24-h door notice. */
export function _resetDoorNoticeForTest() {
  doorFailureLoggedAt = 0;
}

/**
 * The door this process was handed, or null. Complete means all three names are present AND the URL
 * is this box's door: an incomplete or odd block is no door at all, never a partial request.
 * @param {Record<string,string|undefined>} env
 * @returns {{url: string, token: string, headers: Record<string,string>} | null}
 */
export function syncDoorTarget(env = process.env) {
  const rawUrl = env?.[SYNC_DOOR_ENV.URL];
  const token = env?.[SYNC_DOOR_ENV.TOKEN];
  const rawActor = env?.[SYNC_DOOR_ENV.ACTOR];
  if (typeof rawUrl !== "string" || rawUrl === "") return null;
  if (typeof token !== "string" || !DOOR_TOKEN_RE.test(token)) return null;
  if (typeof rawActor !== "string" || rawActor === "") return null;

  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  if (url.protocol !== "http:") return null;
  if (!SYNC_DOOR_HOSTS.includes(url.hostname.toLowerCase())) return null;
  if (url.port === "") return null;
  if (url.pathname !== SYNC_DOOR_PATH) return null;
  if (url.search !== "" || url.hash !== "" || url.username !== "" || url.password !== "") return null;

  let actor;
  try {
    actor = JSON.parse(rawActor);
  } catch {
    return null;
  }
  if (!actor || typeof actor !== "object" || Array.isArray(actor)) return null;
  if (actor.kind !== "sync") return null;
  if (typeof actor.id !== "string" || !AUTHOR_BOT_ID.test(actor.id)) return null;
  if (typeof actor.sig !== "string" || actor.sig === "") return null;

  const headers = {
    "content-type": "application/json",
    authorization: `Bearer ${token}`,
    "x-crow-actor-kind": "sync",
    "x-crow-actor-id": actor.id,
    "x-crow-actor-sig": actor.sig,
  };
  if (typeof actor.thread === "string" && actor.thread !== "") headers["x-crow-actor-thread"] = actor.thread;
  if (typeof actor.gateway === "string" && actor.gateway !== "") headers["x-crow-actor-gateway"] = actor.gateway;
  return { url: rawUrl, token, headers };
}

/**
 * POST one change to the door. Answers `{door: true}` on a 2xx, `null` otherwise (one line per 24 h).
 * The body is `{table, op, key}` and NOTHING else; `key` is the columns the frozen policy names for
 * that (table, op). An op the policy refuses never reaches the wire: it stays local, as the door
 * would say anyway.
 * @returns {Promise<{door: true} | null>}
 */
async function queueThroughDoor(door, table, op, row) {
  const rule = syncDoorPolicyFor(table, op);
  if (!rule.ok) return null;
  const key = {};
  for (const column of rule.keys) {
    const value = row?.[column];
    if (value === undefined || value === null) return null;
    key[column] = value;
  }
  if (typeof fetch !== "function") return null;
  try {
    const res = await fetch(door.url, {
      method: "POST",
      headers: door.headers,
      body: JSON.stringify({ table, op, key }),
      // One shot: a redirect, a slow door or a dead one all end the same way — the change stays local.
      redirect: "error",
      signal: AbortSignal.timeout(SYNC_DOOR_TIMEOUT_MS),
    });
    if (!res.ok) {
      noteDoorFailure(`HTTP ${res.status}`);
      return null;
    }
    // The body is a small ack; reading it keeps the socket from lingering on a full buffer.
    try { await res.json(); } catch { /* an empty or odd ack is still an acceptance */ }
    return { door: true };
  } catch (err) {
    noteDoorFailure(err?.name === "TimeoutError" ? `no answer in ${SYNC_DOOR_TIMEOUT_MS} ms` : "unreachable");
    return null;
  }
}

/* ------------------------------------------------------------------ seams */

let _eligibilityImpl = null;
/**
 * Test-only: override the eligibility gate wholesale (bypasses both the
 * db-persisted `sync_deployment_enabled` setting and the process-env
 * fallback). The suite runs with `CROW_DISABLE_INSTANCE_SYNC=1` set — real
 * queue-path tests are otherwise unreachable and would be vacuous. Pass
 * `null` to restore the real gate.
 * @param {((db: object) => boolean|Promise<boolean>) | null} fn
 */
export function _setEligibilityForTest(fn) {
  _eligibilityImpl = fn;
}

/**
 * The eligibility gate: a db-persisted deployment setting, NOT process env
 * (round-2 finding — the process running this code and the process that
 * decided whether feeds are disabled routinely disagree; see the spec).
 * '0' → ineligible. Unset (never written by a boot path yet, or a fresh
 * install) → fall back to the same process/env predicate the manager itself
 * uses. Any other value (e.g. '1') → eligible.
 * @param {object} db
 * @returns {Promise<boolean>}
 */
async function isDeploymentEligible(db) {
  if (_eligibilityImpl) return !!(await _eligibilityImpl(db));
  const setting = await readSetting(db, "sync_deployment_enabled");
  if (setting === "0") return false;
  if (setting === null || setting === undefined) {
    return shouldInitInstanceSync({ argv: process.argv, env: process.env });
  }
  return true;
}

/* -------------------------------------------------------------- cap enforcement */

/**
 * Cap enforcement: run BEFORE the new row's insert.
 *
 * §2.6 (F1): the cap counts only rows whose LEDGER entry is `queued` or `sending`, and evicts only a
 * VERIFIED victim — its entry to `refused` (`cap-evicted`) first, then its source row's lamport NULLed
 * (via `stampSql`'s own null-safety: passing `null` as lamportTs sets the column to NULL directly for
 * the by-key/by-id shapes), so a stamped-but-cap-dropped row is at least visible to the documented
 * NULL-lamport repair rail. Held rows (no MAC) are NOT counted and refused rows are purged after 7
 * days, so a bot's flood of unsealed rows can never evict — or NULL the stamp of — the owner's
 * sealed queue. The ledger lives behind the host seal, so this runs through the seam; with no seal
 * in this process nothing is queued at all and there is nothing to cap.
 * @param {object} db
 */
async function enforceOutboxCap(db) {
  const res = await enforceOutboxCapSealed(db, OUTBOX_CAP);
  if (res.evicted > 0) {
    console.warn(
      `[sync-emit] sync_outbox cap (${OUTBOX_CAP}) reached — dropped oldest queued row ` +
        `id=${res.victim} table=${res.table}`,
    );
  } else if (res.hold) {
    // One line per hour: a ledger that cannot be read is a standing condition, not a per-write event.
    const t = Date.now();
    if (t - _capHoldLoggedAt > 60 * 60 * 1000) {
      _capHoldLoggedAt = t;
      console.warn(`[sync-emit] the sync_outbox cap could not be applied (${res.hold})`);
    }
  }
}

/* --------------------------------------------------------------------- main */

/**
 * Emit a sync change through a live manager, or durably queue it when there
 * isn't one. Never throws — internal try/catch, `console.warn`, return
 * `null` on failure (today's emit-site contract).
 *
 * @param {object|null} syncManager - an InstanceSyncManager, or null/undefined
 * @param {object} db - db client (used only on the queue path)
 * @param {string} table
 * @param {"insert"|"update"|"delete"|"erase"} op - `erase` is
 *   servers/shared/history/erase.js's permanent-erase event: like `delete` it
 *   names a row that is gone (nothing to stamp), and the receiver applies it as
 *   a delete + a history erase + a tombstone. It is queued and drained exactly
 *   like any other op ONCE erase emission is enabled (the local
 *   `history.erase_sync` setting, default off — see erase.js ERASE_SYNC_SETTING);
 *   with the setting off an erase is never queued.
 * @param {object} row
 * @param {object} [opts]
 * @param {number} [opts.lamportTs] - preserve-lamport mode (queue path
 *   only): when finite, do NOT mint a fresh counter value — the caller
 *   already has a real lamport for this row (e.g. group-sync.js's boot
 *   backfill re-delivering a row that must not gain fabricated recency).
 *   The counter is instead floored at this value (never regressed — the
 *   same MAX-floor semantics `advanceCounter`/`floorCounterSql` use) and
 *   the row + outbox INSERT are stamped with this literal value.
 * @returns {Promise<number|null|{queued: true, lamport: number}>}
 */
export async function emitOrQueue(syncManager, db, table, op, row, opts = {}) {
  try {
    // A feeds-disabled manager (the --no-auth companion) COUNTS AS NO
    // MANAGER: its own emitChange short-circuits to null (feedsDisabled
    // check), and pass-through there would silently drop where the spec
    // requires QUEUE instead.
    if (syncManager && syncManager.feedsDisabled === false) {
      return await syncManager.emitChange(table, op, row, opts);
    }

    // The queue door. Syncability parity FIRST: a row the live path would
    // filter must never be queued (the drain's own emit would return the
    // same not-syncable null for it, leaving no delivery marks — the row
    // wedges claimed/reclaimed forever and eventually cap-evicts real rows).
    if (!SYNCED_TABLES.includes(table)) return null;
    if (!shouldSyncRow(table, row)) return null;
    // An ERASE travels only when the operator turned erase emission on
    // (history.erase_sync, default off — servers/shared/history/erase.js
    // ERASE_SYNC_SETTING): the same gate the live manager applies, so the queue
    // door cannot smuggle past it what emitChange would refuse.
    if (op === "erase" && !(await eraseSyncEnabled(db))) return null;
    // NO SEAL, NO ROW (F1 §2.3): a process without the derived key writes nothing at all — never an
    // unsealed row the peers must hold for owner review. A BOT's child takes the door instead (F1
    // §3.6): the engine minted its three names onto this spawn's policy-server block, and the
    // gateway re-reads the live row and emits that. With neither, one line per 24 h and a quiet
    // null, which is the emit sites' existing "no sync" contract.
    if (!syncOutboxSealInstalled()) {
      const door = syncDoorTarget();
      if (door) return await queueThroughDoor(door, table, op, row);
      // A door block that is present but unusable is a CONFIG fault, not the ordinary no-seal state,
      // so it gets the door's own sentence (still at most one line per 24 h).
      if (SYNC_DOOR_ENV_NAMES.some((name) => process.env[name] !== undefined)) {
        noteDoorFailure("the minted door block is incomplete or not this box's door");
      } else {
        noteNoSeal();
      }
      return null;
    }
    // Local-only columns never enter the queue: the outbox row IS the emitted
    // payload (`row_json`, replayed verbatim by the drain's emitChange), and a
    // providers row's api_key belongs to this instance alone — the same strip
    // emitChange applies on its way out (instance-sync.js LOCAL_ONLY_COLUMNS).
    row = stripLocalOnlyColumns(table, row);
    // Device-local profile keys: the four profile blobs are queued WITHOUT any
    // profile's apiKey / apiKeySealed, so no key byte is ever at rest in the outbox
    // (the drain's emitChange strips again before it signs).
    if (table === "dashboard_settings") row = stripProfileKeysFromSettingRow(row);

    const eligible = await isDeploymentEligible(db);
    if (!eligible) return null;

    await ensureSyncTables(db);
    const preserveLamport = Number.isFinite(opts.lamportTs) ? Number(opts.lamportTs) : null;
    await enforceOutboxCap(db);

    // THE SEAL: one sealed row (lamport minted, ledger entry written before the INSERT, MAC over the
    // canonical tuple). The seal owns the INSERT, the counter seed/floor and the row stamp, in one
    // atomic batch — see servers/shared/sync-outbox-seal.js `insertSealed`.
    const sealed = await insertSealed(db, {
      table,
      op,
      row,
      author: typeof opts.author === "string" && opts.author !== "" ? opts.author : emitAuthor(),
      lamportTs: preserveLamport === null ? undefined : preserveLamport,
    });
    // A process with no PINNED instance id cannot seal (I4): its write is queued unsealed and HELD for
    // the owner's review. Say so in the answer, so a caller can tell the two apart.
    if (sealed.unsealed) return { queued: true, unsealed: true, lamport: sealed.lamport };
    return { queued: true, lamport: sealed.lamport, entryUuid: sealed.entryUuid, generation: sealed.generation };
  } catch (err) {
    if (err?.code === SYNC_OUTBOX_SEAL_UNAVAILABLE) {
      noteNoSeal();
      return null;
    }
    console.warn("[sync-emit] emitOrQueue failed:", err?.message ?? err);
    return null;
  }
}
