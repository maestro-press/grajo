#!/usr/bin/env node
/**
 * `convert-case-studies` — turn the old Data Dashboard case studies into Crow dashboards (plan 64/T7).
 *
 * The old shape is `data_case_studies` + `data_case_study_sections`: a study is a title plus an ordered list
 * of sections, each one `text`, `chart` or `map`, carrying its own `sql` and a JSON `config`. The new shape
 * is ONE report with `reports.delivery_mode = 'dashboard'` whose recipe is a list of blocks
 * (`servers/gateway/reports/blocks/`). This script maps one to the other, and NEVER writes either old
 * table: `data_case_studies` and `data_case_study_sections` are read only, so a conversion can be run
 * against a backup and the old data stays exactly as it was.
 *
 * HOW A SECTION BECOMES BLOCKS (in `sort_order` order, numerically — ties by section id — because real
 * data carries fractional values even though the column is declared INTEGER):
 *
 *   - `text`  -> one `text` present block: the section title is its heading, its content its body, and a
 *                caption is kept as the block's own `caption` setting.
 *   - `chart` -> a `dataset` source block (`{database, sql}`) followed by a `chart` present block whose
 *                `spec` is the ONE mapper's (`servers/shared/chart-spec.js` `fromCaseStudyConfig`, T3).
 *                Every problem the mapper reports (`ignored` entries, and an outright refusal) is listed in
 *                this script's report; the chart's caption is kept in the block's settings.
 *   - `map`   -> a `dataset` source block followed by a `choropleth` present block. Two shapes are read:
 *                a choropleth-shaped config that already names `boundarySet`, `joinKey` and `valueField`,
 *                and a LEGACY TEA-MAPS config (`{metric, field, year?, region?, county?, fieldLabel?,
 *                valueSuffix?, geojson_url, backend_id}`), whose statement is rebuilt here exactly as the
 *                retired add-on's own resolver built it (`TEA_METRICS`, below). A config that names neither
 *                shape's required settings is reported as unmappable rather than guessed at; a tea map also
 *                needs `--boundary-set`, and a `fieldLabel` becomes a `text` block just before the map.
 *
 * The `database` setting is a plain file name in the STUDY's project's `databases/` folder (the `dataset`
 * block's own rule) and comes ONLY from `--database`; it is never inferred from a backend row.
 *
 * THE TWO MODES, and the same block list in both:
 *
 *   - `--dry-run` (the default) reads the backup and writes nothing to any database. It does not open a
 *     dataset file and never runs a section's SQL: a chart's columns are only the ones its config NAMES.
 *     A chart config that names no axis at all therefore cannot be mapped without reading the query, and is
 *     listed as unmappable with the mapper's own reason — UNLESS `--columns-from` names a COPY of the
 *     dataset file, in which case that file is opened READ ONLY and the section's own statement is prepared
 *     (`SELECT * FROM (<sql>) LIMIT 0`) only to read its column names; no row is read, and those columns go
 *     to the same fallback the chart mapper already applies. Row-drop is likewise "checked at apply" in the
 *     chart block itself, unless the authored spec alone already exceeds the block's inline-data limit
 *     (that limit and the `chart_rows_dropped` code word are the CHART BLOCK's own, imported, never a
 *     second number invented here).
 *   - `--apply` builds the SAME block list and creates one draft dashboard per study through the reports
 *     store's own functions: `createReport` with no bot (the bot-less owner path), born in
 *     `delivery_mode = 'dashboard'`, then the owner's own recipe save (`ownerSaveRecipe`, which seals the
 *     revision as the owner's). It refuses to run without `--i-have-kevins-signoff`, and it still never
 *     writes the two old tables.
 *
 * APPLY MUST PRODUCE EXACTLY THE PLAN THE OWNER REVIEWED, so it names that plan:
 *
 *   - CHART COLUMNS COME FROM THE LIVE PROJECT'S OWN DATASET. A chart whose config names no axis is only
 *     convertible when its query's column names are known, and apply may not plan without them (on the
 *     real data that difference is 296 blocks against 292, and a different x/y on several charts). So apply
 *     opens `--database`'s file in EACH study's project folder — `<CROW_HOME>/data/projects/<projectId>/`
 *     `databases/<name>`, resolved by the dataset block's own rule (`servers/gateway/reports/blocks/
 *     sources/dataset.js`: the real folder must be exactly the one the resolved projects tree names for
 *     that id, and the file's real parent must be that folder, so a link is refused) — `readonly: true,
 *     fileMustExist: true`, prepares `SELECT * FROM (<sql>) LIMIT 0` and reads its COLUMN NAMES only. No
 *     row is read, nothing is written, and the handle is closed before the first write. That handle is
 *     better-sqlite3 loaded through the SAME module resolution `servers/db.js` uses, so the apply process
 *     still holds ONE SQLite build: `createRequire` is built from `servers/db.js`'s own URL. `--columns-from`
 *     stays a DRY RUN option: it names a COPY of the dataset file, and apply reads the live one.
 *   - THE PLAN DIGEST is printed by every run (`Plan digest: <64 hex>`, sha256 over the canonical JSON of
 *     `{studies: [{id, title, blocks: [{type, settings}], parts?: [{part, title, blocks: [block ids]}]}]}` —
 *     exactly the recipe that would be saved, in order, with no path, no mode and no timestamp in it). A study
 *     that is SPLIT into parts (`planStudyParts`) hashes its parts too — each part's number, its title and its
 *     block ids in order — because those parts ARE what gets written (the blocks' own type/settings are
 *     already hashed). A study without `parts` hashes exactly as it always did, so a plan with no split study
 *     keeps its digest byte for byte. `--apply` REQUIRES `--plan-digest <hex>` equal to the digest of the plan
 *     it builds from the live database, and refuses — printing both digests, writing nothing and taking no
 *     backup — when it is not. So a dry run on a copy and the apply on the live database agree on the same
 *     data, and anything that moved in between (a study that now splits, a different cut, a part's title) is a
 *     refusal, not a silent difference.
 *
 * APPLY IS AN OWNER CLI ON THIS INSTANCE'S LIVE DATABASE, NOT A SECOND KIND OF DRY RUN. The dry run works on
 * a BACKUP COPY of crow.db and writes no database at all. `--apply` writes DRAFT DASHBOARDS INTO THE LIVE
 * `$CROW_HOME/data/crow.db`, under the owner's own keychain seal, with its own safety rails:
 *
 *   - it names no database of its own. `--db` in apply mode is an ERROR. The target is
 *     `$CROW_HOME/data/crow.db`, and `CROW_HOME` must be set: this script never guesses a home. The target is
 *     resolved with `realpath` and refused when that resolution is anything but the plain path, or when the
 *     file's `(dev, ino)` cannot be read (fail closed: a file that cannot be identified cannot be pinned).
 *   - it opens the database with the ONE client every other owner CLI uses (`createDbClient`,
 *     `servers/db.js`, busy timeout included) and reads the old tables with plain SELECTs. No second SQLite
 *     build is opened: the read-only handle the DRY RUN uses is loaded lazily, only when a dry run really
 *     opens one, and apply mode never touches it.
 *   - before anything is written it proves this instance's keychain seed is readable, through the same seed
 *     path the approvals deps use (an owner save SILENTLY writes an unsealed revision when the key is
 *     missing, `authorSealForSave`), takes a `VACUUM INTO` backup of the live database (0600, printed), prints
 *     the plan it is about to save, and re-checks the target's `realpath` and `(dev, ino)` immediately before
 *     the first INSERT.
 *   - per UNIT it writes exactly two things: the `reports` row (`createReport`, `deliveryMode: "dashboard"`,
 *     `botId: null`) and the owner's recipe save (`ownerSaveRecipe`), and it requires `authorSealed === true`
 *     in the answer. A UNIT is one study — or ONE PART of a study whose block list is over the reports store's
 *     `MAX_RECIPE_BLOCKS` (60), which is split at section boundaries into "Part 1", "Part 2", … instead of
 *     being refused (see `planStudyParts`); a study that cannot be split refuses the WHOLE run before the
 *     first write. No settings, no recipients, no schedule, no preview, no go-live, no delivery — and never
 *     a row in the two old tables.
 *   - after each unit it appends `{studyId, reportId, rev, convertedAt}` (plus `part` for a split study's
 *     part) to the host ledger `<CROW_HOME>/secrets/case-study-conversion.json` (0600, through the shared
 *     host-ledger engine and its lock) and fsyncs it before the next unit starts. The key is `"<studyId>"`
 *     for an unsplit study and `"<studyId>#<part>"` for a part. A unit already in the ledger is SKIPPED (and
 *     the run REFUSES if its dashboard has since been deleted, never silently recreating it), a corrupt or
 *     unreadable ledger refuses the whole run, and a partial run resumes on the next one — per part.
 *
 * This is an OWNER CLI, Tier A: it is ordinary same-uid code, so a process running as this Crow's own user
 * (an UNCONTAINED bot, a shell in the same account) could run it too — exactly like the other owner CLIs
 * (`scripts/cli/bot-def-reapprove.mjs`, `scripts/cli/sync-outbox-review.mjs`). It is not reachable from any
 * bot surface: no MCP registry entry, no bundle manifest and nothing under `scripts/pi-bots/` names it.
 *
 * The source database is opened READ ONLY (`readonly: true`, `fileMustExist: true`), and a path that IS a
 * live Crow database is refused before it is opened. Everything here expects a BACKUP COPY, so the guard
 * FOLLOWS LINKS rather than trusting a name:
 *
 *   - the path is resolved with `realpath` first (a path that does not exist is refused: there is nothing to
 *     judge, and `realpath` is what makes a symlink show its target's own components);
 *   - the RESOLVED path must not be `crow.db` inside a directory named `data` under a `.crow*` home, so a
 *     symlink called `backup.db` pointing at one is refused;
 *   - the resolved file's identity `(dev, ino)` must differ from every KNOWN live database's — `$CROW_HOME`'s
 *     own `data/crow.db` and `data/tasks.db`, every `<home>/.crow*` home's own `data/crow.db` and
 *     `data/tasks.db` on this box, and
 *     whatever `CROW_CONVERT_LIVE_DB_EXTRA` names (a `:`-separated list, for a live database whose home is
 *     not called `.crow*` — a container's bind mount, say; a path in it that does not exist is skipped). That
 *     is what refuses a HARD link, whose own name and folders say nothing at all;
 *   - a candidate whose own `(dev, ino)` cannot be read is REFUSED (fail closed): a file that cannot be
 *     identified cannot be told apart from a live database.
 *
 * `--columns-from` is judged the same way: by the resolved name (its basename may never be `crow.db` or
 * `tasks.db`, Crow's own databases, wherever they sit) AND by `(dev, ino)` against those same live files.
 * `--columns-from` belongs to the DRY RUN: it names a COPY of a dataset file. Apply mode refuses it, and
 * reads column names from the LIVE project's own dataset instead (see "APPLY MUST PRODUCE EXACTLY THE PLAN
 * THE OWNER REVIEWED" above).
 *
 * THE CLI GUARD DOES NOT AWAIT `main()`. `--apply` lazy-imports `apply-case-studies.mjs`, and that module
 * statically imports THIS one: an `await main()` at the bottom of the file would leave this module's own
 * evaluation pending while the import waited for it, so Node would print "Warning: Detected unsettled
 * top-level await" and exit 13 having done nothing. The guard therefore starts `main()` and hands its answer
 * to `process.exitCode`; the module finishes evaluating, and the run ends when the work does.
 *
 * Usage:
 *   node scripts/data-dashboard/convert-case-studies.mjs --db <backup.db> --database <file.db>
 *        [--boundary-set <id>] [--columns-from <dataset-copy.db>]
 *        [--out <report.md>] [--json <plan.json>] [--dry-run]
 *
 *   node scripts/data-dashboard/convert-case-studies.mjs --database <file.db>
 *        [--boundary-set <id>] [--out <report.md>] [--json <plan.json>]
 *        --apply --plan-digest <hex> --i-have-kevins-signoff
 */
