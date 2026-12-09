/**
 * SQLite dataset backends — the one place that decides which files a
 * `sqlite` data backend may open, and how.
 *
 * A dataset is a user's own SQLite file, never one of Crow's databases:
 *   - It must live under the instance data dir, in `datasets/` (files the
 *     operator imports) or `projects/<id>/databases/` (files the Data
 *     Dashboard created). The check is on the realpath, segment by segment —
 *     never a string prefix, so `data-evil/` is not inside `data/`.
 *   - A caller bound to a project (`projectId`) may only reach THAT project's
 *     own `projects/<id>/databases/` folder, and the shared `datasets/` folder
 *     only when it is also allowed the shared folder (`sharedAllowed: true`,
 *     which is the owner's rule). `datasetPathForBackendRow` is where a stored
 *     `data_backends` row is judged, and its tie is the CALLER's project — never
 *     the row's own `project_id`: the row is in bot-writable crow.db, so a
 *     caller that can write it can move a row's project and its path together.
 *     `datasetCallerScope` resolves that caller project (the owner, a bot's
 *     verified home, a connected session's grant; anything else has none and is
 *     refused), and `datasetPathForBackendRow` additionally requires the row to
 *     be filed under it. A non-owner with no resolvable project reads nothing.
 *   - It must not BE a core database: crow.db, tasks.db, CROW_DB_PATH, or any
 *     *.db directly in the data dir. Compared by realpath AND by device+inode,
 *     so a symlink or a hard link to crow.db placed under datasets/ is refused.
 *   - A tied caller and every managed WRITE also refuse a file with more than one
 *     link (`nlink > 1`): `realpath` cannot tell a hard link planted in your own
 *     `databases/` folder from a file of your own, and it points at another
 *     project's data. The owner's own reads keep the rule they always had.
 *
 * Read paths open the file read-only (better-sqlite3 `readonly`, plus
 * `PRAGMA query_only` — the `denyPragma` path does the same on `node:sqlite`),
 * so SQLite itself guarantees nothing is written — including PRAGMA assignments
 * and `WITH … DELETE`. On top of that:
 * `prepare()` refuses more than one statement (on the judged connection:
 * `assertSingleStatement`, from SQLite's own statement boundary), the statement
 * must be read-only and return rows, and a
 * first-keyword allowlist stays as defence in depth. The row cap is enforced
 * by stepping the statement, never by editing the SQL text. Read-only is judged
 * at PREPARE, never discovered by stepping: better-sqlite3 asks its own
 * `stmt.readonly`/`stmt.reader` before any step, and the judged connection's
 * authorizer allows only the actions a read produces (`SQLITE_SELECT`,
 * `SQLITE_READ`, `SQLITE_FUNCTION`, `SQLITE_RECURSIVE`) and denies every other
 * one, so a write is refused while it is compiled; a statement with no result
 * columns is refused without being stepped at all (`VACUUM` and `REINDEX`
 * report no authorizer action of any kind, so that rule is what catches them).
 *
 * The check is followed by an OPEN, and the file that was checked must be the file
 * that is opened: `datasetPathForBackendRow` answers `{path, dev, ino}` — the
 * device+inode of the file it judged — and every reader hands that back as the
 * `expect` pin (`runReadOnlyQueryAsync`, `readDatasetSchemaAsync`,
 * `executeReadQuery`, `getSchema`) or opens it through `openDatasetReadOnly` /
 * `openManagedDatasetWritable`, which hold it with `O_NOFOLLOW` while SQLite opens
 * it by name and then re-check the path and the device+inode.
 *
 * The off-process path can also be PINNED to the file the caller checked:
 * `runReadOnlyQueryAsync(p, sql, { expect: { dev, ino } })` hands that
 * device+inode to the child, and the child re-checks it AFTER its read-only
 * connection is open and BEFORE any statement is prepared (the real path must
 * still be itself, its stat must still be that inode, and — where /proc can
 * show it — the open handle's own inode must be that one too). A mismatch
 * throws `DATASET_FILE_CHANGED`, so a file swapped between the caller's check
 * and the query is refused instead of read. The job also carries the caller's
 * tie (`projectId`/`sharedAllowed`), so the child re-applies the path rules to
 * the path it is about to open rather than trusting the parent's decision.
 *
 * Limit: better-sqlite3 runs a statement synchronously and cannot be
 * interrupted, so a pathological query (a huge cross join with an aggregate)
 * can still hold the process for its duration. The row cap bounds output,
 * not CPU time.
 *
 * PRAGMA, WHEN A CALLER ASKS: better-sqlite3 has no authorizer, so a
 * `denyPragma` query does not use better-sqlite3 AT ALL. `runReadOnlyQuery(p,
 * sql, { denyPragma: true })` opens ONE connection with `node:sqlite`'s
 * `DatabaseSync` — read-only, `PRAGMA query_only = ON` first, exactly the
 * settings the better-sqlite3 read path makes on open — installs the
 * authorizer (`setAuthorizer`) on it, and then prepares and steps the statement
 * on that same judged connection. The authorizer denies `SQLITE_PRAGMA` (every
 * `PRAGMA …`, `EXPLAIN PRAGMA …` included), a `SQLITE_READ` whose table name
 * starts with `pragma_` (a table-valued pragma — or a VIEW over one, which
 * expands at prepare — under any spelling: quotes, brackets, backticks, any
 * case, since SQLite reports the name as it was written) and a
 * `SQLITE_FUNCTION` whose NAME — which SQLite hands over in the second
 * argument, `arg2`, with `arg1` NULL — starts with `pragma_`. It also denies
 * `SQLITE_ATTACH`, `SQLITE_DETACH` and a `SQLITE_FUNCTION` named exactly
 * `load_extension` (arg2, lower-cased): attaching is a second file this check
 * has no pin for, and `load_extension()` loads native code out of a file's own
 * folder. Every one of those takes the SAME sentence and code path as a
 * PRAGMA (`DATASET_PRAGMA_REFUSED`). A denial refuses, and an allowed statement
 * is the one that runs. Text matching is gone: the list of spellings a
 * `pragma_*` name can wear is SQLite's, not a regex's.
 *
 * READS ONLY, JUDGED AT PREPARE. The same authorizer allows exactly the actions
 * a read produces — `SQLITE_SELECT`, `SQLITE_READ`, `SQLITE_FUNCTION` and
 * `SQLITE_RECURSIVE`, all four measured on SQLite 3.53 — and DENIES every other
 * one, so a statement that would write (`INSERT`, `UPDATE`, `DELETE`, DDL,
 * `ANALYZE`, `BEGIN`, `SAVEPOINT`) is refused while it is prepared, before
 * anything is stepped, and never relies on the read-only connection to refuse
 * the write at run time. Such a denial takes the read-only sentence
 * (`That statement would change the database; only read-only queries are
 * allowed.`) — the one better-sqlite3's `stmt.readonly` check gives — while the
 * PRAGMA family above keeps the PRAGMA sentence, so the two paths stay word for
 * word. A statement with NO RESULT COLUMNS is refused without being stepped at
 * all, with the sentence better-sqlite3's `stmt.reader` check gives (`That
 * statement returns no rows.`): `VACUUM` and `REINDEX` report no authorizer
 * action of any kind, so the allow-list cannot be what catches them, and there
 * is nothing to run to learn the answer.
 *
 * ONE ENGINE, NOT TWO. A statement judged by one engine and run by another
 * leaves a gap: an IN-PLACE rewrite of the dataset file keeps its device+inode,
 * so every pin passes, and a view could be changed from `SELECT 1` to
 * `SELECT * FROM pragma_database_list` between the authorizer's prepare (which
 * judged the old view) and the other engine's prepare (which runs the new one).
 * The judged connection is therefore the connection that runs the statement:
 * `prepare` once, then step that statement here, with the same one-statement
 * rule, read-only rule, row and byte caps and row shaping as the better-sqlite3
 * path (see `collectRows`, which both paths shape rows through).
 *
 * ONE CONNECTION, PINNED BY DESCRIPTOR NUMBER. That connection's descriptors are
 * found by NUMBER, never by name: `/proc/self/fd` is listed just BEFORE the
 * connection opens and again just after it (a build that opens the database
 * lazily is forced to open it by one constant read, then listed again); the
 * numbers that were not there before are this connection's, and each of them
 * must `fstat` to the pinned device+inode — whatever path it now readlinks to.
 * A handle found by NAME can be defeated by renaming: open the connection on a
 * decoy, rename the decoy to another name and put the checked file back, and a
 * name-matching check skips the decoy's descriptor because it no longer names
 * the path. When no new descriptor can be identified, or `/proc/self/fd` cannot
 * be read, the query is refused with `DATASET_FILE_CHANGED` (fail closed).
 * Today's rule is kept beside it: the path must still resolve to itself, still
 * hold the pinned device+inode, and EVERY descriptor this process holds on that
 * path — matched by the path it readlinks to — must be that inode. A host with no
 * `/proc/self/fd` at all (current builds run on Linux) therefore cannot answer a
 * `denyPragma` query: it is refused rather than run unpinned.
 *
 * A statement that could not be checked is never run. When `denyPragma` is true
 * and the prepare on `node:sqlite` throws ANYTHING, the statement is refused
 * here: a denial keeps its own sentence (the PRAGMA family's
 * `DATASET_PRAGMA_REFUSED`, or the read-only sentence for any other action),
 * and any
 * other prepare failure — a syntax error, an unknown table, a text whose
 * statement boundary cannot be read — refuses with `DATASET_PRAGMA_UNCHECKED`,
 * "Statement could not be checked.". The statement is never handed to an engine
 * that has no authorizer. The cost is deliberate: a statement this engine cannot
 * prepare is `query_failed` at the block, even if better-sqlite3 might have run
 * it. A host with no `node:sqlite` at all fails closed the same way. Callers
 * that do not pass `denyPragma` are untouched by any of it and keep the
 * better-sqlite3 path.
 */
