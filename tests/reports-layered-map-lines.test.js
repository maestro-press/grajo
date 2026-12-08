// `layered_map`'s `line` style: a layer of ROADS, drawn as open heavy strokes over the area layers.
//
// Harness: the same shape the block's own suite uses — every case runs through the REAL executor
// (`runRecipe`), fed by the real `workspace_file` source block over a JSON file in a temp workspace, with the
// boundary folder handed over by the `boundaryDirFor` test seam, and the PNG renderer stubbed through the
// executor's own seam. The boundary sets are SYNTHETIC lines and squares written into a temp folder: no real
// road data is anywhere in this file.
//
// What this file pins, in the order the tests appear (the plan's own "Drawer" list):
//   - a `line` layer draws an OPEN path (`M … L …`, no `Z`) with `fill="none"` and the heavier 1.8 px stroke,
//     and a line layer draws no road NAMES even when `labelField` names one;
//   - a line that leaves the frame and comes back is clipped into the pieces inside the box (Liang-Barsky),
//     and every drawn number stays inside the plot;
//   - a line wholly outside the frame draws nothing, and leaves `layer_out_of_view`;
//   - a line feature in a `hatch` layer is SKIPPED and counted once per layer
//     (`layer_lines_skipped:<boundarySet>:<n>`) instead of being hatched or drawn as a boundary;
//   - a polygon feature in a `line` layer is drawn as its rings, stroked in the line style;
//   - the key lists the `line` word with the owner's own label, after hatch and before outline, and the ES
//     column carries the approved word `línea`;
//   - a `styleMap` value other than `line` on a line layer is `bad_settings` at run time and its own token at
//     save, while `line` itself is accepted;
//   - a grouped map clips its roads to each group's own box, so one group never draws another group's road;
//   - a `frame: "layers"` map is framed by its line layer's own positions, like any other layer;
//   - the byte budget re-simplifies a dense line layer until it fits, and drops no feature to do it.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "reports-layered-map-lines-"));
process.env.CROW_DATA_DIR = join(root, "master");
process.env.CROW_HOME = join(root, "home");
delete process.env.CROW_DB_PATH;
process.env.CROW_TASKS_DB_PATH = join(root, "master", "tasks.db");
mkdirSync(process.env.CROW_HOME, { recursive: true });
const WORKSPACE = join(root, "workspace");
const BOUNDARIES = join(root, "boundaries");

const { runRecipe } = await import("../servers/gateway/reports/blocks/run-recipe.js");
const { validateRecipe } = await import("../servers/gateway/reports/blocks/index.js");
const {
  LAYERED_MAP_COPY, LAYER_STYLES, MAX_SVG_BYTES, layeredMapBlock,
} = await import("../servers/gateway/reports/blocks/present/layered-map.js");
const { layerSwitchesOf, svgInlineRefusal } = await import(
  "../servers/gateway/reports/layered-map-inline.js"
);

const T0 = 1_700_000_000_000;
const GROUP_FIELD = "ZIP OR POSTAL CODE";

/** The pins every ungrouped case frames on: the box is lat/lon 10.01 … 10.03. */
const ITEMS = Object.freeze([
  { lat: 10.01, lon: 10.01, _map_shape: "new", _map_label: "A1" },
  { lat: 10.03, lon: 10.03, _map_shape: "cut", _map_label: "A2" },
]);

/** A road that runs across the frame of `ITEMS` from corner to corner. */
const ROAD_INSIDE = Object.freeze([
  [10.012, 10.012], [10.02, 10.02], [10.028, 10.028],
]);

before(() => {
  mkdirSync(WORKSPACE, { recursive: true });
  mkdirSync(BOUNDARIES, { recursive: true });
  mkdirSync(join(root, "master"), { recursive: true });
  writeBaseSets();
});

after(() => {
  rmSync(root, { recursive: true, force: true });
});

/* ------------------------------------------------------------------------------- synthetic sets */

