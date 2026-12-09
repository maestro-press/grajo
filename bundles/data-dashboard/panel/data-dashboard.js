/**
 * Data Dashboard — Crow's Nest panel (plan 64/T5): three tabs, `data`, `new`, `mine`.
 *
 * THE OWNER'S PANEL, and only the owner's: it runs in the gateway, inside the owner's own dashboard
 * session. Every WRITE it offers goes through the owner's existing reports routes
 * (`/dashboard/api/reports`, `servers/gateway/routes/reports-api.js`) from the page's own client script —
 * nothing here writes a report row, a recipe or a settings value, and no route was added for this panel.
 * The panel only READS (data backends, dataset schemas, the owner's dashboards) and renders.
 *
 *   DATA      the dataset list (`data_backends`, sqlite), the chosen dataset's tables with their row
 *             counts, and the read-only SQL box behind the `data.show_sql` toggle. The query goes through
 *             the bundle's own engine (`server/query-engine.js` → `servers/shared/sqlite-datasets.js`), so
 *             every cap is that engine's: one statement, a read-only connection, SQLite's own verdict, the
 *             row/byte caps and the wall clock. Its failures are CODE WORDS mapped to the three approved
 *             sentences (`data.refused` / `data.timeout` / `data.failed`) and the engine's own message
 *             never reaches the page.
 *   NEW       the builder: name → source → (for a dataset) table and columns from the dataset's schema →
 *             the block list (chart, table, shaded map, text, with move up/down/remove) → Save. The
 *             recipe is built HERE, on the server — `buildDashboardRecipe` — in the same shape a report
 *             uses: the reports `dataset` source block (or one of the other five source blocks, with the
 *             same settings fields their block files take) and the present blocks `chart` (through
 *             `servers/shared/chart-spec.js`), `table`, `choropleth` and `text`.
 *             The dashboard chart cap comes from `DASHBOARD_SPECS_PER_VERSION` in
 *             `servers/gateway/reports/delivery-mode.js` — never a literal — and a 41st chart or map is
 *             refused with `new.limit_charts` before anything is written. The client then SAVES it the way
 *             the reports page's client does: create the draft with the owner's route, switch it to
 *             `delivery_mode: "dashboard"` through the settings route, and put the recipe. Edit reopens
 *             the builder on an existing dashboard and puts a new revision the same way — from the
 *             dashboard's OWN blocks, so a setting the menus do not show is kept (see the last paragraph
 *             below).
 *   MINE      the owner's dashboards (`delivery_mode: "dashboard"`): Open (the run view's own link, the one
 *             the reports page's history rows use), Edit, Refresh now (the run-now route for a live
 *             dashboard, the preview route for one that is not), the updated date, "Waiting for your OK"
 *             with Approve and go live (the same preview + go-live gate the reports page applies) and
 *             Delete with the approved confirm sentence. A status is always an icon AND a word.
 *
 * EVERY SHOWN VALUE goes through the shared `escapeHtml` (`dashboard/shared/components.js`), and through
 * the shared `dataTable`, so a phone scrolls a wide table inside its card instead of pushing the page
 * sideways. This file carries no sentence of its own: every word is a key in `./strings.js` (EN and ES,
 * the owner-approved draft), which is loaded from the INSTALLED bundle directory — the installer copies
 * only this one panel file into `<CROW_HOME>/panels/`, so a static import of a sibling would break the
 * installed copy. A menu label is never the field's own code word (`boundarySet`, `joinKey`, `sinceDays`,
 * an operator's `gte`, a sort direction's `desc`) and a status is never the raw token: both are keys in
 * that table (the builder's labels were approved on 2026-12-04, the status words are the Reports page's own).
 *
 * PREVIEW SAVES, THEN OPENS THE DASHBOARD: the Preview button never shows the recipe. It hands the page the
 * same carrier Save does, and the client saves the draft through the SAME owner routes, asks for a preview
 * (`POST /dashboard/api/reports/<id>/preview`), then opens the run view the My dashboards tab's Open link
 * uses for the run that preview made. Nothing of the recipe is drawn anywhere on the page.
 *
 * EDIT KEEPS SETTINGS THE MENUS DO NOT SHOW: a saved block is rebuilt from its own object, with only the
 * fields the menus edit written over it, so a chart's stacked or horizontal layout, colour map, axis
 * titles or per-series labels, a table's `maxRows`, a block's heading, a recipe's own SQL and any source
 * setting the menus do not offer all survive an edit.
 */

const { pathToFileURL } = await import("node:url");
const { join } = await import("node:path");
const { existsSync } = await import("node:fs");
const { homedir } = await import("node:os");

/** The panel's route: the dashboard's own panel dispatch (`/dashboard/:panelId`). */
export const ROUTE = "/dashboard/data-dashboard";

/** The three tabs, in order. The keys are the approved `tab.*` strings' own names. */
export const TAB_IDS = Object.freeze(["data", "new", "mine"]);

/** How many rows the SQL box shows: the panel's own cap, passed to the engine's row limit. */
export const RESULT_ROW_CAP = 100;

/** The highest row limit the builder will put in a statement (the engine's own DEFAULT_MAX_ROWS). */
export const MAX_STATEMENT_ROWS = 5000;

/** The six source kinds the builder offers, in menu order: `new.source.*` + the block type it writes. */
const SOURCE_KINDS = Object.freeze([
  { id: "dataset", type: "dataset", labelKey: "new.source.dataset" },
  { id: "workspace", type: "workspace_file", labelKey: "new.source.workspace" },
  { id: "http_csv", type: "http_csv", labelKey: "new.source.http_csv" },
  { id: "http_json", type: "http_json", labelKey: "new.source.http_json" },
  { id: "rss", type: "rss", labelKey: "new.source.rss" },
  { id: "mail", type: "mail_alerts", labelKey: "new.source.mail" },
]);

/** The five chart types the menu offers: `chart.*` keys, mapped to `chartSpec`'s own type words. */
const CHART_TYPES = Object.freeze([
  { id: "bar", labelKey: "chart.bar" },
  { id: "grouped_bar", labelKey: "chart.grouped_bar" },
  { id: "line", labelKey: "chart.line" },
  { id: "scatter", labelKey: "chart.scatter" },
  { id: "pie", labelKey: "chart.pie" },
]);

/** The blocks a dashboard may place, in add-button order, and the block type each one writes. */
const PRESENT_KINDS = Object.freeze(["chart", "table", "map", "text"]);
const PRESENT_TYPES = Object.freeze({ chart: "chart", table: "table", map: "choropleth", text: "text" });

/** The filter operators the builder offers: the shape blocks' own ops, as the values they are. */
const FILTER_OPS = Object.freeze(["eq", "ne", "contains", "gt", "gte", "lt", "lte", "exists"]);

/**
 * The approved TEXT of each filter operator: the option's VALUE stays the op token (the block keeps it, and
 * `dashboardSql` reads it back), and only the word the owner reads is the table's.
 */
const FILTER_OP_KEYS = Object.freeze({
  eq: "op.eq",
  ne: "op.ne",
  contains: "op.contains",
  gt: "op.gt",
  gte: "op.gte",
  lt: "op.lt",
  lte: "op.lte",
  exists: "op.exists",
});

/**
 * A dashboard's status word, by the report status it shows: the Reports page's own approved keys, carried
 * in `./strings.js` (this panel loads its whole dictionary from the installed bundle's copy, so it cannot
 * import the app's table; that table and this one are pinned to agree, word for word).
 */
const STATUS_KEYS = Object.freeze({
  draft: "projectReports.status.draft",
  live: "projectReports.status.live",
  paused: "projectReports.status.paused",
});

/** The approved key for one report status: a status the table does not know reads as a draft. */
function statusKey(status) {
  return STATUS_KEYS[text(status)] ?? STATUS_KEYS.draft;
}

/* ------------------------------------------------------------------ the app's own modules */

/** The modules this panel borrows, resolved once per app root (the handler's `appRoot`). */
let APP = null;

/**
 * Load the app modules the panel renders and saves with: the shared dashboard components, the report
 * delivery mode (which holds the dashboard chart cap), the chart mapper, the report store and approvals,
 * and this bundle's own `strings.js` — from the INSTALLED bundle directory first, because the installer
 * copies this file alone into `<CROW_HOME>/panels/`.
 *
 * Cached: one page view costs one load, and the dashboard's own dispatcher passes the same `appRoot`
 * every time. A second, different app root reloads (a test that points at another checkout).
 *
 * @param {string} appRoot the app checkout the gateway runs from
 * @returns {Promise<object>} the module set
 */
export async function loadAppModules(appRoot) {
  const root = typeof appRoot === "string" && appRoot ? appRoot : "";
  if (APP && APP.appRoot === root) return APP;
  const appUrl = (rel) => import(pathToFileURL(join(root, rel)).href);
  const [components, deliveryMode, chartSpecModule, store, approvals, approvalsDeps, run] = await Promise.all([
    appUrl("servers/gateway/dashboard/shared/components.js"),
    appUrl("servers/gateway/reports/delivery-mode.js"),
    appUrl("servers/shared/chart-spec.js"),
    appUrl("servers/gateway/reports/store.js"),
    appUrl("servers/gateway/reports/approvals.js"),
    appUrl("servers/gateway/reports/approvals-deps.js"),
    appUrl("servers/gateway/reports/run.js"),
  ]);
  // This bundle's panel directory: the installed copy first (its `strings.js` is beside the installed
  // `data-dashboard.js` only inside the bundle dir), else the checkout the gateway runs from.
  const installedPanel = join(process.env.CROW_HOME || join(homedir(), ".crow"), "bundles", "data-dashboard", "panel");
  const repoPanel = join(root, "bundles", "data-dashboard", "panel");
  const panelDir = existsSync(join(installedPanel, "strings.js")) ? installedPanel : repoPanel;
  const strings = await import(pathToFileURL(join(panelDir, "strings.js")).href);
  APP = {
    appRoot: root,
    escapeHtml: components.escapeHtml,
    dataTable: components.dataTable,
    formatDate: components.formatDate,
    chartLimit: deliveryMode.DASHBOARD_SPECS_PER_VERSION,
    dashboardMode: deliveryMode.DASHBOARD_DELIVERY_MODE,
    chartSpec: chartSpecModule.chartSpec,
    listReports: store.listReports,
    getReport: store.getReport,
    isLive: approvals.isLive,
    buildApprovalsDeps: approvalsDeps.buildApprovalsDeps,
    listRuns: run.listRuns,
    strings,
  };
  return APP;
}

/** The loaded modules, or a clear failure: nothing renders before `loadAppModules`. */
function requireApp() {
  if (!APP) throw new Error("data-dashboard panel: loadAppModules(appRoot) has not run");
  return APP;
}

/**
 * The per-render context: the language, the shared `escapeHtml`, and `tr`, the one call shape every
 * sentence goes through. `tr` is what the strings audit scans for, so a key that is not in the approved
 * table fails a test rather than showing a key on a page.
 *
 * @param {{escapeHtml?: Function, lang?: string}} [options]
 * @returns {{lang: "en"|"es", escapeHtml: Function, dataTable: Function, formatDate: Function,
 *   tr: (key: string, vars?: object) => string}}
 */
export function renderContext({ escapeHtml, lang } = {}) {
  const app = requireApp();
  const language = lang === "es" ? "es" : "en";
  return {
    lang: language,
    escapeHtml: typeof escapeHtml === "function" ? escapeHtml : app.escapeHtml,
    dataTable: app.dataTable,
    formatDate: app.formatDate,
    tr: (key, vars) => app.strings.t(language, key, vars),
  };
}

