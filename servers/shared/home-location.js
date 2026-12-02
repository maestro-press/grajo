/**
 * The HOME LOCATION — the owner's street, city, region and postal code — as the gateway needs it
 * (For You's weather falls back to the home city when the owner has saved no weather city).
 *
 * It lives at `<CROW_HOME>/secrets/home-location.json`:
 *
 *   { v: 1, street, city, region, postal, updated_at }
 *
 * WHY the file and not a setting: `crow.db` is bound READ-WRITE into every contained bot, so a
 * home address stored there is a value a bot could rewrite (or read). The secrets directory is
 * never bound into a sandbox. The file format is deliberately small and flat: every field is a
 * string (empty allowed), at least one of `city`/`postal` must be non-empty, `street` is capped at
 * 200 characters and every other field at 80, the whole file at 4096 bytes, and no field may carry
 * a control character — an address is one line of text per part, never a place to smuggle bytes.
 *
 * The read rules are copied from `servers/shared/bot-storage-key.js`, and for the same reason:
 * the DIRECTORY must be a real (not symlinked) directory this user alone owns at mode 0700 exactly,
 * and the FILE must be a regular file this user alone can read (no group/other bits), reached
 * without a symlink (`O_NOFOLLOW`) and fstat'ed on the descriptor that was opened — so the file
 * judged is the file read even if the path is replaced a moment later. Nothing here repairs
 * anything: a directory someone loosened is a refusal, never a chmod.
 *
 * HOST-SIDE ONLY (see tests/bot-seed-import-guard.test.js): it imports node builtins and nothing
 * else — no database, no gateway module — so nothing it pulls in could open crow.db. It never
 * caches: every call reads the file, so an operator's edit lands on the next read.
 *
 * A FAULT CARRIES A CODE AND NOTHING ELSE. `{fault: "file_mode"}`, never the text it read: the
 * address must not end up in a log line through an error object.
 */

import {
  chmodSync, closeSync, constants as fsConstants, fstatSync, fsyncSync, lstatSync, mkdirSync,
  openSync, readSync, renameSync, unlinkSync, writeSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";

/** The file's name inside `<CROW_HOME>/secrets`. */
export const HOME_LOCATION_FILE = "home-location.json";
/** A home location is a few hundred bytes; anything this large is not one. */
export const HOME_LOCATION_MAX_BYTES = 4096;
/** The street is the long field; every other part is a name or a code. */
export const HOME_LOCATION_STREET_MAX = 200;
export const HOME_LOCATION_FIELD_MAX = 80;
/** The record's version (`v`); a file of another version is not read as this one. */
export const HOME_LOCATION_VERSION = 1;

const SECRETS_MODE = 0o700;
const FILE_MODE = 0o600;
/** C0, DEL and C1: an address part is one line of printable text. */
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;
/** The fields, in the order they are joined, with each one's length cap. */
const FIELDS = Object.freeze([
  ["street", HOME_LOCATION_STREET_MAX],
  ["city", HOME_LOCATION_FIELD_MAX],
  ["region", HOME_LOCATION_FIELD_MAX],
  ["postal", HOME_LOCATION_FIELD_MAX],
]);

/** `<CROW_HOME>/secrets/home-location.json`. */
export function homeLocationPath(crowHome) {
  return join(String(crowHome), "secrets", HOME_LOCATION_FILE);
}

/** The home a caller passed, or null when it passed none (never a guess at this box's home). */
function resolveHome(crowHome) {
  const home = typeof crowHome === "function" ? crowHome() : crowHome;
  return typeof home === "string" && home !== "" ? home : null;
}

/**
 * The secrets directory, judged: a real directory (a symlink is refused, so the file it holds
 * cannot be moved elsewhere without notice), this user's, mode 0700 exactly.
 * @returns {{dir: string|null, fault: string|null}} `dir` null with no fault means "absent".
 */
function statSecretsDir(home) {
  const dir = join(home, "secrets");
  let st;
  try {
    st = lstatSync(dir); // lstat, never stat: a symlinked secrets dir is refused, not followed
  } catch (err) {
    if (err && err.code === "ENOENT") return { dir: null, fault: null };
    return { dir: null, fault: "not_dir" };
  }
  if (st.isSymbolicLink && st.isSymbolicLink()) return { dir: null, fault: "symlink" };
  if (typeof st.isDirectory !== "function" || !st.isDirectory()) return { dir: null, fault: "not_dir" };
  if (typeof process.getuid === "function" && Number(st.uid) !== process.getuid()) return { dir: null, fault: "dir_owner" };
  if ((Number(st.mode) & 0o777) !== SECRETS_MODE) return { dir: null, fault: "dir_mode" };
  return { dir, fault: null };
}

/**
 * Read the file through ONE opened descriptor: O_NOFOLLOW refuses a symlink at the path, and every
 * check below is made on that descriptor.
 * @returns {{raw: string|null, missing?: true, fault?: string}}
 */
function readLocationFile(path) {
  let fd;
  try {
    try {
      fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    } catch (err) {
      if (err && err.code === "ENOENT") return { raw: null, missing: true };
      if (err && err.code === "ELOOP") return { raw: null, fault: "symlink" };
      return { raw: null, fault: "not_file" };
    }
    let st;
    try {
      st = fstatSync(fd);
    } catch {
      return { raw: null, fault: "not_file" };
    }
    if (!st.isFile()) return { raw: null, fault: "not_file" };
    if (typeof process.getuid === "function" && Number(st.uid) !== process.getuid()) return { raw: null, fault: "file_owner" };
    if ((Number(st.mode) & 0o077) !== 0) return { raw: null, fault: "file_mode" };
    if (Number(st.size) > HOME_LOCATION_MAX_BYTES) return { raw: null, fault: "too_big" };
    const buf = Buffer.alloc(Number(st.size));
    let off = 0;
    while (off < buf.length) {
      const n = readSync(fd, buf, off, buf.length - off, off);
      if (n <= 0) break;
      off += n;
    }
    return { raw: buf.subarray(0, off).toString("utf8") };
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* already closed */ }
    }
  }
}

