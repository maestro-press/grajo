/**
 * Blog figure renderer — static PNGs for case-study chart/map sections.
 *
 * Used by `crow_data_case_study_publish` (8.3) and `crow_data_case_study_
 * rerender_figures` (8.6). The PNG is the fallback for RSS readers,
 * JS-disabled browsers, and social-card previews; the interactive
 * Chart.js / Leaflet widget (hydrated by 8.5) is the primary experience.
 *
 * Hybrid runtime:
 *   - Charts → Chart.js + @napi-rs/canvas (Node-native, single source of
 *     color config with the browser Chart.js path).
 *   - Maps → shells out to scripts/build_section_map.py (matplotlib +
 *     geopandas). Headless Leaflet in Node would require either jsdom or
 *     re-implementing projection/path drawing with d3-geo; shelling to
 *     matplotlib reuses the project's existing thesis-figure toolchain.
 *
 * The module returns raw PNG buffers. The caller is responsible for
 * upload (s3-client.uploadObject) and cache-key management. This keeps
 * figure-renderer pure/unit-testable.
 */

import { spawn } from "node:child_process";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

import Chart from "chart.js/auto";
import { drawPoint } from "chart.js/helpers";
import { createCanvas, GlobalFonts } from "@napi-rs/canvas";

const __dirname = dirname(fileURLToPath(import.meta.url));
const COLORS = JSON.parse(readFileSync(join(__dirname, "figure-colors.json"), "utf8"));

// ── Fonts ────────────────────────────────────────────────────────────
//
// THE BUG THIS BLOCK EXISTS FOR (live evidence, 2026-12-07): every figure the case-study republish wrote
// (94 PNGs) showed ALL of its text — axis ticks, category labels, the legend, the title — as rows of empty
// boxes. Not a chart.js problem: on the same host a direct canvas test drew boxes for chart.js's default
// family string (`"Helvetica Neue", "Helvetica", "Arial", sans-serif`), for `24px sans-serif` and for
// `24px Arial`, while `24px Liberation Sans` and `24px DejaVu Sans` drew correct text. skia resolves the
// generic/alias name to a family WITHOUT Latin glyphs, and `GlobalFonts.families` (220 families on that
// host) is the only reliable answer to "is this family really here?". So: pick a family by exact name
// from a fixed preference list, name it explicitly everywhere text is drawn, and REFUSE (`NO_FIGURE_FONT`)
// rather than silently ship boxes when none of the list is installed.

/** The families a figure may be drawn with, best Latin coverage first. */
export const FIGURE_FONT_PREFERENCES = Object.freeze([
  "Liberation Sans",
  "DejaVu Sans",
  "Noto Sans",
  "Arial",
  "Helvetica",
]);

/** The installed family names, as plain strings. A TEST SEAM overrides this (see setFigureFontFamilies). */
let installedFigureFamilies = () => GlobalFonts.families.map((entry) => entry.family);

/** The family chosen on first use, cached: the font list does not change at runtime. */
let chosenFigureFamily = null;

/**
 * The refusal: the box has no font a figure can be drawn with, so drawing one would mean drawing boxes.
 *
 * @returns {Error & {code: "NO_FIGURE_FONT"}}
 */
function noFigureFontError() {
  const error = new Error(
    "No figure font is installed: blog figures need one of "
      + `${FIGURE_FONT_PREFERENCES.join(", ")} in @napi-rs/canvas's own font list, and none is there.`
      + " Drawing now would render every label as empty boxes.",
  );
  error.code = "NO_FIGURE_FONT";
  return error;
}

/**
 * The family every figure's text is drawn with: the FIRST preference present in `GlobalFonts.families`
 * (exact family-name match), computed once and cached.
 *
 * @returns {string}
 * @throws {Error & {code: "NO_FIGURE_FONT"}} when none of FIGURE_FONT_PREFERENCES is installed
 */
export function figureFontFamily() {
  if (chosenFigureFamily !== null) return chosenFigureFamily;
  const installed = new Set(installedFigureFamilies().map((name) => String(name)));
  const found = FIGURE_FONT_PREFERENCES.find((name) => installed.has(name));
  if (!found) throw noFigureFontError();
  chosenFigureFamily = found;
  return found;
}

/**
 * The chosen family as a CSS font string names it — QUOTED, because a family name with a space is only a
 * family name inside quotes (`bold 32px "Liberation Sans"`).
 *
 * @returns {string} e.g. `"Liberation Sans"`
 */
export function figureFontFamilyCss() {
  return `"${figureFontFamily()}"`;
}

/**
 * A TEST SEAM over the installed-family lookup, for the two things a test cannot arrange on a real box: no
 * preferred font at all, and a different preference winning. Production never calls this.
 *
 * @param {string[]|null} families the family names to pretend are installed; null/undefined restores the
 *   real @napi-rs/canvas list
 * @returns {() => void} restores the lookup and the cached choice that were in force before the call
 */
export function setFigureFontFamilies(families) {
  const previousSource = installedFigureFamilies;
  const previousChoice = chosenFigureFamily;
  if (families == null) {
    installedFigureFamilies = () => GlobalFonts.families.map((entry) => entry.family);
  } else {
    const list = [...families].map((name) => String(name));
    installedFigureFamilies = () => list;
  }
  chosenFigureFamily = null;
  // Chart's own default family was derived from the family this module chose, so a new list makes that
  // cached default stale: reset it so the next render re-applies the default from the NEW list (otherwise
  // Chart.defaults.font.family would keep naming a family the new list does not offer).
  chartFontDefaultSet = false;
  return () => {
    installedFigureFamilies = previousSource;
    chosenFigureFamily = previousChoice;
    // The restored list may choose another family (or none at all), and a render may have applied the
    // override's family in the meantime: re-derive the default rather than trusting the old flag.
    chartFontDefaultSet = false;
  };
}

/**
 * Set chart.js's OWN default family once (its built-in default is the alias string that drew the boxes).
 * The explicit `font` objects below are what really matters; this covers anything chart.js draws that the
 * renderer did not configure itself. Called at module load, but never allowed to throw: a box with no
 * figure font fails LOUDLY in renderChart/renderMap/the placeholder instead of at import time.
 */
let chartFontDefaultSet = false;
function applyChartFontDefault() {
  const family = figureFontFamily();
  if (!chartFontDefaultSet) {
    Chart.defaults.font.family = family;
    chartFontDefaultSet = true;
  }
  return family;
}
try {
  applyChartFontDefault();
} catch {
  // No usable font on this box: every render path below refuses with NO_FIGURE_FONT.
}

