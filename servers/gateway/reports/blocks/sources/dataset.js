/**
 * The `dataset` block: ONE read-only SQL query against a SQLite file in the report's own project.
 *
 * Settings: `{database, sql}`. `database` is a plain FILE NAME — no folder, no path, no `..` — and the
 * file it names is `join(managedDatabasesDir(projectId), database)`, where `projectId` is the REPORT's own
 * `project_id`. The settings and the report's project both belong to the sealed recipe (the live set the
 * owner approved), so the sealed recipe alone decides which file a report reads.
 *
 * NO ROW IS CONSULTED. This block never reads crow.db: not `data_backends`, not `project_spaces`, nothing.
 * A `connection_ref` column can be rewritten by a contained bot (crow.db is bound read-write into every
 * contained bot), and a report the owner already sealed would then have read — and mailed or published —
 * another project's data, because the seal covers the recipe and the report's project, never a row. So the
 * indirection is gone: there is no dataset id to resolve and no row's `project_id` or path to trust.
 *
 * WHICH FILES MAY BE OPENED, all of it required, else `dataset_not_available`:
 *   1. `realpathSync(managedDatabasesDir(projectId))` must exist (the project's own databases folder);
 *   2. `realpathSync(join(folder, database))` must exist, and its parent directory must be EXACTLY that
 *      real folder — so a symlink planted in the folder that points at another project's database, at
 *      the shared `datasets/` folder, or at crow.db is refused, whatever its name;
 *   2b. that real folder must ALSO be exactly
 *      `join(realpathSync(join(dataDir(), "projects")), String(projectId), "databases")` — the folder the
 *      project's own place in the projects tree names. `projects/<id>/databases` being ITSELF a symlink
 *      (to `../<other>/databases`) makes both sides of step 2 resolve to the other project's folder, so
 *      step 2 alone would pass and project A would read project B's data; the same holds when
 *      `projects/<id>` is the symlink. Requiring the resolved folder to equal the one built from the
 *      resolved projects folder refuses both: no component from `projects/` down may be a link;
 *   3. `resolveDatasetPath(realFile, { managedOnly: true })` must be `ok` (servers/shared/
 *      sqlite-datasets.js): `projects/<id>/databases/` only, and never one of Crow's own databases — by
 *      realpath AND by device+inode, so a hard link to crow.db is refused as well;
 *   4. the REAL path is what the engine is handed, so no second resolution happens after the check.
 * The shared `datasets/` folder is never reachable from this block at all (step 3 excludes it).
 *
 * THE FILE CHECKED IS THE FILE QUERIED. Steps 1–3 run HERE, and the query runs in a child process that
 * opens the path by name; a writer in the project's databases folder could swap the file in between. So
 * the block also `statSync`s the checked real file and hands its device+inode to the engine as
 * `expect: {dev, ino}`, and the child re-checks that pin AFTER its read-only connection is open and
 * BEFORE any statement is prepared (see `assertUnchangedSinceCheck`). A file that is no longer the one
 * that was checked is `dataset_not_available`, never read.
 *
 * WHAT THE PIN DOES NOT COVER: a writing party that keeps the INODE and rewrites the bytes in place. A
 * contained bot (or anything else that can write this project's databases folder) that opens the approved
 * file and edits it in place is not caught by the pin — the pin refuses a SWAP of the file, not an edit of
 * it — and the block then answers rows from the edited file. That is the SAME trust this block already
 * places in `workspace_file`: the file is the project's own data, in the project's own folder, and the
 * block was approved to read that data. A project's own writer changing it changes only what that project
 * reads; it cannot make the block read another project's file (steps 1–4 above are about WHICH file, and
 * an in-place edit never changes that answer).
 *
 * HOW IT RUNS is `runReadOnlyQueryAsync`, the only query engine this repository has: one statement in a
 * child process, on a read-only connection, with `PRAGMA query_only`, the first-keyword allowlist,
 * SQLite's own `stmt.readonly` and `stmt.reader` checks, and row, byte and wall-clock caps. Nothing here
 * opens the file itself, and there is no second engine.
 *
 * THE TRUST BOUNDARY: the engine parses a SQLite file the project's owner put in the project's databases
 * folder. A crafted file is parsed by SQLite in a child process under the engine's caps (row count, result
 * bytes, child heap and data segment, wall clock); that is the trust boundary. Nothing here inspects a
 * file's contents, and a file that exhausts a cap fails as a code word once the child is gone.
 *
 * PRAGMA IS REFUSED BY SQLITE'S AUTHORIZER, not by reading the statement's text. A dataset read is a SELECT
 * of rows; a PRAGMA reaches schema and connection state (`pragma_database_list` even returns the host PATH
 * of the file), so `denyPragma: true` goes to the engine with the pin, and every statement — `PRAGMA …`,
 * `EXPLAIN PRAGMA …`, and a `pragma_*` table-valued function under ANY spelling (`pragma_table_info('t')`,
 * `"pragma_database_list"()`, `[pragma_database_list]`, backticks, any case) — is judged by
 * `node:sqlite`'s authorizer as SQLite parses it (see `assertNoPragma` in servers/shared/
 * sqlite-datasets.js) and refused as `query_refused` (`DATASET_PRAGMA_REFUSED`). An earlier version
 * stripped comments and quoted text and then looked for the word `pragma`, which a quoted function name
 * like `"pragma_database_list"()` walked straight past: text matching is gone, and the authorizer is the
 * one rule. PRAGMA text INSIDE a string literal or column alias is data, so `SELECT 'pragma' AS w` and
 * `SELECT 1 AS "pragma"` still run.
 *
 * AT MOST TWO OF THIS BLOCK'S QUERIES ARE IN FLIGHT. The engine allows `MAX_QUERY_WORKERS` child
 * processes for the WHOLE gateway and answers "busy" beyond that, so one block (or one report with
 * several dataset blocks) must not take the whole pool. A module-level counter allows two; a third waits
 * in a FIFO queue for at most 10 s and then answers `query_busy`. The counter is released in a `finally`,
 * so a refusal, a timeout or a crash gives its slot back.
 *
 * FAILURES ARE CODE WORDS, never the engine's message text (which could quote the statement or a table):
 *   - `dataset_not_available` — the settings name no readable file in this report's project folder (a
 *                                symlinked folder included, see step 2b), or the file that was checked is
 *                                no longer the file the engine opened (see `DATASET_FILE_CHANGED`);
 *   - `query_refused`          — the block or the engine refused the statement: PRAGMA, not read-only,
 *                                more than one statement, or a statement that returns no rows;
 *   - `query_busy`             — this block's two slots stayed taken for longer than its wait;
 *   - `query_timeout`          — the wall-clock cap fired and the query process was killed;
 *   - `query_failed`           — anything else (a syntax error, an unknown table, the engine's own busy
 *                                slot);
 *   - `bad_settings`           — the settings a stored recipe carried are not the settings this block
 *                                accepts (the same checks `validate` makes, repeated at run time).
 *
 * A result is `{items: rows}` — one plain object per row, keyed by column, as the engine returned them.
 * The engine caps a read at `MAX_ITEMS` rows (and at its byte cap); when it says the result was
 * TRUNCATED the block also answers the advisory `warnings: [{message: "dataset_rows_truncated"}]`, which
 * the executor records without failing the run.
 *
 * This block stores no state: nothing here calls `ctx.setState`, and nothing here makes a network call.
 */
import { realpathSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { MAX_ITEMS } from "./csv.js";
import {
  DATASET_FILE_CHANGED,
  DATASET_PRAGMA_REFUSED,
  dataDir,
  managedDatabasesDir,
  resolveDatasetPath,
  runReadOnlyQueryAsync,
} from "../../../../shared/sqlite-datasets.js";

/** The longest statement this block accepts. */
export const SQL_MAX = 20000;

/** How many of this block's queries may hold an engine slot at once. */
const MAX_CONCURRENT = 2;
/** How long a query waits for a slot before it answers `query_busy`. */
const SLOT_WAIT_MS = 10_000;

/**
 * A dataset setting is a plain FILE NAME: one leading alphanumeric, then letters, digits, dot, dash or
 * underscore, at most 100 characters. No folder, no path, no leading dot, no `..` (the first character
 * rule already refuses a name that starts with a dot; the explicit check is kept for the reader).
 */
const DATABASE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
/** The file suffixes a dataset may use, matched case-insensitively. */
const DATABASE_SUFFIXES = Object.freeze([".db", ".sqlite", ".sqlite3"]);

/**
 * The engine's own refusal sentences, as prefixes. `sqlite-datasets.js` reports a refused statement with
 * one of these and nothing else, so this list is the whole mapping from "the engine would not run it" to
 * `query_refused`. A new refusal added there without an entry here is `query_failed`, which is still a
 * refusal — never a run.
 */
const REFUSED_PREFIXES = Object.freeze([
  "Only read-only queries",
  "Only one statement",
  "would change the database",
  "returns no rows",
  DATASET_PRAGMA_REFUSED,
]);

function isPlainObject(value) {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

/** A report's project id: a positive safe integer, and never a string that looks one. */
function isPositiveInteger(value) {
  return Number.isSafeInteger(value) && value > 0;
}

/** The statement setting: non-empty text, and no longer than `SQL_MAX`. */
function isStatement(value) {
  return typeof value === "string" && value.trim() !== "" && value.length <= SQL_MAX;
}

/** The database setting: a plain file name ending in a SQLite suffix, and nothing else. */
function isDatabaseName(value) {
  if (typeof value !== "string" || !DATABASE_NAME.test(value)) return false;
  if (value === "." || value === "..") return false;
  const lower = value.toLowerCase();
  return DATABASE_SUFFIXES.some((suffix) => lower.endsWith(suffix));
}

/**
 * What is wrong with one block's settings, as field tokens (never prose): `database`, `sql`, or the name
 * of any key this block does not know (`datasetId` included — the row indirection is gone).
 */
function validate(settings) {
  if (!isPlainObject(settings)) return ["settings"];
  const errors = [];
  for (const key of Object.keys(settings)) {
    if (key !== "database" && key !== "sql") errors.push(key);
  }
  if (!isDatabaseName(settings.database)) errors.push("database");
  if (!isStatement(settings.sql)) errors.push("sql");
  return errors;
}

/**
 * The REAL path of the one file this block may open, and the device+inode it had when it was checked, or
 * null.
 *
 * The settings name a file name; the report's own project names the folder. Every refusal — a folder that
 * does not exist, a file that does not exist, a real file that is not DIRECTLY in that folder (a symlink
 * inside it pointing elsewhere), a folder that is not the one the resolved projects tree names for this
 * id (`projects/<id>` or `projects/<id>/databases` being a symlink of its own), and anything
 * `resolveDatasetPath` refuses (the shared `datasets/` folder, Crow's own databases) — answers null, which
 * the caller reports as `dataset_not_available`.
 *
 * @param {number} projectId the report's own project id
 * @param {string} database the settings' plain file name
 * @returns {{path: string, expect: {dev: number, ino: number}}|null} the real path and its device+inode
 */
function realDatasetPath(projectId, database) {
  const folder = managedDatabasesDir(projectId);
  let realFolder;
  try {
    realFolder = realpathSync(folder);
  } catch {
    return null;
  }
  // The projects tree itself may be reached through a link (that is the operator's business), but NOTHING
  // below it may be: the folder this report may read is the one built from the resolved projects dir and
  // this report's own id. If `projects/<id>` or `projects/<id>/databases` is a symlink, its real path is
  // some other project's folder and no longer equals this, so the read is refused even though the file's
  // real parent would match the (also resolved) folder above.
  let realProjects;
  try {
    realProjects = realpathSync(join(dataDir(), "projects"));
  } catch {
    return null;
  }
  if (realFolder !== join(realProjects, String(projectId), "databases")) return null;
  let realFile;
  try {
    realFile = realpathSync(join(folder, database));
  } catch {
    return null;
  }
  // A symlink inside the folder that resolves anywhere but back into this exact folder is refused, with
  // no exception for another project's databases folder or for `datasets/`.
  if (dirname(realFile) !== realFolder) return null;
  const resolved = resolveDatasetPath(realFile, { managedOnly: true });
  if (!resolved || resolved.ok !== true || typeof resolved.path !== "string") return null;
  // The pin the engine re-checks in its child: the file that was just checked is the file it may open.
  let checked;
  try {
    checked = statSync(realFile);
  } catch {
    return null;
  }
  return { path: resolved.path, expect: { dev: checked.dev, ino: checked.ino } };
}

/* ------------------------------------------------------------ the block's own cap */

/**
 * The query engine, with a TEST-ONLY seam. `_setEngineForTest(fn)` replaces it and `null` restores the
 * real one; only tests call it, and nothing in production reads it.
 */
let engine = runReadOnlyQueryAsync;

/**
 * Install a test engine (`(path, sql, opts) => Promise<{rows, truncated}>`), or `null` for the real one.
 * TEST USE ONLY.
 *
 * @param {((path: string, sql: string, opts: object) => Promise<object>)|null|undefined} fn
 */
export function _setEngineForTest(fn) {
  engine = typeof fn === "function" ? fn : runReadOnlyQueryAsync;
}

/** Slots in use, and the FIFO of queries waiting for one. */
let slotsInUse = 0;
/** @type {{resolve: (taken: boolean) => void, timer: NodeJS.Timeout}[]} */
const slotQueue = [];

/**
 * Take an engine slot, waiting at most `SLOT_WAIT_MS` for one.
 *
 * @returns {Promise<boolean>} true when this query holds a slot, false when the wait ran out
 */
function takeSlot() {
  if (slotsInUse < MAX_CONCURRENT) {
    slotsInUse += 1;
    return Promise.resolve(true);
  }
  return new Promise((resolveTaken) => {
    const entry = { resolve: resolveTaken, timer: null };
    entry.timer = setTimeout(() => {
      const at = slotQueue.indexOf(entry);
      if (at !== -1) slotQueue.splice(at, 1);
      resolveTaken(false);
    }, SLOT_WAIT_MS);
    slotQueue.push(entry);
  });
}

/** Give a slot back: to the first waiter in line, else to the counter. */
function releaseSlot() {
  const next = slotQueue.shift();
  if (next) {
    clearTimeout(next.timer);
    // The slot passes straight to the waiter, so the counter stays where it is.
    next.resolve(true);
    return;
  }
  slotsInUse = Math.max(0, slotsInUse - 1);
}

/* ------------------------------------------------------------------------ the run */

/**
 * Which code word one engine failure is. The engine reports a failure only as a message, so the message
 * is classified here and never returned: an unknown message is `query_failed`, never passed through.
 */
export function queryFailureCode(err) {
  const text = err && typeof err.message === "string" ? err.message : "";
  if (/timed out/i.test(text)) return "query_timeout";
  for (const prefix of REFUSED_PREFIXES) {
    if (text.includes(prefix)) return "query_refused";
  }
  return "query_failed";
}

/** Whether one engine failure is the pinned file no longer being the file that was checked. */
export function isDatasetChangedError(err) {
  const text = err && typeof err.message === "string" ? err.message : "";
  return text.includes(DATASET_FILE_CHANGED);
}

async function run(ctx) {
  const settings = isPlainObject(ctx?.block?.settings) ? ctx.block.settings : {};
  const refuse = (code) => ({ sourceError: { message: code } });

  // A stored recipe could hold settings a save would have refused; the run applies the same checks.
  if (validate(settings).length) return refuse("bad_settings");

  // The report's OWN project is the folder, and it comes from the sealed report row, never a setting.
  const projectId = Number(ctx?.report?.project_id);
  if (!isPositiveInteger(projectId)) return refuse("dataset_not_available");

  const file = realDatasetPath(projectId, settings.database);
  if (!file) return refuse("dataset_not_available");

  if (!(await takeSlot())) return refuse("query_busy");

  let result;
  try {
    // `expect` pins the engine's child to the file checked above: if it is swapped before the child opens
    // it, the child refuses and the answer is `dataset_not_available`, never another file's rows.
    // `denyPragma` has SQLite's own authorizer refuse any statement that uses a PRAGMA (see the header).
    result = await engine(file.path, settings.sql, {
      maxRows: MAX_ITEMS,
      expect: file.expect,
      denyPragma: true,
    });
  } catch (err) {
    if (isDatasetChangedError(err)) return refuse("dataset_not_available");
    return refuse(queryFailureCode(err));
  } finally {
    releaseSlot();
  }

  const rows = Array.isArray(result?.rows) ? result.rows : [];
  const items = rows.map((entry) => (isPlainObject(entry) ? entry : {}));
  const answer = { items };
  if (result?.truncated === true) answer.warnings = [{ message: "dataset_rows_truncated" }];
  return answer;
}

export const datasetBlock = Object.freeze({
  type: "dataset",
  kind: "source",
  sourceBearing: true,
  validate,
  run,
});