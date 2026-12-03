/**
 * Pre-listen boot (F1 §2.3, §2.7 step 1): derive `K_sync` and write `secrets/sync-outbox.key`.
 *
 * `K_sync = HKDF-SHA256(master, salt = "", info = "sync:outbox")`, derived from
 * `<CROW_HOME>/secrets/token-hmac.key` through token-mac's own loader (`ensureKey`) — the loader
 * every other keyed verifier uses, so a first boot creates the MASTER exactly where it always was.
 *
 * THIS MODULE NEVER CREATES A MASTER KEY. It asks `ensureKey({ allowCreate: false })`, so a box
 * with no token-mac key refuses here (`TOKEN_MAC_KEY_MISSING`) and nothing is written: the master is
 * the token-mac boot converter's business, and a derived key minted from a key nobody else has would
 * verify nowhere. On a real boot this step runs AFTER that converter (F1's era converter, T6).
 *
 * Nothing here can be reached by a bot: it imports the master's loader, which is host-only
 * (`tests/bot-seed-import-guard.test.js`). Bot-loadable code never imports it; a stdio process reads
 * the ALREADY DERIVED file through `servers/shared/sync-outbox-key.js`.
 */
import { ensureKey } from "../../shared/token-mac.js";
import {
  deriveSyncOutboxKey, readSyncOutboxKeyFile, syncOutboxKeyId, syncOutboxKeyPath, writeSyncOutboxKeyFile,
} from "../../shared/sync-outbox-key.js";

/** The key-location seams token-mac takes (the master key's own location). */
function masterLocation(opts = {}) {
  const out = {};
  for (const key of ["crowHome", "path", "statePath"]) if (opts[key] !== undefined) out[key] = opts[key];
  return out;
}

/**
 * Derive the outbox key and make `secrets/sync-outbox.key` hold it ("rewritten if it differs", so a
 * key reset propagates on the next boot and an unchanged one costs one read).
 *
 * @param {{crowHome?: string, path?: string, statePath?: string, derivedPath?: string}} [opts]
 * @returns {{path: string, written: boolean, keyId: string, masterKeyId: string}}
 * @throws {import("../../shared/token-mac.js").TokenMacKeyError} when there is no usable master key
 *   (this module never creates one), and when `secrets/` cannot be written.
 */
export function ensureSyncOutboxKey(opts = {}) {
  const location = masterLocation(opts);
  const master = ensureKey({ ...location, allowCreate: false });
  const key = deriveSyncOutboxKey(master.secret);
  const path = syncOutboxKeyPath({ ...location, path: opts.derivedPath });
  const existing = readSyncOutboxKeyFile(path);
  const written = !(existing.state === "ok" && existing.key.equals(key));
  if (written) writeSyncOutboxKeyFile(path, key);
  return { path, written, keyId: syncOutboxKeyId(key), masterKeyId: master.id };
}

/**
 * The boot step itself: one line either way, never a throw, so a boot that cannot derive the key
 * still starts (every sealed write then refuses, which is the fail-closed answer).
 *
 * @param {{crowHome?: string, path?: string, statePath?: string, derivedPath?: string,
 *          log?: (line: string) => void, warn?: (line: string) => void}} [opts]
 * @returns {{ok: boolean, path?: string, written?: boolean, keyId?: string, reason?: string}}
 */
export function syncOutboxKeyAtBoot(opts = {}) {
  const log = typeof opts.log === "function" ? opts.log : (line) => console.log(line);
  const warn = typeof opts.warn === "function" ? opts.warn : (line) => console.warn(line);
  try {
    const res = ensureSyncOutboxKey(opts);
    log(res.written
      ? `[sync-outbox] derived the sync outbox key into ${res.path} (key ${res.keyId})`
      : `[sync-outbox] sync outbox key ${res.keyId} is already in place at ${res.path}`);
    return { ok: true, ...res };
  } catch (err) {
    warn(`[sync-outbox] could not derive the sync outbox key (${err?.code || err?.message || "error"}); nothing is sealed until it can be derived`);
    return { ok: false, reason: String(err?.code || "error") };
  }
}