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
 *   - `--apply` builds the SAME block list and creates one dashboard per study through the reports store's
 *     own functions: `createReport` with no bot (the bot-less owner path), the owner's
 *     `delivery_mode = 'dashboard'` write, then `saveRecipe` as an owner save. It refuses to run without
 *     `--i-have-kevins-signoff`, and it still never writes the two old tables.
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
 *   - `--apply` runs the guard again on the exact path it hands to the writable client, immediately before
 *     opening it, so the write path is judged, not only the read-only one.
 *
 * `--columns-from` is judged the same way: by the resolved name (its basename may never be `crow.db` or
 * `tasks.db`, Crow's own databases, wherever they sit) AND by `(dev, ino)` against those same live files.
 *
 * Usage:
 *   node scripts/data-dashboard/convert-case-studies.mjs --db <backup.db> --database <file.db>
 *        [--boundary-set <id>] [--columns-from <dataset-copy.db>]
 *        [--out <report.md>] [--json <plan.json>] [--dry-run | --apply --i-have-kevins-signoff]
 */
import { readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import Database from "better-sqlite3";

import { MAX_COLUMN, chartSpec, fromCaseStudyConfig } from "../../servers/shared/chart-spec.js";
import { BLOCK_ID_RE, validateRecipe } from "../../servers/gateway/reports/blocks/index.js";
import { chartBlock, chartInlineData, SPEC_MAX_BYTES } from "../../servers/gateway/reports/blocks/present/chart.js";
import { choroplethBlock } from "../../servers/gateway/reports/blocks/present/choropleth.js";
import { datasetBlock } from "../../servers/gateway/reports/blocks/sources/dataset.js";
import { textBlock } from "../../servers/gateway/reports/blocks/present/text.js";
import { DASHBOARD_DELIVERY_MODE } from "../../servers/gateway/reports/delivery-mode.js";
import {
  createReport, saveRecipe, updateReportColumns,
} from "../../servers/gateway/reports/store.js";
import { createDbClient } from "../../servers/db.js";

/** The report's owner: the instance owner's label, never a bot and never a person's name. */
const OWNER_LABEL = "owner";

/** The longest a report title may be; `createReport` only needs a non-empty one, so this is a trim. */
const TITLE_MAX = 200;

/** The codes the chart block itself uses for a chart that lost rows, and that this script reuses. */
export const CHART_ROWS_DROPPED = "chart_rows_dropped";

const USAGE = `Usage:
  node scripts/data-dashboard/convert-case-studies.mjs --db <backup.db> --database <file.db>
       [--boundary-set <id>] [--columns-from <dataset-copy.db>]
       [--out <report.md>] [--json <plan.json>]

  --db <path>       a BACKUP COPY of crow.db (opened read only; a live crow.db is refused)
  --database <file> the dataset file name in each study's project databases/ folder, e.g. tea_data.db
  --boundary-set <id>  the boundary set a legacy tea-maps section is drawn on, e.g. tx-school-districts-sy2425
  --columns-from <path>  a COPY of the dataset file, opened READ ONLY, so a chart whose config names no
                     axis can take its columns from its own query (only column names are read)
  --out <path>      write the English conversion report to this markdown file
  --json <path>     write the conversion plan (the exact block list) to this JSON file
  --dry-run         read and report only (the default)
  --apply           create one dashboard per study (needs --i-have-kevins-signoff)
  --i-have-kevins-signoff  the explicit go-ahead --apply requires

  A symlink or hard link to a live Crow database is refused too, and --apply re-checks the exact path it
  opens writable. CROW_CONVERT_LIVE_DB_EXTRA is a ':'-separated list of more live database paths (e.g. a
  container's bind mount); CROW_HOME's own data/{crow,tasks}.db are always checked.`;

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
  if (identity) {
    for (const livePath of liveDatabasePaths(options)) {
      if (fileIdentity(livePath) !== identity) continue;
      throw fail(
        "live_database_refused",
        `refusing to open ${resolved}: that is the live Crow database at ${livePath} (the same file).`
        + ` ${backupAdvice(option)}`,
      );
    }
  }
  return resolved;
}

/**
 * Open the source database READ ONLY. Nothing this handle runs can write: SQLite refuses every write with
 * `SQLITE_READONLY`, so an accidental INSERT in a future edit cannot reach the backup either.
 *
 * @param {string} dbPath
 * @param {{livePaths?: string[]}} [options] the guard's live-database list (`assertNotLiveDatabase`)
 * @returns {import("better-sqlite3").Database}
 */
export function openReadOnly(dbPath, options = {}) {
  const resolved = assertNotLiveDatabase(dbPath, options);
  return new Database(resolved, { readonly: true, fileMustExist: true });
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
 * A read-only column source: the dataset file opened lazily, only when a chart section really needs columns.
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
        if (!handle) handle = new Database(resolved, { readonly: true, fileMustExist: true });
        // A trailing `;` would end the statement inside the wrapper, so it is dropped rather than spliced.
        const statement = handle.prepare(`SELECT * FROM (${sql.trim().replace(/[;\s]+$/, "")}) LIMIT 0`);
        const columns = statement.columns().map((column) => column.name).filter(isColumnName);
        return columns.length ? columns : null;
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
 * @param {import("better-sqlite3").Database} db an `openReadOnly` handle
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
  return {
    id: study.id,
    title: study.title,
    projectId: study.projectId,
    sectionCount: sections.length,
    blocks,
    sections: sectionRecords,
    problems: sectionRecords.flatMap((record) => record.problems.map((entry) => ({
      sectionId: record.id, ...entry,
    }))),
  };
}

/**
 * The whole plan, built from an already-read study list. `mode` is only recorded in the JSON.
 *
 * `columnsFrom` (the CLI's `--columns-from`) is opened READ ONLY here, for as long as the plan is being
 * built, and closed before this returns: only column names are ever read from it.
 *
 * @param {object[]} studies
 * @param {{database: string, mode?: string, dbPath?: string, boundarySet?: string,
 *   columnsFrom?: string, livePaths?: string[]}} options `livePaths` is the guard's injectable list
 * @returns {object}
 */
export function buildPlan(studies, {
  database, mode = "dry-run", dbPath = "", boundarySet = "", columnsFrom = "", livePaths,
} = {}) {
  const guard = livePaths === undefined ? {} : { livePaths };
  const columnsSource = typeof columnsFrom === "string" && columnsFrom
    ? columnsReader(columnsFrom, guard)
    : null;
  try {
    const options = { database, boundarySet };
    if (columnsSource) options.columnsFor = columnsSource.columnsFor;
    return {
      mode,
      dbPath: dbPath ? assertNotLiveDatabase(dbPath, guard) : "",
      database,
      columnsFrom: columnsFrom ? assertNotColumnsFile(columnsFrom, guard) : "",
      studies: studies.map((study) => buildStudyPlan(study, options)),
    };
  } finally {
    if (columnsSource) columnsSource.close();
  }
}

/** The recipe a study's dashboard saves: block id, type and settings only. */
export function recipeOf(studyPlan) {
  return { blocks: studyPlan.blocks.map(({ id, type, settings }) => ({ id, type, settings })) };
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
 * @param {object} plan
 * @returns {string}
 */
export function formatReport(plan) {
  const lines = [];
  lines.push(`Case-study conversion — ${plan.mode === "apply" ? "apply" : "dry run"}`);
  lines.push(`Source database: ${plan.dbPath || "(not named)"} (opened read only)`);
  lines.push(`Dataset database: ${plan.database}`);
  if (plan.columnsFrom) {
    lines.push(`Chart columns were read from ${plan.columnsFrom} (opened read only; column names only — no row is read and no section SQL runs).`);
  } else {
    lines.push(`No dataset file is opened here and no section SQL runs. Row drops are checked at apply, when the chart block warns ${CHART_ROWS_DROPPED}.`);
  }
  let totalBlocks = 0;
  let totalUnmapped = 0;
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
      lines.push(study.apply.reportId
        ? `  Applied: dashboard ${study.apply.reportId}, revision ${study.apply.rev}`
        : `  Not applied: ${study.apply.error || "apply_failed"}`);
    }
  }
  lines.push("");
  lines.push(`Total blocks: ${totalBlocks}. Sections that could not be converted: ${totalUnmapped}.`);
  return `${lines.join("\n")}\n`;
}

