// The one chart mapper (#64 T3): a small chart description in, a Vega-Lite v5 spec out.
//
// Two callers share it — the Data Dashboard's builder and the script that converts old case-study
// charts — so the contract is pinned here twice over: (1) one golden spec per type, checked key by
// key; (2) the SAME specs pushed through the real Reports `chart` present block, which writes the
// run's rows into `data.values` keeping only the columns the spec reads: every one named under a
// `field`/`groupby` key, plus a `fold` transform's own input columns. If the mapper ever stops naming
// a column the chart reads, the block silently drops it and the chart draws from holes — that is what
// the block tests below catch.
//
// A column name is data, never code: it only ever appears as a `field` value (or a `fold` entry), and
// a name carrying `.`, `[`, `]` or `\` is escaped the Vega-Lite way so it is read as one name rather
// than a path. The block unescapes it back to the row key itself, so the spec needs no carrier.

import test from "node:test";
import assert from "node:assert/strict";

import { chartSpec, fromCaseStudyConfig } from "../servers/shared/chart-spec.js";
import { chartBlock } from "../servers/gateway/reports/blocks/present/chart.js";

const SCHEMA = "https://vega.github.io/schema/vega-lite/v5.json";
const FORBIDDEN_KEYS = ["url", "href", "datasets"];

function spec(desc, options) {
  const res = chartSpec(desc, options);
  assert.equal(res.ok, true, `expected a spec, got errors: ${JSON.stringify(res.errors)}`);
  return res.spec;
}

function errorsOf(desc, options) {
  const res = chartSpec(desc, options);
  assert.equal(res.ok, false, `expected a refusal, got ${JSON.stringify(res.spec)}`);
  return res.errors;
}

function readFence(out) {
  const { markdown } = out.sections.at(-1);
  assert.match(markdown, /^```vega-lite\n/);
  assert.match(markdown, /\n```$/);
  return JSON.parse(markdown.slice("```vega-lite\n".length, -"\n```".length));
}

function runChart(vlSpec, items) {
  return chartBlock.run(
    { block: { settings: { spec: vlSpec } }, blockId: "c1" },
    { items, sections: [] },
  );
}

/** Every key anywhere in a spec, at any depth. */
function keysAnywhere(node, found = new Set()) {
  if (Array.isArray(node)) {
    for (const entry of node) keysAnywhere(entry, found);
    return found;
  }
  if (node && typeof node === "object") {
    for (const [key, value] of Object.entries(node)) {
      found.add(key);
      keysAnywhere(value, found);
    }
  }
  return found;
}

/** Every `data` node anywhere in a spec, at any depth. */
function dataNodes(node, found = []) {
  if (Array.isArray(node)) {
    for (const entry of node) dataNodes(entry, found);
    return found;
  }
  if (node && typeof node === "object") {
    for (const [key, value] of Object.entries(node)) {
      if (key === "data") found.push(value);
      dataNodes(value, found);
    }
  }
  return found;
}

/* --------------------------------------------------------------- 1. one golden spec per type */

test("bar: a bar mark, nominal x in data order, quantitative y with its format", () => {
  assert.deepEqual(
    chartSpec({
      type: "bar",
      x: "month",
      y: ["sales"],
      title: "Sales by month",
      xTitle: "Month",
      yTitle: "Sales",
      yFormat: "$,.0f",
    }),
    {
      ok: true,
      notes: [],
      spec: {
        $schema: SCHEMA,
        width: "container",
        title: "Sales by month",
        mark: { type: "bar" },
        encoding: {
          x: { field: "month", type: "nominal", sort: null, axis: { title: "Month" } },
          y: { field: "sales", type: "quantitative", axis: { title: "Sales", format: "$,.0f" } },
          tooltip: [{ field: "sales", type: "quantitative", format: "$,.0f" }],
        },
      },
    },
  );
});

test("bar with a series: colour, and the groups offset rather than stacked", () => {
  assert.deepEqual(
    chartSpec({
      type: "bar",
      x: "month",
      y: ["sales"],
      series: "region",
      colorMap: { North: "#1f77b4", South: "#d62728" },
    }),
    {
      ok: true,
      notes: [],
      spec: {
        $schema: SCHEMA,
        width: "container",
        mark: { type: "bar" },
        encoding: {
          x: { field: "month", type: "nominal", sort: null },
          y: { field: "sales", type: "quantitative" },
          color: {
            field: "region",
            type: "nominal",
            scale: { domain: ["North", "South"], range: ["#1f77b4", "#d62728"] },
          },
          xOffset: { field: "region", type: "nominal" },
        },
      },
    },
  );
});

test("bar stacked and horizontal: the axes swap, the series stacks, one colour paints the mark", () => {
  assert.deepEqual(
    chartSpec({
      type: "bar",
      x: "month",
      y: ["sales"],
      series: "region",
      stacked: true,
      horizontal: true,
      color: "#336699",
    }),
    {
      ok: true,
      notes: [],
      spec: {
        $schema: SCHEMA,
        width: "container",
        mark: { type: "bar", color: "#336699" },
        encoding: {
          x: { field: "sales", type: "quantitative" },
          y: { field: "month", type: "nominal", sort: null },
          color: { field: "region", type: "nominal" },
        },
      },
    },
  );
});

test("grouped_bar: a fold to key/value, offset by key, yLabels as an inline lookup the colour reads", () => {
  assert.deepEqual(
    chartSpec({
      type: "grouped_bar",
      x: "quarter",
      y: ["revenue", "cost"],
      yLabels: ["Revenue", "Cost"],
      xTitle: "Quarter",
      yTitle: "USD",
    }),
    {
      ok: true,
      notes: [],
      spec: {
        $schema: SCHEMA,
        width: "container",
        transform: [
          { fold: ["revenue", "cost"], as: ["key", "value"] },
          // The caller's names travel as DATA, not as a scale `range` — a range holds colours.
          {
            lookup: "key",
            from: {
              data: { values: [{ key: "revenue", label: "Revenue" }, { key: "cost", label: "Cost" }] },
              key: "key",
              fields: ["label"],
            },
          },
        ],
        mark: { type: "bar" },
        encoding: {
          x: { field: "quarter", type: "nominal", sort: null, axis: { title: "Quarter" } },
          xOffset: { field: "key", type: "nominal" },
          y: { field: "value", type: "quantitative", axis: { title: "USD" } },
          // The legend names the folded columns; the y title stays on the axis only, as before.
          color: { field: "label", type: "nominal", title: null },
        },
      },
    },
  );
});

