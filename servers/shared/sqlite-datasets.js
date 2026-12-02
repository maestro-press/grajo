/**
 * SQLite dataset backends — the one place that decides which files a
 * `sqlite` data backend may open, and how.
 *
 * A dataset is a user's own SQLite file, never one of Crow's databases:
 *   - It must live under the instance data dir, in `datasets/` (files the
 *     operator imports) or `projects/<id>/databases/` (files the Data
 *     Dashboard created). The check is on the realpath, segment by segment —
 *     never a string prefix, so `data-evil/` is not inside `data/`.
 *   - It must not BE a core database: crow.db, tasks.db, CROW_DB_PATH, or any
 *     *.db directly in the data dir. Compared by realpath AND by device+inode,
 *     so a symlink or a hard link to crow.db placed under datasets/ is refused.
 *
 * Read paths open the file read-only (better-sqlite3 `readonly`, plus
 * `PRAGMA query_only`), so SQLite itself guarantees nothing is written —
 * including PRAGMA assignments and `WITH … DELETE`. On top of that:
 * `prepare()` refuses more than one statement, the statement must be
 * read-only by SQLite's own account (`stmt.readonly`) and return rows, and a
 * first-keyword allowlist stays as defence in depth. The row cap is enforced
 * by stepping the statement, never by editing the SQL text.
 *
 * The off-process path can also be PINNED to the file the caller checked:
 * `runReadOnlyQueryAsync(p, sql, { expect: { dev, ino } })` hands that
 * device+inode to the child, and the child re-checks it AFTER its read-only
 * connection is open and BEFORE any statement is prepared (the real path must
 * still be itself, its stat must still be that inode, and — where /proc can
 * show it — the open handle's own inode must be that one too). A mismatch
 * throws `DATASET_FILE_CHANGED`, so a file swapped between the caller's check
 * and the query is refused instead of read. Callers that pass no `expect`
 * behave exactly as before.
 *
 * Limit: better-sqlite3 runs a statement synchronously and cannot be
 * interrupted, so a pathological query (a huge cross join with an aggregate)
 * can still hold the process for its duration. The row cap bounds output,
 * not CPU time.
 *
 * PRAGMA, WHEN A CALLER ASKS: better-sqlite3 has no authorizer, so
 * `runReadOnlyQuery(p, sql, { denyPragma: true })` checks the statement on the
 * engine that does have one — `node:sqlite`'s `DatabaseSync.setAuthorizer` —
 * on its own read-only connection to the same real file, BEFORE
 * better-sqlite3 prepares it. The authorizer denies `SQLITE_PRAGMA` (every
 * `PRAGMA …`, `EXPLAIN PRAGMA …` included), a `SQLITE_READ` whose table name
 * starts with `pragma_` (a table-valued pragma, under any spelling: quotes,
 * brackets, backticks, any case — SQLite reports the name as it was written)
 * and a `SQLITE_FUNCTION` whose NAME — which SQLite hands over in the second
 * argument, `arg2`, with `arg1` NULL — starts with `pragma_`. The statement is
 * PREPARED there and never run, and a denial refuses with
 * `DATASET_PRAGMA_REFUSED`. Text matching is gone: the list of spellings a
 * `pragma_*` name can wear is SQLite's, not a regex's.
 *
 * A statement that could not be checked is never run. When `denyPragma` is true
 * and the pre-parse on `node:sqlite` throws ANYTHING, the statement is refused
 * here: a denial keeps its own sentence (`DATASET_PRAGMA_REFUSED`), and any
 * other pre-parse failure — a syntax error, an unknown table, a build that
 * cannot parse a statement the other engine would accept — refuses with
 * `DATASET_PRAGMA_UNCHECKED`, "Statement could not be checked.". The two
 * bindings bundle their own SQLite, so their parsers can drift; a statement
 * whose syntax only better-sqlite3 parses would otherwise reach the engine that
 * has no authorizer unchecked. The cost is deliberate: a statement the checking
 * engine cannot prepare is `query_failed` at the block, even if better-sqlite3
 * might have run it. A host with no `node:sqlite` at all fails closed the same
 * way. Callers that do not pass `denyPragma` are untouched by any of it.
 */