/* ------------------------------------------------------------------------- small helpers */

function isPlainObject(value) {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

/** A value as text, never "undefined". */
function text(value) {
  if (value == null) return "";
  return typeof value === "string" ? value : String(value);
}

/** A posted field as one string: a repeated field answers its first value. */
function one(value) {
  if (Array.isArray(value)) return value.length ? text(value[0]) : "";
  return text(value);
}

/** A posted field as a list: a repeated field is its values, a single one is a list of one. */
function many(value) {
  if (Array.isArray(value)) return value.map(text).filter((entry) => entry !== "");
  const single = text(value);
  return single === "" ? [] : [single];
}

/* --------------------------------------------------------------------- the statement */

/** A SQLite identifier, double-quoted, with its own quotes doubled. */
function quoteIdent(name) {
  return `"${text(name).replace(/"/g, '""')}"`;
}

/** A SQL literal: a bare number when the text is a number, else a quoted string with `'` doubled. */
function sqlLiteral(value) {
  const raw = text(value);
  const trimmed = raw.trim();
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed) && Number.isFinite(Number(trimmed))) return trimmed;
  return `'${raw.replace(/'/g, "''")}'`;
}

/**
 * One filter as a WHERE clause, or "" when the row names no field or carries no usable value. `contains`
 * is a case-insensitive-by-default `LIKE` with its own wildcards escaped, so a value containing `%` or `_`
 * matches itself; `exists` needs no value at all.
 */
function filterClause(filter) {
  if (!isPlainObject(filter)) return "";
  const field = text(filter.field).trim();
  if (!field) return "";
  const op = text(filter.op);
  if (op === "exists") return `${quoteIdent(field)} IS NOT NULL`;
  const value = text(filter.value);
  if (value === "") return "";
  if (op === "contains") {
    const escaped = value.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
    return `${quoteIdent(field)} LIKE ${sqlLiteral(`%${escaped}%`)} ESCAPE '\\'`;
  }
  const operators = { eq: "=", ne: "<>", gt: ">", gte: ">=", lt: "<", lte: "<=" };
  const operator = operators[op];
  if (!operator) return "";
  return `${quoteIdent(field)} ${operator} ${sqlLiteral(value)}`;
}

/**
 * The one read-only statement the builder's menus make: columns (or `*`), the table, the filters joined
 * with AND, the sort and the row limit. Identifiers are always quoted and values are always literals, so a
 * column or a value the owner typed is DATA in the statement, never a second statement.
 *
 * @param {object} state the builder's dataset choices
 * @returns {string} the statement, or "" when no table is chosen
 */
export function dashboardSql(state = {}) {
  const table = text(state.table).trim();
  if (!table) return "";
  const columns = many(state.columns).map((column) => column.trim()).filter(Boolean);
  const selection = columns.length ? columns.map(quoteIdent).join(", ") : "*";
  let sql = `SELECT ${selection} FROM ${quoteIdent(table)}`;
  const filters = (Array.isArray(state.filters) ? state.filters : [])
    .map(filterClause)
    .filter(Boolean);
  if (filters.length) sql += ` WHERE ${filters.join(" AND ")}`;
  const sortField = text(state.sortField).trim();
  if (sortField) sql += ` ORDER BY ${quoteIdent(sortField)} ${text(state.sortDir) === "desc" ? "DESC" : "ASC"}`;
  const limit = Number(state.limit);
  if (Number.isInteger(limit) && limit > 0) sql += ` LIMIT ${Math.min(limit, MAX_STATEMENT_ROWS)}`;
  return sql;
}

/** The statement a builder save writes: the menus' own when a table is chosen, else the recipe's. */
function sourceStatement(state) {
  const generated = dashboardSql(state);
  if (generated) return generated;
  return text(state.sqlOverride).trim();
}

/* ------------------------------------------------------------------- the recipe builder */

/** A Vega-Lite field name with its escapes removed: `a\.b\[0\]` is the row key `a.b[0]`. */
function unescapeField(name) {
  let out = "";
  for (let index = 0; index < name.length; index += 1) {
    if (name[index] === "\\" && index + 1 < name.length) {
      out += name[index + 1];
      index += 1;
      continue;
    }
    out += name[index];
  }
  return out;
}

/** A chart block's `desc.y` from the block it will be written as: one column, or a grouped bar's fold. */
function chartYOf(block) {
  const y = many(block.y);
  if (block.chartType === "grouped_bar") return y.filter(Boolean);
  return y.filter(Boolean).slice(0, 1);
}

/** The source types the builder writes: what a saved block must be to stand in for the source. */
const SOURCE_TYPES = Object.freeze(SOURCE_KINDS.map((entry) => entry.type));

/** The block types the builder writes, so the blocks it manages: everything else a recipe carries is kept. */
const MANAGED_TYPES = Object.freeze([...SOURCE_TYPES, ...Object.values(PRESENT_TYPES)]);

/** The source block the state's menus make, or null when the state names no source at all. */
function sourceBlock(state) {
  const kind = text(state.source);
  if (kind === "dataset") {
    const database = text(state.database).trim();
    const sql = sourceStatement(state);
    if (!database || !sql) return null;
    return { type: "dataset", settings: { database, sql } };
  }
  if (kind === "workspace") {
    const path = text(state.path).trim();
    return path ? { type: "workspace_file", settings: { path } } : null;
  }
  if (kind === "http_csv" || kind === "http_json" || kind === "rss") {
    const url = text(state.url).trim();
    return url ? { type: kind, settings: { url } } : null;
  }
  if (kind === "mail") {
    const accountId = text(state.accountId).trim();
    if (!accountId) return null;
    const settings = { accountId };
    const folder = text(state.folder).trim();
    if (folder) settings.folder = folder;
    const days = Number(state.sinceDays);
    settings.sinceDays = Number.isInteger(days) && days >= 1 && days <= 60 ? days : 7;
    return { type: "mail_alerts", settings };
  }
  return null;
}

/* ------------------------------------------------------ the saved blocks an edit merges from */

/** The saved recipe's blocks an edit merges from: the array read from the report, never a form's copy. */
function savedBlocksOf(state) {
  return Array.isArray(state?.savedBlocks) ? state.savedBlocks : [];
}

/** A form's block-identity field as an index, or null. It is only ever used to pick a saved block. */
function savedIndexOf(value) {
  const raw = one(value);
  return /^\d{1,6}$/.test(raw) ? Number(raw) : null;
}

/**
 * The saved block one menu entry stands for, or null.
 *
 * The identity a form carries is an INDEX, and it is never trusted beyond picking WHICH saved block it
 * was: a whole number inside THIS dashboard's own recipe, naming a block of the type the menus are
 * writing, claimed only once. Anything else — an index from another dashboard, a repeat, a block this
 * dashboard does not have — answers null, and that block is written from the menus alone.
 *
 * @param {object} state the builder state (`.savedBlocks` is the recipe the report holds)
 * @param {*} index the form's own identity field
 * @param {string|string[]} expectedType the type (or the types) the menus are writing
 * @param {Set<number>} claimed the saved blocks this save already stands on
 * @returns {object|null}
 */
function savedBlockFor(state, index, expectedType, claimed) {
  const saved = savedBlocksOf(state);
  if (!Number.isInteger(index) || index < 0 || index >= saved.length) return null;
  if (claimed.has(index)) return null;
  const block = saved[index];
  if (!isPlainObject(block)) return null;
  const types = Array.isArray(expectedType) ? expectedType : [expectedType];
  if (!types.includes(block.type)) return null;
  claimed.add(index);
  return block;
}

/** A deep copy of a saved value, so a merge never writes into the recipe it read. */
function deepCopy(value) {
  return value == null ? value : structuredClone(value);
}

/* ------------------------------------------------------------- merging one saved block */

/** The encoding channels the chart menus own, by the type the menus write. */
const MENU_CHANNELS = Object.freeze({
  bar: ["x", "y", "color"],
  grouped_bar: ["x", "y"],
  line: ["x", "y", "color"],
  scatter: ["x", "y", "color"],
  pie: ["theta", "color"],
});

/** The chart type a saved spec is drawn as, by the same rules `chartStateOf` reads it back with. */
function specChartType(spec) {
  if (!isPlainObject(spec) || !isPlainObject(spec.mark)) return "";
  const mark = text(spec.mark.type);
  if (mark === "arc") return "pie";
  if (mark === "point") return "scatter";
  const folds = Array.isArray(spec.transform)
    && spec.transform.some((step) => isPlainObject(step) && Array.isArray(step.fold));
  return mark === "bar" && folds ? "grouped_bar" : mark;
}

/** One encoding channel: the menus choose its `field`; every other key is the saved channel's own. */
function mergeChannel(savedChannel, menuChannel) {
  if (!isPlainObject(savedChannel)) return deepCopy(menuChannel);
  const out = deepCopy(savedChannel);
  if (Object.hasOwn(menuChannel, "field")) out.field = menuChannel.field;
  if (!Object.hasOwn(out, "type") && Object.hasOwn(menuChannel, "type")) out.type = menuChannel.type;
  return out;
}

/**
 * The chart spec an edit writes: the saved spec, with ONLY the parts the menus edit written over it.
 *
 * The menus own the mark's type, the axes they offer and the series: a saved channel keeps its own `type`,
 * `sort`, `axis` (an axis title, a value format) and `scale` (a colour map), and a saved mark keeps every
 * key but `type`. An offset channel (`xOffset`/`yOffset`, which `barSpec` adds for a NON-stacked bar) is
 * never introduced here, so a saved stacked bar stays stacked, and one whose series is gone goes with it.
 * A grouped bar's folded columns are the menus' (they ARE its y columns); the steps after the fold — a
 * per-series label lookup — and the fold's own output names are the saved spec's own.
 *
 * A chart whose TYPE moved starts from the menu's spec: the menus rebuilt its shape (a pie has no x axis
 * to carry an old bar's axis title), so there is nothing of the old shape to keep.
 */
function mergeChartSpec(savedSpec, menuSpec, chartType) {
  const menu = isPlainObject(menuSpec) ? menuSpec : {};
  // A spec the menus could not build (axes they could not fill) leaves the saved one exactly as it is.
  if (!Object.keys(menu).length) return deepCopy(savedSpec);
  const savedType = specChartType(savedSpec);
  if (savedType && savedType !== chartType) return deepCopy(menu);
  const saved = isPlainObject(savedSpec) ? deepCopy(savedSpec) : {};
  for (const key of ["$schema", "width"]) {
    if (!Object.hasOwn(saved, key) && Object.hasOwn(menu, key)) saved[key] = deepCopy(menu[key]);
  }
  const savedMark = isPlainObject(saved.mark) ? saved.mark : {};
  const menuMark = isPlainObject(menu.mark) ? menu.mark : {};
  if (Object.hasOwn(menuMark, "type")) savedMark.type = menuMark.type;
  if (Object.hasOwn(menuMark, "point") && !Object.hasOwn(savedMark, "point")) savedMark.point = menuMark.point;
  if (Object.keys(savedMark).length) saved.mark = savedMark;

  const savedEncoding = isPlainObject(saved.encoding) ? saved.encoding : {};
  const menuEncoding = isPlainObject(menu.encoding) ? menu.encoding : {};
  for (const channel of MENU_CHANNELS[chartType] ?? MENU_CHANNELS.bar) {
    if (!Object.hasOwn(menuEncoding, channel)) {
      delete savedEncoding[channel];
      continue;
    }
    savedEncoding[channel] = mergeChannel(savedEncoding[channel], menuEncoding[channel]);
  }
  for (const channel of ["xOffset", "yOffset"]) {
    if (!Object.hasOwn(savedEncoding, channel)) continue;
    if (Object.hasOwn(menuEncoding, channel)) {
      savedEncoding[channel] = mergeChannel(savedEncoding[channel], menuEncoding[channel]);
    } else {
      delete savedEncoding[channel];
    }
  }
  if (Object.keys(savedEncoding).length) saved.encoding = savedEncoding;

  const menuFold = Array.isArray(menu.transform)
    ? menu.transform.find((step) => isPlainObject(step) && Array.isArray(step.fold))
    : null;
  const savedTransform = Array.isArray(saved.transform) ? saved.transform : [];
  const savedFold = savedTransform.find((step) => isPlainObject(step) && Array.isArray(step.fold));
  if (menuFold) {
    if (savedFold) savedFold.fold = deepCopy(menuFold.fold);
    else savedTransform.unshift(deepCopy(menuFold));
    saved.transform = savedTransform;
  } else if (savedFold) {
    // The menus now write a chart that folds nothing, so the fold — and the steps that only made sense
    // after it — go with the shape they belonged to.
    delete saved.transform;
  }
  return saved;
}

