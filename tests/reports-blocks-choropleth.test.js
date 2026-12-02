// The `choropleth` present block: the run's items joined onto the owner's own boundary set, drawn as one
// static SVG with a readable value list under it.
//
// Harness: every case runs through the REAL executor (`runRecipe`), fed by the real `workspace_file` source
// block over a CSV in a temp workspace, with the boundary folder handed over by the `boundaryDirFor` test
// seam — so the block travels the same path a run's blocks travel. The 3-region fixture under
// `tests/fixtures/boundaries/` is copied into a temp boundaries folder; a few cases write their own set
// there (hostile labels, a big set, 61 regions) instead of touching the fixture.
//
// What this file pins, in the order the tests appear:
//   - the golden SVG for the 3-region fixture, and the value list that is the map's text form;
//   - never colour alone: the five stops are one hue and strictly darkening (each step ≥ 0.08 of relative
//     luminance), the colour key inside the image prints each band's numbers beside its swatch, low at the
//     top, and every region with a value carries a `<title>` with its label and value;
//   - the image's own accessible name and alt text are the set's title (owner data), and a written value
//     keeps its own digits (at most two decimals at or above 1, so a large figure is never rounded to 123000;
//     three significant digits below it) with a band's edges joined by a spaced en dash;
//   - the neutral region is told apart by a DASHED OUTLINE as well as by its fill, and its `<title>` is its
//     label alone;
//   - nothing in the drawing can point anywhere: no script, href, url(, image, entity, event attribute or
//     font/CSS import;
//   - the join's leftovers are counted, never dropped quietly, and the block cannot fail a run;
//   - an unapproved block of a gated preview reads NOTHING;
//   - the 700 KB asset budget is honoured, and the value list names EVERY drawn region that has a value (120
//     of 120, 61 of 61, the lowest below the drawn-label threshold), the copy table is exactly the seven
//     approved strings.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "reports-choropleth-"));
process.env.CROW_DATA_DIR = join(root, "master");
process.env.CROW_HOME = join(root, "home");
delete process.env.CROW_DB_PATH;
process.env.CROW_TASKS_DB_PATH = join(root, "master", "tasks.db");
mkdirSync(process.env.CROW_HOME, { recursive: true });
const REPO = new URL("..", import.meta.url).pathname;
const FIXTURES = new URL("./fixtures/boundaries/", import.meta.url).pathname;
const WORKSPACE = join(root, "workspace");
const BOUNDARIES = join(root, "boundaries");

const { createDbClient } = await import("../servers/db.js");
const { runRecipe } = await import("../servers/gateway/reports/blocks/run-recipe.js");
const { validateRecipe, BLOCKS, blockRegistry } = await import("../servers/gateway/reports/blocks/index.js");
const { SPEC_SECTION_TYPES, assembleDocument } = await import("../servers/gateway/reports/document.js");
const {
  CHOROPLETH_COPY, CHOROPLETH_NEUTRAL, CHOROPLETH_STOPS, MAX_REGIONS, MAX_SVG_BYTES,
  bandsFor, choroplethBlock,
} = await import("../servers/gateway/reports/blocks/present/choropleth.js");

const T0 = 1_700_000_000_000;
const SET_ID = "choropleth-3";
const GOLDEN = join(FIXTURES, "choropleth-3-regions.svg");

const open = [];

before(() => {
  mkdirSync(WORKSPACE, { recursive: true });
  mkdirSync(BOUNDARIES, { recursive: true });
  for (const name of [`${SET_ID}.geojson`, `${SET_ID}.provenance.json`]) {
    copyFileSync(join(FIXTURES, name), join(BOUNDARIES, name));
  }
  mkdirSync(join(root, "master"), { recursive: true });
  execFileSync(process.execPath, ["scripts/init-db.js"], {
    env: { ...process.env, CROW_DATA_DIR: join(root, "master") },
    stdio: "pipe",
    cwd: REPO,
  });
});

after(() => {
  for (const db of open) { try { db.close(); } catch { /* closed */ } }
  rmSync(root, { recursive: true, force: true });
});

let n = 0;

/** A fresh copy of the scratch crow.db, for the one case that needs a real report row. */
async function freshDb() {
  const dir = join(root, "t" + (++n));
  mkdirSync(dir);
  const crow = join(dir, "crow.db");
  copyFileSync(join(root, "master", "crow.db"), crow);
  const db = createDbClient(crow);
  open.push(db);
  return db;
}