import { createHash } from "node:crypto";
import { readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { MAX_COLUMN, chartSpec, fromCaseStudyConfig } from "../../servers/shared/chart-spec.js";
import { BLOCK_ID_RE, validateRecipe } from "../../servers/gateway/reports/blocks/index.js";
import { chartBlock, chartInlineData, SPEC_MAX_BYTES } from "../../servers/gateway/reports/blocks/present/chart.js";
import { choroplethBlock } from "../../servers/gateway/reports/blocks/present/choropleth.js";
import { datasetBlock } from "../../servers/gateway/reports/blocks/sources/dataset.js";
import { textBlock } from "../../servers/gateway/reports/blocks/present/text.js";
import { MAX_RECIPE_BLOCKS } from "../../servers/gateway/reports/store.js";

/**
 * better-sqlite3, loaded ONLY when a read-only handle is really opened (the dry run's `--columns-from`, and
 * the LIVE project dataset apply reads column names from).
 *
 * ONE SQLITE BUILD: `createRequire` is built from `servers/db.js`'s own URL — the module the apply's own
 * client comes from (`createDbClient`) — so the read-only handle and that client are the SAME package file,
 * never a second SQLite in the process that writes the owner's live database. Making the import lazy is what
 * makes that checkable instead of a promise: `tests/data-dashboard-convert-apply.test.js` walks this module's
 * import graph for it and asserts the two resolved paths are equal.
 */
const requireHere = createRequire(new URL("../../servers/db.js", import.meta.url));
let ReadOnlyDatabase = null;

/** The exact better-sqlite3 FILE this script's read-only handles come from (the one `servers/db.js` resolves). */
export function readOnlyDatabasePath() {
  return requireHere.resolve("better-sqlite3");
}

function readOnlyDatabase() {
  if (!ReadOnlyDatabase) ReadOnlyDatabase = requireHere("better-sqlite3");
  return ReadOnlyDatabase;
}

/**
 * ONE read-only handle on a dataset file: `readonly` (SQLite refuses every write on it), `fileMustExist` (a
 * missing file is an error, never a new empty database). Every read-only handle this script opens is made
 * here, so the lazy loader above is the only place better-sqlite3 is loaded.
 *
 * @param {string} resolvedPath an already-checked, resolved dataset path
 * @returns {object} a better-sqlite3 handle
 */
function openDatasetHandle(resolvedPath) {
  return new (readOnlyDatabase())(resolvedPath, { readonly: true, fileMustExist: true });
}

/**
 * The COLUMN NAMES one statement's result carries. The statement is wrapped as
 * `SELECT * FROM (<sql>) LIMIT 0` and only prepared: `LIMIT 0` means no row is read, no section SQL runs to
 * produce data, and the handle is read-only either way. `null` when the statement cannot be prepared or
 * names no usable column.
 *
 * @param {object} handle a read-only better-sqlite3 handle
 * @param {string} sql the section's own statement
 * @returns {string[]|null}
 */
function columnsOf(handle, sql) {
  if (typeof sql !== "string" || !sql.trim()) return null;
  try {
    // A trailing `;` would end the statement inside the wrapper, so it is dropped rather than spliced.
    const statement = handle.prepare(`SELECT * FROM (${sql.trim().replace(/[;\s]+$/, "")}) LIMIT 0`);
    const columns = statement.columns().map((column) => column.name).filter(isColumnName);
    return columns.length ? columns : null;
  } catch {
    return null;
  }
}

/** The codes the chart block itself uses for a chart that lost rows, and that this script reuses. */
export const CHART_ROWS_DROPPED = "chart_rows_dropped";

const USAGE = `Usage:
  node scripts/data-dashboard/convert-case-studies.mjs --db <backup.db> --database <file.db>
       [--boundary-set <id>] [--columns-from <dataset-copy.db>]
       [--out <report.md>] [--json <plan.json>]

  node scripts/data-dashboard/convert-case-studies.mjs --database <file.db>
       [--boundary-set <id>] [--out <report.md>] [--json <plan.json>]
       --apply --plan-digest <hex> --i-have-kevins-signoff

  --db <path>       a BACKUP COPY of crow.db for the DRY RUN (opened read only; a live crow.db is refused).
                     --apply takes no --db: it converts this instance's own $CROW_HOME/data/crow.db.
  --database <file> the dataset file name in each study's project databases/ folder, e.g. tea_data.db
  --boundary-set <id>  the boundary set a legacy tea-maps section is drawn on, e.g. tx-school-districts-sy2425
  --columns-from <path>  a COPY of the dataset file, opened READ ONLY, so a chart whose config names no
                     axis can take its columns from its own query (only column names are read; dry run only)
  --plan-digest <hex>  the 64-hex 'Plan digest: ...' line a run printed. REQUIRED by --apply: it refuses,
                     writing nothing and taking no backup, unless the plan it builds from the live database
                     hashes to exactly this value - the plan the owner reviewed.
  --out <path>      write the English conversion report to this markdown file
  --json <path>     write the conversion plan (the exact block list) to this JSON file
  --dry-run         read and report only (the default)
  --apply           write DRAFT dashboards into this instance's LIVE crow.db (needs CROW_HOME,
                     --plan-digest and --i-have-kevins-signoff; holds one run lock for the whole run, backs
                     the database up first and records each study - or each part of a study too big for one
                     dashboard - in $CROW_HOME/secrets/case-study-conversion.json so a re-run resumes)
  --i-have-kevins-signoff  the explicit go-ahead --apply requires

  --database names the file; APPLY reads its column names from the LIVE project's own dataset
  ($CROW_HOME/data/projects/<id>/databases/<file>, opened read only, column names only), because a chart whose
  config names no axis can only be planned with them. A symlink or hard link to a live Crow database is
  refused too, and a guarded file whose (dev, ino) cannot be read is refused.
  CROW_CONVERT_LIVE_DB_EXTRA is a ':'-separated list of more live database paths (e.g. a container's bind
  mount); CROW_HOME's own data/{crow,tasks}.db are always checked.`;

/** A refusal this script itself makes: `code` is a fixed word, `message` is the English sentence. */
function fail(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function isPlainObject(value) {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

/* ---------------------------------------------------------------- the live-database guard */

/** What a refusal tells the operator to do instead, per guarded option. */
const BACKUP_ADVICE = Object.freeze({
  "--db": "Point --db at a backup COPY of crow.db instead.",
  "--columns-from": "Point --columns-from at a COPY of the dataset file instead.",
});

/** The advice sentence for one guarded option. */
function backupAdvice(option) {
  return BACKUP_ADVICE[option] || `Point ${option} at a backup copy instead.`;
}

/** The file names Crow's own databases carry, wherever they sit. */
const OWN_DATABASE_NAMES = Object.freeze(["crow.db", "tasks.db"]);

/** A file's identity on this box, `(dev, ino)` as one comparable string, or `null` when it cannot be stat'ed. */
function fileIdentity(filePath) {
  try {
    // BigInt: an inode is a 64-bit number, and two files must never compare equal through a rounded double.
    const stat = statSync(filePath, { bigint: true });
    return `${stat.dev}:${stat.ino}`;
  } catch {
    return null;
  }
}

/**
 * Every live Crow database this box knows about, as paths to compare a guarded file's `(dev, ino)` against:
 *
 *   - `$CROW_HOME/data/crow.db` and `$CROW_HOME/data/tasks.db` when `CROW_HOME` is set;
 *   - every `<home>/.crow*` home's `data/crow.db` and `data/tasks.db` (the home directory's entries that start
 *     with `.crow`; a file that is not there is simply skipped, by `fileIdentity` answering `null`);
 *   - whatever `CROW_CONVERT_LIVE_DB_EXTRA` names, a `:`-separated list an operator can extend the guard
 *     with — a container's bind mount, a database copied out of a `.crow*` home under another name.
 *
 * A caller that names `livePaths` itself (the tests) REPLACES the discovery above, so a test can point the
 * guard at a fake home and never read a real one. The environment override is always additive.
 *
 * @param {{livePaths?: string[]}} [options]
 * @returns {string[]} absolute paths (missing ones included: `fileIdentity` skips them)
 */
export function liveDatabasePaths({ livePaths } = {}) {
  const found = [];
  const add = (value) => {
    const text = typeof value === "string" ? value.trim() : "";
    if (!text) return;
    const full = resolve(text);
    if (!found.includes(full)) found.push(full);
  };
  if (Array.isArray(livePaths)) {
    for (const value of livePaths) add(value);
  } else {
    const crowHome = process.env.CROW_HOME;
    if (typeof crowHome === "string" && crowHome.trim()) {
      add(join(crowHome, "data", "tasks.db"));
      add(join(crowHome, "data", "crow.db"));
    }
    let home = "";
    try { home = homedir(); } catch { home = ""; }
    if (home) {
      let entries = [];
      try { entries = readdirSync(home); } catch { entries = []; }
      for (const name of entries) {
        if (!name.startsWith(".crow")) continue;
        add(join(home, name, "data", "tasks.db"));
        add(join(home, name, "data", "crow.db"));
      }
    }
  }
  const extra = process.env.CROW_CONVERT_LIVE_DB_EXTRA;
  if (typeof extra === "string") for (const part of extra.split(":")) add(part);
  return found;
}

/**
 * Refuse a path that IS a live Crow database, following links instead of trusting a name.
 *
 * The path is resolved with `realpath` first (a path that does not exist is refused — there is nothing to
 * judge, and resolution is what makes a symlink show its target), the RESOLVED components are checked for the
 * live shape (`crow.db` in a `data` directory under a `.crow*` home), and the resolved file's `(dev, ino)` is
 * compared against every live database `liveDatabasePaths` knows. So a symlink called `backup.db`, a HARD
 * link with an innocent name, and a live database whose home is not called `.crow*` are all refused.
 *
 * @param {string} dbPath
 * @param {{livePaths?: string[], option?: string}} [options] `livePaths` replaces the discovery (the tests'
 *   seam), `option` is the flag named in the advice (`--db` by default)
 * @returns {string} the resolved (real) path when it is not a live database
 * @throws {Error} `live_database_refused`, or `path_missing` when the path does not exist
 */
export function assertNotLiveDatabase(dbPath, options = {}) {
  const option = typeof options.option === "string" && options.option ? options.option : "--db";
  const given = String(dbPath == null ? "" : dbPath);
  let resolved;
  try {
    resolved = realpathSync(given);
  } catch {
    throw fail(
      "path_missing",
      `refusing to open ${given || "(no path)"}: that file does not exist. ${backupAdvice(option)}`,
    );
  }
  if (basename(resolved) === "crow.db") {
    const parent = basename(dirname(resolved));
    const home = basename(dirname(dirname(resolved)));
    if (parent === "data" && home.startsWith(".crow")) {
      throw fail(
        "live_database_refused",
        `refusing to open ${resolved}: that is a live Crow database. ${backupAdvice(option)}`,
      );
    }
  }
  const identity = fileIdentity(resolved);
  if (!identity) {
    // Fail closed: a file whose own identity cannot be read cannot be told apart from a live database.
    throw fail(
      "identity_unreadable",
      `refusing to open ${resolved}: its file identity (dev, ino) could not be read, so it cannot be told`
      + ` apart from a live Crow database. ${backupAdvice(option)}`,
    );
  }
  for (const livePath of liveDatabasePaths(options)) {
    if (fileIdentity(livePath) !== identity) continue;
    throw fail(
      "live_database_refused",
      `refusing to open ${resolved}: that is the live Crow database at ${livePath} (the same file).`
      + ` ${backupAdvice(option)}`,
    );
  }
  return resolved;
}

/**
 * Open the source database READ ONLY. Nothing this handle runs can write: SQLite refuses every write with
 * `SQLITE_READONLY`, so an accidental INSERT in a future edit cannot reach the backup either.
 *
 * @param {string} dbPath
 * @param {{livePaths?: string[]}} [options] the guard's live-database list (`assertNotLiveDatabase`)
 * @returns {object} a better-sqlite3 handle, opened `readonly: true`
 */
export function openReadOnly(dbPath, options = {}) {
  const resolved = assertNotLiveDatabase(dbPath, options);
  return openDatasetHandle(resolved);
}

/**
 * Refuse a `--columns-from` path that is one of Crow's own databases. The option reads a COPY of a dataset
 * file, so `crow.db`/`tasks.db` (the instance's database, or a project's task store) is never one — and the
 * RESOLVED basename is refused wherever the file sits, not only under a `.crow*` home. The same `(dev, ino)`
 * check `assertNotLiveDatabase` makes runs first, so a link to a live database is refused too.
 *
 * @param {string} filePath
 * @param {{livePaths?: string[]}} [options] the guard's live-database list
 * @returns {string} the resolved path when it is not one of Crow's databases
 * @throws {Error} `own_database_refused`, `live_database_refused`, `path_missing`
 */
export function assertNotColumnsFile(filePath, options = {}) {
  const resolved = assertNotLiveDatabase(filePath, { ...options, option: "--columns-from" });
  const name = basename(resolved);
  if (OWN_DATABASE_NAMES.includes(name)) {
    throw fail(
      "own_database_refused",
      `refusing --columns-from ${resolved}: that is one of Crow's own databases. Point it at a COPY of the dataset file.`,
    );
  }
  return resolved;
}

/**
 * A read-only column source for the DRY RUN: a COPY of the dataset file, opened lazily, only when a chart
 * section really needs columns.
 *
 * `columnsFor(sql)` prepares the section's own statement wrapped as `SELECT * FROM (<sql>) LIMIT 0` and asks
 * the prepared statement for its COLUMN METADATA — no row is read (`LIMIT 0`), no section SQL runs to
 * produce data, and the connection never writes (`readonly: true`). It answers the column names, or `null`
 * when the file cannot be opened or the statement cannot be prepared.
 *
 * @param {string} filePath a COPY of a dataset file
 * @param {{livePaths?: string[]}} [options] the guard's live-database list
 * @returns {{columnsFor: (sql: string) => string[]|null, close: () => void}}
 */
export function columnsReader(filePath, options = {}) {
  const resolved = assertNotColumnsFile(filePath, options);
  let handle = null;
  return {
    columnsFor(sql) {
      if (typeof sql !== "string" || !sql.trim()) return null;
      try {
        if (!handle) handle = openDatasetHandle(resolved);
        return columnsOf(handle, sql);
      } catch {
        return null;
      }
    },
    close() {
      if (!handle) return;
      try { handle.close(); } catch { /* already closed */ }
      handle = null;
    },
  };
}

/* ------------------------------------------- the live project's dataset (what APPLY reads columns from) */

/** A dataset file name, exactly what the dataset block's `database` setting accepts (never a path). */
const DATASET_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

/**
 * The REAL path of `--database`'s file in one study's project folder — the dataset block's own folder rule,
 * applied to this instance's home instead of the block's `dataDir()`:
 *
 *   1. `<home>/data/projects/<projectId>/databases` must exist and resolve (a project's own databases
 *      folder);
 *   2. that resolved folder must be EXACTLY `join(realpath(<home>/data/projects), <projectId>, "databases")`,
 *      so `projects/<id>` or `projects/<id>/databases` being a symlink (to another project's folder, say) is
 *      refused even though both sides would otherwise resolve to the same place;
 *   3. the file's resolved path must exist and its real PARENT must be that real folder, so a link planted
 *      inside the folder and pointing anywhere else is refused;
 *   4. it may never be one of Crow's own databases — by name (`crow.db`, `tasks.db`) or by `(dev, ino)`
 *      against this instance's own `data/crow.db` and `data/tasks.db` (a hard link).
 *
 * Any of those failing answers `null`: the plan then reports the chart as `columns_unavailable` (as it does
 * for the dry run), and the plan digest refuses the write rather than letting apply save a plan the owner
 * did not review.
 *
 * @param {string} home this instance's home (the resolved `CROW_HOME`)
 * @param {number} projectId the study's own project id
 * @param {string} database the CLI's `--database` file name
 * @returns {string|null} the resolved dataset path, or null when it may not be read
 */
export function liveDatasetPath(home, projectId, database) {
  const homeDir = typeof home === "string" ? home.trim() : "";
  const id = Number(projectId);
  if (!homeDir || !Number.isInteger(id) || id <= 0) return null;
  if (typeof database !== "string" || !DATASET_NAME.test(database) || database === "." || database === "..") {
    return null;
  }
  const dataRoot = join(homeDir, "data");
  const folder = join(dataRoot, "projects", String(id), "databases");
  let realFolder;
  try { realFolder = realpathSync(folder); } catch { return null; }
  let realProjects;
  try { realProjects = realpathSync(join(dataRoot, "projects")); } catch { return null; }
  if (realFolder !== join(realProjects, String(id), "databases")) return null;
  let realFile;
  try { realFile = realpathSync(join(folder, database)); } catch { return null; }
  if (dirname(realFile) !== realFolder) return null;
  if (OWN_DATABASE_NAMES.includes(basename(realFile))) return null;
  const identity = fileIdentity(realFile);
  if (!identity) return null;
  for (const own of [join(dataRoot, "crow.db"), join(dataRoot, "tasks.db")]) {
    if (fileIdentity(own) === identity) return null;
  }
  return realFile;
}

/**
 * The LIVE project datasets as a column source for APPLY: `<home>/data/projects/<projectId>/databases/`
 * `<database>`, one lazily-opened read-only handle per project, column names only.
 *
 * `columnsFor(projectId, sql)` answers that study's own query's columns, or `null` when the file may not be
 * read (see `liveDatasetPath`) or the statement cannot be prepared. `close()` closes every handle, and the
 * apply calls it before the first write: nothing here is still open when the dashboards land.
 *
 * @param {string} home this instance's home (the resolved `CROW_HOME`)
 * @param {string} database the CLI's `--database` file name
 * @returns {{columnsFor: (projectId: number, sql: string) => string[]|null, close: () => void}}
 */
export function liveColumnsReader(home, database) {
  const resolved = new Map();
  const handles = new Map();
  return {
    columnsFor(projectId, sql) {
      const key = Number(projectId);
      if (!resolved.has(key)) resolved.set(key, liveDatasetPath(home, key, database));
      const file = resolved.get(key);
      if (!file) return null;
      if (typeof sql !== "string" || !sql.trim()) return null;
      try {
        let handle = handles.get(file);
        if (!handle) {
          handle = openDatasetHandle(file);
          handles.set(file, handle);
        }
        return columnsOf(handle, sql);
      } catch {
        return null;
      }
    },
    close() {
      for (const handle of handles.values()) {
        try { handle.close(); } catch { /* already closed */ }
      }
      handles.clear();
    },
  };
}

/* ------------------------------------------------------------------------- read the old rows */

/** One section's `sort_order` as the number it sorts by (a null or unparsable one sorts as 0). */
function sortOrderOf(section) {
  const value = Number(section?.sort_order);
  return Number.isFinite(value) ? value : 0;
}

/**
 * The sections of one study, in the order the old page drew them: `sort_order` NUMERICALLY (fractional
 * values included), ties by section id.
 *
 * @param {{id: number, sort_order: *, section_type: string}[]} sections
 * @returns {object[]}
 */
export function sortSections(sections) {
  return [...sections].sort((a, b) => (sortOrderOf(a) - sortOrderOf(b)) || (Number(a.id) - Number(b.id)));
}

/**
 * Every study with its sections, read through a read-only handle. Nothing is written and no dataset file is
 * opened; the answer is plain data, so the same plan is built here for both modes.
 *
 * @param {object} db an `openReadOnly` handle
 * @returns {{id: number, title: string, projectId: number|null, sections: object[]}[]}
 */
export function readCaseStudies(db) {
  const studies = db.prepare("SELECT id, project_id, title FROM data_case_studies ORDER BY id").all();
  const sectionStmt = db.prepare(`SELECT id, case_study_id, section_type, sort_order, title, content,
      sql, config, caption
    FROM data_case_study_sections WHERE case_study_id = ?`);
  return studies.map((study) => ({
    id: Number(study.id),
    title: typeof study.title === "string" ? study.title : "",
    projectId: study.project_id == null ? null : Number(study.project_id),
    sections: sortSections(sectionStmt.all(study.id)),
  }));
}

/**
 * The same rows, read through a libsql-shaped client — the LIVE installation's crow.db, in apply mode.
 *
 * Two SELECTs per study and nothing else: no statement this module issues against the live database can
 * write, so the read half of apply cannot touch a row. The answer has exactly the shape `readCaseStudies`
 * gives a dry run's read-only handle, which is what lets ONE block builder serve both modes.
 *
 * @param {{execute: (statement: {sql: string, args?: any[]}) => Promise<{rows: object[]}>}} db
 * @returns {Promise<{id: number, title: string, projectId: number|null, sections: object[]}[]>}
 */
export async function readCaseStudiesLive(db) {
  const studies = (await db.execute({
    sql: "SELECT id, project_id, title FROM data_case_studies ORDER BY id",
  })).rows;
  const out = [];
  for (const study of studies) {
    const sections = (await db.execute({
      sql: `SELECT id, case_study_id, section_type, sort_order, title, content, sql, config, caption
              FROM data_case_study_sections WHERE case_study_id = ?`,
      args: [study.id],
    })).rows;
    out.push({
      id: Number(study.id),
      title: typeof study.title === "string" ? study.title : "",
      projectId: study.project_id == null ? null : Number(study.project_id),
      sections: sortSections(sections),
    });
  }
  return out;
}

/* ------------------------------------------------------------------- one section, one plan */

/** A block id from a section id and a role: lower case, starts with a letter, ≤ 32 characters. */
export function blockIdFor(sectionId, role) {
  const digits = String(sectionId == null ? "" : sectionId).replace(/[^0-9]/g, "") || "0";
  const id = `s${digits}_${role}`;
  return BLOCK_ID_RE.test(id) ? id : id.slice(0, 32);
}

/** A JSON config column, parsed: an object, or a refusal word (`bad_config`). */
function parseConfig(raw) {
  if (raw == null || raw === "") return { ok: true, config: {} };
  if (typeof raw !== "string") return { ok: false, code: "bad_config" };
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, code: "bad_config" };
  }
  if (!isPlainObject(parsed)) return { ok: false, code: "bad_config" };
  return { ok: true, config: parsed };
}

/** A problem record: a fixed code word, and an optional detail that is data (never prose we invented). */
function problem(code, detail) {
  const out = { code };
  if (detail != null && String(detail) !== "") out.detail = String(detail);
  return out;
}

/** Is a column name the chart mapper would take: a non-empty string of at most `MAX_COLUMN` characters. */
function isColumnName(value) {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_COLUMN;
}

/** The config keys a chart names its axis with: a config carrying any of them is not axis-less. */
const AXIS_KEYS = Object.freeze(["xCol", "xField", "yCol", "yField", "x_field", "y_fields"]);

/**
 * The columns a legacy config NAMES, in the order it names them. Without `--columns-from` the dry run reads no
 * query, so this is the only column list the mapper gets: a config whose axis is only implied by the result
 * (the classic `{chartType}` shape) therefore cannot be converted then, and says so, rather than guessing.
 */
export function namedColumns(config) {
  if (!isPlainObject(config)) return [];
  const candidates = [
    config.xCol, config.xField, config.yCol, config.yField,
    ...(Array.isArray(config.y_fields) ? config.y_fields : []),
    config.x_field, config.groupCol, config.groupField, config.colorField,
  ];
  const out = [];
  for (const value of candidates) {
    if (isColumnName(value) && !out.includes(value)) out.push(value);
  }
  return out;
}

/**
 * The row-drop status of one chart, using the CHART BLOCK's own limit and code word.
 *
 * Without rows the size cannot be known, so the answer is "checked at apply" — the chart block warns
 * `chart_rows_dropped` when it really drops rows at run time. The one thing that CAN be known from the
 * config alone is a spec that is already over the block's 64 KB inline-data limit with no data at all: the
 * block would refuse it (`spec_too_large`) before drawing a single row, so this reports the same
 * `chart_rows_dropped` code word rather than claiming the chart is fine.
 *
 * When rows ARE supplied (a caller that read the query), the block's own inline-data code path decides.
 *
 * @param {object} spec
 * @param {object[]} [items]
 * @returns {{checked: boolean, code?: string, note?: string}}
 */
export function rowDropStatus(spec, items) {
  if (Array.isArray(items)) {
    try {
      const { rows } = chartInlineData(spec, items);
      return rows < items.length
        ? { checked: true, code: CHART_ROWS_DROPPED, note: `${items.length - rows} rows would be dropped` }
        : { checked: true };
    } catch {
      // The block's own refusal for a spec with no data: nothing can be drawn, so every row is "dropped".
      return { checked: true, code: CHART_ROWS_DROPPED, note: "the spec is over the inline-data limit" };
    }
  }
  if (Buffer.byteLength(JSON.stringify(spec), "utf8") > SPEC_MAX_BYTES) {
    return {
      checked: false,
      code: CHART_ROWS_DROPPED,
      note: "the spec alone is over the chart block's inline-data limit",
    };
  }
  return { checked: false, note: "checked at apply" };
}

/** A one-line English summary of a chart description, for the block list. */
function chartSummary(desc) {
  const type = typeof desc.type === "string" ? desc.type : "chart";
  const x = typeof desc.x === "string" ? desc.x : "?";
  const y = Array.isArray(desc.y) ? desc.y.join(", ") : "?";
  return `chart block: ${type}, x=${x}, y=${y}`;
}

/** The chart problem tokens the chart-spec review deferred: the silent fallback must be reported here. */
function axisProblems(config) {
  const out = [];
  if (Object.hasOwn(config, "xCol") && !isColumnName(config.xCol)) out.push(problem("xCol_invalid"));
  if (Object.hasOwn(config, "yCol") && !isColumnName(config.yCol)) out.push(problem("yCol_invalid"));
  return out;
}

/**
 * One chart section: a `chart` present block through the ONE mapper, or the reasons it cannot be converted.
 *
 * When the config names NO axis column (the classic `{chartType}` shape) and the caller supplied a column
 * source (`--columns-from`), the section's own query supplies the columns: the mapper's existing fallback
 * then applies to them exactly as it would to a config that named them. A query that cannot be prepared is
 * `columns_unavailable`, and no chart is built from a guess.
 *
 * @param {object} section
 * @param {object} config
 * @param {string} sql the section's own statement (empty when it has none)
 * @param {{columnsFor?: Function}} options
 * @returns {{ok: boolean, settings?: object, summary?: string, problems: object[], notes: string[],
 *   rowDrop?: object}}
 */
function chartSection(section, config, sql, options) {
  const problems = axisProblems(config);
  const namesAnAxisKey = AXIS_KEYS.some((key) => Object.hasOwn(config, key));
  const readColumns = !namesAnAxisKey && Boolean(sql) && typeof options.columnsFor === "function";
  let columns = namedColumns(config);
  if (readColumns) {
    const queried = options.columnsFor(sql);
    if (!Array.isArray(queried) || queried.length === 0) {
      problems.push(problem("columns_unavailable"));
      return { ok: false, problems, notes: [] };
    }
    columns = queried;
  }
  const mapped = fromCaseStudyConfig(config, { columns });
  if (!mapped.ok) {
    // The classic `{chartType}` shape has no axis of its own: its columns come from the query, which this
    // conversion does not read unless `--columns-from` named a copy of the dataset file.
    const detail = (mapped.errors || []).join(", ");
    const why = readColumns
      ? `${detail}; the config names no axis column and the query's columns do not supply one`
      : `${detail}; the config names no axis column and the conversion reads no query`;
    problems.push(problem("chart_unmappable", namesAnAxisKey ? detail : why));
    return { ok: false, problems, notes: [] };
  }
  const spec = chartSpec(mapped.desc);
  if (!spec.ok) {
    problems.push(problem("chart_unmappable", (spec.errors || []).join(", ")));
    return { ok: false, problems, notes: [...mapped.ignored] };
  }
  const settings = { spec: spec.spec };
  if (typeof section.caption === "string" && section.caption !== "") settings.caption = section.caption;
  const errors = chartBlock.validate(settings);
  if (errors.length) {
    problems.push(problem("chart_settings_invalid", errors.join(", ")));
    return { ok: false, problems, notes: [...mapped.ignored, ...(spec.notes || [])] };
  }
  return {
    ok: true,
    settings,
    summary: chartSummary(mapped.desc),
    problems,
    notes: [...mapped.ignored, ...(spec.notes || [])],
    rowDrop: rowDropStatus(spec.spec),
  };
}

/** The choropleth settings a legacy map config must carry for the conversion to be honest. */
const MAP_SETTINGS = Object.freeze(["boundarySet", "joinKey", "valueField"]);

/* ------------------------------------------------- the retired tea-maps add-on's own resolver */

/**
 * The seven metrics the retired tea-maps add-on could draw, and how each one reached the districts table.
 * This reproduces that add-on's resolver, which is NOT in this repository: two metrics carry a district id
 * and join `districts` on it (`arc_factors`, `tapr_performance`, `tapr_staff` — the add-on's own
 * `district_id` join_type), five carry a TEA id and LEFT JOIN on that (`fsp_data`, `bond_elections`,
 * `bond_failure_counts`, `district_arc_scores` — its `tea_id` join_type), and `yearColumn` names the column
 * a `year` filter reads. `bond_elections` and `bond_failure_counts` have no school-year column at all, and
 * the retired resolver never filtered them by year either, so a `year` on those changes nothing.
 *
 * A metric that is not one of these seven stays unmappable (`unknown_metric`).
 */
export const TEA_METRICS = Object.freeze({
  arc_factors: Object.freeze({ join: "district_id", yearColumn: "school_year" }),
  tapr_performance: Object.freeze({ join: "district_id", yearColumn: "school_year" }),
  tapr_staff: Object.freeze({ join: "district_id", yearColumn: "school_year" }),
  fsp_data: Object.freeze({ join: "tea_id", yearColumn: "school_year" }),
  bond_elections: Object.freeze({ join: "tea_id", yearColumn: null }),
  bond_failure_counts: Object.freeze({ join: "tea_id", yearColumn: null }),
  district_arc_scores: Object.freeze({ join: "tea_id", yearColumn: "school_year" }),
});

/** A table or column name the resolver may splice into its statement: a plain lower-case identifier. */
const IDENTIFIER_RE = /^[a-z_][a-z0-9_]*$/;

/** A SQLite text literal: the value quoted, with every `'` doubled. */
function sqlLiteral(text) {
  return `'${String(text).replace(/'/g, "''")}'`;
}

/** A problem's detail text: one line, bounded, and the config's own value (never prose this module wrote). */
function detailText(value) {
  const flat = String(value == null ? "" : value).replace(/[\u0000-\u001f\u007f]/g, " ");
  return flat.length > 40 ? `${flat.slice(0, 40)}…` : flat;
}

/**
 * The `year` / `region` / `county` filters a tea map config carries. `year` and `county` are text (quoted as
 * literals), `region` must be an integer (it is spliced as a number); anything else is reported, never guessed.
 *
 * @param {object} config
 * @returns {{filters: {year: string|null, region: number|null, county: string|null}, problems: object[]}}
 */
function teaFilters(config) {
  const filters = { year: null, region: null, county: null };
  const problems = [];
  if (Object.hasOwn(config, "year") && config.year != null && config.year !== "") {
    if (typeof config.year === "string" || Number.isFinite(config.year)) filters.year = String(config.year);
    else problems.push(problem("year_invalid"));
  }
  if (Object.hasOwn(config, "region") && config.region != null && config.region !== "") {
    const raw = config.region;
    const value = typeof raw === "number"
      ? raw
      : (typeof raw === "string" && /^-?\d+$/.test(raw.trim()) ? Number(raw.trim()) : NaN);
    if (Number.isInteger(value)) filters.region = value;
    else problems.push(problem("region_invalid"));
  }
  if (Object.hasOwn(config, "county") && config.county != null && config.county !== "") {
    if (typeof config.county === "string") filters.county = config.county;
    else problems.push(problem("county_invalid"));
  }
  return { filters, problems };
}

/**
 * The statement the retired resolver built for one metric: the districts' `tea_id` and `name`, the metric's
 * own field, one join, and the config's filters ANDed on in the order year, region, county — after the
 * metric's own value condition, `m."<field>" IS NOT NULL`, which is always first when there is no year.
 * Rows with no value for the field are left out: one real map's table carries 5,847 rows of which only 1,205
 * do, and the dataset block's 5,000-row cap would drop districts if the NULLs came along. Every identifier
 * arriving here has already passed `IDENTIFIER_RE` (and the metric `TEA_METRICS`), and every literal is
 * quoted, so nothing else can be spliced in.
 *
 * @param {string} metric one of `TEA_METRICS`
 * @param {string} field a checked column name
 * @param {{year: string|null, region: number|null, county: string|null}} filters
 * @returns {string}
 */
export function teaMapSql(metric, field, filters) {
  const spec = TEA_METRICS[metric];
  const byDistrict = spec.join === "district_id";
  const teaId = byDistrict ? "d.tea_id" : "m.tea_id";
  const join = byDistrict ? "JOIN districts d ON m.district_id = d.id" : "LEFT JOIN districts d ON d.tea_id = m.tea_id";
  let sql = `SELECT ${teaId} AS tea_id, d.name AS name, m."${field}" AS "${field}"`
    + ` FROM "${metric}" m ${join}`;
  const conditions = [];
  if (filters.year != null && spec.yearColumn) conditions.push(`m.${spec.yearColumn} = ${sqlLiteral(filters.year)}`);
  conditions.push(`m."${field}" IS NOT NULL`);
  if (filters.region != null) conditions.push(`d.region = ${filters.region}`);
  if (filters.county != null) conditions.push(`d.county = ${sqlLiteral(filters.county)}`);
  if (conditions.length) sql += ` WHERE ${conditions.join(" AND ")}`;
  return sql;
}

/**
 * One LEGACY TEA-MAPS map section: the resolver's statement, then a choropleth over `tea_id`.
 *
 * `--boundary-set` supplies the boundary set (a tea config never named one); without it the section stays
 * unmappable, exactly as before. The join key is always `tea_id` and the label field the districts' `name`,
 * because that is what `teaMapSql` selects. A `fieldLabel` becomes a `text` heading placed just before the
 * map, and a `region`/`county` filter is NOTED (never silent) as a subset of the boundary set: the choropleth
 * block has no feature filter, so the map draws every region while only the filtered ones have a value.
 *
 * @param {object} config
 * @param {{boundarySet?: string}} options
 * @returns {{ok: boolean, settings?: object, summary?: string, problems: object[], notes: string[],
 *   sql?: string, heading?: string|null, builtSql: true}}
 */
function teaMapSection(config, options) {
  const problems = [];
  const notes = [];
  const metric = config.metric;
  const field = config.field;
  if (typeof metric !== "string" || !IDENTIFIER_RE.test(metric)) problems.push(problem("bad_identifier", "metric"));
  if (typeof field !== "string" || !IDENTIFIER_RE.test(field)) problems.push(problem("bad_identifier", "field"));
  if (problems.length) return { ok: false, builtSql: true, problems, notes };
  if (!Object.hasOwn(TEA_METRICS, metric)) {
    return { ok: false, builtSql: true, problems: [problem("unknown_metric", detailText(metric))], notes };
  }

  const filtered = teaFilters(config);
  problems.push(...filtered.problems);
  if (problems.length) return { ok: false, builtSql: true, problems, notes };

  // The two legacy settings a choropleth cannot carry are said out loud rather than dropped in silence.
  if (Object.hasOwn(config, "geojson_url")) notes.push("geojson_url_dropped");
  if (Object.hasOwn(config, "backend_id")) notes.push("backend_id_dropped");
  if (filtered.filters.region != null || filtered.filters.county != null) notes.push("shaded_subset");

  const boundarySet = typeof config.boundarySet === "string" && config.boundarySet !== ""
    ? config.boundarySet
    : options.boundarySet;
  if (typeof boundarySet !== "string" || boundarySet === "") {
    problems.push(problem("boundarySet_missing"));
    return { ok: false, builtSql: true, problems, notes };
  }

  const settings = { boundarySet, joinKey: "tea_id", valueField: field, labelField: "name" };
  // The choropleth block takes a suffix of at most 20 characters. A longer one would make the whole map
  // unmappable, so it is dropped and recorded instead — the same trade the chart mapper makes for a label
  // it cannot carry.
  if (typeof config.valueSuffix === "string" && config.valueSuffix !== "") {
    if (config.valueSuffix.length <= 20) settings.valueSuffix = config.valueSuffix;
    else notes.push("valueSuffix_dropped");
  }
  const errors = choroplethBlock.validate(settings);
  if (errors.length) {
    problems.push(problem("map_unmappable", errors.join(", ")));
    return { ok: false, builtSql: true, problems, notes };
  }
  return {
    ok: true,
    builtSql: true,
    settings,
    problems: [],
    notes,
    sql: teaMapSql(metric, field, filtered.filters),
    heading: typeof config.fieldLabel === "string" && config.fieldLabel.trim() ? config.fieldLabel.trim() : null,
    summary: `choropleth block: ${settings.boundarySet} (${settings.joinKey} -> ${settings.valueField})`,
  };
}

/**
 * One CHOROPLETH-SHAPED map section: a `choropleth` present block when the config names everything that block
 * needs. A legacy map config carried a `backend_id` and a `metric` and the bundle drew its own GeoJSON; a
 * `choropleth` joins rows onto a boundary SET the owner put in the project, so without `boundarySet`,
 * `joinKey` and `valueField` there is nothing to draw. `--boundary-set` may supply the boundarySet a config
 * does not name; each other missing setting is listed, never guessed.
 *
 * @param {object} section
 * @param {object} config
 * @param {{boundarySet?: string}} options
 * @returns {{ok: boolean, settings?: object, summary?: string, problems: object[], notes: string[]}}
 */
function boundaryMapSection(section, config, options) {
  const problems = [];
  const settings = {};
  const cliBoundarySet = typeof options.boundarySet === "string" && options.boundarySet ? options.boundarySet : null;
  for (const key of MAP_SETTINGS) {
    if (Object.hasOwn(config, key)) settings[key] = config[key];
    else if (key === "boundarySet" && cliBoundarySet) settings[key] = cliBoundarySet;
    else problems.push(problem(`${key}_missing`));
  }
  for (const key of ["labelField", "bins", "valueSuffix"]) {
    if (Object.hasOwn(config, key)) settings[key] = config[key];
  }
  if (problems.length) return { ok: false, problems, notes: [] };
  const errors = choroplethBlock.validate(settings);
  if (errors.length) {
    problems.push(problem("map_unmappable", errors.join(", ")));
    return { ok: false, problems, notes: [] };
  }
  const notes = [];
  // The choropleth block refuses an unknown setting, so it has no room for a legacy caption.
  if (typeof section.caption === "string" && section.caption !== "") notes.push("caption_dropped");
  return {
    ok: true,
    settings,
    summary: `choropleth block: ${settings.boundarySet} (${settings.joinKey} -> ${settings.valueField})`,
    problems,
    notes,
  };
}

/**
 * One map section: the tea-maps shape when the config names a `metric` AND a `field`, else the
 * choropleth shape. A config naming only one of the two is not a tea config (the retired resolver always
 * wrote both), so it is answered by the choropleth shape's own missing-setting report, as before.
 *
 * @param {object} section
 * @param {object} config
 * @param {{boundarySet?: string}} options
 * @returns {object}
 */
function mapSection(section, config, options) {
  const isTea = Object.hasOwn(config, "metric") && Object.hasOwn(config, "field");
  return isTea ? teaMapSection(config, options) : boundaryMapSection(section, config, options);
}

/**
 * One section, converted. The same function answers both modes, so a dry run's block list and an apply's
 * block list cannot drift apart.
 *
 * @param {object} section a `data_case_study_sections` row
 * @param {{database: string, boundarySet?: string, columnsFor?: Function}} options `boundarySet` is the CLI's
 *   `--boundary-set`, and `columnsFor(options.columnsFor)` answers a query's column names (`--columns-from`)
 * @returns {{blocks: object[], problems: object[], notes: string[], chart?: object}}
 */
export function convertSection(section, options = {}) {
  const database = options.database;
  const type = section.section_type;
  const sortOrder = sortOrderOf(section);
  const problems = [];
  const notes = [];
  const blocks = [];
  const sql = typeof section.sql === "string" ? section.sql.trim() : "";

  if (type === "text") {
    const settings = { content: typeof section.content === "string" ? section.content : "" };
    if (typeof section.title === "string" && section.title.trim()) settings.heading = section.title.trim();
    if (typeof section.caption === "string" && section.caption !== "") settings.caption = section.caption;
    const errors = textBlock.validate(settings);
    if (errors.length) {
      problems.push(problem("text_settings_invalid", errors.join(", ")));
      return { blocks, problems, notes };
    }
    const id = blockIdFor(section.id, "text");
    const summary = settings.heading ? `text block: "${settings.heading}"` : "text block";
    blocks.push({ id, type: "text", settings, sectionId: Number(section.id), sortOrder, summary });
    return { blocks, problems, notes };
  }

  if (type !== "chart" && type !== "map") {
    problems.push(problem("unknown_section_type", String(type)));
    return { blocks, problems, notes };
  }

  const parsed = parseConfig(section.config);
  if (!parsed.ok) problems.push(problem(parsed.code));
  const config = parsed.ok ? parsed.config : {};

  // The present block is planned first, so an unmappable section never leaves a lone dataset behind.
  let present = null;
  if (parsed.ok) {
    present = type === "chart"
      ? chartSection(section, config, sql, options)
      : mapSection(section, config, options);
    problems.push(...present.problems);
    notes.push(...present.notes);
  }

  // A chart or map draws the rows a dataset block produced; without a statement there are no rows, so the
  // section cannot be one recipe step at all. It is still reported with every config problem it has. A tea
  // map's statement is BUILT from its config, so its own missing `sql` column is not a problem.
  const builtSql = present && present.sql ? present.sql : "";
  const dataSql = builtSql || sql;
  if (!dataSql && !(present && present.builtSql === true)) problems.push(problem("missing_sql"));

  if (problems.some((entry) => !["xCol_invalid", "yCol_invalid"].includes(entry.code))) {
    return { blocks, problems, notes };
  }
  if (!present || !present.ok || !dataSql) return { blocks, problems, notes };

  // A legacy tea map's `fieldLabel` is a heading with no body, placed just before the map.
  if (present.heading) {
    const headingSettings = { heading: present.heading };
    const headingErrors = textBlock.validate(headingSettings);
    if (headingErrors.length) {
      problems.push(problem("text_settings_invalid", headingErrors.join(", ")));
      return { blocks, problems, notes };
    }
    blocks.push({
      id: blockIdFor(section.id, "label"),
      type: "text",
      settings: headingSettings,
      sectionId: Number(section.id),
      sortOrder,
      summary: `text block: "${present.heading}"`,
    });
  }

  const dataSettings = { database, sql: dataSql };
  const dataErrors = datasetBlock.validate(dataSettings);
  if (dataErrors.length) {
    problems.push(problem("dataset_settings_invalid", dataErrors.join(", ")));
    return { blocks, problems, notes };
  }
  const presentRole = type === "chart" ? "chart" : "map";
  const presentId = blockIdFor(section.id, presentRole);
  blocks.push({
    id: blockIdFor(section.id, "data"),
    type: "dataset",
    settings: dataSettings,
    sectionId: Number(section.id),
    sortOrder,
    summary: `dataset block: ${database}`,
  });
  blocks.push({
    id: presentId,
    type: type === "chart" ? "chart" : "choropleth",
    settings: present.settings,
    sectionId: Number(section.id),
    sortOrder,
    summary: present.summary,
  });
  // The row-drop record only ever describes a chart block this plan really creates.
  const chart = type === "chart"
    ? { blockId: presentId, ...present.rowDrop }
    : null;
  return { blocks, problems, notes, chart };
}

/* ------------------------------------------- splitting a study into part-sized dashboards */

/**
 * A study whose block list is over `MAX_RECIPE_BLOCKS` becomes SEVERAL draft dashboards ("Part 1", "Part 2",
 * …), cut ONLY at section boundaries, each part holding at most the limit. The plan carries them as
 * `parts: [{part, title, blocks}]` on THAT study alone, so a study at or under the limit keeps exactly the plan
 * record (and the digest) it had before. A study that IS split hashes its parts as well as its own block list
 * (`planDigest`): which sections land in which part, and what each part is called, is part of what the owner
 * approves, so a changed cut is a changed digest.
 *
 * A section's blocks always stay together and keep their order: the plan's blocks are grouped by `sectionId` in
 * the order the plan holds them, and the parts are filled greedily in that order — a new part starts when the
 * next section would push the current one past the limit.
 *
 * TWO THINGS MAKE A STUDY NOT CONVERTIBLE, and each is a `problems` entry rather than a silently broken
 * dashboard:
 *   - ONE section alone over the limit: it fits in no part, so no cut exists;
 *   - a block whose settings NAME a block id that landed in ANOTHER part. This conversion's present blocks
 *     consume the items of the source before them in order, but a recipe block can also name another block by
 *     id (`enrich_lookup`'s `source`, a chart's `dataFrom`, a spec's named dataset), and such a name that
 *     resolves into another part would draw nothing there. The scan takes EVERY string value inside a block's
 *     settings, so it is deliberately over-inclusive (a caption that is exactly another part's block id refuses
 *     too): a refusal is the safe direction, and a converted plan carries no such value.
 */

/** The problem codes a split decision records on a study. */
export const SPLIT_PROBLEM_CODES = Object.freeze(["section_over_limit", "cross_part_reference"]);

/** The title of one part: the study's own title with the part in brackets. */
export function partTitleOf(study, part) {
  const own = typeof study?.title === "string" ? study.title.trim() : "";
  return `${own || `Case study ${study?.id ?? ""}`.trim()} (Part ${part})`;
}

/** The plan's blocks grouped by section, in the order the plan holds them (a section's blocks stay together). */
export function sectionGroupsOf(blocks) {
  const groups = new Map();
  for (const block of Array.isArray(blocks) ? blocks : []) {
    const key = String(block?.sectionId ?? "");
    if (!groups.has(key)) groups.set(key, { sectionId: block?.sectionId ?? null, blocks: [] });
    groups.get(key).blocks.push(block);
  }
  return [...groups.values()];
}

/** Every string value inside one block's settings, nested objects and arrays included. */
function settingStrings(value, out = [], depth = 0) {
  if (depth > 24) return out;
  if (typeof value === "string") {
    out.push(value);
    return out;
  }
  if (Array.isArray(value)) {
    for (const entry of value) settingStrings(entry, out, depth + 1);
    return out;
  }
  if (value != null && typeof value === "object") {
    for (const entry of Object.values(value)) settingStrings(entry, out, depth + 1);
  }
  return out;
}

/** The cross-part references among already-filled parts, as `problems` entries (empty when there are none). */
function crossPartReferences(parts) {
  const partOf = new Map();
  for (const part of parts) for (const block of part.blocks) partOf.set(block.id, part.part);
  const problems = [];
  for (const part of parts) {
    for (const block of part.blocks) {
      const seen = new Set();
      for (const text of settingStrings(block.settings)) {
        const target = partOf.get(text);
        if (target === undefined || target === part.part || seen.has(text)) continue;
        seen.add(text);
        problems.push({
          sectionId: block.sectionId ?? null,
          code: "cross_part_reference",
          detail: `block ${block.id} (part ${part.part}) names ${text}, which is in part ${target}`,
        });
      }
    }
  }
  return problems;
}

/**
 * The split decision for one study's plan: `{parts, problems}`. A study at or under `max` answers
 * `{parts: null, problems: []}` — no parts at all, so its plan record is unchanged. A study over the limit that
 * cannot be split answers `{parts: null, problems: [...]}`, which is what marks it not convertible.
 *
 * @param {{id: number, title: string, blocks: object[]}} studyPlan
 * @param {number} [max] the dashboard block limit (`MAX_RECIPE_BLOCKS`)
 * @returns {{parts: {part: number, title: string, blocks: object[]}[]|null, problems: object[]}}
 */
export function planStudyParts(studyPlan, max = MAX_RECIPE_BLOCKS) {
  const blocks = Array.isArray(studyPlan?.blocks) ? studyPlan.blocks : [];
  const limit = Number.isInteger(max) && max > 0 ? max : MAX_RECIPE_BLOCKS;
  if (blocks.length <= limit) return { parts: null, problems: [] };

  const groups = sectionGroupsOf(blocks);
  const problems = [];
  for (const group of groups) {
    if (group.blocks.length <= limit) continue;
    problems.push({
      sectionId: group.sectionId,
      code: "section_over_limit",
      detail: `${group.blocks.length} blocks, over the dashboard limit of ${limit}`,
    });
  }
  if (problems.length) return { parts: null, problems };

  const filled = [];
  let current = [];
  for (const group of groups) {
    if (current.length && current.length + group.blocks.length > limit) {
      filled.push(current);
      current = [];
    }
    current.push(...group.blocks);
  }
  if (current.length) filled.push(current);

  const parts = filled.map((partBlocks, index) => ({
    part: index + 1,
    title: partTitleOf(studyPlan, index + 1),
    blocks: partBlocks,
  }));
  const crossParts = crossPartReferences(parts);
  if (crossParts.length) return { parts: null, problems: crossParts };
  return { parts, problems: [] };
}

/** The split problems recorded on one study's plan (empty for a study that is not over the limit). */
export function splitProblemsOf(studyPlan) {
  const codes = new Set(SPLIT_PROBLEM_CODES);
  return (Array.isArray(studyPlan?.problems) ? studyPlan.problems : []).filter((entry) => codes.has(entry?.code));
}

/** One split problem as the English line the report and the apply refusal print. */
export function splitProblemText(entry) {
  if (entry?.code === "section_over_limit") return `section ${entry.sectionId} has ${entry.detail || "too many blocks"}`;
  const where = entry?.sectionId == null ? "" : `section ${entry.sectionId}: `;
  return `${where}${entry?.detail || String(entry?.code || "cannot_split")}`;
}

/* ------------------------------------------------------------------------------- the plan */

/**
 * One study's plan: its blocks in `sort_order` order, one record per section, and the problems flattened.
 *
 * The `problems` list on a CONVERTED section is not a failure: `xCol_invalid` / `yCol_invalid` are reported
 * for a chart that still converts (the mapper silently fell back to another column), because a silent
 * fallback is exactly what must be visible.
 *
 * @param {object} study
 * @param {{database: string, boundarySet?: string, columnsFor?: Function}} options
 * @returns {object}
 */
export function buildStudyPlan(study, options) {
  const sections = sortSections(study.sections);
  const blocks = [];
  const sectionRecords = [];
  for (const section of sections) {
    const converted = convertSection(section, options);
    blocks.push(...converted.blocks);
    sectionRecords.push({
      id: Number(section.id),
      sortOrder: sortOrderOf(section),
      type: section.section_type,
      mapped: converted.blocks.length > 0,
      blockIds: converted.blocks.map((block) => block.id),
      problems: converted.problems,
      notes: converted.notes,
      ...(converted.chart ? { chart: converted.chart } : {}),
    });
  }
  const problems = sectionRecords.flatMap((record) => record.problems.map((entry) => ({
    sectionId: record.id, ...entry,
  })));
  const record = {
    id: study.id,
    title: study.title,
    projectId: study.projectId,
    sectionCount: sections.length,
    blocks,
    sections: sectionRecords,
    problems,
  };
  // A study over the dashboard block limit is SPLIT at section boundaries; one that cannot be split carries
  // the problems that say so (and no parts at all). A study at or under the limit is returned exactly as it
  // was built above. See `planStudyParts`.
  const split = planStudyParts(record);
  if (split.parts) record.parts = split.parts;
  else if (split.problems.length) problems.push(...split.problems);
  return record;
}

/**
 * The whole plan, built from an already-read study list. `mode` is only recorded in the JSON.
 *
 * `columnsFrom` (the CLI's `--columns-from`) is opened READ ONLY here, for as long as the plan is being
 * built, and closed before this returns: only column names are ever read from it. `columnsForOf(study)` is
 * the APPLY half's seam: it answers the function that reads that study's own project dataset's column names
 * (see `liveColumnsReader`), so each study can read a different project folder.
 *
 * The plan carries its own DIGEST (`planDigest`): it covers the studies, their titles and their ordered
 * blocks — what would be saved — plus, for a study that is SPLIT into parts, the parts themselves (their
 * number, title and block ids), and nothing else, so the same data gives the same digest in either mode.
 *
 * @param {object[]} studies
 * @param {{database: string, mode?: string, dbPath?: string, boundarySet?: string,
 *   columnsFrom?: string, columnsForOf?: (study: object) => Function|null,
 *   livePaths?: string[]}} options `livePaths` is the guard's injectable list
 * @returns {object}
 */
export function buildPlan(studies, {
  database, mode = "dry-run", dbPath = "", boundarySet = "", columnsFrom = "", columnsForOf, livePaths,
} = {}) {
  const guard = livePaths === undefined ? {} : { livePaths };
  const columnsSource = typeof columnsFrom === "string" && columnsFrom
    ? columnsReader(columnsFrom, guard)
    : null;
  try {
    const plan = {
      mode,
      dbPath: dbPath ? assertNotLiveDatabase(dbPath, guard) : "",
      database,
      columnsFrom: columnsFrom ? assertNotColumnsFile(columnsFrom, guard) : "",
      studies: studies.map((study) => {
        const options = { database, boundarySet };
        const columnsFor = columnsSource
          ? columnsSource.columnsFor
          : (typeof columnsForOf === "function" ? columnsForOf(study) : null);
        if (typeof columnsFor === "function") options.columnsFor = columnsFor;
        return buildStudyPlan(study, options);
      }),
    };
    if (!plan.columnsFrom && typeof columnsForOf === "function") {
      // Where the columns came from, for the report: this instance's own project datasets, not a copy.
      plan.columnsSource = "live-project-datasets";
    }
    plan.digest = planDigest(plan);
    return plan;
  } finally {
    if (columnsSource) columnsSource.close();
  }
}

/** The recipe a study's dashboard saves: block id, type and settings only. One part's dashboard saves its own. */
export function recipeOf(studyPlan) {
  return { blocks: studyPlan.blocks.map(({ id, type, settings }) => ({ id, type, settings })) };
}

/* ------------------------------------------------------------------------- the plan digest */

/**
 * Canonical JSON: object keys sorted, arrays in order, `undefined` as `null`. Built here rather than left to
 * `JSON.stringify`, so two plans holding the same data serialize byte for byte (key order in a settings
 * object depends on the order the builder wrote it, which is not part of the plan's meaning).
 *
 * @param {*} value
 * @returns {string}
 */
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value != null && typeof value === "object") {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value === undefined ? null : value);
}

