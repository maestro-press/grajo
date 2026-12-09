/**
 * The `chart` present block: a Vega-Lite spec as one fenced `vega-lite` block, with inline data only.
 *
 * TWO SETTINGS SHAPES, EXACTLY ONE PER BLOCK:
 *   - the SPEC shape `{spec: object, dataFrom?: "items"}`, unchanged: a raw Vega-Lite spec, edited as JSON;
 *   - the PLAIN shape `{kind, x, y?, color?, aggregate?, xType?, title?, dataFrom?: "items"}`, which a form
 *     can ask for (`block-schema.js`) and which this block builds a spec from (`plainChartSpec`).
 * A block naming both shapes is refused on `spec`. The spec shape keeps the leniency it always had for its
 * own keys, so every recipe written before the plain shape reads exactly as it did. Nothing converts one
 * shape into the other: the conversion only loses things.
 *
 * The spec's data is the run's own items, written INTO the fence as `data.values`, so the block never
 * points a renderer at a URL: a spec carrying `url`, `href` or `datasets` anywhere is refused
 * (`external_data`), and an authored spec over 64 KB is refused (`spec_too_large`). The chart counts as one
 * of the document's 12 specs (the document LEXES the fence count out of the markdown it writes).
 *
 * ONLY THE FIELDS THE SPEC READS GO IN: every `field`/`groupby` the spec names (in `encoding`, a
 * `transform`, a tooltip, a sort) and every column a `fold` transform folds are collected, and each row
 * is written with just those keys, so a 2000-row chart does not carry every column of every item into a
 * version. A `field` value is read the way Vega-Lite reads it, never literally: the backslash escapes
 * come off (so `a\.b\[0\]` names the row key `a.b[0]`), and a field with an unescaped `.` or `[` is a
 * path, so the row key it reads is the path's first segment. When rows have to be dropped to fit 64 KB
 * (or the row cap), the run gets a warning with the code word `chart_rows_dropped`: a chart that quietly
 * shows fewer rows than the report is a wrong report.
 *
 * A PLAIN block's spec is built here and then takes that SAME path: the external check, the 64 KB cap, the
 * narrowing and the row warning. What it can carry is code-held and narrow — escaped field names, one
 * derived value column, a title — so a built spec can never name a URL, an href or a dataset. A column
 * name is data, never code: it appears as a `field` value (escaped, so it is one name and not a path) and,
 * for the value column's `calculate`, inside a JSON-quoted string literal. The column that `calculate`
 * READS is named by no channel, so the plain shape keeps it in the narrowed rows itself (`plainFields`).
 *
 * The renderer turns the fence into an SVG at save time. When its renderer is down the version keeps the
 * fence as code under `RENDERER_DOWN_NOTE` (the artifact renderer's own note), which is why a refused
 * spec is a present-block warning rather than a run that never happened.
 */
/** The inline-data cap, exported so a caller that reasons about a chart's rows uses THIS number. */
export const SPEC_MAX_BYTES = 64 * 1024;
/** The most rows one chart carries, exported beside the byte cap for the same reason. */
export const VALUES_MAX = 2000;
const EXTERNAL_KEYS = new Set(["url", "href", "datasets"]);

/** The schema URL the house chart mapper writes (`servers/shared/chart-spec.js`); the renderer drops it. */
const SCHEMA = "https://vega.github.io/schema/vega-lite/v5.json";
const WIDTH = "container";

/** The plain shape's own setting names. `dataFrom` is shared by both shapes and belongs to neither list. */
const PLAIN_KEYS = Object.freeze(["kind", "x", "y", "color", "aggregate", "xType", "title"]);
const PLAIN_KEY_SET = new Set(PLAIN_KEYS);

/** The values the plain shape accepts, in the form's own order (`block-schema.js` restates them). */
const KINDS = Object.freeze(["bar", "line", "point", "area"]);
const AGGREGATES = Object.freeze(["none", "count", "sum", "mean"]);
const X_TYPES = Object.freeze(["nominal", "temporal", "quantitative"]);
const KIND_SET = new Set(KINDS);
const AGGREGATE_SET = new Set(AGGREGATES);
const X_TYPE_SET = new Set(X_TYPES);

/** The longest a column name or a title may be. `block-schema.js` restates it as `maxLength`. */
const TEXT_MAX = 200;

/**
 * The value column a plain block's `calculate` transform writes. It is this block's own name, so a source
 * column that happens to carry it is only overwritten in the DERIVED data: the row's own column stays (the
 * plain shape keeps it for the conversion, `plainFields`), and a chart that combines nothing shows it.
 */