/** The four trimmed fields of a stored record, or null when `parsed` is not one this store writes. */
function parseLocation(parsed) {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  if (parsed.v !== undefined && Number(parsed.v) !== HOME_LOCATION_VERSION) return null;
  const location = {};
  for (const [key, max] of FIELDS) {
    const raw = parsed[key];
    if (raw !== undefined && typeof raw !== "string") return null;
    const value = String(raw ?? "");
    // Checked before trimming: a trailing newline is still a control character in the file.
    if (CONTROL_CHARS.test(value)) return null;
    const trimmed = value.trim();
    if (trimmed.length > max) return null;
    location[key] = trimmed;
  }
  if (!location.city && !location.postal) return null;
  return location;
}

/**
 * The home location, or why it will not be used.
 *
 * @param {{crowHome?: string|(() => string)}} [opts] the instance's home
 * @returns {{location: {street: string, city: string, region: string, postal: string}}
 *   | {missing: true} | {fault: string}} a fault carries a CODE only, never content.
 */
export function readHomeLocation({ crowHome } = {}) {
  const home = resolveHome(crowHome);
  if (!home) return { missing: true };
  const dir = statSecretsDir(home);
  if (dir.fault) return { fault: dir.fault };
  if (!dir.dir) return { missing: true };

  const file = readLocationFile(homeLocationPath(home));
  if (file.missing) return { missing: true };
  if (file.fault) return { fault: file.fault };

  let parsed;
  try {
    parsed = JSON.parse(file.raw);
  } catch {
    return { fault: "bad_json" };
  }
  const location = parseLocation(parsed);
  if (!location) return { fault: "bad_shape" };
  return { location };
}

/** An invalid write: `.code` names the family, `.reason` the rule, and nothing else travels. */
function invalid(reason) {
  return Object.assign(new Error(`home-location: ${reason}`), { code: "HomeLocationInvalid", reason });
}

/** A directory this store will not write into (code only). */
function dirRefused(fault) {
  return Object.assign(new Error(`home-location: secrets directory refused (${fault})`), { code: "HomeLocationDirRefused", fault });
}

/** The four fields as the file holds them, or a throw naming the rule that failed. */
function validate(fields) {
  const raw = {};
  for (const [key] of FIELDS) {
    const value = fields && fields[key] !== undefined && fields[key] !== null ? String(fields[key]) : "";
    if (CONTROL_CHARS.test(value)) throw invalid("control_chars");
    raw[key] = value;
  }
  const location = {};
  for (const [key, max] of FIELDS) {
    const trimmed = raw[key].trim();
    if (trimmed.length > max) throw invalid("too_long");
    location[key] = trimmed;
  }
  if (!location.city && !location.postal) throw invalid("need_city_or_postal");
  return location;
}

/**
 * `<home>/secrets`, created 0700 when it is absent. An existing one that fails the checks is
 * refused — never repaired, never written through.
 */