import { closeSync, constants as fsConstants, existsSync, fstatSync, mkdirSync, openSync, readlinkSync, realpathSync, statSync, readdirSync } from "node:fs";
import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import Database from "better-sqlite3";
import { resolveDataDir } from "../db.js";

export const DEFAULT_MAX_ROWS = 5000;
/** Result size cap (serialized rows). */
export const DEFAULT_MAX_BYTES = 8 * 1024 * 1024;
/** Wall-clock cap for one dataset query run off-thread. */
export const DEFAULT_TIMEOUT_MS = 10_000;
/** Dataset query processes alive at once. */
export const MAX_QUERY_WORKERS = 4;
const READ_KEYWORDS = new Set(["SELECT", "WITH", "EXPLAIN", "PRAGMA", "VALUES"]);

/**
 * The refusal a pinned query reports when the file at the checked path is no
 * longer the file that was checked (a swap between the check and the query).
 * The caller's sentence, verbatim; import it rather than retyping it.
 */
export const DATASET_FILE_CHANGED = "Dataset file changed since it was checked.";

/**
 * The refusal a `denyPragma` query reports when the statement uses a PRAGMA at
 * all — `PRAGMA …`, `EXPLAIN PRAGMA …`, or a `pragma_*` table-valued function,
 * whichever way its name is written. The caller's sentence, verbatim; import
 * it rather than retyping it.
 */
export const DATASET_PRAGMA_REFUSED = "Statement uses a PRAGMA, which is not allowed here.";

/**
 * The refusal a `denyPragma` query reports when the statement could not be
 * CHECKED at all: the pre-parse on the engine with an authorizer failed for a
 * reason that is not a PRAGMA denial, so the statement is not passed on to the
 * engine that has no authorizer. The caller's sentence, verbatim; import it
 * rather than retyping it.
 */
export const DATASET_PRAGMA_UNCHECKED = "Statement could not be checked.";

/**
 * The instance data dir (CROW_DATA_DIR, else ~/.crow/data).
 */
export function dataDir() {
  return resolveDataDir();
}

/** Directory for databases the Data Dashboard creates for a project. */
export function managedDatabasesDir(projectId) {
  return join(dataDir(), "projects", String(projectId), "databases");
}

function real(p) {
  try { return realpathSync(p); } catch { return null; }
}

/** Every core database we can name, as {real, dev, ino}. */
function coreDatabases(dir) {
  const names = new Set();
  const add = (p) => { if (p) names.add(resolve(p)); };
  add(process.env.CROW_DB_PATH);
  add(join(dir, "crow.db"));
  add(join(dir, "tasks.db"));
  try {
    for (const f of readdirSync(dir)) if (f.endsWith(".db")) add(join(dir, f));
  } catch {}
  const out = [];
  for (const p of names) {
    const r = real(p);
    if (!r) continue;
    try {
      const st = statSync(r);
      out.push({ real: r, dev: st.dev, ino: st.ino });
    } catch {}
  }
  return out;
}

/** Path segments of `child` below `parent`, or null when not strictly inside. */
function segmentsBelow(parent, child) {
  const rel = relative(parent, child);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return null;
  const segs = rel.split(sep);
  if (segs.some((s) => s === ".." || s === "")) return null;
  return segs;
}

/**
 * Decide whether `p` may be opened as a dataset.
 * @param {string} p
 * @param {{ managedOnly?: boolean }} [opts] managedOnly: only
 *   projects/<id>/databases/ (files the bundle created) — for writers.
 * @returns {{ ok: true, path: string } | { ok: false, reason: string }}
 */
export function resolveDatasetPath(p, opts = {}) {
  if (typeof p !== "string" || !p || !isAbsolute(p)) return { ok: false, reason: "dataset path must be absolute" };
  const dir = real(dataDir());
  if (!dir) return { ok: false, reason: "the data directory does not exist" };
  const r = real(p);
  if (!r) return { ok: false, reason: "dataset file not found" };
  let st;
  try { st = statSync(r); } catch { return { ok: false, reason: "dataset file not found" }; }
  if (!st.isFile()) return { ok: false, reason: "dataset path is not a file" };

  for (const c of coreDatabases(dir)) {
    if (c.real === r || (c.dev === st.dev && c.ino === st.ino)) {
      return { ok: false, reason: "that is one of Crow's own databases, not a dataset" };
    }
  }

  const segs = segmentsBelow(dir, r);
  const inDatasets = !opts.managedOnly && segs && segs[0] === "datasets" && segs.length >= 2;
  const inManaged = segs && segs[0] === "projects" && segs[2] === "databases" && segs.length >= 4;
  if (!inDatasets && !inManaged) {
    return {
      ok: false,
      reason: opts.managedOnly
        ? "only databases the Data Dashboard created (projects/<id>/databases/) can be written"
        : "datasets must live in the data directory's datasets/ or projects/<id>/databases/ folder",
    };
  }
  return { ok: true, path: r };
}

