/**
 * Ramble anatomy — the layered drawing's outlines and its drawing order.
 *
 * Outlines are the polygon union of a part's projected triangles, so the checks
 * here are geometric: the area a drawn ring encloses, the real distance from a
 * known boundary to the drawn one at two tolerances, and the order the paths
 * come out in for meshes whose front surface and whose average depth disagree.
 *
 * Everything here is synthetic: tiny OBJ-like meshes, no source model, no
 * Blender, no network.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { buildLayeredSvg, DEEP_BONE_FILL, DEEP_BONE_IDS } from "../scripts/ramble-anatomy/lib/svg-writer.mjs";
import { toleranceUnits } from "../scripts/ramble-anatomy/lib/trace.mjs";
import { parseObj } from "../scripts/ramble-anatomy/lib/obj.mjs";

const HEIGHT_MM = 1700;
/* One drawing unit is a hundredth of the body height, so one unit is this many
 * millimetres at true scale. */
const MM_PER_UNIT = HEIGHT_MM / 100;
const SCALE = 100 / HEIGHT_MM;
const LATTICE_MM = 0.01;
const TOLERANCE_MM = 0.1;

const VOCAB = [
  { id: "femur", layer: "bone", area: "upper", name: "Thigh bone", segments: ["thigh"], sideView: true },
  { id: "tibia", layer: "bone", area: "lower", name: "Shin bone", segments: ["shank"], sideView: true },
  { id: "gastrocnemius", layer: "muscle", area: "lower", name: "Calf muscle", segments: ["shank"], sideView: true },
  { id: "sciatic-nerve", layer: "nerve", area: null, name: "Sciatic nerve", segments: ["thigh"], sideView: true },
  { id: "tibial-nerve", layer: "nerve", area: null, name: "Tibial nerve", segments: ["shank"], sideView: true },
];

/** OBJ text from objects given as { name, vertices: [[x,y,z]...], faces: [[i...]] }, faces 0-based. */
function objText(objects) {
  const lines = [];
  let offset = 0;
  for (const object of objects) {
    lines.push("o " + object.name);
    for (const vertex of object.vertices) lines.push("v " + vertex.join(" "));
    for (const face of object.faces) lines.push("f " + face.map((index) => index + offset + 1).join(" "));
    offset += object.vertices.length;
  }
  return lines.join("\n") + "\n";
}

/** A posed box as the OBJ writer emits it: 8 corners, 6 quad faces splitting into 12 triangles. */
function boxMesh({ x0, x1, y0, y1, z0, z1, name = "mid|FJ0|box" }) {
  const corners = [
    [x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0],
    [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1],
  ];
  const faces = [[0, 1, 2, 3], [4, 7, 6, 5], [0, 4, 5, 1], [1, 5, 6, 2], [2, 6, 7, 3], [3, 7, 4, 0]];
  return parseObj(objText([{ name, vertices: corners, faces }]));
}

/**
 * A fan of triangles around a centre, its boundary a circle of `radius` with a
 * sinusoidal wobble of `amplitude`. The boundary vertices come back in mm.
 */
function bumpyDisc({ sides = 400, radius = 10, amplitude = 0.3, waves = 9 } = {}) {
  const vertices = [[0, 0, 0]];
  const boundary = [];
  for (let i = 0; i < sides; i++) {
    const angle = (2 * Math.PI * i) / sides;
    const r = radius + amplitude * Math.sin(waves * angle);
    const x = r * Math.cos(angle);
    const z = r * Math.sin(angle);
    vertices.push([x, 0, z]);
    boundary.push([x, -z]);
  }
  const faces = [];
  for (let i = 0; i < sides; i++) faces.push([0, i + 1, ((i + 1) % sides) + 1]);
  return { mesh: parseObj(objText([{ name: "mid|FJ7|disc", vertices, faces }])), boundary };
}

/* ── reading a written path back ─────────────────────────────────────────── */

