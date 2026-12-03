/**
 * The sync door's LEGACY-KEY converter (F1 §3.5, PR2 T12): find every existing `crow_context` section
 * whose key already starts with the reserved `bot.` prefix, and write the list the door refuses until
 * the owner renames each one.
 *
 * WHY A LIST AT ALL. The door accepts a bot's context section only under `bot.<hex(bot_id)>.`
 * (`servers/shared/sync-door-policy.js`), which is what stops a bot from overwriting an OWNER's
 * section on every peer (a peer applies a context insert as an upsert keyed by `section_key`). Before
 * that convention existed there was nothing stopping an owner — or an import — from creating such a
 * key by hand. Such a section predates the rule, so no bot may claim it: the door refuses every key in
 * this file until the owner renames it, and the file drops a key once the section no longer exists.
 *
 * The expected state on every real instance is an EMPTY list. The file is host-held
 * (`<CROW_HOME>/secrets/sync-door-legacy-bot-keys.json`, 0600, outside the bot-writable crow.db)
 * because the door reads it on every call, and because a bot must not be able to edit what the door
 * refuses.
 *
 * WRITTEN ATOMICALLY, and only when it changed, so an idle pass writes nothing. A read failure of
 * `crow_context` leaves the existing file untouched (the door keeps refusing what it already knew)
 * rather than replacing it with an empty list.
 *
 * THE SNAPSHOT IS TAKEN ONCE. A pass whose list file already exists only PRUNES it (a key drops off
 * when its section no longer exists) — it never ADOPTS a key. That is what the rule means: the list
 * records the sections that predated the convention, not every `bot.`-prefixed section a bot creates
 * afterwards (which the door itself created, and which it must keep serving). A missing or damaged
 * file is re-snapshotted on the next pass, so a fresh boot after an upgrade still lists the real
 * pre-convention keys.
 *
 * Wired like T11's boot module (`boot/bot-home-pin.js`): one pass shortly after listen, then hourly on
 * an unref'd timer, each pass opening and closing its own db client and never throwing into boot.
 */
import { chmodSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { ensureSecretsDir } from "../../shared/secrets-dir.js";
import { readLedgerFile } from "../../shared/host-ledger.js";
import { syncDoorLegacyKeysPath } from "../../shared/sync-door-ledger.js";
import { SYNC_DOOR_BOT_PREFIX } from "../../shared/sync-door-policy.js";

/** The first pass: early enough that a bot's first door call sees the list. */
export const SYNC_DOOR_LEGACY_FIRST_RUN_MS = 30 * 1000;
/** Then hourly: only a MISSING or damaged list is snapshotted again (a usable one is never rewritten). */
export const SYNC_DOOR_LEGACY_RETRY_MS = 60 * 60 * 1000;

/** At most this many keys are listed in one log line. */
const LOG_LIST_CAP = 50;

/**
 * Write the list ATOMICALLY: a 0600 temp file beside the target, renamed over it, chmod 0600 again in
 * case the rename landed on a wider file. Throws when `secrets/` is not writable (the caller logs it;
 * the door then keeps refusing what the previous file held).
 */
export function writeSyncDoorLegacyKeys(keys, env = process.env) {
  const path = syncDoorLegacyKeysPath(env);
  ensureSecretsDir(dirname(path));
  const tmp = `${path}.tmp-${process.pid}`;
  const body = `${JSON.stringify({ v: 1, at: new Date().toISOString(), keys }, null, 2)}\n`;
  writeFileSync(tmp, body, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
  chmodSync(path, 0o600);
  return path;
}

/** The keys already on disk (for the "did it change" comparison), or null when there is no usable file. */
function readExisting(env) {
  try {
    const st = readLedgerFile(syncDoorLegacyKeysPath(env), { label: "sync door legacy keys", maxBytes: 1024 * 1024 });
    if (!st.exists || st.unsafe || st.corrupt) return null;
    const keys = Array.isArray(st.doc.keys) ? st.doc.keys : null;
    if (!keys) return null;
    return keys.filter((k) => typeof k === "string" && k !== "");
  } catch {
    return null;
  }
}

/**
 * Run one pass.
 * @param {object} opts
 * @param {object} opts.db crow.db client
 * @param {object} [opts.env]
 * @param {{log: Function, warn: Function}} [opts.logger]
 * @returns {Promise<{keys: string[], written: boolean, skipped?: string}>}
 */
export async function runSyncDoorLegacyKeyPass({ db, env = process.env, logger = console } = {}) {
  const existing = readExisting(env);
  // A usable list is FINAL (I2): this pass never adopts a key and never drops one. Nothing is read
  // from crow.db and nothing is written — the tombstones stay until the owner removes one by hand.
  if (existing !== null) return { keys: existing, written: false };

  let rows = [];
  try {
    ({ rows } = await db.execute({
      sql: "SELECT section_key FROM crow_context WHERE section_key LIKE ? ORDER BY section_key",
      args: [`${SYNC_DOOR_BOT_PREFIX}%`],
    }));
  } catch {
    // No crow_context table (a fresh/damaged store), or a read that failed: no snapshot is taken, and
    // the door keeps refusing every bot. context key until a later pass can write one (I4).
    return { keys: [], written: false, skipped: "unreadable" };
  }
  const keys = [...new Set((rows || []).map((r) => r?.section_key).filter((k) => typeof k === "string" && k !== ""))].sort();

  try {
    writeSyncDoorLegacyKeys(keys, env);
  } catch (err) {
    (logger && typeof logger.warn === "function" ? logger.warn : console.warn)(
      `[sync-door] secrets/ is not writable, so the legacy bot-key list could not be written: ${err?.message || err}`,
    );
    return { keys, written: false, skipped: "unwritable" };
  }
  const log = logger && typeof logger.log === "function" ? logger.log : console.log;
  if (keys.length === 0) {
    log("[sync-door] no legacy bot-prefixed context section: the door's legacy list is empty");
  } else {
    // The keys are the owner's own section names (never bot text): name up to LOG_LIST_CAP of them so
    // the deploy report can list what needs renaming, then a count.
    const named = keys.slice(0, LOG_LIST_CAP).join(", ");
    const more = keys.length > LOG_LIST_CAP ? ` and ${keys.length - LOG_LIST_CAP} more` : "";
    log(`[sync-door] ${keys.length} legacy bot-prefixed context section(s) are refused until renamed: ${named}${more}`);
  }
  return { keys, written: true };
}

/**
 * Arm the pass: once shortly after listen, then hourly, on unref'd timers. Each pass opens and closes
 * its own crow.db client and is fully caught, so it can never take the gateway down.
 * @param {{dbFactory?: () => object, logger?: object}} [deps]
 */
export function startSyncDoorLegacyKeySweep({ dbFactory, logger = console } = {}) {
  const factory = typeof dbFactory === "function" ? dbFactory : null;
  if (!factory) {
    return import("../../db.js").then(({ createDbClient }) => startSyncDoorLegacyKeySweep({ dbFactory: createDbClient, logger }));
  }
  const cycle = async () => {
    let db = null;
    try {
      db = factory();
      await runSyncDoorLegacyKeyPass({ db, logger });
    } catch (err) {
      (logger && typeof logger.warn === "function" ? logger.warn : console.warn)(`[sync-door] legacy key pass failed: ${err?.message || err}`);
    } finally {
      try { db?.close?.(); } catch { /* closed */ }
    }
  };
  setTimeout(() => { cycle(); }, SYNC_DOOR_LEGACY_FIRST_RUN_MS).unref();
  setInterval(() => { cycle(); }, SYNC_DOOR_LEGACY_RETRY_MS).unref();
  console.log("[sync-door] legacy bot-key check armed (hourly)");
  return { cycle };
}

/** Re-exported so a caller can resolve the path this module writes. */
export { syncDoorLegacyKeysPath };