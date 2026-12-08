// `layered_map`'s optional `groupBy`: ONE small drawing per group — that group's own frame outline, every
// configured layer CLIPPED to it, and only that group's pins — all inside the section the block already
// writes, with the key written once after them.
//
// Harness: the same shape `reports-blocks-layered-map.test.js` uses — every case runs through the REAL
// executor (`runRecipe`) fed by the real `workspace_file` source block over a JSON file in a temp workspace,
// with the boundary folder handed over by the `boundaryDirFor` test seam, and the PNG renderer stubbed
// through the executor's own seam (recording the options it was called with, so the group width and the
// group PNG cap are pinned).
//
// The boundary sets are SYNTHETIC SQUARES written into a temp folder: two "ZIP" frames ("380001", "380002")
// and one zone square big enough to be clipped by both. No real boundary data is anywhere in this file.
//
// What this file pins, in the order the tests appear:
//   - no `groupBy` = the map the block drew before it existed, byte for byte;
//   - two groups: two `#### <value>` headings, two `--<value>` asset pairs, the frame outline painted after
//     the layers, and a pin drawn only in its own group;
//   - a pin outside its own frame is dropped and counted, and its own group still draws;
//   - `group_frame_missing`, `groups_capped` (and `max` respected, the 12 default included),
//     `group_value_refused`, and nothing drawn = the one honest sentence;
//   - the group PNG: rendered at 320 through the same seam, kept only within `MAX_GROUP_PNG_BYTES`;
//   - the frame outline's key line exists only when the owner named it;
//   - the settings validation: a bad `groupBy` is `bad_settings` like any other bad setting.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "reports-layered-map-groups-"));
process.env.CROW_DATA_DIR = join(root, "master");
process.env.CROW_HOME = join(root, "home");
delete process.env.CROW_DB_PATH;
process.env.CROW_TASKS_DB_PATH = join(root, "master", "tasks.db");
mkdirSync(process.env.CROW_HOME, { recursive: true });
const WORKSPACE = join(root, "workspace");
const BOUNDARIES = join(root, "boundaries");

const { runRecipe } = await import("../servers/gateway/reports/blocks/run-recipe.js");
const { validateRecipe } = await import("../servers/gateway/reports/blocks/index.js");
const { svgToPng } = await import("../servers/gateway/reports/render/svg-png.js");
const { LAYERED_MAP_COPY } = await import("../servers/gateway/reports/blocks/present/layered-map.js");
const {
  GROUP_HEIGHT, GROUP_WIDTH, LAYER_STYLES, MAX_GROUP_MAPS, MAX_GROUP_PNG_BYTES, layeredMapBlock,
} = await import("../servers/gateway/reports/blocks/present/layered-map.js");

const T0 = 1_700_000_000_000;
const GROUP_FIELD = "ZIP OR POSTAL CODE";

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

/** One feature with a unique join key and the properties a test reads. */
function feature(key, coordinates, properties = {}) {
  return {
    type: "Feature",
    properties: { zone_id: key, ...properties },
    geometry: { type: "Polygon", coordinates: [coordinates] },
  };
}

/** Write one boundary set (receipt + collection) into the temp boundaries folder. */
function writeSet(id, features) {
  writeFileSync(join(BOUNDARIES, `${id}.provenance.json`), JSON.stringify({
    id,
    title: `Set ${id}`,
    source: "Synthetic squares",
    licence: "CC0-1.0",
    retrieved: "2026-01-02",
    joinKey: "zone_id",
    features: features.length,
  }), "utf8");
  writeFileSync(
    join(BOUNDARIES, `${id}.geojson`),
    JSON.stringify({ type: "FeatureCollection", features }),
    "utf8",
  );
}

