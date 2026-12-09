// The chart block's PLAIN settings (P2.5): a chart an owner can build from a form, without writing a
// Vega-Lite spec.
//
// What is pinned here: the two settings shapes and their mutual exclusion, the built spec for every chart
// type × way of combining values (inline only, escaped field names, the same run path the spec shape takes),
// the value column a CSV's STRING numbers are converted through, hostile column names that come back whole
// through the block's own `rowKey`, the second channel that keeps two series apart without colour (the
// owner is colourblind), and a title that stays data even when it carries markup or bidi characters.
//
// The renderer compiles Vega-Lite itself, in a worker, from the vendored library. The last test compiles
// every built spec with those same vendored files in a vm (the way tests/design-kit-lib-scripts.test.js
// loads them), so a spec that could never draw fails here instead of turning into a code block in a report.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import vm from "node:vm";

import {
  chartBlock,
  externalKey,
  plainChartSpec,
  rowKey,
} from "../servers/gateway/reports/blocks/present/chart.js";
import { blockSchema } from "../servers/gateway/reports/block-schema.js";

const KINDS = Object.freeze(["bar", "line", "point", "area"]);
const AGGREGATES = Object.freeze(["none", "count", "sum", "mean"]);

/** The derived value column the plain shape converts `y` into (the block's own name, documented there). */
const VALUE_FIELD = "__crow_y";

/** One run's items, as a CSV hands them over: the numbers are STRINGS, and a column nothing reads rides along. */
const ITEMS = Object.freeze([
  Object.freeze({ month: "Jan", sales: "10", region: "North", junk: "an unused column" }),
  Object.freeze({ month: "Feb", sales: "12", region: "South", junk: "an unused column" }),
  Object.freeze({ month: "Jan", sales: "7", region: "South", junk: "an unused column" }),
]);