/**
 * A source block's settings: the saved block's own, with the menu fields the builder offers written over
 * them. Everything a source accepts and the menus do not offer — a mail block's `label`, an `http_csv`
 * tile layout, an `http_json`'s `itemsPath`/`columns` — is kept, because the builder never showed it.
 */
function mergeSourceSettings(type, savedSettings, menuSettings) {
  const out = { ...deepCopy(savedSettings) };
  if (type === "dataset") {
    out.database = menuSettings.database;
    // The statement is the menus' only when they made one (a dataset table was picked). A statement they
    // cannot rebuild is the saved one, so an approved query is never rewritten by an edit.
    if (text(menuSettings.sql).trim()) out.sql = menuSettings.sql;
    return out;
  }
  if (type === "mail_alerts") {
    out.accountId = menuSettings.accountId;
    if (Number.isInteger(menuSettings.sinceDays)) out.sinceDays = menuSettings.sinceDays;
    // A mail block names its folder ONE way — `folder` or `label` — and the menus show the name only: the
    // member the saved block used is the member the menu's text goes into, so a label is never a path.
    const member = Object.hasOwn(out, "label") && !Object.hasOwn(out, "folder") ? "label" : "folder";
    const name = text(menuSettings.folder);
    if (name) out[member] = name;
    return out;
  }
  if (type === "workspace_file") {
    out.path = menuSettings.path;
    return out;
  }
  out.url = menuSettings.url;
  return out;
}

/**
 * One edited block: the saved block's own object, with ONLY the fields the menus edit written over it.
 *
 * A menu value that is EMPTY is not an edit (a table with no column ticked, a map with no value field):
 * the saved settings are then left as they are, and the Remove button is how a block goes. The block keeps
 * its `id` and every key the builder does not know, so a chart's axis titles and colour map, a table's
 * `maxRows`, a text block's stamp and a source's unseen settings all survive the round trip.
 */
function mergeSavedBlock(saved, type, settings, chartType) {
  const block = deepCopy(saved);
  block.type = type;
  const before = isPlainObject(block.settings) ? block.settings : {};
  if (type === PRESENT_TYPES.chart) {
    block.settings = { ...before, spec: mergeChartSpec(before.spec, settings.spec, chartType) };
    return block;
  }
  if (type === PRESENT_TYPES.table) {
    if (many(settings.columns).length) before.columns = many(settings.columns);
    block.settings = before;
    return block;
  }
  if (type === PRESENT_TYPES.map) {
    for (const key of ["boundarySet", "joinKey", "valueField"]) {
      if (text(settings[key]).trim()) before[key] = settings[key];
    }
    block.settings = before;
    return block;
  }
  if (type === PRESENT_TYPES.text) {
    // A legacy `text` block writes its body under `text` instead of `content`: the menus' body goes into
    // the member the block already uses, so an edit never empties a body it was showing.
    const member = Object.hasOwn(before, "content") || !Object.hasOwn(before, "text") ? "content" : "text";
    before[member] = text(settings.content);
    if (Object.hasOwn(settings, "heading")) before.heading = settings.heading;
    else delete before.heading;
    block.settings = before;
    return block;
  }
  block.settings = mergeSourceSettings(type, before, settings);
  return block;
}

/** One placed block as the menus alone make it, and whether that is usable without a saved block. */
function menuPresentBlock(placedBlock) {
  const app = requireApp();
  if (placedBlock.kind === "chart") {
    const desc = { type: text(placedBlock.chartType), x: text(placedBlock.x), y: chartYOf(placedBlock) };
    const series = text(placedBlock.series);
    if (series) desc.series = series;
    const mapped = app.chartSpec(desc);
    return {
      type: PRESENT_TYPES.chart,
      chartType: text(placedBlock.chartType),
      settings: { spec: mapped && mapped.ok ? mapped.spec : {} },
      usable: true,
    };
  }
  if (placedBlock.kind === "table") {
    const columns = many(placedBlock.columns).map((column) => column.trim()).filter(Boolean);
    return {
      type: PRESENT_TYPES.table,
      settings: columns.length ? { columns } : {},
      usable: columns.length > 0,
    };
  }
  if (placedBlock.kind === "map") {
    // Every one of the three is required by the block's own validate: a map missing one is not written.
    const boundarySet = text(placedBlock.boundarySet).trim();
    const joinKey = text(placedBlock.joinKey).trim();
    const valueField = text(placedBlock.valueField).trim();
    const complete = Boolean(boundarySet && joinKey && valueField);
    return {
      type: PRESENT_TYPES.map,
      settings: complete ? { boundarySet, joinKey, valueField } : {},
      usable: complete,
    };
  }
  const settings = { content: text(placedBlock.content) };
  const heading = text(placedBlock.heading).trim();
  if (heading) settings.heading = heading;
  return { type: PRESENT_TYPES.text, settings, usable: true };
}

/**
 * The merged block list, in order.
 *
 * The menus own the order of what they show: the source as they write it, then the present blocks in the
 * order the form lists them — so a moved block moves with its own keys and a removed one is gone. A saved
 * block the builder does not show (a shape block, a cards block) is kept as it is, where it sat relative
 * to the saved block before it.
 */
function orderBlocks(entries, savedBlocks, claimed) {
  const kept = [];
  savedBlocks.forEach((block, index) => {
    if (!isPlainObject(block) || claimed.has(index)) return;
    if (!MANAGED_TYPES.includes(block.type)) kept.push(index);
  });
  const blocks = [];
  let cursor = 0;
  for (const entry of entries) {
    if (Number.isInteger(entry.savedIndex)) {
      while (cursor < kept.length && kept[cursor] < entry.savedIndex) {
        blocks.push(deepCopy(savedBlocks[kept[cursor]]));
        cursor += 1;
      }
    }
    blocks.push(entry.block);
  }
  while (cursor < kept.length) {
    blocks.push(deepCopy(savedBlocks[kept[cursor]]));
    cursor += 1;
  }
  return blocks;
}

/** Give every block an id: a merged block keeps the saved block's own, a new one takes the next `b<n>`. */
function assignIds(blocks, savedBlocks) {
  const used = new Set();
  for (const block of [...savedBlocks, ...blocks]) {
    if (isPlainObject(block) && typeof block.id === "string" && block.id) used.add(block.id);
  }
  let next = 1;
  for (const block of blocks) {
    if (typeof block.id === "string" && block.id) continue;
    while (used.has(`b${next}`)) next += 1;
    block.id = `b${next}`;
    used.add(block.id);
  }
  return blocks;
}

/**
 * Build the recipe one builder state makes.
 *
 * A NEW block is the menu choices alone. An EDITED one — a block whose form field names a saved block of
 * this dashboard's own recipe — starts from that block's own object and has only the fields the menus
 * edit written over it (`mergeSavedBlock`), so everything the menus do not show is kept byte for byte.
 * The form's identity is only ever used to PICK a saved block: an index outside this dashboard's recipe,
 * a repeated one or one of another type is ignored (`savedBlockFor`).
 *
 * A chart is built through `chartSpec` (the one mapper the case-study converter and the chart block
 * share), so what a menu edit writes is a spec the reports `chart` block takes. A chart whose axes the
 * menus could not fill is written as an empty spec — a save the reports door will refuse with its own
 * sentence rather than a chart silently dropped by the builder.
 *
 * THE CHART CAP is the dashboard's own: `chartLimit` is `DASHBOARD_SPECS_PER_VERSION` from
 * `servers/gateway/reports/delivery-mode.js` (the code that holds the 40, passed in by the caller so this
 * stays a pure function). One chart or map over it is `{ok: false, error: "limit_charts"}` and nothing is
 * written.
 *
 * @param {object} state the builder's choices, plus `savedBlocks` (the recipe the report holds) and the
 *   `saved` identity each block carries
 * @param {{chartLimit: number}} options `chartLimit` is required
 * @returns {{ok: true, recipe: object}|{ok: false, error: string}}
 */
export function buildDashboardRecipe(state, options = {}) {
  requireApp(); // the chart mapper and the block types come from the app's own modules
  const chartLimit = Number(options.chartLimit);
  if (!Number.isInteger(chartLimit) || chartLimit <= 0) {
    throw new TypeError("buildDashboardRecipe: chartLimit must be the dashboard chart cap");
  }
  const placed = Array.isArray(state?.blocks) ? state.blocks.filter(isPlainObject) : [];
  const counted = placed.filter((block) => block.kind === "chart" || block.kind === "map");
  if (counted.length > chartLimit) return { ok: false, error: "limit_charts" };

  const savedBlocks = savedBlocksOf(state);
  const claimed = new Set();
  const entries = [];

  const source = sourceBlock(state || {});
  if (source) {
    const saved = savedBlockFor(state, state?.sourceSaved, source.type, claimed);
    entries.push({
      block: saved
        ? mergeSavedBlock(saved, source.type, source.settings)
        : { type: source.type, settings: source.settings },
      savedIndex: saved ? state.sourceSaved : null,
    });
  } else {
    // The menus built no source (a statement they cannot rebuild, or a form that names none): the
    // dashboard's own source block is kept exactly as it is, never dropped by an edit.
    const saved = savedBlockFor(state, state?.sourceSaved, SOURCE_TYPES, claimed);
    if (saved) entries.push({ block: deepCopy(saved), savedIndex: state.sourceSaved });
  }

  for (const placedBlock of placed) {
    const made = menuPresentBlock(placedBlock);
    const index = Number.isInteger(placedBlock.saved) ? placedBlock.saved : null;
    const saved = savedBlockFor(state, index, made.type, claimed);
    if (!saved && !made.usable) continue;
    entries.push({
      block: saved
        ? mergeSavedBlock(saved, made.type, made.settings, made.chartType)
        : { type: made.type, settings: made.settings },
      savedIndex: saved ? index : null,
    });
  }

  const blocks = orderBlocks(entries, savedBlocks, claimed);
  return { ok: true, recipe: { blocks: assignIds(blocks, savedBlocks) } };
}

/* ------------------------------------------------------------------ the query failures */

/**
 * Which approved sentence one engine failure is. The engine reports a failure only as a message, so the
 * message is classified here and never returned: a refusal (`Only read-only queries …`, `Only one statement
 * per query.`, SQLite's own `would change the database`) is `data.refused`, the wall-clock cap is
 * `data.timeout`, and everything else — a syntax error, an unknown table, a busy worker — is `data.failed`.
 *
 * @param {*} err
 * @returns {"data.refused"|"data.timeout"|"data.failed"}
 */
