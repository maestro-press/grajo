/**
 * Box files, phase 2a: the file checks every gateway-only Box record is read and written under.
 *
 * The pending requests (`<CROW_HOME>/secrets/box-files-pending/`) and the seen-version ledger
 * (`<CROW_HOME>/secrets/box-files-seen.json`) live in `secrets/` because `crow.db` is bot-writable and
 * a pending Box write must not be. The rules are phase 1's credential file's (`./secrets.js`), applied
 * to each of these paths: a directory that must be a REAL directory this user owns at mode 0700, and a
 * file opened `O_NOFOLLOW` and judged ON THE DESCRIPTOR that was opened — this user's, no group/other
 * bits, capped in size. Nothing here repairs what it finds: a record another principal could swap is
 * not a record.
 *
 * Writes are atomic (0600 temp + fsync + rename + fsync the directory), so a crash leaves the old file
 * or the new one and never half of either.
 */
import {
  closeSync, constants as fsConstants, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync,
  readSync, renameSync, unlinkSync, writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";

/** A directory the reader will use: a real directory, this user's, mode 0700. */
export function trustedDir(dir) {
  let st;
  try {
    st = lstatSync(dir);
  } catch (err) {
    if (err && err.code === "ENOENT") return { dir: null, reason: "missing" };
    return { dir: null, reason: "unsafe_dir" };
  }
  if (st.isSymbolicLink && st.isSymbolicLink()) return { dir: null, reason: "unsafe_dir" };
  if (typeof st.isDirectory !== "function" || !st.isDirectory()) return { dir: null, reason: "unsafe_dir" };
  if (typeof process.getuid === "function" && Number(st.uid) !== process.getuid()) return { dir: null, reason: "unsafe_dir" };
  if ((Number(st.mode) & 0o777) !== 0o700) return { dir: null, reason: "unsafe_dir" };
  return { dir, reason: null };
}

/**
 * Make `dir` exist at 0700, or refuse it. An existing directory is never loosened: a directory this
 * user already has at a looser mode is refused by `trustedDir` at read time, and tightening it here
 * would hide that.
 */
export function ensureTrustedDir(dir) {
  let st = null;
  try {
    st = lstatSync(dir);
  } catch (err) {
    if (!err || err.code !== "ENOENT") throw err;
  }
  if (!st) {
    mkdirSync(dir, { recursive: false, mode: 0o700 });
    return dir;
  }
  const trusted = trustedDir(dir);
  if (!trusted.dir) throw new Error(`box-files: ${dir} cannot be used (${trusted.reason})`);
  return dir;
}

/** One file's bytes, through ONE opened descriptor (see the module header). */
export function readSecretBytes(path, { maxBytes = 64 * 1024 } = {}) {
  let fd;
  try {
    try {
      fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    } catch (err) {
      if (err && err.code === "ENOENT") return { bytes: null, reason: "missing" };
      return { bytes: null, reason: "unsafe_file" };
    }
    let st;
    try {
      st = fstatSync(fd);
    } catch {
      return { bytes: null, reason: "unsafe_file" };
    }
    if (!st.isFile()) return { bytes: null, reason: "unsafe_file" };
    if (typeof process.getuid === "function" && Number(st.uid) !== process.getuid()) return { bytes: null, reason: "unsafe_file" };
    if ((Number(st.mode) & 0o077) !== 0) return { bytes: null, reason: "unsafe_file" };
    if (Number(st.size) > maxBytes) return { bytes: null, reason: "too_large" };
    const buf = Buffer.alloc(Number(st.size));
    let off = 0;
    while (off < buf.length) {
      const read = readSync(fd, buf, off, buf.length - off, off);
      if (read <= 0) break;
      off += read;
    }
    return { bytes: buf.subarray(0, off), reason: null };
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* already closed */ }
    }
  }
}

/** One JSON file, by the rules above. `reason` is "missing" | "unsafe_file" | "too_large" | "invalid". */
export function readSecretJson(path, { maxBytes = 64 * 1024 } = {}) {
  const read = readSecretBytes(path, { maxBytes });
  if (read.bytes === null) return { value: null, raw: null, reason: read.reason };
  const raw = read.bytes.toString("utf8");
  try {
    return { value: JSON.parse(raw), raw, reason: null };
  } catch {
    return { value: null, raw, reason: "invalid" };
  }
}

/** Write a whole file atomically: 0600 temp, fsynced, renamed over the old name, directory fsynced. */
export function writeSecretFileAtomic(path, body, { mode = 0o600 } = {}) {
  const dir = dirname(path);
  const tmp = join(dir, `.${randomBytes(6).toString("hex")}.tmp`);
  let fd;
  try {
    fd = openSync(tmp, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, mode);
    try {
      writeSync(fd, body);
      fsyncSync(fd);
      fchmodSync(fd, mode);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* already gone */ }
    throw err;
  }
  try {
    const dfd = openSync(dir, fsConstants.O_RDONLY);
    try { fsyncSync(dfd); } finally { closeSync(dfd); }
  } catch { /* best effort: the file itself was fsynced */ }
}

/** Remove a file if it is there; answers whether one was removed. */
export function removeSecretFile(path) {
  try {
    unlinkSync(path);
    return true;
  } catch (err) {
    if (err && err.code === "ENOENT") return false;
    throw err;
  }
}