test("grouped_bar without yLabels: no lookup, colour by the folded key, the map's own keys", () => {
  assert.deepEqual(
    chartSpec({
      type: "grouped_bar",
      x: "quarter",
      y: ["revenue", "cost"],
      colorMap: { revenue: "#1f77b4", cost: "#d62728" },
    }),
    {
      ok: true,
      notes: [],
      spec: {
        $schema: SCHEMA,
        width: "container",
        transform: [{ fold: ["revenue", "cost"], as: ["key", "value"] }],
        mark: { type: "bar" },
        encoding: {
          x: { field: "quarter", type: "nominal", sort: null },
          xOffset: { field: "key", type: "nominal" },
          y: { field: "value", type: "quantitative" },
          color: {
            field: "key",
            type: "nominal",
            scale: { domain: ["revenue", "cost"], range: ["#1f77b4", "#d62728"] },
          },
        },
      },
    },
  );
});

test("yLabels and colorMap together: the map is keyed by the DISPLAYED label, nothing is dropped", () => {
  const res = chartSpec({
    type: "grouped_bar",
    x: "quarter",
    y: ["revenue", "cost"],
    yLabels: ["Revenue", "Cost"],
    colorMap: { Revenue: "#1f77b4", Cost: "#d62728" },
  });
  assert.equal(res.ok, true);
  assert.deepEqual(res.notes, [], "a colorMap beside yLabels is used, not dropped");
  assert.deepEqual(res.spec.encoding.color, {
    field: "label",
    type: "nominal",
    title: null,
    scale: { domain: ["Revenue", "Cost"], range: ["#1f77b4", "#d62728"] },
  });
  assert.deepEqual(res.spec.transform[1].from.data.values, [
    { key: "revenue", label: "Revenue" },
    { key: "cost", label: "Cost" },
  ], "the labels still come from the lookup, not from the colour scale");
});

test("line: a line mark with points, ordinal x for text labels, colour by series", () => {
  assert.deepEqual(
    chartSpec(
      { type: "line", x: "day", y: ["temp"], series: "city" },
      { sampleRow: { day: "Mon", temp: 12, city: "Oslo" } },
    ),
    {
      ok: true,
      notes: [],
      spec: {
        $schema: SCHEMA,
        width: "container",
        mark: { type: "line", point: true },
        encoding: {
          x: { field: "day", type: "ordinal", sort: null },
          y: { field: "temp", type: "quantitative" },
          color: { field: "city", type: "nominal" },
        },
      },
    },
  );
});

test("line: a numeric sample makes the x axis quantitative", () => {
  assert.deepEqual(
    chartSpec(
      { type: "line", x: "year", y: ["temp"] },
      { sampleRow: { year: 2024, temp: 12 } },
    ),
    {
      ok: true,
      notes: [],
      spec: {
        $schema: SCHEMA,
        width: "container",
        mark: { type: "line", point: true },
        encoding: {
          x: { field: "year", type: "quantitative" },
          y: { field: "temp", type: "quantitative" },
        },
      },
    },
  );
});

test("scatter: a point mark, both axes quantitative, colour by series", () => {
  assert.deepEqual(
    chartSpec({ type: "scatter", x: "height", y: ["weight"], series: "team", color: "#123abc" }),
    {
      ok: true,
      notes: [],
      spec: {
        $schema: SCHEMA,
        width: "container",
        mark: { type: "point", color: "#123abc" },
        encoding: {
          x: { field: "height", type: "quantitative" },
          y: { field: "weight", type: "quantitative" },
          color: { field: "team", type: "nominal" },
        },
      },
    },
  );
});

test("pie: an arc mark, theta from y, colour from x", () => {
  assert.deepEqual(chartSpec({ type: "pie", x: "channel", y: ["spend"] }), {
    ok: true,
    notes: [],
    spec: {
      $schema: SCHEMA,
      width: "container",
      mark: { type: "arc" },
      encoding: {
        theta: { field: "spend", type: "quantitative" },
        color: { field: "channel", type: "nominal" },
      },
    },
  });
});

test("a tooltip prefix or suffix is dropped, with a note, never built into an expression", () => {
  const res = chartSpec({
    type: "bar",
    x: "month",
    y: ["sales"],
    tooltipPrefix: "$",
    tooltipSuffix: "k",
  });
  assert.equal(res.ok, true);
  assert.deepEqual(res.notes, ["tooltipPrefix_dropped", "tooltipSuffix_dropped"]);
  assert.equal(JSON.stringify(res.spec).includes("datum"), false, "no expression reaches the spec");
  assert.equal(Object.hasOwn(res.spec.encoding, "tooltip"), false);
});

test("an empty prefix or suffix is nothing lost, so no note", () => {
  const res = chartSpec({ type: "bar", x: "month", y: ["sales"], tooltipPrefix: "", tooltipSuffix: "" });
  assert.deepEqual(res.notes, []);
});

/* ----------------------------------------------------------------- 2. every refusal, named */

test("an unknown key is an error, each one named", () => {
  assert.deepEqual(chartSpec({ type: "bar", x: "m", y: ["s"], bogus: 1, another: 2 }), {
    ok: false,
    errors: ["bogus", "another"],
  });
});

test("the description itself must be a plain object", () => {
  assert.deepEqual(chartSpec(null), { ok: false, errors: ["desc"] });
  assert.deepEqual(chartSpec(["bar"]), { ok: false, errors: ["desc"] });
});

test("type is required and must be one of the five", () => {
  assert.deepEqual(chartSpec({}), { ok: false, errors: ["type", "x", "y"] });
  assert.deepEqual(chartSpec({ x: "m", y: ["s"] }), { ok: false, errors: ["type"] });
  assert.deepEqual(chartSpec({ type: "area", x: "m", y: ["s"] }), { ok: false, errors: ["type"] });
});

test("x is required, and is a column name of at most 200 characters", () => {
  assert.deepEqual(chartSpec({ type: "bar", y: ["s"] }), { ok: false, errors: ["x"] });
  assert.deepEqual(chartSpec({ type: "bar", x: "", y: ["s"] }), { ok: false, errors: ["x"] });
  assert.deepEqual(chartSpec({ type: "bar", x: "c".repeat(201), y: ["s"] }), { ok: false, errors: ["x"] });
  assert.deepEqual(chartSpec({ type: "bar", x: 7, y: ["s"] }), { ok: false, errors: ["x"] });
});