/* ------------------------------------------------------------------------------- apply */

/**
 * Create one dashboard per study through the reports store's own functions: `createReport` with no bot,
 * the owner's `delivery_mode = 'dashboard'` write, then `saveRecipe` as an owner save. The two old tables
 * are never named here and nothing in this module writes them.
 *
 * A study with no `project_id` cannot become a report (a report always names its project), so it is
 * recorded as `missing_project` and the rest still run. A failed study records the store's own `code`; a
 * failure after `createReport` leaves that report as the empty draft it was created as (a draft with no
 * revision is invisible as a dashboard until the owner saves a recipe), never a second, half-built one.
 *
 * @param {object} plan the plan `buildPlan` answered
 * @param {object} db a libsql-shaped writable client
 * @returns {Promise<object>} the same plan, with each study's `apply` record
 */
export async function applyPlans(plan, db) {
  for (const study of plan.studies) {
    if (study.projectId == null || !Number.isInteger(study.projectId) || study.projectId <= 0) {
      study.apply = { error: "missing_project" };
      continue;
    }
    const title = (study.title && study.title.trim()) || `Case study ${study.id}`;
    try {
      const { id } = await createReport(db, {
        projectId: study.projectId,
        owner: OWNER_LABEL,
        title: title.slice(0, TITLE_MAX),
      });
      await updateReportColumns(db, id, { delivery_mode: DASHBOARD_DELIVERY_MODE });
      const saved = await saveRecipe(db, { reportId: id, recipe: recipeOf(study), authorKind: "owner" });
      study.apply = {
        reportId: id,
        rev: saved.rev,
        deliveryMode: DASHBOARD_DELIVERY_MODE,
      };
    } catch (err) {
      study.apply = { error: err && typeof err.code === "string" ? err.code : "apply_failed" };
    }
  }
  return plan;
}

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
    ["boundary-set", "boundarySet"], ["columns-from", "columnsFrom"],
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
 * replaces the guard's own discovery, which is how the tests point the guard at a fake home.
 *
 * @param {{argv?: string[], stdout?: NodeJS.WritableStream, stderr?: NodeJS.WritableStream,
 *   livePaths?: string[]}} [io]
 * @returns {Promise<number>}
 */
