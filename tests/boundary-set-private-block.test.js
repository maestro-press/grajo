// The `layered_map` block draws a PRIVATE boundary set only on a run whose delivery
// can never mint a public `/r/<token>` link, and it tells the run when it did.
//
// Harness: the real executor (`runRecipe`) with the `boundaryDirFor` test seam (exactly the path a run's
// blocks travel, as reports-blocks-layered-map.test.js does), synthetic squares in a temp folder, and a PNG
// renderer stubbed through the executor's own seam. No real boundary data is anywhere in this file.
//
// What this file pins:
//   - a private layer IS drawn for `email_full` at tier `c` (the owner's own dashboard link, and the owner's
//     own case), and for `crow_only`/`dashboard` (no mail at all), and the block's answer carries
//     `privateLayers: true` — through `runRecipe`, which is what the run's mail seal reads;
//   - a private layer is REFUSED (`private_layer_refused`, once) with the layer absent from the drawing and
//     the REST of the map drawn, for `email_link` at tier `a`, `both` at tier `b`, `email_full` at tier `a`
//     (it mails a public footer link too), an unknown delivery mode, and a missing tier;
//   - a VERIFIED live set is what the judgement is made with when the run has one, never the row;
//   - a grouped map's own frame set is judged the same way;
//   - the flag never reaches the document, the key or the drawing, and a run that drew nothing private never
//     carries it.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "boundary-set-private-block-"));
process.env.CROW_DATA_DIR = join(root, "master");
process.env.CROW_HOME = join(root, "home");
delete process.env.CROW_DB_PATH;
process.env.CROW_TASKS_DB_PATH = join(root, "master", "tasks.db");
mkdirSync(process.env.CROW_HOME, { recursive: true });
mkdirSync(join(root, "master"), { recursive: true });
const WORKSPACE = join(root, "workspace");
const BOUNDARIES = join(root, "boundaries");

const { runRecipe } = await import("../servers/gateway/reports/blocks/run-recipe.js");
const { assembleDocument } = await import("../servers/gateway/reports/document.js");

const T0 = 1_700_000_000_000;

before(() => {
  mkdirSync(WORKSPACE, { recursive: true });
  mkdirSync(BOUNDARIES, { recursive: true });
  writeSets();
});

after(() => {
  rmSync(root, { recursive: true, force: true });
});

/* ------------------------------------------------------------------------------ synthetic sets */

/** A closed square ring of synthetic coordinates. */
function square(cx, cy, half) {
  return [
    [cx - half, cy - half], [cx + half, cy - half], [cx + half, cy + half], [cx - half, cy + half],
    [cx - half, cy - half],
  ];
}

function feature(key, coordinates) {
  return {
    type: "Feature",
    properties: { region_id: key },
    geometry: { type: "Polygon", coordinates: [coordinates] },
  };
}

/** Write one boundary set (receipt + collection) into the temp boundaries folder. */
function writeSet(id, features, { audience = null } = {}) {
  const receipt = {
    id,
    title: `Set ${id}`,
    source: "Synthetic squares",
    licence: "unverified",
    retrieved: "2026-12-07",
    joinKey: "region_id",
    features: features.length,
    ...(audience ? { audience } : {}),
  };
  writeFileSync(join(BOUNDARIES, `${id}.provenance.json`), JSON.stringify(receipt), "utf8");
  writeFileSync(
    join(BOUNDARIES, `${id}.geojson`),
    JSON.stringify({ type: "FeatureCollection", features }),
    "utf8",
  );
}

function writeSets() {
  // The ordinary layers: a flood zone and a set of ZIP frames.
  writeSet("flood", [feature("flood-1", square(10.02, 10.02, 0.004))]);
  writeSet("zips", [
    feature("70001", square(10.02, 10.02, 0.02)),
    feature("70002", square(10.06, 10.06, 0.02)),
  ]);
  // The private one: exactly the shape a county appraisal district's subdivision layer takes.
  writeSet("subdivisions", [feature("subdivision-1", square(10.04, 10.04, 0.01))], { audience: "private" });
}

/* ----------------------------------------------------------------------------------- the harness */

/** A 640×400 PNG header, so the assertions need no native renderer. */
function fakePng() {
  const png = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0);
  png.writeUInt32BE(13, 8);
  png.write("IHDR", 12, "latin1");
  png.writeUInt32BE(640, 16);
  png.writeUInt32BE(400, 20);
  return png;
}

/** Three pins inside the frame the layers give, each in one of the ZIP frames a grouped map uses. */
const ITEMS = Object.freeze([
  { lat: 10.02, lon: 10.02, address: "1 Example Way", zip: "70001", _map_label: "A1" },
  { lat: 10.04, lon: 10.04, address: "2 Example Way", zip: "70001", _map_label: "A2" },
  { lat: 10.06, lon: 10.06, address: "3 Example Way", zip: "70002", _map_label: "A3" },
]);