/** The settings the golden map is drawn with: three bands over three regions. */
const GOLDEN_SETTINGS = Object.freeze({
  boundarySet: SET_ID, joinKey: "region_id", valueField: "students", bins: 3,
});

/**
 * Run one recipe through the executor: the real `workspace_file` source (the CSV named by `path`), then the
 * blocks under test. `boundaryDir` is the folder the `boundaryDirFor` seam answers.
 */
function runBlocks(blocks, {
  report = {}, live = null, deps = {}, path = "values.csv", boundaryDir = BOUNDARIES, run = {}, db = null,
} = {}) {
  const recipe = { blocks: [{ id: "src", type: "workspace_file", settings: { path } }, ...blocks] };
  return runRecipe(db, {
    testSeams: true,
    workspaceDirFor: () => WORKSPACE,
    boundaryDirFor: () => boundaryDir,
    ...deps,
  }, {
    report: { id: "rpt-0000000000000000", title: "Districts", project_id: 7, ...report },
    recipe,
    run: { id: "rrn-0000000000000000", trigger: "manual", startedAt: T0, createdAt: T0, ...run },
    live,
  });
}

/** Write a CSV of `key,value` rows for the given pairs. */
function writeValues(name, pairs) {
  const lines = ["region_id,students", ...pairs.map(([key, value]) => `${key},${value}`)];
  writeFileSync(join(WORKSPACE, name), `${lines.join("\n")}\n`, "utf8");
  return name;
}

/** One block's section, and its one SVG as text. */
function sectionOf(out, type = "choropleth") {
  const section = out.sections.find((entry) => entry.type === type);
  assert.ok(section, `the run drew a ${type} section`);
  return section;
}

function svgOf(section) {
  assert.equal(section.assets.length, 1, "one SVG asset");
  assert.equal(section.assets[0].contentType, "image/svg+xml");
  return Buffer.from(section.assets[0].base64, "base64").toString("utf8");
}

/** Write one boundary set (receipt + collection) into its own folder, under the given id. */
function writeSet(id, receipt, collection) {
  const dir = mkdtempSync(join(root, "set-"));
  writeFileSync(join(dir, `${id}.provenance.json`), JSON.stringify(receipt), "utf8");
  writeFileSync(join(dir, `${id}.geojson`), JSON.stringify(collection), "utf8");
  return dir;
}

/** A square ring around a centre, for the generated sets. */
function square(cx, cy, half = 0.4) {
  return [
    [cx - half, cy - half], [cx + half, cy - half], [cx + half, cy + half],
    [cx - half, cy + half], [cx - half, cy - half],
  ];
}

/** A closed ring with `count` points around a centre, for the big set. */
function circle(cx, cy, count, radius = 0.4) {
  const ring = [];
  for (let index = 0; index < count; index += 1) {
    const angle = (index / count) * Math.PI * 2;
    ring.push([
      Math.round((cx + radius * Math.cos(angle)) * 1e6) / 1e6,
      Math.round((cy + radius * Math.sin(angle)) * 1e6) / 1e6,
    ]);
  }
  ring.push(ring[0].slice());
  return ring;
}

/** A receipt for a generated set. */
function receiptFor(id, features, joinKey = "region_id") {
  return {
    id,
    title: "Generated districts",
    source: "Generated for a test",
    licence: "unverified",
    retrieved: "2026-02-07",
    joinKey,
    features,
  };
}

/** Every (swatch, number) pair of the colour key, in the drawing's own order. */
function keyRows(svg) {
  const rows = [];
  const pattern = /<rect x="\d+" y="(\d+)" width="18" height="10" fill="(#[0-9a-f]{6})"[^>]*\/><text[^>]*>([^<]*)<\/text>/g;
  for (const match of svg.matchAll(pattern)) {
    rows.push({ y: Number(match[1]), fill: match[2], text: match[3] });
  }
  return rows;
}

/** Every `<title>` the drawing carries, in order. */
function titles(svg) {
  return [...svg.matchAll(/<title>([^<]*)<\/title>/g)].map((match) => match[1]);
}