test("y length: exactly one for every type but grouped_bar, which takes one or more", () => {
  assert.deepEqual(chartSpec({ type: "bar", x: "m", y: [] }), { ok: false, errors: ["y"] });
  assert.deepEqual(chartSpec({ type: "bar", x: "m", y: ["a", "b"] }), { ok: false, errors: ["y"] });
  assert.deepEqual(chartSpec({ type: "grouped_bar", x: "m", y: [] }), { ok: false, errors: ["y"] });
  // One folded column is a plain bar drawn through the fold — the old renderer drew one too.
  assert.equal(chartSpec({ type: "grouped_bar", x: "m", y: ["a"] }).ok, true);
  assert.deepEqual(chartSpec({ type: "bar", x: "m", y: "s" }), { ok: false, errors: ["y"] });
  assert.deepEqual(chartSpec({ type: "bar", x: "m", y: [""] }), { ok: false, errors: ["y"] });
});

test("series is a column name", () => {
  assert.deepEqual(chartSpec({ type: "bar", x: "m", y: ["s"], series: 3 }), { ok: false, errors: ["series"] });
});

test("stacked is a boolean and only a bar stacks", () => {
  assert.deepEqual(chartSpec({ type: "bar", x: "m", y: ["s"], stacked: "yes" }), {
    ok: false,
    errors: ["stacked"],
  });
  assert.deepEqual(chartSpec({ type: "line", x: "m", y: ["s"], stacked: true }), {
    ok: false,
    errors: ["stacked"],
  });
});

test("horizontal is a boolean and only bar or grouped_bar may lie down", () => {
  assert.deepEqual(chartSpec({ type: "scatter", x: "m", y: ["s"], horizontal: true }), {
    ok: false,
    errors: ["horizontal"],
  });
  assert.deepEqual(chartSpec({ type: "bar", x: "m", y: ["s"], horizontal: 1 }), {
    ok: false,
    errors: ["horizontal"],
  });
});

test("titles are strings of at most 200 characters", () => {
  assert.deepEqual(chartSpec({ type: "bar", x: "m", y: ["s"], title: "t".repeat(201) }), {
    ok: false,
    errors: ["title"],
  });
  assert.deepEqual(chartSpec({ type: "bar", x: "m", y: ["s"], xTitle: 5 }), {
    ok: false,
    errors: ["xTitle"],
  });
  assert.deepEqual(chartSpec({ type: "bar", x: "m", y: ["s"], yTitle: "t".repeat(201) }), {
    ok: false,
    errors: ["yTitle"],
  });
});

test("yFormat is a d3-format string and nothing that could pose as code", () => {
  assert.deepEqual(chartSpec({ type: "bar", x: "m", y: ["s"], yFormat: "'; drop table" }), {
    ok: false,
    errors: ["yFormat"],
  });
  assert.deepEqual(chartSpec({ type: "bar", x: "m", y: ["s"], yFormat: ",".repeat(21) }), {
    ok: false,
    errors: ["yFormat"],
  });
  assert.deepEqual(chartSpec({ type: "bar", x: "m", y: ["s"], yFormat: 5 }), {
    ok: false,
    errors: ["yFormat"],
  });
});

test("tooltip prefix and suffix are short strings", () => {
  assert.deepEqual(chartSpec({ type: "bar", x: "m", y: ["s"], tooltipPrefix: "x".repeat(21) }), {
    ok: false,
    errors: ["tooltipPrefix"],
  });
  assert.deepEqual(chartSpec({ type: "bar", x: "m", y: ["s"], tooltipSuffix: 9 }), {
    ok: false,
    errors: ["tooltipSuffix"],
  });
});

test("a colour is a hex value, and a colour map is value -> #rrggbb, fifty entries at most", () => {
  assert.deepEqual(chartSpec({ type: "bar", x: "m", y: ["s"], color: "red" }), {
    ok: false,
    errors: ["color"],
  });
  assert.deepEqual(chartSpec({ type: "bar", x: "m", y: ["s"], color: "#12345" }), {
    ok: false,
    errors: ["color"],
  });
  assert.deepEqual(chartSpec({ type: "bar", x: "m", y: ["s"], series: "g", colorMap: { North: "blue" } }), {
    ok: false,
    errors: ["colorMap"],
  });
  assert.deepEqual(chartSpec({ type: "bar", x: "m", y: ["s"], series: "g", colorMap: "nope" }), {
    ok: false,
    errors: ["colorMap"],
  });
  const big = Object.fromEntries(Array.from({ length: 51 }, (_v, i) => [`g${i}`, "#010203"]));
  assert.deepEqual(chartSpec({ type: "bar", x: "m", y: ["s"], series: "g", colorMap: big }), {
    ok: false,
    errors: ["colorMap"],
  });
  assert.equal(chartSpec({ type: "bar", x: "m", y: ["s"], color: "#abc" }).ok, true);
});

test("yLabels names every y column, and only a grouped_bar has them", () => {
  assert.deepEqual(chartSpec({ type: "grouped_bar", x: "m", y: ["a", "b"], yLabels: ["A"] }), {
    ok: false,
    errors: ["yLabels"],
  });
  assert.deepEqual(chartSpec({ type: "grouped_bar", x: "m", y: ["a", "b"], yLabels: ["A", 2] }), {
    ok: false,
    errors: ["yLabels"],
  });
  assert.deepEqual(chartSpec({ type: "bar", x: "m", y: ["a"], yLabels: ["A"] }), {
    ok: false,
    errors: ["yLabels"],
  });
});

/* --------------------------------- 3. through the real block: the data keeps what the chart reads */

const BLOCK_ITEMS = [
  {
    month: "Jan", sales: 10, region: "North", quarter: "Q1", revenue: 5, cost: 3,
    date: "2026-01-01", temp: 20, city: "Oslo", height: 180, weight: 75,
    team: "A", channel: "search", spend: 100, junk: "an unused column",
  },
  {
    month: "Feb", sales: 12, region: "South", quarter: "Q2", revenue: 7, cost: 4,
    date: "2026-02-01", temp: 18, city: "Bergen", height: 165, weight: 61,
    team: "B", channel: "direct", spend: 40, junk: "an unused column",
  },
  {
    month: "Mar", sales: 9, region: "North", quarter: "Q3", revenue: 6, cost: 5,
    date: "2026-03-01", temp: 22, city: "Oslo", height: 172, weight: 68,
    team: "A", channel: "email", spend: 25, junk: "an unused column",
  },
];