/**
 * The digest of a plan: sha256 over the canonical JSON of the studies it would save — per study its id, its
 * title and its ordered blocks, each block's type and settings. A study that is SPLIT into parts (`parts` on
 * that study's plan record) also hashes those parts: each part's number, its title and its block ids in order,
 * because the parts are exactly what gets written (the blocks' own type and settings are already hashed). A
 * study WITHOUT `parts` contributes exactly what it always did, so a plan with no split study keeps its
 * digest byte for byte. Paths, modes, timestamps, section problems and per-run bookkeeping are NOT in it, so
 * the dry run on a COPY and the apply on the LIVE database give the same digest for the same data, and any
 * difference between them is a refusal.
 *
 * @param {{studies?: object[]}} plan any plan-shaped object
 * @returns {string} 64 lower-case hex characters
 */
export function planDigest(plan) {
  const studies = Array.isArray(plan?.studies) ? plan.studies : [];
  const body = canonicalJson({
    studies: studies.map((study) => ({
      id: Number(study.id),
      title: typeof study.title === "string" ? study.title : "",
      blocks: (Array.isArray(study.blocks) ? study.blocks : []).map((block) => ({
        type: block.type,
        settings: block.settings,
      })),
      // Only a SPLIT study carries parts, so only a split study hashes them: an unsplit study's digest is
      // exactly the one it had before the split existed.
      ...(Array.isArray(study.parts)
        ? {
          parts: study.parts.map((part) => ({
            part: part.part,
            title: part.title,
            blocks: (Array.isArray(part.blocks) ? part.blocks : []).map((block) => block.id),
          })),
        }
        : {}),
    })),
  });
  return createHash("sha256").update(body, "utf8").digest("hex");
}

