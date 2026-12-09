/**
 * T8e: a blog figure with SEVERAL series must be readable WITHOUT colour.  (T8f's follow-up — the legend's
 * own sample at a clean size, and a warning past the style count — is pinned at the END of this file.)
 *
 * OWNER REQUEST: the owner is colourblind. `servers/blog/figure-renderer.js` drew a multi-series chart the
 * way `COLORS.chart_palette` says — series told apart by COLOUR ALONE. A five-district line chart
 * (blue/red/green/orange/purple) or a blue-vs-red grouped bar was unreadable to him.
 *
 * The rule this file pins: every series carries a second, NON-COLOUR cue, at the SAME index everywhere
 * (legend included), and each line series is labelled at its end:
 *
 *   - LINE:   `borderDash` from SERIES_DASHES, `pointStyle` from SERIES_SHAPES, a visible point radius,
 *             and the series' label written just right of its last point (LINE_END_LABEL_PLUGIN).
 *   - POINT:  `pointStyle` from SERIES_SHAPES, a visible point radius.
 *   - BAR:    a fill PATTERN over the series' colour (`SERIES_PATTERNS`, a CanvasPattern), a solid 1.5px
 *             edge, and the legend box filled with that pattern (chart.js uses the dataset colour).
 *
 * Colour stays as a redundant cue, and a SINGLE-series chart does not move at all: there is nothing to tell
 * apart, so its chart.js config must still be exactly the object the old code built (pinned below).
 *
 * The index wraps with `%` past the style lists, so the 9th series reads like the 1st (the end labels and
 * the legend carry it from there); T8f lengthened the lists to eight so that wrap is further out.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCanvas } from "@napi-rs/canvas";

// A namespace import (not a destructured one) so this file LOADS against the old renderer too and fails
// on its assertions — the red run is readable instead of a missing-export crash.
const figure = await import("../servers/blog/figure-renderer.js");
const { buildChartJsConfig, renderChart, figureFontFamily } = figure;

const FAMILY = figureFontFamily();

/**
 * A fresh temp directory for the PNGs this file draws. NOT cleaned up on purpose: the diagnostic prints its
 * path so the picture can be opened and looked at after the run.
 */
function outDir() {
  return mkdtempSync(join(tmpdir(), "crow-blog-figure-marks-"));
}

/* ------------------------------------------------------------------ the fixed style lists (the contract) */

test("(1) the style lists are fixed, ordered, and the same length (the index means the same thing everywhere)", () => {
  // CHANGED FOR T8f: the lists are now EIGHT entries long (the header block above used to pin six), so the
  // deepEqual below compares the FIRST SIX — the entries that keep an existing figure's look — and the new
  // tail is pinned by its own test at the end of this file.
  assert.deepEqual(
    [...figure.SERIES_DASHES.slice(0, 6)],
    [[], [8, 4], [2, 3], [12, 4, 2, 4], [4, 4], [1, 4]],
    "line dashes, index 0 solid",
  );
  assert.deepEqual(
    [...figure.SERIES_SHAPES.slice(0, 6)],
    ["circle", "triangle", "rect", "rectRot", "star", "crossRot"],
    "point shapes, index 0 circle",
  );
  assert.deepEqual(
    [...figure.SERIES_PATTERNS.slice(0, 6)],
    ["solid", "diagonal", "dots", "cross-hatch", "horizontal", "vertical"],
    "bar fill patterns, index 0 solid",
  );
  assert.ok(figure.SERIES_DASHES.length >= 6, "the lists are at least the original six (T8f: eight)");
  assert.equal(figure.SERIES_DASHES.length, figure.SERIES_SHAPES.length, "one index names one line style");
  assert.equal(figure.SERIES_PATTERNS.length, figure.SERIES_SHAPES.length, "one index names one bar style");
  assert.equal(figure.LINE_END_LABEL_MAX_CHARS, 28, "a line-end label is capped at 28 characters");
  assert.equal(typeof figure.LINE_END_LABEL_PLUGIN_ID, "string");
});

/* ------------------------------------------------------------------------------- the rows this file draws */

/** Three line series over four years, as the dashboard's `groupCol` shape produces them. */
const LINE_ROWS = [];
for (const [org, values] of [
  ["NORTH ISD", [12, 18, 15, 21]],
  ["SOUTH ISD", [8, 14, 19, 16]],
  ["EAST ISD", [5, 9, 12, 17]],
]) {
  values.forEach((value, index) => LINE_ROWS.push({ year: String(2019 + index), org, value }));
}

/** The five districts of the live case-study chart the owner could not read. */
const DISTRICT_NAMES = [
  "CLEVELAND ISD", "FORNEY ISD", "HOUSTON ISD", "AUSTIN ISD", "DALLAS ISD",
];

const FIVE_SERIES_ROWS = [];
DISTRICT_NAMES.forEach((district, series) => {
  [14, 18, 13, 22, 19, 25].forEach((value, index) => {
    FIVE_SERIES_ROWS.push({
      District: String(2018 + index),
      Organization: district,
      Econ: value + series * 3,
    });
  });
});

const GROUPED_BAR_ROWS = [
  { district: "Alpha", need: 4, other: 7 },
  { district: "Beta", need: 9, other: 5 },
  { district: "Gamma", need: 6, other: 8 },
];

/** A chart.js `CanvasPattern` (the cue a bar series carries on top of its colour). */
function isCanvasPattern(value) {
  return Boolean(value) && typeof value === "object"
    && Object.prototype.toString.call(value) === "[object CanvasPattern]";
}

function assertPng(png, what) {
  assert.ok(Buffer.isBuffer(png), `${what} renders a PNG buffer`);
  assert.equal(png.subarray(0, 8).toString("latin1"), "\x89PNG\r\n\x1a\n", `${what} is a PNG`);
  assert.ok(png.length > 2000, `${what} renders a non-empty PNG (${png.length} bytes)`);
}

/* ------------------------------------------------------------------------- single-series configs (pinned) */
//
// The objects below are EXACTLY what the renderer built before the series-mark change, captured from
// `buildChartJsConfig` first (family substituted, because the installed family differs per host). A
// single-series chart has nothing to tell apart, so it must not move by even one key.

const SINGLE_ROWS = [{ district: "Alpha", value: 3 }, { district: "Beta", value: 5 }];