const BLOCK_CASES = [
  { desc: { type: "bar", x: "month", y: ["sales"], series: "region" }, kept: ["month", "sales", "region"] },
  { desc: { type: "bar", x: "month", y: ["sales"], horizontal: true }, kept: ["month", "sales"] },
  { desc: { type: "grouped_bar", x: "quarter", y: ["revenue", "cost"] }, kept: ["quarter", "revenue", "cost"] },
  {
    desc: { type: "grouped_bar", x: "quarter", y: ["revenue", "cost"], yLabels: ["Revenue", "Cost"] },
    kept: ["quarter", "revenue", "cost"],
  },
  { desc: { type: "line", x: "date", y: ["temp"], series: "city" }, kept: ["date", "temp", "city"] },
  { desc: { type: "scatter", x: "height", y: ["weight"], series: "team" }, kept: ["height", "weight", "team"] },
  { desc: { type: "pie", x: "channel", y: ["spend"] }, kept: ["channel", "spend"] },
];

test("through the block: every column the chart reads survives, the unused column does not", () => {
  for (const c of BLOCK_CASES) {
    const out = runChart(spec(c.desc), BLOCK_ITEMS);
    assert.equal(out.warnings, undefined, `${c.desc.type}: all rows fit, so no warning`);
    const chart = readFence(out);
    assert.equal(chart.data.values.length, BLOCK_ITEMS.length);
    assert.deepEqual(
      chart.data.values,
      BLOCK_ITEMS.map((item) => Object.fromEntries(c.kept.map((k) => [k, item[k]]))),
      `${c.desc.type}: the rows carry exactly the columns the spec reads`,
    );
    for (const row of chart.data.values) {
      assert.equal(Object.hasOwn(row, "junk"), false, `${c.desc.type}: the unused column is gone`);
    }
  }
});

test("through the block: grouped_bar keeps all of y, not just its own fold output", () => {
  const chart = readFence(runChart(
    spec({ type: "grouped_bar", x: "quarter", y: ["revenue", "cost"] }),
    BLOCK_ITEMS,
  ));
  for (const row of chart.data.values) {
    assert.deepEqual(Object.keys(row).sort(), ["cost", "quarter", "revenue"]);
  }
});

/* ---------------------------------------- 4. a column name that looks like a path is escaped */

test("a column named a.b[0] is escaped in field, and the block still keeps that column", () => {
  const vlSpec = spec({ type: "bar", x: "a.b[0]", y: ["count"] });
  assert.equal(vlSpec.encoding.x.field, "a\\.b\\[0\\]", "backslash before each of . [ ]");
  assert.equal(vlSpec.encoding.y.field, "count");
  // No carrier of any kind: the block unescapes the `field` value itself, so the raw row key is what
  // it narrows the rows to — and the spec stays a plain Vega-Lite spec everywhere else.
  assert.equal(Object.hasOwn(vlSpec, "usermeta"), false);

  const out = runChart(vlSpec, [{ "a.b[0]": "left", count: 4, junk: "unused" }]);
  assert.equal(out.warnings, undefined);
  const chart = readFence(out);
  assert.deepEqual(chart.data.values, [{ "a.b[0]": "left", count: 4 }]);
});

test("a column name carrying a backslash is escaped too, and comes back whole", () => {
  const vlSpec = spec({ type: "bar", x: "a\\b", y: ["count"] });
  assert.equal(vlSpec.encoding.x.field, "a\\\\b", "the backslash itself is escaped");
  const chart = readFence(runChart(vlSpec, [{ "a\\b": "left", count: 4, junk: "unused" }]));
  assert.deepEqual(chart.data.values, [{ "a\\b": "left", count: 4 }]);
});

test("a plain column name is not escaped and adds no carrier key", () => {
  const vlSpec = spec({ type: "bar", x: "month", y: ["sales"] });
  assert.equal(vlSpec.encoding.x.field, "month");
  assert.equal(Object.hasOwn(vlSpec, "usermeta"), false);
});

test("an escaped folded column survives a grouped_bar through the block", () => {
  const vlSpec = spec({ type: "grouped_bar", x: "a.b[0]", y: ["revenue.total", "cost[1]"] });
  assert.equal(Object.hasOwn(vlSpec, "usermeta"), false, "no carrier: the block reads the fold itself");
  assert.deepEqual(vlSpec.transform, [{ fold: ["revenue\\.total", "cost\\[1\\]"], as: ["key", "value"] }]);
  const out = runChart(vlSpec, [{ "a.b[0]": "Q1", "revenue.total": 5, "cost[1]": 3, junk: "unused" }]);
  assert.equal(out.warnings, undefined);
  assert.deepEqual(readFence(out).data.values, [{ "a.b[0]": "Q1", "revenue.total": 5, "cost[1]": 3 }]);
});

/* ---------------------------------------------------- 5. fromCaseStudyConfig, one per old shape */

test("shape 1 (xCol/yCol): labels, groupCol + stacked, formats, and what is ignored", () => {
  const res = fromCaseStudyConfig(
    {
      type: "bar",
      xCol: "month",
      yCol: "sales",
      groupCol: "region",
      stacked: true,
      xAxisLabel: "Month",
      yAxisLabel: "Sales",
      tooltipPrefix: "$",
      tooltipSuffix: "k",
      yFormat: "$,.0f",
      title: "Revenue",
      description: "a caption the conversion keeps elsewhere",
      backend_id: "be-1",
    },
    { columns: ["month", "sales", "region"], sampleRow: { month: "Jan", sales: 10, region: "North" } },
  );
  assert.equal(res.ok, true);

  assert.deepEqual(res.desc, {
    type: "bar",
    x: "month",
    y: ["sales"],
    series: "region",
    stacked: true,
    xTitle: "Month",
    yTitle: "Sales",
    tooltipPrefix: "$",
    tooltipSuffix: "k",
    yFormat: "$,.0f",
    title: "Revenue",
  });

  assert.deepEqual(res.ignored.sort(), ["backend_id", "description"]);
  assert.deepEqual(res.desc.ignored, undefined, "ignored keys never reach the description");
});