import { closeSync, constants as fsConstants, existsSync, fstatSync, mkdirSync, openSync, readlinkSync, realpathSync, statSync, readdirSync } from "node:fs";
import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import Database from "better-sqlite3";
import { resolveDataDir } from "../db.js";
import { isOwner } from "../research/actor.js";
import { botReadScope, boundByBotRules } from "./project-share-scope.js";

/**
 * The refusal a non-owner with no project of its own reads: a bot whose definition names none, a
 * connected session whose grant does not resolve, an unidentified caller (no actor at all). Fail
 * closed — there is no project to tie the file to, so nothing is opened. Model-facing, verbatim.
 */
export const DATASET_NO_HOME = "that dataset is not available here: the caller has no project of its own";

/** The refusal a backend row filed under another project gets (the CALLER's project is the tie). */
export const DATASET_OTHER_PROJECT = "that dataset belongs to another project";

/** The refusal a file with more than one link gets for a tied caller and for every managed write. */
export const DATASET_HARD_LINK = "that dataset file is a hard link to another file";

/** The refusal a caller naming another project when CREATING a database gets. */
export const DATASET_OWN_PROJECT_ONLY = "a database can only be created in the caller's own project";

/**
 * The refusal a TIED caller gets for the shared `datasets/` folder: it is the operator's own cupboard,
 * so a caller bound to a project reaches only that project's own `databases/` folder. Import it rather
 * than matching the sentence by hand (the publish seal maps it to its own machine reason).
 */
export const DATASET_SHARED_REFUSED =
  "the shared datasets/ folder is not available here; only the project's own databases folder can be read";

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
 * The refusal a `denyPragma` query reports when SQLite's authorizer denies the statement: it uses a
 * PRAGMA at all — `PRAGMA …`, `EXPLAIN PRAGMA …`, or a `pragma_*` table-valued function, whichever way
 * its name is written — or it ATTACHes, DETACHes or calls `load_extension()`. One sentence and one code
 * path for all of them, so every caller maps them the same way. The caller's sentence, verbatim; import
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
 * The refusal a statement that would change the database reports. ONE wording for both engines, so a
 * caller cannot tell (and does not have to care) which one ran it.
 */
const READ_ONLY_REFUSAL = "That statement would change the database; only read-only queries are allowed.";

/** The refusal a statement that returns no rows reports. One wording for both engines. */
const NO_ROWS_REFUSAL = "That statement returns no rows.";

/** SQLite's `SQLITE_READONLY`: what `node:sqlite` reports when a statement tries to write. */
const SQLITE_READONLY_ERRCODE = 8;

/**
 * The SQLite version(s) each engine build was REVIEWED against, and the tripwire that guards them.
 *
 * The authorizer's coverage — which actions SQLite reports, and under which argument — was measured
 * against these builds. A build can bundle more than one reviewed version (Node moved SQLite within
 * the same MAJOR.MINOR line), so each build maps to a LIST: a version whose MAJOR.MINOR matches an
 * entry is judged against that entry — the entry with the same PATCH when the list names it at that
 * PATCH, else the line's first entry. A new PATCH level can move the coverage without warning, so a
 * patch difference is reported but does not fail (a routine Node 24 patch release must not turn every
 * build red); a version matching no reviewed entry does fail, because the coverage really must be
 * re-measured.
 *
 * SQLite 3.54 was reviewed (3.54.0 of 2026-10-09, 3.54.1 of 2026-10-16): no new authorizer action
 * code, no new or changed PRAGMA, and no ATTACH/load_extension/FTS5/json_each/dbstat/sqlite_dbpage
 * change; new are an optional `diskused()`, `%J`/`%j` in format() and date modifiers, and the
 * authorizer now also runs for SQL functions in a CREATE TABLE DEFAULT clause (CREATE is refused
 * anyway, so more calls, not fewer; 3.54.1 fixes a 32-bit-only heap overflow) — re-measured by CI run
 * 1231 / job 3087 on Node 24.23.0 (SQLite 3.54.1): every authorizer denial test passed; only the
 * version pin failed.
 */
export const REVIEWED_SQLITE_VERSIONS = Object.freeze({
  "node:sqlite": Object.freeze(["3.53.4", "3.54.1"]),
  "better-sqlite3": Object.freeze(["3.53.0"]),
});

/** A `major.minor[.patch]` version string, or null when it is not one. */
function sqliteVersionParts(version) {
  const match = /^(\d+)\.(\d+)(?:\.(\d+))?$/.exec(String(version ?? "").trim());
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: match[3] === undefined ? null : Number(match[3]),
  };
}