// ── Series marks: a multi-series chart reads WITHOUT colour ──────────
//
// OWNER REQUEST: the owner is colourblind. A chart with two or more series used to tell them apart by
// COLOUR ALONE (`COLORS.chart_palette`), so a five-district line chart, or a blue-vs-red grouped bar, was
// unreadable to him. Every series now carries a second, NON-COLOUR cue, at the SAME index everywhere
// (legend included):
//
//   - a LINE series: a dash pattern (`SERIES_DASHES`) and a point shape (`SERIES_SHAPES`), with a point
//     big enough to see; the series is ALSO labelled at its last point (LINE_END_LABEL_PLUGIN), and its
//     legend item draws a short LINE SAMPLE in that dash, with the shape on it (SERIES_LEGEND_PLUGIN).
//   - a POINT/scatter series: the point shape, in the legend too — alone, at the chart's point radius.
//   - a BAR series: a fill PATTERN (`SERIES_PATTERNS`) over its colour, plus a solid 1.5px edge.
//
// Colour stays as a redundant cue. A SINGLE-series chart is untouched: there is nothing to tell apart, and
// its chart.js config must stay exactly what it was. The three lists hold eight clearly distinct styles,
// and the index wraps (`%`) past that: a 9th series reads like the 1st and differs by colour only, which is
// what `seriesStyleWarning` says out loud (the end labels and the legend carry it from there).

/** The line dash patterns, by series index. Index 0 is the solid line. */
export const SERIES_DASHES = Object.freeze([
  Object.freeze([]),
  Object.freeze([8, 4]),
  Object.freeze([2, 3]),
  Object.freeze([12, 4, 2, 4]),
  Object.freeze([4, 4]),
  Object.freeze([1, 4]),
  // Added after the first six (which keep their look): a long dash with a dot, then tight short dashes.
  Object.freeze([10, 3, 2, 3]),
  Object.freeze([6, 2]),
]);

/**
 * The point shapes, by series index (chart.js `pointStyle` names). The first six are the original list; the
 * two added ones are the remaining chart.js styles that still read clearly at radius 5: `cross` is the +
 * that `crossRot` turns into an ×, and `rectRounded` is a smaller squircle (the test draws all eight at
 * radius 5 and checks that no two paint the same pixels).
 */
export const SERIES_SHAPES = Object.freeze([
  "circle", "triangle", "rect", "rectRot", "star", "crossRot", "cross", "rectRounded",
]);

/** The bar fill patterns, by series index. Index 0 is the solid fill. */
export const SERIES_PATTERNS = Object.freeze([
  "solid",
  "diagonal",
  "dots",
  "cross-hatch",
  "horizontal",
  "vertical",
  // Added after the first six: the diagonal the other way, and a checkerboard.
  "reverse-diagonal",
  "checker",
]);

/**
 * How many series can be told apart by the non-colour cues: the shortest of the three style lists (the index
 * names one entry in EACH list). Past it the styles repeat, so the extra series differ by colour only —
 * `seriesStyleWarning` is the sentence that says so.
 */
export const SERIES_STYLE_LIMIT = Math.min(
  SERIES_DASHES.length,
  SERIES_SHAPES.length,
  SERIES_PATTERNS.length,
);

/**
 * The warning a chart with more series than `SERIES_STYLE_LIMIT` carries, or null when every series has a
 * style of its own. It is a WARNING: the renderer draws the chart anyway (an extra series differing only by
 * colour is a lesser evil than no figure at all), and a caller that prints it never refuses a publish.
 *
 * @param {{type?: string, data?: {datasets?: object[]}}|null} config a chart.js config, as
 *   `buildChartJsConfig` returns it
 * @returns {string|null} one line of English, or null
 */
export function seriesStyleWarning(config) {
  const datasets = config?.data?.datasets;
  if (!Array.isArray(datasets)) return null;
  const count = datasets.length;
  if (count <= SERIES_STYLE_LIMIT) return null;
  const repeated = SERIES_STYLE_LIMIT + 1;
  const lineTail = config?.type === "line" ? " (each line's end label still names it)" : "";
  return `this chart has ${count} series; series ${repeated} and later repeat an earlier style,`
    + ` so they differ by colour only${lineTail}`;
}

/** A line series' end label is capped at this many characters (then "…"). */
export const LINE_END_LABEL_MAX_CHARS = 28;

/** The px size of a line series' end label (and of its legend text). */
export const LINE_END_LABEL_FONT_SIZE = 13;

/** The id of the plugin that writes each line series' label at its last point. */
export const LINE_END_LABEL_PLUGIN_ID = "blog_figure_line_end_labels";

/**
 * The style index a series uses: its 0-based dataset index, wrapped past the end of the style lists (so
 * the 9th series is drawn like the 1st).
 *
 * @param {number} index the dataset's index
 * @returns {number} an index into SERIES_DASHES / SERIES_SHAPES / SERIES_PATTERNS
 */
export function seriesStyleIndex(index) {
  const count = SERIES_STYLE_LIMIT;
  const n = Number(index);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.trunc(n) % count;
}

/** Every bar pattern is painted from a tile this many px square, repeated. */
const PATTERN_TILE_SIZE = 10;

/** Set on a pattern object to keep its tile canvas alive as long as the pattern is used. */
const PATTERN_TILE_CANVAS = Symbol("blogFigurePatternTile");

/** A scratch context, only ever used to BUILD patterns (a pattern is not tied to the ctx that made it). */
const patternScratchContext = createCanvas(PATTERN_TILE_SIZE, PATTERN_TILE_SIZE).getContext("2d");

/** A TEST SEAM over "createPattern works here" — production never calls it. */
let figurePatternsSupported = true;
let patternFallbackLogged = false;

/**
 * Pretend the runtime has (or has not) `createPattern`, to pin the documented fallback. Production never
 * calls this.
 *
 * @param {boolean} supported
 * @returns {() => void} restores the previous setting
 */
export function setFigurePatternSupport(supported) {
  const previous = figurePatternsSupported;
  figurePatternsSupported = supported !== false;
  return () => { figurePatternsSupported = previous; };
}

/** Did a bar pattern fall back to a solid fill (the one warning already logged)? */
export function figurePatternFallbackLogged() {
  return patternFallbackLogged;
}

/**
 * A colour string as `{r, g, b, a}` (0-255, alpha 0-1), or null when it is not one of the shapes the
 * palette / a `colorMap` uses (`#rgb`, `#rrggbb`, `rgb(...)`, `rgba(...)`).
 *
 * @param {unknown} value
 * @returns {{r: number, g: number, b: number, a: number}|null}
 */