/** A closed square ring of synthetic coordinates: four positions, closed on the first. */
function square(cx, cy, half) {
  return [
    [cx - half, cy - half], [cx + half, cy - half], [cx + half, cy + half], [cx - half, cy + half],
    [cx - half, cy - half],
  ];
}

/** One LINE feature (`[lon, lat]` positions, never closed on itself): a synthetic road. */
function lineFeature(key, coordinates, properties = {}) {
  return {
    type: "Feature",
    properties: { road_id: key, ...properties },
    geometry: { type: "LineString", coordinates },
  };
}

/** One polygon feature, for the "a polygon in a line layer" and group-frame cases. */
function polyFeature(key, ring, properties = {}) {
  return {
    type: "Feature",
    properties: { road_id: key, ...properties },
    geometry: { type: "Polygon", coordinates: [ring] },
  };
}

/** Write one boundary set (receipt + collection) into the temp boundaries folder. */
function writeSet(id, features) {
  writeFileSync(join(BOUNDARIES, `${id}.provenance.json`), JSON.stringify({
    id,
    title: `Set ${id}`,
    source: "Synthetic roads and squares",
    licence: "CC0-1.0",
    retrieved: "2026-01-02",
    joinKey: "road_id",
    features: features.length,
  }), "utf8");
  writeFileSync(
    join(BOUNDARIES, `${id}.geojson`),
    JSON.stringify({ type: "FeatureCollection", features }),
    "utf8",
  );
}

/** Every synthetic set the cases draw from: roads, squares, ZIP frames and the dense road. */
function writeBaseSets() {
  // One road, wholly inside the frame the two pins make.
  writeSet("roads", [lineFeature("road-1", ROAD_INSIDE, { NAME: "Main Street" })]);
  // One road that runs out of the frame and comes back again: two pieces inside the box.
  writeSet("roads-split", [lineFeature("road-2", [
    [10.012, 10.012], [10.06, 10.02], [10.02, 10.028],
  ])]);
  // A road nowhere near the pins' frame.
  writeSet("roads-far", [lineFeature("road-3", [[40.0, 40.0], [40.01, 40.01]])]);
  // One square: the polygon the `line` style has to draw as stroked rings.
  writeSet("districts", [polyFeature("district-1", square(10.02, 10.02, 0.004), { NAME: "District 1" })]);
  // A set mixing one area, one road and one edge, so ONE layer can use three styles at once.
  writeSet("mixed", [
    polyFeature("area-1", square(10.015, 10.015, 0.003), { KIND: "area" }),
    lineFeature("road-4", [[10.012, 10.025], [10.028, 10.025]], { KIND: "road" }),
    polyFeature("edge-1", square(10.025, 10.015, 0.003), { KIND: "edge" }),
  ]);
  // Two ZIP frames and one road running across both, for the grouped case.
  writeSet("zips", [
    polyFeature("zip-1", square(10.02, 10.02, 0.02), { ZCTA5: "380001" }),
    polyFeature("zip-2", square(10.2, 10.2, 0.02), { ZCTA5: "380002" }),
  ]);
  writeSet("roads-long", [lineFeature("road-5", [
    [9.99, 10.0], [10.05, 10.02], [10.12, 10.11], [10.19, 10.2], [10.23, 10.22],
  ])]);
  // A dense road whose every position sits within 0.0002° of its own chord: the raw drawing of it is far
  // over the byte budget, and one simplification pass (below the tolerance) collapses it to its endpoints.
  writeSet("roads-dense", [lineFeature("road-6", denseRoad(45_000))]);
}

/** `count` positions along one chord, with a wiggle far smaller than the first re-simplification tolerance. */
function denseRoad(count) {
  const points = [];
  for (let index = 0; index < count; index += 1) {
    const t = index / (count - 1);
    points.push([10.011 + t * 0.018, 10.02 + 0.0002 * Math.sin(t * Math.PI)]);
  }
  return points;
}

/* ------------------------------------------------------------------------------------ the harness */