/**
 * Decide whether the authorizer's review still covers one build, from the version string that build
 * reports and the version(s) it was reviewed against (`reviewed` may be one version or a build's list):
 *
 *   - `"pass"`: the same version, nothing to say (a list naming one MAJOR.MINOR line at more than one
 *     PATCH passes the build on the entry whose PATCH it reports);
 *   - `"warn"`: the same MAJOR.MINOR with a different PATCH — a patch release may still change what the
 *     authorizer sees, so it is said out loud, but it does not fail anything on its own. With no entry
 *     at that PATCH, the line's first entry is the one it warns against;
 *   - `"fail"`: no reviewed version in the same MAJOR.MINOR (or a version that cannot be read at all)
 *     — the authorizer's coverage has to be re-measured before this module's denials can be trusted.
 *
 * @param {string} found the version the build reports
 * @param {string | readonly string[]} reviewed the version it was reviewed against, or every reviewed
 *   version when the build bundles more than one
 * @param {string} [build] the build's name, for the message
 * @returns {{ verdict: "pass" | "warn" | "fail", message: string | null }}
 */
export function judgeSqliteVersion(found, reviewed, build = "SQLite") {
  const reviewedList = Array.isArray(reviewed) ? reviewed : [reviewed];
  const wants = reviewedList.map((version) => ({ version, parts: sqliteVersionParts(version) }));
  const have = sqliteVersionParts(found);
  // A single version reads as itself (unchanged wording); a build's list reads as `a or b`.
  const reviewedLabel = Array.isArray(reviewed) ? reviewedVersionsText(reviewed) : String(reviewed);
  if (!have || wants.some((want) => !want.parts)) {
    return {
      verdict: "fail",
      message: `${build} reports SQLite ${JSON.stringify(String(found))}, which cannot be compared; the dataset authorizer`
        + ` (servers/shared/sqlite-datasets.js) was reviewed against ${reviewedLabel}. Re-check which authorizer actions`
        + " a table-valued pragma, ATTACH and load_extension produce on this build, then update the reviewed version here.",
    };
  }
  // A build with several reviewed versions is judged against the entry in the SAME MAJOR.MINOR line —
  // and, when the list names that line at more than one PATCH, against the entry with the SAME PATCH
  // (the version this build was measured as); failing that, the line's first entry, which warns.
  const sameLine = wants.filter((want) => want.parts.major === have.major && want.parts.minor === have.minor);
  const match = sameLine.find((want) => want.parts.patch === have.patch) ?? sameLine[0];
  if (!match) {
    const against = Array.isArray(reviewed)
      ? reviewedVersionsText(reviewed)
      : `${wants[0].parts.major}.${wants[0].parts.minor}`;
    return {
      verdict: "fail",
      message: `${build} now bundles SQLite ${String(found)}; the dataset authorizer (servers/shared/sqlite-datasets.js)`
        + ` was reviewed against ${against}. Re-check which authorizer actions a table-valued pragma,`
        + " ATTACH and load_extension produce on this build, then update the reviewed version here.",
    };
  }
  if (have.patch !== match.parts.patch) {
    return {
      verdict: "warn",
      message: `${build} bundles SQLite ${String(found)}, not the reviewed ${String(match.version)}: the same`
        + ` ${match.parts.major}.${match.parts.minor} MAJOR.MINOR, a different PATCH.`,
    };
  }
  return { verdict: "pass", message: null };
}

/**
 * Every reviewed version of one build, as one readable phrase for a message: `3.53.4 or 3.54.1`.
 * A single version reads as itself, so the single-version messages stay word for word.
 */
function reviewedVersionsText(reviewed) {
  const list = (Array.isArray(reviewed) ? reviewed : [reviewed]).map((version) => String(version));
  return list.length ? list.join(" or ") : "no version listed here";
}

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
 * @param {{ managedOnly?: boolean, projectId?: number|string|null, sharedAllowed?: boolean }} [opts]
 *   managedOnly: only projects/<id>/databases/ (files the bundle created) — for writers.
 *   projectId: tie the file to ONE project — a managed file must be
 *     `projects/<that id>/databases/…`, the second segment being the id as
 *     digits, so a caller bound to a project cannot reach another project's
 *     database even when it names the path itself.
 *   sharedAllowed: also allow the shared `datasets/` folder. It is never true
 *     for a caller that is not the owner, so a bot or a public reader reaches
 *     its own project's databases folder and nothing else.
 *   A caller that passes neither `projectId` nor `sharedAllowed` keeps exactly
 *   the behaviour this module always had (see the header).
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
  // The project a file is TIED to, as the digits a folder name carries (a numeric id reads as its
  // digits; anything else cannot equal a folder name and matches nothing).
  const tied = opts.projectId !== undefined && opts.projectId !== null && opts.projectId !== "";
  const projectIdText = tied ? String(opts.projectId) : null;
  const inDatasets = !opts.managedOnly && segs && segs[0] === "datasets" && segs.length >= 2;
  const inManaged = segs && segs[0] === "projects" && segs[2] === "databases" && segs.length >= 4;
  if (inDatasets) {
    // The shared folder is the operator's own cupboard: only a caller allowed it (the owner) reaches it.
    if (tied && opts.sharedAllowed !== true) {
      return { ok: false, reason: DATASET_SHARED_REFUSED };
    }
    return { ok: true, path: r };
  }
  if (inManaged) {
    if (tied && !(/^\d+$/.test(segs[1]) && segs[1] === projectIdText)) {
      return { ok: false, reason: DATASET_OTHER_PROJECT };
    }
    // A hard link in the folder the caller may read is still another project's file: both names are
    // real paths, so `realpath` cannot tell. Refused for a tied caller and for every managed write.
    if ((tied || opts.managedOnly === true) && Number(st.nlink) > 1) {
      return { ok: false, reason: DATASET_HARD_LINK };
    }
    return { ok: true, path: r };
  }
  return {
    ok: false,
    reason: opts.managedOnly
      ? "only databases the Data Dashboard created (projects/<id>/databases/) can be written"
      : "datasets must live in the data directory's datasets/ or projects/<id>/databases/ folder",
  };
}

/**
 * The file a stored `data_backends` row names, judged against the CALLER — the ONE place a reader of
 * a backend's `connection_ref` decides what it may open.
 *
 * `data_backends` lives in bot-writable crow.db, so neither a row's `project_id` nor its stored path
 * proves anything: a caller that can write the table can move both together. The tie is therefore the
 * caller's own project, resolved by `datasetCallerScope`.
 *   - The OWNER (`owner: true`) keeps the rule this module always had — the shared `datasets/` folder
 *     or any project's `databases/` folder — because the owner is who files those rows (and the
 *     register tool leaves an owner's own path alone).
 *   - Every other caller must pass ITS project as `projectId` (`projectId: home`, never the row's
 *     value) and the row must ALSO be filed under it: `projects/<that project>/databases/…` and
 *     nothing else. The shared `datasets/` folder and another project's databases folder are refused
 *     even though the row exists and names them, and a caller with no project of its own is refused
 *     before anything is opened.
 *
 * The answer carries the device+inode of the file that was checked (`{path, dev, ino}`), so a reader
 * can pin the open to THAT file (see the module header).
 *
 * @param {{connection_ref?: string, project_id?: number|string|null}} row the `data_backends` row itself
 * @param {{owner?: boolean, managedOnly?: boolean, projectId?: number|string|null}} [opts] `projectId`
 *   is the CALLER's project for a non-owner (a bot's verified home, a grant's project); `managedOnly`
 *   is the writers' rule (nominatim's batch geocoder ALTERs and UPDATEs the file, so it may only
 *   touch a managed database)
 * @returns {{ ok: true, path: string, dev: number, ino: number } | { ok: false, reason: string }}
 */