function assertDataset(p, opts) {
  const res = resolveDatasetPath(p, opts);
  if (!res.ok) throw new Error(res.reason);
  return res.path;
}

/**
 * Open a dataset read-only. Caller closes.
 *
 * The checked real path is held open with O_NOFOLLOW while SQLite opens it,
 * and afterwards the path must still resolve to itself and to the same
 * inode, so a symlink swapped in between the check and the open is caught
 * (SQLite opens by name; it takes no fd). Residual window: a swap-and-restore
 * that completes entirely inside SQLite's open, which needs write access to
 * the datasets folder and still yields only a read-only connection.
 */
export function openDatasetReadOnly(p) {
  const path = assertDataset(p);
  let fd;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  } catch {
    throw new Error("dataset file could not be opened safely");
  }
  try {
    const held = fstatSync(fd);
    if (!held.isFile()) throw new Error("dataset path is not a file");
    const db = new Database(path, { readonly: true, fileMustExist: true });
    let after;
    try { after = { real: realpathSync(path), st: statSync(path) }; } catch { after = null; }
    if (!after || after.real !== path || after.st.ino !== held.ino || after.st.dev !== held.dev) {
      db.close();
      throw new Error("dataset file changed while it was being opened");
    }
    db.pragma("query_only = ON");
    return db;
  } finally {
    closeSync(fd);
  }
}

/** Open a bundle-created database for a fixed-shape writer. Caller closes. */
export function openManagedDatasetWritable(p) {
  const path = assertDataset(p, { managedOnly: true });
  const db = new Database(path, { fileMustExist: true });
  db.pragma("busy_timeout = 10000");
  return db;
}

function firstKeyword(sql) {
  const s = String(sql || "")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/--[^\n]*/g, " ")
    .trim();
  return (s.match(/^[A-Za-z]+/) || [""])[0].toUpperCase();
}

/**
 * An `expect: {dev, ino}` pin, or null when the caller gave none (or gave
 * something that is not device+inode numbers, which pins nothing).
 */
export function normalizeExpect(expect) {
  if (!expect || typeof expect !== "object") return null;
  const { dev, ino } = expect;
  if (!Number.isSafeInteger(dev) || dev < 0) return null;
  if (!Number.isSafeInteger(ino) || ino < 0) return null;
  return { dev, ino };
}

/**
 * The device+inode of every file descriptor this process holds OPEN on `path`,
 * as `/proc/self/fd` reports them; null where that cannot be asked (not Linux,
 * or /proc not readable), and an empty list when no descriptor names the path.
 */
function openHandleInodes(path) {
  if (process.platform !== "linux") return null;
  let names;
  try { names = readdirSync("/proc/self/fd"); } catch { return null; }
  const out = [];
  for (const name of names) {
    let target;
    try { target = readlinkSync(`/proc/self/fd/${name}`); } catch { continue; }
    if (target !== path) continue;
    try {
      const st = fstatSync(Number(name));
      out.push({ dev: st.dev, ino: st.ino });
    } catch {}
  }
  return out;
}

/**
 * Refuse when the file the caller checked is no longer the file this process
 * would read. Called in the CHILD, after the read-only connection is open and
 * before any statement is prepared:
 *   1. the path must still resolve to itself (no symlink swapped in),
 *   2. the file at that path must still be the checked device+inode,
 *   3. where /proc can show it, every descriptor this process holds on that path
 *      (SQLite's own main-database handle included) must be that same inode.
 * Step 3 is best effort: with no /proc (or no descriptor naming the path) there
 * is nothing to compare, so it is skipped rather than guessed at. The residual
 * window is a swap-and-restore that completes inside SQLite's open, which needs
 * write access to the datasets folder and yields a read-only connection either
 * way.
 */