/** The relative luminance of a `#rrggbb` colour (WCAG's own formula). */
function luminance(hex) {
  const channels = [1, 3, 5].map((at) => {
    const value = parseInt(hex.slice(at, at + 2), 16) / 255;
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

/* ------------------------------------------------------------------ the golden map */

test("a 3-region fixture draws the golden SVG, and the value list is its text form", async () => {
  const path = writeValues("three.csv", [["001", 0], ["002", 1], ["003", 3]]);
  const out = await runBlocks([
    { id: "m1", type: "choropleth", settings: GOLDEN_SETTINGS },
  ], { path });
  assert.deepEqual(out.sourceErrors, []);
  assert.deepEqual(out.warnings, [], "nothing was left out of this join");

  const section = sectionOf(out);
  assert.equal(svgOf(section), readFileSync(GOLDEN, "utf8"), "the drawing is the checked-in golden SVG");
  // The value list is highest first, and the receipt is printed under it. The image's alt text is the set's
  // own title, not a bare count.
  assert.equal(section.markdown, [
    "![Sample districts](choropleth-m1.svg)",
    "",
    "- Region C: 3",
    "- Region B: 1",
    "- Region A: 0",
    "",
    "Sample districts",
    "Source: Example bureau, Districts layer (sample)",
    "Licence: unverified",
    "Retrieved: 2026-02-07",
  ].join("\n"));
  // The same section travels into the run's document, as one asset beside the markdown.
  const assembled = assembleDocument({ run: null, sections: out.sections, items: out.items });
  assert.deepEqual(assembled.source.assets.map((asset) => asset.path), ["choropleth-m1.svg"]);
  assert.ok(assembled.source.markdown.includes("- Region C: 3"));
});

/* ------------------------------------------------------------ never colour alone */

test("the five stops are one hue, strictly darker from low to high", () => {
  assert.equal(CHOROPLETH_STOPS.length, 5);
  const luminances = CHOROPLETH_STOPS.map(luminance);
  for (let index = 1; index < luminances.length; index += 1) {
    const step = luminances[index - 1] - luminances[index];
    assert.ok(step >= 0.08,
      `stop ${index} (${CHOROPLETH_STOPS[index]}) is darker than ${CHOROPLETH_STOPS[index - 1]} by only ${step.toFixed(3)}`);
  }
  // One hue: every stop is a blue, with its blue channel the largest (the order also reads in greyscale).
  for (const stop of CHOROPLETH_STOPS) {
    const [red, green, blue] = [1, 3, 5].map((at) => parseInt(stop.slice(at, at + 2), 16));
    assert.ok(blue > green && green > red, `${stop} is a blue, not a red/green pair`);
  }
});

test("the colour key is inside the image, numbers only, low band at the top", async () => {
  const out = await runBlocks([{ id: "m1", type: "choropleth", settings: GOLDEN_SETTINGS }], {
    path: writeValues("three.csv", [["001", 0], ["002", 1], ["003", 3]]),
  });
  const svg = svgOf(sectionOf(out));
  const rows = keyRows(svg);
  assert.equal(rows.length, 3, "one swatch per band");
  assert.deepEqual(rows.map((row) => row.text), ["0 – 1", "1 – 2", "2 – 3"], "every swatch carries its numbers");
  assert.ok(rows[0].y < rows[1].y && rows[1].y < rows[2].y, "the lowest band is at the top");
  // Light to dark down the key: the luminance order is the drawing's own.
  const keyLuminances = rows.map((row) => luminance(row.fill));
  assert.ok(keyLuminances[0] > keyLuminances[1] && keyLuminances[1] > keyLuminances[2]);
  // The key lies inside the viewBox: the panel's own corner is inside the picture.
  assert.match(svg, /<rect x="8" y="8" width="118" height="\d+" fill="#ffffff"/);
  assert.ok(!/font-family="[^"]*"[^>]*(href|url\()/i.test(svg), "the key names a font, it does not fetch one");
});

test("every region with a value carries its label and value in a title", async () => {
  const out = await runBlocks([{ id: "m1", type: "choropleth", settings: GOLDEN_SETTINGS }], {
    path: writeValues("three.csv", [["001", 0], ["002", 1], ["003", 3]]),
  });
  const svg = svgOf(sectionOf(out));
  assert.equal(titles(svg)[0], "Sample districts",
    "the image's own title is the set's title, and it is the first child");
  assert.match(svg, /<svg [^>]*role="img" aria-label="Sample districts"><title>Sample districts<\/title>/,
    "the accessible name is the same owner data, not a fixed word");
  assert.deepEqual(titles(svg).slice(1).sort(), ["Region A: 0", "Region B: 1", "Region C: 3"]);
});

test("the value list names every value, highest first", async () => {
  const out = await runBlocks([{ id: "m1", type: "choropleth", settings: GOLDEN_SETTINGS }], {
    path: writeValues("three.csv", [["001", 0], ["002", 1], ["003", 3]]),
  });
  const bullets = sectionOf(out).markdown.split("\n").filter((line) => line.startsWith("- "));
  assert.deepEqual(bullets, ["- Region C: 3", "- Region B: 1", "- Region A: 0"]);
});

test("a region no row matched is told apart by a dashed outline, not only by its fill", async () => {
  const out = await runBlocks([{ id: "m1", type: "choropleth", settings: GOLDEN_SETTINGS }], {
    path: writeValues("two.csv", [["001", 0], ["002", 1]]),
  });
  const svg = svgOf(sectionOf(out));
  assert.ok(svg.includes(`stroke-dasharray="${CHOROPLETH_NEUTRAL.dasharray}"`), "the neutral region has a shape cue");
  assert.ok(svg.includes(`fill="${CHOROPLETH_NEUTRAL.fill}"`));
  assert.equal(svg.split("stroke-dasharray").length, 2, "only the neutral region is dashed");
  assert.ok(titles(svg).includes("Region C"), "its own label, with no value claimed for it");
  assert.ok(!titles(svg).some((title) => title.startsWith("Region C:")), "no value is invented for it");
  assert.ok(!sectionOf(out).markdown.includes("Region C"), "and it is not in the value list");
});

/* --------------------------------------------------------------- escaping, and no links */

test("a label's markup and a bare host are escaped in the drawing and in the list", async () => {
  const id = "hostile";
  const dir = writeSet(id, receiptFor(id, 1), {
    type: "FeatureCollection",
    features: [{
      type: "Feature",
      properties: { region_id: "001", name: "A & B <\"x\"> www.evil.example" },
      geometry: { type: "Polygon", coordinates: [square(0, 0)] },
    }],
  });
  const path = writeValues("hostile.csv", [["001", 7]]);
  const out = await runBlocks([
    { id: "m1", type: "choropleth", settings: { boundarySet: id, joinKey: "region_id", valueField: "students" } },
  ], { path, boundaryDir: dir });
  const section = sectionOf(out);
  const svg = svgOf(section);
  assert.ok(svg.includes("A &amp; B &lt;&quot;x&quot;&gt; www.evil.example: 7"),
    "the label is XML-escaped inside the title, and its bare host stays words");
  assert.ok(section.markdown.includes("- A &amp; B &lt;\"x\"&gt; www&#46;evil.example: 7"),
    "the value list escapes the label and breaks the bare host so it cannot autolink");
  assert.ok(!svg.includes("<\"x\">"), "no raw markup reaches the drawing");
});

test("the drawing carries no script, href, url(, image, entity or event attribute", async () => {
  const out = await runBlocks([{ id: "m1", type: "choropleth", settings: GOLDEN_SETTINGS }], {
    path: writeValues("three.csv", [["001", 0], ["002", 1], ["003", 3]]),
  });
  const svg = svgOf(sectionOf(out));
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  for (const banned of [
    "<script", "href", "xlink", "url(", "<image", "<!ENTITY", "@import", "<foreignObject", "<use",
  ]) {
    assert.ok(!svg.includes(banned), `the drawing carries no ${banned}`);
  }
  assert.ok(!/\son[a-z]+\s*=/i.test(svg), "no event handler attribute");
  assert.ok(!/<link|<style/i.test(svg), "no stylesheet of any kind");
});

/* ------------------------------------------------------------------- the join's leftovers */

test("unmatched keys and invalid values are counted and warned, never dropped quietly", async () => {
  const path = writeValues("messy.csv", [
    ["001", 3], ["999", 4], ["002", "n/a"], ["", 5],
  ]);
  const out = await runBlocks([{ id: "m1", type: "choropleth", settings: GOLDEN_SETTINGS }], { path });
  assert.deepEqual(out.sourceErrors, [], "a bad join is an advisory note, never a failed run");
  assert.deepEqual(out.warnings, [
    { source: "m1", message: "choropleth_keys_unmatched:2" },
    { source: "m1", message: "choropleth_values_invalid:1" },
  ]);
  const section = sectionOf(out);
  assert.ok(section.markdown.includes("3 items are not on the map: no region matches them, or they have no value."),
    "the document says what the join left out");
  assert.ok(section.markdown.includes("- Region A: 3"), "the row that did join is listed");
  const svg = svgOf(section);
  assert.equal(keyRows(svg).length, 1, "one value means one band, never one band per region the map did not see");
});

test("an unknown boundary set leaves an honest sentence and a code word", async () => {
  const out = await runBlocks([{
    id: "m1",
    type: "choropleth",
    settings: { boundarySet: "no-such-set", joinKey: "region_id", valueField: "students" },
  }], { path: writeValues("three.csv", [["001", 0]]) });
  assert.deepEqual(out.sourceErrors, [], "a missing set does not fail the run");
  assert.deepEqual(out.warnings, [{ source: "m1", message: "file_not_found" }]);
  const section = sectionOf(out);
  assert.equal(section.markdown, CHOROPLETH_COPY.en.map_not_drawn);
  assert.deepEqual(section.assets, undefined, "nothing was drawn");
});

test("a project with no boundary folder says the set is not available", async () => {
  const out = await runBlocks([{ id: "m1", type: "choropleth", settings: GOLDEN_SETTINGS }], {
    path: writeValues("three.csv", [["001", 0]]),
    boundaryDir: null,
  });
  assert.deepEqual(out.warnings, [{ source: "m1", message: "workspace_not_available" }]);
  assert.equal(sectionOf(out).markdown, CHOROPLETH_COPY.en.map_not_drawn);
});

test("a recipe may not join on a property the set's receipt does not name", async () => {
  const out = await runBlocks([{
    id: "m1",
    type: "choropleth",
    settings: { boundarySet: SET_ID, joinKey: "county", valueField: "students" },
  }], { path: writeValues("three.csv", [["001", 0]]) });
  assert.deepEqual(out.warnings, [{ source: "m1", message: "boundary_set_mismatch" }]);
  assert.equal(sectionOf(out).markdown, CHOROPLETH_COPY.en.map_not_drawn);
});

test("a corrupted set is a code word, and the section is still honest", async () => {
  const id = "broken";
  const dir = mkdtempSync(join(root, "set-"));
  writeFileSync(join(dir, `${id}.provenance.json`), JSON.stringify({ ...receiptFor(id, 4), features: 4 }), "utf8");
  copyFileSync(join(FIXTURES, `${SET_ID}.geojson`), join(dir, `${id}.geojson`));
  const out = await runBlocks([{
    id: "m1",
    type: "choropleth",
    settings: { boundarySet: id, joinKey: "region_id", valueField: "students" },
  }], { path: writeValues("three.csv", [["001", 0]]), boundaryDir: dir });
  assert.deepEqual(out.warnings, [{ source: "m1", message: "boundary_set_mismatch" }]);
  assert.equal(sectionOf(out).markdown, CHOROPLETH_COPY.en.map_not_drawn);
});

/* -------------------------------------------------------------------- the settings */

test("validate answers field tokens, and an unknown key answers its own name", () => {
  assert.deepEqual(choroplethBlock.validate(GOLDEN_SETTINGS), []);
  assert.deepEqual(choroplethBlock.validate({
    boundarySet: SET_ID, joinKey: "region_id", valueField: "students", labelField: "name",
    bins: 2, valueSuffix: "%",
  }), []);
  const bad = choroplethBlock.validate({
    boundarySet: "https://example.com/x.geojson",
    joinKey: "",
    valueField: 7,
    labelField: 3,
    bins: 9,
    valueSuffix: "x".repeat(21),
    colour: "red",
  });
  assert.deepEqual(bad.sort(), ["bins", "boundarySet", "colour", "joinKey", "labelField", "valueField", "valueSuffix"]);
  assert.deepEqual(choroplethBlock.validate(null), ["settings"]);
  // The registry counts the block as a present block that reads something the owner approved.
  assert.equal(choroplethBlock.kind, "present");
  assert.equal(choroplethBlock.sourceBearing, true);
  assert.equal(BLOCKS.choropleth, choroplethBlock);
  assert.equal(blockRegistry.choropleth.sourceBearing, true);
  assert.ok(!SPEC_SECTION_TYPES.includes("choropleth"), "a map costs none of the document's twelve charts");
  assert.deepEqual(validateRecipe({
    blocks: [{ id: "m1", type: "choropleth", settings: { ...GOLDEN_SETTINGS, boundarySet: "../x" } }],
  }), ["blocks[0].boundarySet"]);
});

test("an unreadable setting at run time is bad_settings, before any file is read", async () => {
  const out = await runBlocks([{
    id: "m1",
    type: "choropleth",
    settings: { boundarySet: SET_ID, joinKey: "region_id", valueField: "students", bins: 9 },
  }], { path: writeValues("three.csv", [["001", 0]]), boundaryDir: join(root, "does-not-exist") });
  assert.deepEqual(out.warnings, [{ source: "m1", message: "bad_settings" }]);
});

/* ------------------------------------------------------------------ an unapproved block */

test("an unapproved block of a gated preview reads nothing, draws nothing and warns nothing", async () => {
  const path = writeValues("three.csv", [["001", 0], ["002", 1], ["003", 3]]);
  // The same run twice: the boundary folder is missing, so ANY read would be visible as a warning.
  const missing = join(root, "does-not-exist");

  const read = await runBlocks([{ id: "m1", type: "choropleth", settings: GOLDEN_SETTINGS }], {
    path, boundaryDir: missing,
  });
  assert.deepEqual(read.warnings, [{ source: "m1", message: "file_not_found" }],
    "without the flag the block really does try to read the set");

  const db = await freshDb();
  const gated = await runBlocks([{ id: "m1", type: "choropleth", settings: GOLDEN_SETTINGS }], {
    path, boundaryDir: missing, db, run: { trigger: "preview" }, report: { recipe_rev: 1 },
  });
  assert.ok(gated.warnings.every((warning) => warning.source !== "m1"),
    "a gated preview of an unapproved block warns nothing at all");
  assert.ok(!gated.sections.some((section) => section.type === "choropleth"),
    "and it adds no section: the owner has not approved what it would read");

  // The block's own contract, called directly: it hands its input back untouched.
  assert.deepEqual(
    choroplethBlock.run({ block: { settings: GOLDEN_SETTINGS }, blockUnapproved: true, boundaryDir: missing, blockId: "m1" },
      { items: [{ region_id: "001" }], sections: [] }),
    { items: [{ region_id: "001" }], sections: [] },
  );
});

/* ---------------------------------------------------------------------- the byte budget */

test("a very large set still fits the 700 KB budget and says how many regions it shows", async () => {
  const id = "big";
  const features = [];
  const rows = [];
  for (let index = 0; index < 300; index += 1) {
    const key = `r${String(index).padStart(3, "0")}`;
    const cx = (index % 20) + 0.5;
    const cy = Math.floor(index / 20) + 0.5;
    features.push({
      type: "Feature",
      properties: { region_id: key, name: `Region ${key}` },
      geometry: { type: "Polygon", coordinates: [circle(cx, cy, 500)] },
    });
    rows.push([key, index]);
  }
  const dir = writeSet(id, receiptFor(id, features.length), { type: "FeatureCollection", features });
  writeFileSync(join(WORKSPACE, "big.csv"),
    `region_id,students\n${rows.map(([key, value]) => `${key},${value}`).join("\n")}\n`, "utf8");

  const out = await runBlocks([{ id: "m1", type: "choropleth", settings: { boundarySet: id, joinKey: "region_id", valueField: "students" } }], {
    path: "big.csv", boundaryDir: dir,
  });
  const section = sectionOf(out);
  const bytes = Buffer.byteLength(svgOf(section), "utf8");
  assert.ok(bytes <= MAX_SVG_BYTES, `the asset is ${bytes} bytes, under the ${MAX_SVG_BYTES} budget`);
  assert.ok(bytes > 0);
  assert.equal(MAX_REGIONS, 400);
  // Whatever it had to leave out, it never leaves it out quietly.
  const dropped = out.warnings.find((warning) => warning.message.startsWith("choropleth_regions_dropped:"));
  if (dropped) {
    assert.match(section.markdown, /The map shows \d+ of 300 regions\./);
  } else {
    const bullets = section.markdown.split("\n").filter((line) => line.startsWith("- "));
    assert.equal(bullets.length, 300, "all 300 regions were drawn, and every one of them is listed");
  }
});

test("the value list names every drawn region with a value, all 61 of them", async () => {
  const id = "many";
  const features = [];
  const rows = [];
  for (let index = 0; index < 61; index += 1) {
    const key = `r${String(index).padStart(3, "0")}`;
    features.push({
      type: "Feature",
      properties: { region_id: key, name: `Region ${key}` },
      geometry: { type: "Polygon", coordinates: [square((index % 10) + 0.5, Math.floor(index / 10) + 0.5, 0.4)] },
    });
    rows.push([key, index]);
  }
  const dir = writeSet(id, receiptFor(id, features.length), { type: "FeatureCollection", features });
  writeFileSync(join(WORKSPACE, "many.csv"),
    `region_id,students\n${rows.map(([key, value]) => `${key},${value}`).join("\n")}\n`, "utf8");

  const out = await runBlocks([{ id: "m1", type: "choropleth", settings: { boundarySet: id, joinKey: "region_id", valueField: "students" } }], {
    path: "many.csv", boundaryDir: dir,
  });
  const markdown = sectionOf(out).markdown;
  const bullets = markdown.split("\n").filter((line) => line.startsWith("- "));
  assert.equal(bullets.length, 61, "every value is listed, highest first: the list is not cut at 60");
  assert.equal(bullets[0], "- Region r060: 60");
  assert.equal(bullets[60], "- Region r000: 0", "the lowest region is listed too");
  assert.ok(!markdown.includes("Showing the"), "no cut is claimed when nothing was cut");
  assert.ok(!markdown.includes("The map shows"), "and the drawing kept all 61 regions");
  assert.deepEqual(out.warnings, [], "nothing was left out, so there is no code word");
});

test("120 valued regions are all in the value list, below the drawn-label threshold", async () => {
  const id = "many-values";
  const features = [];
  const rows = [];
  for (let index = 0; index < 120; index += 1) {
    const key = `r${String(index).padStart(3, "0")}`;
    features.push({
      type: "Feature",
      properties: { region_id: key, name: `Region ${key}` },
      geometry: { type: "Polygon", coordinates: [square((index % 12) + 0.5, Math.floor(index / 12) + 0.5, 0.4)] },
    });
    rows.push([key, index]);
  }
  const dir = writeSet(id, receiptFor(id, features.length), { type: "FeatureCollection", features });
  writeFileSync(join(WORKSPACE, "hundred.csv"),
    `region_id,students\n${rows.map(([key, value]) => `${key},${value}`).join("\n")}\n`, "utf8");

  const out = await runBlocks([{ id: "m1", type: "choropleth", settings: { boundarySet: id, joinKey: "region_id", valueField: "students" } }], {
    path: "hundred.csv", boundaryDir: dir,
  });
  const section = sectionOf(out);
  const bullets = section.markdown.split("\n").filter((line) => line.startsWith("- "));
  assert.equal(bullets.length, 120, "every one of the 120 values is in the list");
  assert.equal(new Set(bullets).size, 120, "and each of them once");
  assert.ok(bullets.includes("- Region r000: 0"), "the lowest value is listed");
  assert.ok(bullets.includes("- Region r119: 119"), "and the highest");
  assert.ok(!section.markdown.includes("Showing the"), "nothing was cut, so nothing is claimed to be");
  // 120 is over the drawn-label threshold, so the list is the only place these numbers are readable.
  assert.ok(!svgOf(section).includes('font-size="11"'), "no region label is drawn on a map this size");
  assert.equal(titles(svgOf(section)).length, 121, "the image's own title plus one title per region");
});

/* ------------------------------------------------------------------- written numbers */

test("a band joins its two edges with a spaced en dash, so a negative range cannot read as one number", async () => {
  const out = await runBlocks([{ id: "m1", type: "choropleth", settings: { ...GOLDEN_SETTINGS, bins: 2 } }], {
    path: writeValues("negative.csv", [["001", -5], ["002", -3], ["003", -1]]),
  });
  const rows = keyRows(svgOf(sectionOf(out)));
  assert.deepEqual(rows.map((row) => row.text), ["-5 – -3", "-3 – -1"],
    "both band edges are printed, joined by an en dash with a space on each side");
});

test("a written value keeps its own digits, so 123456.7 is never rounded to 123000", async () => {
  const id = "numbers";
  const values = [
    ["n1", 0.004], ["n2", 123456.7], ["n3", 1e308], ["n4", -0.5],
    ["n5", 12.345], ["n6", 5], ["n7", 0.012345], ["n8", 0],
  ];
  const features = values.map(([key], index) => ({
    type: "Feature",
    properties: { region_id: key, name: `Region ${key}` },
    geometry: { type: "Polygon", coordinates: [square((index % 2) + 0.5, Math.floor(index / 2) + 0.5, 0.4)] },
  }));
  const dir = writeSet(id, receiptFor(id, features.length), { type: "FeatureCollection", features });
  writeFileSync(join(WORKSPACE, "numbers.csv"),
    `region_id,students\n${values.map(([key, value]) => `${key},${value}`).join("\n")}\n`, "utf8");

  const out = await runBlocks([{ id: "m1", type: "choropleth", settings: { boundarySet: id, joinKey: "region_id", valueField: "students" } }], {
    path: "numbers.csv", boundaryDir: dir,
  });
  const section = sectionOf(out);
  const bullets = section.markdown.split("\n").filter((line) => line.startsWith("- "));
  assert.deepEqual(bullets, [
    "- Region n3: 1e+308",
    "- Region n2: 123456.7",
    "- Region n5: 12.35",
    "- Region n6: 5",
    "- Region n7: 0.0123",
    "- Region n1: 0.004",
    "- Region n8: 0",
    "- Region n4: -0.5",
  ], "at or above 1 at most two decimals with trailing zeros dropped (123456.7 keeps its digits), below 1 three significant digits, zero is 0 and the sign is kept");
  const drawn = titles(svgOf(section));
  assert.ok(drawn.includes("Region n1: 0.004"), "the hover title carries the same text");
  assert.ok(drawn.includes("Region n2: 123456.7"));
  assert.ok(drawn.includes("Region n3: 1e+308"));
  assert.ok(!bullets.some((line) => line.includes(",")), "no thousands separator is written");
});

/* ------------------------------------------------------------------------ the copy table */

test("the copy table is exactly the seven approved strings, in both languages", () => {
  const expected = {
    en: {
      map_not_drawn: "This map could not be drawn: the boundary set it names is not available in this project. Add the set to this project, or choose another one in the map's settings.",
      items_not_shown: "{n} items are not on the map: no region matches them, or they have no value.",
      list_truncated: "Showing the {shown} highest of {total} regions.",
      regions_not_drawn: "The map shows {shown} of {total} regions.",
      sourceLine: "Source: {source}",
      licenceLine: "Licence: {licence}",
      retrievedLine: "Retrieved: {date}",
    },
    es: {
      map_not_drawn: "No se pudo dibujar este mapa: el conjunto de límites que indica no está disponible en este proyecto. Añade el conjunto a este proyecto o elige otro en los ajustes del mapa.",
      items_not_shown: "{n} elementos no están en el mapa: ninguna región coincide con ellos o no tienen valor.",
      list_truncated: "Se muestran las {shown} regiones con los valores más altos de {total}.",
      regions_not_drawn: "El mapa muestra {shown} de {total} regiones.",
      sourceLine: "Fuente: {source}",
      licenceLine: "Licencia: {licence}",
      retrievedLine: "Obtenido: {date}",
    },
  };
  assert.deepEqual(Object.keys(CHOROPLETH_COPY).sort(), ["en", "es"]);
  assert.deepEqual(CHOROPLETH_COPY.en, expected.en);
  assert.deepEqual(CHOROPLETH_COPY.es, expected.es);
  assert.deepEqual(Object.keys(CHOROPLETH_COPY.en).sort(), Object.keys(CHOROPLETH_COPY.es).sort(),
    "the two columns carry the same keys");
  assert.equal(Object.keys(CHOROPLETH_COPY.en).length, 7, "four sentences and three labels, no more");
});

test("bands are equal intervals over the values, and one value is one band", () => {
  const five = bandsFor([0, 10], 5);
  assert.equal(five.length, 2, "two values cannot make five bands");
  assert.deepEqual(five.map((band) => [band.lo, band.hi]), [[0, 5], [5, 10]]);
  assert.equal(five[1].hi, 10, "the last band owns the maximum");
  const equal = bandsFor([1, 2, 3, 4, 5], 5);
  assert.equal(equal.length, 5);
  assert.equal(equal[0].lo, 1);
  assert.equal(equal.at(-1).hi, 5, "the last band owns the maximum");
  for (const band of equal) assert.ok(Math.abs((band.hi - band.lo) - 0.8) < 1e-9, "equal intervals");
  const single = bandsFor([7, 7, 7], 5);
  assert.equal(single.length, 1, "min equals max is one band");
  assert.deepEqual([single[0].lo, single[0].hi], [7, 7]);
  assert.deepEqual(bandsFor([], 5), []);
});