/** A map with an ordinary flood layer, the private subdivision layer, and the pins. */
const SETTINGS = Object.freeze({
  title: "Search area",
  layers: [
    { boundarySet: "flood", style: "hatch", label: "Flood zone" },
    { boundarySet: "subdivisions", style: "outline", label: "Subdivisions" },
  ],
  points: { latField: "lat", lonField: "lon", addressField: "address" },
  frame: "points",
  attribution: "Synthetic fixture data",
});

/** One run through the real executor, at the delivery rule the caller names. */
function runBlocks(settings, { report = {}, live = null, blocks = null, run = {} } = {}) {
  writeFileSync(join(WORKSPACE, "items.json"), JSON.stringify(ITEMS), "utf8");
  const recipe = {
    blocks: [
      { id: "src", type: "workspace_file", settings: { path: "items.json" } },
      ...(blocks ?? [{ id: "m1", type: "layered_map", settings }]),
    ],
  };
  return runRecipe(null, {
    testSeams: true,
    workspaceDirFor: () => WORKSPACE,
    boundaryDirFor: () => BOUNDARIES,
    svgToPng: async () => ({ ok: true, png: fakePng() }),
  }, {
    report: {
      id: "rpt-0000000000000000",
      title: "Listings",
      project_id: 7,
      delivery_mode: "email_full",
      comment_tier_default: "c",
      ...report,
    },
    recipe,
    run: { id: "rrn-0000000000000000", trigger: "manual", startedAt: T0, createdAt: T0, ...run },
    live,
  });
}

/** The one `layered_map` section of a run. */
function sectionOf(out) {
  const section = out.sections.find((entry) => entry.type === "layered_map");
  assert.ok(section, "the run drew a layered_map section");
  return section;
}

/** The drawing's own text (the SVG asset). */
function svgOf(out) {
  const section = sectionOf(out);
  const asset = (section.assets ?? []).find((entry) => entry.path.endsWith(".svg"));
  assert.ok(asset, "the section carries an SVG asset");
  return Buffer.from(asset.base64, "base64").toString("utf8");
}

/** The layer indexes a drawing paints (`data-layer` is the layer's position in the settings). */
function drawnLayers(svg) {
  return [...svg.matchAll(/<g class="lm-layer" data-layer="([^"]*)">/g)].map((match) => match[1]);
}

/* ---------------------------------------------------------------- drawn: the owner's own case */

test("a private layer is drawn for email_full at tier c, and the run is marked privateLayers", async () => {
  const out = await runBlocks(SETTINGS);
  assert.deepEqual(out.sourceErrors, []);
  assert.deepEqual(out.warnings, [], "nothing was refused");
  assert.equal(out.privateLayers, true, "the block's answer marks the run");
  const svg = svgOf(out);
  assert.deepEqual(drawnLayers(svg).sort(), ["0", "1"], "both the flood layer and the subdivisions layer");
  assert.ok(svg.includes("<title>Subdivisions</title>"), "the private layer's own label is on it");
  const section = sectionOf(out);
  assert.match(section.markdown, /outline: Subdivisions/, "the key names it like any other layer");
  // The flag is not in the document either.
  const doc = assembleDocument({ report: {}, run: {}, items: out.items, sections: out.sections });
  assert.ok(!JSON.stringify(doc).includes("privateLayers"));
  assert.ok(!JSON.stringify(section).includes("privateLayers"));
});

test("a private layer is drawn where nothing is ever mailed, and where the tier is the dashboard's", async () => {
  for (const [report, live] of [
    [{ delivery_mode: "email_link", comment_tier_default: "c" }, null],
    [{ delivery_mode: "both", comment_tier_default: "c" }, null],
    [{ delivery_mode: "email_full" }, { deliveryMode: "email_full", commentTierDefault: "c" }],
    [{ delivery_mode: "crow_only" }, null],
    [{ delivery_mode: "dashboard" }, null],
  ]) {
    const out = await runBlocks(SETTINGS, { report, live });
    assert.deepEqual(out.warnings, [], `${JSON.stringify(report)} / ${JSON.stringify(live)}`);
    assert.equal(out.privateLayers, true, "it was drawn, so the run says so");
    assert.deepEqual(drawnLayers(svgOf(out)).sort(), ["0", "1"]);
  }
});

/* --------------------------------------------------------------------- refused: a public link */

test("a private layer is refused for every rule that can mint a public link, and the rest is drawn", async () => {
  for (const [report, live] of [
    [{ delivery_mode: "email_link", comment_tier_default: "a" }, null],
    [{ delivery_mode: "both", comment_tier_default: "b" }, null],
    [{ delivery_mode: "email_full", comment_tier_default: "a" }, null],
    [{ delivery_mode: "email_full" }, { deliveryMode: "email_link", commentTierDefault: "b" }],
    // The live set is what the judgement is made with when the run has one, never the row.
    [{ delivery_mode: "email_full", comment_tier_default: "c" }, { deliveryMode: "email_full", commentTierDefault: "a" }],
  ]) {
    const out = await runBlocks(SETTINGS, { report, live });
    const label = `${JSON.stringify(report)} / ${JSON.stringify(live)}`;
    assert.deepEqual(out.warnings, [{ source: "m1", message: "private_layer_refused" }], label);
    assert.equal(out.privateLayers, false, `${label}: nothing private was drawn`);
    const svg = svgOf(out);
    assert.deepEqual(drawnLayers(svg), ["0"], `${label}: the flood layer is still drawn`);
    assert.ok(!svg.includes("Subdivisions"), `${label}: the private layer is not drawn`);
    assert.ok(!svg.includes("subdivision-1"), `${label}: not even its feature`);
    assert.ok(svg.includes("<title>Flood zone</title>"), `${label}: the rest of the map is intact`);
    assert.doesNotMatch(sectionOf(out).markdown, /Subdivisions/, `${label}: and not in the key`);
  }
});