test("shape 1: indexAxis y lies the chart down, orientation horizontal does the same", () => {
  const byIndex = fromCaseStudyConfig(
    { type: "bar", xCol: "month", yCol: "sales", indexAxis: "y" },
    { columns: ["month", "sales"], sampleRow: { month: "Jan", sales: 10 } },
  );
  assert.equal(byIndex.ok, true);
  assert.equal(byIndex.desc.horizontal, true);

  const byOrientation = fromCaseStudyConfig(
    { type: "bar", xCol: "month", yCol: "sales", orientation: "horizontal" },
    { columns: ["month", "sales"], sampleRow: { month: "Jan", sales: 10 } },
  );
  assert.equal(byOrientation.ok, true);
  assert.equal(byOrientation.desc.horizontal, true);
  assert.equal(byOrientation.desc.type, "bar");
});

test("shape 2 (xField/yField): format, colour, title; description and backend_id are ignored", () => {
  const res = fromCaseStudyConfig({
    type: "line",
    xField: "when",
    yField: "value",
    yFormat: ",.1f",
    color: "#336699",
    title: "Trend",
    description: "caption",
    backend_id: "be-2",
  });
  assert.equal(res.ok, true);
  assert.deepEqual(res.desc, {
    type: "line",
    x: "when",
    y: ["value"],
    yFormat: ",.1f",
    color: "#336699",
    title: "Trend",
  });
  assert.deepEqual(res.ignored.sort(), ["backend_id", "description"]);
});

test("shape 2: the spec it maps to is a real spec", () => {
  const res = fromCaseStudyConfig({ type: "scatter", xField: "height", yField: "weight" });
  assert.equal(res.ok, true);
  assert.deepEqual(spec(res.desc).mark, { type: "point" });
});

test("shape 3 (chartType, no axis): x and y come from the columns and the first numeric sample", () => {
  const res = fromCaseStudyConfig(
    {
      chartType: "bar",
      orientation: "horizontal",
      colorField: "region",
      colorMap: { North: "#1f77b4", South: "#d62728" },
      backend_id: "be-3",
      leftover: true,
    },
    {
      columns: ["month", "notes", "sales", "region"],
      sampleRow: { month: "Jan", notes: "n/a", sales: 10, region: "North" },
    },
  );
  assert.equal(res.ok, true);
  assert.deepEqual(res.desc, {
    type: "bar",
    x: "month",
    y: ["sales"],
    series: "region",
    colorMap: { North: "#1f77b4", South: "#d62728" },
    horizontal: true,
  });
  assert.deepEqual(res.ignored.sort(), ["backend_id", "leftover"]);
  // A chart drawn from that description keeps every column it reads.
  const chart = readFence(runChart(spec(res.desc), [
    { month: "Jan", notes: "n/a", sales: 10, region: "North", junk: "unused" },
  ]));
  assert.deepEqual(chart.data.values, [{ month: "Jan", sales: 10, region: "North" }]);
});

test("shape 3 with no sample: x is the first column, y the second", () => {
  const res = fromCaseStudyConfig({ chartType: "bar" }, { columns: ["month", "sales"] });
  assert.equal(res.ok, true);
  assert.deepEqual(res.desc, { type: "bar", x: "month", y: ["sales"] });
});

test("shape 4 (chart_type grouped_bar): x_field, y_fields and y_labels", () => {
  const res = fromCaseStudyConfig({
    chart_type: "grouped_bar",
    x_field: "quarter",
    y_fields: ["revenue", "cost", "profit"],
    y_labels: ["Revenue", "Cost", "Profit"],
    y_axis_label: "USD",
    title: "Quarterly",
  });
  assert.equal(res.ok, true);
  assert.deepEqual(res.desc, {
    type: "grouped_bar",
    x: "quarter",
    y: ["revenue", "cost", "profit"],
    yLabels: ["Revenue", "Cost", "Profit"],
    yTitle: "USD",
    title: "Quarterly",
  });
  assert.deepEqual(res.ignored, []);
  const vlSpec = spec(res.desc);
  assert.deepEqual(vlSpec.transform[1].from.data.values.map((entry) => entry.label),
    ["Revenue", "Cost", "Profit"], "each folded column carries the caller's name as data");
  assert.deepEqual(vlSpec.encoding.color, { field: "label", type: "nominal", title: null });
  assert.deepEqual(vlSpec.encoding.y.axis, { title: "USD" }, "the y title is the axis title");
});

/* ----------------------- 5b. an old config the old renderer DREW still converts, never refused */

// One query result, used by the conversions below: enough columns that a config with no explicit axis
// still has one, and a sample row so the numeric-column rule has something to read.
const CONVERT_OPTS = {
  columns: ["month", "sales", "region", "channel", "spend", "quarter", "revenue", "cost"],
  sampleRow: {
    month: "Jan", sales: 10, region: "North", channel: "search",
    spend: 100, quarter: "Q1", revenue: 5, cost: 3,
  },
};

test("no type at all: the old renderer defaulted to a bar, so it is one — with the note", () => {
  const res = fromCaseStudyConfig({ xCol: "month", yCol: "sales", backend_id: "be-9" }, CONVERT_OPTS);
  assert.equal(res.ok, true);
  assert.deepEqual(res.desc, { type: "bar", x: "month", y: ["sales"] });
  assert.deepEqual(res.ignored.sort(), ["backend_id", "type_defaulted_bar"]);
  assert.deepEqual(spec(res.desc).encoding.x.field, "month", "the converted description draws");
});

test("a pie, a doughnut and an unknown type all drew a bar: each converts, and says so", () => {
  // figure-renderer.js folds every spelling but an exact `scatter`/`line` to a bar.
  const pie = fromCaseStudyConfig({ type: "pie", xCol: "channel", yCol: "spend" }, CONVERT_OPTS);
  assert.equal(pie.ok, true);
  assert.deepEqual(pie.desc, { type: "bar", x: "channel", y: ["spend"] });
  assert.deepEqual(pie.ignored, ["type_pie_drawn_as_bar"]);
  assert.equal(spec(pie.desc).mark.type, "bar");

  const doughnut = fromCaseStudyConfig({ chartType: "doughnut", backend_id: 1 }, CONVERT_OPTS);
  assert.equal(doughnut.ok, true);
  assert.deepEqual(doughnut.desc, { type: "bar", x: "month", y: ["sales"] });
  assert.deepEqual(doughnut.ignored.sort(), ["backend_id", "type_doughnut_drawn_as_bar"]);

  const unknown = fromCaseStudyConfig({ type: "area", xField: "month", yField: "sales" }, CONVERT_OPTS);
  assert.equal(unknown.ok, true);
  assert.deepEqual(unknown.desc, { type: "bar", x: "month", y: ["sales"] });
  assert.deepEqual(unknown.ignored, ["type_area_drawn_as_bar"]);
});