const EXPECTED_SINGLE_BAR = {
  type: "bar",
  data: {
    labels: ["Alpha", "Beta"],
    datasets: [{
      label: "value",
      data: [3, 5],
      backgroundColor: "rgba(37, 99, 235, 0.85)",
      borderColor: "rgba(37, 99, 235, 1)",
      borderWidth: 1,
      fill: false,
      tension: 0.1,
    }],
  },
  options: {
    responsive: false,
    animation: false,
    plugins: {
      legend: { labels: { color: "#0f172a", font: { family: FAMILY } } },
      title: { display: false },
    },
    scales: {
      x: {
        ticks: { color: "#0f172a", maxRotation: 45, autoSkip: true, font: { family: FAMILY } },
        grid: { color: "#e2e8f0" },
      },
      y: {
        ticks: { color: "#0f172a", font: { family: FAMILY } },
        grid: { color: "#e2e8f0" },
        beginAtZero: true,
      },
    },
  },
};

const EXPECTED_SINGLE_LINE = {
  type: "line",
  data: {
    labels: ["Alpha", "Beta"],
    datasets: [{
      label: "value",
      data: [3, 5],
      backgroundColor: "rgba(37, 99, 235, 0.85)",
      borderColor: "rgba(37, 99, 235, 1)",
      borderWidth: 2,
      fill: false,
      tension: 0.1,
    }],
  },
  options: {
    responsive: false,
    animation: false,
    plugins: {
      legend: { labels: { color: "#0f172a", font: { family: FAMILY } } },
      title: { display: false },
    },
    scales: {
      x: {
        ticks: { color: "#0f172a", maxRotation: 45, autoSkip: true, font: { family: FAMILY } },
        grid: { color: "#e2e8f0" },
      },
      y: {
        ticks: { color: "#0f172a", font: { family: FAMILY } },
        grid: { color: "#e2e8f0" },
        beginAtZero: true,
      },
    },
  },
};

const EXPECTED_SINGLE_POINT = {
  type: "scatter",
  data: {
    datasets: [{
      label: "y",
      data: [{ x: 1, y: 3 }, { x: 2, y: 5 }],
      backgroundColor: "rgba(37, 99, 235, 0.85)",
      borderColor: "rgba(37, 99, 235, 0.85)",
    }],
  },
  options: {
    responsive: false,
    animation: false,
    plugins: {
      legend: { labels: { color: "#0f172a", font: { family: FAMILY } } },
      title: { display: false },
    },
    scales: {
      x: {
        ticks: { color: "#0f172a", maxRotation: 45, autoSkip: true, font: { family: FAMILY } },
        grid: { color: "#e2e8f0" },
      },
      y: {
        ticks: { color: "#0f172a", font: { family: FAMILY } },
        grid: { color: "#e2e8f0" },
        beginAtZero: false,
      },
    },
  },
};

const EXPECTED_SINGLE_HORIZONTAL_BAR = {
  type: "bar",
  data: {
    labels: ["Alpha", "Beta"],
    datasets: [{
      label: "value",
      data: [3, 5],
      backgroundColor: "rgba(37, 99, 235, 0.85)",
      borderColor: "rgba(37, 99, 235, 1)",
      borderWidth: 1,
      fill: false,
      tension: 0.1,
    }],
  },
  options: {
    responsive: false,
    animation: false,
    plugins: {
      legend: { labels: { color: "#0f172a", font: { family: FAMILY } } },
      title: { display: false },
    },
    scales: {
      x: {
        ticks: { color: "#0f172a", maxRotation: 45, autoSkip: true, font: { family: FAMILY } },
        grid: { color: "#e2e8f0" },
        beginAtZero: true,
      },
      y: {
        ticks: { color: "#0f172a", font: { family: FAMILY } },
        grid: { color: "#e2e8f0" },
      },
    },
    indexAxis: "y",
  },
};

test("(2) a SINGLE-series bar / line / point / horizontal bar is EXACTLY the old config", () => {
  assert.deepEqual(
    buildChartJsConfig({ type: "bar", xCol: "district", yCol: "value" }, SINGLE_ROWS),
    EXPECTED_SINGLE_BAR,
    "a one-series bar does not move",
  );
  assert.deepEqual(
    buildChartJsConfig({ type: "line", xCol: "district", yCol: "value" }, SINGLE_ROWS),
    EXPECTED_SINGLE_LINE,
    "a one-series line keeps its config — no dashes, no plugin, no padding",
  );
  assert.deepEqual(
    buildChartJsConfig({ type: "scatter", xCol: "x", yCol: "y" }, [{ x: 1, y: 3 }, { x: 2, y: 5 }]),
    EXPECTED_SINGLE_POINT,
    "a one-series point chart does not move",
  );
  assert.deepEqual(
    buildChartJsConfig({ type: "bar", xCol: "district", yCol: "value", horizontal: true }, SINGLE_ROWS),
    EXPECTED_SINGLE_HORIZONTAL_BAR,
    "a one-series horizontal bar does not move",
  );

  // A single line dataset names no plugin and reserves no right padding either.
  const line = buildChartJsConfig({ type: "line", xCol: "district", yCol: "value" }, SINGLE_ROWS);
  assert.equal(Object.hasOwn(line, "plugins"), false, "no end-label plugin for one series");
  assert.equal(Object.hasOwn(line.options, "layout"), false, "no end-label padding for one series");
  assert.equal(Object.hasOwn(line.options.plugins.legend.labels, "usePointStyle"), false);
});

/* -------------------------------------------------------------------------------------- line series */