/** The closed rings of one path `d`, from pathData's absolute move + relative steps. */
function pathRings(d) {
  const tokens = String(d).trim().split(/\s+/);
  const rings = [];
  let ring = null;
  let i = 0;
  while (i < tokens.length) {
    const token = tokens[i];
    if (token === "M") {
      ring = [[Number(tokens[i + 1]), Number(tokens[i + 2])]];
      rings.push(ring);
      i += 3;
      continue;
    }
    if (token === "l") {
      i += 1;
      while (i < tokens.length && tokens[i] !== "z" && tokens[i] !== "M") {
        const last = ring[ring.length - 1];
        ring.push([last[0] + Number(tokens[i]), last[1] + Number(tokens[i + 1])]);
        i += 2;
      }
      continue;
    }
    i += 1;
  }
  return rings;
}

/** Unsigned shoelace area of one closed ring. */
function ringArea(ring) {
  let sum = 0;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i];
    const b = ring[(i + 1) % ring.length];
    sum += a[0] * b[1] - b[0] * a[1];
  }
  return Math.abs(sum / 2);
}

/** Every path of a drawing, in document order: its id and its rings. */
function pathsOf(svg) {
  return [...svg.matchAll(/<path id="([^"]+)"[^>]*?\sd="([^"]+)"/g)]
    .map((match) => ({ id: match[1], rings: pathRings(match[2]) }));
}

/** The start tag of one path. */
function pathTagOf(svg, id) {
  const match = svg.match(new RegExp('<path id="' + id.replace(/[.]/g, "\\.") + '"[^>]*>'));
  assert.ok(match, "no path with id " + id);
  return match[0];
}

/** Distance from one point to one segment. */
function distanceToSegment(point, a, b) {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const lengthSquared = dx * dx + dy * dy;
  const t = lengthSquared === 0
    ? 0
    : Math.max(0, Math.min(1, ((point[0] - a[0]) * dx + (point[1] - a[1]) * dy) / lengthSquared));
  return Math.hypot(point[0] - (a[0] + t * dx), point[1] - (a[1] + t * dy));
}

/** The farthest any of `points` sits from the closed ring `ring`. */
function maxDistanceToRing(points, ring) {
  let worst = 0;
  for (const point of points) {
    let best = Infinity;
    for (let i = 0; i < ring.length; i++) {
      const d = distanceToSegment(point, ring[i], ring[(i + 1) % ring.length]);
      if (d < best) best = d;
    }
    if (best > worst) worst = best;
  }
  return worst;
}

/* ── the union outline itself ────────────────────────────────────────────── */

test("a closed box draws one ring whose area is the exact projected area", () => {
  const mesh = boxMesh({ x0: -50, x1: 50, y0: -50, y1: 50, z0: 500, z1: 600, name: "mid|FJ1|block" });
  const { svg, report } = buildLayeredSvg({ vocab: VOCAB, heightMm: HEIGHT_MM, meshes: { femur: mesh } });

  const paths = pathsOf(svg);
  assert.equal(paths.length, 1, "one part, one path");
  assert.equal(paths[0].id, "femur--FJ1");
  assert.equal(paths[0].rings.length, 1, "a closed box projects to a single ring, got " + paths[0].rings.length);

  /* The box is 100 mm by 100 mm as seen from the side. */
  const sideUnits = 100 * SCALE;
  const exactArea = sideUnits * sideUnits;
  const perimeter = 4 * sideUnits;
  const drawnArea = ringArea(paths[0].rings[0]);
  const bound = report.outline.boundMm * SCALE;
  assert.equal(report.outline.boundMm, TOLERANCE_MM + LATTICE_MM * Math.SQRT1_2);
  assert.ok(Math.abs(drawnArea - exactArea) <= bound * perimeter,
    "the drawn area " + drawnArea + " is inside " + (bound * perimeter) + " of the exact " + exactArea);

  assert.equal(report.outline.method, "polygon union of the projected triangles");
  assert.equal(report.outline.latticeMm, LATTICE_MM);
  assert.equal(report.outline.toleranceMm, TOLERANCE_MM);
  assert.equal(report.outline.latticeUnits, toleranceUnits(LATTICE_MM, HEIGHT_MM));
  assert.equal(report.outline.toleranceUnits, toleranceUnits(TOLERANCE_MM, HEIGHT_MM));
  assert.ok(Math.abs(report.outline.maxVertexErrorMm - LATTICE_MM * Math.SQRT1_2) < 1e-12);
  assert.equal(report.outline.rings, 1, "the report counts the ring the drawing carries");
  assert.equal(report.outline.triangles, 12, "six quads, two triangles each");
  assert.ok(report.outline.openChains === 0, "nothing failed to close");
  assert.ok(report.toleranceUnits > 0, "the tolerance in drawing units is still reported");
  assert.equal((svg.match(/fill-rule="evenodd"/g) || []).length, 1, "the ring set needs the even-odd rule");
});

