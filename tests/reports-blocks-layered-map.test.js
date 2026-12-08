// The `layered_map` present block: up to eight owner boundary-set layers drawn by PATTERN (hatch,
// cross-hatch, outline, dashed outline), with shape-coded pins from the run's marked items on top, one key
// and a readable pin list under the image, and a PNG copy for the email.
//
// Harness: every case runs through the REAL executor (`runRecipe`), fed by the real `workspace_file` source
// block over a JSON file in a temp workspace, with the boundary folder handed over by the `boundaryDirFor`
// test seam — so the block travels the path a run's blocks travel. The boundary sets are SYNTHETIC SQUARES
// written into a temp folder ("Zone A", "District 1"); no real boundary data is anywhere in this file.
// The PNG renderer is stubbed through the executor's own seam for every case but the one that proves a real
// 640-wide bitmap is drawn, so the suite neither depends on the native renderer nor breaks it.
//
// What this file pins, in the order the tests appear:
//   - a realistic run: one `<g class="lm-layer" data-layer="<index in settings order>">` per drawn layer
//     (its own label as the group's `<title>` first child, which the run pages read back to label the layer
//     switches),
//     drawn hatch/cross-hatch first, then outline, then dashed, with the pins in their own LAST group; the
//     key and the pin list exactly as approved; a real 640-wide PNG as the second asset;
//   - the drawing's own safety: no script, href, image, entity or `url(...)` but a `#lm-` pattern;
//   - owner text escaped everywhere it is drawn or written, a bare host in an address kept as text, and no
//     link of any kind coming out of the block;
//   - `styleField`/`styleMap` picking a style per feature, and the key listing one line per style USED;
//   - `styleLabels` naming a style's own key line (a style it does not name keeps the layer's label), and
//     its save-time validation: a key must be one of the four styles, a value 1–120 characters;
//   - the frame: a layer that misses the pins warns `layer_out_of_view`, `frame: "layers"` frames the
//     layers and drops (and counts) a pin outside it, every path is clipped to the frame's box, and a
//     centroid outside that box carries no label;
//   - the pin rules: a malformed label is not drawn and is counted, an unrecognised shape is drawn as
//     `other`, an impossible position is dropped, and the 300-pin cap is hard;
//   - dense pins: the collision pass falls back to leader lines, and the pin list stays complete;
//   - the PNG is optional, and every refusal is one `png_not_drawn:<code>` warning;
//   - the 400 KB budget: 8 layers of 5,000 rings still fit, and what was left out is counted;
//   - a gated preview READS NOTHING (`loadBoundarySet` stubbed and never called);
//   - nothing drawable leaves the one honest sentence, and no case fails a run;
//   - an item with NO label (absent, `null`, blank) is not a pin and is never counted as dropped, while a
//     present-but-malformed label still is — ungrouped and grouped alike;
//   - the settings validation, the registry wiring, and the copy table exactly as approved.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "reports-layered-map-"));
process.env.CROW_DATA_DIR = join(root, "master");
process.env.CROW_HOME = join(root, "home");
delete process.env.CROW_DB_PATH;
process.env.CROW_TASKS_DB_PATH = join(root, "master", "tasks.db");
mkdirSync(process.env.CROW_HOME, { recursive: true });
const WORKSPACE = join(root, "workspace");
const BOUNDARIES = join(root, "boundaries");

const { runRecipe } = await import("../servers/gateway/reports/blocks/run-recipe.js");
const { validateRecipe, BLOCKS, blockRegistry } = await import("../servers/gateway/reports/blocks/index.js");
const { SPEC_SECTION_TYPES, assembleDocument } = await import("../servers/gateway/reports/document.js");
const { svgToPng } = await import("../servers/gateway/reports/render/svg-png.js");
const {
  LAYERED_MAP_COPY, LAYER_STYLES, MAX_FEATURE_LABELS, MAX_LAYERS, MAX_POINTS, MAX_STYLE_LABEL,
  MAX_SVG_BYTES, SHAPE_GLYPHS, layeredMapBlock, placeLabel, readPins, styleFor,
} = await import("../servers/gateway/reports/blocks/present/layered-map.js");

const T0 = 1_700_000_000_000;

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

/** A closed ring of `count` positions around a centre: dense enough that simplification can shrink it. */
function ring(cx, cy, radius, count) {
  const points = [];
  for (let index = 0; index < count; index += 1) {
    const angle = (2 * Math.PI * index) / count;
    points.push([cx + radius * Math.cos(angle), cy + radius * Math.sin(angle)]);
  }
  points.push(points[0].slice());
  return points;
}

/** One feature with a unique join key and the properties a test reads. */
function feature(key, coordinates, properties = {}) {
  return {
    type: "Feature",
    properties: { zone_id: key, ...properties },
    geometry: { type: "Polygon", coordinates: [coordinates] },
  };
}

/** Write one boundary set (receipt + collection) into the temp boundaries folder. */
function writeSet(id, features, extra = {}) {
  const receipt = {
    id,
    title: `Set ${id}`,
    source: "Synthetic squares",
    licence: "CC0-1.0",
    retrieved: "2026-01-02",
    joinKey: "zone_id",
    features: features.length,
    ...extra,
  };
  writeFileSync(join(BOUNDARIES, `${id}.provenance.json`), JSON.stringify(receipt), "utf8");
  writeFileSync(
    join(BOUNDARIES, `${id}.geojson`),
    JSON.stringify({ type: "FeatureCollection", features }),
    "utf8",
  );
}

/** The two sets every case but the size ones starts from: a district outline and two flood-zone squares. */
function writeBaseSets() {
  writeSet("districts", [
    feature("district-1", square(10.03, 10.025, 0.025), { NAME: "District 1" }),
  ]);
  writeSet("flood", [
    feature("flood-1", square(10.02, 10.02, 0.008), { FLD_ZONE: "AE", ZONE_SUBTY: "" }),
    feature("flood-2", square(10.04, 10.03, 0.008), { FLD_ZONE: "AE", ZONE_SUBTY: "FLOODWAY" }),
  ]);
}

/* ------------------------------------------------------------------------------------ the harness */

/** A 640×400 PNG header, so the asset assertions need no native renderer. */
function fakePng() {
  const png = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0);
  png.writeUInt32BE(13, 8);
  png.write("IHDR", 12, "latin1");
  png.writeUInt32BE(640, 16);
  png.writeUInt32BE(400, 20);
  return png;
}

/** Four pins, one per shape, over two item layers' worth of labels. */
const ITEMS = Object.freeze([
  { lat: 10.01, lon: 10.01, address: "12 Canal Street", _map_shape: "new", _map_label: "A1" },
  { lat: 10.02, lon: 10.04, address: "48 Market Lane", _map_shape: "cut", _map_label: "A2" },
  { lat: 10.03, lon: 10.02, address: "", _map_shape: "removed", _map_label: "B1" },
  { lat: 10.04, lon: 10.05, _map_shape: "other", _map_label: "B2" },
]);