test("(3) a 3-series line chart: dash + shape + radius follow the lists, and the end-label plugin is on", () => {
  const js = buildChartJsConfig(
    { type: "line", xCol: "year", yCol: "value", groupCol: "org" },
    LINE_ROWS,
  );
  assert.equal(js.type, "line");
  assert.equal(js.data.datasets.length, 3, "one dataset per org");
  assert.deepEqual(js.data.datasets.map((d) => d.label), ["NORTH ISD", "SOUTH ISD", "EAST ISD"]);

  js.data.datasets.forEach((dataset, index) => {
    assert.deepEqual(dataset.borderDash, [...figure.SERIES_DASHES[index]], `series ${index} dash`);
    assert.equal(dataset.pointStyle, figure.SERIES_SHAPES[index], `series ${index} point shape`);
    assert.ok(dataset.pointRadius >= 4, `series ${index} draws a visible point (${dataset.pointRadius})`);
  });
  assert.deepEqual(js.data.datasets[0].borderDash, [], "series 0 is the SOLID line");
  assert.equal(js.data.datasets[0].pointStyle, "circle", "series 0 is the circle");
  assert.deepEqual(js.data.datasets[1].borderDash, [8, 4], "series 1 is dashed");
  assert.equal(js.data.datasets[1].pointStyle, "triangle");

  assert.equal(js.options.plugins.legend.labels.usePointStyle, true, "the legend shows the SHAPE");
  assert.equal(typeof js.options.plugins.legend.labels.generateLabels, "function");
  assert.ok(Array.isArray(js.plugins), "the config carries its own plugins");
  assert.ok(
    js.plugins.some((plugin) => plugin.id === figure.LINE_END_LABEL_PLUGIN_ID),
    `the line-end-label plugin is on (${figure.LINE_END_LABEL_PLUGIN_ID})`,
  );
  assert.ok(js.options.layout.padding.right > 0, "right padding is reserved for the end labels");

  // The legend carries the SAME cue, not just the colour.
  const items = js.options.plugins.legend.labels.generateLabels({
    data: js.data,
    isDatasetVisible: () => true,
  });
  assert.equal(items.length, 3);
  items.forEach((item, index) => {
    assert.equal(item.text, js.data.datasets[index].label);
    assert.equal(item.pointStyle, figure.SERIES_SHAPES[index], `legend item ${index} shape`);
    assert.deepEqual(item.lineDash, [...figure.SERIES_DASHES[index]], `legend item ${index} dash`);
    assert.equal(item.datasetIndex, index, "chart.js's own legend click toggles this dataset");
  });

  // …and a ONE-series line chart has no plugin at all (nothing to tell apart).
  const single = buildChartJsConfig({ type: "line", xCol: "year", yCol: "value" }, LINE_ROWS);
  assert.equal(Object.hasOwn(single, "plugins"), false, "no end-label plugin for one series");
});

test("(4) an end label is the series' label, capped at 28 characters with …", async () => {
  // The cap is applied when the label is drawn AND when the padding is measured: a 39-character district
  // name reserves only as much room as its 28-character (27 + …) form needs.
  const longName = "A VERY LONG DISTRICT NAME THAT WILL NOT FIT";
  const cappedName = `${longName.slice(0, figure.LINE_END_LABEL_MAX_CHARS - 1)}…`;
  const longRows = [];
  for (const [org, values] of [[longName, [1, 2, 3, 4]], ["OTHER", [4, 3, 2, 1]]]) {
    values.forEach((value, index) => longRows.push({ year: String(2019 + index), org, value }));
  }
  const long = buildChartJsConfig(
    { type: "line", xCol: "year", yCol: "value", groupCol: "org" },
    longRows,
  );
  const measure = createCanvas(8, 8).getContext("2d");
  measure.font = `${figure.LINE_END_LABEL_FONT_SIZE}px "${FAMILY}"`;
  const cappedWidth = measure.measureText(cappedName).width;
  const rawWidth = measure.measureText(longName).width;
  assert.ok(rawWidth > cappedWidth, "the test's own name is long enough to be capped");
  assert.ok(
    long.options.layout.padding.right >= cappedWidth,
    `the padding fits the capped label (${long.options.layout.padding.right} >= ${cappedWidth})`,
  );
  assert.ok(
    long.options.layout.padding.right < rawWidth,
    `and it was measured AFTER the cap (${long.options.layout.padding.right} < ${rawWidth})`,
  );

  // The drawn PNG really carries the labels: the same chart WITHOUT them is a different picture.
  const withLabels = await renderChart({
    config: { type: "line", xCol: "year", yCol: "value", groupCol: "org" },
    rows: longRows,
    width: 640,
    height: 400,
  });
  const withoutLabels = await renderChart({
    config: { type: "line", xCol: "year", yCol: "value", groupCol: "org" },
    rows: longRows,
    width: 640,
    height: 400,
    endLabels: false,
  });
  assertPng(withLabels, "a 2-series line chart with end labels");
  assert.equal(withLabels.equals(withoutLabels), false, "the end labels drew something");
});

/* --------------------------------------------------------------------------------------- point series */

test("(5) a 2-series point chart: each series gets its OWN point shape (and the legend shows it)", () => {
  const rows = [
    { x: 1, y: 3, group: "Alpha" },
    { x: 2, y: 5, group: "Alpha" },
    { x: 1, y: 4, group: "Beta" },
    { x: 2, y: 2, group: "Beta" },
  ];
  const js = buildChartJsConfig({ type: "scatter", xCol: "x", yCol: "y", groupCol: "group" }, rows);
  assert.equal(js.type, "scatter");
  assert.equal(js.data.datasets.length, 2);
  assert.equal(js.data.datasets[0].pointStyle, figure.SERIES_SHAPES[0]);
  assert.equal(js.data.datasets[1].pointStyle, figure.SERIES_SHAPES[1]);
  assert.notEqual(js.data.datasets[0].pointStyle, js.data.datasets[1].pointStyle, "the shapes differ");
  js.data.datasets.forEach((dataset, index) => {
    assert.ok(dataset.pointRadius >= 5, `series ${index} point radius (${dataset.pointRadius})`);
  });
  assert.equal(js.options.plugins.legend.labels.usePointStyle, true, "the legend shows the shape");
  assert.equal(Object.hasOwn(js, "plugins"), false, "a point chart gets no line-end labels");
});

/* ----------------------------------------------------------------------------------------- bar series */