function parseFigureColor(value) {
  if (typeof value !== "string") return null;
  const text = value.trim();
  const hex = /^#([0-9a-f]{3,8})$/i.exec(text);
  if (hex) {
    const digits = hex[1];
    const expand = (d) => parseInt(d.length === 1 ? d + d : d, 16);
    if (digits.length === 3 || digits.length === 4) {
      return {
        r: expand(digits[0]), g: expand(digits[1]), b: expand(digits[2]),
        a: digits.length === 4 ? expand(digits[3]) / 255 : 1,
      };
    }
    if (digits.length === 6 || digits.length === 8) {
      return {
        r: expand(digits.slice(0, 2)), g: expand(digits.slice(2, 4)), b: expand(digits.slice(4, 6)),
        a: digits.length === 8 ? expand(digits.slice(6, 8)) / 255 : 1,
      };
    }
    return null;
  }
  const rgb = /^rgba?\(\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,\s*([0-9.]+)\s*(?:,\s*([0-9.]+)\s*)?\)$/i.exec(text);
  if (!rgb) return null;
  const clamp = (n, max) => Math.min(Math.max(n, 0), max);
  return {
    r: clamp(Number(rgb[1]), 255),
    g: clamp(Number(rgb[2]), 255),
    b: clamp(Number(rgb[3]), 255),
    a: rgb[4] === undefined ? 1 : clamp(Number(rgb[4]), 1),
  };
}

/** The opaque form of a series colour (`rgba(…, 0.85)` → `rgba(…, 1)`), for a bar's edge. */
function opaqueFigureColor(value) {
  return typeof value === "string" ? value.replace(/0\.85\)$/, "1)") : value;
}

/** The tile paints the series colour LIGHT and its ink DARK, so the pattern reads at a glance. */
function patternInks(colour) {
  const rgb = parseFigureColor(colour);
  if (!rgb) return { base: colour, ink: COLORS.chart_text };
  const dark = (channel) => Math.round(channel * 0.55);
  return {
    base: `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, 0.45)`,
    ink: `rgba(${dark(rgb.r)}, ${dark(rgb.g)}, ${dark(rgb.b)}, 0.95)`,
  };
}

/** Paint one pattern tile (10x10) for `kind`, or null for the solid fill. */
function paintPatternTile(kind, colour) {
  if (kind === "solid") return null;
  const inks = patternInks(colour);
  const size = PATTERN_TILE_SIZE;
  const tile = createCanvas(size, size);
  const ctx = tile.getContext("2d");
  ctx.fillStyle = inks.base;
  ctx.fillRect(0, 0, size, size);
  ctx.strokeStyle = inks.ink;
  ctx.fillStyle = inks.ink;
  ctx.lineWidth = 2;
  ctx.lineCap = "butt";
  const diagonalDown = () => {
    ctx.beginPath();
    ctx.moveTo(-2, size + 2); ctx.lineTo(size + 2, -2);
    ctx.moveTo(-2, 2); ctx.lineTo(2, -2);
    ctx.moveTo(size - 2, size + 2); ctx.lineTo(size + 2, size - 2);
    ctx.stroke();
  };
  const lines = (horizontal) => {
    ctx.beginPath();
    for (const at of [2.5, 7.5]) {
      if (horizontal) { ctx.moveTo(0, at); ctx.lineTo(size, at); }
      else { ctx.moveTo(at, 0); ctx.lineTo(at, size); }
    }
    ctx.stroke();
  };
  switch (kind) {
    case "diagonal":
      diagonalDown();
      break;
    case "dots":
      ctx.beginPath();
      ctx.arc(2.5, 2.5, 1.8, 0, Math.PI * 2);
      ctx.arc(7.5, 7.5, 1.8, 0, Math.PI * 2);
      ctx.fill();
      break;
    case "cross-hatch":
      diagonalDown();
      ctx.beginPath();
      ctx.moveTo(-2, -2); ctx.lineTo(size + 2, size + 2);
      ctx.moveTo(-2, size - 2); ctx.lineTo(2, size + 2);
      ctx.moveTo(size - 2, -2); ctx.lineTo(size + 2, 2);
      ctx.stroke();
      break;
    case "horizontal":
      lines(true);
      break;
    case "vertical":
      lines(false);
      break;
    case "reverse-diagonal":
      // The other way up: the ink runs from bottom-left to top-right.
      ctx.beginPath();
      ctx.moveTo(-2, -2); ctx.lineTo(size + 2, size + 2);
      ctx.moveTo(-2, size - 2); ctx.lineTo(2, size + 2);
      ctx.moveTo(size - 2, -2); ctx.lineTo(size + 2, 2);
      ctx.stroke();
      break;
    case "checker":
      // A checkerboard: two of the tile's four quadrants in the series' ink.
      ctx.fillRect(0, 0, size / 2, size / 2);
      ctx.fillRect(size / 2, size / 2, size / 2, size / 2);
      break;
    default:
      return null;
  }
  return tile;
}

/**
 * The documented fallback: one warning (per process) and the bar keeps its solid colour.
 *
 * @param {unknown} reason why a pattern could not be made
 */
function warnPatternFallback(reason) {
  if (patternFallbackLogged) return;
  patternFallbackLogged = true;
  console.warn(
    "[blog-figure] bar fill patterns are unavailable here ("
      + `${reason?.message ?? reason}); series bars keep their solid colour`,
  );
}

/**
 * A repeatable fill pattern for one bar series, or null when the runtime cannot make one (the documented
 * fallback: the bar keeps its solid colour, one warning is logged, nothing throws).
 *
 * @param {string} kind one of SERIES_PATTERNS (other than "solid")
 * @param {string} colour the series' colour
 * @returns {object|null} a CanvasPattern chart.js accepts as `backgroundColor`
 */
