// Lines in a boundary set (layered map, phase 3a): the STORE half. A road layer is a layer of lines, so a
// set may now carry `LineString`/`MultiLineString` features as well as `Polygon`/`MultiPolygon` ones.
//
// What this file pins:
//   - a LineString set and a MultiLineString set both LOAD, and a set may mix lines with polygons (a
//     subdivision layer and a road layer are separate sets, but nothing forbids one file carrying both);
//   - a line is an OPEN path: at least two positions, every one a finite lon/lat in range, so a 1-point
//     line, an empty MultiLineString and an out-of-range position are all `bad_shape`;
//   - lines count toward the same caps as polygons do: every position toward the 200,000-vertex cap, and
//     each line as ONE ring toward the 20,000-ring cap, so a set of lines can dodge neither bound;
//   - simplification runs a line through the same Ramer-Douglas-Peucker pass as an OPEN path: both
//     endpoints survive and a line never drops below two positions (at draw time a line is kept whole
//     rather than shortened; the CLI's write path refuses, exactly as a ring that would be emptied does);
//   - `geometryPointCount` counts a line's positions;
//   - a polygon set is untouched: rings still simplify, still close, and still refuse to be emptied.
//
// The sets here are SYNTHETIC segments written into a temp folder; no real road data is in this file.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "boundary-sets-lines-"));
process.env.CROW_DATA_DIR = join(root, "data");
process.env.CROW_HOME = join(root, "home");
delete process.env.CROW_DB_PATH;
mkdirSync(process.env.CROW_DATA_DIR, { recursive: true });
mkdirSync(process.env.CROW_HOME, { recursive: true });

const {
  MAX_BOUNDARY_RINGS, MAX_BOUNDARY_VERTICES, geometryPointCount, loadBoundarySet, parseGeoJson,
  simplifyCollection, simplifyGeometry,
} = await import("../servers/shared/boundary-sets.js");

const ID = "roads-1";

after(() => {
  rmSync(root, { recursive: true, force: true });
});

/** The receipt a synthetic line set is added with: every required field, pointed at `road_id`. */
function receipt(features) {
  return {
    id: ID,
    title: "Sample roads",
    source: "Example bureau, Roads layer (sample)",
    licence: "unverified",
    retrieved: "2026-02-07",
    joinKey: "road_id",
    features,
  };
}

/** One feature with a unique join key. */
function feature(key, geometry, properties = {}) {
  return { type: "Feature", properties: { road_id: key, ...properties }, geometry };
}

/** A LineString of `count` positions along a slightly wavy line: dense enough that simplification can act. */
function wavyLine(count, offset = 0) {
  const positions = [];
  for (let index = 0; index < count; index += 1) {
    positions.push([10 + offset + index * 0.01, 10 + Math.sin(index) * 0.0005]);
  }
  return positions;
}

/** Write one set (receipt + collection) into a fresh folder. */
function writeSet(collection, receiptOverride = null) {
  const dir = mkdtempSync(join(root, "bound-"));
  mkdirSync(dir, { recursive: true });
  const count = Array.isArray(collection.features) ? collection.features.length : 1;
  writeFileSync(join(dir, `${ID}.provenance.json`), JSON.stringify(receiptOverride || receipt(count)), "utf8");
  writeFileSync(join(dir, `${ID}.geojson`), JSON.stringify(collection), "utf8");
  return dir;
}

/** The code word a refusal carries; the message is the code, so no filesystem text can leak. */
function codeOf(fn) {
  try {
    fn();
  } catch (err) {
    assert.equal(err.message, err.code, "a refusal's message is its own code word, never an OS message");
    return err.code;
  }
  return null;
}

/* ------------------------------------------------------------------------------- lines load */

test("a LineString set loads, its lines kept as open paths", () => {
  const dir = writeSet({
    type: "FeatureCollection",
    features: [
      feature("main-1", { type: "LineString", coordinates: [[10, 10], [10.01, 10.01], [10.02, 10.01]] }),
      feature("main-2", { type: "LineString", coordinates: [[10.03, 10.03], [10.04, 10.03]] }),
    ],
  });
  const set = loadBoundarySet(dir, ID);
  assert.equal(set.featureCount, 2);
  assert.deepEqual(set.features.map((entry) => entry.key), ["main-1", "main-2"]);
  assert.equal(set.features[0].geometry.type, "LineString");
  assert.equal(set.features[0].geometry.coordinates.length, 3);
  assert.equal(geometryPointCount(set.features[0].geometry), 3);
  assert.equal(geometryPointCount(set.features[1].geometry), 2, "a two-position line is a real line");
});