/** The two ZIP frames, one zone square covering both, and the ungrouped map's own district/flood sets. */
function writeBaseSets() {
  writeSet("zips", [
    feature("zip-1", square(10.02, 10.02, 0.02), { ZCTA5: "380001" }),
    feature("zip-2", square(10.2, 10.2, 0.02), { ZCTA5: "380002" }),
  ]);
  writeSet("zones", [feature("zone-all", square(10.11, 10.11, 0.12), { NAME: "All zones" })]);
  writeSet("districts", [
    feature("district-1", square(10.03, 10.025, 0.025), { NAME: "District 1" }),
  ]);
  writeSet("flood", [
    feature("flood-1", square(10.02, 10.02, 0.008), { FLD_ZONE: "AE", ZONE_SUBTY: "" }),
    feature("flood-2", square(10.04, 10.03, 0.008), { FLD_ZONE: "AE", ZONE_SUBTY: "FLOODWAY" }),
  ]);
}

/* ------------------------------------------------------------------------------------ the harness */

/** A PNG header of the given size, so the asset assertions need no native renderer. */
function fakePng(width = 640, height = 400) {
  const png = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0);
  png.writeUInt32BE(13, 8);
  png.write("IHDR", 12, "latin1");
  png.writeUInt32BE(width, 16);
  png.writeUInt32BE(height, 20);
  return png;
}

/** One item as the run's own approved step would mark it: a position, a ZIP, an address and a marker. */
function pin(lat, lon, zip, label, shape = "new", address = "") {
  return { lat, lon, address, [GROUP_FIELD]: zip, _map_shape: shape, _map_label: label };
}

/** The two pins the grouped cases draw, one per ZIP. */
const GROUPED_ITEMS = Object.freeze([
  pin(10.01, 10.01, "380001", "A1", "new", "12 Canal Street"),
  pin(10.21, 10.21, "380002", "A2", "cut", "48 Market Lane"),
]);