/* ------------------------------------------------------------------------------ the report */

/** `[{code, detail}]` as one line of report text. */
function problemText(entry) {
  return entry.detail ? `${entry.code} [${entry.detail}]` : entry.code;
}

/**
 * The one-line English reading of a note code, for the notes that need one. A note is a code word (never
 * prose this script made up), and the two that change what a reader sees carry their own sentence.
 */
const NOTE_TEXT = Object.freeze({
  shaded_subset: "only the filtered districts are shaded; the map shows the whole boundary set",
});

/** One note as report text: its code word, with its reading in parentheses when it has one. */
function noteText(note) {
  const gloss = NOTE_TEXT[note];
  return gloss ? `${note} (${gloss})` : note;
}

/**
 * The English conversion report: per study, the block list in order (kind + one-line summary), then every
 * section that could not be converted with its reason, every problem on a converted section, the mapper's
 * own notes, and each chart's row-drop status. No owner text beyond this script's own lines is printed.
 *
 * A study whose block list is over the reports store's own `MAX_RECIPE_BLOCKS` is converted into SEVERAL
 * dashboards, cut only at section boundaries: it carries one `SPLIT into <k> dashboards` line under its
 * listing, then one line per part with the part's title, its section range and its block count. A study that
 * cannot be split (one section alone over the limit, or a block naming a block id in another part) carries
 * `CANNOT CONVERT:` lines instead, and the totals count both cases separately. A split study's parts are part
 * of the plan's digest (see `planDigest`), because they are what gets written; these report lines add nothing
 * to it beyond the parts they describe.
 *
 * @param {object} plan
 * @returns {string}
 */