const VALUE_FIELD = "__crow_y";

/** The spec keys that name the data fields a chart reads. */
const FIELD_KEYS = new Set(["field", "groupby"]);
/** A `fold` transform names its input columns in its own key, not under a `field`. */
const FOLD_KEY = "fold";
/** The characters a backslash escapes in a Vega-Lite field name. */
const ESCAPABLE = new Set([".", "[", "]", "\\"]);

function isPlainObject(value) {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

function fail(code) {
  const err = new Error(code);
  err.code = code;
  return err;
}

/** A column name a plain block needs: a non-blank string of at most 200 characters. */
function isFieldName(value) {
  return typeof value === "string" && value.length > 0 && value.length <= TEXT_MAX && value.trim() !== "";
}

/** A column name (or a title) a plain block may leave out: a string of at most 200 characters. */
function isOptionalText(value) {
  return typeof value === "string" && value.length <= TEXT_MAX;
}

/**
 * Every error token a block's settings produce, so `validateRecipe` can name what to fix.
 *
 * The two shapes are told apart by their own keys: `spec` makes it the spec shape, any plain key makes it
 * the plain shape, and a block carrying both is refused on `spec` because neither the form nor the run
 * could pick one. The plain shape refuses a key it does not know (a form must never drop one), a value
 * outside its choice lists, and `y` in either wrong direction: missing unless counting items, PRESENT
 * while counting. `dataFrom` is the one key both shapes share, with the one value it ever had.
 *
 * @param {*} settings
 * @returns {string[]} error tokens, empty when the settings are acceptable
 */
function validate(settings) {
  if (!isPlainObject(settings)) return ["settings"];
  const hasSpec = Object.hasOwn(settings, "spec");
  const plainKeys = Object.keys(settings).filter((key) => PLAIN_KEY_SET.has(key));
  // Both shapes at once belong to no block, and the token says which one the plain settings collide with.
  if (hasSpec && plainKeys.length) return ["spec"];
  const dataFrom = Object.hasOwn(settings, "dataFrom") && settings.dataFrom !== "items" ? "dataFrom" : "";
  if (hasSpec) {
    // The spec shape as it always was: `spec` and `dataFrom`, and nothing else inspected.
    const errors = [];
    if (!isPlainObject(settings.spec)) errors.push("spec");
    if (dataFrom) errors.push(dataFrom);
    return errors;
  }
  const errors = [];
  if (dataFrom) errors.push(dataFrom);
  for (const key of Object.keys(settings)) {
    if (!PLAIN_KEY_SET.has(key) && key !== "dataFrom") errors.push(key);
  }
  if (!KIND_SET.has(settings.kind)) errors.push("kind");
  if (!isFieldName(settings.x)) errors.push("x");
  // `y` is the one conditional field: needed unless the chart counts items, and NOT taken while it does.
  const counting = settings.aggregate === "count";
  const hasY = Object.hasOwn(settings, "y");
  if (counting ? hasY : !(hasY && isFieldName(settings.y))) errors.push("y");
  if (Object.hasOwn(settings, "aggregate") && !AGGREGATE_SET.has(settings.aggregate)) errors.push("aggregate");
  // `color` and `title` may be left out; an empty one is how the form says "none", so they are strings.
  if (Object.hasOwn(settings, "color") && !isOptionalText(settings.color)) errors.push("color");
  if (Object.hasOwn(settings, "xType") && !X_TYPE_SET.has(settings.xType)) errors.push("xType");
  if (Object.hasOwn(settings, "title") && !isOptionalText(settings.title)) errors.push("title");
  return errors;
}

/**
 * A column name as a Vega-Lite `field` value: `.`, `[`, `]` and `\` get a backslash, so the name is read
 * as one property and never as a path into the row. `rowKey` is its inverse, in this same module, so the
 * two cannot drift apart.
 */
export function escapeField(name) {
  let out = "";
  for (const character of name) {
    if (ESCAPABLE.has(character)) out += "\\";
    out += character;
  }
  return out;
}

/** A row key as a Vega expression reads it: `datum["a.b"]` names the row's own `a.b`, never a path. */
function datumKey(name) {
  return `datum[${JSON.stringify(name)}]`;
}

/**
 * A Vega-Lite key for a series channel (`color`, `shape`, `strokeDash`): the field, escaped, always nominal.
 * A colour is never the only thing that tells two series apart (the owner is colourblind): a dot's series
 * also gets its own `shape`, a line's its own `strokeDash`, and a bar or an area names its series in the
 * tooltip and the legend.
 */
function seriesChannel(name) {
  return { field: escapeField(name), type: "nominal" };
}

/**
 * The Vega-Lite spec a PLAIN settings object describes, or null when those settings are not a valid plain
 * shape (so a caller never draws from something `validate` refused).
 *
 * What it writes: `mark` (a `point` is filled, so a `shape` channel paints), `x` at the owner's `xType`, and
 * either a count of the items or the numbers of `y` — converted once by a `calculate` transform into
 * `VALUE_FIELD`, because a CSV's numbers arrive as strings and an aggregate over strings is not a number.
 * A chart that combines nothing names the row's own value column in its tooltip, so the owner reads the
 * row's number; a combined one names the combined value, because a raw field beside an aggregate is a
 * grouping key. The conversion's input column is kept in the narrowed rows by `plainFields` either way.
 * `color` splits the chart into series, and the series is named a second way wherever the mark allows it.
 *
 * @param {object} settings the plain shape
 * @returns {object|null}
 */
export function plainChartSpec(settings) {
  if (!isPlainObject(settings) || Object.hasOwn(settings, "spec")) return null;
  if (validate(settings).length) return null;

  const kind = settings.kind;
  const aggregate = settings.aggregate ?? "none";
  const counting = aggregate === "count";
  const xType = settings.xType ?? "nominal";
  const color = isFieldName(settings.color) ? settings.color : "";

  const spec = { $schema: SCHEMA, width: WIDTH };
  // The title is data: Vega-Lite writes it into the SVG as text, and JSON carries it here as a string.
  if (isFieldName(settings.title)) spec.title = settings.title;
  spec.mark = kind === "point" ? { type: "point", filled: true } : { type: kind };

  const encoding = { x: { field: escapeField(settings.x), type: xType } };
  const tooltip = [];
  if (counting) {
    encoding.y = { aggregate: "count", type: "quantitative" };
  } else {
    // The tooltip names the row's own value column when nothing is combined, so the owner reads the row's
    // number; a combined chart shows the combined one instead, because a raw field beside an aggregate is
    // a GROUPING key and would split the sum back into its rows.
    spec.transform = [{ calculate: `toNumber(${datumKey(settings.y)})`, as: VALUE_FIELD }];
    encoding.y = valueChannel(aggregate);
    tooltip.push(aggregate === "none"
      ? { field: escapeField(settings.y), type: "quantitative" }
      : valueChannel(aggregate));
  }
  if (color) {
    encoding.color = seriesChannel(color);
    if (kind === "point") encoding.shape = seriesChannel(color);
    else if (kind === "line") encoding.strokeDash = seriesChannel(color);
    else tooltip.push(seriesChannel(color));
  }
  if (tooltip.length) encoding.tooltip = tooltip;
  spec.encoding = encoding;
  return spec;
}

/** The value channel: the derived number column, combined the way the owner chose. */
function valueChannel(aggregate) {
  const channel = { field: VALUE_FIELD, type: "quantitative" };
  if (aggregate !== "none") channel.aggregate = aggregate;
  return channel;
}

/**
 * The row columns a PLAIN block's spec reads that no `field` value names: the one its `calculate` reads.
 * `referencedFields` collects channel fields, and the conversion's input is not a channel, so the block
 * says it here and `withInlineData` keeps it.
 */
function plainFields(settings) {
  return isPlainObject(settings) && !Object.hasOwn(settings, "spec") && settings.aggregate !== "count"
    && isFieldName(settings.y)
    ? [settings.y]
    : [];
}

/** The first key a spec uses to reach outside itself, or "" when it stays inline. */
export function externalKey(node, depth = 0) {
  if (depth > 24) return "depth";
  if (Array.isArray(node)) {
    for (const entry of node) {
      const found = externalKey(entry, depth + 1);
      if (found) return found;
    }
    return "";
  }
  if (!isPlainObject(node)) return "";
  for (const [key, value] of Object.entries(node)) {
    if (EXTERNAL_KEYS.has(key)) return key;
    const found = externalKey(value, depth + 1);
    if (found) return found;
  }
  return "";
}

function jsonBytes(value) {
  const json = JSON.stringify(value);
  if (typeof json !== "string") throw fail("bad_spec");
  return Buffer.byteLength(json, "utf8");
}

/**
 * The row key a Vega-Lite `field` value reads. The backslash escapes come off — Vega-Lite removes a
 * backslash before `.`, `[`, `]` or `\`, so `a\.b\[0\]` names the row key `a.b[0]` — and an unescaped
 * `.` or `[` starts a nested path, so only the segment before it names the row's own key.
 */
export function rowKey(field) {
  let key = "";
  for (let index = 0; index < field.length; index += 1) {
    const character = field[index];
    if (character === "\\" && index + 1 < field.length && ESCAPABLE.has(field[index + 1])) {
      key += field[index + 1];
      index += 1;
      continue;
    }
    if (character === "." || character === "[") break;
    key += character;
  }
  return key;
}

/**
 * Every field name a spec reads, from any `field` or `groupby` it carries — an encoding channel, a
 * transform, a tooltip, a sort — and from every `fold` transform's own input columns. A spec that names
 * none of them has no data to narrow.
 */
function referencedFields(spec) {
  const fields = new Set();
  const collect = (value) => {
    const entries = Array.isArray(value) ? value : [value];
    for (const entry of entries) {
      if (typeof entry !== "string" || !entry) continue;
      const key = rowKey(entry);
      if (key) fields.add(key);
    }
  };
  const walk = (node, depth) => {
    if (depth > 24) return;
    if (Array.isArray(node)) {
      for (const entry of node) walk(entry, depth + 1);
      return;
    }
    if (!isPlainObject(node)) return;
    for (const [key, value] of Object.entries(node)) {
      if (FIELD_KEYS.has(key) || key === FOLD_KEY) collect(value);
      walk(value, depth + 1);
    }
  };
  walk(spec, 0);
  return fields;
}

/** One row with only the fields the spec reads; the row itself when the spec reads none of them. */
function narrowRow(item, fields) {
  if (!fields.size || !isPlainObject(item)) return item;
  const row = {};
  for (const field of fields) if (Object.hasOwn(item, field)) row[field] = item[field];
  return row;
}

/**
 * The spec with the items as its inline data, cut down until it fits the renderer's 64 KB limit. A spec
 * that is over the limit with no data at all is refused: the renderer would refuse it too.
 *
 * `keep` adds row columns the spec reads but no `field` value names (a plain block's converted column).
 *
 * @returns {{chart: object, rows: number}} the spec, and how many rows it carries
 */
function withInlineData(spec, items, keep = []) {
  const fields = referencedFields(spec);
  for (const name of keep) fields.add(name);
  let values = items.slice(0, VALUES_MAX).map((item) => narrowRow(item, fields));
  for (;;) {
    const candidate = { ...spec, data: { values } };
    if (jsonBytes(candidate) <= SPEC_MAX_BYTES) return { chart: candidate, rows: values.length };
    if (values.length === 0) throw fail("spec_too_large");
    values = values.slice(0, Math.floor(values.length / 2));
  }
}

/**
 * The spec a block's settings draw, or null when they draw nothing: the authored `spec`, exactly as it has
 * always been checked, or the one the plain settings build (which is null when they do not validate, so a
 * stored plain chart never draws something `validate` refused).
 */
function specOf(settings) {
  if (!isPlainObject(settings)) return null;
  if (Object.hasOwn(settings, "spec")) return isPlainObject(settings.spec) ? settings.spec : null;
  return plainChartSpec(settings);
}

function run(ctx, input) {
  const settings = isPlainObject(ctx.block?.settings) ? ctx.block.settings : {};
  const spec = specOf(settings);
  if (!spec) throw fail("bad_settings");
  if (jsonBytes(spec) > SPEC_MAX_BYTES) throw fail("spec_too_large");
  const external = externalKey(spec);
  if (external) throw fail("external_data");
  const items = Array.isArray(input?.items) ? input.items : [];
  const sections = Array.isArray(input?.sections) ? input.sections : [];
  const { chart, rows } = withInlineData(spec, items, plainFields(settings));
  const markdown = "```vega-lite\n" + JSON.stringify(chart) + "\n```";
  const section = { type: "chart", blockId: ctx.blockId, markdown, specs: 1 };
  const out = { items, sections: [...sections, section] };
  // Never silently: a chart drawn from fewer rows than the run carries says so in the run's warnings.
  if (rows < items.length) out.warnings = [{ message: "chart_rows_dropped" }];
  return out;
}

/**
 * The block's own inline-data step, for a caller that has rows in hand (the case-study conversion script):
 * the narrowest possible answer to "would this chart drop rows?" is the block's own, never a reimplementation.
 *
 * @param {object} spec
 * @param {object[]} items
 * @returns {{chart: object, rows: number}}
 */
export function chartInlineData(spec, items) {
  return withInlineData(spec, Array.isArray(items) ? items : []);
}

export const chartBlock = Object.freeze({
  type: "chart",
  kind: "present",
  sourceBearing: false,
  validate,
  run,
});