/** The ungrouped fixture (the one the block's own suite draws): a district outline and the flood zones. */
const UNGROUPED_SETTINGS = Object.freeze({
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

const UNGROUPED_ITEMS = Object.freeze([
  { lat: 10.01, lon: 10.01, address: "12 Canal Street", _map_shape: "new", _map_label: "A1" },
  { lat: 10.02, lon: 10.04, address: "48 Market Lane", _map_shape: "cut", _map_label: "A2" },
  { lat: 10.03, lon: 10.02, address: "", _map_shape: "removed", _map_label: "B1" },
  { lat: 10.04, lon: 10.05, _map_shape: "other", _map_label: "B2" },
]);

/** A grouped map over the ZIP frames, with one zone layer clipped into every group. */
function groupedSettings(extra = {}) {
  return {
    title: "Listings",
    layers: [{ boundarySet: "zones", style: "hatch", label: "Zone" }],
    points: { latField: "lat", lonField: "lon", addressField: "address" },
    groupBy: { field: GROUP_FIELD, frameSet: "zips", frameKey: "ZCTA5" },
    ...extra,
  };
}

/**
 * Run one recipe through the executor: the real `workspace_file` source, then the block under test. The PNG
 * seam answers a 320×240 bitmap and records the options it was handed.
 */
function runBlocks(settings, {
  id = "g1", name = "items.json", items = GROUPED_ITEMS, deps = {}, boundaryDir = BOUNDARIES, pngCalls = [],
} = {}) {
  writeFileSync(join(WORKSPACE, name), JSON.stringify(items), "utf8");
  const recipe = { blocks: [{ id: "src", type: "workspace_file", settings: { path: name } }, { id, type: "layered_map", settings }] };
  return runRecipe(null, {
    testSeams: true,
    workspaceDirFor: () => WORKSPACE,
    boundaryDirFor: () => boundaryDir,
    svgToPng: async (svg, options) => {
      pngCalls.push({ bytes: Buffer.byteLength(svg, "utf8"), options });
      return { ok: true, png: fakePng(GROUP_WIDTH, GROUP_HEIGHT) };
    },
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

/** One asset of a section, as text, by its exact stored path. */
function assetText(section, path) {
  const asset = section.assets.find((entry) => entry.path === path);
  assert.ok(asset, `the section carries the asset ${path}`);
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

/** The `#### <value>` headings of a grouped section, in order. */
function headings(section) {
  return section.markdown.split("\n").filter((line) => line.startsWith("#### ")).map((line) => line.slice(5));
}

/** The pin list lines of one group's part of the section (a pin line starts with its own label). */
function pinLines(markdown) {
  return markdown.split("\n").filter((line) => /^[A-Z]{1,3}[0-9]{1,4} /.test(line));
}

/* ------------------------------------------------------------------- no groupBy: the map as it was */

test("without groupBy the block draws exactly the map it drew before groups existed", async () => {
  const out = await runBlocks(UNGROUPED_SETTINGS, { id: "m1", items: UNGROUPED_ITEMS });
  assert.deepEqual(out.sourceErrors, []);
  assert.deepEqual(out.warnings, []);

  const section = sectionOf(out);
  assert.deepEqual(section.assets.map((asset) => asset.path), ["layered-map-m1.svg", "layered-map-m1.png"],
    "one SVG, one PNG, and no --<value> in either name");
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
  ].join("\n"), "the ungrouped section is unchanged line for line");

  const svg = assetText(section, "layered-map-m1.svg");
  assert.match(svg, /viewBox="0 0 640 400"/, "the full map is still 640×400");
  assert.match(svg, /<pattern id="lm-m1-hatch"/, "the pattern ids carry the block id only");
  assert.deepEqual(layerOrder(svg), ["1", "0"]);
  assert.ok(!svg.includes('class="lm-frame"'), "an ungrouped map has no frame feature of its own");
});

/* -------------------------------------------------------------------------------- two groups */

test("two groups draw two 320×240 maps with --<value> assets and two headings", async () => {
  const pngCalls = [];
  const out = await runBlocks(groupedSettings(), { pngCalls });
  assert.deepEqual(out.sourceErrors, []);
  assert.deepEqual(out.warnings, [], "every group found its frame and drew");

  const section = sectionOf(out);
  assert.deepEqual(section.assets.map((asset) => asset.path), [
    "layered-map-g1--380001.svg",
    "layered-map-g1--380001.png",
    "layered-map-g1--380002.svg",
    "layered-map-g1--380002.png",
  ], "one asset pair per group, named with the DOUBLE hyphen and the group's value");
  assert.deepEqual(section.assets.map((asset) => asset.contentType), [
    "image/svg+xml", "image/png", "image/svg+xml", "image/png",
  ]);

  assert.deepEqual(headings(section), ["380001", "380002"], "one heading per drawn group, in first-appearance order");
  const first = section.markdown.slice(0, section.markdown.indexOf("#### 380002"));
  const second = section.markdown.slice(section.markdown.indexOf("#### 380002"));
  assert.ok(first.includes("![Listings — 380001](layered-map-g1--380001.png)"),
    "the image line names the group's own PNG under the owner's title");
  assert.ok(second.includes("![Listings — 380002](layered-map-g1--380002.png)"));
  assert.deepEqual(pinLines(first), ["A1 ▲ 12 Canal Street (10.01, 10.01)"], "the first group lists its own pin");
  assert.deepEqual(pinLines(second), ["A2 ▽ 48 Market Lane (10.21, 10.21)"]);

  // The key is written ONCE, after every group, and it is today's key.
  assert.equal((section.markdown.match(/^hatched: Zone$/gm) || []).length, 1, "one key line for the layer");
  assert.equal((section.markdown.match(/^▲ new$/gm) || []).length, 1, "one pin-shape key, after the groups");
  assert.ok(section.markdown.lastIndexOf("#### 380002") < section.markdown.indexOf("hatched: Zone"),
    "the key comes after the last group");

  // Every group's drawing is its own small map, with its own ids and the frame painted last.
  for (const value of ["380001", "380002"]) {
    const svg = assetText(section, `layered-map-g1--${value}.svg`);
    assert.match(svg, /<svg [^>]*viewBox="0 0 320 240"[^>]*width="320" height="240"/,
      "a group drawing is 320×240, never the full map's box");
    assert.match(svg, new RegExp(`<pattern id="lm-g1-${value}-hatch"`),
      "the pattern ids carry the block id AND the group's value");
    for (const ref of urlRefs(svg)) assert.match(ref, new RegExp(`^#lm-g1-${value}-hatch$`),
      "every url(...) names the group's own pattern");
    assert.equal((svg.match(/class="lm-frame"/g) || []).length, 1, "the frame feature is drawn once");
    assert.ok(svg.indexOf('<g class="lm-frame">') > svg.lastIndexOf('<g class="lm-layer"'),
      "the frame outline paints AFTER every layer, so a pattern never hides the group's edge");
    assert.ok(svg.indexOf('<g class="lm-frame">') < svg.indexOf('<g class="lm-pins">'),
      "and the pins still paint last");
  }
  const firstSvg = assetText(section, "layered-map-g1--380001.svg");
  const secondSvg = assetText(section, "layered-map-g1--380002.svg");
  assert.ok(firstSvg.includes(">A1</text>"), "the first group draws its own pin");
  assert.ok(!firstSvg.includes(">A2</text>"), "and never another group's");
  assert.ok(secondSvg.includes(">A2</text>"));
  assert.ok(!secondSvg.includes(">A1</text>"));
  assert.deepEqual(pngCalls.map((call) => call.options?.width), [GROUP_WIDTH, GROUP_WIDTH],
    "the PNG is asked for at the group width");
  assert.deepEqual(pngCalls.map((call) => call.options?.maxBytes), [MAX_GROUP_PNG_BYTES, MAX_GROUP_PNG_BYTES]);
});

test("every layer is clipped to the group's own box, so one group never draws another's area", async () => {
  const out = await runBlocks(groupedSettings(), { id: "g1" });
  const section = sectionOf(out);
  const svg = assetText(section, "layered-map-g1--380001.svg");
  // The one path of the zone layer, clipped to the ZIP box: its numbers stay inside the plot.
  const d = /<g class="lm-layer"[^>]*>\s*<title>[^<]*<\/title>\s*<path d="([^"]*)"/.exec(svg);
  assert.ok(d, "the zone layer really drew a path");
  const numbers = d[1].match(/-?[0-9]+(?:\.[0-9]+)?/g).map(Number);
  for (let index = 0; index < numbers.length; index += 2) {
    const x = numbers[index];
    const y = numbers[index + 1];
    assert.ok(x >= 0 && x <= GROUP_WIDTH, `x ${x} inside the group plot`);
    assert.ok(y >= 0 && y <= GROUP_HEIGHT, `y ${y} inside the group plot`);
  }
});

/* ------------------------------------------------------------------------------ the drop rules */

test("a pin outside its own frame is not drawn and is counted, and its group still draws", async () => {
  const items = [
    pin(10.01, 10.01, "380001", "A1"),
    pin(10.5, 10.5, "380001", "A2"),
    pin(10.21, 10.21, "380002", "B1", "cut"),
  ];
  const out = await runBlocks(groupedSettings(), { items });
  assert.deepEqual(out.warnings, [{ source: "g1", message: "points_dropped:1" }]);
  const section = sectionOf(out);
  assert.deepEqual(headings(section), ["380001", "380002"], "the group is drawn even with no pin left in it");
  const first = section.markdown.slice(0, section.markdown.indexOf("#### 380002"));
  assert.deepEqual(pinLines(first), ["A1 ▲ (10.01, 10.01)"]);
  assert.ok(!assetText(section, "layered-map-g1--380001.svg").includes(">A2</text>"),
    "the pin outside its own frame was not placed somewhere wrong");
});

test("a group with no feature for its value is skipped with its own code", async () => {
  const items = [
    pin(10.01, 10.01, "380001", "A1"),
    pin(10.02, 10.02, "380009", "A2"),
  ];
  const out = await runBlocks(groupedSettings(), { items });
  assert.deepEqual(out.warnings, [{ source: "g1", message: "group_frame_missing:380009" }]);
  const section = sectionOf(out);
  assert.deepEqual(headings(section), ["380001"], "the group whose frame is missing is not drawn at all");
  assert.deepEqual(section.assets.map((asset) => asset.path), [
    "layered-map-g1--380001.svg", "layered-map-g1--380001.png",
  ]);
  assert.ok(!section.markdown.includes("380009"));
});

test("a group value that cannot be an asset name is left out of every group and counted once", async () => {
  const items = [
    pin(10.01, 10.01, "380001", "A1"),
    pin(10.02, 10.02, "3800 01", "A2"),
    pin(10.03, 10.03, "../etc", "A3"),
    pin(10.21, 10.21, "380002", "B1", "cut"),
  ];
  const out = await runBlocks(groupedSettings(), { items });
  assert.deepEqual(out.warnings, [{ source: "g1", message: "group_value_refused:2" }],
    "a space and a path are both refused, and counted together");
  const section = sectionOf(out);
  assert.deepEqual(headings(section), ["380001", "380002"]);
  for (const value of ["380001", "380002"]) {
    const svg = assetText(section, `layered-map-g1--${value}.svg`);
    assert.ok(!svg.includes(">A2</text>"), "a refused value's pin is in no group map");
    assert.ok(!svg.includes(">A3</text>"));
  }
  assert.ok(!section.markdown.includes("../etc"), "a refused value is never written into the section");
});

test("a missing value is no group at all, never the text \"undefined\"", async () => {
  const items = [
    pin(10.01, 10.01, "380001", "A1"),
    { lat: 10.21, lon: 10.21, _map_shape: "new", _map_label: "A2" },
  ];
  const out = await runBlocks(groupedSettings(), { items });
  assert.deepEqual(out.warnings, [{ source: "g1", message: "group_value_refused:1" }]);
  assert.deepEqual(headings(sectionOf(out)), ["380001"]);
});

/* ----------------------------------------------------------------------------------- the cap */

test("groupBy.max is respected, and the groups past it are counted once", async () => {
  writeSet("zip-three", [
    feature("zip-1", square(10.02, 10.02, 0.02), { ZCTA5: "380001" }),
    feature("zip-2", square(10.2, 10.2, 0.02), { ZCTA5: "380002" }),
    feature("zip-3", square(10.4, 10.4, 0.02), { ZCTA5: "380003" }),
  ]);
  const items = [
    pin(10.01, 10.01, "380001", "A1"),
    pin(10.21, 10.21, "380002", "A2"),
    pin(10.41, 10.41, "380003", "A3"),
  ];
  const settings = groupedSettings({
    groupBy: { field: GROUP_FIELD, frameSet: "zip-three", frameKey: "ZCTA5", max: 2 },
  });
  const out = await runBlocks(settings, { items });
  assert.deepEqual(out.warnings, [{ source: "g1", message: "groups_capped:1" }]);
  const section = sectionOf(out);
  assert.deepEqual(headings(section), ["380001", "380002"], "the third group is left out entirely");
  assert.deepEqual(section.assets.map((asset) => asset.path), [
    "layered-map-g1--380001.svg", "layered-map-g1--380001.png",
    "layered-map-g1--380002.svg", "layered-map-g1--380002.png",
  ]);
});

test("a groupBy with no max draws up to MAX_GROUP_MAPS groups and counts the rest", async () => {
  assert.equal(MAX_GROUP_MAPS, 12);
  const features = [];
  const items = [];
  for (let index = 0; index < MAX_GROUP_MAPS + 1; index += 1) {
    const value = `3800${String(index).padStart(2, "0")}`;
    const centre = 10 + index * 0.2;
    features.push(feature(`zip-${index}`, square(centre, centre, 0.02), { ZCTA5: value }));
    items.push(pin(centre, centre, value, `A${index + 1}`));
  }
  writeSet("zip-many", features);
  const settings = groupedSettings({
    groupBy: { field: GROUP_FIELD, frameSet: "zip-many", frameKey: "ZCTA5" },
    layers: [],
  });
  const out = await runBlocks(settings, { items, name: "many.json" });
  assert.deepEqual(out.warnings, [{ source: "g1", message: "groups_capped:1" }]);
  const section = sectionOf(out);
  assert.equal(headings(section).length, MAX_GROUP_MAPS);
  assert.equal(section.assets.length, MAX_GROUP_MAPS * 2);
});

/* ------------------------------------------------------------------------------------ the PNG */

test("a group PNG over MAX_GROUP_PNG_BYTES keeps the SVG and warns like today", async () => {
  const out = await runBlocks(groupedSettings(), {
    id: "g1",
    deps: { svgToPng: async () => ({ ok: true, png: Buffer.alloc(MAX_GROUP_PNG_BYTES + 1) }) },
  });
  assert.deepEqual(out.warnings, [{ source: "g1", message: "png_not_drawn:too_large" }]);
  const section = sectionOf(out);
  assert.deepEqual(section.assets.map((asset) => asset.path), [
    "layered-map-g1--380001.svg", "layered-map-g1--380002.svg",
  ], "each group keeps its SVG and ships no PNG");
  assert.ok(section.markdown.includes("![Listings — 380001](layered-map-g1--380001.svg)"),
    "the image line names the SVG when the PNG was not drawn");
});

test("a group drawing inside the cap is kept as its own PNG asset", async () => {
  const out = await runBlocks(groupedSettings(), {
    id: "g1",
    deps: { svgToPng: async () => ({ ok: true, png: fakePng(GROUP_WIDTH, GROUP_HEIGHT) }) },
  });
  assert.deepEqual(out.warnings, []);
  const section = sectionOf(out);
  const png = section.assets.find((asset) => asset.path === "layered-map-g1--380001.png");
  assert.ok(png, "the first group's PNG is its own asset");
  assert.deepEqual(
    [...Buffer.from(png.base64, "base64").subarray(0, 8)],
    [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
  );
});

test("a real 320-wide group PNG is drawn, and it is inside the group's own budget", async () => {
  const out = await runBlocks(groupedSettings(), { id: "g1", deps: { svgToPng } });
  assert.deepEqual(out.warnings, []);
  const section = sectionOf(out);
  for (const value of ["380001", "380002"]) {
    const png = section.assets.find((asset) => asset.path === `layered-map-g1--${value}.png`);
    assert.ok(png, `the ${value} drawing rendered through the real renderer`);
    const bytes = Buffer.from(png.base64, "base64");
    assert.equal(bytes.subarray(12, 16).toString("latin1"), "IHDR");
    assert.equal(bytes.readUInt32BE(16), GROUP_WIDTH, "the bitmap is the group width, never 640");
    assert.ok(bytes.length <= MAX_GROUP_PNG_BYTES, `the PNG is ${bytes.length} bytes`);
  }
});

/* -------------------------------------------------------------------------------------- the key */

test("the frame outline gets a key line only when the owner names it", () => {
  const base = { field: GROUP_FIELD, frameSet: "zips", frameKey: "ZCTA5" };
  assert.deepEqual(layeredMapBlock.validate({ title: "T", groupBy: base }), [], "no label is a valid groupBy");
  assert.deepEqual(layeredMapBlock.validate({ title: "T", groupBy: { ...base, label: "ZIP boundary" } }), []);
  assert.deepEqual(layeredMapBlock.validate({ title: "T", groupBy: { ...base, label: "x".repeat(61) } }),
    ["groupBy.label"], "an owner label is 1–60 characters, as a layer's is");
  assert.deepEqual(layeredMapBlock.validate({ title: "T", groupBy: { ...base, label: "   " } }),
    ["groupBy.label"]);
});

test("a named frame outline is keyed once, after the layers and before the attribution", async () => {
  const settings = groupedSettings({
    groupBy: { field: GROUP_FIELD, frameSet: "zips", frameKey: "ZCTA5", label: "ZIP boundary & <edge>" },
    attribution: "Synthetic fixture data",
  });
  const out = await runBlocks(settings);
  const lines = sectionOf(out).markdown.split("\n");
  assert.equal((lines.filter((line) => line.startsWith("outline: ")).length), 1,
    "one outline key line for the whole block, never one per group");
  const outlineAt = lines.indexOf("outline: ZIP boundary &amp; &lt;edge&gt;");
  assert.ok(outlineAt > lines.indexOf("hatched: Zone"), "the frame line follows the layer lines");
  assert.equal(lines[outlineAt + 1], "Synthetic fixture data",
    "and the attribution is still the last line of the key");
  assert.equal((lines.filter((line) => line.startsWith("#### ")).length), 2);
});

test("with no frame label the key carries no outline line at all", async () => {
  const out = await runBlocks(groupedSettings());
  const lines = sectionOf(out).markdown.split("\n");
  assert.deepEqual(lines.filter((line) => line.startsWith("outline: ")), [],
    "an unnamed frame outline is simply the group's box");
});

/* ------------------------------------------------------------------------------- nothing to draw */

test("nothing drawn for any group leaves today's one sentence, and never fails the run", async () => {
  const settings = groupedSettings({
    groupBy: { field: GROUP_FIELD, frameSet: "no-such-set", frameKey: "ZCTA5" },
  });
  const out = await runBlocks(settings);
  assert.deepEqual(out.sourceErrors, [], "a present block cannot fail a run");
  assert.deepEqual(out.warnings, [{ source: "g1", message: "file_not_found" }],
    "the unreadable frame set is the code word, not one missing-frame code per group");
  const section = sectionOf(out);
  assert.equal(section.markdown, LAYERED_MAP_COPY.en.map_not_drawn);
  assert.equal(section.assets, undefined);
});

/* -------------------------------------------------------------------------------- bad settings */

test("a bad groupBy is bad_settings at run time and its own token at save", async () => {
  const base = { field: GROUP_FIELD, frameSet: "zips", frameKey: "ZCTA5" };
  assert.deepEqual(layeredMapBlock.validate({
    title: "T",
    groupBy: { field: "", frameSet: "../../etc/passwd", frameKey: "", max: 0, taker: "x" },
  }).sort(), ["groupBy.field", "groupBy.frameKey", "groupBy.frameSet", "groupBy.max", "groupBy.taker"],
  "each bad part names itself, and an unknown key names itself");
  assert.deepEqual(layeredMapBlock.validate({ title: "T", groupBy: "zips" }), ["groupBy"],
    "groupBy is an object");
  assert.deepEqual(layeredMapBlock.validate({ title: "T", groupBy: { ...base, max: MAX_GROUP_MAPS + 1 } }),
    ["groupBy.max"], "the cap is MAX_GROUP_MAPS");
  assert.deepEqual(layeredMapBlock.validate({ title: "T", groupBy: { ...base, max: 1.5 } }),
    ["groupBy.max"], "a group count is a whole number");
  assert.deepEqual(layeredMapBlock.validate({ title: "T", groupBy: { ...base, max: "3" } }),
    ["groupBy.max"], "and a number, not its text");
  assert.deepEqual(validateRecipe({
    blocks: [{ id: "g1", type: "layered_map", settings: { ...groupedSettings(), groupBy: { ...base, frameSet: "../x" } } }],
  }), ["blocks[0].groupBy.frameSet"], "a save names the group setting that is not the block's");

  const out = await runBlocks({ ...groupedSettings(), groupBy: { ...base, max: 0 } });
  assert.deepEqual(out.warnings, [{ source: "g1", message: "bad_settings" }]);
  assert.equal(sectionOf(out).markdown, LAYERED_MAP_COPY.en.map_not_drawn);
  assert.equal(sectionOf(out).assets, undefined);
});

/* -------------------------------------------------------------------------------- the constants */

test("the group constants are the approved ones", () => {
  assert.equal(GROUP_WIDTH, 320);
  assert.equal(GROUP_HEIGHT, 240);
  assert.equal(MAX_GROUP_MAPS, 12);
  assert.equal(MAX_GROUP_PNG_BYTES, 80_000);
  assert.deepEqual(LAYER_STYLES, ["outline", "dashed", "hatch", "crosshatch", "line"],
    "the frame outline is drawn with a style the block already knows");
});