export function formatReport(plan) {
  const lines = [];
  lines.push(`Case-study conversion — ${plan.mode === "apply" ? "apply" : "dry run"}`);
  lines.push(plan.mode === "apply"
    ? `Live database: ${plan.dbPath || "(not named)"} (this instance's own crow.db; opened with the shared client)`
    : `Source database: ${plan.dbPath || "(not named)"} (opened read only)`);
  lines.push(`Dataset database: ${plan.database}`);
  if (plan.columnsFrom) {
    lines.push(`Chart columns were read from ${plan.columnsFrom} (opened read only; column names only — no row is read and no section SQL runs).`);
  } else if (plan.columnsSource === "live-project-datasets") {
    lines.push(`Chart columns come from this instance's own project dataset (${plan.database} in each study's project databases/ folder), opened read only and column names only — no row is read and no section SQL runs.`);
  } else {
    lines.push(`No dataset file is opened here and no section SQL runs. Row drops are checked at apply, when the chart block warns ${CHART_ROWS_DROPPED}.`);
  }
  // The owner names THIS digest at apply, so every run prints it: the plan, reduced to one line.
  lines.push(`Plan digest: ${planDigest(plan)}`);
  let totalBlocks = 0;
  let totalUnmapped = 0;
  let splitStudies = 0;
  let totalParts = 0;
  let cannotConvert = 0;
  for (const study of plan.studies) {
    lines.push("");
    lines.push(`Study ${study.id}: "${study.title}" (project ${study.projectId == null ? "none" : study.projectId}), ${study.sectionCount} sections`);
    if (study.blocks.length === 0) {
      lines.push("  No blocks: no section could be converted.");
    }
    study.blocks.forEach((block, index) => {
      lines.push(`  ${index + 1}. ${block.id} (${block.type}): ${block.summary}`);
    });
    totalBlocks += study.blocks.length;
    const splitProblems = splitProblemsOf(study);
    if (Array.isArray(study.parts)) {
      splitStudies += 1;
      totalParts += study.parts.length;
      lines.push(`  SPLIT into ${study.parts.length} dashboards (a dashboard holds at most ${MAX_RECIPE_BLOCKS} blocks):`);
      for (const part of study.parts) {
        const first = part.blocks[0]?.sectionId ?? "?";
        const last = part.blocks[part.blocks.length - 1]?.sectionId ?? "?";
        lines.push(`    Part ${part.part}: "${part.title}", sections ${first}\u2013${last}, ${part.blocks.length} blocks`);
      }
    } else if (splitProblems.length) {
      cannotConvert += 1;
      for (const entry of splitProblems) lines.push(`  CANNOT CONVERT: ${splitProblemText(entry)}`);
    }

    const unmapped = study.sections.filter((section) => !section.mapped);
    totalUnmapped += unmapped.length;
    if (unmapped.length) {
      lines.push("  Sections that could not be converted:");
      for (const section of unmapped) {
        const reasons = section.problems.map(problemText).join("; ");
        lines.push(`    - section ${section.id} (${section.type}): ${reasons || "no reason recorded"}`);
      }
    }

    const flagged = study.sections.filter((section) => section.mapped && section.problems.length);
    if (flagged.length) {
      lines.push("  Problems on converted sections:");
      for (const section of flagged) {
        lines.push(`    - section ${section.id} (${section.type}): ${section.problems.map(problemText).join("; ")}`);
      }
    }

    const noted = study.sections.filter((section) => section.notes.length);
    if (noted.length) {
      lines.push("  Mapper notes:");
      for (const section of noted) {
        lines.push(`    - section ${section.id}: ${section.notes.map(noteText).join(", ")}`);
      }
    }

    const charts = study.sections.filter((section) => section.chart);
    if (charts.length) {
      lines.push("  Chart row-drop checks:");
      for (const section of charts) {
        const status = section.chart;
        const text = status.code
          ? `${status.code}${status.note ? ` (${status.note})` : ""}`
          : (status.note || "checked at apply");
        lines.push(`    - section ${section.id} (${status.blockId}): ${text}`);
      }
    }

    if (study.apply) {
      if (study.apply.skipped) {
        if (Array.isArray(study.apply.parts)) {
          const reportIds = study.apply.parts.map((part) => part.reportId).join(", ");
          lines.push(`  Already converted as ${study.apply.parts.length} parts (${reportIds}); not converted again as one dashboard`);
        } else {
          lines.push(`  Already converted (in the ledger): dashboard ${study.apply.reportId}, revision ${study.apply.rev}`);
        }
      } else {
        lines.push(study.apply.reportId
          ? `  Applied: dashboard ${study.apply.reportId}, revision ${study.apply.rev}`
          : `  Not applied: ${study.apply.error || "apply_failed"}`);
      }
    }
    // A split study's dashboards are one per part, so each part says what became of its own draft.
    if (Array.isArray(study.parts)) {
      for (const part of study.parts) {
        const record = part.apply;
        if (!record) continue;
        if (record.skipped) {
          lines.push(`  Part ${part.part}: already converted (in the ledger): dashboard ${record.reportId}, revision ${record.rev}`);
        } else if (record.reportId) {
          lines.push(`  Part ${part.part}: applied: dashboard ${record.reportId}, revision ${record.rev}`);
        } else {
          lines.push(`  Part ${part.part}: not applied: ${record.error || "apply_failed"}`);
        }
      }
    }
  }
  lines.push("");
  lines.push(`Total blocks: ${totalBlocks}. Sections that could not be converted: ${totalUnmapped}.`);
  lines.push(`Studies split into parts: ${splitStudies} (${totalParts} dashboards)`);
  lines.push(`Studies that cannot be converted: ${cannotConvert}`);
  return `${lines.join("\n")}\n`;
}