/** A 640×400 PNG header, so the asset assertions need no native renderer. */
function fakePng(width = 640, height = 400) {
  const png = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0);
  png.writeUInt32BE(13, 8);
  png.write("IHDR", 12, "latin1");
  png.writeUInt32BE(width, 16);
  png.writeUInt32BE(height, 20);
  return png;
}

/** Run one recipe through the executor: the real `workspace_file` source, then the block under test. */
function runBlocks(settings, { id = "m1", name = "items.json", items = ITEMS, deps = {} } = {}) {
  writeFileSync(join(WORKSPACE, name), JSON.stringify(items), "utf8");
  const recipe = {
    blocks: [
      { id: "src", type: "workspace_file", settings: { path: name } },
      { id, type: "layered_map", settings },
    ],
  };
  return runRecipe(null, {
    testSeams: true,
    workspaceDirFor: () => WORKSPACE,
    boundaryDirFor: () => BOUNDARIES,
    svgToPng: async () => ({ ok: true, png: fakePng() }),
    ...deps,
  }, {
    report: { id: "rpt-0000000000000000", title: "Listings", project_id: 7 },
    recipe,
    run: { id: "rrn-0000000000000000", trigger: "manual", startedAt: T0, createdAt: T0 },
    live: null,
  });
}

/** The one `layered_map` section of a run. */
function sectionOf(out) {
  const section = out.sections.find((entry) => entry.type === "layered_map");
  assert.ok(section, "the run drew a layered_map section");
  return section;
}

/** One asset of a section, by extension, as text. */
function assetText(section, extension) {
  const asset = section.assets.find((entry) => entry.path.endsWith(extension));
  assert.ok(asset, `the section carries a ${extension} asset`);
  return Buffer.from(asset.base64, "base64").toString("utf8");
}

/** The `<g class="lm-layer" data-layer="…">` indexes a drawing carries, in paint order. */
function layerOrder(svg) {
  return [...svg.matchAll(/<g class="lm-layer" data-layer="([^"]*)">/g)].map((match) => match[1]);
}

/** One layer's group, as text, up to its own closing tag. */
function layerGroup(svg, index) {
  const start = svg.indexOf(`<g class="lm-layer" data-layer="${index}">`);
  assert.ok(start >= 0, `the drawing carries layer ${index}`);
  return svg.slice(start, svg.indexOf("</g>", start));
}

/** The `<path …/>` elements of a piece of SVG text. */
function pathElements(text) {
  return [...text.matchAll(/<path [^>]*\/>/g)].map((match) => match[0]);
}

/** One path element's `d`. */
function dOf(path) {
  const match = /d="([^"]*)"/.exec(path);
  assert.ok(match, "the path carries path data");
  return match[1];
}

/** A path's drawn positions, with the command that introduced each one. */
function pointPairs(d) {
  return [...d.matchAll(/([ML])(-?[0-9.]+),(-?[0-9.]+)/g)]
    .map((match) => ({ command: match[1], x: Number(match[2]), y: Number(match[3]) }));
}

/** The settings of a one-layer map fitted to the pins. */
function lineSettings(layer, extra = {}) {
  return {
    title: "Search area",
    layers: [layer],
    points: { latField: "lat", lonField: "lon" },
    ...extra,
  };
}

/* ------------------------------------------------------------------------ the open road path */