test("a MultiLineString set loads, and a set may carry lines beside polygons", () => {
  const dir = writeSet({
    type: "FeatureCollection",
    features: [
      feature("multi-1", {
        type: "MultiLineString",
        coordinates: [[[10, 10], [10.01, 10]], [[10.02, 10.02], [10.03, 10.02], [10.04, 10.02]]],
      }),
      feature("subdivision-1", {
        type: "Polygon",
        coordinates: [[[10, 10], [10.05, 10], [10.05, 10.05], [10, 10.05], [10, 10]]],
      }),
    ],
  });
  const set = loadBoundarySet(dir, ID);
  assert.equal(set.featureCount, 2);
  assert.equal(set.features[0].geometry.type, "MultiLineString");
  assert.equal(set.features[0].geometry.coordinates.length, 2);
  assert.equal(geometryPointCount(set.features[0].geometry), 5, "every line's positions count");
  assert.equal(set.features[1].geometry.type, "Polygon", "a polygon feature of the same file is unchanged");
});

test("a line needs two positions in range, or the set is bad_shape", () => {
  const broken = [
    // One point is a dot, not a line.
    feature("bad", { type: "LineString", coordinates: [[10, 10]] }),
    // No positions at all.
    feature("bad", { type: "LineString", coordinates: [] }),
    feature("bad", { type: "LineString", coordinates: "10,10" }),
    // A position out of range, a position that is not a pair, a position that is not a number.
    feature("bad", { type: "LineString", coordinates: [[10, 10], [10, 95]] }),
    feature("bad", { type: "LineString", coordinates: [[10, 10], [10]] }),
    feature("bad", { type: "LineString", coordinates: [[10, 10], ["10.1", 10]] }),
    // A MultiLineString must carry at least one line, and every line must be one.
    feature("bad", { type: "MultiLineString", coordinates: [] }),
    feature("bad", { type: "MultiLineString", coordinates: [[[10, 10]]] }),
    feature("bad", { type: "MultiLineString", coordinates: [[[10, 10], [10.1, 10]], []] }),
    feature("bad", { type: "MultiLineString", coordinates: [[[10, 10], [10.1, 10]], "line"] }),
    // A closed line is still a line; a ring that is not closed is still not a polygon.
    feature("bad", { type: "Polygon", coordinates: [[[10, 10], [10.1, 10], [10.1, 10.1]]] }),
  ];
  for (const entry of broken) {
    const dir = writeSet({ type: "FeatureCollection", features: [entry] });
    assert.equal(codeOf(() => loadBoundarySet(dir, ID)), "bad_shape", JSON.stringify(entry.geometry));
  }
  // A closed line IS a valid line: nothing requires a line to be open at both ends only by its data.
  const closed = writeSet({
    type: "FeatureCollection",
    features: [feature("loop-1", { type: "LineString", coordinates: [[10, 10], [10.1, 10], [10, 10]] })],
  });
  assert.equal(loadBoundarySet(closed, ID).featureCount, 1);
});

test("a line set is still held to its receipt: a wrong count or a duplicate key is a mismatch", () => {
  const collection = {
    type: "FeatureCollection",
    features: [
      feature("main-1", { type: "LineString", coordinates: [[10, 10], [10.01, 10.01]] }),
      feature("main-2", { type: "LineString", coordinates: [[10.02, 10.02], [10.03, 10.03]] }),
    ],
  };
  assert.equal(codeOf(() => loadBoundarySet(writeSet(collection, receipt(3)), ID)), "boundary_set_mismatch");
  const duplicate = JSON.parse(JSON.stringify(collection));
  duplicate.features[1].properties.road_id = duplicate.features[0].properties.road_id;
  assert.equal(codeOf(() => loadBoundarySet(writeSet(duplicate), ID)), "boundary_set_mismatch");
  assert.equal(codeOf(() => parseGeoJson(JSON.stringify(collection), receipt(1))), "boundary_set_mismatch");
});