export async function main({
  argv = process.argv.slice(2), stdout = process.stdout, stderr = process.stderr, livePaths,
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
  if (!options.db) {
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
  if (options.apply && !options.signoff) {
    err("--apply creates dashboards and needs --i-have-kevins-signoff. Nothing was written.\n");
    return 1;
  }

  const mode = options.apply ? "apply" : "dry-run";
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
      mode,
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
  const invalid = [];
  for (const study of plan.studies) {
    const errors = validateRecipe(recipeOf(study));
    if (errors.length) invalid.push({ study: study.id, errors });
  }
  if (invalid.length) {
    for (const entry of invalid) {
      err(`study ${entry.study}: the recipe would be refused (${entry.errors.join(", ")})\n`);
    }
    exitCode = 1;
  }

  if (options.apply && !invalid.length) {
    // The guard runs again on the EXACT path this mode hands to the writable client, immediately before it
    // is opened: `--apply` is the mode that writes, so the path it writes to is the one that must be judged
    // (a link to a live database is refused here even if a read-only check ever let it through).
    let applyTarget;
    try {
      applyTarget = assertNotLiveDatabase(options.db, guard);
    } catch (failure) {
      err(`${failure.message || "--db could not be used"}\nNothing was written.\n`);
      return 1;
    }
    const writable = createDbClient(applyTarget);
    try {
      await applyPlans(plan, writable);
    } catch (failure) {
      err(`apply failed: ${failure.message || failure.code || "apply_failed"}\n`);
      exitCode = 1;
    } finally {
      try { writable.close(); } catch { /* already closed */ }
    }
    if (plan.studies.some((study) => !study.apply || study.apply.error)) exitCode = 1;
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
  process.exitCode = await main();
}