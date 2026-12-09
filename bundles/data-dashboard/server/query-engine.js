/**
 * Data Dashboard — query engine.
 *
 * A thin adapter over the app's shared dataset helper
 * (servers/shared/sqlite-datasets.js), which owns every rule:
 *   - which files a `sqlite` backend may open (the data dir's datasets/ or
 *     projects/<id>/databases/, never one of Crow's own databases, checked
 *     by realpath and inode);
 *   - WHICH OF THOSE a stored `data_backends` row may name: the row is in
 *     bot-writable crow.db, so neither its `project_id` nor its path is trusted.
 *     The tie is the CALLER's own project (`datasetCallerScope`: the owner, a
 *     bot's verified home, a grant's project — anything else has none) and the
 *     row must also be filed under it (`datasetPathForBackendRow`). A caller
 *     with no project of its own, a row filed elsewhere, another project's
 *     databases folder and the shared `datasets/` folder are all refused;
 *   - the file that was checked is the file that is opened: `resolveBackendDataset`
 *     answers the checked path WITH its device+inode, and every read hands that
 *     back as the engine's `expect` pin;
 *   - read queries run in a short-lived child process with a time limit, on
 *     a read-only connection with `query_only`, one statement, SQLite's own
 *     read-only verdict, and row and byte caps enforced by stepping rows.
 *
 * There is no write path: crow_data_write is disabled while the Data
 * Dashboard is being retired. Import data with your own tools into the
 * datasets/ folder instead.
 *
 * Reached through the app root (never a repo-relative path) so the
 * installed copy under <CROW_HOME>/bundles/ resolves it too.
 */
import { appImport } from "./app-root.js";

const ds = await appImport("servers/shared/sqlite-datasets.js");

export const MAX_ROWS = ds.DEFAULT_MAX_ROWS;

/** Folder for the databases this bundle creates for a project. */
export function getProjectDbDir(projectId) {
  return ds.managedDatabasesDir(projectId);
}

/** True when `dbPath` may be opened as a dataset (opts are the helper's: projectId, sharedAllowed). */
export function isPathSafe(dbPath, opts = {}) {
  return ds.resolveDatasetPath(dbPath, opts).ok;
}

/**
 * The file a `data_backends` row names, re-checked against the CALLER.
 *
 * The server's caller is resolved once per call (`datasetCallerScope`) and handed in:
 *   - `{ owner: true }` is the operator, and keeps the rule this bundle always had (the shared
 *     `datasets/` folder or any project's `databases/` folder);
 *   - every other caller passes its OWN project (`projectId`) and the row must be filed under it —
 *     `projects/<that project>/databases/…` and nothing else. A row repointed at another project's
 *     database, a row filed under another project, and a caller with no project of its own are all
 *     refused.
 *
 * @param {{connection_ref?: string, project_id?: number|string|null}} row the `data_backends` row
 * @param {{owner?: boolean, projectId?: number|string|null}} [opts] the CALLER's scope
 * @returns {string} the checked real path
 * @throws {Error} the refusal sentence
 */
export function datasetPathForBackend(row, { owner = false, projectId = null } = {}) {
  return resolveBackendDataset(row, { owner, projectId }).path;
}

/**
 * The same judgement, answering the checked path WITH the device+inode it had when it was checked, so
 * a reader can pin the open to that exact file (a swap between the check and the open is refused by
 * the engine, in this process or in its query child).
 *
 * @param {{connection_ref?: string, project_id?: number|string|null}} row the `data_backends` row
 * @param {{owner?: boolean, projectId?: number|string|null}} [opts] the CALLER's scope
 * @returns {{path: string, expect: {dev: number, ino: number}}}
 * @throws {Error} the refusal sentence
 */
export function resolveBackendDataset(row, { owner = false, projectId = null } = {}) {
  const check = ds.datasetPathForBackendRow(row, { owner: owner === true, projectId });
  if (!check.ok) throw new Error(check.reason);
  return { path: check.path, expect: { dev: check.dev, ino: check.ino } };
}

/**
 * The caller's dataset scope, from an actor the server resolved for one call.
 * @param {{execute: Function}} db a Crow database client
 * @param {object|null|undefined} actor the call's actor
 * @returns {Promise<{owner: boolean, projectId: number|null}>}
 */
export async function callerScope(db, actor) {
  return ds.datasetCallerScope(db, actor);
}

/** The refusal sentences this bundle answers with, verbatim from the shared helper. */
export const REFUSALS = Object.freeze({
  noHome: ds.DATASET_NO_HOME,
  otherProject: ds.DATASET_OTHER_PROJECT,
  hardLink: ds.DATASET_HARD_LINK,
  ownProjectOnly: ds.DATASET_OWN_PROJECT_ONLY,
});

/**
 * Run one read-only statement on a dataset.
 *
 * `opts` reaches the engine as-is: `expect` (the checked file's device+inode), `projectId` and
 * `sharedAllowed` (the caller's tie, re-applied by the query child where it opens the path).
 * @returns {Promise<{columns: string[], rows: object[], rowCount: number, truncated: boolean, executionMs: number}>}
 */
export async function executeReadQuery(dbPath, sql, limit = MAX_ROWS, opts = {}) {
  // In a child process with a wall-clock limit and row + byte caps
  // (opts: { timeoutMs, maxBytes, expect, projectId, sharedAllowed }).
  return ds.runReadOnlyQueryAsync(dbPath, sql, { maxRows: limit, ...opts });
}

/** Tables, columns, row counts and indexes of a dataset (`opts` as `executeReadQuery`'s). */
export async function getSchema(dbPath, opts = {}) {
  // Off-process too: the panel renders this inside the gateway.
  return ds.readDatasetSchemaAsync(dbPath, opts);
}

/** Create an empty database in the project's managed folder; returns its path. */
export function createProjectDatabase(projectId, name) {
  return ds.createManagedDatabase(projectId, name);
}