test("tolerance: a bumpy disc stays within tolerance plus the lattice error, and a coarser one has fewer points", () => {
  const disc = bumpyDisc();
  const settings = { vocab: VOCAB, heightMm: HEIGHT_MM, meshes: { femur: disc.mesh } };
  const coarse = buildLayeredSvg({ ...settings, toleranceMm: 1.0 });
  const fine = buildLayeredSvg({ ...settings, toleranceMm: TOLERANCE_MM });

  for (const [label, drawing] of [["0.1 mm", fine], ["1.0 mm", coarse]]) {
    const paths = pathsOf(drawing.svg);
    assert.equal(paths.length, 1, label + ": one part, one path");
    assert.equal(paths[0].rings.length, 1, label + ": the disc is one ring");
    /* The drawn ring in millimetres at true scale, and the exact boundary the
     * fan's own boundary vertices describe. */
    const drawnMm = paths[0].rings[0].map((point) => [point[0] * MM_PER_UNIT, point[1] * MM_PER_UNIT]);
    const worst = maxDistanceToRing(disc.boundary, drawnMm);
    const allowed = drawing.report.outline.toleranceMm + drawing.report.outline.latticeMm * Math.SQRT1_2;
    assert.ok(worst <= allowed,
      label + ": the drawn boundary is " + worst + " mm off, past the bound of " + allowed + " mm");
  }

  const finePoints = pathsOf(fine.svg)[0].rings[0].length;
  const coarsePoints = pathsOf(coarse.svg)[0].rings[0].length;
  assert.ok(coarsePoints < finePoints,
    "the coarser tolerance keeps fewer points: " + finePoints + " -> " + coarsePoints);
  assert.ok(coarsePoints >= 3, "and still an outline");
  assert.ok(fine.report.outline.toleranceUnits < coarse.report.outline.toleranceUnits);
});

/* ── drawing order ───────────────────────────────────────────────────────── */

/* Two overlapping slabs of different vocabulary ids. The tibia reaches forward
 * to Y = 5 and averages Y = 0; the femur is a deep slab whose front face is at
 * Y = 20 but whose average is Y = -15. The femur is therefore the nearer part
 * and has the SMALLER mean depth, so only a front-surface comparison can put it
 * last. */
const DEPTH_TIBIA = { x0: -20, x1: 20, y0: -5, y1: 5, z0: 0, z1: 40, name: "mid|FJ3|shin" };
const DEPTH_FEMUR = { x0: -10, x1: 10, y0: -50, y1: 20, z0: 10, z1: 30, name: "mid|FJ4|thigh" };

/** The path order of a drawing with the two slabs given in the stated object order. */
function orderOfSlabs(firstId, secondId) {
  const meshes = {};
  meshes[firstId] = boxMesh(firstId === "femur" ? DEPTH_FEMUR : DEPTH_TIBIA);
  meshes[secondId] = boxMesh(secondId === "femur" ? DEPTH_FEMUR : DEPTH_TIBIA);
  return buildLayeredSvg({ vocab: VOCAB, heightMm: HEIGHT_MM, meshes });
}