test("a line layer draws an open path with no fill, never closed, and no road names", async () => {
  const out = await runBlocks(lineSettings({
    boundarySet: "roads", style: "line", label: "Major roads", labelField: "NAME",
  }));
  assert.deepEqual(out.sourceErrors, []);
  assert.deepEqual(out.warnings, [], "nothing was skipped, refused or left out");

  const section = sectionOf(out);
  assert.deepEqual(section.markdown.split("\n").filter((line) => line.startsWith("line:")),
    ["line: Major roads"], "the key names the owner's own layer label after the line word");

  const svg = assetText(section, ".svg");
  assert.deepEqual(layerOrder(svg), ["0"]);
  const group = layerGroup(svg, 0);
  const paths = pathElements(group);
  assert.equal(paths.length, 1, "one feature, one path");
  const d = dOf(paths[0]);
  assert.ok(!d.includes("Z"), "a road is an OPEN path: it is never closed into an area");
  assert.equal(pointPairs(d).length, ROAD_INSIDE.length, "every position of the road is drawn");
  assert.equal(pointPairs(d)[0].command, "M");
  for (const point of pointPairs(d).slice(1)) assert.equal(point.command, "L");
  assert.ok(paths[0].includes('fill="none"'), "a road has no fill to paint");
  assert.match(paths[0], /stroke-width="1.8"/, "the line style is the heavier stroke");
  assert.ok(!group.includes("Main Street"), "road names are not drawn in this version, even with labelField");
  assert.ok(!group.includes("<pattern"), "a line layer needs no hatch pattern");

  // The recipient view inlines a layered map's SVG and gives it one switch per layer: an OPEN road path has
  // to clear that re-check, or the drawing silently falls back to a plain <img> in the email page.
  assert.equal(svgInlineRefusal(svg), null, "the drawing clears the recipient view's own re-check");
  assert.deepEqual(layerSwitchesOf(svg), [{ index: "0", label: "Major roads" }],
    "and the road layer still gets its own switch, labelled with the owner's text");
});

test("the line word is set apart from outline by WEIGHT, never by colour", async () => {
  // One layer, two styles: the road drawn as `line`, the district as `outline`.
  const out = await runBlocks(lineSettings({
    boundarySet: "mixed",
    style: "outline",
    label: "Zoning",
    styleField: "KIND",
    styleMap: { road: "line", edge: "outline", area: "outline" },
  }));
  assert.deepEqual(out.warnings, []);
  const paths = pathElements(layerGroup(assetText(sectionOf(out), ".svg"), 0));
  const open = paths.filter((path) => !dOf(path).includes("Z"));
  const closed = paths.filter((path) => dOf(path).includes("Z"));
  assert.equal(open.length, 1, "the road is the one open path");
  assert.ok(open[0].includes('fill="none"'));
  assert.match(open[0], /stroke-width="1.8"/);
  for (const path of closed) assert.match(path, /stroke-width="0.8"/, "an outline keeps its thin stroke");
  assert.match(open[0], /stroke="#33414f"/);
  assert.match(closed[0], /stroke="#33414f"/, "the same ink: the two styles are told apart by weight");
});

test("a line that leaves the frame and comes back is clipped into the pieces inside it", async () => {
  const out = await runBlocks(lineSettings({
    boundarySet: "roads-split", style: "line", label: "Major roads",
  }));
  assert.deepEqual(out.warnings, [], "the road crosses the frame, so the layer is in view");

  const svg = assetText(sectionOf(out), ".svg");
  const paths = pathElements(layerGroup(svg, 0));
  assert.equal(paths.length, 1);
  const points = pointPairs(dOf(paths[0]));
  assert.equal(points.filter((point) => point.command === "M").length, 2,
    "the road enters, leaves and re-enters: two open pieces, one MultiLineString path");
  assert.equal(points.length, 4, "each piece is its two end points");
  assert.ok(!dOf(paths[0]).includes("Z"), "and neither piece is closed");
  for (const point of points) {
    assert.ok(point.x >= 0 && point.x <= 640, `x ${point.x} inside the plot`);
    assert.ok(point.y >= 0 && point.y <= 400, `y ${point.y} inside the plot`);
  }
});