test("(6) a 2-series grouped bar (UPRIGHT): series 1 is a PATTERN, both edges stay solid", () => {
  const js = buildChartJsConfig(
    { chart_type: "grouped_bar", x_field: "district", y_fields: ["need", "other"] },
    GROUPED_BAR_ROWS,
  );
  assert.equal(js.type, "bar");
  assert.equal(js.data.datasets.length, 2);

  const [solid, patterned] = js.data.datasets;
  assert.equal(typeof solid.backgroundColor, "string", "series 0 stays a SOLID colour");
  assert.equal(solid.backgroundColor, "rgba(37, 99, 235, 0.85)", "series 0 keeps its palette colour");
  assert.ok(isCanvasPattern(patterned.backgroundColor), "series 1's fill is a CanvasPattern");
  assert.equal(String(patterned.backgroundColor), "[object CanvasPattern]", "chart.js sees a pattern");
  assert.equal(solid.borderColor, "rgba(37, 99, 235, 1)", "series 0's edge is its solid colour");
  assert.equal(patterned.borderColor, "rgba(220, 38, 38, 1)", "series 1's edge is its solid colour");
  assert.equal(solid.borderWidth, 1.5, "series 0's edge is 1.5px");
  assert.equal(patterned.borderWidth, 1.5, "series 1's edge is 1.5px");
  assert.equal(js.options.indexAxis, undefined, "the upright bar groups on x");
});

test("(6b) a bar chart's LEGEND box is filled with the same pattern (chart.js uses the dataset colour)", async () => {
  // The cue is not only in the bars: chart.js paints a legend box with the dataset's `backgroundColor` and
  // strokes it with the 1.5px `borderColor`, so the pattern itself is the swatch the reader matches.
  const { default: Chart } = await import("chart.js/auto");
  const js = buildChartJsConfig(
    { chart_type: "grouped_bar", x_field: "district", y_fields: ["need", "other"] },
    GROUPED_BAR_ROWS,
  );
  const canvas = createCanvas(800, 500);
  const chart = new Chart(canvas.getContext("2d"), js);
  try {
    const items = chart.legend.legendItems;
    assert.equal(items.length, 2, "one legend item per series");
    assert.equal(items[0].fillStyle, js.data.datasets[0].backgroundColor, "series 0's swatch is its colour");
    assert.equal(
      items[1].fillStyle,
      js.data.datasets[1].backgroundColor,
      "series 1's swatch IS the pattern object (not a colour chart.js could not read)",
    );
    assert.ok(isCanvasPattern(items[1].fillStyle), "and it is still a CanvasPattern where it is drawn");
    assert.equal(items[1].strokeStyle, "rgba(220, 38, 38, 1)", "the swatch's edge is the solid colour");
  } finally {
    chart.destroy();
  }
});

test("(7) a 2-series grouped bar LYING DOWN: the same patterns, the labels on y", () => {
  const rows = [
    { campus: "Alpha", budget: 120, category: "Title I" },
    { campus: "Alpha", budget: 80, category: "Title II" },
    { campus: "Beta", budget: 200, category: "Title I" },
    { campus: "Beta", budget: 60, category: "Title II" },
  ];
  const js = buildChartJsConfig(
    { type: "bar", xCol: "campus", yCol: "budget", groupCol: "category", horizontal: true },
    rows,
  );
  assert.equal(js.options.indexAxis, "y", "the bar lies down");
  assert.deepEqual(js.data.labels, ["Alpha", "Beta"], "the categories are still the labels");
  assert.equal(js.data.datasets.length, 2);
  assert.equal(typeof js.data.datasets[0].backgroundColor, "string", "series 0 stays a SOLID colour");
  assert.ok(isCanvasPattern(js.data.datasets[1].backgroundColor), "series 1's fill is a CanvasPattern");
  for (const dataset of js.data.datasets) {
    assert.equal(typeof dataset.borderColor, "string", "every bar series has a solid edge");
    assert.equal(dataset.borderWidth, 1.5);
  }
});

test("(8) when createPattern is unavailable, bar series keep their SOLID colour (one warning, no throw)", () => {
  const originalWarn = console.warn;
  const warnings = [];
  console.warn = (...args) => { warnings.push(args.map(String).join(" ")); };
  const restore = figure.setFigurePatternSupport(false);
  try {
    const first = buildChartJsConfig(
      { chart_type: "grouped_bar", x_field: "district", y_fields: ["need", "other"] },
      GROUPED_BAR_ROWS,
    );
    const second = buildChartJsConfig(
      { chart_type: "grouped_bar", x_field: "district", y_fields: ["need", "other"] },
      GROUPED_BAR_ROWS,
    );
    assert.equal(typeof first.data.datasets[1].backgroundColor, "string", "the fallback is a solid colour");
    assert.equal(first.data.datasets[1].backgroundColor, "rgba(220, 38, 38, 0.85)", "the series' own colour");
    assert.equal(typeof second.data.datasets[1].backgroundColor, "string", "and it never throws");
    assert.equal(figure.figurePatternFallbackLogged(), true, "the fallback is recorded");
  } finally {
    restore();
    console.warn = originalWarn;
  }
  assert.equal(warnings.length, 1, `exactly ONE warning across both builds (${warnings.length})`);
  assert.match(warnings[0], /solid colour/, "the warning says what happens instead");
});

/* ------------------------------------------------------------------------------------- wrapping past six */

test("(9) the 9th series wraps to the 1st style (the cue repeats past the style lists)", () => {
  // CHANGED FOR T8f: the lists hold EIGHT styles now, so the wrap is at the 9th series, not the 7th; the 8th
  // still has a style of its own.
  const orgs = ["A", "B", "C", "D", "E", "F", "G", "H", "I"];
  const rows = [];
  orgs.forEach((org, series) => {
    [1, 2, 3].forEach((value, index) => rows.push({ year: String(2019 + index), org, value: value + series }));
  });
  const line = buildChartJsConfig({ type: "line", xCol: "year", yCol: "value", groupCol: "org" }, rows);
  assert.equal(line.data.datasets.length, 9);
  const styles = line.data.datasets.map((dataset) => `${dataset.borderDash.join(",")}|${dataset.pointStyle}`);
  assert.equal(
    new Set(styles.slice(0, figure.SERIES_STYLE_LIMIT)).size,
    figure.SERIES_STYLE_LIMIT,
    "the first eight series each have a style of their own",
  );
  assert.deepEqual(line.data.datasets[8].borderDash, [...figure.SERIES_DASHES[0]], "the 9th line is solid again");
  assert.equal(line.data.datasets[8].pointStyle, figure.SERIES_SHAPES[0], "and draws the circle again");

  const bars = buildChartJsConfig(
    { chart_type: "grouped_bar", x_field: "year", y_fields: orgs.map((org) => `v${org}`) },
    [Object.fromEntries([["year", "2019"], ...orgs.map((org, index) => [`v${org}`, index + 1])])],
  );
  assert.equal(bars.data.datasets.length, 9);
  assert.ok(isCanvasPattern(bars.data.datasets[1].backgroundColor), "the 2nd bar is patterned");
  assert.ok(isCanvasPattern(bars.data.datasets[7].backgroundColor), "and so is the 8th (its own pattern)");
  assert.equal(typeof bars.data.datasets[8].backgroundColor, "string", "the 9th bar wraps back to SOLID");
  assert.equal(bars.data.datasets[8].backgroundColor, "rgba(37, 99, 235, 0.85)", "with the 9th palette colour");
});

