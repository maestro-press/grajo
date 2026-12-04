/**
 * The one chart mapper: a small chart description in, a Vega-Lite v5 spec out (#64 T3).
 *
 * Two callers share this module — the Data Dashboard's chart builder and the script that converts old
 * case-study chart configs — so a chart built by either one is the same thing.
 *
 * The consumer is the Reports `chart` present block
 * (`servers/gateway/reports/blocks/present/chart.js`). It writes the run's rows into `data.values`,
 * keeping ONLY the columns the spec reads: every one named under a `field` (or `groupby`) key — the
 * axes, the colour, a tooltip — and every column a `fold` transform folds, which the block reads out of
 * the `fold` array itself. So a column a chart reads is always named in one of those places, and the
 * spec needs no carrier of its own.
 *
 * A column name is data, never code. It is only ever a `field` value (or an entry in a `fold` array):
 * never interpolated into an expression, never a `calculate`, never an `href`. A name carrying `.`, `[`,
 * `]` or `\` is escaped the Vega-Lite way (a backslash before each), so Vega-Lite reads it as one
 * property name rather than a path — and the block removes those backslashes again to find the row key.
 *
 * A `tooltipPrefix`/`tooltipSuffix` cannot be expressed in Vega-Lite without an expression, so they
 * are dropped and reported in `notes`; nothing here ever builds an expression out of caller text.
 */

const SCHEMA = "https://vega.github.io/schema/vega-lite/v5.json";
const WIDTH = "container";

const TYPES = Object.freeze(["bar", "grouped_bar", "line", "scatter", "pie"]);
const TYPE_SET = new Set(TYPES);

const DESC_KEYS = new Set([
  "type",
  "x",
  "y",
  "series",
  "stacked",
  "horizontal",
  "title",
  "xTitle",
  "yTitle",
  "yFormat",
  "tooltipPrefix",
  "tooltipSuffix",
  "color",
  "colorMap",
  "yLabels",
]);

/** A column name's longest accepted spelling; exported so the case-study converter reports the same bound. */
export const MAX_COLUMN = 200;
const MAX_TEXT = 200;
const MAX_SHORT_TEXT = 20;
const MAX_COLOR_MAP = 50;

/** `#rgb` or `#rrggbb` — nothing else is a colour here. */
const COLOR_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;
/** A colour-map value is a full `#rrggbb`. */
const COLOR_MAP_COLOR_RE = /^#[0-9a-f]{6}$/i;
/** A d3-format string of the letters, digits and marks a format actually uses. */
const FORMAT_RE = /^[$,.0-9a-z%+\- ~]{1,20}$/i;