function buildSeriesPattern(kind, colour) {
  if (!figurePatternsSupported) {
    warnPatternFallback("createPattern is not available");
    return null;
  }
  try {
    const tile = paintPatternTile(kind, colour);
    if (!tile) return null;
    if (typeof patternScratchContext.createPattern !== "function") {
      throw new Error("createPattern is not available");
    }
    const pattern = patternScratchContext.createPattern(tile, "repeat");
    if (!pattern) throw new Error("createPattern returned nothing");
    // chart.js decides "is this a pattern or a gradient?" by `value.toString()`; @napi-rs/canvas's
    // CanvasPattern has no `Symbol.toStringTag` of its own, so it answers "[object Object]" and chart.js
    // would try to parse it as a colour. Naming the tag makes chart.js pass it straight to `fillStyle`.
    Object.defineProperty(pattern, Symbol.toStringTag, { value: "CanvasPattern", configurable: true });
    // Keep the tile canvas alive for as long as the pattern can be drawn from it.
    Object.defineProperty(pattern, PATTERN_TILE_CANVAS, { value: tile });
    return pattern;
  } catch (error) {
    warnPatternFallback(error);
    return null;
  }
}

/** The text of one series' end label: the series' own label, capped at LINE_END_LABEL_MAX_CHARS. */
function endLabelText(label) {
  const text = String(label ?? "").trim();
  if (!text) return "";
  return text.length > LINE_END_LABEL_MAX_CHARS
    ? `${text.slice(0, LINE_END_LABEL_MAX_CHARS - 1)}…`
    : text;
}

/** The CSS font of an end label (and of the legend text), in the family the renderer resolved. */
function endLabelFont() {
  return `${LINE_END_LABEL_FONT_SIZE}px ${figureFontFamilyCss()}`;
}

/** A scratch context, only ever used to MEASURE label text for the layout's right padding. */
const labelMeasureContext = createCanvas(8, 8).getContext("2d");

/**
 * How wide the right layout padding must be so the longest end label fits beside the last point.
 *
 * @param {Array<object>} datasets the chart's datasets
 * @returns {number} px (0 when no dataset has a label)
 */
function lineEndLabelPadding(datasets) {
  const font = endLabelFont();
  labelMeasureContext.font = font;
  let widest = 0;
  for (const dataset of datasets) {
    const text = endLabelText(dataset?.label);
    if (!text) continue;
    widest = Math.max(widest, labelMeasureContext.measureText(text).width);
  }
  return widest > 0 ? Math.ceil(widest) + 8 : 0;
}

/** The solid colour a series is drawn (and labelled) in. */
function seriesSolidColor(dataset) {
  if (typeof dataset?.borderColor === "string") return dataset.borderColor;
  if (typeof dataset?.backgroundColor === "string") return opaqueFigureColor(dataset.backgroundColor);
  return COLORS.chart_text;
}

/** The last point of a line dataset that carries a real value, or null. */
function lastDrawnPoint(chart, dataset, index) {
  const meta = chart.getDatasetMeta(index);
  if (!meta || meta.hidden || !Array.isArray(meta.data)) return null;
  for (let at = meta.data.length - 1; at >= 0; at -= 1) {
    const element = meta.data[at];
    if (!element) continue;
    const raw = dataset?.data ? dataset.data[at] : null;
    const value = raw && typeof raw === "object" ? raw.y : raw;
    if (value == null || !Number.isFinite(Number(value))) continue;
    if (!Number.isFinite(element.x) || !Number.isFinite(element.y)) continue;
    return element;
  }
  return null;
}

/**
 * Write every line series' label just right of its LAST point, in that series' colour, nudging labels that
 * would overlap apart (and keeping them inside the chart area). The legend stays; this is the glyph cue a
 * colourblind reader needs.
 */
function drawLineEndLabels(chart) {
  const area = chart?.chartArea;
  if (!area) return;
  const datasets = chart.data?.datasets ?? [];
  const labels = [];
  datasets.forEach((dataset, index) => {
    const point = lastDrawnPoint(chart, dataset, index);
    if (!point) return;
    const text = endLabelText(dataset?.label);
    if (!text) return;
    labels.push({ text, x: point.x + 6, y: point.y, colour: seriesSolidColor(dataset) });
  });
  if (labels.length === 0) return;

  const gap = LINE_END_LABEL_FONT_SIZE + 2;
  const top = area.top + LINE_END_LABEL_FONT_SIZE / 2;
  const bottom = area.bottom - LINE_END_LABEL_FONT_SIZE / 2;
  const clamp = (value) => Math.min(Math.max(value, top), bottom);
  labels.sort((a, b) => a.y - b.y);
  for (let i = 0; i < labels.length; i += 1) labels[i].y = clamp(labels[i].y);
  for (let i = 1; i < labels.length; i += 1) labels[i].y = Math.max(labels[i].y, labels[i - 1].y + gap);
  for (let i = labels.length - 2; i >= 0; i -= 1) labels[i].y = Math.min(labels[i].y, labels[i + 1].y - gap);
  for (let i = 0; i < labels.length; i += 1) labels[i].y = clamp(labels[i].y);

  const ctx = chart.ctx;
  ctx.save();
  ctx.font = endLabelFont();
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  for (const label of labels) {
    ctx.fillStyle = label.colour;
    ctx.fillText(label.text, label.x, label.y);
  }
  ctx.restore();
}

/** The per-render plugin that labels each line series at its end (see drawLineEndLabels). */
export const LINE_END_LABEL_PLUGIN = Object.freeze({
  id: LINE_END_LABEL_PLUGIN_ID,
  afterDatasetsDraw: (chart) => drawLineEndLabels(chart),
});

/**
 * The legend items for a multi-series line/point chart: the SAME shape (and the same dash) each series is
 * drawn with, so the legend is a second place to read the cue. `datasetIndex` is what chart.js's own
 * legend click toggles (and it is kept on every item, so the click still hides that series).
 */
function seriesLegendGenerateLabels(chart) {
  return (chart.data?.datasets ?? []).map((dataset, index) => {
    const colour = seriesSolidColor(dataset);
    return {
      text: String(dataset?.label ?? ""),
      fillStyle: colour,
      strokeStyle: colour,
      lineWidth: LEGEND_SAMPLE_LINE_WIDTH,
      lineDash: Array.isArray(dataset?.borderDash) ? [...dataset.borderDash] : [],
      lineDashOffset: 0,
      pointStyle: dataset?.pointStyle,
      hidden: !chart.isDatasetVisible(index),
      datasetIndex: index,
      index,
      textAlign: "left",
    };
  });
}