function assertUnchangedSinceCheck(path, expect) {
  let now = null;
  try { now = { real: realpathSync(path), st: statSync(path) }; } catch { now = null; }
  if (!now || now.real !== path || !now.st.isFile() || now.st.dev !== expect.dev || now.st.ino !== expect.ino) {
    throw new Error(DATASET_FILE_CHANGED);
  }
  const held = openHandleInodes(path);
  if (held && held.length && !held.every((h) => h.dev === expect.dev && h.ino === expect.ino)) {
    throw new Error(DATASET_FILE_CHANGED);
  }
}

/**
 * `node:sqlite`, loaded on FIRST USE: only a `denyPragma` query needs it, and
 * loading it in every process that imports this module would buy nothing. Its
 * `DatabaseSync` is the one engine here with an authorizer. `null` when this
 * Node has no such module, which a `denyPragma` query treats as fail-closed.
 */
let sqliteModule = null;
let sqliteModuleLoaded = false;
function nodeSqlite() {
  if (!sqliteModuleLoaded) {
    sqliteModuleLoaded = true;
    try {
      sqliteModule = typeof process.getBuiltinModule === "function"
        ? process.getBuiltinModule("node:sqlite") ?? null
        : null;
    } catch {
      sqliteModule = null;
    }
  }
  return sqliteModule;
}

/** A callback argument as a lower-cased string, empty when it is not a string. */
function loweredName(value) {
  return typeof value === "string" ? value.toLowerCase() : "";
}

/**
 * A fault a TEST may inject into the check, before its real pre-parse. `null` in
 * every other context (nothing in this repo sets it but a test).
 */
let preParseFault = null;

/**
 * TEST-ONLY seam: inject a fault into the checker's pre-parse. The injected
 * function runs FIRST and the real `db.prepare` always runs after it, so an
 * injected fault can only make the check REFUSE MORE — never skip the check,
 * never un-deny. It exists so the fail-closed rule can be proven with an
 * injected failure rather than by finding a statement the two bundled SQLite
 * parsers happen to disagree about.
 *
 * `null` (or anything that is not a function) removes the fault.
 */
export function _setPreParseFaultForTest(fn) {
  preParseFault = typeof fn === "function" ? fn : null;
}

/**
 * Refuse a statement that uses a PRAGMA, judged by SQLite itself.
 *
 * `node:sqlite`'s `DatabaseSync` is opened read-only on the SAME real path and
 * given an authorizer that answers SQLITE_DENY for:
 *   - `SQLITE_PRAGMA` — every `PRAGMA …`, `EXPLAIN PRAGMA …` included;
 *   - `SQLITE_READ` of a table whose name starts with `pragma_` — a
 *     table-valued pragma (`pragma_table_info('t')`, `"pragma_database_list"()`,
 *     `[pragma_…]`, `` `pragma_…` ``) arrives as a READ, not a PRAGMA and not a
 *     function, with the name exactly as written (so the compare is
 *     case-insensitive);
 *   - `SQLITE_FUNCTION` whose function name starts with `pragma_`. SQLite
 *     reports the name in `arg2`; `arg1` is NULL for this action.
 * The statement is PREPARED and never run, and the handle is closed whatever
 * happens.
 *
 * FAIL CLOSED: a denial throws `DATASET_PRAGMA_REFUSED`, and ANY other
 * pre-parse failure throws `DATASET_PRAGMA_UNCHECKED` — the statement was never
 * checked, so it is refused rather than handed to better-sqlite3, which has no
 * authorizer. (A host with no `node:sqlite` to check with is refused too.)
 *
 * @param {string} path an already-checked real dataset path
 * @param {string} sql the statement
 * @throws {Error} `DATASET_PRAGMA_REFUSED` on a denial, `DATASET_PRAGMA_UNCHECKED`
 *   on any other failure of the check
 */