test("a type in another case is the same type, and nothing is recorded", () => {
  const upper = fromCaseStudyConfig({ type: "Bar", xCol: "month", yCol: "sales" }, CONVERT_OPTS);
  assert.equal(upper.ok, true);
  assert.deepEqual(upper.desc, { type: "bar", x: "month", y: ["sales"] });
  assert.deepEqual(upper.ignored, []);

  const mixed = fromCaseStudyConfig({ type: "Line", xCol: "month", yCol: "sales" }, CONVERT_OPTS);
  assert.equal(mixed.ok, true);
  assert.equal(mixed.desc.type, "line");
  assert.deepEqual(mixed.ignored, []);
});

test("horizontalBar: the bar the old renderer drew lay down, and the config says so", () => {
  const res = fromCaseStudyConfig({ type: "horizontalBar", xCol: "month", yCol: "sales" }, CONVERT_OPTS);
  assert.equal(res.ok, true);
  assert.deepEqual(res.desc, { type: "bar", x: "month", y: ["sales"], horizontal: true });
  // The note quotes the spelling the config used — `type_horizontalBar_drawn_as_horizontal_bar`,
  // never a normalised form a reader could not match back to its config. Every other drawn-as-bar
  // note keeps its own wording: this one says the bar lay down, which is what the reader saw.
  assert.deepEqual(res.ignored, ["type_horizontalBar_drawn_as_horizontal_bar"]);
  const vlSpec = spec(res.desc);
  assert.deepEqual(vlSpec.encoding.x, { field: "sales", type: "quantitative" }, "the value axis lies along x");
  assert.equal(vlSpec.encoding.y.field, "month");

  const shouted = fromCaseStudyConfig({ type: "HORIZONTALBAR", xCol: "month", yCol: "sales" }, CONVERT_OPTS);
  assert.deepEqual(shouted.desc, { type: "bar", x: "month", y: ["sales"], horizontal: true });
  assert.deepEqual(shouted.ignored, ["type_HORIZONTALBAR_drawn_as_horizontal_bar"],
    "the note carries the config's own spelling, as every type note does");
});

test("a legacy type grouped_bar is the bar the old renderer drew, split by its group column", () => {
  // figure-renderer.js kept only an exact `scatter`/`line`; a `type: "grouped_bar"` was drawn as a bar
  // and the group column split it. `chart_type: "grouped_bar"` (the fold shape) is a different shape.
  const res = fromCaseStudyConfig(
    { type: "grouped_bar", xCol: "month", yCol: "sales", groupCol: "region" },
    CONVERT_OPTS,
  );
  assert.equal(res.ok, true);
  assert.deepEqual(
    res.desc,
    { type: "bar", x: "month", y: ["sales"], series: "region" },
    "the split the group column gave the old bar is a `series`, not a fold of y",
  );
  assert.deepEqual(res.ignored, ["type_grouped_bar_drawn_as_bar"]);

  // Through the real chart block: the group column reaches the rows, so the split is actually drawn.
  const out = runChart(spec(res.desc), BLOCK_ITEMS);
  assert.equal(out.warnings, undefined);
  assert.deepEqual(
    readFence(out).data.values,
    BLOCK_ITEMS.map((item) => ({ month: item.month, sales: item.sales, region: item.region })),
    "the group column the bar is split by survives the block",
  );

  // The `chart_type` grouped shape is untouched: `y_fields` still folds.
  const folded = fromCaseStudyConfig(
    { chart_type: "grouped_bar", x_field: "quarter", y_fields: ["revenue", "cost"] },
    CONVERT_OPTS,
  );
  assert.deepEqual(folded.desc, { type: "grouped_bar", x: "quarter", y: ["revenue", "cost"] });
  assert.deepEqual(folded.ignored, []);
});

test("chart_type: grouped_bar wins over type, whichever key comes first", () => {
  const fields = { x_field: "quarter", y_fields: ["revenue", "cost"] };
  const chartTypeFirst = fromCaseStudyConfig({ chart_type: "grouped_bar", type: "line", ...fields }, CONVERT_OPTS);
  const typeFirst = fromCaseStudyConfig({ type: "line", chart_type: "grouped_bar", ...fields }, CONVERT_OPTS);
  for (const res of [chartTypeFirst, typeFirst]) {
    assert.equal(res.ok, true);
    assert.deepEqual(res.desc, { type: "grouped_bar", x: "quarter", y: ["revenue", "cost"] });
    assert.deepEqual(res.ignored, [], "`type: line` is not read at all, so nothing was changed");
  }
  assert.deepEqual(chartTypeFirst.desc, typeFirst.desc, "key order changes nothing");
});

test("chart_type: anything else loses to type/chartType, exactly as the old renderer did", () => {
  const byType = fromCaseStudyConfig(
    { chart_type: "pie", type: "scatter", xCol: "month", yCol: "sales" },
    CONVERT_OPTS,
  );
  assert.equal(byType.ok, true);
  assert.deepEqual(byType.desc, { type: "scatter", x: "month", y: ["sales"] }, "the old renderer used `type`");

  const byChartType = fromCaseStudyConfig(
    { chart_type: "line", chartType: "scatter", xCol: "month", yCol: "sales" },
    CONVERT_OPTS,
  );
  assert.equal(byChartType.desc.type, "scatter", "then `chartType`");

  // `y_fields` that is not an array is not the grouped shape, so the old renderer fell through too.
  const notGrouped = fromCaseStudyConfig(
    { chart_type: "grouped_bar", y_fields: "revenue", type: "bar", xCol: "month", yCol: "sales" },
    CONVERT_OPTS,
  );
  assert.equal(notGrouped.ok, true);
  assert.deepEqual(notGrouped.desc, { type: "bar", x: "month", y: ["sales"] });
});