/* --------------------------------------------------------------------------------- the caps */

test("lines count toward the vertex cap, position by position", () => {
  assert.equal(MAX_BOUNDARY_VERTICES, 200_000);
  // One line carrying one position past the cap. Built here, never shipped as a fixture.
  const dense = [];
  for (let index = 0; index <= MAX_BOUNDARY_VERTICES; index += 1) {
    dense.push([(index % 360) - 180, Math.sin(index) * 0.5]);
  }
  const collection = {
    type: "FeatureCollection",
    features: [feature("main-1", { type: "LineString", coordinates: dense })],
  };
  assert.equal(codeOf(() => loadBoundarySet(writeSet(collection), ID)), "too_large",
    "the loader refuses a line set past the vertex cap");
  assert.equal(codeOf(() => simplifyCollection(collection, 0.001)), "too_large",
    "and simplification refuses it before its first RDP pass");
});

test("a line counts as one ring, so a set of lines cannot dodge the ring cap", () => {
  assert.equal(MAX_BOUNDARY_RINGS, 20_000);
  // One MultiLineString of two-position lines: 20,001 rings, well under the vertex cap, so the ring bound bites.
  const lines = [];
  for (let index = 0; index <= MAX_BOUNDARY_RINGS; index += 1) lines.push([[0, 0], [1, 1]]);
  const collection = {
    type: "FeatureCollection",
    features: [feature("multi-1", { type: "MultiLineString", coordinates: lines })],
  };
  assert.equal(codeOf(() => loadBoundarySet(writeSet(collection), ID)), "too_large",
    "the loader refuses a line set past the ring cap");
  assert.equal(codeOf(() => simplifyCollection(collection, 0.001)), "too_large");

  // One line short of it still loads: the cap is a bound, not a guess.
  const justUnder = lines.slice(0, MAX_BOUNDARY_RINGS);
  const set = loadBoundarySet(writeSet({
    type: "FeatureCollection",
    features: [feature("multi-1", { type: "MultiLineString", coordinates: justUnder })],
  }), ID);
  assert.equal(geometryPointCount(set.features[0].geometry), MAX_BOUNDARY_RINGS * 2);
});

/* ------------------------------------------------------------------------ simplification */

test("simplification keeps both endpoints and never cuts a line below two positions", () => {
  const line = wavyLine(200);
  const simplified = simplifyGeometry({ type: "LineString", coordinates: line }, 0.001);
  assert.equal(simplified.type, "LineString");
  assert.ok(simplified.coordinates.length < line.length, "a dense line is simplified");
  assert.ok(simplified.coordinates.length >= 2, "a line never drops below two positions");
  assert.deepEqual(simplified.coordinates[0], line[0], "the first endpoint is kept");
  assert.deepEqual(simplified.coordinates[simplified.coordinates.length - 1], line[line.length - 1],
    "the last endpoint is kept");

  // The whole interior within tolerance of the chord: exactly the two endpoints survive.
  const nearlyStraight = [[10, 10], [10.5, 10.00001], [11, 10]];
  assert.deepEqual(simplifyGeometry({ type: "LineString", coordinates: nearlyStraight }, 0.001).coordinates,
    [[10, 10], [11, 10]]);

  // A two-position line is already minimal, and a tolerance far past its own length cannot shorten it.
  const pair = [[10, 10], [10.01, 10.02]];
  assert.deepEqual(simplifyGeometry({ type: "LineString", coordinates: pair }, 10).coordinates, pair);

  // A tolerance far under the line's own detail keeps every point.
  assert.equal(simplifyGeometry({ type: "LineString", coordinates: pair }, 1e-9).coordinates.length, 2);
});

test("a MultiLineString is simplified line by line, each keeping its own endpoints", () => {
  const first = wavyLine(120, 0);
  const second = wavyLine(120, 1);
  const simplified = simplifyGeometry(
    { type: "MultiLineString", coordinates: [first, second] },
    0.001,
  );
  assert.equal(simplified.type, "MultiLineString");
  assert.equal(simplified.coordinates.length, 2, "one output line per input line");
  for (const [index, line] of simplified.coordinates.entries()) {
    const original = index === 0 ? first : second;
    assert.ok(line.length >= 2);
    assert.deepEqual(line[0], original[0]);
    assert.deepEqual(line[line.length - 1], original[original.length - 1]);
  }
  // A MultiLineString with no lines at all is not a geometry.
  assert.equal(codeOf(() => simplifyGeometry({ type: "MultiLineString", coordinates: [] }, 0.001)), "bad_shape");
});