// ── The line legend's own swatch ────────────────────────────────────
//
// THE BUG THIS BLOCK EXISTS FOR (review of #340): the legend for a LINE chart showed only the point
// shape, never the dash, and chart.js's `pointStyleWidth` drew that shape as a STRETCHED ellipse (its
// x-radius came from the 18px width, its y-radius from the font size), which smeared `rect`, `star` and
// `crossRot` into unreadable blobs. A line series' legend item now draws what the chart draws: a short LINE
// SAMPLE in the series' own dash and colour, with its point shape centred on it at the chart's point radius.
//
// WHO DRAWS WHAT: chart.js's legend still lays the items out, draws the text and owns the click; the labels'
// `pointStyleWidth` reserves the sample's width and `boxHeight: 0` keeps chart.js from drawing a swatch of
// its own (it skips a zero-radius glyph), so SERIES_LEGEND_PLUGIN draws the whole sample on top. A POINT
// chart needs no plugin at all: its legend item is chart.js's own point glyph, at the chart's point radius.

/** How wide (px) a line series' legend sample is — a short line, not the whole box. */
export const LINE_LEGEND_SAMPLE_WIDTH = 28;

/** The stroke width of the sample's line (and of the point's outline). */
const LEGEND_SAMPLE_LINE_WIDTH = 2;

/** The id of the plugin that draws the line legend's samples (see drawLineLegendSamples). */
export const SERIES_LEGEND_PLUGIN_ID = "blog_figure_series_legend";

/** The point radius a line series is drawn with (and its legend shape, so the two match). */
const LINE_POINT_RADIUS = 4;

/** The point radius a point/scatter series is drawn with. */
const POINT_RADIUS = 5;

/**
 * Draw every line series' legend sample: the line (that series' dash, in its colour) and, centred on it, that
 * series' point shape at the same radius the chart draws its points with (never stretched).
 *
 * Called by chart.js as the SERIES_LEGEND_PLUGIN's `afterDraw`, so it runs ON TOP of the legend chart.js has
 * already laid out and written; the hit boxes it reads are the same ones chart.js's click uses.
 */
function drawLineLegendSamples(chart) {
  const legend = chart?.legend;
  const items = legend?.legendItems;
  const boxes = legend?.legendHitBoxes;
  const ctx = chart?.ctx;
  if (!ctx || !Array.isArray(items) || !Array.isArray(boxes) || items.length === 0) return;
  const datasets = chart?.data?.datasets ?? [];
  items.forEach((item, at) => {
    const box = boxes[at];
    if (!box) return;
    const index = Number.isInteger(item?.datasetIndex) ? item.datasetIndex : at;
    const dataset = datasets[index];
    if (!dataset) return;
    const colour = seriesSolidColor(dataset);
    const radius = Math.max(Number(dataset.pointRadius) || 0, LINE_POINT_RADIUS);
    const left = box.left;
    const centreY = box.top + box.height / 2;
    ctx.save();
    ctx.strokeStyle = colour;
    ctx.fillStyle = colour;
    ctx.lineWidth = LEGEND_SAMPLE_LINE_WIDTH;
    ctx.lineCap = "butt";
    ctx.lineDashOffset = 0;
    ctx.setLineDash(Array.isArray(dataset.borderDash) ? [...dataset.borderDash] : []);
    ctx.beginPath();
    ctx.moveTo(left, centreY);
    ctx.lineTo(left + LINE_LEGEND_SAMPLE_WIDTH, centreY);
    ctx.stroke();
    ctx.setLineDash([]);
    drawPoint(ctx, {
      pointStyle: dataset.pointStyle ?? SERIES_SHAPES[0],
      rotation: 0,
      radius,
      borderWidth: LEGEND_SAMPLE_LINE_WIDTH / 2,
    }, left + LINE_LEGEND_SAMPLE_WIDTH / 2, centreY);
    ctx.restore();
  });
}

/** The per-render plugin that draws each line series' legend sample (see drawLineLegendSamples). */
export const SERIES_LEGEND_PLUGIN = Object.freeze({
  id: SERIES_LEGEND_PLUGIN_ID,
  afterDraw: (chart) => drawLineLegendSamples(chart),
});

/**
 * Give a chart.js options object the RIGHT padding the line-end labels need, KEEPING whatever layout it
 * already carries: an existing `layout` and each of its keys survive, a numeric `padding` is expanded to its
 * four sides, and only `right` is raised (never lowered). Nothing happens when no padding is needed.
 *
 * @param {object} options a chart.js options object (its `layout` is replaced, nothing else)
 * @param {number} padding the px the end labels need on the right
 * @returns {object} the same options object
 */
export function mergeLayoutPadding(options, padding) {
  const target = options && typeof options === "object" ? options : {};
  const wanted = Number(padding);
  if (!Number.isFinite(wanted) || wanted <= 0) return target;
  const layout = target.layout && typeof target.layout === "object" && !Array.isArray(target.layout)
    ? target.layout
    : {};
  const existing = layout.padding;
  const sides = typeof existing === "number"
    ? { top: existing, right: existing, bottom: existing, left: existing }
    : (existing && typeof existing === "object" && !Array.isArray(existing) ? { ...existing } : {});
  sides.right = Math.max(Number(sides.right) || 0, wanted);
  target.layout = { ...layout, padding: sides };
  return target;
}

/**
 * Apply the non-colour cues to a chart.js config with TWO OR MORE datasets. A single-series config is
 * returned untouched (its output must stay exactly what it was).
 *
 * @param {object} config the chart.js config buildChartJsConfig just built
 * @param {object} [options]
 * @param {boolean} [options.patterns] false: bars keep solid fills (a test seam)
 * @param {boolean} [options.endLabels] false: no line-end labels and no right padding (a test seam)
 * @returns {object} the same config, decorated
 */