test("a line wholly outside the frame draws nothing and says so, like any other layer", async () => {
  const out = await runBlocks(lineSettings({
    boundarySet: "roads-far", style: "line", label: "Major roads",
  }));
  assert.deepEqual(out.warnings, [{ source: "m1", message: "layer_out_of_view:roads-far" }],
    "an out-of-frame line layer is out of view, not a skipped line");
  const svg = assetText(sectionOf(out), ".svg");
  assert.deepEqual(layerOrder(svg), [], "no layer group was drawn");
  assert.ok(!svg.includes("<path d=\"M"), "and no road path");
  assert.equal((svg.match(/class="lm-pin lm-pin-/g) || []).length, 2, "the pins still draw");
});

/* -------------------------------------------------------------- a line in an AREA style is skipped */

test("a line feature in a hatch layer is skipped and counted once per layer", async () => {
  const out = await runBlocks(lineSettings({
    boundarySet: "roads", style: "hatch", label: "Major roads",
  }));
  assert.deepEqual(out.warnings, [{ source: "m1", message: "layer_lines_skipped:roads:1" }],
    "one advisory code for the layer, with the count of lines it had to leave out");

  const svg = assetText(sectionOf(out), ".svg");
  assert.deepEqual(layerOrder(svg), [], "the layer group is not drawn at all");
  assert.ok(!svg.includes("<pattern"), "nothing was hatched");
  assert.equal((svg.match(/class="lm-pin lm-pin-/g) || []).length, 2, "the pins still draw");
});

test("the skip is one code per layer whatever each layer's area style is", async () => {
  for (const style of ["hatch", "crosshatch", "outline", "dashed"]) {
    const out = await runBlocks(lineSettings({
      boundarySet: "roads", style, label: "Major roads",
    }));
    assert.deepEqual(out.warnings, [{ source: "m1", message: "layer_lines_skipped:roads:1" }],
      `a ${style}-styled road is skipped`);
  }
});

/* -------------------------------------------------------------- a polygon in a `line` layer */

test("a polygon in a line layer is drawn as its rings, stroked in the line style", async () => {
  const out = await runBlocks(lineSettings({
    boundarySet: "districts", style: "line", label: "Zoned area",
  }));
  assert.deepEqual(out.warnings, []);
  const paths = pathElements(layerGroup(assetText(sectionOf(out), ".svg"), 0));
  assert.equal(paths.length, 1);
  const d = dOf(paths[0]);
  assert.ok(d.includes("Z"), "a polygon keeps its rings, so its path is closed");
  assert.equal(pointPairs(d).length, 5, "the square's four positions plus its closing one");
  assert.ok(paths[0].includes('fill="none"'), "a line-styled area is stroked and never filled");
  assert.match(paths[0], /stroke-width="1.8"/);
  assert.ok(sectionOf(out).markdown.includes("line: Zoned area"));
});

/* ------------------------------------------------------------------------------------ the key */

test("the key puts line after hatch and before outline, with the owner's label", async () => {
  const out = await runBlocks(lineSettings({
    boundarySet: "mixed",
    style: "hatch",
    label: "Zoning",
    styleField: "KIND",
    styleMap: { area: "hatch", road: "line", edge: "outline" },
  }));
  assert.deepEqual(out.warnings, []);
  const keyLines = sectionOf(out).markdown.split("\n")
    .filter((line) => line.endsWith(": Zoning"));
  assert.deepEqual(keyLines, ["hatched: Zoning", "line: Zoning", "outline: Zoning"],
    "the styles the drawing used, in the order it paints them: hatch, then roads, then outline");
});

test("the ES column carries the approved word for the line style", () => {
  assert.equal(LAYERED_MAP_COPY.en.line, "line");
  assert.equal(LAYERED_MAP_COPY.es.line, "línea");
  assert.deepEqual({
    hatch: LAYERED_MAP_COPY.es.hatched,
    crosshatch: LAYERED_MAP_COPY.es.cross_hatched,
    line: LAYERED_MAP_COPY.es.line,
    outline: LAYERED_MAP_COPY.es.outline,
    dashed: LAYERED_MAP_COPY.es.dashed_outline,
  }, {
    hatch: "rayado",
    crosshatch: "rayado cruzado",
    line: "línea",
    outline: "contorno",
    dashed: "contorno discontinuo",
  }, "every style word has its ES column, so 'línea: Vías principales' is ready with no new wording");
  assert.ok(LAYER_STYLES.includes("line"));
});

/* ------------------------------------------------------------------------ the styleMap rule */

test("a styleMap value other than line on a line layer is bad_settings, at save and at run", async () => {
  const layer = (styleMap) => ({
    boundarySet: "roads", style: "line", label: "Major roads", styleField: "KIND", styleMap,
  });
  assert.deepEqual(layeredMapBlock.validate({ title: "T", layers: [layer({ ROAD: "hatch" })] }),
    ["layers[0].styleMap"], "a road drawn as a hatch would read as an area");
  assert.deepEqual(layeredMapBlock.validate({ title: "T", layers: [layer({ ROAD: "line" })] }),
    [], "line is the one style a line layer's mapping may name");
  assert.deepEqual(validateRecipe({
    blocks: [{ id: "m1", type: "layered_map", settings: { ...lineSettings(layer({ ROAD: "outline" })) } }],
  }), ["blocks[0].layers[0].styleMap"], "a save names the setting that is not the block's");

  const out = await runBlocks(lineSettings(layer({ ROAD: "outline" })));
  assert.deepEqual(out.sourceErrors, [], "a bad setting never fails the run");
  assert.deepEqual(out.warnings, [{ source: "m1", message: "bad_settings" }]);
  const section = sectionOf(out);
  assert.equal(section.markdown, LAYERED_MAP_COPY.en.map_not_drawn);
  assert.equal(section.assets, undefined);
});

/* ------------------------------------------------------------------------------- grouped maps */

test("grouped maps clip their roads to each group's own box", async () => {
  const items = [
    { lat: 10.01, lon: 10.01, [GROUP_FIELD]: "380001", _map_shape: "new", _map_label: "A1" },
    { lat: 10.21, lon: 10.21, [GROUP_FIELD]: "380002", _map_shape: "cut", _map_label: "A2" },
  ];
  const out = await runBlocks({
    title: "Listings",
    layers: [{ boundarySet: "roads-long", style: "line", label: "Major roads" }],
    points: { latField: "lat", lonField: "lon" },
    groupBy: { field: GROUP_FIELD, frameSet: "zips", frameKey: "ZCTA5" },
  }, { id: "g1", items });
  assert.deepEqual(out.sourceErrors, []);
  assert.deepEqual(out.warnings, [], "both groups found a piece of the road in their own frame");

  const section = sectionOf(out);
  assert.equal((section.markdown.match(/^line: Major roads$/gm) || []).length, 1,
    "the key is written once, after every group");

  const pieces = [];
  for (const value of ["380001", "380002"]) {
    const svg = assetText(section, `layered-map-g1--${value}.svg`);
    assert.deepEqual(layerOrder(svg), ["0"], "the road layer drew in this group");
    const paths = pathElements(layerGroup(svg, 0));
    assert.equal(paths.length, 1);
    const d = dOf(paths[0]);
    assert.ok(!d.includes("Z"), "still an open path in a group drawing");
    assert.ok(paths[0].includes('fill="none"'));
    assert.match(paths[0], /stroke-width="1.8"/);
    const points = pointPairs(d);
    assert.equal(points.filter((point) => point.command === "M").length, 1,
      "one piece of the road falls inside this group's box");
    assert.ok(points.length >= 2 && points.length < 5,
      `clipped: ${points.length} of the road's 5 positions are inside this group's box`);
    for (const point of points) {
      assert.ok(point.x >= 0 && point.x <= 320, `x ${point.x} inside the group plot`);
      assert.ok(point.y >= 0 && point.y <= 240, `y ${point.y} inside the group plot`);
    }
    pieces.push(d);
  }
  assert.notEqual(pieces[0], pieces[1], "each group draws its own piece, never the whole road");
});

/* ------------------------------------------------------------------------ the frame and budget */

test("a frame: \"layers\" map is framed by its line layer like any other", async () => {
  const out = await runBlocks(lineSettings({
    boundarySet: "roads", style: "line", label: "Major roads",
  }, { frame: "layers" }), { items: [] });
  assert.deepEqual(out.warnings, [], "a line layer frames the map on its own positions");
  const svg = assetText(sectionOf(out), ".svg");
  assert.deepEqual(layerOrder(svg), ["0"]);
  const points = pointPairs(dOf(pathElements(layerGroup(svg, 0))[0]));
  assert.equal(points.length, ROAD_INSIDE.length);
  const xs = points.map((point) => point.x);
  const ys = points.map((point) => point.y);
  assert.ok(Math.max(...xs) - Math.min(...xs) > 300, "the road is fitted to the width of the plot");
  assert.ok(Math.max(...ys) - Math.min(...ys) > 300, "and to its height");
  assert.ok(!svg.includes("lm-pin lm-pin-"), "there are no pins on this map");
});

test("the byte budget re-simplifies a dense line layer to fit, without dropping it", async () => {
  const out = await runBlocks(lineSettings({
    boundarySet: "roads-dense", style: "line", label: "Major roads",
  }));
  assert.deepEqual(out.warnings, [], "the drawing fits without a refusal and without a dropped feature");

  const svg = assetText(sectionOf(out), ".svg");
  assert.ok(Buffer.byteLength(svg, "utf8") <= MAX_SVG_BYTES,
    `the drawing is ${Buffer.byteLength(svg, "utf8")} bytes, inside the ${MAX_SVG_BYTES}-byte budget`);
  const paths = pathElements(layerGroup(svg, 0));
  assert.equal(paths.length, 1, "the road is still drawn: a budget pass simplifies, it does not drop");
  const d = dOf(paths[0]);
  assert.ok(!d.includes("Z"));
  assert.ok(pointPairs(d).length <= 10,
    `the dense road was simplified to ${pointPairs(d).length} positions from 45000`);
});

/* --------------------------------------------------- clipped ends and degenerate touches (F1) */

/** The subpaths of one path's `d`: one list of positions per `M`. */
function subpathsOf(d) {
  const out = [];
  for (const point of pointPairs(d)) {
    if (point.command === "M") out.push([point]);
    else out[out.length - 1].push(point);
  }
  return out;
}

/**
 * A seeded walk of awkward decimals ENTIRELY inside the frame the two pins below make (lon −0.0111…0.0103,
 * lat 51.4755…51.49, a small map across the prime meridian): a spine that only ever moves east, with a
 * wobble far smaller than one step, so not one segment of it is clipped and the drawing has to be one
 * continuous road. Lon/lat values that STRADDLE ZERO are the ones that matter here: on either side of zero a
 * step is larger than the position it ends on, which is where `from + (to - from)` stops being `to`.
 */
function awkwardRoad(count) {
  let seed = 20260102;
  const next = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const road = [];
  for (let index = 0; index < count; index += 1) {
    const t = index / (count - 1);
    road.push([
      -0.0109 + t * 0.0206 + (next() - 0.5) * 0.00004,
      51.4798 + Math.sin(t * 7.7) * 0.0041 + (next() - 0.5) * 0.00003,
    ]);
  }
  return road;
}

/** The two pins that frame the awkward road: lon −0.0111…0.0103, lat 51.4755…51.49. */
const AWKWARD_ITEMS = Object.freeze([
  { lat: 51.4755, lon: -0.0111, _map_shape: "new", _map_label: "A1" },
  { lat: 51.49, lon: 0.0103, _map_shape: "cut", _map_label: "A2" },
]);

test("a road the box never cuts draws as ONE continuous path, whatever its decimals are", async () => {
  const road = awkwardRoad(60);
  writeSet("roads-awkward", [lineFeature("road-7", road)]);
  const out = await runBlocks(lineSettings({
    boundarySet: "roads-awkward", style: "line", label: "Major roads",
  }), { items: AWKWARD_ITEMS });
  assert.deepEqual(out.warnings, [], "every segment of the road is inside the frame: nothing is clipped");

  const svg = assetText(sectionOf(out), ".svg");
  const paths = pathElements(layerGroup(svg, 0));
  assert.equal(paths.length, 1, "one feature, one path");
  const pieces = subpathsOf(dOf(paths[0]));
  assert.equal(pieces.length, 1,
    `ONE \`M\`: a road the box never cuts is never split into fragments (drew ${pieces.length} pieces)`);
  assert.equal(pieces[0].length, road.length,
    `${pieces[0].length} drawn positions for the road's ${road.length}: no end was re-computed into a`
    + " second, subtly different one");
  assert.ok(!dOf(paths[0]).includes("Z"), "and it is still an open path");
  for (const point of pieces[0]) {
    assert.ok(point.x >= 0 && point.x <= 640, `x ${point.x} inside the plot`);
    assert.ok(point.y >= 0 && point.y <= 400, `y ${point.y} inside the plot`);
  }
});

test("a road that only touches a corner of the box draws no piece of identical points", async () => {
  writeSet("roads-corner", [
    lineFeature("road-8", [[10.014, 10.014], [10.026, 10.016]]),
    // In and straight back out through ONE corner of the pins' box (10.01 … 10.03): a touch, never a
    // crossing, so both clipped ends are that same corner (t0 === t1).
    lineFeature("road-9", [[10.0, 10.0], [10.01, 10.01], [10.0, 10.0]]),
  ]);
  const out = await runBlocks(lineSettings({
    boundarySet: "roads-corner", style: "line", label: "Major roads",
  }));
  assert.deepEqual(out.warnings, [],
    "the layer has a road in view, so the touch is neither a drop nor an out-of-view layer");

  const svg = assetText(sectionOf(out), ".svg");
  const paths = pathElements(layerGroup(svg, 0));
  assert.equal(paths.length, 1, "only the road inside the box is drawn");
  for (const path of paths) {
    for (const piece of subpathsOf(dOf(path))) {
      assert.ok(piece.length >= 2, "a piece is at least two positions");
      assert.ok(piece.some((point) => point.x !== piece[0].x || point.y !== piece[0].y),
        "a touch is one point, and one point is not a road: no piece of identical points is drawn");
    }
  }
  assert.deepEqual(subpathsOf(dOf(paths[0])).length, 1, "the interior road is the drawing's one piece");
});

test("a road that leaves the frame and re-enters still draws two pieces", async () => {
  writeSet("roads-reenter", [lineFeature("road-10", [
    [10.014, 10.012], [10.02, 10.09], [10.026, 10.026],
  ])]);
  const out = await runBlocks(lineSettings({
    boundarySet: "roads-reenter", style: "line", label: "Major roads",
  }));
  assert.deepEqual(out.warnings, [], "the road passes through the frame twice");

  const paths = pathElements(layerGroup(assetText(sectionOf(out), ".svg"), 0));
  assert.equal(paths.length, 1, "one feature, one path");
  const pieces = subpathsOf(dOf(paths[0]));
  assert.equal(pieces.length, 2,
    `the road enters, leaves and re-enters: two open pieces (drew ${pieces.length})`);
  assert.deepEqual(pieces.map((piece) => piece.length), [2, 2],
    "each piece runs from an exact input position to the edge it crosses");
  assert.ok(!dOf(paths[0]).includes("Z"), "and neither piece is closed");
  for (const piece of pieces) {
    assert.ok(piece[0].x !== piece[piece.length - 1].x || piece[0].y !== piece[piece.length - 1].y,
      "a piece is a real length of road, not two ends that coincide");
    for (const point of piece) {
      assert.ok(point.x >= 0 && point.x <= 640, `x ${point.x} inside the plot`);
      assert.ok(point.y >= 0 && point.y <= 400, `y ${point.y} inside the plot`);
    }
  }
});