/* ------------------------------------------------------------------------------- the drawn PNGs (real) */

test("(10) a 5-series line chart renders, and the end labels change the picture", async (t) => {
  const config = { type: "line", xCol: "District", yCol: "Econ", groupCol: "Organization" };
  const labelled = await renderChart({ config, rows: FIVE_SERIES_ROWS, width: 1200, height: 800 });
  const unlabelled = await renderChart({
    config, rows: FIVE_SERIES_ROWS, width: 1200, height: 800, endLabels: false,
  });
  assertPng(labelled, "a 5-series line chart");
  assertPng(unlabelled, "the same chart with no end labels");
  assert.equal(
    labelled.equals(unlabelled),
    false,
    "the end labels DREW: the two PNGs must differ (and the dashes/shapes are in both)",
  );

  const dir = outDir();
  const file = join(dir, "five-series-line.png");
  writeFileSync(file, labelled);
  t.diagnostic(`5-series line PNG: ${file}`);
  console.log(`[t8e] 5-series line PNG written to ${file}`);
});

test("(11) a 2-series grouped bar renders, and the patterns change the picture", async (t) => {
  const config = { type: "bar", xCol: "district", yCol: "need", groupCol: "kind" };
  const rows = [];
  for (const entry of GROUPED_BAR_ROWS) {
    rows.push({ district: entry.district, need: entry.need, kind: "Title I" });
    rows.push({ district: entry.district, need: entry.other, kind: "Title II" });
  }
  const patterned = await renderChart({ config, rows, width: 900, height: 600 });
  const solid = await renderChart({ config, rows, width: 900, height: 600, patterns: false });
  assertPng(patterned, "a 2-series grouped bar");
  assertPng(solid, "the same bar chart with patterns disabled");
  assert.equal(patterned.equals(solid), false, "the fill patterns DREW: the two PNGs must differ");

  const dir = outDir();
  const file = join(dir, "two-series-grouped-bar.png");
  writeFileSync(file, patterned);
  t.diagnostic(`2-series grouped bar PNG: ${file}`);
  console.log(`[t8e] 2-series grouped bar PNG written to ${file}`);
});

/* ==================================================================================================
 * T8f: THE LEGEND SHOWS THE REAL CUE AT A CLEAN SIZE, AND A CHART PAST THE STYLE COUNT SAYS SO.
 *
 * Reviewer findings on #340, and the rules pinned from here on:
 *
 *   1. A LINE series' legend item used to show only the point shape — never the dash — and chart.js's
 *      `pointStyleWidth: 18` drew that shape as a STRETCHED ellipse (x-radius from the 18px width,
 *      y-radius from the font size), smearing rect/star/crossRot. Each line item now draws a SHORT LINE
 *      SAMPLE (~28px) in that series' dash and colour, with the series' point shape centred on it at the
 *      chart's own point radius. A POINT chart's legend is the shape ALONE, at that radius, never
 *      stretched. Bar legends are unchanged (the pattern box). chart.js's click still toggles the series.
 *   2. Past the style lists' length the cues repeat. The lists are EIGHT long now (the first six keep
 *      their exact look), `SERIES_STYLE_LIMIT` is the shortest of the three, and `seriesStyleWarning`
 *      says the one line a caller can print — the renderer never throws for it.
 *   3. The end-label right padding MERGES into an existing `options.layout` instead of replacing it.
 * ================================================================================================ */

/**
 * A canvas context that RECORDS every call (and remembers every property set) instead of drawing, so the
 * legend plugin's geometry can be measured exactly: where the sample runs, in which dash, and how big the
 * shape on it is.
 *
 * @returns {{ctx: object, calls: {name: string, args: unknown[]}[]}}
 */
function recordingContext() {
  const state = {};
  const calls = [];
  const ctx = new Proxy({}, {
    get(target, property) {
      if (typeof property !== "string") return undefined;
      if (Object.prototype.hasOwnProperty.call(state, property)) return state[property];
      return (...args) => { calls.push({ name: property, args }); };
    },
    set(target, property, value) {
      state[property] = value;
      calls.push({ name: property, args: [value] });
      return true;
    },
  });
  return { ctx, calls };
}

/** The recorded calls of one legend item: the plugin wraps each sample in `ctx.save()`/`ctx.restore()`. */
function sampleCalls(calls) {
  const items = [];
  let current = null;
  for (const call of calls) {
    if (call.name === "save") { current = []; items.push(current); continue; }
    if (!current || call.name === "restore") continue;
    current.push(call);
  }
  return items;
}

/** The legend BAND of a chart chart.js drew, as its own PNG (what a reader's eye lands on first). */
async function legendBandPng(js, { width = 900, height = 420 } = {}) {
  const { default: Chart } = await import("chart.js/auto");
  const canvas = createCanvas(width, height);
  const chart = new Chart(canvas.getContext("2d"), js);
  try {
    const bandHeight = Math.max(1, Math.min(height, Math.ceil(chart.legend?.bottom ?? 0) + 4));
    const band = createCanvas(width, bandHeight);
    band.getContext("2d").drawImage(canvas, 0, 0, width, bandHeight, 0, 0, width, bandHeight);
    return band.toBuffer("image/png");
  } finally {
    chart.destroy();
  }
}

/** The legend items a built config produces, as chart.js would ask for them. */
function legendItemsOf(js) {
  return js.options.plugins.legend.labels.generateLabels({
    data: js.data,
    isDatasetVisible: () => true,
  });
}