/** One chart block run over `items`, and the spec the fence it wrote carries. */
function runChart(settings, items = ITEMS) {
  const out = chartBlock.run({ block: { settings }, blockId: "c1" }, { items, sections: [] });
  const { markdown } = out.sections.at(-1);
  assert.match(markdown, /^```vega-lite\n/);
  assert.match(markdown, /\n```$/);
  return { out, chart: JSON.parse(markdown.slice("```vega-lite\n".length, -"\n```".length)) };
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

/** The per-row key set of a fence's inline data. */
function rowKeys(chart) {
  return chart.data.values.map((row) => Object.keys(row).sort());
}

/** The plain settings for one case: every chart type and way of combining, with a series and a title. */
function plainOf(kind, aggregate) {
  const settings = { kind, x: "month", aggregate, color: "region", title: "Sales by month" };
  if (aggregate !== "count") settings.y = "sales";
  return settings;
}

/* ------------------------------------------------------------ the two shapes, and never both */

test("validate: one of the two shapes, the plain shape's own keys and values", () => {
  const validate = chartBlock.validate;

  // The plain shape, at its smallest, and with every optional setting.
  assert.deepEqual(validate({ kind: "bar", x: "month" }), ["y"], "a chart of numbers needs its y");
  assert.deepEqual(validate({ kind: "bar", x: "month", y: "sales" }), []);
  assert.deepEqual(validate(plainOf("line", "mean")), []);
  assert.deepEqual(validate({ kind: "bar", x: "month", aggregate: "count" }), []);
  assert.deepEqual(validate({ kind: "bar", x: "month", aggregate: "count", y: "sales" }), ["y"],
    "counting items takes no y at all");

  // `dataFrom` is the one key both shapes share, with the one value it ever had.
  assert.deepEqual(validate({ kind: "bar", x: "month", y: "sales", dataFrom: "items" }), []);
  assert.deepEqual(validate({ kind: "bar", x: "month", y: "sales", dataFrom: "sections" }), ["dataFrom"]);

  // A key the plain shape does not know is refused by that key, so a form can never drop it.
  assert.deepEqual(validate({ kind: "bar", x: "month", y: "sales", spec: undefined }), ["spec"]);
  assert.deepEqual(validate({ kind: "bar", x: "month", y: "sales", bogus: 1 }), ["bogus"]);

  // Each value is checked by its own field.
  const base = { kind: "bar", x: "month", y: "sales" };
  assert.deepEqual(validate({ ...base, kind: "pie" }), ["kind"], "a pie is not a kind this shape draws");
  assert.deepEqual(validate({ ...base, kind: 5 }), ["kind"]);
  assert.deepEqual(validate({ ...base, x: "" }), ["x"]);
  assert.deepEqual(validate({ ...base, x: "   " }), ["x"], "a blank column is no column");
  assert.deepEqual(validate({ ...base, x: "c".repeat(201) }), ["x"]);
  assert.deepEqual(validate({ ...base, x: 5 }), ["x"]);
  assert.deepEqual(validate({ ...base, y: "   " }), ["y"]);
  assert.deepEqual(validate({ ...base, y: "c".repeat(201) }), ["y"]);
  assert.deepEqual(validate({ ...base, aggregate: "avg" }), ["aggregate"]);
  assert.deepEqual(validate({ ...base, color: 5 }), ["color"]);
  assert.deepEqual(validate({ ...base, color: "c".repeat(201) }), ["color"]);
  assert.deepEqual(validate({ ...base, xType: "ordinal" }), ["xType"]);
  assert.deepEqual(validate({ ...base, title: "t".repeat(201) }), ["title"]);
  assert.deepEqual(validate({ ...base, title: 5 }), ["title"]);
  // An empty series column and an empty title are how the form says "none".
  assert.deepEqual(validate({ ...base, color: "", title: "" }), []);

  // Both shapes at once belong to no block, and the token says which one they collide with.
  assert.deepEqual(validate({ spec: { mark: "bar" }, kind: "bar", x: "month" }), ["spec"]);
  assert.deepEqual(validate({ spec: { mark: "bar" }, title: "Sales" }), ["spec"]);

  // The spec shape keeps the leniency it always had for its own keys: only `spec` and `dataFrom` are read.
  assert.deepEqual(validate({ spec: { mark: "bar" } }), []);
  assert.deepEqual(validate({ spec: { mark: "bar" }, dataFrom: "items", anythingElse: 1 }), []);
  assert.deepEqual(validate({ spec: "a raw spec" }), ["spec"]);
  assert.deepEqual(validate({ spec: { mark: "bar" }, dataFrom: "sections" }), ["dataFrom"]);

  // Not an object at all.
  assert.deepEqual(validate(null), ["settings"]);
  assert.deepEqual(validate([]), ["settings"]);
  assert.deepEqual(validate("chart"), ["settings"]);
});

test("the block is a form block, and a chart carrying a spec stays Advanced-only", () => {
  const schema = blockSchema("chart");
  assert.equal(schema.ok, true);
  assert.equal(schema.advancedOnly, false);
  assert.equal(schema.group, "show");
  assert.deepEqual(schema.fields.map((field) => field.name),
    ["kind", "x", "y", "aggregate", "color", "xType", "title"]);
});

/* --------------------------------- the built spec, for every chart type × every combination */

test("every chart type × combination builds an inline spec, and draws the columns it reads", () => {
  for (const kind of KINDS) {
    for (const aggregate of AGGREGATES) {
      const where = `${kind} / ${aggregate}`;
      const settings = plainOf(kind, aggregate);
      const spec = plainChartSpec(settings);
      assert.ok(spec, `${where}: a spec is built`);
      assert.equal(externalKey(spec), "", `${where}: nothing reaches outside the spec`);
      const keys = keysAnywhere(spec);
      for (const forbidden of ["url", "href", "datasets"]) {
        assert.equal(keys.has(forbidden), false, `${where}: a built spec never carries ${forbidden}`);
      }

      // The mark, and the x axis.
      assert.equal(spec.mark.type, kind, `${where}: the mark`);
      assert.equal(spec.mark.filled, kind === "point" ? true : undefined,
        `${where}: a dot is filled, so its shape paints`);
      assert.deepEqual(spec.encoding.x, { field: "month", type: "nominal" }, `${where}: x`);

      // The y axis: a count of the items, or the converted value column combined as asked.
      if (aggregate === "count") {
        assert.deepEqual(spec.encoding.y, { aggregate: "count", type: "quantitative" }, `${where}: y counts`);
        assert.equal(spec.transform, undefined, `${where}: counting reads no column`);
      } else {
        assert.deepEqual(spec.transform, [{ calculate: 'toNumber(datum["sales"])', as: VALUE_FIELD }],
          `${where}: the value column is converted once, by name`);
        assert.equal(spec.encoding.y.field, VALUE_FIELD, `${where}: y draws the converted column`);
        assert.equal(spec.encoding.y.type, "quantitative");
        assert.equal(spec.encoding.y.aggregate, aggregate === "none" ? undefined : aggregate, `${where}: combined`);
      }

      // The series, and the second channel that tells two of them apart without colour.
      assert.deepEqual(spec.encoding.color, { field: "region", type: "nominal" }, `${where}: the series`);
      if (kind === "point") {
        assert.deepEqual(spec.encoding.shape, { field: "region", type: "nominal" }, `${where}: a shape per series`);
        assert.equal(spec.encoding.strokeDash, undefined);
      } else if (kind === "line") {
        assert.deepEqual(spec.encoding.strokeDash, { field: "region", type: "nominal" },
          `${where}: a dash pattern per series`);
        assert.equal(spec.encoding.shape, undefined);
      } else {
        assert.equal(spec.encoding.shape, undefined, `${where}: a bar or an area has no shape channel`);
        assert.equal(spec.encoding.strokeDash, undefined);
        assert.ok(spec.encoding.tooltip.some((entry) => entry.field === "region"),
          `${where}: so its series is named in the tooltip`);
      }

      // Through the block's own run path: the rows carry exactly the columns the chart reads.
      const { out, chart } = runChart(settings);
      assert.equal(out.warnings, undefined, `${where}: every row fits`);
      assert.equal(chart.data.values.length, ITEMS.length, `${where}: all rows are there`);
      const kept = aggregate === "count" ? ["month", "region"] : ["month", "region", "sales"];
      for (const row of rowKeys(chart)) assert.deepEqual(row, kept, `${where}: the unused column is gone`);
      assert.equal(JSON.stringify(chart).includes("junk"), false, `${where}: no source column leaks in`);
    }
  }
});

test("a CSV's numbers are strings, and the spec converts them once while the rows keep the column", () => {
  const settings = { kind: "bar", x: "month", y: "sales", aggregate: "sum" };
  const { chart } = runChart(settings);
  assert.equal(typeof chart.data.values[0].sales, "string", "the row still carries what the CSV gave");
  assert.equal(chart.data.values[0].sales, "10");
  assert.deepEqual(chart.transform, [{ calculate: 'toNumber(datum["sales"])', as: VALUE_FIELD }],
    "the value the chart draws is a number");
  assert.deepEqual(chart.encoding.y, { field: VALUE_FIELD, type: "quantitative", aggregate: "sum" },
    "and the sum is over numbers, not over text");
  // A combined chart's tooltip shows the combined value; naming the raw column there would group by it.
  assert.deepEqual(chart.encoding.tooltip, [{ field: VALUE_FIELD, type: "quantitative", aggregate: "sum" }]);

  // Uncombined, the tooltip names the row's own column, which is what keeps it in the narrowed rows.
  const plain = runChart({ kind: "bar", x: "month", y: "sales" }).chart;
  assert.deepEqual(plain.data.values[0], { month: "Jan", sales: "10" }, "the row's own value column survives");
  assert.deepEqual(plain.mark, { type: "bar" }, "nothing extra is drawn");
  assert.equal(plain.encoding.y.field, VALUE_FIELD);
  assert.equal(plain.encoding.y.aggregate, undefined);
  assert.deepEqual(plain.encoding.tooltip, [{ field: "sales", type: "quantitative" }]);
});

test("a count of items drops the value column it never reads", () => {
  const { out, chart } = runChart({ kind: "bar", x: "month", aggregate: "count" });
  assert.equal(out.warnings, undefined);
  assert.equal(chart.transform, undefined);
  assert.deepEqual(chart.encoding.y, { aggregate: "count", type: "quantitative" });
  assert.deepEqual(rowKeys(chart)[0], ["month"], "only the column along the bottom is kept");
});

/* ------------------------------------------------ hostile column names come back whole */

test("a column name with dots, brackets, a backslash, a quote or unicode round-trips through rowKey", () => {
  const names = ["a.b", "a[0]", "a\\b", 'a"b', "café ☕", "a.b[0]\\", "日本語", "a.b\\[0]"];
  for (const name of names) {
    const settings = { kind: "line", x: name, y: "sales", color: name };
    const spec = plainChartSpec(settings);
    assert.ok(spec, `${name}: a spec is built`);
    // The escaping is the block's own inverse pair: what Vega-Lite reads comes back as the row key.
    assert.equal(rowKey(spec.encoding.x.field), name, `${name}: x reads its own row key`);
    assert.equal(rowKey(spec.encoding.color.field), name, `${name}: the series reads its own row key`);
    assert.equal(rowKey(spec.encoding.strokeDash.field), name);
    // And the block keeps that column in the rows it writes.
    const items = [{ [name]: "Jan", sales: "10", junk: "unused" }, { [name]: "Feb", sales: "4", junk: "unused" }];
    const { chart } = runChart(settings, items);
    for (const row of chart.data.values) {
      assert.deepEqual(Object.keys(row).sort(), [name, "sales"].sort(), `${name}: the column survives`);
      assert.equal(Object.hasOwn(row, name), true, `${name}: under its own name`);
    }
  }
  // A plain name is not escaped at all, so a spec written by hand reads exactly as it looks.
  assert.equal(plainChartSpec({ kind: "bar", x: "month", y: "sales" }).encoding.x.field, "month");
});

/* ------------------------------------------------------------ the title is data, never markup */

test("a title with markup or bidi characters stays one JSON string in the stored spec", () => {
  const title = '<script>alert("x")</script>\u202e\u2066Sales\u2069 \u202dby month';
  const { chart } = runChart({ kind: "bar", x: "month", y: "sales", title });
  assert.equal(typeof chart.title, "string");
  assert.equal(chart.title, title, "the owner's own words, character for character");
  assert.equal(Object.hasOwn(chart.encoding, "title"), false, "and nowhere else");
  // A built spec's title is a top-level JSON string; nothing turns it into a channel, an expression or a key.
  assert.equal(keysAnywhere(chart).has("title"), true);
  const values = new Set();
  for (const [key, value] of Object.entries(chart.encoding)) {
    if (typeof value === "object") values.add(JSON.stringify(value));
  }
  assert.equal([...values].some((entry) => entry.includes("<script>")), false, "no encoding carries it");
  // An empty title is the form saying "none", so no title is written at all.
  assert.equal(Object.hasOwn(plainChartSpec({ kind: "bar", x: "month", y: "sales", title: "  " }), "title"),
    false);
});

/* ------------------------------------------------------- what a plain block refuses to draw */

test("a plain chart that does not validate draws nothing, and an external spec is still refused", () => {
  const badSettings = [
    {},
    { kind: "bar" },
    { kind: "bar", x: "month", aggregate: "count", y: "sales" },
    { kind: "pie", x: "month", y: "sales" },
    { kind: "bar", x: "month", y: "sales", bogus: 1 },
  ];
  for (const settings of badSettings) {
    assert.equal(plainChartSpec(settings), null, `${JSON.stringify(settings)}: no spec is built`);
    assert.throws(
      () => chartBlock.run({ block: { settings }, blockId: "c1" }, { items: ITEMS, sections: [] }),
      (err) => err.code === "bad_settings",
      `${JSON.stringify(settings)}: the run refuses it`,
    );
  }
  // A spec that reaches outside itself is refused on the same path, whichever shape asked for it.
  assert.throws(
    () => chartBlock.run(
      { block: { settings: { spec: { data: { url: "https://example.com/rows.csv" }, mark: "bar" } } }, blockId: "c1" },
      { items: ITEMS, sections: [] },
    ),
    (err) => err.code === "external_data",
  );
});

test("a spec-shape chart is drawn exactly as it was stored, with nothing added", () => {
  const spec = {
    mark: { type: "bar" },
    encoding: {
      x: { field: "month", type: "nominal" },
      y: { field: "sales", type: "quantitative" },
    },
  };
  const { chart } = runChart({ spec: { ...spec }, dataFrom: "items" });
  assert.deepEqual(chart, { ...spec, data: { values: ITEMS.map((item) => ({ month: item.month, sales: item.sales })) } },
    "no transform, no tooltip and no channel the owner did not write");
});

/* -------------------------------------------------- the renderer's own Vega-Lite, compiled */

const LIB = new URL("../bundles/design-kit/lib/", import.meta.url).pathname;
const ENTRIES = new Map(
  JSON.parse(readFileSync(join(LIB, "manifest.json"), "utf8")).entries.map((entry) => [entry.name, entry]),
);

/** The vendored Vega and Vega-Lite, loaded DOM-free the way the page's kit test loads them. */
function vegaContext() {
  const ctx = vm.createContext({
    console, setTimeout, clearTimeout, URL, TextEncoder, TextDecoder, structuredClone,
  });
  ctx.globalThis = ctx; ctx.self = ctx; ctx.window = ctx;
  for (const name of ["vega", "vega-lite"]) {
    vm.runInContext(readFileSync(join(LIB, ENTRIES.get(name).main), "utf8"), ctx, { filename: name });
  }
  return ctx;
}

/** Compile one spec to Vega, then parse it to an AST (the renderer's own two steps, without a View). */
function compileSpec(ctx, spec) {
  const copy = JSON.parse(JSON.stringify(spec));
  // The renderer drops `$schema` so it can never switch the engine to raw Vega.
  delete copy.$schema;
  return ctx.vega.parse(ctx.vegaLite.compile(copy).spec, null, { ast: true });
}

test("every built spec compiles and parses in the renderer's own Vega-Lite", () => {
  const ctx = vegaContext();
  let compiled = 0;
  for (const kind of KINDS) {
    for (const aggregate of AGGREGATES) {
      for (const color of [undefined, "region"]) {
        const settings = { kind, x: "month", xType: "nominal", aggregate };
        if (color) settings.color = color;
        if (aggregate !== "count") settings.y = "sales";
        const spec = plainChartSpec(settings);
        assert.ok(spec, `${kind} / ${aggregate}`);
        assert.doesNotThrow(() => compileSpec(ctx, spec), `${kind} / ${aggregate} / ${color ?? "no series"}`);
        compiled += 1;
      }
    }
  }
  assert.equal(compiled, 4 * 4 * 2, "every case was compiled");

  // A calculated value is only legal when the expression really parses: an unknown function is refused, so
  // the conversion this block writes (`toNumber`) is proven, not assumed.
  const broken = JSON.parse(JSON.stringify(plainChartSpec({ kind: "bar", x: "month", y: "sales" })));
  broken.transform[0].calculate = 'notAFunction(datum["sales"])';
  assert.throws(() => compileSpec(ctx, broken), "an unknown expression function does not parse");
});