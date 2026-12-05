/**
 * Crow Tax — the protection record, kept outside the tax database.
 *
 * WHY IT LIVES HERE. The tax tables live in `crow.db` by default, and every contained bot has
 * that file read-write. Two decisions must not come from it:
 *
 *   - whether plain JSON an older release left in a column may still be sealed (the one-time
 *     window), and
 *   - whether the rows' own seals and the return status are enforced.
 *
 * Neither may be decided by a row, because a row is exactly what a bot can write. So the
 * answer is a small JSON file under the instance's `secrets/` folder — 0700 folder, 0600 file,
 * written atomically — which only the owner's own processes reach:
 *
 *   { "v": 1, "installs": { "<dbId>": <entry> } }
 *
 * `<dbId>` is the sha256 of the main database file's own path (a database with no file, as a
 * test's `:memory:` handle is, gets a random id for the life of that handle). One file can
 * therefore carry several installs' entries. An entry is:
 *
 *   { createdAt, window: "open"|"spent", v2Done, rowSeal, ledgerDone, scrubOwed, scrubDone,
 *     statusV? }
 *
 * `statusV` is the version of each return's own status seal (`{ "<returnId>": <int> }`). It is
 * optional: a file written before it existed is read as having none. It is what makes a copy of
 * an earlier (status, seal, version) triple worthless: the row's version only ever counts up,
 * and a row whose status is behind the version this record holds is refused. One return's
 * entry is merged forward, never replaced.
 *
 * EVERY FIELD ONLY MOVES FORWARD. The booleans go false → true, the counters and each status
 * version only up, and the window only open → spent. `advanceEntry` re-reads under the lock and
 * drops any part of a patch that would go back, so a stale or replayed write can never reopen
 * anything.
 *
 * THE FILE FAILS CLOSED. A file that cannot be read, is not JSON, has the wrong shape, or holds
 * an entry this module cannot make sense of is an error, never an empty record: reading it as
 * "nothing there" would be the same as having no protection at all.
 *
 * ONLY THE THREE PLAIN MESSAGES BELOW ARE EVER SHOWN to the person; a caller that catches
 * `TaxEraError` answers its message as it is.
 */

import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** The record's own version. A file from a later version is refused, not guessed at. */
const VERSION = 1;
const FILE_NAME = "tax-era.json";
/** A file larger than this is not this file. */
const MAX_BYTES = 1024 * 1024;
/** A lock an earlier writer left behind is taken over after this long. */
const LOCK_STALE_MS = 10 * 1000;
const LOCK_ATTEMPTS = 50;
const LOCK_SLEEP_MS = 20;

/** What a person is told, word for word, when the record cannot be used. */
export const ERA_UNREADABLE_MESSAGE =
  "Crow Tax could not read its protection record (secrets/tax-era.json), so saved returns were not opened.";
export const ERA_WRITE_FAILED_MESSAGE =
  "Crow Tax could not update its protection record, so nothing was changed.";
export const ERA_MISSING_MESSAGE =
  "Crow Tax's protection record is missing, but this database already holds saved records. "
  + "Nothing was opened. Restore secrets/tax-era.json from a backup.";
export const KEY_ROWS_MISSING_MESSAGE =
  "Crow Tax's key information for this database is missing, so saved returns were not opened. "
  + "Restore the tax_meta table from a backup.";

/** The record could not be read, written or made sense of. Carries a plain message. */
export class TaxEraError extends Error {
  constructor(message) {
    super(message);
    this.name = "TaxEraError";
  }
}

/**
 * Where the record lives for this instance: `<CROW_HOME or ~/.crow>/secrets/tax-era.json`.
 * `override` is a full path, for a caller that already has one.
 */
export function eraFilePath(env = process.env, override) {
  if (override) return String(override);
  const home = env?.CROW_HOME || join(homedir(), ".crow");
  return join(String(home), "secrets", FILE_NAME);
}

/** One id per database handle: the sha256 of its main file, or a random id for a fileless one. */
const IDS = new WeakMap();

/** The id this database's entry is stored under. */
export async function dbIdOf(db) {
  const known = IDS.get(db);
  if (known) return known;
  let file = "";
  try {
    const rows = (await db.execute("PRAGMA database_list")).rows ?? [];
    const main = rows.find((row) => String(row.name) === "main");
    if (main?.file) file = String(main.file);
  } catch {
    file = "";
  }
  const id = file
    ? createHash("sha256").update(file, "utf8").digest("hex")
    : randomBytes(32).toString("hex");
  IDS.set(db, id);
  return id;
}

/* ------------------------------------------------------------------ the entry */