test("(12) a 3-series LINE legend draws a short line sample in its dash and colour, with the shape on it", () => {
  const config = { type: "line", xCol: "year", yCol: "value", groupCol: "org" };
  const js = buildChartJsConfig(config, LINE_ROWS);
  const labels = js.options.plugins.legend.labels;

  assert.ok(
    figure.LINE_LEGEND_SAMPLE_WIDTH >= 24 && figure.LINE_LEGEND_SAMPLE_WIDTH <= 32,
    `the sample is a SHORT line, about 28px (${figure.LINE_LEGEND_SAMPLE_WIDTH})`,
  );
  assert.equal(labels.pointStyleWidth, figure.LINE_LEGEND_SAMPLE_WIDTH, "chart.js reserves the sample's width");
  assert.equal(labels.boxHeight, 0, "and is asked for no glyph of its own (a zero-height box cannot smear)");
  const ids = (js.plugins || []).map((plugin) => plugin.id);
  assert.ok(ids.includes(figure.SERIES_LEGEND_PLUGIN_ID), `the legend-sample plugin is on (${ids.join(", ")})`);
  assert.ok(ids.includes(figure.LINE_END_LABEL_PLUGIN_ID), "and the end labels are still drawn");

  const items = legendItemsOf(js);
  items.forEach((item, index) => {
    assert.equal(item.datasetIndex, index, `item ${index} keeps datasetIndex: chart.js's click toggles it`);
    assert.equal(item.pointStyle, figure.SERIES_SHAPES[index], `item ${index} carries the shape`);
    assert.deepEqual(item.lineDash, [...figure.SERIES_DASHES[index]], `item ${index} carries the dash`);
    assert.equal(item.strokeStyle, js.data.datasets[index].borderColor, `item ${index} carries the colour`);
  });

  // WHAT THE PLUGIN DRAWS. A 28px sample at each item's own box, in that series' dash and colour, with the
  // shape centred on it at the CHART's point radius (not a stretched ellipse).
  const { ctx, calls } = recordingContext();
  const boxes = [
    { left: 10, top: 4, width: 120, height: 12 },
    { left: 150, top: 4, width: 120, height: 12 },
    { left: 290, top: 4, width: 120, height: 12 },
  ];
  figure.SERIES_LEGEND_PLUGIN.afterDraw({
    ctx, legend: { legendItems: items, legendHitBoxes: boxes }, data: js.data,
  });
  const perItem = sampleCalls(calls);
  assert.equal(perItem.length, 3, "one sample per legend item");

  perItem.forEach((drawn, index) => {
    const box = boxes[index];
    const centreX = box.left + figure.LINE_LEGEND_SAMPLE_WIDTH / 2;
    const centreY = box.top + box.height / 2;
    const radius = js.data.datasets[index].pointRadius;
    const dashes = drawn.filter((call) => call.name === "setLineDash").map((call) => call.args[0]);
    assert.deepEqual(dashes[0], [...figure.SERIES_DASHES[index]], `series ${index}: the sample's dash`);
    assert.ok(
      drawn.some((call) => call.name === "strokeStyle" && call.args[0] === js.data.datasets[index].borderColor),
      `series ${index}: the sample is drawn in the series' colour`,
    );
    const moveTo = drawn.find((call) => call.name === "moveTo");
    const lineTo = drawn.find((call) => call.name === "lineTo");
    assert.deepEqual(moveTo.args, [box.left, centreY], `series ${index}: the sample starts at the item's box`);
    assert.deepEqual(
      lineTo.args,
      [box.left + figure.LINE_LEGEND_SAMPLE_WIDTH, centreY],
      `series ${index}: and is ${figure.LINE_LEGEND_SAMPLE_WIDTH}px long`,
    );

    if (index === 0) {
      // circle: one arc, centred on the sample, at the chart's point radius
      const arc = drawn.find((call) => call.name === "arc");
      assert.ok(arc, "series 0's shape is the circle");
      assert.equal(arc.args[0], centreX, "the shape is centred on the sample");
      assert.equal(arc.args[1], centreY);
      assert.equal(arc.args[2], radius, `the shape's radius is the chart's point radius (${radius})`);
    } else if (index === 1) {
      // triangle: three vertices, each at the point radius from the sample's centre
      const points = drawn.filter((call) => call.name === "moveTo" || call.name === "lineTo").slice(2);
      assert.equal(points.length, 3, "series 1's shape is a triangle");
      for (const point of points) {
        const distance = Math.hypot(point.args[0] - centreX, point.args[1] - centreY);
        assert.ok(Math.abs(distance - radius) < 1e-6, `a vertex sits at the point radius (${distance})`);
      }
    } else {
      // rect: a square whose half-extent is radius/√2 (a STRETCHED one would be wider than it is tall)
      const rect = drawn.find((call) => call.name === "rect");
      assert.ok(rect, "series 2's shape is the rect");
      const half = radius * Math.SQRT1_2;
      assert.ok(Math.abs(rect.args[0] - (centreX - half)) < 1e-6, "the rect starts at the sample's centre");
      assert.ok(Math.abs(rect.args[2] - 2 * half) < 1e-6, "and is as wide as the shape's own radius allows");
      assert.ok(Math.abs(rect.args[3] - 2 * half) < 1e-6, "and exactly as tall (never an ellipse)");
    }
  });
});

test("(12b) the LINE legend's picture differs from a shape-only legend, and a click still toggles a series", async (t) => {
  const config = { type: "line", xCol: "year", yCol: "value", groupCol: "org" };
  const sampled = await legendBandPng(buildChartJsConfig(config, LINE_ROWS));
  assertPng(sampled, "the 3-series line chart's legend");

  // The legend the review complained about: the shape alone, stretched to an 18px-wide box, no sample.
  const shapeOnly = buildChartJsConfig(config, LINE_ROWS);
  shapeOnly.plugins = shapeOnly.plugins.filter((plugin) => plugin.id !== figure.SERIES_LEGEND_PLUGIN_ID);
  shapeOnly.options.plugins.legend.labels.pointStyleWidth = 18;
  delete shapeOnly.options.plugins.legend.labels.boxHeight;
  const stretched = await legendBandPng(shapeOnly);
  assert.equal(
    sampled.equals(stretched),
    false,
    "the line samples DREW: the legend band must differ from the shape-only one",
  );

  // The click still toggles: chart.js's own legend onClick, on the datasetIndex the items carry.
  const { default: Chart } = await import("chart.js/auto");
  const canvas = createCanvas(900, 420);
  const chart = new Chart(canvas.getContext("2d"), buildChartJsConfig(config, LINE_ROWS));
  try {
    assert.equal(chart.isDatasetVisible(1), true, "series 1 starts visible");
    chart.legend.options.onClick({ type: "click" }, chart.legend.legendItems[1], chart.legend);
    assert.equal(chart.isDatasetVisible(1), false, "a legend click still hides that series");
  } finally {
    chart.destroy();
  }

  const dir = outDir();
  const file = join(dir, "three-series-line-legend.png");
  writeFileSync(file, sampled);
  t.diagnostic(`3-series line legend PNG: ${file}`);
  console.log(`[t8f] 3-series line legend PNG written to ${file}`);
});