/** The settings a map is drawn with: a district outline and the flood zones, one style per zone. */
const SETTINGS = Object.freeze({
  title: "Search area",
  layers: [
    { boundarySet: "districts", style: "dashed", label: "District 1 boundary", labelField: "NAME" },
    {
      boundarySet: "flood",
      style: "hatch",
      label: "Flood zone",
      styleField: "ZONE_SUBTY",
      styleMap: { FLOODWAY: "crosshatch" },
    },
  ],
  points: { latField: "lat", lonField: "lon", addressField: "address" },
  frame: "points",
  attribution: "Synthetic fixture data",
});

/** Settings with no layers at all: a map of pins only, which reads no file. */
const PINS_ONLY = Object.freeze({
  title: "Search area",
  points: { latField: "lat", lonField: "lon" },
});

/** Run one recipe through the executor: the real `workspace_file` source, then the blocks under test. */
function runBlocks(blocks, {
  name = "items.json", items = ITEMS, deps = {}, boundaryDir = BOUNDARIES, report = {}, run = {},
} = {}) {
  writeFileSync(join(WORKSPACE, name), JSON.stringify(items), "utf8");
  const recipe = { blocks: [{ id: "src", type: "workspace_file", settings: { path: name } }, ...blocks] };
  return runRecipe(null, {
    testSeams: true,
    workspaceDirFor: () => WORKSPACE,
    boundaryDirFor: () => boundaryDir,
    svgToPng: async () => ({ ok: true, png: fakePng() }),
    ...deps,
  }, {
    report: { id: "rpt-0000000000000000", title: "Listings", project_id: 7, ...report },
    recipe,
    run: { id: "rrn-0000000000000000", trigger: "manual", startedAt: T0, createdAt: T0, ...run },
    live: null,
  });
}

/** The one `layered_map` section of a run. */
function sectionOf(out) {
  const section = out.sections.find((entry) => entry.type === "layered_map");
  assert.ok(section, "the run drew a layered_map section");
  return section;
}

/** One asset of a section, as text, by extension. */
function assetText(section, extension) {
  const asset = section.assets.find((entry) => entry.path.endsWith(extension));
  assert.ok(asset, `the section carries a ${extension} asset`);
  return Buffer.from(asset.base64, "base64").toString("utf8");
}

/** The `url(...)` arguments a drawing carries. */
function urlRefs(svg) {
  return [...svg.matchAll(/url\s*\(\s*([^)]*?)\s*\)/g)].map((match) => match[1]);
}

/** The `<g class="lm-layer" data-layer="…">` indexes a drawing carries, in the order it paints them. */
function layerOrder(svg) {
  return [...svg.matchAll(/<g class="lm-layer" data-layer="([^"]*)">/g)].map((match) => match[1]);
}

/** The pin list lines of a section's markdown (a pin line starts with its own label). */
function pinLines(section) {
  return section.markdown.split("\n").filter((line) => /^[A-Z]{1,3}[0-9]{1,4} /.test(line));
}

/* ------------------------------------------------------------------------ the realistic map */