function ensureSecretsDir(home) {
  const dir = join(home, "secrets");
  const before = statSecretsDir(home);
  if (before.fault) throw dirRefused(before.fault);
  if (before.dir) return dir;
  let created = false;
  try {
    mkdirSync(dir, { mode: SECRETS_MODE });
    created = true;
  } catch (err) {
    if (err && err.code === "EEXIST") {
      // Someone made it between the check and here: fall through to the re-check below.
    } else if (err && err.code === "ENOENT") {
      // No crow home yet: make it owner-only too, then the directory inside it.
      mkdirSync(home, { recursive: true, mode: SECRETS_MODE });
      mkdirSync(dir, { mode: SECRETS_MODE });
      created = true;
    } else {
      throw dirRefused("not_dir");
    }
  }
  // A directory we just made is ours to tighten (mkdir's mode is masked by the umask); one that
  // was already there is never touched.
  if (created) {
    try { chmodSync(dir, SECRETS_MODE); } catch { /* the re-check below decides */ }
  }
  const after = statSecretsDir(home);
  if (after.fault) throw dirRefused(after.fault);
  if (!after.dir) throw dirRefused("not_dir");
  return dir;
}

function fsyncDir(dir) {
  let fd;
  try {
    fd = openSync(dir, "r");
    fsyncSync(fd);
  } catch { /* not supported here */ } finally {
    if (fd !== undefined) { try { closeSync(fd); } catch { /* already closed */ } }
  }
}

/** Write `data` to `dest` (0600) through a per-writer temp file: fsync, rename, fsync the dir. */
function writeDurable(dest, data) {
  const tmp = `${dest}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    const fd = openSync(tmp, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY, FILE_MODE);
    try {
      writeSync(fd, data);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, dest);
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* never created */ }
    throw err;
  }
  // Belt & suspenders — a rename can keep the temp file's mode, and 0600 is what was intended.
  try { chmodSync(dest, FILE_MODE); } catch { /* already 0600 */ }
  fsyncDir(dirname(dest));
}

/**
 * Save the home location: validated first (nothing is created for an invalid write), then written
 * durably to `<CROW_HOME>/secrets/home-location.json` (0600, in a directory created 0700 if absent).
 *
 * @returns {{street: string, city: string, region: string, postal: string}} the stored location
 */
export function writeHomeLocation({ crowHome } = {}, fields = {}) {
  const home = resolveHome(crowHome);
  if (!home) {
    throw Object.assign(new Error("home-location: no Crow home was resolved"), { code: "HomeLocationUnavailable" });
  }
  const location = validate(fields);
  ensureSecretsDir(home);
  const record = {
    v: HOME_LOCATION_VERSION,
    street: location.street,
    city: location.city,
    region: location.region,
    postal: location.postal,
    updated_at: new Date().toISOString(),
  };
  const data = `${JSON.stringify(record, null, 2)}\n`;
  if (Buffer.byteLength(data) > HOME_LOCATION_MAX_BYTES) throw invalid("too_long");
  writeDurable(homeLocationPath(home), data);
  return location;
}

/**
 * Remove the stored home location. Absent is fine (returns false). A secrets directory that fails
 * the checks is refused, so nothing is unlinked through a path this store would not read.
 */
export function clearHomeLocation({ crowHome } = {}) {
  const home = resolveHome(crowHome);
  if (!home) return false;
  const dir = statSecretsDir(home);
  if (dir.fault) throw dirRefused(dir.fault);
  if (!dir.dir) return false;
  const path = homeLocationPath(home);
  try {
    unlinkSync(path);
  } catch (err) {
    if (err && err.code === "ENOENT") return false;
    throw err;
  }
  fsyncDir(dir.dir);
  return true;
}

const text = (value) => String(value ?? "").trim();

/**
 * `city, region postal` — the same join `fullAddress` makes without the street.
 * Any empty part is dropped with its separator: "Exampletown, EX 00000", "Exampletown", "00000".
 */
export function cityAndPostal(loc) {
  const l = loc || {};
  const city = text(l.city);
  const region = text(l.region);
  const postal = text(l.postal);
  let out = "";
  if (city) out = city;
  if (region) out = out ? `${out}, ${region}` : region;
  if (postal) out = out ? `${out} ${postal}` : postal;
  return out;
}

/** `street, city, region postal`, e.g. "123 Placeholder St, Exampletown, EX 00000". */
export function fullAddress(loc) {
  const street = text(loc && loc.street);
  const line = cityAndPostal(loc);
  if (!street) return line;
  return line ? `${street}, ${line}` : street;
}