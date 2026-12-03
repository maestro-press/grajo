/**
 * The HOST LEDGER engine: one file, hardened — the shared machinery behind every sealed host-side
 * record Crow keeps OUTSIDE crow.db.
 *
 * WHY A FILE AT ALL. These records decide authority that a contained bot must not be able to write:
 * S26's per-job generations (`secrets/bot-job-generations.json`) and (F1) the sync outbox ledger
 * (`secrets/sync-outbox-generations.json`) plus the sync door ledger (`secrets/sync-door.json`).
 * crow.db is bound read-write into every contained bot; `<CROW_HOME>/secrets/` is not. So the
 * record is a JSON file in the 0700 secrets dir, written 0600, with:
 *
 *   - a HARDENED READER: opened `O_NOFOLLOW` and judged from the open fd — a regular file, this
 *     user's, no group/other bits, at most `maxBytes`. Anything else is `unsafe`, which every
 *     caller treats as a refusal (never as "empty"), so a symlink planted in `secrets/` cannot
 *     point the record at a file a bot wrote.
 *   - an `O_EXCL` CROSS-PROCESS LOCK (`<file>.lock`, 0600, holding the holder's pid): the gateway,
 *     a bridge tick and an owner CLI all write this file. A lock abandoned by a crashed writer is
 *     taken over after `HOST_LEDGER_LOCK_STALE_MS`, by RENAMING it aside and comparing the renamed
 *     inode with the one that was judged stale — two takers can both rename, but only the one that
 *     moved the stale inode proceeds, so the loser never deletes a fresh lock. A symlink (or any
 *     non-regular entry) at the lock path is never stale and never removed.
 *   - an ATOMIC WRITE: a 0600 temp file in the same directory, fsynced, renamed over the target,
 *     then the directory fsynced. A reader (or a crash) never sees a torn file.
 *   - the MISSING-FILE RULE: ENOENT is "no file yet", and a caller may create it (`allowCreate`)
 *     only while its own era has not begun. After that, a missing file is restored from backups,
 *     never started over — starting over would reset a never-lowered counter and forget every live
 *     entry.
 *
 * WHAT THIS MODULE DOES NOT KNOW: the record's SCHEMA. Each caller supplies `parse(doc, meta)` and,
 * from its mutation, the `doc` to persist — so the engine owns exactly the four properties above and
 * nothing about generations, entries or high-water marks.
 *
 * The critical section is SYNCHRONOUS (no await inside `mutate`): the lock blocks the event loop for
 * up to ~2 s while contended, so this is a boot / write path, never a hot read loop. Callers that
 * need a shorter budget (the gateway's schedule writer) pass `lock: { attempts, sleepMs }`.
 */
import {
  closeSync, constants as fsConstants, fstatSync, fsyncSync, linkSync, lstatSync, openSync,
  readSync, renameSync, unlinkSync, writeSync,
} from "node:fs";
import { dirname } from "node:path";
import { randomBytes } from "node:crypto";
import { ensureSecretsDir } from "./secrets-dir.js";

/** The size cap of a ledger file (S26's number: an entry is ~150 bytes; spent ones are pruned). */
export const HOST_LEDGER_MAX_BYTES = 8 * 1024 * 1024;
/** A lock older than this was abandoned by a writer that crashed. */
export const HOST_LEDGER_LOCK_STALE_MS = 30 * 1000;
/** Lock acquisition attempts (~5 ms apart) before a writer gives up and throws. */
export const HOST_LEDGER_LOCK_ATTEMPTS = 400;
export const HOST_LEDGER_LOCK_SLEEP_MS = 5;

/** A coded failure of the FILE (never of a record). */
export class HostLedgerError extends Error {
  constructor(code, message, cause) {
    super(message, cause ? { cause } : undefined);
    this.name = "HostLedgerError";
    this.code = code;
  }
}

/** `<file>.lock`: the cross-process lock that sits beside the ledger. */
export function ledgerLockPath(path) {
  return `${path}.lock`;
}

/**
 * Read one ledger file, hardened (see the header). Never throws for absence or damage:
 *
 * @param {string} path
 * @param {{ label?: string, maxBytes?: number, unreadableCode?: string, uid?: number|null }} [opts]
 * @returns {{path: string, exists: boolean, corrupt: boolean, unsafe: boolean, doc: object|null}}
 *   `exists: false` — ENOENT (nothing there yet); `unsafe: true` — present but not a private
 *   regular file of ours (or past the cap), so nothing was parsed; `corrupt: true` — not JSON, or
 *   JSON that is not an object. A read error OTHER than ENOENT is thrown (`unreadableCode`): "we
 *   could not read it" is never reported as "there is no ledger".
 */