export function datasetPathForBackendRow(row, { owner = false, managedOnly = false, projectId = null } = {}) {
  let ref;
  try {
    ref = JSON.parse(String(row?.connection_ref ?? ""));
  } catch {
    return { ok: false, reason: "the backend's connection_ref is not valid JSON" };
  }
  if (!ref || typeof ref !== "object" || Array.isArray(ref)) {
    return { ok: false, reason: "the backend's connection_ref is not a JSON object" };
  }
  if (owner === true) {
    const own = resolveDatasetPath(ref.path, { managedOnly });
    return own.ok ? withPin(own.path) : own;
  }
  const home = projectIdOf(projectId);
  if (home == null) return { ok: false, reason: DATASET_NO_HOME };
  const filed = projectIdOf(row?.project_id);
  if (filed == null) return { ok: false, reason: "that backend is not filed under a project" };
  if (filed !== home) return { ok: false, reason: DATASET_OTHER_PROJECT };
  const check = resolveDatasetPath(ref.path, { managedOnly, projectId: home, sharedAllowed: false });
  return check.ok ? withPin(check.path) : check;
}

/**
 * The caller's dataset scope, from an actor resolved by `resolveCallActor`:
 *
 *   - `{ owner: true, projectId: null }` — the operator (`isOwner`: the `owner` kind, and the legacy
 *     `session` spelling). Nothing else is ever the owner: an actor with no kind, a bot, the
 *     unverified bot, a peer, a grant — all of them take the rule below.
 *   - `{ owner: false, projectId }` — a caller bound by the bot rules: a bot's home project (its
 *     verified definition's `project_id`, which is why this goes through the project-share gate
 *     rather than reading `pi_bot_defs` here) or a connected session's grant project. `projectId` is
 *     null when there is none, and every caller of this module must then refuse.
 *
 * @param {{execute: Function}} db a Crow database client (as `createDbClient` returns)
 * @param {object|null|undefined} actor the call's actor, already narrowed by `resolveCallActor`
 * @returns {Promise<{owner: boolean, projectId: number|null}>}
 */
export async function datasetCallerScope(db, actor) {
  if (isOwner(actor)) return { owner: true, projectId: null };
  const scope = boundByBotRules(actor) && db && typeof db.execute === "function"
    ? await botReadScope(db, actor)
    : null;
  return { owner: false, projectId: projectIdOf(scope && scope.homeProjectId) };
}