function assertNoPragma(path, sql) {
  const sqlite = nodeSqlite();
  const { DatabaseSync, constants } = sqlite ?? {};
  if (typeof DatabaseSync !== "function" || !constants || typeof constants.SQLITE_DENY !== "number") {
    // Nothing could be checked, so nothing is run: a read that cannot be proven
    // PRAGMA-free is refused rather than trusted.
    throw new Error("this host cannot check a statement for PRAGMAs, so it was not run");
  }
  let denied = false;
  let db = null;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    db.setAuthorizer((action, arg1, arg2) => {
      if (action === constants.SQLITE_PRAGMA) {
        denied = true;
        return constants.SQLITE_DENY;
      }
      if (action === constants.SQLITE_READ && loweredName(arg1).startsWith("pragma_")) {
        denied = true;
        return constants.SQLITE_DENY;
      }
      if (action === constants.SQLITE_FUNCTION && loweredName(arg2).startsWith("pragma_")) {
        denied = true;
        return constants.SQLITE_DENY;
      }
      return constants.SQLITE_OK;
    });
    // Falls closed on anything the pre-parse throws. A test's injected fault runs
    // first; the real prepare always runs after it, so the seam cannot skip the check.
    if (preParseFault) preParseFault(String(sql));
    db.prepare(String(sql)); // prepared on purpose, never stepped
  } catch {
    // Fail closed. A denial has a sentence of its own; anything else means the
    // statement was never checked, so it is refused instead of being passed to
    // the engine that would run it without an authorizer.
    throw new Error(denied ? DATASET_PRAGMA_REFUSED : DATASET_PRAGMA_UNCHECKED);
  } finally {
    if (db) {
      try { db.close(); } catch {}
    }
  }
  // A denial always fails the prepare; if some SQLite build did not, nothing is run either.
  if (denied) throw new Error(DATASET_PRAGMA_REFUSED);
}

/**
 * Run one read-only statement on a dataset.
 *
 * `expect: { dev, ino }` pins the statement to the file a caller already
 * checked: when the query runs in a child (`runReadOnlyQueryAsync`), the child
 * re-checks that pin after opening its read-only connection (see
 * assertUnchangedSinceCheck) and refuses with `DATASET_FILE_CHANGED` on a
 * mismatch. Without `expect` nothing changes.
 *
 * `denyPragma: true` (opt-in, exactly `true`) refuses a statement that uses a
 * PRAGMA at all — `PRAGMA …`, `EXPLAIN PRAGMA …`, or a `pragma_*` table-valued
 * function under any spelling or case — judged by SQLite's own authorizer (see
 * `assertNoPragma`) and reported as `DATASET_PRAGMA_REFUSED`. It fails CLOSED:
 * a statement the checking engine cannot prepare is refused as
 * `DATASET_PRAGMA_UNCHECKED` and never reaches the engine that has no
 * authorizer. Without it nothing changes.
 *
 * @returns {{ columns: string[], rows: object[], rowCount: number, truncated: boolean, executionMs: number }}
 */
export function runReadOnlyQuery(p, sql, { maxRows = DEFAULT_MAX_ROWS, maxBytes = DEFAULT_MAX_BYTES, expect, denyPragma = false } = {}) {
  if (!READ_KEYWORDS.has(firstKeyword(sql))) {
    throw new Error("Only read-only queries (SELECT, WITH, EXPLAIN, PRAGMA, VALUES) are allowed.");
  }
  const { maxRows: cap, maxBytes: byteCap } = effectiveLimits({ maxRows, maxBytes });
  // The pin a caller passed wins; otherwise the one this process received as a
  // query job (the child forwards the job's `expect` this way, since the job is
  // the only thing that crosses the process boundary).
  const pin = normalizeExpect(expect);
  const db = openDatasetReadOnly(p);
  const start = Date.now();
  try {
    // The connection is open; before any statement is prepared, the file it is
    // open on must still be the file that was checked.
    if (pin) assertUnchangedSinceCheck(p, pin);
    // `denyPragma` (opt-in) refuses a statement that uses a PRAGMA at all — judged
    // by SQLite's authorizer, never by the statement's text — before it is prepared.
    if (denyPragma === true) assertNoPragma(p, String(sql));
    let stmt;
    try {
      stmt = db.prepare(String(sql));
    } catch (err) {
      if (/more than one statement/i.test(err.message)) throw new Error("Only one statement per query.");
      throw err;
    }
    if (!stmt.readonly) throw new Error("That statement would change the database; only read-only queries are allowed.");
    if (!stmt.reader) throw new Error("That statement returns no rows.");
    const columns = stmt.columns().map((c) => c.name);
    const rows = [];
    let truncated = false;
    let bytes = 0;
    for (const row of stmt.iterate()) {
      if (rows.length >= cap) { truncated = true; break; }
      bytes += rowBytes(row);
      if (bytes > byteCap) { truncated = true; break; }
      rows.push(row);
    }
    return { columns, rows, rowCount: rows.length, truncated, executionMs: Date.now() - start };
  } finally {
    db.close();
  }
}