test("the CLI's write path simplifies a whole line collection, and a bad tolerance is bad_settings", () => {
  const collection = {
    type: "FeatureCollection",
    features: [
      feature("main-1", { type: "LineString", coordinates: wavyLine(50) }),
      feature("multi-1", {
        type: "MultiLineString",
        coordinates: [wavyLine(50, 1), wavyLine(50, 2)],
      }),
    ],
  };
  const simplified = simplifyCollection(collection, 0.001);
  assert.equal(simplified.features.length, 2);
  assert.equal(simplified.features[0].geometry.type, "LineString");
  assert.equal(simplified.features[1].geometry.type, "MultiLineString");
  assert.ok(simplified.features[0].geometry.coordinates.length >= 2);
  assert.deepEqual(simplified.features[0].properties, { road_id: "main-1" }, "properties travel unchanged");
  assert.equal(codeOf(() => simplifyCollection(collection, 0)), "bad_settings");
  assert.equal(codeOf(() => simplifyGeometry({ type: "LineString", coordinates: [[10, 10], [10.1, 10]] }, 0)),
    "bad_settings");
});

/* ------------------------------------------------------------------------- point counting */

test("geometryPointCount counts a line's positions, and nothing it cannot read", () => {
  assert.equal(geometryPointCount({ type: "LineString", coordinates: [[10, 10], [10.1, 10], [10.2, 10]] }), 3);
  assert.equal(geometryPointCount({
    type: "MultiLineString",
    coordinates: [[[10, 10], [10.1, 10]], [[10.2, 10], [10.3, 10], [10.4, 10]]],
  }), 5);
  assert.equal(geometryPointCount({ type: "Point", coordinates: [10, 10] }), 0);
  assert.equal(geometryPointCount(null), 0);
  assert.equal(geometryPointCount({ type: "Polygon", coordinates: [[[0, 0], [1, 0], [1, 1], [0, 0]]] }), 4,
    "a ring is counted exactly as it was");
});

/* ------------------------------------------------------------- polygons are exactly as they were */

test("a polygon set is untouched: rings still simplify, still close, and still refuse to be emptied", () => {
  const ring = [[0, 0], [1, 0.0001], [2, 0], [2, 2], [0, 2], [0, 0]];
  const simplified = simplifyGeometry({ type: "Polygon", coordinates: [ring] }, 0.001);
  assert.deepEqual(simplified, {
    type: "Polygon",
    coordinates: [[[0, 0], [2, 0], [2, 2], [0, 2], [0, 0]]],
  }, "the polygon path is byte-identical to what it was before lines were allowed");
  assert.deepEqual(simplified.coordinates[0][0], simplified.coordinates[0][4], "the ring is still closed");

  const multi = simplifyGeometry({
    type: "MultiPolygon",
    coordinates: [[[[0, 0], [2, 0], [2, 2], [0, 2], [0, 0]]], [[[5, 5], [6, 5], [6, 6], [5, 5]]]],
  }, 0.001);
  assert.equal(multi.type, "MultiPolygon");
  assert.equal(multi.coordinates.length, 2);
  assert.equal(multi.coordinates[0][0].length, 5);
});

test("a thin polygon ring is still kept whole at draw time and refused when written", () => {
  const thin = [[0, 0], [10, 0], [10, 0.00001], [0, 0]];
  const kept = simplifyGeometry({ type: "Polygon", coordinates: [thin] }, 0.001);
  assert.deepEqual(kept.coordinates[0], thin, "a map never loses a region to its own budget");
  assert.equal(codeOf(() => simplifyCollection({
    type: "FeatureCollection",
    features: [{ type: "Feature", properties: { road_id: "zone-1" }, geometry: { type: "Polygon", coordinates: [thin] } }],
  }, 0.001)), "ring_emptied", "the CLI still refuses a ring the tolerance would empty");
});