const WINDOWS = ["open", "spent"];
const FLAGS = ["v2Done", "rowSeal", "ledgerDone"];
const COUNTERS = ["scrubOwed", "scrubDone"];

function counterOf(value) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? n : null;
}

/** The optional map of status versions, or null when it is not one this module can trust. */
function statusVersionMap(raw) {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) return null;
  const out = {};
  for (const [returnId, value] of Object.entries(raw)) {
    const n = counterOf(value);
    if (returnId === "" || n === null) return null;
    out[returnId] = n;
  }
  return out;
}

/**
 * One entry, or null when it is not an entry this module can trust. Every field is required:
 * a record with a field missing is not read as "false", because a shape nothing wrote is a
 * shape something else produced.
 */
function normalizeEntry(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  if (typeof raw.createdAt !== "string" || raw.createdAt === "") return null;
  if (!WINDOWS.includes(raw.window)) return null;
  const entry = { createdAt: raw.createdAt, window: raw.window };
  for (const key of FLAGS) {
    if (typeof raw[key] !== "boolean") return null;
    entry[key] = raw[key];
  }
  for (const key of COUNTERS) {
    const n = counterOf(raw[key]);
    if (n === null) return null;
    entry[key] = n;
  }
  const statusV = statusVersionMap(raw.statusV);
  if (statusV === null) return null;
  entry.statusV = statusV;
  return entry;
}

/** The whole file as it is on disk; `null` when there is none. Throws when it is damaged. */
function readDoc(path) {
  let stat;
  try {
    stat = lstatSync(path);
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    throw new TaxEraError(ERA_UNREADABLE_MESSAGE);
  }
  if (!stat.isFile() || stat.size > MAX_BYTES) throw new TaxEraError(ERA_UNREADABLE_MESSAGE);
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    throw new TaxEraError(ERA_UNREADABLE_MESSAGE);
  }
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new TaxEraError(ERA_UNREADABLE_MESSAGE);
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) throw new TaxEraError(ERA_UNREADABLE_MESSAGE);
  if (Number(doc.v) !== VERSION) throw new TaxEraError(ERA_UNREADABLE_MESSAGE);
  const installs = doc.installs;
  if (!installs || typeof installs !== "object" || Array.isArray(installs)) {
    throw new TaxEraError(ERA_UNREADABLE_MESSAGE);
  }
  return { v: VERSION, installs };
}

/**
 * One database's entry, or null when there is no file or no entry for it. A file that is
 * there but damaged is an error: the caller must not go on as if nothing were recorded.
 */
export function readEntry(path, dbId) {
  const doc = readDoc(path);
  if (!doc) return null;
  const raw = doc.installs[String(dbId)];
  if (raw === undefined) return null;
  const entry = normalizeEntry(raw);
  if (!entry) throw new TaxEraError(ERA_UNREADABLE_MESSAGE);
  return entry;
}

/* --------------------------------------------------------------- the file I/O */

function ensureDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { chmodSync(dir, 0o700); } catch { /* an older folder keeps its mode */ }
}

/** Write the whole file atomically: 0600 temp, fsync, rename, fsync of the folder. A body the
 * reader would refuse (past `MAX_BYTES`) is never written: a record that cannot be read refuses
 * the whole add-on, so an update that could only produce one fails instead, and the record stays
 * at the last size it could be read at. */