export function readLedgerFile(path, {
  label = "ledger",
  maxBytes = HOST_LEDGER_MAX_BYTES,
  unreadableCode = "HOST_LEDGER_UNREADABLE",
  uid = typeof process.getuid === "function" ? process.getuid() : null,
} = {}) {
  let raw;
  let fd = null;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes || (st.mode & 0o077) !== 0 || (uid !== null && st.uid !== uid)) {
      return { path, exists: true, corrupt: false, unsafe: true, doc: null };
    }
    const buf = Buffer.alloc(st.size);
    let off = 0;
    while (off < st.size) {
      const n = readSync(fd, buf, off, st.size - off, off);
      if (n <= 0) break;
      off += n;
    }
    raw = buf.subarray(0, off).toString("utf8");
  } catch (err) {
    if (err.code === "ENOENT") return { path, exists: false, corrupt: false, unsafe: false, doc: null };
    // A symlink loop / too many links: the entry is not the file we write.
    if (err.code === "ELOOP" || err.code === "EMLINK") {
      return { path, exists: true, corrupt: false, unsafe: true, doc: null };
    }
    throw new HostLedgerError(unreadableCode, `${label} ${path} could not be read: ${err.message}`, err);
  } finally {
    if (fd !== null) { try { closeSync(fd); } catch { /* closed */ } }
  }
  let doc;
  try {
    doc = JSON.parse(raw);
  } catch {
    return { path, exists: true, corrupt: true, unsafe: false, doc: null };
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    return { path, exists: true, corrupt: true, unsafe: false, doc: null };
  }
  return { path, exists: true, corrupt: false, unsafe: false, doc };
}

/**
 * Write one ledger file ATOMICALLY: 0600 temp beside it, fsync, rename over the target, fsync the
 * directory (best effort). Throws when the secrets dir cannot be written — the caller logs it; the
 * engine never half-writes.
 */