test("an unknown delivery rule refuses the private layer too (fail closed)", async () => {
  for (const report of [
    { delivery_mode: "", comment_tier_default: "c" },
    { delivery_mode: "weekly", comment_tier_default: "c" },
    { delivery_mode: "email_full", comment_tier_default: "" },
    { delivery_mode: "email_full", comment_tier_default: "d" },
    { delivery_mode: null, comment_tier_default: "c" },
  ]) {
    const out = await runBlocks(SETTINGS, { report });
    assert.deepEqual(out.warnings, [{ source: "m1", message: "private_layer_refused" }], JSON.stringify(report));
    assert.equal(out.privateLayers, false);
    assert.deepEqual(drawnLayers(svgOf(out)), ["0"]);
  }
});

test("a private layer only, refused, leaves the code word and no layer at all", async () => {
  const onlyPrivate = {
    title: "Search area",
    layers: [{ boundarySet: "subdivisions", style: "outline", label: "Subdivisions" }],
    points: { latField: "lat", lonField: "lon" },
  };
  const out = await runBlocks(onlyPrivate, { report: { delivery_mode: "email_link", comment_tier_default: "a" } });
  assert.deepEqual(out.warnings, [{ source: "m1", message: "private_layer_refused" }]);
  const svg = svgOf(out);
  assert.deepEqual(drawnLayers(svg), [], "no layer was drawn");
  assert.doesNotMatch(sectionOf(out).markdown, /Subdivisions/);
  assert.equal(out.privateLayers, false, "a picture that could not be drawn promises nothing");
});

/* --------------------------------------------------------------------------- a grouped map */

test("a grouped map's own frame set is judged by the same rule", async () => {
  const grouped = {
    title: "Search area",
    layers: [{ boundarySet: "flood", style: "hatch", label: "Flood zone" }],
    points: { latField: "lat", lonField: "lon" },
    groupBy: { field: "zip", frameSet: "zips", frameKey: "region_id" },
  };
  // With the ZIP frames private, no group can be framed on a run that could mint a public link.
  writeSet("zips", [
    feature("70001", square(10.02, 10.02, 0.02)),
    feature("70002", square(10.06, 10.06, 0.02)),
  ], { audience: "private" });
  try {
    const refused = await runBlocks(grouped, { report: { delivery_mode: "email_link", comment_tier_default: "b" } });
    assert.deepEqual(refused.warnings, [{ source: "m1", message: "private_layer_refused" }]);
    assert.match(sectionOf(refused).markdown, /could not be drawn/i, "no group could be framed");
    assert.equal(refused.privateLayers, false);

    const out = await runBlocks(grouped, { report: { delivery_mode: "dashboard" } });
    assert.ok(!out.warnings.some((note) => note.message === "private_layer_refused"), JSON.stringify(out.warnings));
    assert.equal(out.privateLayers, true, "the private frame set WAS drawn");
  } finally {
    writeSet("zips", [
      feature("70001", square(10.02, 10.02, 0.02)),
      feature("70002", square(10.06, 10.06, 0.02)),
    ]);
  }
});

/* ------------------------------------------------------------------- an ordinary run is unchanged */

test("a run with no private layer never carries the flag", async () => {
  const ordinary = {
    ...SETTINGS,
    layers: [{ boundarySet: "flood", style: "hatch", label: "Flood zone" }],
  };
  const out = await runBlocks(ordinary);
  assert.deepEqual(out.warnings, []);
  assert.equal(out.privateLayers, false);
});

/* -------------------------------------------------- the sets the run read, for its mail seal */

test("the run's answer names every set its map READ, which is what the seal carries", async () => {
  // Both layers were read and drawn, so both are named (the private one included: what a run DREW is what a
  // later reader judges, `reports/mail-seal.js` `boundarySets`).
  const drawn = await runBlocks(SETTINGS);
  assert.deepEqual(drawn.boundarySets, ["flood", "subdivisions"]);

  // A layer this run may not draw is never read, so it is never named: the run did not draw it.
  const refused = await runBlocks(SETTINGS, { report: { delivery_mode: "email_link", comment_tier_default: "a" } });
  assert.equal(refused.privateLayers, false);
  assert.deepEqual(refused.boundarySets, ["flood"]);

  // A map that names no boundary set at all names none: the seal writes no key for it.
  const noSets = await runBlocks({ title: "Pins only", points: SETTINGS.points, frame: "points" });
  assert.deepEqual(noSets.boundarySets, []);
});