test("order: the part whose front surface is nearer is drawn last, whatever the input order", () => {
  for (const [first, second] of [["femur", "tibia"], ["tibia", "femur"]]) {
    const { svg, report } = orderOfSlabs(first, second);
    const ids = pathsOf(svg).map((entry) => entry.id);
    assert.deepEqual(ids, ["tibia--FJ3", "femur--FJ4"],
      "the far slab first, the near one last (input order " + first + ", " + second + "): " + ids.join(", "));
    assert.deepEqual(report.ids.map((entry) => entry.id), ids, "the report follows the drawn order");
    assert.equal(report.order.skeleton.parts, 2);
    assert.equal(report.order.skeleton.overlappingPairs, 1, "the two slabs overlap in projection");
    assert.equal(report.order.skeleton.decidedPairs, 1, "and the samples decided the pair");
  }
});

test("order: a far-side part is drawn under the near-side part it overlaps", () => {
  const meshes = {
    femur: boxMesh({ x0: -20, x1: 20, y0: -30, y1: -20, z0: 100, z1: 200, name: "left|FJ5|far slab" }),
    tibia: boxMesh({ x0: -20, x1: 20, y0: -5, y1: 5, z0: 100, z1: 200, name: "right|FJ6|near slab" }),
  };
  const { svg, report } = buildLayeredSvg({ vocab: VOCAB, heightMm: HEIGHT_MM, meshes });
  const ids = pathsOf(svg).map((entry) => entry.id);
  assert.deepEqual(ids, ["femur--FJ5", "tibia--FJ6"], "the far side first: " + ids.join(", "));
  assert.match(pathTagOf(svg, "femur--FJ5"), /class="far"/, "and it says it is the far side");
  assert.ok(!pathTagOf(svg, "tibia--FJ6").includes('class="far"'), "the near side carries no far class");
  assert.equal(report.ids.find((entry) => entry.id === "femur--FJ5").side, "left");
  assert.equal(report.order.skeleton.decidedPairs, 1);
});

