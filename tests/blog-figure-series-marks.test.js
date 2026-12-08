/**
 * T8e: a blog figure with SEVERAL series must be readable WITHOUT colour.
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
 * The index wraps with `%` past the six styles, so the 7th series reads like the 1st (the end labels and
 * the legend carry it from there).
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
  assert.deepEqual(
    [...figure.SERIES_DASHES],
    [[], [8, 4], [2, 3], [12, 4, 2, 4], [4, 4], [1, 4]],
    "line dashes, index 0 solid",
  );
  assert.deepEqual(
    [...figure.SERIES_SHAPES],
    ["circle", "triangle", "rect", "rectRot", "star", "crossRot"],
    "point shapes, index 0 circle",
  );
  assert.deepEqual(
    [...figure.SERIES_PATTERNS],
    ["solid", "diagonal", "dots", "cross-hatch", "horizontal", "vertical"],
    "bar fill patterns, index 0 solid",
  );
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

test("(9) the 7th series wraps to the 1st style (colour keeps going, the cue repeats)", () => {
  const orgs = ["A", "B", "C", "D", "E", "F", "G"];
  const rows = [];
  orgs.forEach((org, series) => {
    [1, 2, 3].forEach((value, index) => rows.push({ year: String(2019 + index), org, value: value + series }));
  });
  const line = buildChartJsConfig({ type: "line", xCol: "year", yCol: "value", groupCol: "org" }, rows);
  assert.equal(line.data.datasets.length, 7);
  assert.deepEqual(line.data.datasets[6].borderDash, [...figure.SERIES_DASHES[0]], "the 7th line is solid");
  assert.equal(line.data.datasets[6].pointStyle, figure.SERIES_SHAPES[0], "and draws the circle");
  assert.notEqual(
    line.data.datasets[6].backgroundColor,
    line.data.datasets[0].backgroundColor,
    "its colour still differs (colour stays as a redundant cue)",
  );

  const bars = buildChartJsConfig(
    { chart_type: "grouped_bar", x_field: "year", y_fields: orgs.map((org) => `v${org}`) },
    [{ year: "2019", vA: 1, vB: 2, vC: 3, vD: 4, vE: 5, vF: 6, vG: 7 }],
  );
  assert.equal(bars.data.datasets.length, 7);
  assert.ok(isCanvasPattern(bars.data.datasets[1].backgroundColor), "the 2nd bar is patterned");
  assert.equal(typeof bars.data.datasets[6].backgroundColor, "string", "the 7th bar wraps back to SOLID");
  assert.equal(bars.data.datasets[6].backgroundColor, "rgba(13, 148, 136, 0.85)", "with the 7th palette colour");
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