function applySeriesMarks(config, { patterns = true, endLabels = true } = {}) {
  const datasets = config?.data?.datasets;
  if (!Array.isArray(datasets) || datasets.length < 2) return config;

  if (config.type === "bar") {
    datasets.forEach((dataset, index) => {
      const colour = dataset.backgroundColor;
      const styleIndex = seriesStyleIndex(index);
      // The edge keeps the bar's own outline visible ON TOP of the pattern.
      dataset.borderColor = opaqueFigureColor(colour);
      dataset.borderWidth = 1.5;
      if (styleIndex === 0 || !patterns) return;
      const pattern = buildSeriesPattern(SERIES_PATTERNS[styleIndex], colour);
      if (pattern) dataset.backgroundColor = pattern;
    });
    return config;
  }

  // line / scatter: the point shape (and, for a line, the dash) carries the series.
  const line = config.type === "line";
  datasets.forEach((dataset, index) => {
    const styleIndex = seriesStyleIndex(index);
    dataset.pointStyle = SERIES_SHAPES[styleIndex];
    if (line) dataset.borderDash = [...SERIES_DASHES[styleIndex]];
    dataset.pointRadius = Math.max(Number(dataset.pointRadius) || 0, line ? LINE_POINT_RADIUS : POINT_RADIUS);
  });

  const legendLabels = config.options?.plugins?.legend?.labels;
  if (legendLabels) {
    legendLabels.usePointStyle = true;
    legendLabels.generateLabels = seriesLegendGenerateLabels;
    if (line) {
      // A SHORT LINE SAMPLE, at the width the plugin draws it; chart.js reserves that width and draws no
      // glyph of its own (a zero box height means a zero-radius point), so there is nothing to smear.
      legendLabels.pointStyleWidth = LINE_LEGEND_SAMPLE_WIDTH;
      legendLabels.boxHeight = 0;
    } else {
      // A POINT chart's legend is the shape ALONE, drawn by chart.js at the chart's own point radius:
      // `radius = boxHeight * √2 / 2`, so the box is sized from the radius — never `pointStyleWidth`, which
      // is what stretched it into an ellipse.
      const radius = datasets.reduce(
        (widest, dataset) => Math.max(widest, Number(dataset.pointRadius) || 0),
        POINT_RADIUS,
      );
      legendLabels.boxWidth = radius * 2;
      legendLabels.boxHeight = radius * Math.SQRT2;
    }
  }

  if (line) {
    if (endLabels) {
      const padding = lineEndLabelPadding(datasets);
      // MERGED into whatever layout the options already carry, so an existing key is never dropped.
      mergeLayoutPadding(config.options, padding);
    }
    // The legend plugin is on for every multi-series line, labels or not: it IS the legend's swatch.
    config.plugins = endLabels
      ? [LINE_END_LABEL_PLUGIN, SERIES_LEGEND_PLUGIN]
      : [SERIES_LEGEND_PLUGIN];
  }
  return config;
}

const DEFAULT_W = 1200;
const DEFAULT_H = 800;
const PY_SCRIPT = resolve(process.env.HOME || "/root", "spring-2026/scripts/build_section_map.py");

// Map rendering shells out to matplotlib + geopandas, which live in the
// spring-2026 scripts venv. Set BLOG_FIGURE_PYTHON to override (e.g. on
// the crow machine once the same venv is provisioned there). Falls back
// to /usr/bin/python3 — will fail loudly if geopandas isn't available.
const PY_BIN = (() => {
  if (process.env.BLOG_FIGURE_PYTHON) return process.env.BLOG_FIGURE_PYTHON;
  const venvPy = resolve(process.env.HOME || "/root", "spring-2026/scripts/.venv/bin/python");
  return existsSync(venvPy) ? venvPy : "python3";
})();

// ── cacheKey — deterministic fingerprint that includes the query result
// ───────────────────────────────────────────────────────────────────────
// Phase 8 Round 4 bug: earlier design hashed (section_id, config, sql) only.
// When tea_data.db is refreshed, config/sql are unchanged → same hash → stale
// cache → wrong PNG served. The fix is to include the query result in the
// hash so refreshed data invalidates.
//
// For charts: pass the row array from the SQL execution.
// For maps: pass the GeoJSON feature array (same idea — it's what the
// browser renders and matches the snapshot in time).
// Bump when the chart-rendering algorithm changes in a way that affects
// the PNG output for existing configs/data. Browsers cache /blog/figures/*
// with Cache-Control: immutable for a year, so without a new filename
// readers keep seeing stale PNGs. Changing this string forces a new
// cacheKey → new s3 filename → fresh fetch.
// v4-figure-font-2026-12-07: figures now draw text with an installed family (see the font block above).
// v5-series-marks-2026-12-08: a chart with 2+ series carries a non-colour cue per series (dash + point
// shape + end label for lines, a fill pattern for bars), so its PNG changes and its key must too.
// v6-series-legend-2026-12-09: a LINE series' legend item now draws a 28px sample in that series' dash with
// its point shape on it (and a POINT chart's legend shape is no longer stretched), which changes the PNG.
const RENDERER_VERSION = "v6-series-legend-2026-12-09";

export function cacheKey({ sectionId, config, sql, dataDigestInput }) {
  const h = createHash("sha256");
  h.update(String(sectionId));
  h.update("\x1f");
  h.update(JSON.stringify(config ?? null));
  h.update("\x1f");
  h.update(sql || "");
  h.update("\x1f");
  h.update(typeof dataDigestInput === "string" ? dataDigestInput : JSON.stringify(dataDigestInput ?? null));
  h.update("\x1f");
  h.update(RENDERER_VERSION);
  return h.digest("hex").slice(0, 16);
}

export function s3KeyFor(sectionId, key) {
  return `figures/${sectionId}-${key}.png`;
}

// ── Chart renderer (Node, Chart.js) ──────────────────────────────────