test("a chart_type the old renderer never read was still drawn as a bar, with the defaulting note", () => {
  const res = fromCaseStudyConfig({ chart_type: "pie", x_field: "channel", y_fields: ["spend"] }, CONVERT_OPTS);
  assert.equal(res.ok, true);
  assert.equal(res.desc.type, "bar", "chart_type is not a type the old renderer's bar path read");
  assert.deepEqual(res.ignored, ["type_defaulted_bar"]);
});

test("a title or axis label the mapper cannot take is dropped by key; the chart still converts", () => {
  const res = fromCaseStudyConfig(
    { type: "bar", xCol: "month", yCol: "sales", title: "t".repeat(201), xAxisLabel: 7, yAxisLabel: {} },
    CONVERT_OPTS,
  );
  assert.equal(res.ok, true);
  assert.deepEqual(res.desc, { type: "bar", x: "month", y: ["sales"] });
  assert.deepEqual(res.ignored.sort(), ["title_dropped", "xAxisLabel_dropped", "yAxisLabel_dropped"]);
  assert.equal(spec(res.desc).title, undefined, "no half-title reaches the spec");

  // An empty label is the config saying "none", so nothing was lost and nothing is recorded.
  const empty = fromCaseStudyConfig(
    { type: "bar", xCol: "month", yCol: "sales", title: "", xAxisLabel: "" },
    CONVERT_OPTS,
  );
  assert.deepEqual(empty.ignored, []);

  // The grouped shape's own y axis label is recorded the same way, under its own key.
  const grouped = fromCaseStudyConfig(
    { chart_type: "grouped_bar", x_field: "quarter", y_fields: ["revenue"], y_axis_label: 5 },
    CONVERT_OPTS,
  );
  assert.equal(grouped.ok, true);
  assert.deepEqual(grouped.desc, { type: "grouped_bar", x: "quarter", y: ["revenue"] });
  assert.deepEqual(grouped.ignored, ["y_axis_label_dropped"]);
});

test("a named axis column the result does not have is kept as named, and said out loud", () => {
  // figure-renderer.js falls back ONLY when no column is named (`if ((!xCol || !yCol) && rows.length`)
  // — a named column it cannot find is used as named. So it is used as named here too, and the chart
  // drawn from columns the result does not have is recorded.
  const opts = { columns: ["month", "sales"], sampleRow: { month: "Jan", sales: 10 } };
  const res = fromCaseStudyConfig({ type: "bar", xCol: "week", yCol: "units" }, opts);
  assert.equal(res.ok, true);
  assert.deepEqual(res.desc, { type: "bar", x: "week", y: ["units"] }, "a named column is used as named");
  assert.deepEqual(
    res.ignored,
    ["xCol_missing:week", "yCol_missing:units"],
    "the note names the column the config asked for and the result does not have",
  );

  // The `xField`/`yField` spelling of the same keys records the same notes.
  const byField = fromCaseStudyConfig({ type: "line", xField: "week", yField: "units" }, opts);
  assert.deepEqual(byField.desc, { type: "line", x: "week", y: ["units"] });
  assert.deepEqual(byField.ignored, ["xCol_missing:week", "yCol_missing:units"]);

  // One axis named and present, the other named and absent: only the absent one is recorded.
  const half = fromCaseStudyConfig({ type: "bar", xCol: "month", yCol: "units" }, opts);
  assert.deepEqual(half.desc, { type: "bar", x: "month", y: ["units"] });
  assert.deepEqual(half.ignored, ["yCol_missing:units"]);

  // A column the result really has is no note.
  const named = fromCaseStudyConfig({ type: "bar", xCol: "month", yCol: "sales" }, CONVERT_OPTS);
  assert.deepEqual(named.ignored, []);

  // A name is quoted, never copied raw: a control character is flattened, as in every other note.
  const odd = fromCaseStudyConfig(
    { type: "bar", xCol: "we\u0007ek", yCol: "sales" },
    { columns: ["month", "sales"], sampleRow: { month: "Jan", sales: 10 } },
  );
  assert.deepEqual(odd.ignored, ["xCol_missing:we ek"]);
});

test("an axis the config never named still falls back to the columns, and loses nothing", () => {
  // The renderer's own fallback — first column, then the first numeric one — stays exactly as it was,
  // and is no change to record: the config asked for no particular column.
  const unnamed = fromCaseStudyConfig({ chartType: "bar" }, { columns: ["month", "sales"] });
  assert.equal(unnamed.ok, true);
  assert.deepEqual(unnamed.desc, { type: "bar", x: "month", y: ["sales"] });
  assert.deepEqual(unnamed.ignored, []);

  const noSample = fromCaseStudyConfig({}, { columns: ["month", "notes", "sales"] });
  assert.deepEqual(noSample.desc, { type: "bar", x: "month", y: ["notes"] }, "no sample: the next column");
  assert.deepEqual(noSample.ignored, ["type_defaulted_bar"]);
});

test("the grouped shape's x_field and y_fields are named columns too, and recorded when absent", () => {
  const grouped = fromCaseStudyConfig(
    { chart_type: "grouped_bar", x_field: "week", y_fields: ["units", "revenue"] },
    CONVERT_OPTS,
  );
  assert.equal(grouped.ok, true);
  assert.deepEqual(grouped.desc, { type: "grouped_bar", x: "week", y: ["units", "revenue"] },
    "a named column is used as named, exactly like the bar shapes");
  assert.deepEqual(grouped.ignored, ["xCol_missing:week", "yCol_missing:units"],
    "`revenue` is a column the result has, so it is not recorded");

  // No `x_field` at all is the renderer's own fallback: the first column, nothing to record.
  const unnamed = fromCaseStudyConfig(
    { chart_type: "grouped_bar", y_fields: ["revenue", "cost"] },
    CONVERT_OPTS,
  );
  assert.deepEqual(unnamed.desc, { type: "grouped_bar", x: "month", y: ["revenue", "cost"] });
  assert.deepEqual(unnamed.ignored, []);
});

test("a colour the mapper cannot take is dropped and recorded; the chart still converts", () => {
  const res = fromCaseStudyConfig(
    { type: "bar", xCol: "month", yCol: "sales", color: "rgba(37,99,235,0.8)" },
    CONVERT_OPTS,
  );
  assert.equal(res.ok, true);
  assert.deepEqual(res.desc, { type: "bar", x: "month", y: ["sales"] });
  assert.deepEqual(res.ignored, ["color_dropped"]);
  assert.equal(spec(res.desc).mark.color, undefined);

  const kept = fromCaseStudyConfig(
    { type: "bar", xCol: "month", yCol: "sales", color: "#2563eb" },
    CONVERT_OPTS,
  );
  assert.equal(kept.desc.color, "#2563eb");
  assert.deepEqual(kept.ignored, []);
});