export function writeLedgerFile(path, doc) {
  ensureSecretsDir(dirname(path));
  const body = JSON.stringify(doc) + "\n";
  const tmp = `${path}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  const fd = openSync(tmp, "wx", 0o600);
  try {
    writeSync(fd, body);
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

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Take over a lock an abandoned writer left behind, without letting two takers both "win".
 *
 * The stale lock is never unlinked in place: it is RENAMED aside first and the renamed inode is
 * compared with the one that was judged stale. Two takers can both rename, but only the one whose
 * renamed entry IS the stale inode proceeds; an inode mismatch means a fresh lock was displaced, so
 * the take-over is abandoned and the lock is put back by `link` (which never clobbers an existing
 * path). The caller then simply retries `O_EXCL`. lstat, never stat: a symlink or any non-regular
 * entry at the lock path is not a lock this engine writes.
 */
function takeOverStaleLock(lockPath, staleMs) {
  let stale;
  try { stale = lstatSync(lockPath); } catch { return false; }
  if (!stale.isFile()) return false;
  if (Date.now() - stale.mtimeMs <= staleMs) return false;
  const aside = `${lockPath}.stale-${process.pid}-${randomBytes(4).toString("hex")}`;
  try { renameSync(lockPath, aside); } catch { return false; }
  let moved;
  try { moved = lstatSync(aside); } catch { return false; }
  if (moved.ino !== stale.ino || moved.dev !== stale.dev) {
    try { linkSync(aside, lockPath); } catch { /* superseded: the path is occupied again */ }
    try { unlinkSync(aside); } catch { /* already gone */ }
    return false;
  }
  try { unlinkSync(aside); } catch { /* the O_EXCL retry decides */ }
  return true;
}

/**
 * Hold the ledger's cross-process lock while `fn` runs and return its value.
 *
 * The callback MUST be synchronous (the lock is held across it and the file's read-modify-write has
 * to be one critical section). Acquisition retries a bounded number of times and then throws
 * `lockedCode` (default `HOST_LEDGER_LOCKED`).
 */
export function withLedgerLock(path, fn, {
  label = "ledger",
  lockedCode = "HOST_LEDGER_LOCKED",
  staleMs = HOST_LEDGER_LOCK_STALE_MS,
  attempts = HOST_LEDGER_LOCK_ATTEMPTS,
  sleepMs = HOST_LEDGER_LOCK_SLEEP_MS,
} = {}) {
  const lockPath = ledgerLockPath(path);
  ensureSecretsDir(dirname(path));
  let fd = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      fd = openSync(lockPath, "wx", 0o600);
      break;
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      if (takeOverStaleLock(lockPath, staleMs)) continue; // the stale lock is gone: retry O_EXCL at once
      sleepSync(sleepMs);
    }
  }
  if (fd === null) {
    throw new HostLedgerError(lockedCode, `${label} ${path} is locked by another process (${lockPath})`);
  }
  try {
    try { writeSync(fd, JSON.stringify({ pid: process.pid, ts: new Date().toISOString() })); } catch { /* the file IS the lock */ }
    return fn();
  } finally {
    try { closeSync(fd); } catch { /* closed */ }
    try { unlinkSync(lockPath); } catch { /* already gone */ }
  }
}

/**
 * Read-modify-write a ledger file UNDER its lock, with the missing-file rule.
 *
 * @param {string} path
 * @param {(state: any, meta: {path: string, exists: boolean}) => ({write: false, value?: any} | {doc: object, value?: any})} mutate
 *   The caller's mutation. Returning `{write: false}` changes nothing on disk (and writes no temp
 *   file); otherwise `doc` is what lands, atomically.
 * @param {object} opts
 * @param {(doc: object|null, meta: {path: string, exists: boolean}) => ({corrupt?: boolean, state: any})} opts.parse
 *   The caller's SCHEMA. `doc` is null when there is no file. `corrupt: true` refuses the write and
 *   leaves the file untouched.
 * @param {boolean} [opts.allowCreate] May a MISSING file be created by this call? True only before
 *   the caller's era has begun (the boot seed, and a writer on a pre-era box).
 * @param {(path: string) => void} [opts.onMissing] The caller's one loud line, run before the
 *   `missing` refusal ("restore it from the instance's backups").
 * @param {{unreadable?: string, corrupt?: string, missing?: string, locked?: string}} [opts.codes]
 * @param {{attempts?: number, sleepMs?: number, staleMs?: number}} [opts.lock] lock tuning (tests,
 *   and a caller with a shorter budget than the default ~2 s)
 * @returns {any} the mutation's `value`
 */
export function updateLedger(path, mutate, opts = {}) {
  const { parse, allowCreate = false, label = "ledger", onMissing = null, lock = {}, maxBytes = HOST_LEDGER_MAX_BYTES } = opts;
  if (typeof parse !== "function") throw new TypeError("updateLedger needs a parse(doc, meta) function");
  if (typeof mutate !== "function") throw new TypeError("updateLedger needs a mutate(state, meta) function");
  const codes = {
    unreadable: "HOST_LEDGER_UNREADABLE",
    corrupt: "HOST_LEDGER_CORRUPT",
    missing: "HOST_LEDGER_MISSING",
    locked: "HOST_LEDGER_LOCKED",
    ...(opts.codes || {}),
  };
  return withLedgerLock(path, () => {
    const st = readLedgerFile(path, { label, maxBytes, unreadableCode: codes.unreadable });
    if (st.unsafe || st.corrupt) {
      throw new HostLedgerError(
        codes.corrupt,
        `${label} ${path} is ${st.unsafe ? "not a private regular file" : "corrupt"}; left untouched`,
      );
    }
    if (!st.exists && !allowCreate) {
      try { if (typeof onMissing === "function") onMissing(path); } catch { /* the line is best effort */ }
      throw new HostLedgerError(codes.missing, `${label} ${path} is missing; restore it from the instance's backups`);
    }
    const parsed = parse(st.exists ? st.doc : null, { path, exists: st.exists });
    if (!parsed || parsed.corrupt) {
      throw new HostLedgerError(codes.corrupt, `${label} ${path} is corrupt; left untouched`);
    }
    const res = mutate(parsed.state, { path, exists: st.exists });
    if (!res || res.write === false) return res ? res.value : undefined;
    if (!res.doc || typeof res.doc !== "object" || Array.isArray(res.doc)) {
      throw new TypeError("updateLedger: a mutation that writes must return the doc to persist");
    }
    writeLedgerFile(path, res.doc);
    return res.value;
  }, { label, lockedCode: codes.locked, ...lock });
}