/**
 * A cheap upper estimate of a row's serialized size, without serializing it
 * (JSON.stringify of a big blob is itself the slow, memory-hungry step).
 */
function rowBytes(row) {
  let n = 2;
  for (const [k, v] of Object.entries(row)) {
    n += k.length + 4;
    if (typeof v === "string") n += Buffer.byteLength(v, "utf8") * 2;
    else if (Buffer.isBuffer(v) || v instanceof Uint8Array) n += v.length * 4 + 32;
    else n += 24;
  }
  return n;
}

const quoteIdent = (name) => `"${String(name).replace(/"/g, '""')}"`;

/** Tables, columns, row counts and indexes, on a read-only connection. */
export function readDatasetSchema(p) {
  const db = openDatasetReadOnly(p);
  try {
    const names = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
    return {
      tables: names.map(({ name }) => ({
        name,
        columns: db.prepare(`PRAGMA table_info(${quoteIdent(name)})`).all().map((c) => ({
          name: c.name, type: c.type, notnull: !!c.notnull, pk: !!c.pk, default_value: c.dflt_value,
        })),
        rowCount: db.prepare(`SELECT COUNT(*) AS c FROM ${quoteIdent(name)}`).get().c,
        indexes: db.prepare(`PRAGMA index_list(${quoteIdent(name)})`).all().map((i) => i.name),
      })),
    };
  } finally {
    db.close();
  }
}

export { quoteIdent };

/**
 * Create an empty database for a project in its managed folder.
 * @returns {string} the new file's path
 */