/* ------------------------------------------------------------------------------- apply */

/**
 * Every study whose recipe the reports store would refuse, as `{study, errors}` (empty when all pass).
 *
 * This is the store's OWN validation (`validateRecipe`, the check `saveRecipe` makes) run BEFORE anything is
 * written, in either mode: a recipe the store would refuse is not written into a copy and not written into
 * the live database either. `plan` is any plan-shaped object (`{studies}`), so the apply half can hand it
 * only the studies it would really write.
 *
 * @param {{studies: object[]}} plan
 * @returns {{study: number, part: number|null, errors: string[]}[]}
 */
export function recipeRefusals(plan) {
  const invalid = [];
  for (const study of plan.studies) {
    // A split study's dashboard saves ONE PART's recipe, so each part is judged on its own block list.
    const units = Array.isArray(study.parts)
      ? study.parts.map((part) => ({ part: part.part, blocks: part.blocks }))
      : [{ part: null, blocks: study.blocks }];
    for (const unit of units) {
      const errors = validateRecipe(recipeOf(unit));
      if (errors.length) invalid.push({ study: study.id, part: unit.part, errors });
    }
  }
  return invalid;
}

/**
 * The apply half itself lives in `apply-case-studies.mjs`: it opens this instance's OWN crow.db through
 * `createDbClient`, checks the keychain seal, backs the database up, writes one draft dashboard per study and
 * records each one in the host ledger. It is imported lazily (below) so a dry run never loads the approvals
 * module, the reports API wiring or the live-database target rules it does not use.
 */