export function buildChartJsConfig(sectionConfig, rows, buildOptions = {}) {
  // A multi-series chart gets its non-colour cues from applySeriesMarks; `patterns` / `endLabels` are the
  // seams the tests use to render the same chart with the cue off.
  const { patterns = true, endLabels = true } = buildOptions || {};
  // The dashboard stores two schema variants (reference_chart_config_schema):
  //   1. {type, xCol, yCol, backend_id}                     — bar / scatter
  //   2. {chart_type: 'grouped_bar', x_field, y_fields: []} — grouped bar
  //
  // A chart may LIE DOWN (`horizontal: true`, the same `indexAxis: "y"` a legacy config's `indexAxis`
  // meant): the config's vocabulary does not move — xCol is always the CATEGORY axis (the one whose
  // labels the chart carries) and yCol the value — and Chart.js draws the same labels along y.
  const { chart_type, x_field, y_fields } = sectionConfig || {};
  const horizontal = sectionConfig?.horizontal === true;
  if (chart_type === "grouped_bar" && Array.isArray(y_fields)) {
    // ORDER: Vega-Lite sorts a nominal axis and the colour legend alphabetically by default. This mapping
    // keeps ROW order for the categories and FOLD order for the datasets on purpose — a plain bar already
    // drew its labels in row order, and a figure shows the recipe's own order, not Vega-Lite's default.
    const labels = rows.map((r) => r[x_field]);
    // A folded bar may name its datasets (the lookup that maps each folded column to the author's label);
    // without names the column itself is the dataset's label.
    const names = Array.isArray(sectionConfig?.yLabels) ? sectionConfig.yLabels : null;
    const fixedColor = typeof sectionConfig?.color === "string" ? sectionConfig.color : null;
    const colorMap = (sectionConfig?.colorMap && typeof sectionConfig.colorMap === "object")
      ? sectionConfig.colorMap : null;
    const datasets = y_fields.map((yf, i) => {
      const label = names && typeof names[i] === "string" ? names[i] : yf;
      return {
        label,
        data: rows.map((r) => toNum(r[yf])),
        backgroundColor: fixedColor
          ?? ((colorMap && Object.prototype.hasOwnProperty.call(colorMap, label))
            ? colorMap[label]
            : COLORS.chart_palette[i % COLORS.chart_palette.length]),
      };
    });
    return applySeriesMarks({
      type: "bar",
      data: { labels, datasets },
      options: buildChartOptions(sectionConfig, { grouped: true, horizontal }),
    }, { patterns, endLabels });
  }
  // variant 1 — bar or scatter. Config shapes encountered in the wild:
  //   {type: 'bar',     xCol,    yCol}         (early-2026 sync)
  //   {type: 'bar',     xField,  yField}       (dashboard-builder)
  //   {chartType: 'bar', ...}                  (later builder; no explicit axis)
  //   {type: 'scatter', xCol,    yCol}
  // For configs without explicit axis fields, infer from the SQL result's
  // column order: first column is the x-axis label, first numeric column
  // after that is the y-axis value. Fallback PNGs don't need the full
  // colorField/colorMap grouping machinery — a simple single-series chart
  // conveys the shape; the hydrated widget can render the richer form if
  // needed later.
  const rawType = sectionConfig?.type || sectionConfig?.chartType || "bar";
  // Dashboard's data-case-study-present.js renders bar|line|scatter when
  // `groupCol` is present, pivoting rows into one dataset per group value.
  // Mirror that here so PNGs match the hydrated widget.
  const type =
    rawType === "scatter" ? "scatter" : rawType === "line" ? "line" : "bar";
  let xCol = sectionConfig?.xCol ?? sectionConfig?.xField;
  let yCol = sectionConfig?.yCol ?? sectionConfig?.yField;
  // `colorField` is an older dashboard-builder schema where the field acts
  // as a color dimension. It's structurally equivalent to `groupCol` — one
  // dataset per distinct value — so treat them as aliases. `colorMap`
  // (if present) gives explicit per-group colors.
  const groupCol = sectionConfig?.groupCol ?? sectionConfig?.groupField ?? sectionConfig?.colorField ?? null;
  if ((!xCol || !yCol) && rows.length > 0) {
    const keys = Object.keys(rows[0]);
    if (!xCol) xCol = keys[0];
    if (!yCol) yCol = keys.find((k) => k !== xCol && k !== groupCol && Number.isFinite(Number(rows[0][k]))) ?? keys[1];
  }
  if (!xCol || !yCol) throw new Error("figure-renderer: chart config missing xCol/yCol and rows empty");
  const customColor = typeof sectionConfig?.color === "string" ? sectionConfig.color : null;
  const colorMap = (sectionConfig?.colorMap && typeof sectionConfig.colorMap === "object")
    ? sectionConfig.colorMap : null;
  const colorFor = (groupName, idx) => {
    if (colorMap && Object.prototype.hasOwnProperty.call(colorMap, groupName)) {
      return colorMap[groupName];
    }
    return COLORS.chart_palette[idx % COLORS.chart_palette.length];
  };
  if (groupCol && rows.length > 0 && Object.prototype.hasOwnProperty.call(rows[0], groupCol)) {
    const palette = COLORS.chart_palette;
    const groupKey = (r) => (r[groupCol] == null ? "(null)" : String(r[groupCol]));
    if (type === "scatter") {
      const groups = {};
      const groupOrder = [];
      for (const r of rows) {
        const g = groupKey(r);
        if (!groups[g]) { groups[g] = []; groupOrder.push(g); }
        groups[g].push({ x: toNum(r[xCol]), y: toNum(r[yCol]) });
      }
      return applySeriesMarks({
        type: "scatter",
        data: {
          datasets: groupOrder.map((name, i) => {
            const c = colorFor(name, i);
            return {
              label: name,
              data: groups[name],
              backgroundColor: c,
              borderColor: typeof c === "string" ? c.replace(/0\.85\)$/, "1)") : c,
            };
          }),
        },
        options: buildChartOptions(sectionConfig, { scatter: true, grouped: true }),
      }, { patterns, endLabels });
    }
    const groups = {};
    const groupOrder = [];
    const labels = [];
    const labelSeen = new Set();
    for (const r of rows) {
      const x = r[xCol] == null ? "" : String(r[xCol]);
      const g = groupKey(r);
      if (!labelSeen.has(x)) { labelSeen.add(x); labels.push(x); }
      if (!groups[g]) { groups[g] = {}; groupOrder.push(g); }
      groups[g][x] = toNum(r[yCol]);
    }
    return applySeriesMarks({
      type,
      data: {
        labels,
        datasets: groupOrder.map((name, i) => {
          const bg = colorFor(name, i);
          return {
            label: name,
            data: labels.map((l) => (Object.prototype.hasOwnProperty.call(groups[name], l) ? groups[name][l] : null)),
            backgroundColor: bg,
            borderColor: typeof bg === "string" ? bg.replace(/0\.85\)$/, "1)") : bg,
            borderWidth: type === "line" ? 2 : 1,
            fill: false,
            tension: 0.1,
          };
        }),
      },
      options: buildChartOptions(sectionConfig, { grouped: true, horizontal }),
    }, { patterns, endLabels });
  }
  if (type === "scatter") {
    return {
      type: "scatter",
      data: {
        datasets: [{
          label: yCol,
          data: rows.map((r) => ({ x: toNum(r[xCol]), y: toNum(r[yCol]) })),
          backgroundColor: COLORS.chart_palette[0],
          borderColor: COLORS.chart_palette[0].replace("0.8)", "1)"),
        }],
      },
      options: buildChartOptions(sectionConfig, { scatter: true }),
    };
  }
  const bg = customColor || COLORS.chart_palette[0];
  return {
    type,
    data: {
      labels: rows.map((r) => String(r[xCol])),
      datasets: [{
        label: yCol,
        data: rows.map((r) => toNum(r[yCol])),
        backgroundColor: bg,
        borderColor: typeof bg === "string" ? bg.replace(/0\.85\)$/, "1)") : bg,
        borderWidth: type === "line" ? 2 : 1,
        fill: false,
        tension: 0.1,
      }],
    },
    options: buildChartOptions(sectionConfig, { horizontal }),
  };
}