export function createManagedDatabase(projectId, name) {
  if (!/^[0-9]+$/.test(String(projectId))) throw new Error("project id must be a number");
  const safe = String(name).replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 120) || "database";
  const dir = managedDatabasesDir(projectId);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${safe}.db`);
  if (existsSync(path)) throw new Error(`Database already exists: ${path}`);
  new Database(path).close();
  return path;
}

// ----------------------------------------------------------- off-process

/**
 * Caller-supplied limits can only LOWER the caps, never raise them: rows
 * ≤ DEFAULT_MAX_ROWS, bytes ≤ DEFAULT_MAX_BYTES (counted per row, serialized,
 * before the row is kept — one huge value ends the read with that row
 * dropped), time ≤ DEFAULT_TIMEOUT_MS.
 */
export function effectiveLimits({ maxRows, maxBytes, timeoutMs } = {}) {
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : hi, hi));
  return {
    maxRows: Math.floor(clamp(maxRows, 1, DEFAULT_MAX_ROWS)),
    maxBytes: Math.floor(clamp(maxBytes, 1024, DEFAULT_MAX_BYTES)),
    timeoutMs: Math.floor(clamp(timeoutMs, 100, DEFAULT_TIMEOUT_MS)),
  };
}

/**
 * Data-segment ceiling for the query process (RLIMIT_DATA via prlimit, Linux).
 * SQLite's own heap limit is a no-op in the bundled build (memory accounting
 * is compiled out), so the OS caps it: a query that materializes a huge
 * value fails inside the child (which may abort) instead of growing it.
 */
export const CHILD_DATA_LIMIT_BYTES = 1024 * 1024 * 1024;
/**
 * The flags the query process is started with: a V8 heap cap, and
 * `--disable-warning=ExperimentalWarning` because a `denyPragma` query loads
 * `node:sqlite` (its authorizer), whose ExperimentalWarning on older Node 24
 * patch levels is noise from this child's stderr and nothing more. Only that
 * warning class is silenced.
 */
export const CHILD_EXEC_ARGV = Object.freeze(["--max-old-space-size=256", "--disable-warning=ExperimentalWarning"]);
const PRLIMIT = ["/usr/bin/prlimit", "/bin/prlimit"].find((p) => { try { return statSync(p).isFile() && statSync(p).uid === 0; } catch { return false; } }) || null;
/** Whether the query process runs under the data-segment cap on this host. */
export const CHILD_MEMORY_CAPPED = process.platform === "linux" && !!PRLIMIT;

const CHILD_PATH = fileURLToPath(new URL("./sqlite-dataset-child.js", import.meta.url));
let liveQueries = 0;

/**
 * Run one job ({ op: "query" | "schema", ... }) in a short-lived child
 * process with a wall-clock limit, so a heavy query (the public blog chart
 * endpoint reaches this) never blocks the gateway and never outlives its
 * limit: at the limit the child is SIGKILLed (a worker thread cannot be
 * stopped inside a long SQLite step). The child caps its V8 heap and, on
 * Linux, runs under a data-segment limit, so one huge value fails inside
 * the child. At most
 * MAX_QUERY_WORKERS run at once; beyond that a job is refused as busy.
 */
function runInChild(job, timeoutMs) {
  if (liveQueries >= MAX_QUERY_WORKERS) {
    return Promise.reject(new Error("Too many dataset queries are running; try again shortly."));
  }
  const limit = effectiveLimits({ timeoutMs }).timeoutMs;
  return new Promise((resolveP, rejectP) => {
    let settled = false;
    let timer = null;
    const finish = (fn, v) => { if (!settled) { settled = true; if (timer) clearTimeout(timer); fn(v); } };
    const env = { CROW_DATA_DIR: dataDir(), PATH: process.env.PATH || "" };
    if (process.env.CROW_DB_PATH) env.CROW_DB_PATH = process.env.CROW_DB_PATH;
    const nodeArgs = [...CHILD_EXEC_ARGV];
    // prlimit execs node with the IPC channel fd and env intact.
    const forkOpts = CHILD_MEMORY_CAPPED
      ? { execPath: PRLIMIT, execArgv: [`--data=${CHILD_DATA_LIMIT_BYTES}`, "--", process.execPath, ...nodeArgs] }
      : { execArgv: nodeArgs };
    let child;
    try {
      child = fork(CHILD_PATH, [], { env, ...forkOpts, stdio: ["ignore", "ignore", "pipe", "ipc"] });
    } catch (err) {
      rejectP(err);
      return;
    }
    liveQueries++;
    child.stderr.resume();
    timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch {}
      finish(rejectP, new Error(`Query timed out (${Math.round(limit / 1000)}s limit)`));
    }, limit);
    child.once("message", (m) => {
      if (m && m.ok) finish(resolveP, m.result);
      else finish(rejectP, new Error((m && m.error) || "query failed"));
      // A child that answered but lingers is not left running.
      setTimeout(() => { try { child.kill("SIGKILL"); } catch {} }, 2000).unref();
    });
    child.once("error", (err) => finish(rejectP, err));
    child.once("exit", () => {
      liveQueries--;
      finish(rejectP, new Error("query process stopped"));
    });
    try { child.send(job); } catch (err) { try { child.kill("SIGKILL"); } catch {} finish(rejectP, err); }
  });
}

/**
 * runReadOnlyQuery off-process; see runInChild.
 *
 * `expect: { dev, ino }` (optional) is the device+inode of the file the CALLER
 * checked. It travels with the job and the child refuses with
 * `DATASET_FILE_CHANGED` when the file it opened is not that one.
 *
 * `denyPragma: true` (optional) travels with the job the same way (only when it
 * is exactly `true`), and makes the child refuse a statement that uses a
 * PRAGMA. Callers that do not set it behave exactly as before.
 */
export function runReadOnlyQueryAsync(p, sql, opts = {}) {
  const { maxRows, maxBytes, timeoutMs } = effectiveLimits(opts);
  const job = { op: "query", path: p, sql: String(sql), maxRows, maxBytes };
  const pin = normalizeExpect(opts.expect);
  if (pin) job.expect = pin;
  if (opts.denyPragma === true) job.denyPragma = true;
  return runInChild(job, timeoutMs);
}

/** readDatasetSchema off-process (COUNT(*) on a large table can be slow). */
export function readDatasetSchemaAsync(p, { timeoutMs } = {}) {
  return runInChild({ op: "schema", path: p }, timeoutMs);
}