/* ---------------------------------------------------------------------------------- the CLI */

/**
 * Parse the flags. Both `--name value` and `--name=value` are read; a flag with no value is a boolean.
 *
 * @param {string[]} argv
 * @returns {object}
 */
export function parseArgs(argv) {
  const options = { apply: false, dryRun: false, signoff: false, help: false };
  const names = new Map([
    ["db", "db"], ["database", "database"], ["out", "out"], ["json", "json"],
    ["boundary-set", "boundarySet"], ["columns-from", "columnsFrom"], ["plan-digest", "planDigest"],
  ]);
  const bare = new Map([
    ["apply", "apply"], ["dry-run", "dryRun"], ["i-have-kevins-signoff", "signoff"],
    ["help", "help"], ["h", "help"],
  ]);
  for (let index = 0; index < argv.length; index += 1) {
    const arg = String(argv[index]);
    if (!arg.startsWith("--")) throw fail("usage", `unexpected argument: ${arg}`);
    const body = arg.slice(2);
    const eq = body.indexOf("=");
    const name = eq === -1 ? body : body.slice(0, eq);
    const inline = eq === -1 ? undefined : body.slice(eq + 1);
    if (bare.has(name)) {
      if (inline !== undefined) throw fail("usage", `--${name} takes no value`);
      options[bare.get(name)] = true;
      continue;
    }
    if (!names.has(name)) throw fail("usage", `unknown option: --${name}`);
    let value = inline;
    if (value === undefined) {
      const next = argv[index + 1];
      if (next === undefined || String(next).startsWith("--")) throw fail("usage", `--${name} needs a value`);
      value = String(next);
      index += 1;
    }
    if (!value) throw fail("usage", `--${name} needs a value`);
    options[names.get(name)] = value;
  }
  if (options.apply && options.dryRun) throw fail("usage", "--apply and --dry-run cannot both be given");
  return options;
}

