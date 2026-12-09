/**
 * A converted case study, back to the BLOG: one dashboard's saved recipe, run fresh, as ONE draft post body
 * with its charts and maps as PNG figures (plan 64/T8).
 *
 * WHY THIS LIVES HERE, AND WHAT IT DOES NOT DO: this module is the pure half. It maps a chart spec onto the
 * blog's existing chart.js renderer, and it turns the sections a recipe run produced into post markdown. It
 * opens no database, fetches nothing, writes nothing: the renderers (`renderChart`, `svgToPng`) and the
 * figure sink (`putFigure`) are injected by the caller, which is the owner CLI. Only the blog renderer's own
 * size limit is imported, because the body it builds has to be one the blog will render whole.
 *
 * THE CHART SUBSET, AND WHY IT REFUSES RATHER THAN GUESSES: the blog draws figures with
 * `servers/blog/figure-renderer.js`, which knows bar, line and scatter (a colour field splits the series),
 * a bar lying down, and a folded grouped bar, and has no pie. A recipe may hold any Vega-Lite spec, so every
 * spec is judged here BEFORE anything is rendered or written, and a spec outside the subset is a refusal
 * naming the block — never an approximation. A chart drawn wrong is worse than a post that was not
 * published. The same rule covers every other `transform` (a calculate, a second step, the steps in another
 * order), a `layer`/`concat`/`facet`, a STACKED bar (side by side is drawn, stacked is not), an offset that
 * names another field than the colour, an aggregate, a binned or time-unit axis, a sorted axis, a field
 * named as a path, a second y field, and a spec that points at a URL instead of carrying its data inline.
 *
 * The mapping itself is small because both sides already agreed on a shape: the blog's renderer reads
 * `{type, xCol, yCol, groupCol, colorMap, color, title, horizontal}` — and, for a fold, its own
 * `{chart_type: "grouped_bar", x_field, y_fields, yLabels}` — and the rows it is handed, so a bar is a bar,
 * a line is a line (its `point` is ignored, exactly as it is in the blog's renderer), and the colour field
 * becomes the group column. A bar lying down (`indexAxis: "y"`) keeps that vocabulary: `xCol` is the
 * CATEGORY axis and `yCol` the value, whichever way the chart lies.
 *
 * THE FIGURES: a chart section carries one ```vega-lite fence whose spec has the run's rows inline
 * (`data.values`, written by the `chart` present block); a choropleth/map section carries its drawing as an
 * SVG (or PNG) ASSET with the section's own markdown referring to it. Each becomes
 *   <figure class="crow-chart|crow-map"><img src="/blog/figures/p<postId>-<sha256[:16]>.png" …></figure>
 * stored under `figures/p<postId>-<sha256[:16]>.png` in the blog's figures bucket. The name has to match the
 * blog sanitizer's OWNER_FIGURE_NAME (`^(?:\d+|p\d+)-[0-9a-f]{8,64}\.png$`), or the owner markdown renderer
 * drops the image — so the name is built here, from the PNG's own bytes, and checked against that same shape.
 *
 * A NOTE ON THE `p` PREFIX: the blog's figure route (servers/gateway/routes/blog-embed-api.js) reads TWO
 * name spaces, one rule each. A bare `<digits>-<hash>.png` is a case-study SECTION's name, judged by the
 * section rule only. A `p<digits>-<hash>.png` is a POST's own name, served only when that post is
 * published+public AND its body names the file. These figures are named after the POST, so they carry the
 * `p` prefix: without it a republished figure would sit in the section name space, and a private section
 * whose id happened to match a public post's would be served by that post's body (`11-<hash>.png` named by
 * post 11) — a confused-id grant on a public route.
 *
 * TWO PHASES, BECAUSE THE NAME NEEDS THE POST ID: a figure's name carries the post's id, and a publish that
 * is CREATING the post does not have one until the row exists — yet drawing the figures is the slow part
 * and must not happen inside a database transaction (the gateway shares crow.db, and its writes wait behind
 * any writer). So `renderDashboardBody` can be asked to `deferFigures`: every picture is drawn and kept as
 * a buffer, the body carries a placeholder where its `<figure>` goes, and `nameFigures` — cheap string work
 * — puts the real names and elements in once the id is known. The caller uploads the buffers itself, with
 * no transaction open. A caller that already knows the id (a rewrite of an existing post) passes `postId`
 * and a `putFigure` and gets the finished body as before.
 */
import { createHash } from "node:crypto";

import { OWNER_MD_MAX_INPUT } from "./renderer.js";

/** The plot box every figure is drawn in. */
export const FIGURE_WIDTH = 1200;
export const FIGURE_HEIGHT = 800;

/** Where the blog serves a figure from, and the one filename shape a POST's own figure may have. */
const FIGURE_PREFIX = "/blog/figures/";
const FIGURE_NAME = /^p\d+-[0-9a-f]{8,64}\.png$/;
const FIGURE_CLASS = Object.freeze({ chart: "crow-chart", map: "crow-map" });

/**
 * The most characters of markdown one post body may carry: the blog renderer's own chunk limit
 * (`OWNER_MD_MAX_INPUT`, servers/blog/renderer.js). Over it the renderer no longer renders a document as
 * one piece, so a body that fits is the promise this publisher makes.
 */