test("order: the snapshot spans every layer, the nerves keep their given order", () => {
  const meshes = {
    femur: boxMesh({ x0: -20, x1: 20, y0: -20, y1: -10, z0: 400, z1: 800, name: "mid|FJ8|bone" }),
    gastrocnemius: boxMesh({ x0: -20, x1: 20, y0: -10, y1: 0, z0: 300, z1: 600, name: "mid|FJ9|calf" }),
  };
  const { svg, report } = buildLayeredSvg({
    vocab: VOCAB,
    heightMm: HEIGHT_MM,
    meshes,
    nerves: [
      { id: "sciatic-nerve", points: [[0, -20], [-2, -60]] },
      { id: "tibial-nerve", points: [[1, -60], [2, -90]] },
    ],
  });
  assert.deepEqual(Object.keys(report.order).sort(), ["muscles", "nerves", "skeleton"]);
  assert.equal(report.order.nerves.parts, 2);
  assert.equal(report.order.nerves.overlappingPairs, 0, "the nerves are not sampled");
  assert.equal(report.order.muscles.parts, 1);
  const ids = [...svg.matchAll(/<path id="([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(ids.slice(-2), ["sciatic-nerve", "tibial-nerve"], "the strands are drawn in the order given");
});

/* ── the deep facial bones ───────────────────────────────────────────────── */

const ORBIT_VOCAB = [
  { id: "lacrimal-bone", layer: "bone", area: "upper", name: "Lacrimal bone", segments: ["head"], sideView: true },
  { id: "frontal-bone", layer: "bone", area: "upper", name: "Frontal bone", segments: ["head"], sideView: true },
];

test("deep bones: a part in the deep set carries its own darker fill, a surface bone keeps the group's", () => {
  const meshes = {
    "lacrimal-bone": boxMesh({ x0: -30, x1: -20, y0: -30, y1: -20, z0: 1550, z1: 1580, name: "right|FJ20|lacrimal" }),
    "frontal-bone": boxMesh({ x0: -40, x1: 10, y0: -40, y1: -10, z0: 1560, z1: 1640, name: "right|FJ21|frontal" }),
  };
  const { svg, report } = buildLayeredSvg({ vocab: ORBIT_VOCAB, heightMm: HEIGHT_MM, meshes });

  const deepTag = pathTagOf(svg, "lacrimal-bone--FJ20");
  const surfaceTag = pathTagOf(svg, "frontal-bone--FJ21");
  assert.ok(deepTag.includes('fill="' + DEEP_BONE_FILL + '"'),
    "the orbit's inner wall is drawn in the deep tone: " + deepTag);
  assert.ok(!surfaceTag.includes('fill="'),
    "the surface bone takes the layer's fill and carries none of its own: " + surfaceTag);
  assert.match(surfaceTag, /fill-rule="evenodd"/, "and keeps the ring fill rule");
  assert.equal(report.ids.find((entry) => entry.id === "lacrimal-bone--FJ20").vocabId, "lacrimal-bone");

  assert.equal(DEEP_BONE_FILL, "#d6cdb8");
  assert.deepEqual(DEEP_BONE_IDS, [
    "lacrimal-bone",
    "ethmoid-bone",
    "palatine-bone",
    "vomer",
    "inferior-nasal-concha",
  ]);
});

/* ── the document shape ──────────────────────────────────────────────────── */

const DOC_MESHES = {
  femur: boxMesh({ x0: -20, x1: 20, y0: -40, y1: -20, z0: 400, z1: 800, name: "mid|FJ10|femur" }),
  tibia: boxMesh({ x0: -18, x1: 18, y0: -35, y1: -15, z0: 100, z1: 400, name: "left|FJ11|tibia" }),
  skin: boxMesh({ x0: -100, x1: 100, y0: -100, y1: -60, z0: 0, z1: 1700, name: "mid" }),
};

test("dom: every part path names its vocabulary id and its fill rule, and no group wraps a vocabulary id", () => {
  const { svg, report } = buildLayeredSvg({ vocab: VOCAB, heightMm: HEIGHT_MM, meshes: DOC_MESHES });
  const paths = pathsOf(svg);
  assert.ok(paths.length >= 3, "a path per part: " + paths.map((entry) => entry.id).join(", "));

  const skeleton = svg.slice(svg.indexOf('<g id="skeleton"'), svg.indexOf("</g>", svg.indexOf('<g id="skeleton"')));
  const skeletonPaths = [...skeleton.matchAll(/<path\b[^>]*>/g)].map((match) => match[0]);
  assert.equal(skeletonPaths.length, 2, "both bones are in the layer group");
  for (const tag of skeletonPaths) {
    assert.match(tag, /data-vocab="(femur|tibia)"/, "a part path names its vocabulary id: " + tag);
    assert.match(tag, /fill-rule="evenodd"/, "and carries the even-odd fill rule: " + tag);
    assert.match(tag, /data-part="[^"]+"/, "and its part name");
  }

  const ids = [...svg.matchAll(/ id="([^"]+)"/g)].map((match) => match[1]);
  assert.equal(new Set(ids).size, ids.length, "no id twice: " + ids.join(", "));
  assert.deepEqual(ids, ["skin", "skin-outline", "skeleton", "femur--FJ10", "tibia--FJ11"],
    "layer groups, then paths, with no per-vocabulary group between them");
  assert.ok(!svg.includes('<g id="femur"'), "no group is named after a vocabulary id");
  assert.ok(!svg.includes('<g id="tibia"'));
  assert.equal(report.ids.find((entry) => entry.id === "tibia--FJ11").vocabId, "tibia");
  assert.equal(report.ids.find((entry) => entry.id === "skin-outline").vocabId, "skin");
});

test("determinism: the same input writes byte-identical markup", () => {
  const build = () => buildLayeredSvg({
    vocab: VOCAB, heightMm: HEIGHT_MM, meshes: DOC_MESHES,
    nerves: [{ id: "sciatic-nerve", points: [[0, -20], [-2, -60], [1, -90]] }],
    credit: "A credit", title: "A title",
  });
  const first = build();
  const second = build();
  assert.equal(first.svg, second.svg, "the same meshes give the same document");
  assert.equal(first.report.bytes, second.report.bytes);
  assert.equal(first.report.gzipBytes, second.report.gzipBytes);
  assert.deepEqual(first.report.ids.map((entry) => entry.id), second.report.ids.map((entry) => entry.id));
  assert.equal(first.report.budgetBytes, null, "there is no size budget");
  assert.equal(first.report.withinBudget, null);
});