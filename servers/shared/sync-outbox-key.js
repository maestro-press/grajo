/**
 * The sync outbox's derived key FILE: `K_sync`, read and written.
 *
 * F1's design (§2.3) derives one key for the sync outbox, `K_sync = HKDF-SHA256(master, salt = "",
 * info = "sync:outbox")`, from the master in `secrets/token-hmac.key`, and stores the RESULT as 32
 * raw bytes in `<CROW_HOME>/secrets/sync-outbox.key` (0600, in the 0700 secrets dir).
 *
 * WHY A DERIVED KEY. Only the GATEWAY derives and writes it (`servers/gateway/boot/sync-outbox-key.js`,
 * which reads the master through token-mac's loader). Everything that seals an outbox row — the
 * gateway, the owner CLIs, an owner's stdio process whose writes are queued — reads THIS file and
 * nothing else. So no stdio process ever loads the master, and a key reset
 * (`node scripts/token-hmac.mjs --reset`) re-derives it: rows sealed under the old key then fail
 * verification and are held for owner review, never silently accepted.
 *
 * THIS MODULE IMPORTS NO KEY LOADER. It never reads `token-hmac.key`, never calls `ensureKey` and
 * can never create a master — that is the gateway boot module's job, and the whole point of the
 * split (a stdio process's import graph must not contain the master's loader at all).
 *
 * The file is read HARDENED, exactly like the ledger engine reads its own state: opened `O_NOFOLLOW`
 * and judged from the open fd — a regular file, this user's, no group/other bits, exactly 32 bytes.
 * Anything else is `invalid`, never "no key": a symlink planted in `secrets/` cannot point the MAC
 * at a key a bot wrote.
 */
import {
  closeSync, constants as fsConstants, fstatSync, fsyncSync, openSync, readSync, renameSync,
  unlinkSync, writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { createHash, hkdfSync, randomBytes } from "node:crypto";
import { resolveCrowHome } from "./crow-home.js";
import { ensureSecretsDir } from "./secrets-dir.js";

/** The HKDF `info` that domains the derived key (design §2.3). */
export const SYNC_OUTBOX_KDF_INFO = "sync:outbox";
/** `K_sync` is 32 bytes, stored raw. */
export const SYNC_OUTBOX_KEY_BYTES = 32;
/** The file's name inside the secrets dir. */
export const SYNC_OUTBOX_KEY_FILENAME = "sync-outbox.key";

/** `<CROW_HOME>/secrets/sync-outbox.key` (or an explicit `secretsDir` / `path` seam). */
export function syncOutboxKeyPath({ path, secretsDir, crowHome } = {}) {
  if (path) return path;
  return join(secretsDir || join(crowHome || resolveCrowHome(), "secrets"), SYNC_OUTBOX_KEY_FILENAME);
}

/** `K_sync = HKDF-SHA256(master, salt = "", info = "sync:outbox")` — 32 bytes. */
export function deriveSyncOutboxKey(masterSecret) {
  if (!masterSecret || typeof masterSecret.length !== "number" || masterSecret.length === 0) {
    throw new TypeError("deriveSyncOutboxKey needs the master key's bytes");
  }
  return Buffer.from(
    hkdfSync("sha256", Buffer.from(masterSecret), Buffer.alloc(0), Buffer.from(SYNC_OUTBOX_KDF_INFO, "utf8"), SYNC_OUTBOX_KEY_BYTES),
  );
}

/**
 * The key ID an `h1.` MAC minted with `K_sync` carries: the first 16 hex of sha256(key), so two
 * different derived keys never share one and a MAC minted before a key reset reads as FOREIGN (held
 * for review) rather than as a mismatch.
 */
export function syncOutboxKeyId(key) {
  return createHash("sha256").update(Buffer.from(key)).digest("hex").slice(0, 16);
}

/**
 * Read the derived key file, hardened (see the header).
 * @returns {{state: "ok"|"missing"|"invalid", key: Buffer|null}} `missing` only for ENOENT; every
 *   other refusal (a symlink, a directory, another uid, group/other bits, a wrong length, a read
 *   error) is `invalid`.
 */
export function readSyncOutboxKeyFile(path, { uid = typeof process.getuid === "function" ? process.getuid() : null } = {}) {
  let fd = null;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    const st = fstatSync(fd);
    if (!st.isFile() || st.size !== SYNC_OUTBOX_KEY_BYTES || (st.mode & 0o077) !== 0 || (uid !== null && st.uid !== uid)) {
      return { state: "invalid", key: null };
    }
    const key = Buffer.alloc(SYNC_OUTBOX_KEY_BYTES);
    let off = 0;
    while (off < key.length) {
      const n = readSync(fd, key, off, key.length - off, off);
      if (n <= 0) break;
      off += n;
    }
    if (off !== key.length) return { state: "invalid", key: null };
    return { state: "ok", key };
  } catch (err) {
    return { state: err.code === "ENOENT" ? "missing" : "invalid", key: null };
  } finally {
    if (fd !== null) { try { closeSync(fd); } catch { /* closed */ } }
  }
}

/**
 * Write the derived key file atomically: a 0600 temp beside it, fsync, rename over the target, then
 * fsync the directory. A rename REPLACES whatever was at the path (a symlink included) rather than
 * writing through it, so a planted link can never receive a key byte.
 */
export function writeSyncOutboxKeyFile(path, key) {
  if (!key || key.length !== SYNC_OUTBOX_KEY_BYTES) {
    throw new TypeError(`sync outbox key must be ${SYNC_OUTBOX_KEY_BYTES} bytes`);
  }
  ensureSecretsDir(dirname(path));
  const tmp = `${path}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  const fd = openSync(tmp, "wx", 0o600);
  try {
    writeSync(fd, Buffer.from(key));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmp, path);
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* already gone */ }
    throw err;
  }
  try {
    const dfd = openSync(dirname(path), "r");
    fsyncSync(dfd);
    closeSync(dfd);
  } catch { /* best effort */ }
}

/**
 * Write `key` at `path` only when the file does not already hold exactly it.
 * @returns {boolean} true when the file was (re)written
 */
export function writeSyncOutboxKeyIfChanged(path, key) {
  const existing = readSyncOutboxKeyFile(path);
  if (existing.state === "ok" && existing.key.equals(Buffer.from(key))) return false;
  writeSyncOutboxKeyFile(path, key);
  return true;
}