export function queryFailureKey(err) {
  const message = err && typeof err.message === "string" ? err.message : "";
  if (/timed out|timeout/i.test(message)) return "data.timeout";
  if (/only read-only queries|only one statement|would change the database|query_only|pragma/i.test(message)) {
    return "data.refused";
  }
  return "data.failed";
}

/* ----------------------------------------------------------------------- reading the data */

/** The dataset rows the Data tab and the builder both read: this instance's sqlite backends. */
async function readDatasets(db) {
  try {
    const { rows } = await db.execute({
      sql: `SELECT db.id, db.name, db.project_id, p.name AS project_name, p.slug AS project_slug,
                   db.connection_ref
              FROM data_backends db
              LEFT JOIN project_spaces p ON db.project_id = p.id AND p.archived_at IS NULL
             WHERE db.backend_type = 'sqlite'
             ORDER BY db.name`,
      args: [],
    });
    return rows;
  } catch {
    return [];
  }
}

/** The file a dataset row names, or "". */
function datasetPath(row) {
  try {
    const ref = JSON.parse(text(row && row.connection_ref) || "{}");
    return typeof ref.path === "string" ? ref.path : "";
  } catch {
    return "";
  }
}

/** The file NAME a dataset row names: the `dataset` block's own setting, never a path. */
function datasetFileName(row) {
  const path = datasetPath(row);
  return path ? path.split("/").pop() : "";
}

/**
 * The file an OWNER's dashboard may read from a dataset row, or "" — the owner's rule, unchanged (the
 * shared datasets/ folder or a project's databases/ folder). Every read of a stored `connection_ref`
 * inside this panel goes through here, so none of them skips the decision.
 */
function ownerDatasetPath(engine, row) {
  try {
    return engine.datasetPathForBackend(row, { owner: true });
  } catch {
    return "";
  }
}

/** The live projects a dashboard may belong to. */
async function readProjects(db) {
  try {
    const { rows } = await db.execute({
      sql: `SELECT id, slug, name FROM project_spaces
             WHERE archived_at IS NULL AND (status IS NULL OR status <> 'archived')
             ORDER BY name`,
      args: [],
    });
    return rows;
  } catch {
    return [];
  }
}

/** The bundle's own query engine (`query-engine.js`, installed copy first). */
async function loadQueryEngine(appRoot) {
  const { homedir: home } = await import("node:os");
  const installed = join(process.env.CROW_HOME || join(home(), ".crow"), "bundles", "data-dashboard", "server");
  const repo = join(appRoot, "bundles", "data-dashboard", "server");
  const dir = existsSync(join(installed, "query-engine.js")) ? installed : repo;
  return import(pathToFileURL(join(dir, "query-engine.js")).href);
}

/**
 * One dataset's schema, as the tabs show it: its tables (name, row count, columns). A schema that cannot
 * be read is `null` and the caller shows the approved `data.failed` sentence — never the engine's text.
 */
async function readSchema(engine, path) {
  if (!path) return null;
  try {
    const schema = await engine.getSchema(path);
    return Array.isArray(schema?.tables) ? schema.tables : [];
  } catch {
    return null;
  }
}

/* -------------------------------------------------------------------------- the tab strip */

/** The three tab links. A link, not a form: switching a tab writes nothing. */
function tabStrip(R, active) {
  const links = TAB_IDS.map((id) => {
    const current = id === active;
    return `<a class="dd-tab${current ? " dd-tab--active" : ""}" href="${ROUTE}?tab=${id}"`
      + `${current ? ' aria-current="page"' : ""}>${R.escapeHtml(R.tr(`tab.${id}`))}</a>`;
  }).join("");
  return `<nav class="dd-tabs" aria-label="data-dashboard">${links}</nav>`;
}

/** One empty answer, in its approved words. */
function emptyAnswer(R, key) {
  return `<div class="empty-state"><p>${R.escapeHtml(R.tr(key))}</p></div>`;
}

/* ---------------------------------------------------------------------- the Data tab */

/**
 * The Data tab's data: the dataset rows, the chosen one, its tables (with row counts) and — when the SQL
 * box carries a statement — the engine's answer or the approved failure sentence.
 *
 * @param {object} db
 * @param {object} engine the bundle's query engine
 * @param {object} query the request's query string
 * @returns {Promise<object>} the model `renderDataTab` draws
 */
async function loadDataTab(db, engine, query) {
  const datasets = await readDatasets(db);
  const requested = Number(query.dataset ?? query.backend_id);
  const selected = datasets.find((row) => Number(row.id) === requested) ?? datasets[0] ?? null;
  const model = {
    datasets,
    selected,
    tables: null,
    sql: text(query.q),
    showSql: text(query.show_sql) === "1",
    result: null,
    errorKey: "",
  };
  if (!selected) return model;
  // This panel renders inside the OWNER's dashboard, so the stored `connection_ref` is read with the
  // owner's rule — unchanged (the shared datasets/ folder or a project's databases/ folder). The
  // decision is stated here so no reader of a backend row skips it, and a row whose path cannot be
  // read is `data.failed` exactly as an unreadable file already was.
  let path;
  try {
    path = engine.datasetPathForBackend(selected, { owner: true });
  } catch {
    path = "";
  }
  model.tables = await readSchema(engine, path);
  if (model.sql.trim() && model.tables !== null) {
    try {
      model.result = await engine.executeReadQuery(path, model.sql, RESULT_ROW_CAP);
    } catch (err) {
      model.errorKey = queryFailureKey(err);
    }
  } else if (model.sql.trim() && model.tables === null) {
    // No readable schema means no readable file: the query cannot run either.
    model.errorKey = "data.failed";
  }
  return model;
}

/** One result cell: the value as text, escaped, bounded so one huge cell cannot push the page sideways. */
function resultCell(R, value) {
  const shown = value == null ? "" : text(value);
  return R.escapeHtml(shown.length > 200 ? `${shown.slice(0, 197)}...` : shown);
}

/**
 * The Data tab.
 *
 * @param {object} model `loadDataTab`'s answer
 * @param {object} R the render context
 * @returns {string}
 */
function renderDataTab(model, R) {
  const { escapeHtml: esc } = R;
  if (!model.datasets.length) return emptyAnswer(R, "data.none");

  const options = model.datasets.map((row) => {
    const label = row.project_name ? `${text(row.name)} (${text(row.project_name)})` : text(row.name);
    const selected = Number(row.id) === Number(model.selected?.id) ? " selected" : "";
    return `<option value="${esc(text(row.id))}"${selected}>${esc(label)}</option>`;
  }).join("");
  const selectedId = esc(text(model.selected?.id));
  const picker = `<form method="GET" action="${ROUTE}" class="dd-row">
      <input type="hidden" name="tab" value="data">
      <label class="dd-label" for="dd-dataset">${esc(R.tr("data.pick"))}</label>
      <select class="dd-input" id="dd-dataset" name="dataset" onchange="this.form.submit()">${options}</select>
    </form>`;

  const tableRows = (model.tables || []).map((table) => {
    const name = text(table.name);
    const href = `${ROUTE}?tab=data&dataset=${encodeURIComponent(text(model.selected.id))}`
      + `&show_sql=1&q=${encodeURIComponent(`SELECT * FROM "${name.replace(/"/g, '""')}" LIMIT 100`)}`;
    return [`<a href="${esc(href)}">${esc(name)}</a>`, esc(R.tr("data.rows", { n: Number(table.rowCount) || 0 }))];
  });
  const tables = model.tables === null
    ? `<p class="dd-note">${esc(R.tr("data.failed"))}</p>`
    : `<h3 class="dd-heading">${esc(R.tr("data.tables"))}</h3>`
      + R.dataTable([R.tr("new.table"), ""], tableRows, { stack: true });

  const sqlToggle = `<a class="btn btn-secondary btn-sm" href="${ROUTE}?tab=data&dataset=${selectedId}`
    + `${model.showSql ? "" : "&show_sql=1"}">${esc(R.tr("data.show_sql"))}</a>`;
  const sqlBox = model.showSql
    ? `<form method="GET" action="${ROUTE}" class="dd-row">
        <input type="hidden" name="tab" value="data">
        <input type="hidden" name="dataset" value="${selectedId}">
        <input type="hidden" name="show_sql" value="1">
        <label class="dd-label" for="dd-sql">${esc(R.tr("data.query"))}</label>
        <textarea class="dd-input dd-sql" id="dd-sql" name="q" rows="5" spellcheck="false">${esc(model.sql)}</textarea>
        <button class="btn btn-primary btn-sm" type="submit">${esc(R.tr("data.run"))}</button>
      </form>`
    : "";

  let result = "";
  if (model.errorKey) {
    result = `<p class="dd-note">${esc(R.tr(model.errorKey))}</p>`;
  } else if (model.result) {
    const columns = Array.isArray(model.result.columns) ? model.result.columns.map(text) : [];
    const rows = (Array.isArray(model.result.rows) ? model.result.rows : []).map(
      (row) => columns.map((column) => resultCell(R, row ? row[column] : "")),
    );
    result = R.dataTable(columns, rows)
      + (model.result.truncated === true ? `<p class="dd-note">${esc(R.tr("data.result_cap", { n: RESULT_ROW_CAP }))}</p>` : "");
  }

  return `<div class="card dd-card">${picker}</div>
    <div class="card dd-card">${tables}</div>
    <div class="card dd-card">${sqlToggle}${sqlBox}${result}</div>`;
}

/* ---------------------------------------------------------------------- the New tab */

/** The block a fresh "Add …" button places, with the first usable column names where there are any. */
function newBlock(kind, columns) {
  const first = columns[0] ?? "";
  const second = columns[1] ?? first;
  if (kind === "chart") {
    return { kind: "chart", chartType: "bar", x: first, y: second ? [second] : [], series: "" };
  }
  if (kind === "table") return { kind: "table", columns: columns.slice(0, 12) };
  if (kind === "map") return { kind: "map", boundarySet: "", joinKey: first, valueField: second };
  return { kind: "text", heading: "", content: "" };
}

/** The report a recipe's blocks came from, as the builder's state: source settings and present blocks. */
function stateFromRecipe(recipe) {
  const state = {
    source: "dataset", database: "", sqlOverride: "", path: "", url: "", accountId: "", folder: "",
    sinceDays: 7, table: "", columns: [], filters: [], sortField: "", sortDir: "asc", limit: 500,
    // The index of the block the source was read from, so a save can merge into that same block.
    sourceSaved: -1,
    blocks: [],
  };
  const blocks = isPlainObject(recipe) && Array.isArray(recipe.blocks) ? recipe.blocks : [];
  blocks.forEach((block, index) => {
    if (!isPlainObject(block)) return;
    const settings = isPlainObject(block.settings) ? block.settings : {};
    if (block.type === "dataset") {
      state.source = "dataset";
      state.database = text(settings.database);
      state.sqlOverride = text(settings.sql);
      state.sourceSaved = index;
      return;
    }
    if (block.type === "workspace_file") {
      state.source = "workspace";
      state.path = text(settings.path);
      state.sourceSaved = index;
      return;
    }
    if (block.type === "http_csv" || block.type === "http_json" || block.type === "rss") {
      state.source = block.type;
      state.url = text(settings.url);
      state.sourceSaved = index;
      return;
    }
    if (block.type === "mail_alerts") {
      state.source = "mail";
      state.accountId = text(settings.accountId);
      state.folder = text(settings.folder || settings.label);
      state.sinceDays = Number(settings.sinceDays) || 7;
      state.sourceSaved = index;
      return;
    }
    // A present block carries its own saved index through the form, so a save merges into THAT block.
    if (block.type === "chart") {
      state.blocks.push({ ...chartStateOf(settings.spec), saved: index });
      return;
    }
    if (block.type === "table") {
      state.blocks.push({ kind: "table", columns: many(settings.columns), saved: index });
      return;
    }
    if (block.type === "choropleth") {
      state.blocks.push({
        kind: "map",
        boundarySet: text(settings.boundarySet),
        joinKey: text(settings.joinKey),
        valueField: text(settings.valueField),
        saved: index,
      });
      return;
    }
    if (block.type === "text") {
      state.blocks.push({
        kind: "text",
        heading: text(settings.heading),
        // `text` is the legacy key the block still reads; the body the owner must see is whichever it has.
        content: text(settings.content ?? settings.text),
        saved: index,
      });
    }
  });
  return state;
}