/**
 * The command. Returns an exit code and writes only the CLI's own English lines to the given streams.
 *
 * `livePaths` is the live-database guard's injectable list (`assertNotLiveDatabase`): a caller that names it
 * replaces the guard's own discovery, which is how the tests point the guard at a fake home. `hooks` is the
 * apply path's own seam (its two members are test-only: `beforeFirstWrite` runs immediately before the
 * target is re-checked, `afterStudy` runs after one study has been written and ledgered).
 *
 * @param {{argv?: string[], stdout?: NodeJS.WritableStream, stderr?: NodeJS.WritableStream,
 *   livePaths?: string[], hooks?: {beforeFirstWrite?: Function, afterStudy?: Function}}} [io]
 * @returns {Promise<number>}
 */
export async function main({
  argv = process.argv.slice(2), stdout = process.stdout, stderr = process.stderr, livePaths, hooks,
} = {}) {
  const out = (text) => stdout.write(text);
  const err = (text) => stderr.write(text);
  const guard = livePaths === undefined ? {} : { livePaths };

  let options;
  try {
    options = parseArgs(argv);
  } catch (failure) {
    err(`${failure.message}\n\n${USAGE}\n`);
    return 1;
  }
  if (options.help) {
    out(`${USAGE}\n`);
    return 0;
  }
  // APPLY NAMES NO DATABASE OF ITS OWN: it converts this instance's live `$CROW_HOME/data/crow.db`, so a
  // `--db` given alongside `--apply` is an error, not something to quietly ignore.
  if (options.apply && options.db) {
    err("--apply converts this instance's LIVE crow.db and names no database of its own: drop --db (it is for"
      + " the dry run only). Nothing was written.\n");
    return 1;
  }
  if (options.apply && options.columnsFrom) {
    err("--columns-from belongs to the dry run: it names a COPY of the dataset file. Apply reads column names"
      + " from the LIVE file in each study's own project databases/ folder (read only, names only). Run the dry"
      + " run with --columns-from to see every chart, then apply with --plan-digest. Nothing was written.\n");
    return 1;
  }
  if (options.apply && !options.signoff) {
    err("--apply writes draft dashboards into this instance's live crow.db and needs --i-have-kevins-signoff."
      + " Nothing was written.\n");
    return 1;
  }
  if (options.apply && !options.planDigest) {
    err("--apply needs --plan-digest: the 64-hex 'Plan digest: ...' line printed by the run that built the"
      + " plan. Apply refuses to write a plan nobody reviewed. Nothing was written.\n");
    return 1;
  }
  if (options.planDigest && !/^[0-9a-f]{64}$/.test(options.planDigest)) {
    err("--plan-digest must be the 64 lower-case hex characters of a 'Plan digest: ...' line."
      + " Nothing was written.\n");
    return 1;
  }
  if (!options.apply && !options.db) {
    err(`--db is required: a BACKUP COPY of crow.db\n\n${USAGE}\n`);
    return 1;
  }
  if (!options.database) {
    err(`--database is required: the dataset file name in each study's project databases/ folder\n\n${USAGE}\n`);
    return 1;
  }
  const databaseErrors = datasetBlock.validate({ database: options.database, sql: "SELECT 1" });
  if (databaseErrors.length) {
    err("--database must be a plain file name ending in .db, .sqlite or .sqlite3 (no folder, no path)\n");
    return 1;
  }
  if (options.columnsFrom) {
    try {
      options.columnsFrom = assertNotColumnsFile(options.columnsFrom, guard);
    } catch (failure) {
      err(`${failure.message || "--columns-from could not be used"}\n`);
      return 1;
    }
  }

  if (options.apply) {
    const { applyLiveConversion } = await import("./apply-case-studies.mjs");
    const applied = await applyLiveConversion({
      database: options.database,
      boundarySet: options.boundarySet,
      planDigest: options.planDigest,
      out,
      err,
      hooks,
    });
    let exitCode = applied.exitCode;
    if (applied.plan) {
      const report = formatReport(applied.plan);
      if (options.out) {
        try {
          writeFileSync(resolve(options.out), report);
        } catch (failure) {
          err(`could not write --out: ${failure.message}\n`);
          exitCode = 1;
        }
      }
      if (options.json) {
        try {
          writeFileSync(resolve(options.json), `${JSON.stringify(applied.plan, null, 2)}\n`);
        } catch (failure) {
          err(`could not write --json: ${failure.message}\n`);
          exitCode = 1;
        }
      }
    }
    return exitCode;
  }

  let db;
  try {
    db = openReadOnly(options.db, guard);
  } catch (failure) {
    err(`${failure.message || "could not open the database copy"}\n`);
    return 1;
  }

  let plan;
  try {
    const studies = readCaseStudies(db);
    plan = buildPlan(studies, {
      database: options.database,
      mode: "dry-run",
      dbPath: options.db,
      boundarySet: options.boundarySet,
      columnsFrom: options.columnsFrom,
      livePaths,
    });
  } catch (failure) {
    err(`could not read the backup: ${failure.message || failure.code || "read_failed"}\n`);
    return 1;
  } finally {
    try { db.close(); } catch { /* already closed */ }
  }

  let exitCode = 0;

  // Every recipe this plan would save must pass the reports store's OWN validation before anything is
  // written: the same check `saveRecipe` makes, on the same registry. A recipe it would refuse is not
  // applied at all, and the plan still reports exactly what it would have carried.
  const invalid = recipeRefusals(plan);
  if (invalid.length) {
    for (const entry of invalid) {
      err(`study ${entry.study}${entry.part ? ` part ${entry.part}` : ""}: the recipe would be refused`
        + ` (${entry.errors.join(", ")})\n`);
    }
    exitCode = 1;
  }

  const report = formatReport(plan);
  if (options.out) {
    try {
      writeFileSync(resolve(options.out), report);
    } catch (failure) {
      err(`could not write --out: ${failure.message}\n`);
      exitCode = 1;
    }
  }
  if (options.json) {
    try {
      writeFileSync(resolve(options.json), `${JSON.stringify(plan, null, 2)}\n`);
    } catch (failure) {
      err(`could not write --json: ${failure.message}\n`);
      exitCode = 1;
    }
  }
  out(report);
  return exitCode;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  // NOT awaited: `--apply` imports `apply-case-studies.mjs`, which imports this module back, so an
  // `await main()` here would deadlock the two evaluations (see the header).
  main().then(
    (code) => { process.exitCode = code; },
    (failure) => {
      console.error(failure);
      process.exitCode = 1;
    },
  );
}