export const BODY_MAX_INPUT = OWNER_MD_MAX_INPUT;

/** A `#rgb`/`#rrggbb` colour: what the blog's renderer may be handed as a fixed fill. */
const HEX_COLOR = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;

/* ------------------------------------------------------------------------------ the chart subset */

/** The mark types the blog's renderer can draw. */
const MARK_KINDS = Object.freeze({ bar: "bar", line: "line", point: "scatter" });

/** Top-level spec keys that are not a chart at all, with the word the refusal uses. */
const REFUSED_TOP = Object.freeze({
  layer: "a layered chart",
  concat: "a concatenated chart",
  hconcat: "a concatenated chart",
  vconcat: "a concatenated chart",
  facet: "a faceted chart",
  repeat: "a repeated chart",
  spec: "a nested chart",
  datasets: "a named dataset",
  projection: "a projected chart",
});

/**
 * Top-level keys this mapper ignores because they cannot change what the picture shows (a schema hint, a
 * view size the figure overrides, a background, text). Anything else is refused by name: a spec is judged
 * whole, never "what this version happened to read".
 */
const IGNORED_TOP = Object.freeze(new Set([
  "$schema", "name", "description", "title", "width", "height", "background", "padding", "autosize",
  "usermeta", "config", "data", "mark", "encoding",
]));

/** The encoding channels understood, and the settings each may carry. */
const CHANNEL_KEYS = Object.freeze({
  x: new Set(["field", "type", "sort", "title", "axis", "format"]),
  y: new Set(["field", "type", "sort", "title", "axis", "format"]),
  color: new Set(["field", "type", "scale", "legend", "title", "axis", "format"]),
  // An offset channel is the grouped bar's group: the bars sit side by side along the category axis.
  xOffset: new Set(["field", "type", "sort", "title", "axis", "format"]),
  yOffset: new Set(["field", "type", "sort", "title", "axis", "format"]),
});

/** The encoding channels that are a different chart than the one this module can draw. */
const REFUSED_CHANNELS = Object.freeze({
  theta: "a pie chart (an angular channel)",
  radius: "a radial chart",
  row: "a faceted chart",
  column: "a faceted chart",
  facet: "a faceted chart",
  shape: "a shape channel",
  size: "a size channel",
  opacity: "an opacity channel",
  detail: "a detail channel",
  order: "a line ordering",
  text: "a text layer",
  href: "a link channel",
});