function writeDoc(path, doc) {
  ensureDir(dirname(path));
  const body = `${JSON.stringify({ v: VERSION, installs: doc.installs }, null, 2)}\n`;
  if (Buffer.byteLength(body, "utf8") > MAX_BYTES) throw new TaxEraError(ERA_WRITE_FAILED_MESSAGE);
  const tmp = `${path}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  let fd;
  try {
    fd = openSync(tmp, "wx", 0o600);
    writeSync(fd, body);
    fsyncSync(fd);
  } catch {
    if (fd !== undefined) { try { closeSync(fd); } catch { /* already closed */ } }
    try { rmSync(tmp, { force: true }); } catch { /* nothing to remove */ }
    throw new TaxEraError(ERA_WRITE_FAILED_MESSAGE);
  }
  try { closeSync(fd); } catch { /* already closed */ }
  try {
    renameSync(tmp, path);
  } catch {
    try { rmSync(tmp, { force: true }); } catch { /* nothing to remove */ }
    throw new TaxEraError(ERA_WRITE_FAILED_MESSAGE);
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
 * Run `work` with the file to itself: an exclusive-create lock beside it, a bounded wait, and
 * a lock an earlier writer left behind is removed once it is older than ten seconds. The
 * critical section is synchronous, so nothing can interleave inside it.
 */
function withLock(path, work) {
  try {
    ensureDir(dirname(path));
  } catch {
    throw new TaxEraError(ERA_WRITE_FAILED_MESSAGE);
  }
  const lockPath = `${path}.lock`;
  let fd = null;
  for (let attempt = 0; attempt < LOCK_ATTEMPTS && fd === null; attempt += 1) {
    try {
      fd = openSync(lockPath, "wx", 0o600);
    } catch (err) {
      if (err?.code !== "EEXIST") throw new TaxEraError(ERA_WRITE_FAILED_MESSAGE);
      try {
        if (Date.now() - lstatSync(lockPath).mtimeMs > LOCK_STALE_MS) {
          rmSync(lockPath, { force: true });
          continue; // try at once: the stale lock is gone
        }
      } catch { continue; }
      sleepSync(LOCK_SLEEP_MS);
    }
  }
  if (fd === null) throw new TaxEraError(ERA_WRITE_FAILED_MESSAGE);
  try {
    return work();
  } finally {
    try { closeSync(fd); } catch { /* already closed */ }
    try { rmSync(lockPath, { force: true }); } catch { /* already gone */ }
  }
}

/* --------------------------------------------------------------- the two writes */

/** Merge a patch, keeping every field where it already was if the patch would go back. A patch
 * may carry a whole `statusV` map, which is merged key by key and written in this one pass (the
 * seal upgrade hands in every version it collected at once). */
function merged(current, patch) {
  const next = { ...current };
  for (const key of FLAGS) if (patch?.[key] === true) next[key] = true;
  if (patch?.window === "spent") next.window = "spent";
  else if (patch?.window === "open" && current.window !== "spent") next.window = "open";
  for (const key of COUNTERS) {
    const n = counterOf(patch?.[key]);
    if (n !== null && n > next[key]) next[key] = n;
  }
  const statusV = { ...(current.statusV ?? {}) };
  const asked = patch?.statusV && typeof patch.statusV === "object" && !Array.isArray(patch.statusV) ? patch.statusV : {};
  for (const [returnId, value] of Object.entries(asked)) {
    const n = counterOf(value);
    if (returnId !== "" && n !== null && n > (statusV[returnId] ?? 0)) statusV[returnId] = n;
  }
  next.statusV = statusV;
  return next;
}

const sameStatusV = (a, b) => {
  const left = Object.keys(a ?? {});
  const right = Object.keys(b ?? {});
  return left.length === right.length && left.every((key) => a[key] === b[key]);
};

const sameEntry = (a, b) => FLAGS.every((key) => a[key] === b[key])
  && COUNTERS.every((key) => a[key] === b[key])
  && sameStatusV(a.statusV, b.statusV)
  && a.window === b.window
  && a.createdAt === b.createdAt;

/**
 * Make this database's entry, unless one is already there — another process may have made it
 * first, and its entry is the one handed back. Throws when the file is damaged or cannot be
 * written.
 */
export function createEntryIfAbsent(path, dbId, initial = {}) {
  return withLock(path, () => {
    const doc = readDoc(path);
    const id = String(dbId);
    const existing = doc?.installs?.[id];
    if (existing !== undefined) {
      const entry = normalizeEntry(existing);
      if (!entry) throw new TaxEraError(ERA_UNREADABLE_MESSAGE);
      return entry;
    }
    const entry = normalizeEntry({
      createdAt: new Date().toISOString(),
      window: "open",
      v2Done: false,
      rowSeal: false,
      ledgerDone: false,
      scrubOwed: 0,
      scrubDone: 0,
      ...initial,
    });
    if (!entry) throw new TaxEraError(ERA_WRITE_FAILED_MESSAGE);
    writeDoc(path, { installs: { ...(doc?.installs ?? {}), [id]: entry } });
    return entry;
  });
}

/**
 * Move this database's entry forward. Re-reads the file under the lock, so a patch is applied
 * to what is there now, and any part of it that would go back is dropped. A missing entry is an
 * error, never a new one.
 */
export function advanceEntry(path, dbId, patch = {}) {
  return withLock(path, () => {
    const doc = readDoc(path);
    const id = String(dbId);
    const existing = doc?.installs?.[id];
    if (existing === undefined) throw new TaxEraError(ERA_MISSING_MESSAGE);
    const current = normalizeEntry(existing);
    if (!current) throw new TaxEraError(ERA_UNREADABLE_MESSAGE);
    const next = merged(current, patch);
    if (sameEntry(next, current)) return current;
    writeDoc(path, { installs: { ...doc.installs, [id]: next } });
    return next;
  });
}