test("a colorMap entry the mapper cannot take is dropped by name; the rest of the map stays", () => {
  const res = fromCaseStudyConfig(
    { chartType: "bar", colorField: "region", colorMap: { North: "#1f77b4", South: "rgba(214,39,40,0.9)" } },
    CONVERT_OPTS,
  );
  assert.equal(res.ok, true);
  assert.deepEqual(res.desc.colorMap, { North: "#1f77b4" });
  assert.deepEqual(res.ignored, ["colorMap_entry_dropped:South"]);

  const allBad = fromCaseStudyConfig(
    { chartType: "bar", colorField: "region", colorMap: { North: "blue" } },
    CONVERT_OPTS,
  );
  assert.equal(allBad.ok, true);
  assert.equal(allBad.desc.colorMap, undefined, "a map with nothing left is not carried");
  assert.deepEqual(allBad.ignored, ["colorMap_entry_dropped:North"]);
});

test("a one-field grouped bar is a plain bar through the fold, with its label and legend intact", () => {
  const res = chartSpec({ type: "grouped_bar", x: "quarter", y: ["revenue"], yLabels: ["Revenue"], yTitle: "USD" });
  assert.equal(res.ok, true);
  assert.deepEqual(res.spec.transform, [
    { fold: ["revenue"], as: ["key", "value"] },
    {
      lookup: "key",
      from: { data: { values: [{ key: "revenue", label: "Revenue" }] }, key: "key", fields: ["label"] },
    },
  ]);
  assert.deepEqual(res.spec.encoding.y, { field: "value", type: "quantitative", axis: { title: "USD" } });
  assert.deepEqual(res.spec.encoding.color, { field: "label", type: "nominal", title: null });

  const old = fromCaseStudyConfig(
    { chart_type: "grouped_bar", x_field: "quarter", y_fields: ["revenue"] },
    CONVERT_OPTS,
  );
  assert.equal(old.ok, true, "one y field is no longer refused");
  assert.deepEqual(old.desc, { type: "grouped_bar", x: "quarter", y: ["revenue"] });
  assert.deepEqual(old.ignored, []);
});

test("a one-field grouped bar through the real chart block keeps its column, with no warning", () => {
  const old = fromCaseStudyConfig(
    { chart_type: "grouped_bar", x_field: "quarter", y_fields: ["revenue"] },
    { columns: ["quarter", "revenue", "cost"], sampleRow: { quarter: "Q1", revenue: 5, cost: 3 } },
  );
  assert.equal(old.ok, true);
  const out = runChart(spec(old.desc), BLOCK_ITEMS);
  assert.equal(out.warnings, undefined, "nothing was dropped, so no warning");
  assert.deepEqual(
    readFence(out).data.values,
    BLOCK_ITEMS.map((item) => ({ quarter: item.quarter, revenue: item.revenue })),
    "the folded column and the x column both survive",
  );
});

test("with yLabels the y title belongs to the axis only; the legend has none, as before", () => {
  const res = chartSpec({
    type: "grouped_bar",
    x: "quarter",
    y: ["revenue", "cost"],
    yLabels: ["Revenue", "Cost"],
    yTitle: "USD",
  });
  assert.equal(res.ok, true);
  assert.deepEqual(res.spec.encoding.y.axis, { title: "USD" });
  assert.deepEqual(res.spec.encoding.color, { field: "label", type: "nominal", title: null });
});

test("a config that is not an object is still refused", () => {
  assert.deepEqual(fromCaseStudyConfig(null), { ok: false, errors: ["config"] });
  assert.deepEqual(fromCaseStudyConfig(["bar"]), { ok: false, errors: ["config"] });
});

/* --------------------------------------- 6. no spec reaches outside itself, at any depth */

test("no spec reaches outside itself: no url, href or datasets, every data node is inline values", () => {
  const specs = [
    spec({ type: "bar", x: "month", y: ["sales"] }),
    spec({ type: "bar", x: "month", y: ["sales"], series: "region", stacked: true, colorMap: { North: "#1f77b4" } }),
    spec({ type: "bar", x: "month", y: ["sales"], horizontal: true, title: "t", yFormat: "," }),
    spec({ type: "grouped_bar", x: "quarter", y: ["revenue", "cost"], yLabels: ["Revenue", "Cost"] }),
    spec({ type: "grouped_bar", x: "quarter", y: ["a.b", "c[1]"], horizontal: true }),
    spec({ type: "line", x: "day", y: ["temp"], series: "city" }),
    spec({ type: "line", x: "year", y: ["temp"] }, { sampleRow: { year: 2024, temp: 1 } }),
    spec({ type: "scatter", x: "height", y: ["weight"], series: "team" }),
    spec({ type: "pie", x: "channel", y: ["spend"], yFormat: ",.0f" }),
    spec({ type: "bar", x: "a.b[0]", y: ["count"] }),
  ];
  for (const shape of [1, 2, 3, 4]) {
    const old = [
      { type: "bar", xCol: "a", yCol: "b" },
      { type: "line", xField: "a", yField: "b" },
      { chartType: "scatter" },
      { chart_type: "grouped_bar", x_field: "q", y_fields: ["a", "b"] },
    ][shape - 1];
    const mapped = fromCaseStudyConfig(old, { columns: ["a", "b"], sampleRow: { a: "x", b: 2 } });
    assert.equal(mapped.ok, true);
    specs.push(spec(mapped.desc));
  }

  for (const vlSpec of specs) {
    const keys = keysAnywhere(vlSpec);
    for (const forbidden of FORBIDDEN_KEYS) {
      assert.equal(keys.has(forbidden), false, `a spec carries ${forbidden}`);
    }
    // A `data` node is allowed, but only as inline values — never a pointer at a file or a URL.
    for (const data of dataNodes(vlSpec)) {
      assert.deepEqual(Object.keys(data), ["values"], "a spec's data is inline values and nothing else");
      assert.ok(Array.isArray(data.values));
    }
    assert.equal(vlSpec.$schema, SCHEMA);
    assert.equal(vlSpec.width, "container");
    assert.ok(Buffer.byteLength(JSON.stringify(vlSpec)) < 4096, "a mapper spec stays far under 64 KB");
  }
});