/** A plain object (never null, an array, or a scalar). */
function isPlainObject(value) {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

/** A field channel's own refusals, checked before its keys. */
function channelFieldRefusal(channel, name) {
  if (Array.isArray(channel)) return `the ${name} channel names more than one field`;
  if (channel == null || typeof channel !== "object") return `the ${name} channel names no field`;
  if (Object.hasOwn(channel, "aggregate")) return `the ${name} channel aggregates its field`;
  if (Object.hasOwn(channel, "bin")) return `the ${name} channel bins its field`;
  if (Object.hasOwn(channel, "timeUnit")) return `the ${name} channel uses a time unit`;
  if (Object.hasOwn(channel, "condition")) return `the ${name} channel carries a condition`;
  if (Object.hasOwn(channel, "value") || Object.hasOwn(channel, "datum")) {
    return `the ${name} channel carries a literal value, not a field`;
  }
  if (typeof channel.field !== "string" || !channel.field.trim()) return `the ${name} channel names no field`;
  if (typeof channel.type !== "string" || !channel.type) return `the ${name} channel names no type`;
  return null;
}

/**
 * The row key a Vega-Lite `field` value reads: exactly the rule the report's `chart` block uses to decide
 * which columns travel with a chart (`servers/gateway/reports/blocks/present/chart.js`, `rowKey`). The
 * backslash escapes come off, and an UNESCAPED `.` or `[` starts a nested path, so only the segment before it
 * names the row's own key — which is the key the figure must be drawn from.
 */
function rowKeyOf(field) {
  const escapers = new Set([".", "[", "]", "\\"]);
  let key = "";
  for (let index = 0; index < field.length; index += 1) {
    const character = field[index];
    if (character === "\\" && index + 1 < field.length && escapers.has(field[index + 1])) {
      key += field[index + 1];
      index += 1;
      continue;
    }
    if (character === "." || character === "[") break;
    key += character;
  }
  return key;
}

/** The colour map a colour scale names, or a refusal: only a domain/range pair of strings is drawable. */
function colorMapOf(scale) {
  if (scale === undefined) return { colorMap: null };
  if (scale == null || typeof scale !== "object" || Array.isArray(scale)) {
    return { refused: "the colour scale is not a domain/range pair" };
  }
  const domain = scale.domain;
  const range = scale.range;
  if (!Array.isArray(domain) || !Array.isArray(range) || domain.length === 0
    || domain.length !== range.length) {
    return { refused: "the colour scale is not a domain/range pair of the same length" };
  }
  const colorMap = {};
  for (let index = 0; index < domain.length; index += 1) {
    const value = domain[index];
    const colour = range[index];
    if (typeof value !== "string" || !value || typeof colour !== "string" || !HEX_COLOR.test(colour)) {
      return { refused: "the colour scale is not a domain/range pair of colour strings" };
    }
    colorMap[value] = colour;
  }
  return { colorMap };
}

/** The inline data a spec carries, or a refusal (a spec may carry none: the block adds it at run time). */
function inlineDataOf(data) {
  if (data === undefined) return { values: null };
  if (data == null || typeof data !== "object" || Array.isArray(data)) {
    return { refused: "the chart's data is not inline values" };
  }
  for (const key of Object.keys(data)) {
    if (key === "values") continue;
    if (key === "url") return { refused: "the chart points at a URL instead of carrying its data inline" };
    return { refused: `the chart's data carries "${key}", which this renderer cannot read` };
  }
  if (!Array.isArray(data.values)) return { refused: "the chart's data carries no inline values" };
  return { values: data.values };
}

/**
 * The `lookup` step a fold may be followed by: a table of labels for the folded columns, inline.
 *
 * Exactly Vega-Lite's `{lookup, from: {data: {values}, key, fields: [<one label field>]}}`, with the lookup
 * and the key naming the fold's own key column, and the labels carried as inline values (a `url` here is a
 * fetch this renderer never makes, so it is refused exactly like a chart's own `data.url`).
 *
 * @param {unknown} step
 * @param {string} keyName the fold's key output name (its `as[0]`)
 * @returns {{labelField: string, labels: Map<string, string>} | {refused: string}}
 */
function lookupStepOf(step, keyName) {
  const refuse = (reason) => ({ refused: reason });
  if (!isPlainObject(step) || !Object.hasOwn(step, "lookup")) {
    return refuse("a transform step is not supported: only the lookup that names the folded columns is drawn");
  }
  for (const key of Object.keys(step)) {
    if (key !== "lookup" && key !== "from") return refuse(`the lookup transform's "${key}" setting is not supported`);
  }
  if (typeof step.lookup !== "string" || rowKeyOf(step.lookup) !== keyName) {
    return refuse("the lookup transform reads a column the fold does not produce");
  }
  const from = step.from;
  if (!isPlainObject(from)) return refuse("the lookup transform reads no table");
  for (const key of Object.keys(from)) {
    if (key !== "data" && key !== "key" && key !== "fields") return refuse(`the lookup's "${key}" setting is not supported`);
  }
  if (typeof from.key !== "string" || rowKeyOf(from.key) !== keyName) {
    return refuse("the lookup transform reads a key the fold does not produce");
  }
  const data = from.data;
  if (!isPlainObject(data) || Object.keys(data).length !== 1 || !Array.isArray(data.values)) {
    return refuse("the lookup transform reads no inline values");
  }
  const fields = from.fields;
  if (!Array.isArray(fields) || fields.length !== 1 || typeof fields[0] !== "string" || !fields[0]) {
    return refuse("the lookup transform copies more than one column");
  }
  const labelField = rowKeyOf(fields[0]);
  const labels = new Map();
  for (const entry of data.values) {
    if (!isPlainObject(entry)) return refuse("the lookup transform's table is not a list of rows");
    const key = entry[keyName];
    if (typeof key !== "string" || !key) return refuse("the lookup transform's table has a row with no key");
    const label = entry[labelField];
    if (label !== undefined && (typeof label !== "string" || !label)) {
      return refuse("the lookup transform's label is not text");
    }
    const name = rowKeyOf(key);
    // Vega-Lite's lookup joins on its key and takes the FIRST matching row, so a later row for the same key
    // never renames a dataset.
    if (!labels.has(name)) labels.set(name, label ?? null);
  }
  return { labelField, labels };
}

/**
 * The transform one chart may carry: EXACTLY a `fold` (`as: [key, value]`), optionally followed by the
 * `lookup` that names the folded columns. Every other step, and both the other orders, are refused.
 *
 * This is the shape `chartSpec({type: "grouped_bar", yLabels})` writes (`servers/shared/chart-spec.js`) for
 * a converted case study's grouped bar, so the folded columns are the datasets, in fold order, and the
 * lookup's label names each one.
 *
 * @param {unknown} transform the spec's own `transform`
 * @returns {{fold: {columns: string[], keyName: string, valueName: string, labelField: string|null,
 *   labels: string[]}} | {refused: string}}
 */
function foldTransformOf(transform) {
  const refuse = (reason) => ({ refused: reason });
  const steps = Array.isArray(transform) ? transform : [transform];
  if (steps.length === 0 || steps.length > 2) {
    return refuse("a transform step is not supported: only a fold and the lookup that names it are drawn");
  }
  const foldStep = steps[0];
  if (!isPlainObject(foldStep) || !Object.hasOwn(foldStep, "fold")) {
    return refuse("a transform step is not supported: only a fold and the lookup that names it are drawn");
  }
  for (const key of Object.keys(foldStep)) {
    if (key !== "fold" && key !== "as") return refuse(`the fold transform's "${key}" setting is not supported`);
  }
  const folded = foldStep.fold;
  if (!Array.isArray(folded) || folded.length === 0) return refuse("the fold transform folds no column");
  const columns = [];
  for (const column of folded) {
    if (typeof column !== "string" || !column) return refuse("the fold transform names a column that is not text");
    columns.push(rowKeyOf(column));
  }
  if (new Set(columns).size !== columns.length) return refuse("the fold transform folds one column twice");
  const as = foldStep.as;
  if (!Array.isArray(as) || as.length !== 2 || as.some((name) => typeof name !== "string" || !name)) {
    return refuse("the fold transform does not name its two output columns");
  }
  const [keyName, valueName] = as;
  if (keyName === valueName) return refuse("the fold transform names its two output columns the same");

  let labelField = null;
  const byKey = new Map();
  if (steps.length === 2) {
    const parsed = lookupStepOf(steps[1], keyName);
    if (parsed.refused) return parsed;
    labelField = parsed.labelField;
    for (const [key, label] of parsed.labels) byKey.set(key, label);
  }
  return { fold: { columns, keyName, valueName, labelField, labels: columns.map((column) => byKey.get(column) ?? column) } };
}

/** The fields a fold produces: its key column, plus the label column a lookup copied in (when there is one). */
function foldGroupsOf(fold) {
  return [fold.keyName, fold.labelField].filter((field) => typeof field === "string" && field);
}

/**
 * Map one chart block's Vega-Lite spec onto the blog renderer's `renderChart` config.
 *
 * The spec is the one a recipe's `chart` block stores (the AUTHORED one, before the run writes its rows in),
 * so carrying no `data` is normal; a spec that does carry data must carry it inline.
 *
 * @param {object} spec
 * @returns {{config: object, title: string, rows: object[]|null} | {refused: string}}
 */
export function chartConfigFromSpec(spec) {
  const refuse = (reason) => ({ refused: reason });
  if (spec == null || typeof spec !== "object" || Array.isArray(spec)) {
    return refuse("the chart's spec is not an object");
  }

  for (const key of Object.keys(spec)) {
    // The transform is read in ONE place, below: exactly a fold, and the lookup that names its columns.
    if (key === "transform") continue;
    if (Object.hasOwn(REFUSED_TOP, key)) return refuse(`${REFUSED_TOP[key]} is not supported`);
    if (!IGNORED_TOP.has(key)) return refuse(`the chart's "${key}" setting is not supported`);
  }

  // THE TRANSFORM, when the spec has one: the fold (and the lookup that names its columns) a grouped bar
  // is written as. Every other step, and every other order, is refused — never approximated.
  let fold = null;
  if (spec.transform !== undefined) {
    const parsed = foldTransformOf(spec.transform);
    if (parsed.refused) return refuse(parsed.refused);
    fold = parsed.fold;
  }

  const data = inlineDataOf(spec.data);
  if (data.refused) return refuse(data.refused);

  // The title is the figure's alt text (owner data, escaped when the figure is written), so a title that is
  // not text is a refusal rather than a silently missing description.
  let title = "";
  if (spec.title !== undefined) {
    if (typeof spec.title !== "string") return refuse("the chart's title is not text");
    title = spec.title.trim().slice(0, 200);
  }

  // The mark: a string mark is Vega-Lite's own shorthand for `{type: …}`.
  let mark = spec.mark;
  if (typeof mark === "string") mark = { type: mark };
  if (mark == null || typeof mark !== "object" || Array.isArray(mark)) return refuse("the chart names no mark");
  if (typeof mark.type !== "string" || !mark.type) return refuse("the chart names no mark type");
  const kind = MARK_KINDS[mark.type];
  if (!kind) {
    return refuse(`a "${mark.type}" mark (${mark.type === "arc" ? "a pie chart" : "this kind of chart"})`
      + " has no renderer in the blog's chart renderer");
  }
  let markColor = null;
  for (const key of Object.keys(mark)) {
    if (key === "type") continue;
    if (key === "point" && kind === "line") continue; // a line's points are cosmetic; the line is drawn
    if (key === "color" && typeof mark.color === "string") {
      if (!HEX_COLOR.test(mark.color)) return refuse("the mark's colour is not a hex colour");
      markColor = mark.color;
      continue;
    }
    return refuse(`the mark's "${key}" setting is not supported`);
  }

  const encoding = spec.encoding;
  if (encoding == null || typeof encoding !== "object" || Array.isArray(encoding)) {
    return refuse("the chart names no encoding");
  }
  for (const key of Object.keys(encoding)) {
    if (Object.hasOwn(REFUSED_CHANNELS, key)) return refuse(`${REFUSED_CHANNELS[key]} is not supported`);
    // a tooltip only changes what a mouse shows, and a figure has no mouse: it is ignored, not refused.
    if (key === "tooltip") continue;
    if (!Object.hasOwn(CHANNEL_KEYS, key)) return refuse(`the "${key}" channel is not supported`);
  }

  const x = encoding.x;
  const xRefusal = channelFieldRefusal(x, "x");
  if (xRefusal) return refuse(xRefusal);
  const y = encoding.y;
  const yRefusal = channelFieldRefusal(y, "y");
  if (yRefusal) return refuse(yRefusal);
  for (const [name, channel] of [["x", x], ["y", y]]) {
    // A stack is a different picture than bars side by side, and the renderer has none: refused BY NAME.
    if (Object.hasOwn(channel, "stack")) {
      return refuse(`a stacked bar (the ${name} channel's "stack") is not supported`);
    }
    for (const key of Object.keys(channel)) {
      if (!CHANNEL_KEYS[name].has(key)) return refuse(`the ${name} channel's "${key}" setting is not supported`);
    }
    // A sorted axis is drawn in another order than the rows carry: that is a different picture.
    if (channel.sort !== undefined && channel.sort !== null) {
      return refuse(`the ${name} axis is sorted ("${String(channel.sort)}"), which this renderer cannot do`);
    }
  }

  // WHICH WAY THE CHART LIES: a bar is one category axis and one value axis, and which of x and y holds which
  // is the orientation — a quantitative x with a nominal y is the same bar lying down (`indexAxis: "y"`).
  const isCategory = (type) => type === "nominal" || type === "ordinal";
  let horizontal = false;
  if (kind === "bar") {
    if (isCategory(x.type) && y.type === "quantitative") {
      horizontal = false;
    } else if (x.type === "quantitative" && isCategory(y.type)) {
      horizontal = true;
    } else {
      return refuse(`a bar's axes must be one category and one value, not "${x.type}" and "${y.type}"`);
    }
  } else if (kind === "line") {
    if (!["nominal", "ordinal", "quantitative"].includes(x.type)) {
      return refuse(`a line's x channel must be nominal, ordinal or quantitative, not "${x.type}"`);
    }
    if (y.type !== "quantitative") return refuse(`the y channel must be quantitative, not "${y.type}"`);
  } else {
    if (x.type !== "quantitative") return refuse(`a scatter's x channel must be quantitative, not "${x.type}"`);
    if (y.type !== "quantitative") return refuse(`the y channel must be quantitative, not "${y.type}"`);
  }

  // THE OFFSET CHANNEL IS A BAR'S OWN: `xOffset`/`yOffset` place a bar's bars side by side per group, and
  // Vega-Lite accepts the channels on any mark — on a line or a point the offset would be drawn as a plain
  // grouped series, a different picture than the spec asks for. Refused for every other mark, by name.
  if (kind !== "bar") {
    for (const channel of ["xOffset", "yOffset"]) {
      if (encoding[channel] !== undefined) {
        return refuse(`a "${mark.type}" mark cannot be offset: the "${channel}" channel is a bar's own,`
          + " drawing its groups side by side");
      }
    }
  }

  // THE OFFSET CHANNEL: a bar side by side per group is `xOffset` (or `yOffset`, for a bar lying down), and
  // Vega-Lite stores the same field in the colour channel. An offset on the VALUE axis is not a chart this
  // renderer can draw, and an offset with no colour is a grouped bar with nothing to name its groups.
  const offsetName = horizontal ? "yOffset" : "xOffset";
  const strayOffset = horizontal ? "xOffset" : "yOffset";
  if (encoding[strayOffset] !== undefined) {
    return refuse(`a bar cannot offset along its value axis (the "${strayOffset}" channel)`);
  }
  const offset = encoding[offsetName];
  let offsetKey = null;
  if (offset !== undefined) {
    const offsetRefusal = channelFieldRefusal(offset, offsetName);
    if (offsetRefusal) return refuse(offsetRefusal);
    if (!isCategory(offset.type)) {
      return refuse(`the ${offsetName} field must be nominal or ordinal, not "${offset.type}"`);
    }
    for (const key of Object.keys(offset)) {
      if (!CHANNEL_KEYS[offsetName].has(key)) {
        return refuse(`the ${offsetName} channel's "${key}" setting is not supported`);
      }
    }
    offsetKey = rowKeyOf(offset.field);
  }

  // THE FOLD: the folded columns are the datasets, so the only thing the spec may offset by is the fold's
  // own key (or, once the lookup named them, its labels).
  if (fold) {
    if (kind !== "bar" || horizontal) {
      return refuse("a fold transform is drawn only as an upright bar, with its category on x and its value on y");
    }
    if (rowKeyOf(y.field) !== fold.valueName) {
      return refuse(`a fold transform is drawn with the column it folds into ("${fold.valueName}") on y,`
        + ` not "${y.field}"`);
    }
    if (fold.columns.includes(rowKeyOf(x.field))) {
      return refuse(`the x channel is "${x.field}", a column the fold reads, so the fold would draw no category`);
    }
    if (offsetKey === null) {
      return refuse("a fold transform needs its offset channel (xOffset) to group the folded columns");
    }
    if (!foldGroupsOf(fold).includes(offsetKey)) {
      return refuse(`the ${offsetName} channel names "${offset.field}", which the fold does not produce`);
    }
  }

  // THE COLOUR: the group column of a grouped bar (and the field that splits a line into several).
  let colorMap = null;
  let groupKey = null;
  if (encoding.color !== undefined) {
    const color = encoding.color;
    const colorRefusal = channelFieldRefusal(color, "colour");
    if (colorRefusal) return refuse(colorRefusal);
    if (!isCategory(color.type)) {
      return refuse(`the colour field must be nominal or ordinal, not "${color.type}"`);
    }
    for (const key of Object.keys(color)) {
      if (!CHANNEL_KEYS.color.has(key)) return refuse(`the colour channel's "${key}" setting is not supported`);
    }
    const scaled = colorMapOf(color.scale);
    if (scaled.refused) return refuse(scaled.refused);
    colorMap = scaled.colorMap;
    groupKey = rowKeyOf(color.field);
  }

  if (fold) {
    // The datasets are the folded columns whatever the colour names: the colour may be the fold's key or, once
    // a lookup named them, the label each dataset carries. Either way it names the SAME groups.
    if (groupKey !== null && !foldGroupsOf(fold).includes(groupKey)) {
      return refuse(`the colour field names "${encoding.color.field}", which the fold does not produce`);
    }
    const config = {
      chart_type: "grouped_bar",
      x_field: rowKeyOf(x.field),
      y_fields: [...fold.columns],
    };
    // The datasets' names, when a lookup gave them (the renderer uses the column name otherwise).
    if (fold.labelField) config.yLabels = [...fold.labels];
    if (colorMap) config.colorMap = colorMap;
    if (markColor) config.color = markColor;
    if (title) config.title = title;
    return { config, title, rows: data.values };
  }

  if (offsetKey !== null && groupKey === null) {
    return refuse(`a ${offsetName} channel with no colour field cannot say which group each bar belongs to`);
  }
  if (offsetKey !== null && groupKey !== offsetKey) {
    return refuse(`the colour field "${encoding.color.field}" and the ${offsetName} "${offset.field}" name`
      + " different groups, so one bar would have two");
  }

  // The config's own vocabulary: `xCol` is the CATEGORY axis (the one whose labels the chart carries) and
  // `yCol` the value — which for a bar lying down is the reverse of the spec's x and y.
  const category = horizontal ? y : x;
  const value = horizontal ? x : y;
  const config = { type: kind, xCol: rowKeyOf(category.field), yCol: rowKeyOf(value.field) };
  if (groupKey !== null) config.groupCol = groupKey;
  if (colorMap) config.colorMap = colorMap;
  if (horizontal) config.horizontal = true;
  if (markColor) config.color = markColor;
  if (title) config.title = title;
  return { config, title, rows: data.values };
}

/* ------------------------------------------------------------------------------ the figures */

/**
 * The blog's figure name for one POST's PNG: `p<postId>-<sha256(png) first 16 hex>.png`.
 *
 * The `p` is the post name space (see "A NOTE ON THE `p` PREFIX" above): a bare `<digits>-<hash>.png`
 * belongs to a case-study SECTION, and the public route judges those digits as a section id only, so a
 * post's figure must never be written into that space.
 */
export function figureNameOf(postId, png) {
  return `p${postId}-${createHash("sha256").update(png).digest("hex").slice(0, 16)}.png`;
}

/** An attribute value with the five characters that would end it escaped. */
function escapeAttr(value) {
  return String(value ?? "").replace(/[&<>"']/g, (character) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[character]));
}

/** The `<figure>` the blog's owner renderer keeps (its sanitizer allows `figure.crow-chart|crow-map`). */
export function figureHtml(kind, name, title) {
  const cls = kind === "map" ? FIGURE_CLASS.map : FIGURE_CLASS.chart;
  return `<figure class="${cls}"><img src="${FIGURE_PREFIX}${name}" alt="${escapeAttr(title)}"`
    + ` width="${FIGURE_WIDTH}" height="${FIGURE_HEIGHT}"></figure>`;
}

/**
 * The token one DEFERRED figure leaves where its `<figure>` will go (see `renderDashboardBody`'s
 * `deferFigures`). It carries a NUL, the one character a stored section cannot carry, and `nameFigures`
 * replaces every token with the figure's real element once the post id exists.
 */
const FIGURE_TOKEN_PREFIX = "\u0000crow-figure:";

/** The token for figure `index` of one deferred render. */
function figureToken(index) {
  return `${FIGURE_TOKEN_PREFIX}${index}\u0000`;
}

/**
 * Give a DEFERRED render its figures' real names, now that the post id exists.
 *
 * This is the cheap half of `renderDashboardBody`: the PNGs are already drawn (the expensive part, and the
 * part that must never run inside a database transaction), so all this does is name each one
 * `p<postId>-<sha256(png) first 16 hex>.png`, check the name is the shape the blog serves, and put its
 * `<figure>` where the render left the token. It touches no storage and no database.
 *
 * @param {{markdown: string, figures: {blockId: string, png: Buffer, kind: string, title: string}[]}} drawn
 * @param {number} postId
 * @returns {{ok: true, markdown: string, figures: {blockId: string, name: string, key: string,
 *   kind: string, bytes: number, png: Buffer}[]} | {ok: false, blockId: string, reason: string}}
 */
export function nameFigures({ markdown, figures } = {}, postId) {
  if (!Number.isSafeInteger(postId) || postId <= 0) {
    return bodyRefusal("", "the post id is not a positive whole number, so the figures could not be named");
  }
  let body = typeof markdown === "string" ? markdown : "";
  const named = [];
  const drawn = Array.isArray(figures) ? figures : [];
  for (const [index, figure] of drawn.entries()) {
    const png = figure?.png;
    if (!Buffer.isBuffer(png) || png.length === 0) {
      return bodyRefusal(figure?.blockId, "the renderer answered no picture");
    }
    const name = figureNameOf(postId, png);
    if (!FIGURE_NAME.test(name)) {
      return bodyRefusal(figure.blockId, `the figure's name ${name} is not the shape the blog serves`);
    }
    const token = figureToken(index);
    if (!body.includes(token)) {
      return bodyRefusal(figure.blockId, "the figure was drawn but the body carries nowhere to show it");
    }
    body = body.split(token).join(figureHtml(figure.kind, name, figure.title));
    named.push({
      blockId: figure.blockId,
      name,
      key: `figures/${name}`,
      kind: figure.kind,
      bytes: png.length,
      png,
    });
  }
  return { ok: true, markdown: body, figures: named };
}

/** A refusal from the body builder: the block it is about, and why it cannot be published. */
function bodyRefusal(blockId, reason) {
  return { ok: false, blockId: typeof blockId === "string" ? blockId : "", reason };
}

/**
 * The spec one chart section's markdown carries: a single ```vega-lite fence, and nothing else.
 *
 * @param {string} markdown
 * @returns {{ok: true, spec: object} | {ok: false, reason: string}}
 */
function vegaFenceOf(markdown) {
  const match = /^```vega-lite[ \t]*\n([\s\S]*?)\n```[ \t]*$/.exec(String(markdown).trim());
  if (!match) return { ok: false, reason: "the chart's section is not one vega-lite fence" };
  let spec;
  try {
    spec = JSON.parse(match[1]);
  } catch {
    return { ok: false, reason: "the chart's spec is not readable JSON" };
  }
  if (spec == null || typeof spec !== "object" || Array.isArray(spec)) {
    return { ok: false, reason: "the chart's spec is not an object" };
  }
  return { ok: true, spec };
}

/**
 * Where one section's own asset is referred to, as image markdown: `![alt](path)`. The asset paths are the
 * section's own (written by the block that drew it), so a literal search is exact.
 *
 * @returns {{start: number, end: number, alt: string} | null}
 */
function imageReferenceOf(markdown, path) {
  const tail = `](${path})`;
  const at = markdown.indexOf(tail);
  if (at === -1) return null;
  const start = markdown.lastIndexOf("![", at);
  if (start === -1 || start > at) return null;
  return { start, end: at + tail.length, alt: markdown.slice(start + 2, at) };
}

/** The figure one stored picture becomes, or a refusal naming why it cannot be drawn. */
async function figureOf({ blockId, png, postId, kind, title, putFigure, figures, deferFigures }) {
  if (!Buffer.isBuffer(png) || png.length === 0) {
    return bodyRefusal(blockId, "the renderer answered no picture");
  }
  // DEFERRED: name it later. The name needs the post id, and in the create path that id does not exist
  // until the draft row does — so the picture is kept as a buffer and the body carries a token for it.
  if (deferFigures) {
    figures.push({ blockId, png, kind, title });
    return { ok: true, html: figureToken(figures.length - 1) };
  }
  const name = figureNameOf(postId, png);
  if (!FIGURE_NAME.test(name)) {
    return bodyRefusal(blockId, `the figure's name ${name} is not the shape the blog serves`);
  }
  const key = `figures/${name}`;
  try {
    await putFigure(key, png);
  } catch (error) {
    return bodyRefusal(blockId, `the figure could not be stored (${error?.message || error})`);
  }
  figures.push({ blockId, name, key, kind, bytes: png.length });
  return { ok: true, html: figureHtml(kind, name, title) };
}

/** Every image the section's own assets back, as figures; the rest of its markdown is kept as it is. */
async function sectionImagesToFigures({
  section, assets, postId, svgToPng, putFigure, figures, deferFigures,
}) {
  const blockId = typeof section?.blockId === "string" ? section.blockId : "";
  let markdown = typeof section?.markdown === "string" ? section.markdown : "";
  for (const asset of assets) {
    const path = asset && typeof asset.path === "string" ? asset.path : "";
    const contentType = asset && typeof asset.contentType === "string" ? asset.contentType : "";
    if (!path || typeof asset.base64 !== "string") continue;
    const reference = imageReferenceOf(markdown, path);
    if (!reference) continue;
    let png;
    if (contentType === "image/png") {
      png = Buffer.from(asset.base64, "base64");
    } else if (contentType === "image/svg+xml") {
      if (typeof svgToPng !== "function") {
        return bodyRefusal(blockId, "the map cannot be drawn: no SVG renderer was given");
      }
      const rendered = await svgToPng(Buffer.from(asset.base64, "base64").toString("utf8"), {
        width: FIGURE_WIDTH,
      });
      if (!rendered || rendered.ok !== true) {
        // `too_large` is svg-png.js's own size cap, `refused` its own resource rule: either way, no figure.
        return bodyRefusal(blockId, `the map could not be turned into a picture (${rendered?.code || "unknown"})`);
      }
      png = rendered.png;
    } else {
      continue;
    }
    const figure = await figureOf({
      blockId, png, postId, kind: "map", title: reference.alt, putFigure, figures, deferFigures,
    });
    if (!figure.ok) return figure;
    markdown = markdown.slice(0, reference.start) + figure.html + markdown.slice(reference.end);
  }
  // A picture the section still refers to is one this publisher could not draw: publishing the post with a
  // broken image reference (which the blog renderer would drop) is not an option.
  for (const asset of assets) {
    const path = asset && typeof asset.path === "string" ? asset.path : "";
    if (path && imageReferenceOf(markdown, path)) {
      return bodyRefusal(blockId, `the section's picture ${path} is not one this publisher can draw`);
    }
  }
  return { ok: true, markdown };
}

/**
 * One recipe run's sections as one post body.
 *
 * A chart section becomes a PNG figure rendered by the blog's own chart renderer; a section that carries
 * pictures (a choropleth, a map, a layered map) has each picture it refers to turned into a figure; every
 * other section's markdown is kept exactly as the run wrote it. A chart outside the supported subset refuses
 * the WHOLE body, naming the block, so a caller writes nothing at all.
 *
 * @param {{sections: object[], postId?: number, renderChart: Function, svgToPng?: Function,
 *   putFigure?: Function, deferFigures?: boolean, onFigure?: Function}} input `renderChart` draws a chart
 *   (the blog's figure-renderer), `svgToPng` turns a map's SVG into a PNG
 *   (servers/gateway/reports/render/svg-png.js), `putFigure(key, buffer)` stores one figure at
 *   `figures/<name>` in the blog's figures bucket. With `deferFigures` nothing is stored and `postId` is not
 *   needed yet: every picture is drawn and kept as a buffer, the body carries a token where its `<figure>`
 *   goes, and the caller finishes with `nameFigures` once it knows the post id. That is what lets the create
 *   path render with NO database transaction open. `onFigure({figure, blockId, title, config, rows})` is
 *   told about each CHART figure the moment it is drawn, in BOTH modes — `figure` is its 1-based number among
 *   the figures this render drew, so it lines up with the `figures` list the render answers (in
 *   `deferFigures` mode the entry it numbers is the deferred one, still a buffer). A callback that throws is
 *   harmless: a note about a figure must never refuse a body.
 * @returns {Promise<{ok: true, markdown: string, figures: object[], deferred?: boolean} |
 *   {ok: false, blockId: string, reason: string}>}
 */
export async function renderDashboardBody({
  sections, postId, renderChart, svgToPng, putFigure, deferFigures = false, onFigure,
} = {}) {
  if (!deferFigures && (!Number.isSafeInteger(postId) || postId <= 0)) {
    return bodyRefusal("", "the post id is not a positive whole number, so the figures could not be named");
  }
  if (typeof renderChart !== "function") throw new TypeError("renderDashboardBody needs a renderChart function");
  if (!deferFigures && typeof putFigure !== "function") {
    throw new TypeError("renderDashboardBody needs a putFigure function");
  }

  const parts = [];
  const figures = [];
  for (const section of Array.isArray(sections) ? sections : []) {
    const blockId = typeof section?.blockId === "string" ? section.blockId : "";
    const markdown = typeof section?.markdown === "string" ? section.markdown : "";
    // A section whose own text carries the deferred-figure token would take the wrong figure's place: a
    // stored section can carry no NUL, so this is a body that is not one this module wrote.
    if (deferFigures && markdown.includes(FIGURE_TOKEN_PREFIX)) {
      return bodyRefusal(blockId, "the section's text carries the publisher's own figure placeholder");
    }

    if (section?.type === "chart") {
      const fence = vegaFenceOf(markdown);
      if (!fence.ok) return bodyRefusal(blockId, fence.reason);
      const mapped = chartConfigFromSpec(fence.spec);
      if (mapped.refused) return bodyRefusal(blockId, mapped.refused);
      const rows = Array.isArray(fence.spec.data?.values) ? fence.spec.data.values : [];
      let png;
      try {
        png = await renderChart({
          config: mapped.config, rows, width: FIGURE_WIDTH, height: FIGURE_HEIGHT,
        });
      } catch (error) {
        return bodyRefusal(blockId, `the chart renderer failed (${error?.message || error})`);
      }
      const title = mapped.title || mapped.config.yCol || mapped.config.xCol || mapped.config.x_field
        || blockId;
      const figure = await figureOf({
        blockId, png, postId, kind: "chart", title, putFigure, figures, deferFigures,
      });
      if (!figure.ok) return figure;
      parts.push(figure.html);
      if (typeof onFigure === "function") {
        // `figure` is this figure's 1-based number among the ones already drawn (a deferred chart's entry is
        // in that list too). A throwing callback is swallowed on purpose: this is a note about a picture,
        // never a reason to refuse a body.
        try {
          onFigure({ figure: figures.length, blockId, title, config: mapped.config, rows });
        } catch { /* a note about a figure never refuses the body */ }
      }
      continue;
    }

    const assets = Array.isArray(section?.assets) ? section.assets : [];
    if (assets.length) {
      const converted = await sectionImagesToFigures({
        section, assets, postId, svgToPng, putFigure, figures, deferFigures,
      });
      if (!converted.ok) return converted;
      if (converted.markdown.trim()) parts.push(converted.markdown);
      continue;
    }

    if (markdown.trim()) parts.push(markdown);
  }

  return { ok: true, markdown: parts.join("\n\n"), figures, deferred: deferFigures };
}

/**
 * Whether a body is over the blog renderer's own limit, as the sentence a refusal prints (null when it fits).
 *
 * @param {string} markdown
 * @returns {string|null}
 */
export function bodySizeRefusal(markdown) {
  const length = typeof markdown === "string" ? markdown.length : 0;
  if (length <= BODY_MAX_INPUT) return null;
  return `the post body would be ${length} characters, over the blog renderer's ${BODY_MAX_INPUT}-character`
    + " limit (OWNER_MD_MAX_INPUT, servers/blog/renderer.js)";
}