test("(13) a POINT chart's legend is the shape ALONE, at the chart's point radius (never stretched)", async () => {
  const rows = [
    { x: 1, y: 3, group: "Alpha" },
    { x: 2, y: 5, group: "Alpha" },
    { x: 1, y: 4, group: "Beta" },
    { x: 2, y: 2, group: "Beta" },
  ];
  const js = buildChartJsConfig({ type: "scatter", xCol: "x", yCol: "y", groupCol: "group" }, rows);
  const raw = js.options.plugins.legend.labels;
  const radius = js.data.datasets[0].pointRadius;
  assert.ok(radius >= 5, `the chart draws points of radius ${radius}`);

  assert.equal(raw.usePointStyle, true, "the legend shows the SHAPE");
  assert.equal(
    Object.hasOwn(raw, "pointStyleWidth"),
    false,
    "no pointStyleWidth: that option is what stretched the glyph into an ellipse",
  );
  assert.equal(raw.boxWidth, radius * 2, "the box is the point's diameter wide");
  assert.equal(raw.boxHeight, radius * Math.SQRT2, "and sized so chart.js derives the point radius from it");
  assert.equal(Object.hasOwn(js, "plugins"), false, "a point chart needs no legend plugin");

  // What chart.js will actually draw: radius = boxHeight·√2/2, capped at the legend's font size.
  const { default: Chart } = await import("chart.js/auto");
  const { toFont } = await import("chart.js/helpers");
  const canvas = createCanvas(600, 400);
  const chart = new Chart(canvas.getContext("2d"), js);
  try {
    const resolved = chart.legend.options.labels;
    const fontSize = toFont(resolved.font).size;
    const drawnRadius = (Math.min(resolved.boxHeight, fontSize) * Math.SQRT2) / 2;
    assert.ok(
      Math.abs(drawnRadius - radius) < 1e-6,
      `chart.js draws radius ${drawnRadius}, the chart's points are ${radius}`,
    );
    assert.deepEqual(
      chart.legend.legendItems.map((item) => item.pointStyle),
      js.data.datasets.map((dataset) => dataset.pointStyle),
      "each item carries its own series' shape",
    );
  } finally {
    chart.destroy();
  }
});

test("(14) the style lists are EIGHT long, the first six keep their exact look, and no two styles draw alike", async () => {
  assert.deepEqual(
    [...figure.SERIES_DASHES.slice(0, 6)],
    [[], [8, 4], [2, 3], [12, 4, 2, 4], [4, 4], [1, 4]],
    "the first six dashes are unchanged (an existing figure keeps its look)",
  );
  assert.deepEqual(
    [...figure.SERIES_SHAPES.slice(0, 6)],
    ["circle", "triangle", "rect", "rectRot", "star", "crossRot"],
    "the first six shapes are unchanged",
  );
  assert.deepEqual(
    [...figure.SERIES_PATTERNS.slice(0, 6)],
    ["solid", "diagonal", "dots", "cross-hatch", "horizontal", "vertical"],
    "the first six bar patterns are unchanged",
  );
  assert.deepEqual([...figure.SERIES_SHAPES.slice(6)], ["cross", "rectRounded"], "the two added shapes");
  assert.deepEqual(
    [...figure.SERIES_PATTERNS.slice(6)],
    ["reverse-diagonal", "checker"],
    "the two added bar patterns",
  );
  for (const [name, list] of [
    ["dashes", figure.SERIES_DASHES], ["shapes", figure.SERIES_SHAPES], ["patterns", figure.SERIES_PATTERNS],
  ]) {
    assert.ok(list.length >= 8, `the ${name} list is at least eight long (${list.length})`);
    assert.equal(new Set(list.map(String)).size, list.length, `the ${name} list carries no duplicate`);
  }
  assert.equal(
    figure.SERIES_STYLE_LIMIT,
    Math.min(figure.SERIES_DASHES.length, figure.SERIES_SHAPES.length, figure.SERIES_PATTERNS.length),
    "the limit is the SHORTEST list (one index names one entry in each)",
  );
  assert.equal(figure.SERIES_STYLE_LIMIT, 8, "and that is eight");

  // EVERY shape still reads at the size a figure draws it: each paints different pixels at radius 5.
  const { drawPoint } = await import("chart.js/helpers");
  const pictures = new Map();
  for (const style of figure.SERIES_SHAPES) {
    const canvas = createCanvas(24, 24);
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#0f172a";
    ctx.strokeStyle = "#0f172a";
    drawPoint(ctx, { pointStyle: style, radius: 5, rotation: 0, borderWidth: 1 }, 12, 12);
    pictures.set(style, Buffer.from(ctx.getImageData(0, 0, 24, 24).data).toString("base64"));
  }
  const identical = [];
  for (const [style, picture] of pictures) {
    for (const [other, theirs] of pictures) {
      if (other !== style && picture === theirs) identical.push(`${style}=${other}`);
    }
  }
  assert.deepEqual(identical, [], `every shape draws differently (${figure.SERIES_SHAPES.join(", ")})`);
});