/** A project id as a positive integer, or null for anything else (never the digits of a path). */
function projectIdOf(value) {
  if (value === undefined || value === null || value === "") return null;
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/** The checked file's real path plus the device+inode it had when it was checked (a reader's pin). */
function withPin(path) {
  let st;
  // The file was stat'ed a moment ago; if it is gone NOW, nothing is read (fail closed, same shape).
  try { st = statSync(path); } catch { return { ok: false, reason: "dataset file not found" }; }
  return { ok: true, path, dev: st.dev, ino: st.ino };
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
 *
 * `opts` are `resolveDatasetPath`'s (`projectId`, `sharedAllowed`, `managedOnly`), so a caller can
 * re-apply the tie at the moment of opening; `expect: {dev, ino}` pins the open to the file the
 * caller already checked (a mismatch is `DATASET_FILE_CHANGED`).
 */
export function openDatasetReadOnly(p, opts = {}) {
  const path = assertDataset(p, opts);
  let fd;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  } catch {
    throw new Error("dataset file could not be opened safely");
  }
  try {
    const held = fstatSync(fd);
    if (!held.isFile()) throw new Error("dataset path is not a file");
    const pin = normalizeExpect(opts.expect) ?? { dev: held.dev, ino: held.ino };
    if (held.dev !== pin.dev || held.ino !== pin.ino) throw new Error(DATASET_FILE_CHANGED);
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

/**
 * Open a bundle-created database for a fixed-shape writer. Caller closes.
 *
 * A WRITE opens the file it is about to change, so every rule of the read path is here plus three:
 *   - `projectId` ties it to `projects/<that project>/databases/` (and, with the managed rule, refuses
 *     a file with more than one link);
 *   - `expect: {dev, ino}` pins it to the file the caller checked, and the device+inode is confirmed
 *     AGAIN after SQLite has opened it;
 *   - the checked path is held with O_NOFOLLOW for the whole open and must still resolve to itself.
 * A mismatch throws `DATASET_FILE_CHANGED`; nothing is written through a handle that changed.
 *
 * @param {string} p the checked file's real path
 * @param {{projectId?: number|string|null, expect?: {dev: number, ino: number}|null}} [opts]
 */
export function openManagedDatasetWritable(p, { projectId = null, expect = null } = {}) {
  const home = projectIdOf(projectId);
  const path = assertDataset(p, home == null ? { managedOnly: true } : { managedOnly: true, projectId: home });
  let fd;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  } catch {
    throw new Error("dataset file could not be opened safely");
  }
  try {
    const held = fstatSync(fd);
    if (!held.isFile()) throw new Error("dataset path is not a file");
    if (Number(held.nlink) > 1) throw new Error(DATASET_HARD_LINK);
    const pin = normalizeExpect(expect) ?? { dev: held.dev, ino: held.ino };
    if (held.dev !== pin.dev || held.ino !== pin.ino) throw new Error(DATASET_FILE_CHANGED);
    const db = new Database(path, { fileMustExist: true });
    let after;
    try { after = { real: realpathSync(path), st: statSync(path) }; } catch { after = null; }
    if (!after || after.real !== path || after.st.dev !== pin.dev || after.st.ino !== pin.ino) {
      db.close();
      throw new Error(DATASET_FILE_CHANGED);
    }
    if (Number(after.st.nlink) > 1) {
      db.close();
      throw new Error(DATASET_HARD_LINK);
    }
    db.pragma("busy_timeout = 10000");
    return db;
  } finally {
    closeSync(fd);
  }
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
 *
 * A handle whose file was unlinked under it reads back as `<path> (deleted)`.
 * That is still a handle on this path — it is exactly what a swap-and-restore
 * leaves behind — so it is compared like any other; skipping it would let a
 * decoy opened for the authorizer be swapped away again before the check runs.
 */
function openHandleInodes(path) {
  if (process.platform !== "linux") return null;
  let names;
  try { names = readdirSync("/proc/self/fd"); } catch { return null; }
  const deleted = `${path} (deleted)`;
  const out = [];
  for (const name of names) {
    let target;
    try { target = readlinkSync(`/proc/self/fd/${name}`); } catch { continue; }
    if (target !== path && target !== deleted) continue;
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
 *   3. where /proc can show it, EVERY descriptor this process holds on that path
 *      (SQLite's own main-database handle included — and, on the `denyPragma`
 *      path, the judged connection's own handle, see `assertConnectionFdsPinned`)
 *      must be that same inode — all of them, never just the first.
 * Step 3 is best effort here: with no /proc (or no descriptor naming the path)
 * there is nothing to compare, so it is skipped rather than guessed at. The
 * `denyPragma` path does NOT skip it: it identifies its connection's descriptors
 * by number and fails closed where /proc cannot be read. The residual window is
 * a swap-and-restore that completes inside SQLite's open, which needs write
 * access to the datasets folder and yields a read-only connection either way.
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
 * The descriptor NUMBERS this process holds open right now, or `null` when `/proc/self/fd` cannot be
 * read (not Linux, or no /proc).
 *
 * A number whose descriptor no longer answers is left out: reading this listing holds the directory
 * open, and that descriptor is closed by the time the caller gets the answer, so its number is free
 * again — a handle opened next may take it, and it is then a NEW descriptor, not one seen here.
 */
function openFdNumbers() {
  let names;
  try { names = readdirSync("/proc/self/fd"); } catch { return null; }
  const out = new Set();
  for (const name of names) {
    const fd = Number(name);
    if (!Number.isInteger(fd) || fd < 0) continue;
    try { fstatSync(fd); } catch { continue; }
    out.add(fd);
  }
  return out;
}

/**
 * The descriptor numbers present now that were NOT present in `before`; `null` when either listing
 * could not be read. Only this process's own descriptors can appear in a synchronous span, so the
 * difference is exactly what was opened in between.
 */
function newFdNumbers(before) {
  if (!before) return null;
  const after = openFdNumbers();
  if (!after) return null;
  return [...after].filter((fd) => !before.has(fd));
}

/**
 * Refuse unless every descriptor the judged connection opened is the pinned file.
 *
 * The descriptors are found by NUMBER (`newFdNumbers`), never by the path one readlinks to: a RENAME —
 * the connection opened on a decoy, the decoy renamed to another name, the checked file put back —
 * leaves the connection's descriptor naming neither the dataset path nor `<path> (deleted)`, so a
 * name-matching check skips it and the pin passes while a different file is queried.
 *
 * FAIL CLOSED, with `DATASET_FILE_CHANGED`: no descriptor to identify, `/proc/self/fd` unreadable, or
 * any new descriptor `fstat`ing to another device+inode.
 *
 * @param {Set<number>|null} before the descriptors held before the connection opened
 * @param {{exec: Function}} conn the judged connection
 * @param {{dev: number, ino: number}} pin the file that was checked
 */
function assertConnectionFdsPinned(before, conn, pin) {
  let fresh = newFdNumbers(before);
  if (fresh && fresh.length === 0) {
    // A build that opens the database file LAZILY has not opened it yet: one constant read of the
    // schema forces it, and the descriptors are looked for again. (This build opens it at
    // construction, measured, so this is the fallback for a build that does not.)
    try { conn.exec("SELECT 1 FROM sqlite_master LIMIT 0"); } catch { /* the pin below decides */ }
    fresh = newFdNumbers(before);
  }
  if (!fresh || fresh.length === 0) throw new Error(DATASET_FILE_CHANGED);
  for (const fd of fresh) {
    let st;
    try { st = fstatSync(fd); } catch { throw new Error(DATASET_FILE_CHANGED); }
    if (st.dev !== pin.dev || st.ino !== pin.ino) throw new Error(DATASET_FILE_CHANGED);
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
 * A fault a TEST may inject into a `denyPragma` statement's prepare. `null` in every other context
 * (nothing in this repo sets it but a test).
 */
let preParseFault = null;

/**
 * TEST-ONLY seam: inject a fault into the prepare of a `denyPragma` statement. The injected function
 * runs FIRST and the real `prepare` always runs after it, so an injected fault can only make the query
 * REFUSE MORE — never skip the judgement, never un-deny. It exists so the fail-closed rule can be
 * proven with an injected failure rather than by finding a statement the engine happens to fail on.
 *
 * `null` (or anything that is not a function) removes the fault.
 */
export function _setPreParseFaultForTest(fn) {
  preParseFault = typeof fn === "function" ? fn : null;
}

/**
 * A hook a TEST may install to swap the dataset file at one exact point of a query: `"before-check"`
 * just before the judged connection opens, `"before-pin"` just before the device+inode pin is checked,
 * and `"before-run"` just before the caller's statement is prepared on the judged connection — the
 * point where two engines would have let a file be rewritten between the judgement and the run. (On
 * the better-sqlite3 path `"before-pin"` is the last point before its statement is prepared.) `null`
 * in every other context (nothing in this repo sets it but a test); it can only observe the opens,
 * never change the order in which they happen.
 */
let checkSeam = null;

/**
 * TEST-ONLY seam: install the check seam (`(stage) => void`), or `null` to remove it. TEST USE ONLY.
 */
export function _setCheckSeamForTest(fn) {
  checkSeam = typeof fn === "function" ? fn : null;
}

/** Run the check seam, if a test installed one. */
function fireCheckSeam(stage) {
  if (checkSeam) checkSeam(stage);
}

/**
 * Judge a `denyPragma` statement with SQLite's own authorizer, AT PREPARE.
 *
 * `node:sqlite`'s `DatabaseSync` is opened read-only (`PRAGMA query_only = ON` first, exactly the
 * settings the better-sqlite3 read path makes) and given an authorizer that answers SQLITE_DENY for:
 *   - every action a read does NOT produce — the allowed ones are `SQLITE_SELECT`, `SQLITE_READ`,
 *     `SQLITE_FUNCTION` and `SQLITE_RECURSIVE` — so a statement that would write is refused while it
 *     is compiled, never stepped and never left to the read-only connection to refuse at run time;
 *   - `SQLITE_PRAGMA` — every `PRAGMA …`, `EXPLAIN PRAGMA …` included;
 *   - `SQLITE_READ` of a table whose name starts with `pragma_` — a
 *     table-valued pragma (`pragma_table_info('t')`, `"pragma_database_list"()`,
 *     `[pragma_…]`, `` `pragma_…` ``) arrives as a READ, not a PRAGMA and not a
 *     function, with the name exactly as written (so the compare is
 *     case-insensitive). A VIEW over one expands at prepare, so it is denied here too;
 *   - `SQLITE_FUNCTION` whose function name starts with `pragma_`. SQLite
 *     reports the name in `arg2`; `arg1` is NULL for this action;
 *   - `SQLITE_ATTACH` and `SQLITE_DETACH` — a row read needs neither, and an attached
 *     database is a second file this check has no pin for;
 *   - `SQLITE_FUNCTION` whose function name (arg2, lower-cased) is exactly
 *     `load_extension` — that loads native code out of a file's own folder.
 *
 * A denial of the PRAGMA family (every item after the first) takes the PRAGMA sentence
 * (`DATASET_PRAGMA_REFUSED`, which the report block maps to `query_refused`); a denial of any other
 * action takes the read-only sentence (`READ_ONLY_REFUSAL`) — the one better-sqlite3's
 * `stmt.readonly` check gives — so a caller cannot tell which engine answered.
 *
 * That judgement is made ON THE CONNECTION THE STATEMENT THEN RUNS ON: the authorizer is installed
 * before any caller SQL is prepared, and the statement is prepared and stepped on that same
 * connection (see `runJudgedStatement`), so no engine that did not judge it ever runs it.
 *
 * FAIL CLOSED: a denial throws one of those two sentences, and ANY other
 * prepare failure throws `DATASET_PRAGMA_UNCHECKED` — the statement was never
 * judged, so it is refused rather than run.
 */
function statementGuard(constants) {
  const readActions = new Set(READ_AUTHORIZER_ACTIONS.map((name) => constants[name]));
  const state = { denied: false, asPragma: false };
  const deny = (asPragma) => {
    state.denied = true;
    if (asPragma) state.asPragma = true;
    return constants.SQLITE_DENY;
  };
  return {
    /** Whether SQLite reported anything the authorizer denied. */
    wasDenied: () => state.denied,
    /** Whether the denial was one of the PRAGMA family's, which keeps the PRAGMA sentence. */
    deniedAsPragma: () => state.asPragma,
    authorizer: (action, arg1, arg2) => {
      // The PRAGMA family, first, so it keeps its own sentence: a PRAGMA, ATTACH, DETACH,
      // `load_extension()`, or a table-valued pragma (a READ or a FUNCTION whose name it is).
      if (action === constants.SQLITE_PRAGMA) return deny(true);
      if (action === constants.SQLITE_ATTACH || action === constants.SQLITE_DETACH) return deny(true);
      if (action === constants.SQLITE_FUNCTION && loweredName(arg2) === "load_extension") return deny(true);
      if (action === constants.SQLITE_FUNCTION && loweredName(arg2).startsWith("pragma_")) return deny(true);
      if (action === constants.SQLITE_READ && loweredName(arg1).startsWith("pragma_")) return deny(true);
      // Everything a READ does is allowed; every other action is a write path this check never runs,
      // denied here at PREPARE rather than left to the read-only connection at run time.
      if (!readActions.has(action)) return deny(false);
      return constants.SQLITE_OK;
    },
  };
}

/**
 * The authorizer actions a READ produces, and so the only ones this module allows. Measured on SQLite
 * 3.53.4 and 3.54.1 (`node:sqlite`): a plain read reports `SQLITE_SELECT` and `SQLITE_READ`, plus `SQLITE_FUNCTION`
 * for a function call and `SQLITE_RECURSIVE` for a recursive CTE, and nothing else. A write, a DDL
 * statement, `BEGIN`/`SAVEPOINT`, `ANALYZE`, an `ATTACH` and every `PRAGMA` report something else.
 */
const READ_AUTHORIZER_ACTIONS = Object.freeze(["SQLITE_SELECT", "SQLITE_READ", "SQLITE_FUNCTION", "SQLITE_RECURSIVE"]);

/**
 * Every authorizer action code a `denyPragma` check relies on. A build whose `node:sqlite` constants
 * lack one of them cannot make every denial, so it fails closed like a host with no `node:sqlite`.
 */
const NEEDED_AUTHORIZER_CONSTANTS = Object.freeze([
  "SQLITE_OK", "SQLITE_DENY", "SQLITE_PRAGMA", "SQLITE_READ", "SQLITE_FUNCTION", "SQLITE_ATTACH", "SQLITE_DETACH",
  "SQLITE_SELECT", "SQLITE_RECURSIVE",
]);

/**
 * Open the ONE connection a `denyPragma` statement is judged and then run on.
 *
 * `node:sqlite`'s `DatabaseSync`, read-only (`readOnly`, which also means the file must exist — what
 * better-sqlite3's `fileMustExist` says), with `PRAGMA query_only = ON` set FIRST — every setting
 * `openDatasetReadOnly` makes on open — and only THEN the authorizer, so nothing of any kind can write
 * and every statement that follows is judged.
 *
 * @param {string} path an already-checked real dataset path
 * @returns {{db: object, guard: {wasDenied: Function, authorizer: Function}}}
 * @throws {Error} the host sentence when this Node has no usable authorizer, `DATASET_PRAGMA_UNCHECKED`
 *   when the connection or its settings could not be established (nothing is run then)
 */
function openJudgedConnection(path) {
  const { DatabaseSync, constants } = nodeSqlite() ?? {};
  if (typeof DatabaseSync !== "function" || !constants
      || NEEDED_AUTHORIZER_CONSTANTS.some((name) => typeof constants[name] !== "number")) {
    // No authorizer to judge with, so nothing is run.
    throw new Error("this host cannot check a statement for PRAGMAs, so it was not run");
  }
  let db;
  try {
    db = new DatabaseSync(path, { readOnly: true });
  } catch {
    // Fail closed: a connection that could not be opened judged nothing.
    throw new Error(DATASET_PRAGMA_UNCHECKED);
  }
  try {
    db.exec("PRAGMA query_only = ON");
    const guard = statementGuard(constants);
    db.setAuthorizer(guard.authorizer);
    return { db, guard };
  } catch {
    // Fail closed: a connection that could not be made read-only and judged is not used.
    try { db.close(); } catch {}
    throw new Error(DATASET_PRAGMA_UNCHECKED);
  }
}

/**
 * Refuse a text that holds more than one statement (`Only one statement per query.`).
 *
 * `node:sqlite` takes the text's FIRST statement and never looks at a tail, so the rule
 * better-sqlite3 gets from `sqlite3_prepare`'s tail pointer is applied here — on the boundary SQLite
 * itself reports in `sourceSQL`, the prepared statement's own text verbatim (leading comments
 * included). What follows must be nothing but whitespace and comments, exactly the test
 * better-sqlite3 applies to its tail; anything else is a second statement.
 *
 * FAIL CLOSED: a build that reports no usable `sourceSQL` boundary cannot prove the text is one
 * statement, so it is refused as `DATASET_PRAGMA_UNCHECKED` rather than run.
 */
function assertSingleStatement(stmt, sql) {
  const source = stmt.sourceSQL;
  if (typeof source !== "string" || !sql.startsWith(source)) throw new Error(DATASET_PRAGMA_UNCHECKED);
  let tail = sql.slice(source.length);
  for (;;) {
    tail = tail.replace(/^\s+/, "");
    if (tail.startsWith("/*")) {
      const end = tail.indexOf("*/", 2);
      if (end < 0) return; // an unterminated block comment runs to the end of the text
      tail = tail.slice(end + 2);
      continue;
    }
    if (tail.startsWith("--")) {
      const nl = tail.indexOf("\n");
      if (nl < 0) return;
      tail = tail.slice(nl + 1);
      continue;
    }
    break;
  }
  if (tail) throw new Error("Only one statement per query.");
}

/** Whether a `node:sqlite` failure is SQLite's SQLITE_READONLY: the statement tried to write. */
function isReadonlyRefusal(err) {
  if (!err) return false;
  if (err.errcode === SQLITE_READONLY_ERRCODE) return true;
  return /attempt to write a readonly database/i.test(String(err.errstr || err.message || ""));
}

/**
 * The refusal a denied statement reports: the PRAGMA sentence for the PRAGMA family (the one a caller
 * already maps), and the read-only sentence for every other action the allow-list refuses — the same
 * wording better-sqlite3's `stmt.readonly` check gives.
 */
function denialRefusal(guard) {
  return new Error(guard.deniedAsPragma() ? DATASET_PRAGMA_REFUSED : READ_ONLY_REFUSAL);
}

/**
 * Prepare the caller's statement on the judged connection and step it THERE: the statement the
 * authorizer judged is the statement that runs.
 *
 * The read-only rule, the row and byte caps and the row shape are the better-sqlite3 path's, applied
 * to this engine (`assertSingleStatement`, `collectRows`), so both paths answer the same rows and the
 * same sentences. Nothing that is not a read is stepped: the authorizer refuses a write while the
 * statement is prepared (`denialRefusal`), and a statement with no result columns is refused on its
 * column count alone (`NO_ROWS_REFUSAL`) — `VACUUM` and `REINDEX` report no authorizer action at all,
 * so that rule, not the allow-list, is what stops them.
 */
function runJudgedStatement(conn, sql, { cap, byteCap, started }) {
  let stmt;
  try {
    // A test's injected fault runs FIRST; the real prepare always runs after it, so the seam can only
    // make this refuse more, never skip the judgement.
    if (preParseFault) preParseFault(sql);
    stmt = conn.db.prepare(sql);
  } catch {
    // Fail closed. A denial has a sentence of its own (the PRAGMA family's, or the read-only one);
    // anything else means the statement was never judged, so it is refused instead of being run.
    throw conn.guard.wasDenied() ? denialRefusal(conn.guard) : new Error(DATASET_PRAGMA_UNCHECKED);
  }
  // A denial always fails the prepare; if some SQLite build did not, nothing is run either.
  if (conn.guard.wasDenied()) throw denialRefusal(conn.guard);
  assertSingleStatement(stmt, sql);
  const columns = columnNames(stmt);
  if (columns.length === 0) {
    // A statement with no result columns is not a read, and it is refused BEFORE anything is stepped.
    // A `VACUUM` or a `REINDEX` reports no authorizer action of any kind, so the allow-list cannot be
    // what catches them; nothing has to run to know the answer. The better-sqlite3 path also refuses
    // every one of these before its own `stmt.run()` — as a write when SQLite calls it one, with this
    // sentence when it returns no rows — and both wordings are the shared ones.
    throw new Error(NO_ROWS_REFUSAL);
  }
  try {
    // The row values better-sqlite3 hands back, from this engine: integers as JS numbers (a value
    // beyond 2^53 rounds exactly as its own `sqlite3_column_double` conversion does, where
    // node:sqlite's default number mode THROWS) and rows as value arrays, so ONE shaping function
    // (`collectRows`) builds both engines' row objects.
    stmt.setReadBigInts(true);
    stmt.setReturnArrays(true);
  } catch {
    // A build without those knobs cannot be made to answer the same rows, so nothing is run.
    throw new Error(DATASET_PRAGMA_UNCHECKED);
  }
  let collected;
  try {
    collected = collectRows(columns, stmt.iterate(), cap, byteCap);
  } catch (err) {
    if (isReadonlyRefusal(err)) throw new Error(READ_ONLY_REFUSAL);
    throw err;
  }
  return {
    columns,
    rows: collected.rows,
    rowCount: collected.rows.length,
    truncated: collected.truncated,
    executionMs: Date.now() - started,
  };
}

/**
 * TEST-ONLY seam: open the FIRST-KEYWORD allowlist, so a test can hand the judged connection a
 * statement the public entry point refuses one step earlier (`VACUUM`, `REINDEX`, `BEGIN` …) and
 * prove what the authorizer and the column rule do with it. It opens that defence-in-depth gate only:
 * the authorizer, the one-statement rule, the read-only connection, and the row and byte caps still
 * judge and bound the statement. `false` in every other context (nothing in this repo sets it but a
 * test). TEST USE ONLY.
 */
let firstKeywordGateOpenForTest = false;

/** TEST-ONLY seam: open (`true`) or close the first-keyword allowlist. TEST USE ONLY. */
export function _setFirstKeywordGateForTest(open) {
  firstKeywordGateOpenForTest = open === true;
}

/**
 * Run one read-only statement on a dataset.
 *
 * `expect: { dev, ino }` pins the statement to the file a caller already
 * checked: the statement is refused with `DATASET_FILE_CHANGED` when the file
 * actually opened is not that one. On the `denyPragma` path the pin also covers
 * the judged connection's own descriptors, found by NUMBER (see
 * `assertConnectionFdsPinned`), and a call with no `expect` pins the file this
 * function opened by name instead of skipping the check. Callers that pass no
 * `expect` and no `denyPragma` behave exactly as before.
 *
 * `denyPragma: true` (opt-in, exactly `true`) refuses a statement that uses a
 * PRAGMA at all — `PRAGMA …`, `EXPLAIN PRAGMA …`, or a `pragma_*` table-valued
 * function under any spelling or case, a VIEW over one included — a
 * statement that ATTACHes, DETACHes or calls `load_extension()`, and any
 * statement that would change the database (only the actions a read produces
 * are allowed) or returns no rows. SQLite's own
 * authorizer judges it ON THE ONE CONNECTION THAT THEN PREPARES AND STEPS IT
 * (`runJudgedQuery`), so no statement is ever run by an engine that did not
 * judge it, and an in-place rewrite of the file between the judgement and the
 * run has nothing to exploit. A PRAGMA-family denial is `DATASET_PRAGMA_REFUSED`
 * and any other refused action takes the read-only sentence; it fails
 * CLOSED — a statement that cannot be judged or prepared is
 * `DATASET_PRAGMA_UNCHECKED` and is never run. Better-sqlite3 is not opened at
 * all for such a query. Without it nothing changes.
 *
 * @returns {{ columns: string[], rows: object[], rowCount: number, truncated: boolean, executionMs: number }}
 */
export function runReadOnlyQuery(p, sql, { maxRows = DEFAULT_MAX_ROWS, maxBytes = DEFAULT_MAX_BYTES, expect, denyPragma = false, projectId = null, sharedAllowed = false } = {}) {
  if (!firstKeywordGateOpenForTest && !READ_KEYWORDS.has(firstKeyword(sql))) {
    throw new Error("Only read-only queries (SELECT, WITH, EXPLAIN, PRAGMA, VALUES) are allowed.");
  }
  const { maxRows: cap, maxBytes: byteCap } = effectiveLimits({ maxRows, maxBytes });
  // The path rules this call is judged by: a caller can re-apply its tie at the moment of opening
  // (`projectId`, and `sharedAllowed` only ever true for the owner), so the child of an
  // off-process query re-checks what the parent decided.
  const pathOpts = { ...(projectIdOf(projectId) == null ? {} : { projectId: projectIdOf(projectId) }), sharedAllowed: sharedAllowed === true };
  // The pin a caller passed wins; otherwise the one this process received as a
  // query job (the child forwards the job's `expect` this way, since the job is
  // the only thing that crosses the process boundary).
  const pin = normalizeExpect(expect);
  // `denyPragma` runs on the judge's own connection; there is no second engine.
  if (denyPragma === true) return runJudgedQuery(p, String(sql), { cap, byteCap, pin, pathOpts });
  const db = openDatasetReadOnly(p, { ...pathOpts, ...(pin ? { expect: pin } : {}) });
  const start = Date.now();
  try {
    // The connection is open on the file that was checked; that file must still be the pinned one.
    if (pin) {
      fireCheckSeam("before-pin");
      assertUnchangedSinceCheck(p, pin);
    }
    let stmt;
    try {
      stmt = db.prepare(String(sql));
    } catch (err) {
      if (/more than one statement/i.test(err.message)) throw new Error("Only one statement per query.");
      throw err;
    }
    if (!stmt.readonly) throw new Error(READ_ONLY_REFUSAL);
    if (!stmt.reader) throw new Error(NO_ROWS_REFUSAL);
    const columns = columnNames(stmt);
    // Raw value arrays: ONE shaping function (collectRows) builds the row objects both paths return.
    const { rows, truncated } = collectRows(columns, stmt.raw(true).iterate(), cap, byteCap);
    return { columns, rows, rowCount: rows.length, truncated, executionMs: Date.now() - start };
  } finally {
    db.close();
  }
}

/**
 * Run one statement on the judged connection: open it, prove the file it opened, then prepare and step
 * the caller's statement ON IT (`runJudgedStatement`). The connection is closed whatever happens, and
 * so is the `O_NOFOLLOW` descriptor this path holds while the connection opens — the same hold
 * `openDatasetReadOnly` takes, so the file cannot be swapped by a symlink underneath either path.
 */
function runJudgedQuery(p, sql, { cap, byteCap, pin, pathOpts = {} }) {
  const path = assertDataset(p, { ...pathOpts, ...(pin ? { expect: pin } : {}) });
  const started = Date.now();
  let held = null;
  let conn = null;
  try {
    try {
      held = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    } catch {
      throw new Error("dataset file could not be opened safely");
    }
    const heldStat = fstatSync(held);
    if (!heldStat.isFile()) throw new Error("dataset path is not a file");
    // The file this call is pinned to: the caller's device+inode, else the file this process just
    // opened by name (which the path rules above have already accepted).
    const pinned = pin ?? { dev: heldStat.dev, ino: heldStat.ino };
    // The descriptors this process holds BEFORE the connection opens: whatever is new after it belongs
    // to this connection, whatever path those numbers readlink to.
    const before = openFdNumbers();
    fireCheckSeam("before-check");
    conn = openJudgedConnection(path);
    // The judged connection is open; the file it opened must be the file that was checked. Both checks
    // below are that pin, and neither is skipped.
    fireCheckSeam("before-pin");
    // (1) The file THIS connection opened, found by descriptor NUMBER and `fstat`ed against the pin.
    assertConnectionFdsPinned(before, conn.db, pinned);
    // (2) Today's rule beside it: the path is still itself, still that inode, and every descriptor this
    // process holds ON THE PATH is that inode too.
    assertUnchangedSinceCheck(path, pinned);
    // Nothing may touch the file between those checks and the prepare, and it would not help if it did:
    // the statement is judged AND run on this connection, so a view rewritten in place from here on
    // expands at prepare and is DENIED by the authorizer instead of run unchecked.
    fireCheckSeam("before-run");
    return runJudgedStatement(conn, sql, { cap, byteCap, started });
  } finally {
    if (held !== null) { try { closeSync(held); } catch {} }
    if (conn) { try { conn.db.close(); } catch {} }
  }
}

/** Column names, in order, for a prepared statement that returns data. */
function columnNames(stmt) {
  return stmt.columns().map((c) => c.name);
}

/**
 * One column value, shaped as better-sqlite3 shapes it — the row shape BOTH paths share:
 *   - SQLite INTEGER: a JS number. node:sqlite hands integers back as BigInt under
 *     `setReadBigInts(true)` (and THROWS past 2^53 in its default number mode), so the conversion is
 *     `Number(value)` — exactly the double better-sqlite3's own `sqlite3_column_double` gives, a value
 *     beyond 2^53 rounding rather than failing;
 *   - SQLite BLOB: a Buffer (node:sqlite hands back a Uint8Array);
 *   - REAL: a JS number, TEXT: a string, NULL: null — identical on both engines already.
 */
function rowValue(value) {
  if (typeof value === "bigint") return Number(value);
  if (value instanceof Uint8Array && !Buffer.isBuffer(value)) return Buffer.from(value);
  return value;
}

/**
 * One row object from a row of raw values: plain, keyed by column name in column order, a duplicate
 * column name keeping the LAST value — as better-sqlite3's own object rows do.
 */
function rowObject(columns, values) {
  const row = {};
  for (let i = 0; i < columns.length; i += 1) row[columns[i]] = rowValue(values[i]);
  return row;
}

/**
 * Step `values` (an iterable of raw value arrays, one per row) into capped row objects. BOTH paths —
 * better-sqlite3 (`stmt.raw(true).iterate()`) and the judged `node:sqlite` connection — shape and cap
 * their rows here, so the two engines cannot drift apart in value type, key order or caps.
 */
function collectRows(columns, values, cap, byteCap) {
  const rows = [];
  let truncated = false;
  let bytes = 0;
  for (const raw of values) {
    if (rows.length >= cap) { truncated = true; break; }
    const row = rowObject(columns, raw);
    bytes += rowBytes(row);
    if (bytes > byteCap) { truncated = true; break; }
    rows.push(row);
  }
  return { rows, truncated };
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
export function readDatasetSchema(p, opts = {}) {
  const db = openDatasetReadOnly(p, opts);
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
 * `projectId`/`sharedAllowed` (optional) travel with the job too, so the child re-applies the path
 * rules to the path it is about to open (tied to that project, and the shared `datasets/` folder only
 * when it is allowed) instead of trusting the parent's decision.
 *
 * `denyPragma: true` (optional) travels with the job the same way (only when it
 * is exactly `true`), and makes the child refuse a statement that uses a
 * PRAGMA. Callers that do not set it behave exactly as before.
 */
export function runReadOnlyQueryAsync(p, sql, opts = {}) {
  const { maxRows, maxBytes, timeoutMs } = effectiveLimits(opts);
  const job = { op: "query", path: p, sql: String(sql), maxRows, maxBytes, ...pathOptsForJob(opts) };
  const pin = normalizeExpect(opts.expect);
  if (pin) job.expect = pin;
  if (opts.denyPragma === true) job.denyPragma = true;
  return runInChild(job, timeoutMs);
}

/** readDatasetSchema off-process (COUNT(*) on a large table can be slow). */
export function readDatasetSchemaAsync(p, { timeoutMs, ...opts } = {}) {
  const job = { op: "schema", path: p, ...pathOptsForJob(opts) };
  const pin = normalizeExpect(opts.expect);
  if (pin) job.expect = pin;
  return runInChild(job, timeoutMs);
}

/** A job's share of the path rules: the caller's tie, and the shared folder only when it is allowed. */
function pathOptsForJob(opts = {}) {
  const home = projectIdOf(opts.projectId);
  return {
    ...(home == null ? {} : { projectId: home }),
    ...(opts.sharedAllowed === true ? { sharedAllowed: true } : {}),
  };
}