/** One chart block's builder state, from the spec it was written as. */
function chartStateOf(spec) {
  const encoding = isPlainObject(spec) && isPlainObject(spec.encoding) ? spec.encoding : {};
  const type = isPlainObject(spec) && isPlainObject(spec.mark) && text(spec.mark.type) === "arc"
    ? "pie"
    : (isPlainObject(spec) && isPlainObject(spec.mark) ? text(spec.mark.type) : "bar");
  const fold = isPlainObject(spec) && Array.isArray(spec.transform)
    ? spec.transform.find((step) => isPlainObject(step) && Array.isArray(step.fold))
    : null;
  const xField = isPlainObject(encoding.x) ? text(encoding.x.field) : "";
  const yFields = fold
    ? fold.fold.map(text)
    : (isPlainObject(encoding.y) ? [text(encoding.y.field)] : []);
  const seriesField = isPlainObject(encoding.color) ? text(encoding.color.field) : "";
  const chartType = type === "point" ? "scatter" : (type === "bar" && fold ? "grouped_bar" : type);
  return {
    kind: "chart",
    chartType: CHART_TYPES.some((entry) => entry.id === chartType) ? chartType : "bar",
    x: unescapeField(xField),
    y: yFields.filter(Boolean).map(unescapeField),
    series: seriesField && seriesField !== "key" ? unescapeField(seriesField) : "",
  };
}

/** The builder state one request's POST body carries, over the state the page was rendered from. */
function stateFromBody(body, base) {
  const read = (name) => (Object.hasOwn(body, name) ? body[name] : undefined);
  const state = {
    dashboardId: one(read("dashboard")) || base.dashboardId || "",
    project: one(read("project")) || base.project,
    title: read("title") === undefined ? base.title : one(read("title")),
    source: one(read("source")) || base.source,
    // The saved block each part of the form stands on. It is an IDENTITY only: `buildDashboardRecipe`
    // checks it against this dashboard's own recipe before it picks a block with it.
    sourceSaved: read("source_saved") === undefined ? base.sourceSaved : savedIndexOf(read("source_saved")),
    dataset: read("dataset") === undefined ? base.dataset : one(read("dataset")),
    database: read("database") === undefined ? base.database : one(read("database")),
    sqlOverride: base.sqlOverride,
    table: read("table") === undefined ? base.table : one(read("table")),
    columns: read("columns") === undefined ? base.columns : many(read("columns")),
    filters: [],
    sortField: read("sort_field") === undefined ? base.sortField : one(read("sort_field")),
    sortDir: one(read("sort_dir")) || base.sortDir,
    limit: read("limit") === undefined ? base.limit : Number(one(read("limit"))),
    showSql: String(one(read("show_sql"))) === "1",
    path: read("path") === undefined ? base.path : one(read("path")),
    url: read("url") === undefined ? base.url : one(read("url")),
    accountId: read("account_id") === undefined ? base.accountId : one(read("account_id")),
    folder: read("folder") === undefined ? base.folder : one(read("folder")),
    sinceDays: read("since_days") === undefined ? base.sinceDays : Number(one(read("since_days"))),
    blocks: [],
  };
  if (!Number.isInteger(state.limit) || state.limit < 1) state.limit = base.limit;
  if (!Number.isInteger(state.sinceDays) || state.sinceDays < 1 || state.sinceDays > 60) {
    state.sinceDays = base.sinceDays;
  }
  // The filters: `f0.field`, `f0.op`, `f0.value`, in index order.
  for (let index = 0; Object.hasOwn(body, `f${index}.field`) || Object.hasOwn(body, `f${index}.op`); index += 1) {
    state.filters.push({
      field: one(read(`f${index}.field`)),
      op: one(read(`f${index}.op`)) || "eq",
      value: one(read(`f${index}.value`)),
    });
  }
  // The blocks: `b0.kind` and that block's own fields, in index order, each with the identity of the
  // saved block it was rendered from (`b0.saved`, empty for a block this edit placed).
  for (let index = 0; Object.hasOwn(body, `b${index}.kind`); index += 1) {
    const kind = one(read(`b${index}.kind`));
    if (!PRESENT_KINDS.includes(kind)) continue;
    const saved = savedIndexOf(read(`b${index}.saved`));
    if (kind === "chart") {
      state.blocks.push({
        kind,
        chartType: one(read(`b${index}.chart_type`)) || "bar",
        x: one(read(`b${index}.x`)),
        y: many(read(`b${index}.y`)),
        series: one(read(`b${index}.series`)),
        saved,
      });
      continue;
    }
    if (kind === "table") {
      state.blocks.push({ kind, columns: many(read(`b${index}.columns`)), saved });
      continue;
    }
    if (kind === "map") {
      state.blocks.push({
        kind,
        boundarySet: one(read(`b${index}.boundary_set`)),
        joinKey: one(read(`b${index}.join_key`)),
        valueField: one(read(`b${index}.value_field`)),
        saved,
      });
      continue;
    }
    state.blocks.push({
      kind: "text",
      heading: one(read(`b${index}.heading`)),
      content: one(read(`b${index}.content`)),
      saved,
    });
  }
  return state;
}

/** A column menu (or, when the source has no schema, a free-text field) for one block's setting. */
function columnField(R, { label, name, value, columns, multiple = false, required = false }) {
  const esc = R.escapeHtml;
  if (columns.length) {
    const options = columns.map((column) => (
      `<option value="${esc(column)}"${many(value).includes(column) ? " selected" : ""}>${esc(column)}</option>`
    )).join("");
    return `<label class="dd-label" for="dd-${esc(name)}">${esc(label)}</label>
      <select class="dd-input" id="dd-${esc(name)}" name="${esc(name)}"${multiple ? " multiple" : ""}${required ? " required" : ""}>${options}</select>`;
  }
  return `<label class="dd-label" for="dd-${esc(name)}">${esc(label)}</label>
    <input class="dd-input" id="dd-${esc(name)}" type="text" name="${esc(name)}" value="${esc(one(value))}"${required ? " required" : ""}>`;
}

/** One block's own fields. */
function blockFields(R, block, index, model) {
  const esc = R.escapeHtml;
  const columns = model.columns;
  const name = (field) => `b${index}.${field}`;
  const actions = `<div class="dd-row dd-actions">
      <button class="btn btn-secondary btn-sm" type="submit" formnovalidate name="action" value="move_up:${index}"${index === 0 ? " disabled" : ""}>${esc(R.tr("new.move_up"))}</button>
      <button class="btn btn-secondary btn-sm" type="submit" formnovalidate name="action" value="move_down:${index}"${index === model.blocks.length - 1 ? " disabled" : ""}>${esc(R.tr("new.move_down"))}</button>
      <button class="btn btn-danger btn-sm" type="submit" formnovalidate name="action" value="remove:${index}">${esc(R.tr("new.remove"))}</button>
    </div>`;
  let fields = "";
  if (block.kind === "chart") {
    const typeOptions = CHART_TYPES.map((entry) => (
      `<option value="${entry.id}"${entry.id === block.chartType ? " selected" : ""}>${esc(R.tr(entry.labelKey))}</option>`
    )).join("");
    fields = `<div class="dd-row">
        <label class="dd-label" for="dd-${name("chart_type")}">${esc(R.tr("new.chart_type"))}</label>
        <select class="dd-input" id="dd-${name("chart_type")}" name="${name("chart_type")}">${typeOptions}</select>
      </div>
      <div class="dd-row">${columnField(R, { label: R.tr("new.x"), name: name("x"), value: block.x, columns, required: true })}</div>
      <div class="dd-row">${columnField(R, {
        label: R.tr("new.y"), name: name("y"), value: block.y, columns, multiple: true, required: true,
      })}</div>
      <div class="dd-row">${columnField(R, { label: R.tr("new.series"), name: name("series"), value: block.series, columns })}</div>`;
  } else if (block.kind === "table") {
    fields = `<div class="dd-row">${columnField(R, {
      label: R.tr("new.columns"), name: name("columns"), value: block.columns, columns, multiple: true,
    })}</div>`;
  } else if (block.kind === "map") {
    fields = `<div class="dd-row">
        <label class="dd-label" for="dd-${name("boundary_set")}">${esc(R.tr("map.boundary_set"))}</label>
        <input class="dd-input" id="dd-${name("boundary_set")}" type="text" name="${name("boundary_set")}" value="${esc(block.boundarySet)}">
      </div>
      <div class="dd-row">${columnField(R, {
        label: R.tr("map.join_key"), name: name("join_key"), value: block.joinKey, columns,
      })}</div>
      <div class="dd-row">${columnField(R, {
        label: R.tr("map.value_field"), name: name("value_field"), value: block.valueField, columns,
      })}</div>`;
  } else {
    fields = `<div class="dd-row">
        <label class="dd-label" for="dd-${name("heading")}">${esc(R.tr("text.heading"))}</label>
        <input class="dd-input" id="dd-${name("heading")}" type="text" name="${name("heading")}" value="${esc(block.heading)}">
      </div>
      <div class="dd-row">
        <label class="dd-label" for="dd-${name("content")}">${esc(R.tr("text.content"))}</label>
        <textarea class="dd-input" id="dd-${name("content")}" name="${name("content")}" rows="3">${esc(block.content)}</textarea>
      </div>`;
  }
  return `<div class="card dd-card dd-block" data-dd-block="${index}">
      <input type="hidden" name="${name("kind")}" value="${esc(block.kind)}">
      <input type="hidden" name="${name("saved")}" value="${esc(text(block.saved ?? ""))}">
      ${fields}${actions}
    </div>`;
}

/**
 * The New tab: name, project, source, the dataset query menus (behind `data.show_sql` for the statement),
 * the block list, the preview and Save. Its Save button posts this same form; the panel builds the recipe
 * and renders the pending-save carrier the client script turns into the owner's three API calls.
 *
 * The form carries the identity of every block it drew from the saved recipe (`b0.saved`, `source_saved`),
 * so a save merges into those same blocks instead of rebuilding them from the menus, and its action names
 * the dashboard it edits, so the page — not a posted field — decides which dashboard is being edited.
 */