function buildChartOptions(sectionConfig, flags) {
  // The family is named on every `font` object (and chart.js's default is set to it as well): an alias
  // string like `sans-serif` is resolved by skia to a family with no Latin glyphs on some hosts.
  const family = applyChartFontDefault();
  const horizontal = flags?.horizontal === true;
  const xScale = {
    ticks: { color: COLORS.chart_text, maxRotation: 45, autoSkip: true, font: { family } },
    grid: { color: COLORS.chart_grid },
  };
  const yScale = {
    ticks: { color: COLORS.chart_text, font: { family } },
    grid: { color: COLORS.chart_grid },
  };
  // The zero baseline belongs on the VALUE axis: y, unless the chart lies down (then x holds the values,
  // and the other axis is a category axis, which ignores `beginAtZero`).
  if (horizontal) xScale.beginAtZero = !flags.scatter;
  else yScale.beginAtZero = !flags.scatter;
  const options = {
    responsive: false,
    animation: false,
    plugins: {
      legend: { labels: { color: COLORS.chart_text, font: { family } } },
      title: sectionConfig?.title
        ? {
          display: true,
          text: String(sectionConfig.title).slice(0, 120),
          color: COLORS.chart_text,
          font: { size: 18, family },
        }
        : { display: false },
    },
    scales: { x: xScale, y: yScale },
  };
  // Chart.js keeps the labels on the category axis either way; `indexAxis: "y"` lays the bars down.
  if (horizontal) options.indexAxis = "y";
  return options;
}

function toNum(v) {
  if (v == null) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

// Chart.js clears the plot area on each draw (clearRect inside its
// canvas bounds), so a one-shot fillRect before `new Chart()` gets
// wiped. This plugin paints the background every frame, keeping the
// PNG opaque end-to-end. Without it the plot area is transparent and
// the browser's page background shows through — axis labels on a
// light page become unreadable if they're light-on-light.
const BG_PLUGIN = {
  id: "blog_figure_background",
  beforeDraw: (chart) => {
    const { ctx, width: w, height: h } = chart;
    ctx.save();
    ctx.globalCompositeOperation = "destination-over";
    ctx.fillStyle = COLORS.chart_bg;
    ctx.fillRect(0, 0, w, h);
    ctx.restore();
  },
};

/**
 * Render a chart section to a PNG Buffer.
 * @param {object} args
 * @param {object} args.config    Section config (chart_type|type + field map)
 * @param {Array}  args.rows      Query result rows
 * @param {number} [args.width]   Default 1200
 * @param {number} [args.height]  Default 800
 * @param {boolean} [args.endLabels] false: draw a multi-series line chart with NO end labels (a test seam)
 * @param {boolean} [args.patterns]  false: draw a multi-series bar chart with solid fills (a test seam)
 * @returns {Promise<Buffer>}
 */
export async function renderChart({
  config, rows, width = DEFAULT_W, height = DEFAULT_H, endLabels = true, patterns = true,
}) {
  // Before anything is drawn (the placeholder draws text too): a box with no figure font gets a refusal,
  // never a picture whose labels are empty boxes.
  figureFontFamily();
  if (!Array.isArray(rows) || rows.length === 0) {
    return placeholderPng(width, height, "No data", COLORS.chart_panel, COLORS.chart_text);
  }
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext("2d");
  const chartConfig = buildChartJsConfig(config, rows, { endLabels, patterns });
  chartConfig.plugins = [BG_PLUGIN, ...(Array.isArray(chartConfig.plugins) ? chartConfig.plugins : [])];
  const chart = new Chart(ctx, chartConfig);
  const buf = canvas.toBuffer("image/png");
  chart.destroy();
  return buf;
}

// ── Map renderer (Python subprocess, matplotlib) ─────────────────────

/**
 * Render a map section to a PNG Buffer by shelling out to
 * scripts/build_section_map.py. Caller supplies the GeoJSON
 * FeatureCollection (fetched from /bundles/tea-maps/api/geojson?...) so
 * the PNG reflects exactly the data the browser would show at publish
 * time.
 *
 * @param {object} args
 * @param {object} args.config     Section config (metric, field, year, region)
 * @param {object} args.geojson    Pre-fetched GeoJSON FeatureCollection
 * @param {string} [args.title]    Title overlay
 * @param {number} [args.width]    Default 1200
 * @param {number} [args.height]   Default 800
 * @returns {Promise<Buffer>}
 */
export async function renderMap({ config, geojson, title, width = DEFAULT_W, height = DEFAULT_H }) {
  // The map's labels are drawn by matplotlib, which has its own font handling — but the placeholder drawn
  // HERE (no features) is canvas text, and so is every chart. Refuse before shelling out either way.
  figureFontFamily();
  if (!geojson || !Array.isArray(geojson.features) || geojson.features.length === 0) {
    return placeholderPng(width, height, "No map data", COLORS.chart_panel, COLORS.chart_text);
  }
  const dir = await mkdtemp(join(tmpdir(), "crow-figure-"));
  const inputPath = join(dir, "input.json");
  const outputPath = join(dir, "out.png");
  try {
    await writeFile(
      inputPath,
      JSON.stringify({
        config: config || {},
        title: title || config?.title || "",
        geojson,
        colors: {
          stops: COLORS.choropleth_stops,
          neutral: COLORS.neutral,
          bg: COLORS.chart_bg,
          text: COLORS.chart_text,
          grid: COLORS.chart_grid,
        },
        width,
        height,
      }),
    );
    await runPython([PY_BIN, PY_SCRIPT, "--input", inputPath, "--output", outputPath]);
    return await readFile(outputPath);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function runPython(argv) {
  return new Promise((resolvePromise, rejectPromise) => {
    const p = spawn(argv[0], argv.slice(1), { stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    p.stderr.on("data", (d) => { stderr += d.toString(); });
    p.on("error", (err) => rejectPromise(err));
    p.on("close", (code) => {
      if (code === 0) return resolvePromise();
      rejectPromise(new Error(`figure-renderer: build_section_map.py exit ${code}: ${stderr.slice(0, 400)}`));
    });
  });
}

// ── Placeholder fallback ─────────────────────────────────────────────

function placeholderPng(w, h, text, bg, fg) {
  const canvas = createCanvas(w, h);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = fg;
  // Quoted, and an INSTALLED family: `bold 32px sans-serif` drew empty boxes on the host this bug was
  // found on (see the font block at the top of this module).
  ctx.font = `bold 32px ${figureFontFamilyCss()}`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(text, w / 2, h / 2);
  return canvas.toBuffer("image/png");
}