function isPlainObject(value) {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

function has(object, key) {
  return Object.hasOwn(object, key);
}

/** A column name: a non-empty string of at most 200 characters. */
function isColumn(value) {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_COLUMN;
}

/** A title or axis label: a string of at most 200 characters (an empty one means "no title"). */
function isText(value) {
  return typeof value === "string" && value.length <= MAX_TEXT;
}

/** A title worth emitting: a non-empty string of at most 200 characters. */
function isVisibleText(value) {
  return isText(value) && value.length > 0;
}

/** The characters a backslash escapes in a Vega-Lite `field` value. */
const FIELD_ESCAPES = new Set([".", "[", "]", "\\"]);

/**
 * A column name as a Vega-Lite `field` value: `.`, `[`, `]` and `\` get a backslash, so the name is read
 * as one property and never as a path into the row.
 */
function escapeField(name) {
  let out = "";
  for (const character of name) {
    if (FIELD_ESCAPES.has(character)) out += "\\";
    out += character;
  }
  return out;
}

function axisDef(title, format) {
  const axis = {};
  if (title) axis.title = title;
  if (format) axis.format = format;
  return Object.keys(axis).length ? axis : null;
}

function colorScale(colorMap) {
  const entries = Object.entries(colorMap);
  return { domain: entries.map(([value]) => value), range: entries.map(([, colour]) => colour) };
}

function colorChannel(escapedField, colorMap) {
  const channel = { field: escapedField, type: "nominal" };
  if (colorMap) channel.scale = colorScale(colorMap);
  return channel;
}

/**
 * A line's x is quantitative only when the sample says so: every sample value of that column is a
 * number. No sample (or a missing/non-numeric one) leaves it ordinal.
 */
function sampleIsNumeric(sampleRow, column) {
  if (sampleRow == null) return false;
  const rows = Array.isArray(sampleRow) ? sampleRow : [sampleRow];
  if (!rows.length) return false;
  for (const row of rows) {
    if (!isPlainObject(row) || !has(row, column)) return false;
    const value = row[column];
    if (value == null || value === "") return false;
    if (!Number.isFinite(Number(value))) return false;
  }
  return true;
}

/* ---------------------------------------------------------------------------- validation */

function validateTypeAndAxes(desc, type, known, errors) {
  if (!isColumn(desc.x)) errors.push("x");

  const y = desc.y;
  const yIsColumns = Array.isArray(y) && y.length > 0 && y.every(isColumn);
  if (!yIsColumns) {
    errors.push("y");
  } else if (known && type !== "grouped_bar" && y.length !== 1) {
    // A grouped bar folds its columns, so one is enough — that is a plain bar drawn through the fold —
    // while every other type reads exactly one y column.
    errors.push("y");
  }
}

function validateOptional(desc, type, errors) {
  if (has(desc, "series") && !isColumn(desc.series)) errors.push("series");

  if (has(desc, "stacked")) {
    if (type !== "bar" || typeof desc.stacked !== "boolean") errors.push("stacked");
  }

  if (has(desc, "horizontal")) {
    const liesDown = type === "bar" || type === "grouped_bar";
    if (!liesDown || typeof desc.horizontal !== "boolean") errors.push("horizontal");
  }

  for (const key of ["title", "xTitle", "yTitle"]) {
    if (has(desc, key) && !isText(desc[key])) errors.push(key);
  }

  if (has(desc, "yFormat") && !(typeof desc.yFormat === "string" && FORMAT_RE.test(desc.yFormat))) {
    errors.push("yFormat");
  }

  for (const key of ["tooltipPrefix", "tooltipSuffix"]) {
    if (has(desc, key) && !(typeof desc[key] === "string" && desc[key].length <= MAX_SHORT_TEXT)) {
      errors.push(key);
    }
  }

  if (has(desc, "color") && !(typeof desc.color === "string" && COLOR_RE.test(desc.color))) {
    errors.push("color");
  }

  if (has(desc, "colorMap") && !validColorMap(desc.colorMap)) errors.push("colorMap");

  if (has(desc, "yLabels")) {
    const labels = desc.yLabels;
    const shaped = Array.isArray(labels) && labels.every((label) => typeof label === "string");
    const sameLength = Array.isArray(desc.y) && labels.length === desc.y.length;
    if (type !== "grouped_bar" || !shaped || !sameLength) errors.push("yLabels");
  }
}

function validColorMap(colorMap) {
  if (!isPlainObject(colorMap)) return false;
  const entries = Object.entries(colorMap);
  if (entries.length > MAX_COLOR_MAP) return false;
  return entries.every(([value, colour]) => value.length > 0 && typeof colour === "string"
    && COLOR_MAP_COLOR_RE.test(colour));
}

/* --------------------------------------------------------------------------- the spec itself */

function markFor(type, desc) {
  const mark = type === "scatter" ? { type: "point" } : { type };
  if (type === "line") mark.point = true;
  if (desc.color) mark.color = desc.color;
  return mark;
}

function tooltipEntry(escapedField, yFormat) {
  const entry = { field: escapedField, type: "quantitative" };
  if (yFormat) entry.format = yFormat;
  return entry;
}

function barSpec(desc) {
  const escapedX = escapeField(desc.x);
  const escapedY = desc.y.map((column) => escapeField(column));

  const category = { field: escapedX, type: "nominal", sort: null };
  const categoryAxis = axisDef(desc.xTitle);
  if (categoryAxis) category.axis = categoryAxis;

  const value = { field: escapedY[0], type: "quantitative" };
  const valueAxis = axisDef(desc.yTitle, desc.yFormat);
  if (valueAxis) value.axis = valueAxis;

  const encoding = {};
  if (desc.horizontal) {
    encoding.x = value;
    encoding.y = category;
  } else {
    encoding.x = category;
    encoding.y = value;
  }

  if (desc.series) {
    const escapedSeries = escapeField(desc.series);
    encoding.color = colorChannel(escapedSeries, desc.colorMap);
    // Stacked bars stack through the colour channel alone; otherwise the groups sit side by side.
    if (!desc.stacked) {
      encoding[desc.horizontal ? "yOffset" : "xOffset"] = { field: escapedSeries, type: "nominal" };
    }
  }

  if (desc.yFormat) encoding.tooltip = [tooltipEntry(escapedY[0], desc.yFormat)];

  return { mark: markFor("bar", desc), encoding };
}

function groupedBarSpec(desc) {
  const escapedX = escapeField(desc.x);
  const escapedY = desc.y.map((column) => escapeField(column));

  // The fold output names are literals of the transform, not data columns, so they are never escaped.
  const transform = [{ fold: escapedY, as: ["key", "value"] }];

  // `yLabels` are the caller's names for the folded columns. A scale `range` holds colours, so a label
  // can never live there: the names travel as DATA instead — an inline lookup table maps each folded
  // key to its label — and the colour channel reads the label. The lookup's `data.values` are inline,
  // which is the only kind of `data` the chart block accepts.
  const colorField = desc.yLabels ? "label" : "key";
  if (desc.yLabels) {
    transform.push({
      lookup: "key",
      from: {
        data: { values: escapedY.map((column, index) => ({ key: column, label: desc.yLabels[index] })) },
        key: "key",
        fields: ["label"],
      },
    });
  }

  const category = { field: escapedX, type: "nominal", sort: null };
  const categoryAxis = axisDef(desc.xTitle);
  if (categoryAxis) category.axis = categoryAxis;

  const value = { field: "value", type: "quantitative" };
  const valueAxis = axisDef(desc.yTitle, desc.yFormat);
  if (valueAxis) value.axis = valueAxis;

  const encoding = {};
  if (desc.horizontal) {
    encoding.x = value;
    encoding.y = category;
    encoding.yOffset = { field: "key", type: "nominal" };
  } else {
    encoding.x = category;
    encoding.xOffset = { field: "key", type: "nominal" };
    encoding.y = value;
  }

  // `key` holds the folded column names, and `label` the caller's name for each one. A colour map is
  // keyed by whatever the colour channel shows — the labels when there are any, the columns otherwise.
  // The legend shows those names alone: `yTitle` is the y axis's, and the chart this replaces showed no
  // legend title at all, so `title: null` keeps Vega-Lite from naming the legend after the field.
  const colorChannelDef = { field: colorField, type: "nominal" };
  if (desc.yLabels) colorChannelDef.title = null;
  if (desc.colorMap) colorChannelDef.scale = colorScale(desc.colorMap);
  encoding.color = colorChannelDef;

  return { transform, mark: markFor("bar", desc), encoding };
}

function lineSpec(desc, options) {
  const escapedX = escapeField(desc.x);
  const escapedY = escapeField(desc.y[0]);

  const xIsNumeric = sampleIsNumeric(options.sampleRow, desc.x);
  const x = { field: escapedX, type: xIsNumeric ? "quantitative" : "ordinal" };
  if (!xIsNumeric) x.sort = null;
  const xAxis = axisDef(desc.xTitle);
  if (xAxis) x.axis = xAxis;

  const y = { field: escapedY, type: "quantitative" };
  const yAxis = axisDef(desc.yTitle, desc.yFormat);
  if (yAxis) y.axis = yAxis;

  const encoding = { x, y };
  if (desc.series) encoding.color = colorChannel(escapeField(desc.series), desc.colorMap);
  if (desc.yFormat) encoding.tooltip = [tooltipEntry(escapedY, desc.yFormat)];

  return { mark: markFor("line", desc), encoding };
}

function scatterSpec(desc) {
  const x = { field: escapeField(desc.x), type: "quantitative" };
  const xAxis = axisDef(desc.xTitle);
  if (xAxis) x.axis = xAxis;

  const escapedY = escapeField(desc.y[0]);
  const y = { field: escapedY, type: "quantitative" };
  const yAxis = axisDef(desc.yTitle, desc.yFormat);
  if (yAxis) y.axis = yAxis;

  const encoding = { x, y };
  if (desc.series) encoding.color = colorChannel(escapeField(desc.series), desc.colorMap);
  if (desc.yFormat) encoding.tooltip = [tooltipEntry(escapedY, desc.yFormat)];

  return { mark: markFor("scatter", desc), encoding };
}

function pieSpec(desc) {
  const escapedY = escapeField(desc.y[0]);
  const encoding = {
    theta: { field: escapedY, type: "quantitative" },
    color: colorChannel(escapeField(desc.x), desc.colorMap),
  };
  if (desc.yFormat) encoding.tooltip = [tooltipEntry(escapedY, desc.yFormat)];
  return { mark: markFor("arc", desc), encoding };
}

function build(desc, options) {
  const notes = [];

  const spec = { $schema: SCHEMA, width: WIDTH };
  if (isVisibleText(desc.title)) spec.title = desc.title;

  let built;
  switch (desc.type) {
    case "bar":
      built = barSpec(desc);
      break;
    case "grouped_bar":
      built = groupedBarSpec(desc);
      break;
    case "line":
      built = lineSpec(desc, options);
      break;
    case "scatter":
      built = scatterSpec(desc);
      break;
    default:
      built = pieSpec(desc);
      break;
  }

  if (built.transform) spec.transform = built.transform;
  spec.mark = built.mark;
  spec.encoding = built.encoding;

  // A tooltip prefix or suffix has no Vega-Lite spelling short of an expression, so it is dropped —
  // and said out loud, so the caller knows the label lost part of itself.
  if (typeof desc.tooltipPrefix === "string" && desc.tooltipPrefix) notes.push("tooltipPrefix_dropped");
  if (typeof desc.tooltipSuffix === "string" && desc.tooltipSuffix) notes.push("tooltipSuffix_dropped");

  return { ok: true, spec, notes };
}

/**
 * Map one small chart description to a Vega-Lite spec.
 *
 * `desc` keys: `type` (bar | grouped_bar | line | scatter | pie), `x`, `y` (one column for every type;
 * one or more for grouped_bar, which folds them), and optionally `series`, `stacked`, `horizontal`,
 * `title`, `xTitle`, `yTitle`, `yFormat`, `tooltipPrefix`, `tooltipSuffix`, `color`, `colorMap`,
 * `yLabels`. An unknown key is an error named after that key.
 *
 * @param {object} desc
 * @param {{sampleRow?: object|object[]}} [options] `sampleRow` only picks a line's x type.
 * @returns {{ok: true, spec: object, notes: string[]}|{ok: false, errors: string[]}}
 */
export function chartSpec(desc, options) {
  if (!isPlainObject(desc)) return { ok: false, errors: ["desc"] };
  const opts = isPlainObject(options) ? options : {};

  const errors = [];
  for (const key of Object.keys(desc)) if (!DESC_KEYS.has(key)) errors.push(key);

  const type = desc.type;
  const known = TYPE_SET.has(type);
  if (!known) errors.push("type");

  validateTypeAndAxes(desc, type, known, errors);
  validateOptional(desc, type, errors);
  if (errors.length) return { ok: false, errors };

  return build(desc, opts);
}

/* ------------------------------------------------------------------- old case-study configs */

/**
 * Every key the legacy shapes own. Anything else — `description`, `backend_id`, and whatever else an
 * old config carries — is reported in `ignored` rather than refused, because it is not a chart shape.
 */
const LEGACY_KEYS = new Set([
  "type",
  "chartType",
  "chart_type",
  "xCol",
  "yCol",
  "xField",
  "yField",
  "groupCol",
  "groupField",
  "colorField",
  "stacked",
  "orientation",
  "indexAxis",
  "xAxisLabel",
  "yAxisLabel",
  "y_axis_label",
  "tooltipPrefix",
  "tooltipSuffix",
  "yFormat",
  "title",
  "color",
  "colorMap",
  "x_field",
  "y_fields",
  "y_labels",
]);

function firstColumn(...values) {
  return values.find(isColumn) ?? "";
}

/** The longest label a change note quotes; a note is a record, not a copy of a config. */
const MAX_NOTE = 40;

/** A value quoted inside an `ignored` note: no control characters, and bounded. */
function clipNote(text, max) {
  const flat = String(text).replace(/[\u0000-\u001f\u007f]/g, " ");
  return flat.length > max ? flat.slice(0, max) : flat;
}

/**
 * The type the OLD renderer drew, from the spelling a config used, recording every change in `ignored`.
 *
 * `servers/blog/figure-renderer.js` keeps an exact `scatter` or `line` and folds every other spelling to
 * a bar — `rawType === "scatter" ? "scatter" : rawType === "line" ? "line" : "bar"` on
 * `sectionConfig.type || sectionConfig.chartType || "bar"`. So a `pie`, a `doughnut`, an `area` and a
 * config with no type at all were all drawn as a bar, which is what the reader saw. Types are compared
 * case-insensitively, `horizontalBar` keeps its `horizontal: true`, and `chart_type` is NOT read here:
 * the old renderer only read it for the grouped-bar shape (see `fromCaseStudyConfig`).
 *
 * `grouped_bar` is NOT kept: the old renderer knew the grouped shape only under `chart_type` +
 * `y_fields` (it folds them). A config with `type: "grouped_bar"` was drawn as a BAR — and the old
 * renderer then split that bar by its group column, which is the bar's `series` here. Keeping the type
 * would silently lose the split, because a grouped_bar spec folds its y columns and never reads
 * `series`; so it converts to a bar, with the note.
 */
const LEGACY_KEPT_TYPES = new Set(["bar", "line", "scatter"]);

function legacyDescType(config, ignored) {
  const declared = firstString(config.type, config.chartType);
  if (!declared) {
    ignored.push("type_defaulted_bar");
    return { type: "bar" };
  }
  const lower = declared.toLowerCase();
  // The note quotes the spelling the config used — `type_horizontalBar_drawn_as_horizontal_bar` for
  // `type: "horizontalBar"` — so a reader can find the config key it came from; it is not normalised.
  // The horizontal one carries its own wording, because the bar it drew lay down: every other
  // drawn-as-bar note stays `type_<declared>_drawn_as_bar`.
  if (lower === "horizontalbar") {
    ignored.push(`type_${clipNote(declared, MAX_NOTE)}_drawn_as_horizontal_bar`);
    return { type: "bar", horizontal: true };
  }
  if (LEGACY_KEPT_TYPES.has(lower)) return { type: lower };
  ignored.push(`type_${clipNote(declared, MAX_NOTE)}_drawn_as_bar`);
  return { type: "bar" };
}

function firstString(...values) {
  return values.find((value) => typeof value === "string" && value) ?? "";
}

function sampleRowOf(options) {
  const sample = options.sampleRow;
  if (Array.isArray(sample)) return sample[0] ?? null;
  return isPlainObject(sample) ? sample : null;
}

/** The query result's columns, or the sample row's own keys when the caller gave no column list. */
function sampleColumns(options) {
  if (Array.isArray(options.columns)) {
    const columns = options.columns.filter(isColumn);
    if (columns.length) return columns;
  }
  const sample = sampleRowOf(options);
  return isPlainObject(sample) ? Object.keys(sample).filter(isColumn) : [];
}

/**
 * The axis a config without an explicit one gets, by the same rule `servers/blog/figure-renderer.js`
 * uses: x is the first column, y the first other column that is not the group and whose sample value
 * is numeric, else the next column.
 */
function fallbackY(columns, x, group, sample) {
  if (isPlainObject(sample)) {
    const numeric = columns.find((column) => column !== x && column !== group
      && Number.isFinite(Number(sample[column])));
    if (numeric) return numeric;
  }
  return columns.find((column) => column !== x) ?? "";
}

function isHorizontal(config) {
  return config.indexAxis === "y" || config.orientation === "horizontal";
}

/**
 * A legacy text key the mapper can take, copied to `desc[descKey]` — or, when the config carries it but
 * the mapper would refuse it (not a string, or longer than a title may be), recorded as `<key>_dropped`.
 * The old renderer simply drew the chart without the label, so the chart still converts; an empty
 * string is the config saying "no label", which loses nothing and is not recorded.
 */
function takeText(config, key, desc, descKey, ignored) {
  if (!has(config, key)) return;
  const value = config[key];
  if (isVisibleText(value)) desc[descKey] = value;
  else if (value !== "") ignored.push(`${key}_dropped`);
}

/**
 * Record an axis column the config named and the query result does not have.
 *
 * `servers/blog/figure-renderer.js` falls back only when a config names NO column
 * (`if ((!xCol || !yCol) && rows.length > 0)`): a named column it cannot find in the result is used as
 * named, so the axis draws holes. That is what the reader saw, so it is what the chart is here — and it
 * is said out loud, because a chart aimed at a column the query never returned is a wrong chart.
 */
function noteMissing(key, named, columns, ignored) {
  if (!isColumn(named) || !columns.length || columns.includes(named)) return;
  ignored.push(`${key}_missing:${clipNote(named, MAX_COLUMN)}`);
}

/** The optional keys every legacy shape may carry, copied only when they are worth carrying. */
function applySharedOptions(config, desc, ignored) {
  if (config.stacked === true) desc.stacked = true;
  if (isHorizontal(config)) desc.horizontal = true;
  takeText(config, "xAxisLabel", desc, "xTitle", ignored);
  takeText(config, "yAxisLabel", desc, "yTitle", ignored);
  takeText(config, "title", desc, "title", ignored);
  // A prefix/suffix the mapper refuses goes the same way `mapDesc` records it (`<key>_dropped`): set
  // here when it is text at all, so a too-long one is dropped and noted by `mapDesc`; noted here when
  // it is not text, which the mapper would refuse without ever seeing it.
  takeText(config, "tooltipPrefix", desc, "tooltipPrefix", ignored);
  takeText(config, "tooltipSuffix", desc, "tooltipSuffix", ignored);
  if (typeof config.yFormat === "string") desc.yFormat = config.yFormat;
  // A colour the mapper cannot take loses the colour, never the chart: the old renderer fed any string
  // to Chart.js, and `chartSpec` takes only `#rgb`/`#rrggbb` — so the difference is recorded, not fatal.
  if (typeof config.color === "string") {
    if (COLOR_RE.test(config.color)) desc.color = config.color;
    else ignored.push("color_dropped");
  }
  if (isPlainObject(config.colorMap)) {
    const colorMap = {};
    for (const [value, colour] of Object.entries(config.colorMap)) {
      if (value.length > 0 && typeof colour === "string" && COLOR_MAP_COLOR_RE.test(colour)) {
        colorMap[value] = colour;
      } else {
        ignored.push(`colorMap_entry_dropped:${clipNote(value, MAX_COLUMN)}`);
      }
    }
    if (Object.keys(colorMap).length) desc.colorMap = colorMap;
  }
}

/**
 * The `desc` keys a chart can live without. `chartSpec` is strict about them; an old config is not, and
 * the old renderer drew a chart regardless of a format, a legend name or an axis hint it could not use.
 * So a key the mapper refuses is dropped, with a note, and the config still converts — only a
 * description with no usable axis (or no columns at all) is refused.
 */
const DROPPABLE_DESC_KEYS = new Set([
  "series",
  "stacked",
  "horizontal",
  "title",
  "xTitle",
  "yTitle",
  "yFormat",
  "tooltipPrefix",
  "tooltipSuffix",
  "color",
  "colorMap",
  "yLabels",
]);

/** `chartSpec(desc)`, with every refused optional key dropped and recorded, until it maps or cannot. */
function mapDesc(desc, ignored) {
  for (;;) {
    const mapped = chartSpec(desc);
    if (mapped.ok) return mapped;
    const droppable = mapped.errors.filter((error) => DROPPABLE_DESC_KEYS.has(error));
    if (!droppable.length) return mapped;
    for (const key of droppable) {
      delete desc[key];
      ignored.push(`${key}_dropped`);
    }
  }
}

/**
 * Map one old case-study chart config to a chart description.
 *
 * Four shapes are read: `{type, xCol, yCol, groupCol?, ...}`, `{type, xField, yField, ...}`,
 * `{chartType, colorField?, colorMap?}` with no axis (x and y come from the query's columns), and
 * `{chart_type: "grouped_bar", x_field, y_fields, y_labels?}`. Keys that are not part of a chart —
 * `description` (a caption the conversion keeps elsewhere), `backend_id`, anything else — are listed
 * in `ignored`, never treated as an error.
 *
 * The old renderer DREW a chart for every one of these shapes, so none of them is refused: a type it
 * folded to a bar (`pie`, `doughnut`, `horizontalBar`, a `grouped_bar` TYPE — the fold shape is
 * `chart_type` — anything unknown, or no type at all), a colour it could pass to Chart.js but the
 * mapper cannot, an optional key the mapper will not take (a title it cannot read) — each is mapped to
 * the chart the reader actually saw, and the change is recorded in `ignored`. An axis column the result
 * does not have is used AS NAMED, the way the old renderer used it (it fell back only when a config
 * named no column at all), and recorded as `<xCol|yCol>_missing:<column>`.
 *
 * @param {object} config one old chart config
 * @param {{columns?: string[], sampleRow?: object}} [options] the query result's columns / first row
 * @returns {{ok: true, desc: object, ignored: string[]}|{ok: false, errors: string[]}}
 */
export function fromCaseStudyConfig(config, options) {
  if (!isPlainObject(config)) return { ok: false, errors: ["config"] };
  const opts = isPlainObject(options) ? options : {};
  const ignored = Object.keys(config).filter((key) => !LEGACY_KEYS.has(key));

  const columns = sampleColumns(opts);
  const sample = sampleRowOf(opts);
  const group = firstColumn(config.groupCol, config.groupField, config.colorField);

  let desc;
  // The old renderer checks the grouped-bar shape FIRST, and only when `y_fields` really is an array;
  // anything else — a `chart_type` it does not know, or a `y_fields` that is a bare string — falls
  // through to `type`/`chartType`. So that is the order here too.
  if (config.chart_type === "grouped_bar" && Array.isArray(config.y_fields)) {
    // `x_field` and every `y_fields` entry are NAMED columns, so they are used as named (and recorded
    // when the result does not have them) exactly like the bar shapes' `xCol`/`yCol`; only an absent
    // `x_field` falls back to the first column.
    const namedX = firstColumn(config.x_field, config.xCol, config.xField);
    const x = namedX || columns[0] || "";
    noteMissing("xCol", namedX, columns, ignored);
    for (const column of config.y_fields) noteMissing("yCol", column, columns, ignored);
    desc = { type: "grouped_bar", x, y: [...config.y_fields] };
    if (Array.isArray(config.y_labels)) desc.yLabels = [...config.y_labels];
    takeText(config, "y_axis_label", desc, "yTitle", ignored);
  } else {
    desc = legacyDescType(config, ignored);
    const namedX = firstColumn(config.xCol, config.xField);
    const namedY = firstColumn(config.yCol, config.yField);
    // A named column is used as named even when the result does not have it — the old renderer fell
    // back only for an axis NO column was named for, so that is the only fallback here.
    const x = namedX || columns[0] || "";
    const y = namedY || fallbackY(columns, x, group, sample) || "";
    noteMissing("xCol", namedX, columns, ignored);
    noteMissing("yCol", namedY, columns, ignored);
    desc.x = x;
    desc.y = [y];
    if (group) desc.series = group;
  }

  applySharedOptions(config, desc, ignored);

  const mapped = mapDesc(desc, ignored);
  if (!mapped.ok) return { ok: false, errors: mapped.errors };
  return { ok: true, desc, ignored };
}