function renderNewTab(model, R) {
  const esc = R.escapeHtml;
  const action = `${ROUTE}?tab=new${model.dashboardId ? `&dashboard=${encodeURIComponent(model.dashboardId)}` : ""}`;

  const projectOptions = model.projects.map((row) => (
    `<option value="${esc(text(row.id))}"${Number(row.id) === Number(model.project) ? " selected" : ""}>${esc(text(row.name))}</option>`
  )).join("");
  const sourceOptions = SOURCE_KINDS.map((entry) => (
    `<option value="${entry.id}"${entry.id === model.source ? " selected" : ""}>${esc(R.tr(entry.labelKey))}</option>`
  )).join("");

  let sourceFields = "";
  let sqlView = "";
  if (model.source === "dataset") {
    // The dataset menu: this project's datasets, plus — when the recipe's own file matches none of them —
    // one option naming that file, so an edit never repoints a source by being saved.
    const datasetOptions = model.datasets.map((row) => (
      `<option value="${esc(text(row.id))}"${Number(row.id) === Number(model.dataset) ? " selected" : ""}>${esc(text(row.name))}</option>`
    )).join("") + (model.preservedFile
      ? `<option value="" selected>${esc(model.preservedFile)}</option>`
      : "");
    const tableOptions = model.tables.map((table) => (
      `<option value="${esc(text(table.name))}"${text(table.name) === model.table ? " selected" : ""}>${esc(text(table.name))}</option>`
    )).join("");
    const columnChecks = model.columns.map((column) => (
      `<label class="dd-check"><input type="checkbox" name="columns" value="${esc(column)}"${model.selectedColumns.includes(column) ? " checked" : ""}> ${esc(column)}</label>`
    )).join("");
    const filterRows = model.filters.map((filter, index) => `<div class="dd-row dd-filter">
        <input class="dd-input" type="text" name="f${index}.field" value="${esc(filter.field)}" aria-label="${esc(R.tr("filter.field"))}">
        <select class="dd-input" name="f${index}.op" aria-label="op">${FILTER_OPS.map((op) => (
    `<option value="${op}"${op === filter.op ? " selected" : ""}>${esc(R.tr(FILTER_OP_KEYS[op]))}</option>`
  )).join("")}</select>
        <input class="dd-input" type="text" name="f${index}.value" value="${esc(filter.value)}" aria-label="${esc(R.tr("filter.value"))}">
      </div>`).join("");
    const sortOptions = model.columns.map((column) => (
      `<option value="${esc(column)}"${column === model.sortField ? " selected" : ""}>${esc(column)}</option>`
    )).join("");
    sourceFields = `<div class="dd-row">
        <label class="dd-label" for="dd-build-dataset">${esc(R.tr("data.pick"))}</label>
        <select class="dd-input" id="dd-build-dataset" name="dataset" onchange="this.form.submit()"><option value=""></option>${datasetOptions}</select>
      </div>
      <div class="dd-row">
        <label class="dd-label" for="dd-build-table">${esc(R.tr("new.table"))}</label>
        <select class="dd-input" id="dd-build-table" name="table" onchange="this.form.submit()">
          <option value=""></option>${tableOptions}
        </select>
      </div>
      <div class="dd-row">
        <span class="dd-label">${esc(R.tr("new.columns"))}</span>
        <div class="dd-checks">${columnChecks}</div>
      </div>
      ${filterRows}
      <div class="dd-row">
        <button class="btn btn-secondary btn-sm" type="submit" formnovalidate name="action" value="add_filter">${esc(R.tr("new.filter_add"))}</button>
      </div>
      <div class="dd-row">
        <label class="dd-label" for="dd-build-sort">${esc(R.tr("new.sort"))}</label>
        <select class="dd-input" id="dd-build-sort" name="sort_field"><option value=""></option>${sortOptions}</select>
        <select class="dd-input" name="sort_dir" aria-label="${esc(R.tr("new.sort"))}">
          <option value="asc"${model.sortDir === "desc" ? "" : " selected"}>${esc(R.tr("sort.asc"))}</option>
          <option value="desc"${model.sortDir === "desc" ? " selected" : ""}>${esc(R.tr("sort.desc"))}</option>
        </select>
      </div>
      <div class="dd-row">
        <label class="dd-label" for="dd-build-limit">${esc(R.tr("new.limit", { n: model.limit }))}</label>
        <input class="dd-input" id="dd-build-limit" type="number" name="limit" min="1" max="${MAX_STATEMENT_ROWS}" value="${esc(model.limit)}">
      </div>
      <div class="dd-row">
        <label class="dd-check"><input type="checkbox" name="show_sql" value="1"${model.showSql ? " checked" : ""} onchange="this.form.submit()"> ${esc(R.tr("new.show_sql"))}</label>
      </div>`;
    if (model.showSql) {
      sqlView = `<pre class="dd-sql">${esc(model.statement)}</pre>`;
    }
  } else if (model.source === "mail") {
    sourceFields = `<div class="dd-row">
        <label class="dd-label" for="dd-build-account">${esc(R.tr("src.account"))}</label>
        <input class="dd-input" id="dd-build-account" type="text" name="account_id" value="${esc(model.accountId)}">
      </div>
      <div class="dd-row">
        <label class="dd-label" for="dd-build-folder">${esc(R.tr("src.folder"))}</label>
        <input class="dd-input" id="dd-build-folder" type="text" name="folder" value="${esc(model.folder)}">
      </div>
      <div class="dd-row">
        <label class="dd-label" for="dd-build-days">${esc(R.tr("src.since_days"))}</label>
        <input class="dd-input" id="dd-build-days" type="number" name="since_days" min="1" max="60" value="${esc(model.sinceDays)}">
      </div>`;
  } else if (model.source === "workspace") {
    sourceFields = `<div class="dd-row">
        <label class="dd-label" for="dd-build-path">${esc(R.tr("src.path"))}</label>
        <input class="dd-input" id="dd-build-path" type="text" name="path" value="${esc(model.path)}">
      </div>`;
  } else {
    sourceFields = `<div class="dd-row">
        <label class="dd-label" for="dd-build-url">${esc(R.tr("src.url"))}</label>
        <input class="dd-input" id="dd-build-url" type="text" name="url" value="${esc(model.url)}">
      </div>`;
  }

  const blocks = model.blocks.map((block, index) => blockFields(R, block, index, model)).join("");
  const notice = model.notice ? `<p class="dd-note">${esc(model.notice)}</p>` : "";
  // NOTHING OF THE RECIPE IS DRAWN: a Preview hands the page a carrier exactly as Save does, and the client
  // opens the dashboard's own run view once the preview has run (see the client script below).
  const carrier = model.pendingSave || model.pendingPreview
    ? `<div ${model.pendingPreview ? "data-dd-open" : "data-dd-save"}
            data-dd-project="${esc(text(model.project))}"
            data-dd-report="${esc(model.dashboardId)}"
            data-dd-title="${esc(model.title)}"
            data-dd-rename="${model.rename ? "1" : ""}"
            data-dd-slug="${esc(model.projectSlug)}"
            data-dd-waiting="${esc(R.tr("mine.waiting"))}"
            data-dd-recipe="${esc(JSON.stringify(model.recipe))}"></div>
       <p class="dd-note" data-dd-status></p>`
    : "";

  return `<form method="POST" action="${esc(action)}" class="dd-builder" data-turbo="false">
      <input type="hidden" name="dashboard" value="${esc(model.dashboardId)}">
      <input type="hidden" name="database" value="${esc(model.database)}">
      <input type="hidden" name="source_saved" value="${esc(text(model.sourceSaved ?? ""))}">
      <div class="dd-row">
        <label class="dd-label" for="dd-build-title">${esc(R.tr("new.title"))}</label>
        <input class="dd-input" id="dd-build-title" type="text" name="title" value="${esc(model.title)}" required>
      </div>
      <div class="dd-row">
        <label class="dd-label" for="dd-build-project">${esc(R.tr("new.project"))}</label>
        <select class="dd-input" id="dd-build-project" name="project" onchange="this.form.submit()">${projectOptions}</select>
      </div>
      <div class="dd-row">
        <label class="dd-label" for="dd-build-source">${esc(R.tr("new.source"))}</label>
        <select class="dd-input" id="dd-build-source" name="source" onchange="this.form.submit()">${sourceOptions}</select>
      </div>
      ${sourceFields}
      ${sqlView}
      ${notice}
      <div class="card dd-card">
        <div class="dd-row dd-actions">
          <button class="btn btn-secondary btn-sm" type="submit" formnovalidate name="action" value="add_chart">${esc(R.tr("new.add_chart"))}</button>
          <button class="btn btn-secondary btn-sm" type="submit" formnovalidate name="action" value="add_table">${esc(R.tr("new.add_table"))}</button>
          <button class="btn btn-secondary btn-sm" type="submit" formnovalidate name="action" value="add_map">${esc(R.tr("new.add_map"))}</button>
          <button class="btn btn-secondary btn-sm" type="submit" formnovalidate name="action" value="add_text">${esc(R.tr("new.add_text"))}</button>
        </div>
        ${blocks}
      </div>
      <div class="dd-row dd-actions">
        <button class="btn btn-secondary btn-sm" type="submit" formnovalidate name="action" value="preview">${esc(R.tr("new.preview"))}</button>
        <button class="btn btn-primary btn-sm" type="submit" name="action" value="save">${esc(R.tr("new.save"))}</button>
      </div>
      ${carrier}
    </form>`;
}

/**
 * The New tab's data: the projects, the chosen project's datasets, the chosen dataset's schema, and the
 * builder state (from a POST body, or from an existing dashboard's recipe when the page was opened with
 * `?dashboard=<id>`). The recipe is built here, on the server, once per render, so the carrier the client
 * saves is the recipe the reports door validates.
 *
 * @param {object} db
 * @param {object} app the loaded app modules
 * @param {object} engine the bundle's query engine
 * @param {object} query the request's query string
 * @param {object|null} body the POST body, when this render follows one
 * @returns {Promise<object>} the model `renderNewTab` draws
 */