test("(14b) an 8-series bar gets eight different patterns, draws, and writes its diagnostic PNG", async (t) => {
  const orgs = ["NORTH", "SOUTH", "EAST", "WEST", "CENTRAL", "VALLEY", "COAST", "HILL"];
  const fields = orgs.map((_, index) => `v${index}`);
  const rows = ["Alpha", "Beta", "Gamma"].map((district, at) =>
    Object.fromEntries([["district", district], ...fields.map((field, index) => [field, 2 + at + index])]));
  const config = { chart_type: "grouped_bar", x_field: "district", y_fields: fields, yLabels: orgs };
  const js = buildChartJsConfig(config, rows);
  assert.equal(js.data.datasets.length, 8, "one dataset per series");
  assert.equal(typeof js.data.datasets[0].backgroundColor, "string", "series 0 keeps the solid fill");
  const patterns = new Set();
  js.data.datasets.slice(1).forEach((dataset, at) => {
    assert.ok(isCanvasPattern(dataset.backgroundColor), `series ${at + 1} is a pattern`);
    patterns.add(String(dataset.backgroundColor));
  });
  assert.equal(figure.seriesStyleWarning(js), null, "eight series are all told apart, so there is no warning");

  const png = await renderChart({ config, rows, width: 1000, height: 620 });
  assertPng(png, "an 8-series grouped bar");
  const dir = outDir();
  const file = join(dir, "eight-series-bar.png");
  writeFileSync(file, png);
  t.diagnostic(`8-series bar PNG: ${file}`);
  console.log(`[t8f] 8-series bar PNG written to ${file}`);
});

test("(15) seriesStyleWarning is null up to the style limit, then ONE line saying what repeats", async () => {
  const barOf = (count) => buildChartJsConfig(
    { chart_type: "grouped_bar", x_field: "x", y_fields: Array.from({ length: count }, (_, at) => `v${at}`) },
    [Object.fromEntries([["x", "A"], ...Array.from({ length: count }, (_, at) => [`v${at}`, at + 1])])],
  );
  const lineOf = (count) => {
    const rows = [];
    for (let series = 0; series < count; series += 1) {
      [1, 2, 3].forEach((value, at) => rows.push({ year: String(2019 + at), org: `O${series}`, value: value + series }));
    }
    return buildChartJsConfig({ type: "line", xCol: "year", yCol: "value", groupCol: "org" }, rows);
  };

  assert.equal(figure.seriesStyleWarning(barOf(2)), null, "two series are told apart");
  assert.equal(figure.seriesStyleWarning(barOf(6)), null, "six (the old list's length) are told apart");
  assert.equal(figure.seriesStyleWarning(barOf(figure.SERIES_STYLE_LIMIT)), null, "eight are all told apart");
  assert.equal(figure.seriesStyleWarning(lineOf(figure.SERIES_STYLE_LIMIT)), null, "eight line series too");

  const many = barOf(figure.SERIES_STYLE_LIMIT + 1);
  const text = figure.seriesStyleWarning(many);
  assert.equal(typeof text, "string", "nine series need a word");
  assert.equal(text.includes("\n"), false, "it is ONE line");
  assert.match(text, /this chart has 9 series/, text);
  assert.match(text, /series 9 and later repeat an earlier style/, text);
  assert.match(text, /differ by colour only/, text);
  assert.match(
    figure.seriesStyleWarning(lineOf(figure.SERIES_STYLE_LIMIT + 1)),
    /end label/,
    "a line chart says its end labels still name the series",
  );

  // Never throws, whatever it is handed, and a single-series chart never warns.
  for (const odd of [undefined, null, {}, { data: {} }, { data: { datasets: null } }, 7, "x", []]) {
    assert.equal(figure.seriesStyleWarning(odd), null, `no warning for ${JSON.stringify(odd)}`);
  }
  assert.equal(
    figure.seriesStyleWarning(buildChartJsConfig({ type: "bar", xCol: "district", yCol: "value" }, SINGLE_ROWS)),
    null,
    "a single-series chart has nothing to repeat",
  );

  // The renderer never THROWS for it: the nine-series chart still draws.
  const many2 = barOf(figure.SERIES_STYLE_LIMIT + 1);
  assertPng(
    await renderChart({
      config: {
        chart_type: "grouped_bar",
        x_field: "x",
        y_fields: Array.from({ length: figure.SERIES_STYLE_LIMIT + 1 }, (_, at) => `v${at}`),
      },
      rows: [Object.fromEntries([["x", "A"], ...Array.from(
        { length: figure.SERIES_STYLE_LIMIT + 1 },
        (_, at) => [`v${at}`, at + 1],
      )])],
      width: 900,
      height: 500,
    }),
    "a nine-series bar still renders",
  );
  assert.equal(many2.data.datasets.length, figure.SERIES_STYLE_LIMIT + 1);
});

test("(16) the end-label padding MERGES into an existing layout instead of replacing it", () => {
  const options = { layout: { autoPadding: false, padding: { top: 7, left: 3 } }, scales: { x: {} } };
  const merged = figure.mergeLayoutPadding(options, 120);
  assert.equal(merged, options, "the same options object comes back");
  assert.equal(options.layout.autoPadding, false, "a pre-set layout key is KEPT");
  assert.deepEqual(options.layout.padding, { top: 7, left: 3, right: 120 }, "and only right padding is set");
  assert.deepEqual(options.scales, { x: {} }, "nothing else in the options moved");

  const numeric = { layout: { padding: 9 } };
  figure.mergeLayoutPadding(numeric, 40);
  assert.deepEqual(
    numeric.layout.padding,
    { top: 9, right: 40, bottom: 9, left: 9 },
    "a numeric padding is expanded to its four sides, then right is raised",
  );

  const bigger = { layout: { padding: { right: 300 } } };
  figure.mergeLayoutPadding(bigger, 40);
  assert.equal(bigger.layout.padding.right, 300, "a bigger right padding is never shrunk");

  const bare = {};
  figure.mergeLayoutPadding(bare, 30);
  assert.deepEqual(bare.layout, { padding: { right: 30 } }, "no layout at all: one is made");

  const untouched = {};
  figure.mergeLayoutPadding(untouched, 0);
  assert.deepEqual(untouched, {}, "no padding needed: nothing is added");

  // …and the renderer really uses it: a 2-series line chart keeps every other option and gains right padding.
  const js = buildChartJsConfig({ type: "line", xCol: "year", yCol: "value", groupCol: "org" }, LINE_ROWS);
  assert.ok(js.options.layout.padding.right > 0, "the right padding the end labels need is there");
  assert.equal(js.options.scales.y.beginAtZero, true, "and the scales are untouched");
  assert.equal(js.options.responsive, false, "as is the rest of the options");
});