test("a run draws its layers in the fixed paint order, its pins last, its key and its pin list", async () => {
  const out = await runBlocks([{ id: "m1", type: "layered_map", settings: SETTINGS }]);
  assert.deepEqual(out.sourceErrors, []);
  assert.deepEqual(out.warnings, [], "a PNG was drawn, so nothing was left out and nothing refused");

  const section = sectionOf(out);
  assert.equal(section.markdown, [
    "![Search area](layered-map-m1.png)",
    "",
    "▲ new",
    "▽ price cut",
    "✕ removed",
    "● other",
    "dashed outline: District 1 boundary",
    "hatched: Flood zone",
    "cross-hatched: Flood zone",
    "Synthetic fixture data",
    "",
    "A1 ▲ 12 Canal Street (10.01, 10.01)",
    "A2 ▽ 48 Market Lane (10.02, 10.04)",
    "B1 ✕ (10.03, 10.02)",
    "B2 ● (10.04, 10.05)",
  ].join("\n"), "the key is the approved copy, the layer lines carry the owner's labels, the pin list is text");

  assert.deepEqual(section.assets.map((asset) => asset.path), ["layered-map-m1.svg", "layered-map-m1.png"]);
  assert.deepEqual(section.assets.map((asset) => asset.contentType), ["image/svg+xml", "image/png"]);
  assert.deepEqual(
    [...Buffer.from(section.assets[1].base64, "base64").subarray(0, 8)],
    [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
    "the second asset is the PNG, not the SVG again",
  );

  const svg = assetText(section, ".svg");
  // Draw order is hatch/cross-hatch, then outline, then dashed — not the settings order.
  assert.deepEqual(layerOrder(svg), ["1", "0"], "the hatched layers paint before the dashed one");
  assert.ok(!svg.includes('data-layer="Flood zone"'), "a layer's index is never owner text");
  assert.match(svg, /<pattern id="lm-m1-hatch"/, "the hatch defs are the drawing's own, named from the block id");
  assert.match(svg, /<pattern id="lm-m1-crosshatch"/);
  assert.ok(urlRefs(svg).length > 0, "the hatched features really are painted from the pattern");
  assert.ok(svg.indexOf('<g class="lm-pins">') > svg.lastIndexOf('<g class="lm-layer"'),
    "the pins are in their own last group");

  // One path per surviving feature: the district square, the two flood squares.
  const layerOne = svg.slice(svg.indexOf('<g class="lm-layer" data-layer="1">'), svg.indexOf("</g>", svg.indexOf('<g class="lm-layer" data-layer="1">')));
  assert.equal((layerOne.match(/<path /g) || []).length, 2, "both flood features are drawn");
  for (const shape of ["new", "cut", "removed", "other"]) {
    assert.match(svg, new RegExp(`class="lm-pin lm-pin-${shape}"`), `the ${shape} pin is drawn as its own shape`);
  }
  assert.equal((svg.match(/class="lm-pin lm-pin-/g) || []).length, 4, "one marker per pin");
  for (const label of ["A1", "A2", "B1", "B2"]) {
    assert.ok(svg.includes(`>${label}</text>`), `the pin's own text is drawn: ${label}`);
  }
  assert.ok(!svg.includes("Canal Street"), "a pin's text is its label only, never its address");
  assert.ok(svg.includes("District 1"), "labelField draws the feature's own label at its centroid");
  assert.ok(svg.includes('<g class="lm-layer" data-layer="0"><title>District 1 boundary</title>'),
    "each layer group carries its own label as a <title> first child (the run pages' switch text)");
  assert.ok(!svg.includes(">District 1 boundary</text>"),
    "the LAYER's label is key text and the group's title, never drawn as text into the image");
  assert.ok(svg.includes("Synthetic fixture data"), "the attribution is drawn inside the image");

  // The document assembles with the image and both assets, and the map names no link at all.
  const doc = assembleDocument({ report: {}, run: {}, items: out.items, sections: out.sections });
  assert.ok(doc.source.markdown.includes("![Search area](layered-map-m1.png)"));
  assert.deepEqual(doc.source.assets.map((asset) => asset.path), ["layered-map-m1.svg", "layered-map-m1.png"]);
  assert.deepEqual(doc.allowedLinks, [], "the map names no link at all");
});

test("the drawing carries no forbidden construct, and paints only from its own #lm- patterns", async () => {
  const out = await runBlocks([{ id: "m1", type: "layered_map", settings: SETTINGS }]);
  const svg = assetText(sectionOf(out), ".svg");
  for (const forbidden of [/<script/i, /<image/i, /<foreignObject/i, /<a[\s>]/i, /href/i, /<!ENTITY/i,
    /<!DOCTYPE/i, /@import/i, /\son[a-z]+\s*=/i]) {
    assert.ok(!forbidden.test(svg), `the drawing carries no ${forbidden}`);
  }
  assert.ok(!/url\s*\(\s*(?!#lm-)/i.test(svg), "every url(...) names a #lm- pattern of the drawing's own");
  for (const ref of urlRefs(svg)) assert.match(ref, /^#lm-m1-(hatch|crosshatch)$/);
});

test("a real 640-wide PNG is drawn, and it is inside the email's 300 KB", async () => {
  const out = await runBlocks([{ id: "m1", type: "layered_map", settings: SETTINGS }], {
    deps: { svgToPng },
  });
  const section = sectionOf(out);
  const png = section.assets.find((asset) => asset.path.endsWith(".png"));
  assert.ok(png, "the drawing rendered through the real renderer");
  const bytes = Buffer.from(png.base64, "base64");
  assert.deepEqual([...bytes.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], "PNG signature");
  assert.equal(bytes.subarray(12, 16).toString("latin1"), "IHDR");
  assert.equal(bytes.readUInt32BE(16), 640);
  assert.ok(bytes.length <= 300_000, `the PNG is ${bytes.length} bytes`);
});

test("owner text is escaped in the image and in the key, and a bare host stays text", async () => {
  const items = [{
    lat: 10.01, lon: 10.01, address: "12 Main St www.evil.example", _map_shape: "new", _map_label: "A1",
  }];
  const out = await runBlocks([{
    id: "m1",
    type: "layered_map",
    settings: {
      title: "Data & <notes>",
      layers: [{ boundarySet: "districts", style: "hatch", label: "A & B <watch>", labelField: "NAME" }],
      points: { latField: "lat", lonField: "lon", addressField: "address" },
      attribution: "Data & <notes>",
    },
  }], { items });
  assert.deepEqual(out.warnings, []);
  const section = sectionOf(out);
  const svg = assetText(section, ".svg");
  assert.ok(svg.includes("<title>Data &amp; &lt;notes&gt;</title>"), "the title is escaped in the drawing's name");
  assert.ok(svg.includes('aria-label="Data &amp; &lt;notes&gt;"'));
  assert.ok(svg.includes("Data &amp; &lt;notes&gt;</text>"), "the attribution is escaped in the image");
  assert.ok(section.markdown.startsWith("![Data &amp; &lt;notes&gt;](layered-map-m1.png)"),
    "the image's alt text is the escaped title");
  assert.ok(section.markdown.includes("hatched: A &amp; B &lt;watch&gt;"), "and the layer label in the key");
  assert.ok(section.markdown.includes("www&#46;evil.example"),
    "a bare host in an address stays text instead of autolinking");
  assert.deepEqual(assembleDocument({ report: {}, run: {}, items: out.items, sections: out.sections }).allowedLinks, []);
});

/* -------------------------------------------------------------------------- styles by property */

test("styleField and styleMap pick a style per feature; unmapped values keep the layer's style", () => {
  const layer = { style: "hatch", styleField: "ZONE_SUBTY", styleMap: { FLOODWAY: "crosshatch" } };
  assert.equal(styleFor({ ZONE_SUBTY: "FLOODWAY" }, layer), "crosshatch");
  assert.equal(styleFor({ ZONE_SUBTY: "" }, layer), "hatch", "an unmapped value keeps the layer's own style");
  assert.equal(styleFor({ ZONE_SUBTY: "f" }, layer), "hatch", "the mapping is exact, never a prefix match");
  assert.equal(styleFor({}, layer), "hatch");
  assert.equal(styleFor(null, { style: "dashed" }), "dashed");
  assert.deepEqual(LAYER_STYLES, ["outline", "dashed", "hatch", "crosshatch", "line"]);
});

test("one styleMap layer lists one key line per style it actually used", async () => {
  // A set with only the floodway feature in view: only the cross-hatch line is used.
  writeSet("floodway-only", [
    feature("zone-a-1", square(10.04, 10.03, 0.008), { ZONE_SUBTY: "FLOODWAY" }),
  ]);
  const out = await runBlocks([{
    id: "m1",
    type: "layered_map",
    settings: {
      title: "Search area",
      layers: [{
        boundarySet: "floodway-only",
        style: "outline",
        label: "Flood zone",
        styleField: "ZONE_SUBTY",
        styleMap: { FLOODWAY: "crosshatch", AE: "hatch" },
      }],
      points: { latField: "lat", lonField: "lon" },
    },
  }]);
  const section = sectionOf(out);
  const keyLines = section.markdown.split("\n").filter((line) => line.includes(": Flood zone"));
  assert.deepEqual(keyLines, ["cross-hatched: Flood zone"],
    "a style the map did not use is not in the key");
});

/* ------------------------------------------------------------------------------ style labels */

/** The FEMA layer the brief draws against: one label for the layer, one of its two styles named. */
const FEMA_LAYER = Object.freeze({
  boundarySet: "flood",
  style: "hatch",
  label: "FEMA 100-year floodplain",
  styleField: "ZONE_SUBTY",
  styleMap: { FLOODWAY: "crosshatch" },
  styleLabels: { crosshatch: "Floodway" },
});

test("styleLabels names a style's own key line; a style it does not name keeps the layer's label", async () => {
  const out = await runBlocks([{
    id: "m1",
    type: "layered_map",
    settings: {
      title: "Search area",
      layers: [{ ...FEMA_LAYER, styleLabels: { crosshatch: "Floodway", dashed: "Never drawn" } }],
      points: { latField: "lat", lonField: "lon" },
    },
  }]);
  assert.deepEqual(out.warnings, []);
  const section = sectionOf(out);
  const keyLines = section.markdown.split("\n").filter((line) => line.includes(": FEMA 100-year floodplain")
    || line.includes(": Floodway"));
  assert.deepEqual(keyLines, [
    "hatched: FEMA 100-year floodplain",
    "cross-hatched: Floodway",
  ], "the hatched line is the layer's label, the cross-hatched one the owner's name for that style");
  assert.ok(!section.markdown.includes("Never drawn"), "a style the map did not use is not in the key");
});

test("a style label is escaped exactly the way a layer label is", async () => {
  const out = await runBlocks([{
    id: "m1",
    type: "layered_map",
    settings: {
      title: "Search area",
      layers: [{
        ...FEMA_LAYER,
        styleLabels: { hatch: "Flood & <plain>", crosshatch: "Floodway & <levee>" },
      }],
      points: { latField: "lat", lonField: "lon" },
    },
  }]);
  const keyLines = sectionOf(out).markdown.split("\n")
    .filter((line) => line.startsWith("hatched: ") || line.startsWith("cross-hatched: "));
  assert.deepEqual(keyLines, [
    "hatched: Flood &amp; &lt;plain&gt;",
    "cross-hatched: Floodway &amp; &lt;levee&gt;",
  ]);
});

test("styleLabels is validated at save: one of the four styles, owner text of 1–120 characters", () => {
  const layer = { boundarySet: "zone-a", style: "hatch", label: "Flood zone" };
  const check = (styleLabels) => layeredMapBlock.validate({ title: "T", layers: [{ ...layer, styleLabels }] });
  assert.deepEqual(check({ crosshatch: "Floodway" }), [], "a style name and an owner label is the whole rule");
  assert.deepEqual(check({}), [], "naming no style decides nothing");
  assert.deepEqual(check({ hatch: "x".repeat(MAX_STYLE_LABEL) }), [], "120 characters is the cap");
  assert.deepEqual(check({ solid: "Floodway" }), ["layers[0].styleLabels"],
    "a key that is not one of the four styles is refused");
  assert.deepEqual(check({ crosshatch: "x".repeat(MAX_STYLE_LABEL + 1) }), ["layers[0].styleLabels"],
    "a label past 120 characters is refused");
  assert.deepEqual(check({ crosshatch: "   " }), ["layers[0].styleLabels"], "an empty label is refused");
  assert.deepEqual(check({ crosshatch: 7 }), ["layers[0].styleLabels"], "a label is owner text");
  assert.deepEqual(check("Floodway"), ["layers[0].styleLabels"], "styleLabels is an object");
  assert.deepEqual(validateRecipe({
    blocks: [{
      id: "m1",
      type: "layered_map",
      settings: { ...SETTINGS, layers: [{ ...SETTINGS.layers[1], styleLabels: { solid: "x" } }] },
    }],
  }), ["blocks[0].layers[0].styleLabels"], "a save names the layer setting that is not the block's");
});

/* ---------------------------------------------------------------------------------- the frame */

test("a layer that misses the pins warns layer_out_of_view and is left out", async () => {
  writeSet("far-away", [feature("zone-a-1", square(41, 41, 0.01), { NAME: "Zone A" })]);
  const out = await runBlocks([{
    id: "m1",
    type: "layered_map",
    settings: {
      title: "Search area",
      layers: [
        { boundarySet: "districts", style: "dashed", label: "District 1 boundary" },
        { boundarySet: "far-away", style: "hatch", label: "Zone A" },
      ],
      points: { latField: "lat", lonField: "lon" },
    },
  }]);
  assert.deepEqual(out.warnings, [{ source: "m1", message: "layer_out_of_view:far-away" }]);
  const section = sectionOf(out);
  const svg = assetText(section, ".svg");
  assert.deepEqual(layerOrder(svg), ["0"], "only the layer the pins are in is drawn");
  assert.ok(!section.markdown.includes("Zone A"), "and the key does not name the layer that is not there");
  assert.equal(pinLines(section).length, 4, "the pins are drawn framed on themselves");
});

test("frame: layers fits the layers and drops, and counts, a pin outside that frame", async () => {
  const items = [
    { lat: 10.01, lon: 10.01, _map_shape: "new", _map_label: "A1" },
    { lat: 11.5, lon: 11.5, _map_shape: "new", _map_label: "A2" },
  ];
  const out = await runBlocks([{
    id: "m1",
    type: "layered_map",
    settings: {
      title: "Search area",
      layers: [{ boundarySet: "districts", style: "outline", label: "District 1" }],
      points: { latField: "lat", lonField: "lon" },
      frame: "layers",
    },
  }], { items });
  assert.deepEqual(out.warnings, [{ source: "m1", message: "points_dropped:1" }]);
  const section = sectionOf(out);
  assert.deepEqual(pinLines(section), ["A1 ▲ (10.01, 10.01)"], "the pin outside the frame is not placed somewhere wrong");
  assert.deepEqual(layerOrder(assetText(section, ".svg")), ["0"]);
});

test("every layer path is clipped to the frame's box, and a centroid outside it is not labelled", async () => {
  // A feature far larger than the frame, whose own centroid sits outside it: the path is clipped to the
  // frame, and its label is skipped because the label would sit over another part of the map.
  writeSet("huge", [feature("zone-a-1", square(20, 20, 10), { NAME: "Zone A" })]);
  const out = await runBlocks([{
    id: "m1",
    type: "layered_map",
    settings: {
      title: "Search area",
      layers: [{ boundarySet: "huge", style: "hatch", label: "Zone label", labelField: "NAME" }],
      points: { latField: "lat", lonField: "lon" },
    },
  }]);
  const section = sectionOf(out);
  const svg = assetText(section, ".svg");
  const d = /<path d="([^"]*)"/.exec(svg);
  assert.ok(d, "the layer really drew a path");
  const numbers = d[1].match(/-?[0-9]+(?:\.[0-9]+)?/g).map(Number);
  for (let index = 0; index < numbers.length; index += 2) {
    const x = numbers[index];
    const y = numbers[index + 1];
    assert.ok(x >= 20 && x <= 620, `x ${x} inside the plot's own box`);
    assert.ok(y >= 10 && y <= 390, `y ${y} inside the plot's own box`);
  }
  assert.ok(!svg.includes(">Zone A</text>"), "a feature centroid outside the frame carries no label");
  assert.ok(section.markdown.includes("hatched: Zone label"), "the LAYER is still named in the key");
});

/* ----------------------------------------------------------------------------------- the pins */

test("a malformed label is not drawn and is counted; an unrecognised shape is drawn as other", async () => {
  const items = [
    { lat: 10.01, lon: 10.01, _map_shape: "new", _map_label: "A1" },
    { lat: 10.02, lon: 10.02, _map_shape: "new", _map_label: "a1" },
    { lat: 10.03, lon: 10.03, _map_shape: "cut", _map_label: "ABCD1" },
    { lat: 10.04, lon: 10.04, _map_shape: "cut", _map_label: "A" },
    { lat: 10.05, lon: 10.05, _map_shape: "cut", _map_label: 7 },
    { lat: 10.06, lon: 10.06, _map_shape: "New", _map_label: "A2" },
    { lat: 10.07, lon: 10.07, _map_label: "A3" },
    { lat: 10.08, lon: 10.08, _map_shape: "", _map_label: "B1" },
    { lat: 10.09, lon: 10.09, _map_shape: "removed", _map_label: "A4" },
  ];
  const out = await runBlocks([{
    id: "m1",
    type: "layered_map",
    settings: {
      title: "Search area",
      points: { latField: "lat", lonField: "lon" },
      attribution: "Synthetic fixture data",
    },
  }], { items });
  assert.deepEqual(out.warnings, [{ source: "m1", message: "points_dropped:4" }],
    "four items carry no usable label (lower case, four letters, no digits, a number rather than a string)");
  const section = sectionOf(out);
  assert.deepEqual(pinLines(section), [
    "A1 ▲ (10.01, 10.01)",
    "A2 ● (10.06, 10.06)",
    "A3 ● (10.07, 10.07)",
    "A4 ✕ (10.09, 10.09)",
    "B1 ● (10.08, 10.08)",
  ], "an unrecognised shape is drawn as other; an unusable label draws nothing at all");
  assert.ok(!section.markdown.includes("a1"), "the malformed labels are not listed");
});

test("a pin with no position, or one outside the world, is left out and counted", async () => {
  const items = [
    { lat: 10, lon: 10, _map_shape: "new", _map_label: "A1" },
    { lat: 95, lon: 10, _map_shape: "new", _map_label: "A2" },
    { lat: 10, lon: -181, _map_shape: "new", _map_label: "A3" },
    { lon: 10, _map_shape: "new", _map_label: "A4" },
    { lat: "not a number", lon: 10, _map_shape: "new", _map_label: "A5" },
    { lat: 10, lon: "", _map_shape: "new", _map_label: "A6" },
  ];
  const out = await runBlocks([{
    id: "m1",
    type: "layered_map",
    settings: { title: "Search area", points: { latField: "lat", lonField: "lon" } },
  }], { items });
  assert.deepEqual(out.warnings, [{ source: "m1", message: "points_dropped:5" }]);
  const section = sectionOf(out);
  assert.ok(section.markdown.includes("A1 ▲ (10, 10)"));
  assert.ok(!section.markdown.includes("A2 "), "a position outside the world is not placed somewhere wrong");
});

test("the pin cap is hard, and a map that hits it still renders", async () => {
  const items = Array.from({ length: MAX_POINTS + 100 }, (_, index) => ({
    lat: 10 + (index % 40) * 0.01,
    lon: 10 + (index % 60) * 0.01,
    _map_shape: ["new", "cut", "removed", "other"][index % 4],
    _map_label: `A${index + 1}`,
  }));
  const out = await runBlocks([{
    id: "m1",
    type: "layered_map",
    settings: { title: "Search area", points: { latField: "lat", lonField: "lon" } },
  }], { name: "many.json", items });
  assert.deepEqual(out.warnings, [{ source: "m1", message: "points_dropped:100" }]);
  const section = sectionOf(out);
  assert.equal(pinLines(section).length, MAX_POINTS);
  const svg = assetText(section, ".svg");
  assert.ok(Buffer.byteLength(svg, "utf8") < MAX_SVG_BYTES);
  assert.equal((svg.match(/class="lm-pin lm-pin-/g) || []).length, MAX_POINTS);
});

test("dense pins get leader lines, and every pin is still listed", async () => {
  // Twenty pins inside 0.001°, held in place by two far outliers: their labels cannot all fit near them.
  const items = [];
  for (let index = 0; index < 20; index += 1) {
    items.push({
      lat: 10.1 + index * 0.00005,
      lon: 10.1 + index * 0.00005,
      _map_shape: "new",
      _map_label: `A${index + 1}`,
    });
  }
  items.push({ lat: 9, lon: 9, _map_shape: "new", _map_label: "B1" });
  items.push({ lat: 11, lon: 11, _map_shape: "new", _map_label: "B2" });

  const out = await runBlocks([{
    id: "m1",
    type: "layered_map",
    settings: { title: "Search area", points: { latField: "lat", lonField: "lon" } },
  }], { name: "dense.json", items });
  assert.deepEqual(out.warnings, []);
  const section = sectionOf(out);
  assert.equal(pinLines(section).length, 22, "the list names every pin whatever the drawing did");
  const svg = assetText(section, ".svg");
  const leaders = [...svg.matchAll(/class="lm-leader"/g)].length;
  assert.ok(leaders > 0, "the collision pass fell back to leader lines for the crowded pins");
  assert.equal((svg.match(/class="lm-pin lm-pin-/g) || []).length, 22);
});

test("placeLabel takes the eight offsets first, then the nearest free spot with a leader", () => {
  const at = { x: 320, y: 200 };
  const free = placeLabel(at, "A1", [], 0);
  assert.equal(free.leader, false);
  assert.ok(free.x > at.x, "the default offset is beside the marker");
  const blocked = [];
  for (const [dx, dy] of [[1, 0], [1, -1], [0, -1], [-1, -1], [-1, 0], [-1, 1], [0, 1], [1, 1]]) {
    blocked.push({ x0: at.x + dx * 17 - 12, y0: at.y + dy * 16 - 8, x1: at.x + dx * 17 + 12, y1: at.y + dy * 16 + 8 });
  }
  const crowded = placeLabel(at, "A1", blocked, 0);
  assert.equal(crowded.leader, true, "all eight offsets were taken, so the label moved and says so");
  assert.ok(crowded.radius >= 18);
});

test("readPins re-validates the marker fields a step wrote, and sorts by layer letter then number", () => {
  const fields = {
    latField: "lat", lonField: "lon", shapeField: "_map_shape", labelField: "_map_label", addressField: "",
  };
  const { pins, dropped } = readPins([
    { lat: 1, lon: 1, _map_shape: "new", _map_label: "B2" },
    { lat: 2, lon: 2, _map_shape: "nope", _map_label: "A10" },
    { lat: 3, lon: 3, _map_shape: "cut", _map_label: "A2" },
    { lat: 4, lon: 4, _map_shape: "cut", _map_label: "bad" },
  ].map((item) => item).sort(() => 0), fields);
  assert.equal(dropped, 1, "the malformed label is dropped");
  assert.deepEqual(pins.map((pin) => pin.label), ["B2", "A10", "A2"]);
  assert.deepEqual(pins.map((pin) => pin.shape), ["new", "other", "cut"]);
});

/* ------------------------------------------------------------------------------------ the PNG */

test("a renderer that refuses ships the SVG alone and warns png_not_drawn", async () => {
  const out = await runBlocks([{ id: "m1", type: "layered_map", settings: SETTINGS }], {
    deps: { svgToPng: async () => ({ ok: false, code: "unavailable" }) },
  });
  assert.deepEqual(out.sourceErrors, []);
  assert.deepEqual(out.warnings, [{ source: "m1", message: "png_not_drawn:unavailable" }]);
  const section = sectionOf(out);
  assert.deepEqual(section.assets.map((asset) => asset.path), ["layered-map-m1.svg"]);
  assert.ok(section.markdown.startsWith("![Search area](layered-map-m1.svg)"),
    "the image line names the SVG when it is all there is");
});

test("a renderer that throws, or answers an oversized PNG, is the same refusal", async () => {
  const thrown = await runBlocks([{ id: "m1", type: "layered_map", settings: SETTINGS }], {
    deps: { svgToPng: async () => { throw new Error("boom"); } },
  });
  assert.deepEqual(thrown.warnings, [{ source: "m1", message: "png_not_drawn:render_failed" }]);

  const big = await runBlocks([{ id: "m1", type: "layered_map", settings: SETTINGS }], {
    deps: { svgToPng: async () => ({ ok: true, png: Buffer.alloc(300_001) }) },
  });
  assert.deepEqual(big.warnings, [{ source: "m1", message: "png_not_drawn:too_large" }]);
  assert.equal(sectionOf(big).assets.length, 1);
});

/* --------------------------------------------------------------------------------- the budget */

test("8 layers of 5,000 rings still fit 400 KB, and what was left out is counted", async () => {
  const ids = [];
  for (let layer = 0; layer < MAX_LAYERS; layer += 1) {
    const id = `grid-${layer}`;
    const features = [];
    for (let index = 0; index < 5_000; index += 1) {
      const cx = 10.02 + (index % 100) * 0.004;
      const cy = 10.02 + Math.floor(index / 100) * 0.004;
      features.push(feature(`${id}-${index}`, ring(cx, cy, 0.0015, 5)));
    }
    writeSet(id, features);
    ids.push(id);
  }
  const items = [
    { lat: 10.0, lon: 10.0, _map_shape: "new", _map_label: "A1" },
    { lat: 10.5, lon: 10.5, _map_shape: "new", _map_label: "A2" },
  ];
  const out = await runBlocks([{
    id: "m1",
    type: "layered_map",
    settings: {
      title: "Search area",
      layers: ids.map((id) => ({ boundarySet: id, style: "hatch", label: `Zone ${id}` })),
      points: { latField: "lat", lonField: "lon" },
    },
  }], { name: "grid.json", items });

  const section = sectionOf(out);
  const bytes = Buffer.byteLength(assetText(section, ".svg"), "utf8");
  assert.ok(bytes <= MAX_SVG_BYTES, `the asset is ${bytes} bytes, under the ${MAX_SVG_BYTES} budget`);
  assert.ok(bytes > 0);
  assert.deepEqual(layerOrder(assetText(section, ".svg")).length, MAX_LAYERS,
    "every layer is still drawn, at a coarser level of detail");
  const dropped = out.warnings.find((warning) => warning.message.startsWith("choropleth_regions_dropped:"));
  assert.ok(dropped, "whatever the budget had to leave out, it never leaves it out quietly");
  assert.match(dropped.message, /^choropleth_regions_dropped:[1-9][0-9]*$/);
});

/* ------------------------------------------------------------------------------- nothing to draw */

test("nothing drawable leaves the one honest sentence, and never fails the run", async () => {
  const out = await runBlocks([{ id: "m1", type: "layered_map", settings: PINS_ONLY }], {
    items: [{ lat: 1, lon: 1, _map_label: "n1" }, { lat: 2, lon: 2, _map_label: "n1" }],
  });
  assert.deepEqual(out.sourceErrors, [], "a present block cannot fail a run");
  assert.deepEqual(out.warnings, [{ source: "m1", message: "points_dropped:2" }]);
  const section = sectionOf(out);
  assert.equal(section.markdown, LAYERED_MAP_COPY.en.map_not_drawn);
  assert.equal(section.assets, undefined, "a map that could not be drawn ships no asset");
});

test("a run with no pins still draws the layers, framed on them", async () => {
  const out = await runBlocks([{ id: "m1", type: "layered_map", settings: SETTINGS }], { items: [] });
  assert.deepEqual(out.warnings, []);
  const section = sectionOf(out);
  assert.deepEqual(layerOrder(assetText(section, ".svg")), ["1", "0"],
    "the frame falls back to the layers' own box");
  assert.deepEqual(pinLines(section), [], "and the pin list is simply empty");
  assert.ok(!section.markdown.includes("▲ new"), "no shape is keyed when no shape is drawn");
});

test("a layer that cannot be read is left out with its code word, and the map still draws", async () => {
  const out = await runBlocks([{
    id: "m1",
    type: "layered_map",
    settings: {
      title: "Search area",
      layers: [
        { boundarySet: "missing-set", style: "hatch", label: "Zone A" },
        { boundarySet: "districts", style: "outline", label: "District 1" },
      ],
      points: { latField: "lat", lonField: "lon" },
    },
  }]);
  assert.deepEqual(out.warnings, [{ source: "m1", message: "file_not_found" }]);
  const section = sectionOf(out);
  assert.deepEqual(layerOrder(assetText(section, ".svg")), ["1"], "the layer that loaded is still drawn");
  assert.ok(section.markdown.includes("outline: District 1"));
  assert.ok(!section.markdown.includes("Zone A"));
  assert.equal(pinLines(section).length, 4);
});

test("with no boundary folder at all nothing is read, and the pins are still drawn", async () => {
  const out = await layeredMapBlock.run({
    block: { settings: SETTINGS },
    blockId: "m1",
    boundaryDir: "",
    deps: { testSeams: true, svgToPng: async () => ({ ok: true, png: fakePng() }) },
  }, { items: ITEMS, sections: [] });
  assert.deepEqual(out.warnings, [{ code: "workspace_not_available" }]);
  const section = out.sections[0];
  assert.ok(section.markdown.includes("A1 ▲ 12 Canal Street (10.01, 10.01)"));
  assert.ok(!section.markdown.includes("District 1 boundary"));
});

test("an empty run is the same sentence, with nothing to count", async () => {
  const out = await runBlocks([{ id: "m1", type: "layered_map", settings: PINS_ONLY }], { items: [] });
  assert.deepEqual(out.warnings, [], "there was no pin to drop, so there is no code word");
  assert.equal(sectionOf(out).markdown, LAYERED_MAP_COPY.en.map_not_drawn);
});

test("bad settings at run time is a code word and the failure sentence", async () => {
  const out = await runBlocks([{
    id: "m1",
    type: "layered_map",
    settings: { title: "Search area", points: { latField: "lat" } },
  }]);
  assert.deepEqual(out.warnings, [{ source: "m1", message: "bad_settings" }]);
  assert.equal(sectionOf(out).markdown, LAYERED_MAP_COPY.en.map_not_drawn);
  assert.equal(sectionOf(out).assets, undefined);
});

test("an unapproved block of a gated preview reads nothing at all", async () => {
  const items = [{ lat: 10.01, lon: 10.01, _map_shape: "new", _map_label: "A1" }];
  const calls = [];
  const out = await layeredMapBlock.run({
    block: { settings: SETTINGS },
    blockUnapproved: true,
    blockId: "m1",
    boundaryDir: BOUNDARIES,
    deps: {
      testSeams: true,
      loadBoundarySet: (...args) => {
        calls.push(args);
        throw new Error("the preview must not read a boundary set");
      },
    },
  }, { items, sections: [{ type: "text", markdown: "kept" }] });
  assert.deepEqual(calls, [], "loadBoundarySet was never called");
  assert.deepEqual(out, { items, sections: [{ type: "text", markdown: "kept" }] });
});

test("the boundary set really is read through the seam, once per layer", async () => {
  const seen = [];
  const stub = (dir, id) => {
    seen.push([dir, id]);
    return {
      id,
      title: "Stub",
      source: "Stub",
      licence: "CC0-1.0",
      retrieved: "2026-01-02",
      joinKey: "zone_id",
      featureCount: 1,
      precision: null,
      features: [{
        key: "zone-a-1",
        properties: { zone_id: "zone-a-1", NAME: "Zone A" },
        geometry: { type: "Polygon", coordinates: [square(10.03, 10.025, 0.02)] },
      }],
    };
  };
  const out = await layeredMapBlock.run({
    block: { settings: SETTINGS },
    blockId: "m1",
    boundaryDir: "/synthetic/boundaries",
    deps: { testSeams: true, loadBoundarySet: stub, svgToPng: async () => ({ ok: true, png: fakePng() }) },
  }, { items: ITEMS, sections: [] });
  assert.deepEqual(seen, [
    ["/synthetic/boundaries", "districts"],
    ["/synthetic/boundaries", "flood"],
  ], "each layer is loaded by id, from the report's own project folder");
  assert.equal(out.sections.length, 1);
  assert.equal(out.warnings, undefined);
});

/* ------------------------------------------------------------------------------- the settings */

test("validate answers field tokens, and an unknown key answers its own name", () => {
  assert.deepEqual(layeredMapBlock.validate(SETTINGS), []);
  assert.deepEqual(
    layeredMapBlock.validate({ title: "T", points: { latField: "lat", lonField: "lon" } }),
    [],
    "points without layers is a map of pins only",
  );
  assert.deepEqual(layeredMapBlock.validate(null), ["settings"]);
  const bad = layeredMapBlock.validate({
    title: "",
    layers: [{ boundarySet: "../x", style: "solid", label: "" }],
    points: { latField: "", lonField: 7, addressField: "", colour: "red" },
    frame: "world",
    attribution: "x".repeat(301),
    zoom: 4,
  });
  assert.deepEqual(bad.sort(), [
    "attribution", "frame", "layers[0].boundarySet", "layers[0].label", "layers[0].style",
    "points.addressField", "points.colour", "points.latField", "points.lonField", "title", "zoom",
  ]);
  assert.deepEqual(layeredMapBlock.validate({ title: "T", layers: [] }), [], "no layers is allowed");
  assert.deepEqual(
    layeredMapBlock.validate({ title: "T", layers: Array.from({ length: MAX_LAYERS + 1 }, () => ({
      boundarySet: "zone-a", style: "hatch", label: "Zone A",
    })) }),
    ["layers"],
    "at most eight layers",
  );
  assert.deepEqual(layeredMapBlock.validate({
    title: "T", layers: [{ boundarySet: "zone-a", style: "hatch", label: "Zone A", styleField: "K" }],
  }), ["layers[0].styleMap"], "a styleField without its styleMap decides nothing");
  assert.deepEqual(layeredMapBlock.validate({
    title: "T",
    layers: [{ boundarySet: "zone-a", style: "hatch", label: "Zone A", styleField: "K", styleMap: { AE: "solid" } }],
  }), ["layers[0].styleMap"]);
  assert.deepEqual(layeredMapBlock.validate({
    title: "T",
    layers: [{ boundarySet: "zone-a", style: "hatch", label: "Zone A", styleMap: { AE: "hatch" } }],
  }), ["layers[0].styleField"]);
  assert.deepEqual(layeredMapBlock.validate({
    title: "T", points: { latField: "a", lonField: "b", shapeField: "", labelField: "" },
  }), ["points.shapeField", "points.labelField"]);
});

test("the registry knows the block: present, source-bearing, and costs none of the twelve charts", () => {
  assert.equal(layeredMapBlock.kind, "present");
  assert.equal(layeredMapBlock.sourceBearing, true);
  assert.equal(BLOCKS.layered_map, layeredMapBlock);
  assert.equal(blockRegistry.layered_map.sourceBearing, true);
  assert.equal(blockRegistry.layered_map.kind, "present");
  assert.ok(!SPEC_SECTION_TYPES.includes("layered_map"));
  assert.deepEqual(validateRecipe({ blocks: [{ id: "m1", type: "layered_map", settings: SETTINGS }] }), []);
  assert.deepEqual(validateRecipe({
    blocks: [{ id: "m1", type: "layered_map", settings: { ...SETTINGS, zoom: 4 } }],
  }), ["blocks[0].zoom"], "a save names the setting that is not the block's");
  assert.deepEqual(validateRecipe({
    blocks: [{ id: "m1", type: "layered_map", settings: { ...SETTINGS, layers: [{ ...SETTINGS.layers[0], boundarySet: "../../etc/passwd" }] } }],
  }), ["blocks[0].layers[0].boundarySet"], "a boundary set is an ID, never a path");
});

/* ------------------------------------------------------------------------------------ the copy */

test("the copy table is exactly the approved strings, in both languages", () => {
  const expected = {
    en: {
      new: "▲ new",
      cut: "▽ price cut",
      removed: "✕ removed",
      other: "● other",
      hatched: "hatched",
      cross_hatched: "cross-hatched",
      line: "line",
      dashed_outline: "dashed outline",
      outline: "outline",
      map_not_drawn: "The map could not be drawn this time.",
    },
    es: {
      new: "▲ nueva",
      cut: "▽ bajó de precio",
      removed: "✕ retirada",
      other: "● otra",
      hatched: "rayado",
      cross_hatched: "rayado cruzado",
      line: "línea",
      dashed_outline: "contorno discontinuo",
      outline: "contorno",
      map_not_drawn: "Esta vez no se pudo dibujar el mapa.",
    },
  };
  assert.deepEqual(Object.keys(LAYERED_MAP_COPY).sort(), ["en", "es"]);
  assert.deepEqual(LAYERED_MAP_COPY.en, expected.en);
  assert.deepEqual(LAYERED_MAP_COPY.es, expected.es);
  assert.deepEqual(Object.keys(LAYERED_MAP_COPY.en).sort(), Object.keys(LAYERED_MAP_COPY.es).sort());
  assert.deepEqual(SHAPE_GLYPHS, { new: "▲", cut: "▽", removed: "✕", other: "●" });
  assert.equal(MAX_LAYERS, 8);
  assert.equal(MAX_POINTS, 300);
  assert.equal(MAX_SVG_BYTES, 400 * 1024);
  assert.equal(MAX_FEATURE_LABELS, 200);
  assert.equal(MAX_STYLE_LABEL, 120);
});

/* ------------------------------------------------------- an unlabelled item is not a dropped pin */

/** The request's own marker fields, as the block resolves them from `points`. */
const MARK_FIELDS = Object.freeze({
  latField: "lat", lonField: "lon", shapeField: "_map_shape", labelField: "_map_label", addressField: "",
});

test("an item with no label field is not a pin at all, so it is not counted as dropped", async () => {
  const unlabelled = Array.from({ length: 5 }, (_, index) => ({ lat: 10 + index * 0.01, lon: 10 + index * 0.01 }));
  const items = [
    ...unlabelled,
    { lat: 10.1, lon: 10.1, _map_shape: "new", _map_label: "A1" },
    { lat: 10.2, lon: 10.2, _map_shape: "cut", _map_label: "A2" },
  ];
  const read = readPins(items, MARK_FIELDS);
  assert.equal(read.dropped, 0, "a row the step never marked was never a pin, so nothing was dropped");
  assert.deepEqual(read.pins.map((pin) => pin.label), ["A1", "A2"]);

  const out = await runBlocks([{ id: "m1", type: "layered_map", settings: PINS_ONLY }], { items });
  assert.deepEqual(out.warnings, [], "the ordinary rows are not reported as a drop that never happened");
  const section = sectionOf(out);
  assert.deepEqual(pinLines(section), ["A1 ▲ (10.1, 10.1)", "A2 ▽ (10.2, 10.2)"]);
  assert.equal((assetText(section, ".svg").match(/class="lm-pin lm-pin-/g) || []).length, 2,
    "only the two marked items are drawn");
});

test("a label that is empty or only whitespace is no label, and is not counted either", async () => {
  const items = [
    { lat: 10.01, lon: 10.01, _map_shape: "new", _map_label: "A1" },
    { lat: 10.02, lon: 10.02, _map_shape: "new", _map_label: "" },
    { lat: 10.03, lon: 10.03, _map_shape: "new", _map_label: "   " },
    { lat: 10.04, lon: 10.04, _map_shape: "new", _map_label: null },
  ];
  const read = readPins(items, MARK_FIELDS);
  assert.equal(read.dropped, 0, "a blank label is the absence of a label, not a malformed one");
  assert.deepEqual(read.pins.map((pin) => pin.label), ["A1"]);

  const out = await runBlocks([{ id: "m1", type: "layered_map", settings: PINS_ONLY }], { items });
  assert.deepEqual(out.warnings, []);
  assert.deepEqual(pinLines(sectionOf(out)), ["A1 ▲ (10.01, 10.01)"]);
});

test("a label that is present but malformed is still dropped, and still counted", async () => {
  const items = [
    { lat: 10.01, lon: 10.01, _map_shape: "new", _map_label: "A1" },
    { lat: 10.02, lon: 10.02, _map_shape: "new", _map_label: "n1" },
  ];
  const read = readPins(items, MARK_FIELDS);
  assert.equal(read.dropped, 1, "a written label the map cannot read is a pin it had to drop");

  const out = await runBlocks([{ id: "m1", type: "layered_map", settings: PINS_ONLY }], { items });
  assert.deepEqual(out.warnings, [{ source: "m1", message: "points_dropped:1" }]);
  assert.deepEqual(pinLines(sectionOf(out)), ["A1 ▲ (10.01, 10.01)"]);
});

test("a valid label with a bad position is counted, as it was before", async () => {
  const items = [
    { lat: 10.01, lon: 10.01, _map_shape: "new", _map_label: "A1" },
    { lat: 95, lon: 10, _map_shape: "new", _map_label: "A2" },
  ];
  const out = await runBlocks([{ id: "m1", type: "layered_map", settings: PINS_ONLY }], { items });
  assert.deepEqual(out.warnings, [{ source: "m1", message: "points_dropped:1" }],
    "the pin with a real label and an impossible latitude is still a dropped pin");
  assert.deepEqual(pinLines(sectionOf(out)), ["A1 ▲ (10.01, 10.01)"]);
  assert.equal(readPins(items, MARK_FIELDS).dropped, 1);
});

test("in a grouped map the unlabelled items are not counted either", async () => {
  writeSet("unlabel-zips", [
    feature("zip-1", square(10.02, 10.02, 0.03), { ZCTA5: "380001" }),
  ]);
  const items = [
    { lat: 10.01, lon: 10.01, zip: "380001", _map_shape: "new", _map_label: "A1" },
    { lat: 10.015, lon: 10.015, zip: "380001", _map_shape: "new" },
    { lat: 10.02, lon: 10.02, zip: "380001", _map_shape: "new", _map_label: "" },
    { lat: 10.025, lon: 10.025, zip: "380001" },
  ];
  const read = readPins(items, MARK_FIELDS, "zip");
  assert.equal(read.dropped, 0, "grouped or not, an item with no label was never a pin");
  assert.deepEqual(read.pins.map((pin) => pin.group), ["380001"]);

  const out = await runBlocks([{
    id: "m1",
    type: "layered_map",
    settings: {
      title: "Listings",
      points: { latField: "lat", lonField: "lon" },
      groupBy: { field: "zip", frameSet: "unlabel-zips", frameKey: "ZCTA5" },
    },
  }], { name: "grouped-items.json", items });
  assert.deepEqual(out.warnings, [], "no points_dropped for the rows that were never pins");
  const section = sectionOf(out);
  assert.ok(section.markdown.includes("#### 380001"), "the group still draws");
  assert.deepEqual(pinLines(section), ["A1 ▲ (10.01, 10.01)"]);
});