async function loadNewTab(db, app, engine, query, body) {
  const projects = await readProjects(db);
  const requestBody = isPlainObject(body) ? body : {};
  const posting = Object.keys(requestBody).length > 0;
  // The dashboard this page is about: the one the URL named (an Edit link, and the form's own action),
  // else the one the posted form carries. A report of another instance, or one that is not a dashboard,
  // is ignored entirely.
  const editingId = posting
    ? (text(query.dashboard) || one(requestBody.dashboard))
    : text(query.dashboard);
  const report = editingId ? await app.getReport(db, editingId) : null;
  const usable = report && text(report.delivery_mode) === app.dashboardMode ? report : null;
  const recipe = usable ? safeParse(text(usable.recipe_json)) : null;
  // The recipe's own blocks, read from the report on EVERY render (a POST included): a save merges into
  // these, and a block identity in the form can only ever pick one of them.
  const savedBlocks = isPlainObject(recipe) && Array.isArray(recipe.blocks) ? recipe.blocks : [];
  // The recipe seeds the state on the FIRST render of an edit; a POST body carries the state itself.
  const fromRecipe = !posting && recipe ? stateFromRecipe(recipe) : null;

  const baseState = {
    dashboardId: usable ? text(usable.id) : "",
    title: usable ? text(usable.title) : "",
    project: usable ? text(usable.project_id) : (projects[0] ? text(projects[0].id) : ""),
    source: fromRecipe ? fromRecipe.source : "dataset",
    sourceSaved: fromRecipe ? fromRecipe.sourceSaved : -1,
    dataset: "",
    database: fromRecipe ? fromRecipe.database : "",
    sqlOverride: fromRecipe ? fromRecipe.sqlOverride : "",
    table: fromRecipe ? fromRecipe.table : "",
    columns: fromRecipe ? fromRecipe.columns : [],
    filters: [],
    sortField: "",
    sortDir: "asc",
    limit: 500,
    showSql: false,
    path: fromRecipe ? fromRecipe.path : "",
    url: fromRecipe ? fromRecipe.url : "",
    accountId: fromRecipe ? fromRecipe.accountId : "",
    folder: fromRecipe ? fromRecipe.folder : "",
    sinceDays: fromRecipe ? fromRecipe.sinceDays : 7,
    blocks: fromRecipe ? fromRecipe.blocks : [],
  };
  const state = posting ? stateFromBody(requestBody, baseState) : baseState;
  // One project must exist for a dashboard to live in; a posted project that is gone falls back.
  if (!projects.some((row) => Number(row.id) === Number(state.project))) {
    state.project = projects[0] ? text(projects[0].id) : "";
  }
  const chosenProject = projects.find((row) => Number(row.id) === Number(state.project)) ?? null;

  const datasets = (await readDatasets(db)).filter((row) => Number(row.project_id) === Number(state.project));
  // WHICH DATASET, in one rule: the one the state names (a posted or rendered menu value); else the one
  // whose FILE NAME the recipe came with (an edit opens on the dataset that dashboard reads); else, for a
  // fresh build only, the project's first. An edit whose file matches no dataset row names none, and keeps
  // its own file name in `database` — so nothing a form submit does can repoint an approved query.
  let selectedDataset = datasets.find((row) => Number(row.id) === Number(state.dataset)) ?? null;
  if (!selectedDataset && state.database) {
    selectedDataset = datasets.find((row) => datasetFileName(row) === state.database) ?? null;
  }
  if (!selectedDataset && !state.dashboardId) selectedDataset = datasets[0] ?? null;
  state.dataset = selectedDataset ? text(selectedDataset.id) : "";
  // The source block's file name comes from the chosen dataset ROW, never from the posted body.
  if (selectedDataset) state.database = datasetFileName(selectedDataset);
  const schema = selectedDataset ? await readSchema(engine, ownerDatasetPath(engine, selectedDataset)) : [];
  const tables = schema ?? [];
  if (schema !== null && state.table && !tables.some((table) => text(table.name) === state.table)) {
    state.table = "";
  }
  const schemaTable = tables.find((table) => text(table.name) === state.table) ?? null;
  const columns = schemaTable && Array.isArray(schemaTable.columns)
    ? schemaTable.columns.map((column) => text(column.name)).filter(Boolean)
    : [];
  if (!state.columns.length && columns.length) state.columns = [...columns];
  // The saved recipe's blocks travel with the model into `buildDashboardRecipe`: every block the form
  // carries an identity for is merged into ITS saved block, never into a rebuild from the menus.
  state.savedBlocks = savedBlocks;

  const model = {
    ...state,
    projects,
    datasets,
    tables,
    columns,
    selectedColumns: state.columns,
    statement: sourceStatement(state),
    preservedFile: selectedDataset ? "" : text(state.database),
    notice: "",
    pendingPreview: false,
    pendingSave: false,
    // The project's slug, for the run view's own path (the link the My dashboards tab opens with).
    projectSlug: chosenProject ? text(chosenProject.slug) : "",
    rename: Boolean(usable) && text(usable.title) !== state.title,
    recipe: null,
  };
  return model;
}
/** A JSON text as a value, or null. */
function safeParse(value) {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

/**
 * One builder POST: apply the button's action to the state, build the recipe, and decide what the page
 * shows next. Nothing is written here — a save renders the carrier and the client does the writing.
 *
 * @param {object} model the state `loadNewTab` built from the body
 * @param {object} app the loaded app modules
 * @param {string} action the submitted button's `action` value
 * @returns {object} the model to draw
 */
function applyBuilderAction(model, app, action, R) {
  const limit = app.chartLimit;
  const counted = (blocks) => blocks.filter((block) => block.kind === "chart" || block.kind === "map").length;
  const [verb, rawIndex] = text(action).split(":");
  const index = Number(rawIndex);

  if (verb === "add_chart" || verb === "add_table" || verb === "add_map" || verb === "add_text") {
    const kind = verb.slice(4);
    if ((kind === "chart" || kind === "map") && counted(model.blocks) >= limit) {
      model.notice = R.tr("new.limit_charts", { n: limit });
      return model;
    }
    model.blocks = [...model.blocks, newBlock(kind, model.columns)];
  } else if (verb === "add_filter") {
    model.filters = [...model.filters, { field: model.columns[0] ?? "", op: "eq", value: "" }];
  } else if (verb === "remove" && Number.isInteger(index) && index >= 0 && index < model.blocks.length) {
    model.blocks = model.blocks.filter((_, at) => at !== index);
  } else if ((verb === "move_up" || verb === "move_down") && Number.isInteger(index)) {
    const target = verb === "move_up" ? index - 1 : index + 1;
    if (index >= 0 && index < model.blocks.length && target >= 0 && target < model.blocks.length) {
      const blocks = [...model.blocks];
      [blocks[index], blocks[target]] = [blocks[target], blocks[index]];
      model.blocks = blocks;
    }
  }

  const built = buildDashboardRecipe(model, { chartLimit: limit });
  if (!built.ok) {
    model.notice = R.tr("new.limit_charts", { n: limit });
    return model;
  }
  model.recipe = built.recipe;
  // SAVE and PREVIEW both need a name: a preview saves the draft first, so an unnamed dashboard has
  // nothing to save and neither button writes anything.
  if (verb === "preview") {
    if (!model.title.trim()) return model;
    model.pendingPreview = true;
  }
  if (verb === "save") {
    if (!model.title.trim()) return model; // the name field is required; nothing to save
    model.pendingSave = true;
  }
  return model;
}

/* --------------------------------------------------------------------- the Mine tab */

/**
 * The owner's dashboards, newest project first: every active project's reports whose `delivery_mode` is
 * the dashboard word, with the run view link the reports page's own history rows use, whether the live
 * seal verifies, and the usable preview a go-live would run against (a preview of the CURRENT head
 * revision — an older one approves nothing).
 *
 * @param {object} db
 * @param {object} app the loaded app modules
 * @returns {Promise<Array<object>>}
 */
async function loadMineTab(db, app) {
  const projects = await readProjects(db);
  const deps = app.buildApprovalsDeps();
  const rows = [];
  for (const project of projects) {
    let reports = [];
    try {
      reports = await app.listReports(db, { projectId: Number(project.id) });
    } catch {
      reports = [];
    }
    for (const report of reports) {
      if (text(report.delivery_mode) !== app.dashboardMode) continue;
      const live = await app.isLive(db, deps, report);
      let href = null;
      let previewRunId = "";
      try {
        const runs = await app.listRuns(db, text(report.id), { limit: 10 });
        const latest = runs[0] ?? null;
        if (latest) href = await runHref(db, project, report, latest);
        const head = Number(report.recipe_rev);
        const preview = runs.find((run) => text(run.trigger) === "preview"
          && (text(run.status) === "ok" || text(run.status) === "empty")
          && Number(run.recipeRev) === head);
        if (preview) previewRunId = text(preview.id);
      } catch {
        href = null;
      }
      rows.push({
        id: text(report.id),
        title: text(report.title),
        status: text(report.status) || "draft",
        live,
        // The go-live gate the reports page applies: a draft, or a paused report with no pause reason.
        // A pause WITH a reason is a report something moved under; the reports page asks for a fresh
        // preview there too, and this panel does not offer a shortcut around it.
        needsOk: text(report.status) === "draft"
          || (text(report.status) === "paused" && !text(report.pause_reason)),
        updatedAt: report.updated_at,
        href,
        previewRunId,
        projectSlug: text(project.slug),
      });
    }
  }
  return rows;
}

/** The run view link for one run, when its artifact version is still there (the reports page's own rule). */
async function runHref(db, project, report, run) {
  try {
    const { rows } = await db.execute({
      sql: "SELECT artifact_id, n FROM report_versions WHERE run_id = ? AND report_id = ? LIMIT 1",
      args: [text(run.id), text(report.id)],
    });
    const mapped = rows[0];
    const n = Number(mapped && mapped.n);
    if (!Number.isInteger(n)) return null;
    const version = await db.execute({
      sql: "SELECT 1 FROM artifact_versions WHERE artifact_id = ? AND n = ?",
      args: [text(mapped.artifact_id), n],
    });
    if (!version.rows.length) return null;
    return `/dashboard/project/${encodeURIComponent(text(project.slug))}/reports/${encodeURIComponent(text(report.id))}`
      + `/runs/${encodeURIComponent(text(run.id))}`;
  } catch {
    return null;
  }
}

/** The icon that goes beside a status word, so a status is never colour alone. */
function statusIcon(status) {
  if (status === "live") return "✓";
  if (status === "paused") return "‖";
  return "✎";
}

/**
 * The Mine tab.
 *
 * @param {Array<object>} rows `loadMineTab`'s answer
 * @param {object} R the render context
 * @returns {string}
 */
function renderMineTab(rows, R) {
  const esc = R.escapeHtml;
  if (!rows.length) return emptyAnswer(R, "mine.none");
  const cards = rows.map((row) => {
    const live = row.live === true;
    const edited = row.updatedAt == null ? "" : R.tr("mine.updated", { date: R.formatDate(row.updatedAt, R.lang) });
    const open = row.href
      ? `<a class="btn btn-primary btn-sm" href="${esc(row.href)}">${esc(R.tr("mine.open"))}</a>`
      : "";
    const refresh = `<button class="btn btn-secondary btn-sm" type="button" data-dd-action="refresh"
        data-dd-report="${esc(row.id)}" data-dd-kind="${live ? "run-now" : "preview"}">${esc(R.tr("mine.refresh"))}</button>`;
    const goLive = row.needsOk ? `<span class="dd-waiting">${esc(R.tr("mine.waiting"))}</span>
      <button class="btn btn-primary btn-sm" type="button" data-dd-action="go-live"
        data-dd-report="${esc(row.id)}" data-dd-preview="${esc(row.previewRunId)}">${esc(R.tr("mine.go_live"))}</button>` : "";
    return `<div class="card dd-card" data-dd-dashboard="${esc(row.id)}">
        <div class="dd-row dd-mine-head">
          <span class="dd-name">${esc(row.title)}</span>
          <span class="dd-status" data-status="${esc(row.status)}"><span aria-hidden="true">${statusIcon(row.status)}</span> ${esc(R.tr(statusKey(row.status)))}</span>
        </div>
        <div class="dd-meta">${esc(edited)}</div>
        <div class="dd-row dd-actions">
          ${open}
          <a class="btn btn-secondary btn-sm" href="${ROUTE}?tab=new&dashboard=${encodeURIComponent(row.id)}">${esc(R.tr("mine.edit"))}</a>
          ${refresh}
          ${goLive}
          <button class="btn btn-danger btn-sm" type="button" data-dd-action="delete"
            data-dd-report="${esc(row.id)}" data-dd-confirm="${esc(R.tr("mine.delete_confirm"))}">${esc(R.tr("mine.delete"))}</button>
        </div>
      </div>`;
  }).join("");
  return cards;
}

/* -------------------------------------------------------------------------- the style */

/**
 * The panel's own rules, emitted once per page. Fluid by construction: every box is `flex: 1 1 …` with no
 * fixed width at all, so nothing here can push a phone's page sideways (the wide tables scroll inside
 * their own `dataTable` wrapper). Colours come from the dashboard's design tokens.
 */
function panelCss() {
  return `<style>
.dd-panel{display:block;max-width:100%}
.dd-tabs{display:flex;flex-wrap:wrap;border-bottom:1px solid var(--crow-border);margin-bottom:1rem}
.dd-tab{padding:.6rem 1rem;text-decoration:none;font-size:.85rem;color:var(--crow-text-secondary);border-bottom:2px solid transparent}
.dd-tab--active{color:var(--crow-accent);border-bottom-color:var(--crow-accent);font-weight:600}
.dd-card{margin-bottom:1rem}
.dd-row{display:flex;flex-wrap:wrap;gap:.5rem;align-items:center;margin-bottom:.75rem;max-width:100%}
.dd-label{font-size:.8rem;color:var(--crow-text-secondary);min-width:0}
.dd-input{flex:1 1 12rem;min-width:0;max-width:100%;padding:.4rem;background:var(--crow-bg-elevated);border:1px solid var(--crow-border);border-radius:var(--crow-radius-control);color:var(--crow-text-primary);font-size:.85rem}
.dd-sql{display:block;width:100%;max-width:100%;box-sizing:border-box;padding:.75rem;margin:.5rem 0;font-family:'JetBrains Mono',monospace;font-size:.8rem;white-space:pre-wrap;word-break:break-word;overflow-x:auto;background:var(--crow-bg-elevated);border:1px solid var(--crow-border);border-radius:var(--crow-radius-card);color:var(--crow-text-primary)}
.dd-checks{display:flex;flex-wrap:wrap;gap:.5rem}
.dd-check{display:inline-flex;align-items:center;gap:.25rem;font-size:.85rem}
.dd-filter{flex-wrap:wrap}
.dd-heading{font-size:1rem;margin-bottom:.5rem}
.dd-note{font-size:.85rem;color:var(--crow-text-muted);margin:.5rem 0}
.dd-mine-head{justify-content:space-between}
.dd-name{font-weight:600;overflow-wrap:anywhere}
.dd-status{display:inline-flex;align-items:center;gap:.25rem;font-size:.8rem;color:var(--crow-text-secondary)}
.dd-meta{font-size:.75rem;color:var(--crow-text-muted);margin-bottom:.5rem}
.dd-waiting{font-size:.8rem;color:var(--crow-text-secondary)}
.dd-actions{flex-wrap:wrap}
.dd-block{border:1px dashed var(--crow-border)}
</style>`;
}

/* ------------------------------------------------------------------------ the client */

/**
 * The page's client script, one line per entry (so it holds no backtick and no `${` sequence). It wires the
 * buttons to the owner's reports routes and nothing else:
 *
 *   the pending-save carrier  CREATE  POST /dashboard/api/reports {projectId, title}, then
 *                                     PUT /<id>/settings {delivery_mode: "dashboard"}, then
 *                                     PUT /<id>/recipe {recipe};
 *                             EDIT    PUT /<id>/settings {title} when the name moved, then
 *                                     PUT /<id>/recipe {recipe};
 *                             then, for a SAVE, back to the My dashboards tab;
 *   the pending-PREVIEW carrier does the SAME save calls, then POST /<id>/preview, then reads
 *                             GET /<id>/runs until the preview run is there and opens its run view — the
 *                             very link the My dashboards tab's Open uses. A preview with nothing to show
 *                             after a while says so in the not-live words the carrier carries, and opens
 *                             nothing (no recipe, no JSON, no code is ever drawn);
 *   data-dd-action="refresh"  POST /<id>/run-now (live) or /<id>/preview;
 *   data-dd-action="go-live"  POST /<id>/go-live with the usable preview, or /<id>/preview first;
 *   data-dd-action="delete"   DELETE /<id>, after the approved confirm sentence.
 *
 * Every answer is read as JSON; a refusal shows the API's own sentence in the page's status line, as text.
 * The script is guarded by a window flag so Turbo re-rendering a page never binds it twice.
 */
const CLIENT_LINES = [
  "(function () {",
  '  if (window.__crowDataDashboardBound) return;',
  '  window.__crowDataDashboardBound = true;',
  '  var API = "/dashboard/api/reports";',
  '  var MINE = "/dashboard/data-dashboard?tab=mine";',
  '  function csrf() {',
  '    try { return window.crowCsrf ? window.crowCsrf() : ""; } catch (e) { return ""; }',
  '  }',
  '  function say(el, message) { if (el) el.textContent = message || ""; }',
  '  function send(url, method, body) {',
  '    var options = { method: method, credentials: "same-origin", headers: { "X-Crow-Csrf": csrf() } };',
  '    if (body !== undefined) {',
  '      options.headers["Content-Type"] = "application/json";',
  '      options.body = JSON.stringify(body);',
  '    }',
  '    return fetch(url, options).then(function (response) {',
  '      return response.json().then(function (data) { return { status: response.status, data: data }; },',
  '        function () { return { status: response.status, data: null }; });',
  '    }, function () { return { status: 0, data: null }; });',
  '  }',
  '  function messageOf(answer) {',
  '    if (answer && answer.data && typeof answer.data.message === "string") return answer.data.message;',
  '    return "";',
  '  }',
  '  function ok(answer) { return answer && answer.status >= 200 && answer.status < 400; }',
  '  function toMine() { window.location.href = MINE; }',
  '  function report(id, rest) { return API + "/" + encodeURIComponent(id) + rest; }',
  "",
  "  var carrier = document.querySelector('[data-dd-save], [data-dd-open]');",
  "  if (carrier) {",
  "    var line = document.querySelector('[data-dd-status]');",
  '    var project = Number(carrier.getAttribute("data-dd-project") || "");',
  '    var reportId = carrier.getAttribute("data-dd-report") || "";',
  '    var title = carrier.getAttribute("data-dd-title") || "";',
  '    var renamed = carrier.getAttribute("data-dd-rename") === "1";',
  '    var opening = carrier.hasAttribute("data-dd-open");',
  '    var slug = carrier.getAttribute("data-dd-slug") || "";',
  '    var waiting = carrier.getAttribute("data-dd-waiting") || "";',
  '    var recipe = null;',
  '    try { recipe = JSON.parse(carrier.getAttribute("data-dd-recipe") || "null"); } catch (e) { recipe = null; }',
  '    function runView(id, runId) {',
  '      return "/dashboard/project/" + encodeURIComponent(slug) + "/reports/" + encodeURIComponent(id)',
  '        + "/runs/" + encodeURIComponent(runId);',
  '    }',
  '    function openRun(id, rev, tries) {',
  '      send(report(id, "/runs"), "GET", undefined).then(function (answer) {',
  '        var runs = ok(answer) && answer.data && answer.data.runs ? answer.data.runs : [];',
  '        var found = "";',
  '        for (var i = 0; i < runs.length; i += 1) {',
  '          var run = runs[i] || {};',
  '          if (run.trigger !== "preview") continue;',
  '          if (run.status !== "ok" && run.status !== "empty") continue;',
  '          if (rev !== null && Number(run.recipeRev) !== rev) continue;',
  '          found = String(run.id || "");',
  '          break;',
  '        }',
  '        if (found) { window.location.href = runView(id, found); return; }',
  '        if (tries <= 1) { say(line, waiting); return; }',
  '        window.setTimeout(function () { openRun(id, rev, tries - 1); }, 2000);',
  '      });',
  '    }',
  '    function openPreview(id, rev) {',
  '      send(report(id, "/preview"), "POST", {}).then(function (answer) {',
  '        if (!ok(answer)) { say(line, messageOf(answer)); return; }',
  '        openRun(id, rev, 15);',
  '      });',
  '    }',
  '    function afterSave(id, rev) {',
  '      if (opening) { openPreview(id, rev); return; }',
  '      toMine();',
  '    }',
  '    function putRecipe(id) {',
  '      if (!recipe) { afterSave(id, null); return; }',
  '      send(report(id, "/recipe"), "PUT", { recipe: recipe }).then(function (answer) {',
  '        if (ok(answer)) {',
  '          var rev = answer.data && answer.data.rev != null ? Number(answer.data.rev) : null;',
  '          afterSave(id, Number.isFinite(rev) ? rev : null);',
  '          return;',
  '        }',
  '        say(line, messageOf(answer));',
  '      });',
  '    }',
  '    if (reportId) {',
  '      if (!renamed) { putRecipe(reportId); }',
  '      else {',
  '        send(report(reportId, "/settings"), "PUT", { settings: { title: title } }).then(function (answer) {',
  '          if (ok(answer)) { putRecipe(reportId); return; }',
  '          say(line, messageOf(answer));',
  '        });',
  '      }',
  '    } else if (recipe && project) {',
  '      send(API, "POST", { projectId: project, title: title }).then(function (answer) {',
  '        var made = answer && answer.data && answer.data.report ? answer.data.report.id : "";',
  '        if (!ok(answer) || !made) { say(line, messageOf(answer)); return; }',
  '        send(report(made, "/settings"), "PUT", { settings: { delivery_mode: "dashboard" } }).then(function (grown) {',
  '          if (!ok(grown)) { say(line, messageOf(grown)); return; }',
  '          putRecipe(made);',
  '        });',
  '      });',
  '    }',
  "  }",
  "",
  "  document.addEventListener('click', function (event) {",
  "    var button = event.target && event.target.closest ? event.target.closest('[data-dd-action]') : null;",
  '    if (!button || button.disabled) return;',
  '    var action = button.getAttribute("data-dd-action") || "";',
  '    var id = button.getAttribute("data-dd-report") || "";',
  '    if (!id) return;',
  '    if (action === "refresh") {',
  '      var kind = button.getAttribute("data-dd-kind") === "preview" ? "/preview" : "/run-now";',
  '      send(report(id, kind), "POST", {}).then(toMine);',
  '      return;',
  '    }',
  '    if (action === "go-live") {',
  '      var previewRunId = button.getAttribute("data-dd-preview") || "";',
  '      if (!previewRunId) { send(report(id, "/preview"), "POST", {}).then(toMine); return; }',
  '      send(report(id, "/go-live"), "POST", { previewRunId: previewRunId, expectedSenderAccountId: "" }).then(toMine);',
  '      return;',
  '    }',
  '    if (action === "delete") {',
  '      var ask = button.getAttribute("data-dd-confirm") || "";',
  '      if (!window.confirm(ask)) return;',
  '      send(report(id, ""), "DELETE", undefined).then(toMine);',
  '    }',
  "  });",
  "})();",
];

/** The client script, as the layout's `scripts` block (the layout supplies the `<script>` element). */
export function dataDashboardClientJs() {
  return CLIENT_LINES.join("\n");
}

/* ------------------------------------------------------------------------- the panel */

export default {
  id: "data-dashboard",
  name: "Data Dashboard",
  icon: "media",
  route: ROUTE,
  navOrder: 16,

  async handler(req, res, ctx = {}) {
    const { db, layout, lang, appRoot } = ctx;
    if (res && typeof res.set === "function") res.set("Cache-Control", "no-store");
    const app = await loadAppModules(appRoot);
    const R = renderContext({ escapeHtml: app.escapeHtml, lang });
    const query = isPlainObject(req?.query) ? req.query : {};
    const posting = req?.method === "POST";
    const tab = posting ? "new" : (TAB_IDS.includes(text(query.tab)) ? text(query.tab) : "data");
    const engine = await loadQueryEngine(app.appRoot);

    let content = "";
    let scripts = "";
    if (tab === "data") {
      content = renderDataTab(await loadDataTab(db, engine, query), R);
    } else if (tab === "new") {
      const model = await loadNewTab(db, app, engine, query, posting ? req.body : null);
      const action = posting ? text(isPlainObject(req.body) ? req.body.action : "") : "";
      const drawn = posting ? applyBuilderAction(model, app, action, R) : model;
      content = renderNewTab(drawn, R);
      if (drawn.pendingSave || drawn.pendingPreview) scripts = dataDashboardClientJs();
    } else {
      content = renderMineTab(await loadMineTab(db, app), R);
      scripts = dataDashboardClientJs();
    }

    return layout({
      title: "Data Dashboard",
      content: `${panelCss()}<div class="dd-panel">${tabStrip(R, tab)}${content}</div>`,
      scripts,
    });
  },
};