/**
 * Ramble anatomy pipeline — the vector outline of a projected mesh.
 *
 * A part's outline is the boundary of the union of its projected triangles,
 * built in the plane rather than scanned off a raster. Everything here is
 * synthetic: small hand-built meshes for the exact cases (a triangle, a cube
 * seen along an axis, an annulus, crossing bars, a T-junction, an open sheet), a
 * bumpy fan for the simplification bound, and seeded random triangles for the
 * sampling ground truth and the timing guard. The cases that broke an
 * edge-arrangement construction on real parts are synthetic too: two nearly
 * coincident projected spheres (thousands of triangles whose edges land within
 * a lattice unit of each other), a hollow tube wall, a mesh of duplicated
 * triangles, and two long edges one lattice unit apart with the sliver between
 * them covered.
 *
 * No source model, no Blender, no network.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { ringArea, unionOutline } from "../scripts/ramble-anatomy/lib/outline.mjs";

/* ------------------------------ geometry helpers ------------------------------ */

/** A flat triangle list from arrays of three corners. */
function flat(triangles) {
  const out = [];
  for (const corners of triangles) {
    for (const [x, y] of corners) out.push(x, y);
  }
  return out;
}

/** The union's rings' absolute areas, largest first. */
function areas(rings) {
  return rings.map((ring) => Math.abs(ringArea(ring))).sort((a, b) => b - a);
}

/** The box a flat triangle list covers. */
function boundsOf(tris) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i + 1 < tris.length; i += 2) {
    if (tris[i] < minX) minX = tris[i];
    if (tris[i] > maxX) maxX = tris[i];
    if (tris[i + 1] < minY) minY = tris[i + 1];
    if (tris[i + 1] > maxY) maxY = tris[i + 1];
  }
  return { minX, minY, maxX, maxY };
}

/** Distance from a point to one segment. */
function distanceToSegment(point, a, b) {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const lengthSquared = dx * dx + dy * dy;
  const t = lengthSquared === 0
    ? 0
    : Math.max(0, Math.min(1, ((point[0] - a[0]) * dx + (point[1] - a[1]) * dy) / lengthSquared));
  return Math.hypot(point[0] - (a[0] + t * dx), point[1] - (a[1] + t * dy));
}

/** Distance from a point to a closed ring. */
function distanceToRing(point, ring) {
  let best = Infinity;
  for (let i = 0; i < ring.length; i++) {
    const d = distanceToSegment(point, ring[i], ring[(i + 1) % ring.length]);
    if (d < best) best = d;
  }
  return best;
}

/** Inside/outside by the even-odd rule over every ring of a part. */
function pointInRings(rings, x, y) {
  let inside = false;
  for (const ring of rings) {
    for (let i = 0; i < ring.length; i++) {
      const a = ring[i];
      const b = ring[(i + 1) % ring.length];
      if ((a[1] > y) === (b[1] > y)) continue;
      const t = (y - a[1]) / (b[1] - a[1]);
      if (a[0] + t * (b[0] - a[0]) > x) inside = !inside;
    }
  }
  return inside;
}

/** Inside or on the border of any triangle of a flat list, by corner signs. */
function insideAnyTriangle(tris, x, y) {
  for (let at = 0; at + 5 < tris.length; at += 6) {
    const x0 = tris[at], y0 = tris[at + 1];
    const x1 = tris[at + 2], y1 = tris[at + 3];
    const x2 = tris[at + 4], y2 = tris[at + 5];
    const c0 = (x1 - x0) * (y - y0) - (y1 - y0) * (x - x0);
    const c1 = (x2 - x1) * (y - y1) - (y2 - y1) * (x - x1);
    const c2 = (x0 - x2) * (y - y2) - (y0 - y2) * (x - x2);
    const hasNegative = c0 < 0 || c1 < 0 || c2 < 0;
    const hasPositive = c0 > 0 || c1 > 0 || c2 > 0;
    if (!(hasNegative && hasPositive)) return true;
  }
  return false;
}

/** The area of a simple polygon given as [x, y] corners. */
function polygonArea(polygon) {
  let sum = 0;
  for (let i = 0; i < polygon.length; i++) {
    const a = polygon[i];
    const b = polygon[(i + 1) % polygon.length];
    sum += a[0] * b[1] - b[0] * a[1];
  }
  return Math.abs(sum / 2);
}

/** Where segment p->q meets segment a->b, assumed to meet. */
function segmentCrossing(p, q, a, b) {
  const rx = q[0] - p[0];
  const ry = q[1] - p[1];
  const sx = b[0] - a[0];
  const sy = b[1] - a[1];
  const denom = rx * sy - ry * sx;
  const t = ((a[0] - p[0]) * sy - (a[1] - p[1]) * sx) / denom;
  return [p[0] + t * rx, p[1] + t * ry];
}

/** Sutherland-Hodgman: the part of the convex subject inside the convex clip. */
function clipPolygon(subject, clip) {
  let output = subject.slice();
  const side = (a, b, p) => (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]);
  for (let i = 0; i < clip.length && output.length > 0; i++) {
    const a = clip[i];
    const b = clip[(i + 1) % clip.length];
    const input = output;
    output = [];
    for (let j = 0; j < input.length; j++) {
      const current = input[j];
      const previous = input[(j + input.length - 1) % input.length];
      const currentInside = side(a, b, current) >= 0;
      const previousInside = side(a, b, previous) >= 0;
      if (currentInside) {
        if (!previousInside) output.push(segmentCrossing(previous, current, a, b));
        output.push(current);
      } else if (previousInside) {
        output.push(segmentCrossing(previous, current, a, b));
      }
    }
  }
  return output;
}

/** A small deterministic PRNG (mulberry32), so the random cases are repeatable. */
function seeded(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The length of one closed ring. */
function ringPerimeter(ring) {
  let sum = 0;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i];
    const b = ring[(i + 1) % ring.length];
    sum += Math.hypot(b[0] - a[0], b[1] - a[1]);
  }
  return sum;
}

/* --------------------------- sampling ground truth --------------------------- */

/** Every edge of a ring set, as point pairs. */
function ringEdgesOf(rings) {
  const edges = [];
  for (const ring of rings) {
    for (let i = 0; i < ring.length; i++) edges.push([ring[i], ring[(i + 1) % ring.length]]);
  }
  return edges;
}

/** Where a ring set crosses one horizontal line, sorted, for the even-odd rule. */
function ringCrossingsAt(ringEdges, y) {
  const crossings = [];
  for (const [a, b] of ringEdges) {
    if ((a[1] > y) === (b[1] > y)) continue;
    crossings.push(a[0] + ((y - a[1]) / (b[1] - a[1])) * (b[0] - a[0]));
  }
  crossings.sort((p, q) => p - q);
  return crossings;
}

/** Even-odd inside test against the sorted crossings of one row. */
function insideByCrossings(crossings, x) {
  let low = 0;
  let high = crossings.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (crossings[middle] > x) high = middle;
    else low = middle + 1;
  }
  return low % 2 === 1;
}

/** The merged x-spans of every triangle of a flat list on one horizontal line. */
function triangleSpansAt(tris, y) {
  const spans = [];
  for (let at = 0; at + 5 < tris.length; at += 6) {
    let lo = Infinity;
    let hi = -Infinity;
    for (let k = 0; k < 3; k++) {
      const ax = tris[at + k * 2], ay = tris[at + k * 2 + 1];
      const bx = tris[at + ((k + 1) % 3) * 2], by = tris[at + ((k + 1) % 3) * 2 + 1];
      if ((ay > y) === (by > y)) continue;
      const x = ax + ((y - ay) / (by - ay)) * (bx - ax);
      if (x < lo) lo = x;
      if (x > hi) hi = x;
    }
    if (lo <= hi) spans.push([lo, hi]);
  }
  spans.sort((p, q) => p[0] - q[0]);
  const merged = [];
  for (const [lo, hi] of spans) {
    const last = merged.length > 0 ? merged[merged.length - 1] : null;
    if (last && lo <= last[1]) { if (hi > last[1]) last[1] = hi; }
    else merged.push([lo, hi]);
  }
  return merged;
}

/** Is x inside one of the merged, sorted spans? */
function insideSpans(spans, x) {
  let low = 0;
  let high = spans.length - 1;
  let found = -1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (spans[middle][0] <= x) { found = middle; low = middle + 1; }
    else high = middle - 1;
  }
  return found >= 0 && x <= spans[found][1];
}

/**
 * The fraction of a samples x samples grid where the even-odd reading of the
 * rings and "inside any triangle" disagree. Both sides are evaluated a row at a
 * time, so the grid costs a scan per row rather than a scan per point.
 */
function disagreementFraction(rings, tris, box, samples) {
  const width = box.maxX - box.minX;
  const height = box.maxY - box.minY;
  const ringEdges = ringEdgesOf(rings);
  let wrong = 0;
  for (let row = 0; row < samples; row++) {
    const y = box.minY + ((row + 0.5) * height) / samples;
    const crossings = ringCrossingsAt(ringEdges, y);
    const spans = triangleSpansAt(tris, y);
    for (let column = 0; column < samples; column++) {
      const x = box.minX + ((column + 0.5) * width) / samples;
      if (insideSpans(spans, x) !== insideByCrossings(crossings, x)) wrong += 1;
    }
  }
  return wrong / (samples * samples);
}

/* ------------------------------ sphere meshes ------------------------------ */

/** The triangles of an icosphere, each face split into n * n, on the unit sphere. */
function icosphereDirections(n) {
  const phi = (1 + Math.sqrt(5)) / 2;
  const corners = [
    [-1, phi, 0], [1, phi, 0], [-1, -phi, 0], [1, -phi, 0],
    [0, -1, phi], [0, 1, phi], [0, -1, -phi], [0, 1, -phi],
    [phi, 0, -1], [phi, 0, 1], [-phi, 0, -1], [-phi, 0, 1],
  ].map(([x, y, z]) => {
    const length = Math.hypot(x, y, z);
    return [x / length, y / length, z / length];
  });
  const faces = [
    [0, 11, 5], [0, 5, 1], [0, 1, 7], [0, 7, 10], [0, 10, 11],
    [1, 5, 9], [5, 11, 4], [11, 10, 2], [10, 7, 6], [7, 1, 8],
    [3, 9, 4], [3, 4, 2], [3, 2, 6], [3, 6, 8], [3, 8, 9],
    [4, 9, 5], [2, 4, 11], [6, 2, 10], [8, 6, 7], [9, 8, 1],
  ];
  const triangles = [];
  for (const [i0, i1, i2] of faces) {
    const a = corners[i0];
    const b = corners[i1];
    const c = corners[i2];
    const point = (i, j) => {
      const x = a[0] + ((b[0] - a[0]) * i) / n + ((c[0] - a[0]) * j) / n;
      const y = a[1] + ((b[1] - a[1]) * i) / n + ((c[1] - a[1]) * j) / n;
      const z = a[2] + ((b[2] - a[2]) * i) / n + ((c[2] - a[2]) * j) / n;
      const length = Math.hypot(x, y, z);
      return [x / length, y / length, z / length];
    };
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < n - i; j++) {
        triangles.push([point(i, j), point(i + 1, j), point(i, j + 1)]);
        if (i + j + 1 < n) triangles.push([point(i + 1, j), point(i + 1, j + 1), point(i, j + 1)]);
      }
    }
  }
  return triangles;
}

/** An icosphere of the given radius, projected onto the drawing plane (z dropped). */
function sphereProjection(n, radius) {
  const out = [];
  for (const [a, b, c] of icosphereDirections(n)) {
    out.push(a[0] * radius, a[1] * radius, b[0] * radius, b[1] * radius, c[0] * radius, c[1] * radius);
  }
  return out;
}

/** The 12 triangles of the unit cube, as corner index triples. */
const CUBE_CORNERS = [
  [0, 0, 0], [1, 0, 0], [0, 1, 0], [1, 1, 0],
  [0, 0, 1], [1, 0, 1], [0, 1, 1], [1, 1, 1],
];
const CUBE_FACES = [
  [0, 1, 2], [2, 1, 3],       // bottom
  [4, 6, 5], [5, 6, 7],       // top
  [0, 4, 1], [1, 4, 5],       // y = 0
  [2, 3, 6], [3, 7, 6],       // y = 1
  [0, 2, 4], [2, 6, 4],       // x = 0
  [1, 5, 3], [3, 5, 7],       // x = 1
];

/** The cube projected along z onto the drawing plane, with some faces reversed. */
function cubeProjection(flipped = []) {
  const tris = [];
  CUBE_FACES.forEach((face, index) => {
    const order = flipped.includes(index) ? [face[2], face[1], face[0]] : face;
    for (const corner of order) {
      tris.push(CUBE_CORNERS[corner][0], CUBE_CORNERS[corner][1]);
    }
  });
  return tris;
}

/** One quad as two triangles. */
function quad([a, b, c, d]) {
  return [[a, b, c], [a, c, d]];
}

/* ---------------------------------- the cases ---------------------------------- */

test("ringArea is a signed shoelace: counter-clockwise positive, a hole negative", () => {
  assert.equal(ringArea([[0, 0], [2, 0], [2, 2], [0, 2]]), 4);
  assert.equal(ringArea([[0, 0], [0, 2], [2, 2], [2, 0]]), -4);
  assert.equal(ringArea([[0, 0], [1, 1]]), 0);
  assert.throws(() => ringArea("no"), /ringArea/);
});

test("one triangle: one ring with the triangle's own area and three points", () => {
  const { rings, stats } = unionOutline([0, 0, 4, 0, 0, 3], { lattice: 1, tolerance: 1 });
  assert.equal(rings.length, 1);
  assert.equal(rings[0].length, 3);
  assert.equal(ringArea(rings[0]), 6);
  assert.ok(ringArea(rings[0]) > 0, "the covered side is on the left, so an outer ring is positive");
  assert.equal(stats.triangles, 1);
  assert.equal(stats.degenerateDropped, 0);
  assert.equal(stats.slabs, 1);
  assert.equal(stats.splitSlabs, 0);
  assert.equal(stats.unresolvedSlabs, 0);
  assert.equal(stats.boundaryPieces, 3);
  assert.equal(stats.rings, 1);
  assert.equal(stats.openChains, 0);
  assert.equal(stats.latticeUnits, 1);
  assert.equal(stats.toleranceUnits, 1);
});

test("two overlapping triangles: the union area is the sum minus the overlap", () => {
  const a = [[0, 0], [4, 0], [0, 4]];
  const b = [[1, 1], [5, 1], [1, 5]];
  const overlap = polygonArea(clipPolygon(a, b));
  assert.ok(Math.abs(overlap - 2) < 1e-12,
    "the clipped overlap is a right triangle of legs 2, got " + overlap);
  const unionArea = polygonArea(a) + polygonArea(b) - overlap;

  /* Everything here is on a lattice point already, so the only slack is
   * lattice-scale: where the two outlines cross, the crossing vertex can land
   * up to one lattice unit off, which moves an area of order lattice times the
   * local edge length. A finer lattice therefore tightens the check. */
  const lattice = 0.0001;
  const slack = 4 * lattice;
  const { rings, stats } = unionOutline(flat([a, b]), { lattice, tolerance: lattice });
  assert.equal(stats.openChains, 0);
  assert.equal(rings.length, 1);
  assert.ok(Math.abs(Math.abs(ringArea(rings[0])) - unionArea) < slack,
    "outline area " + Math.abs(ringArea(rings[0])) + " against " + unionArea +
    " ring " + JSON.stringify(rings[0]));
});

test("a cube projected along an axis: one ring of four points of area 1, whatever the winding", () => {
  const settings = { lattice: 0.01, tolerance: 0.01 };
  const plain = unionOutline(cubeProjection(), settings);
  assert.equal(plain.rings.length, 1);
  assert.equal(plain.rings[0].length, 4);
  assert.ok(Math.abs(Math.abs(ringArea(plain.rings[0])) - 1) < 1e-9);

  const reversed = unionOutline(cubeProjection([0, 4, 7, 9, 10]), settings);
  assert.deepEqual(reversed.rings, plain.rings, "winding is not information the outline uses");
  assert.equal(reversed.stats.boundaryPieces, plain.stats.boundaryPieces);
  assert.equal(reversed.stats.openChains, plain.stats.openChains);
  assert.equal(reversed.stats.openChains, 0);
});

test("an annulus: an outer ring and a hole, opposite signs, the right areas", () => {
  const outer = [[-1, -1], [1, -1], [1, 1], [-1, 1]];
  const inner = [[-0.5, -0.5], [0.5, -0.5], [0.5, 0.5], [-0.5, 0.5]];
  /* Four trapezoids between the squares, so the ring is a mesh with a hole. */
  const mesh = [
    ...quad([outer[0], outer[1], inner[1], inner[0]]),
    ...quad([outer[1], outer[2], inner[2], inner[1]]),
    ...quad([outer[2], outer[3], inner[3], inner[2]]),
    ...quad([outer[3], outer[0], inner[0], inner[3]]),
  ];
  const { rings, stats } = unionOutline(flat(mesh), { lattice: 0.01, tolerance: 0.01 });
  assert.equal(stats.openChains, 0);
  assert.equal(rings.length, 2);
  const signed = rings.map((ring) => ringArea(ring)).sort((p, q) => q - p);
  assert.ok(signed[0] > 0 && signed[1] < 0, "outer and hole run opposite ways");
  assert.ok(Math.abs(signed[0] - 4) < 1e-9, "outer area " + signed[0]);
  assert.ok(Math.abs(signed[1] + 1) < 1e-9, "hole area " + signed[1]);
  assert.ok(Math.abs(signed[0] + signed[1] - 3) < 1e-9, "outer minus hole is the ring's own area");
});

test("two bars crossing like a plus sign: one twelve-point ring", () => {
  const horizontal = [[-8, -2], [8, -2], [8, 2], [-8, 2]];
  const vertical = [[-2, -8], [2, -8], [2, 8], [-2, 8]];
  const { rings, stats } = unionOutline(flat([...quad(horizontal), ...quad(vertical)]),
    { lattice: 0.01, tolerance: 0.01 });
  assert.equal(stats.openChains, 0);
  assert.equal(rings.length, 1);
  assert.equal(rings[0].length, 12, "the four arms meet at four inner corners plus eight outer ones");
  assert.equal(Math.abs(ringArea(rings[0])), 64 + 64 - 16);
});

test("a T-junction: the shared edge is split and the union is one ring", () => {
  const left = [[0, 0], [4, 0], [4, 4], [0, 4]];
  const right = [[4, 2], [8, 2], [8, 4], [4, 4]];
  const { rings, stats } = unionOutline(flat([...quad(left), ...quad(right)]),
    { lattice: 0.01, tolerance: 0.01 });
  assert.equal(rings.length, 1);
  assert.equal(rings[0].length, 6, "the corner on the shared edge is a vertex of the union");
  assert.equal(Math.abs(ringArea(rings[0])), 16 + 8);
  assert.equal(stats.openChains, 0);
});

test("an open sheet: the two triangles of a quad give its border", () => {
  const sheet = quad([[0, 0], [4, 0], [4, 3], [0, 3]]);
  const { rings, stats } = unionOutline(flat(sheet), { lattice: 0.01, tolerance: 0.01 });
  assert.equal(stats.openChains, 0);
  assert.equal(rings.length, 1);
  assert.equal(rings[0].length, 4, "the shared diagonal is interior and never a boundary");
  assert.equal(Math.abs(ringArea(rings[0])), 12);
});

test("two disjoint triangles give two rings", () => {
  const mesh = [[[0, 0], [2, 0], [0, 2]], [[10, 10], [12, 10], [10, 12]]];
  const { rings, stats } = unionOutline(flat(mesh), { lattice: 0.01, tolerance: 0.01 });
  assert.equal(stats.openChains, 0);
  assert.equal(rings.length, 2);
  assert.deepEqual(areas(rings), [2, 2]);
});

test("tolerance: a bumpy disc stays inside the bound and keeps its area", () => {
  const sides = 400;
  const corners = [];
  for (let i = 0; i < sides; i++) {
    const angle = (2 * Math.PI * i) / sides;
    const radius = 10 + 0.3 * Math.sin(7 * angle);
    corners.push([radius * Math.cos(angle), radius * Math.sin(angle)]);
  }
  const fan = [];
  let fanArea = 0;
  let perimeter = 0;
  for (let i = 0; i < sides; i++) {
    const a = corners[i];
    const b = corners[(i + 1) % sides];
    fan.push([[0, 0], a, b]);
    fanArea += Math.abs(a[0] * b[1] - b[0] * a[1]) / 2;
    perimeter += Math.hypot(b[0] - a[0], b[1] - a[1]);
  }

  const lattice = 0.0001;
  const tolerance = 0.05;
  const unsimplified = unionOutline(flat(fan), { lattice, tolerance: lattice });
  const simplified = unionOutline(flat(fan), { lattice, tolerance });
  assert.equal(unsimplified.stats.openChains, 0);
  assert.equal(simplified.stats.openChains, 0);
  assert.equal(unsimplified.rings.length, 1);
  assert.equal(simplified.rings.length, 1);
  const raw = unsimplified.rings[0];
  const ring = simplified.rings[0];
  assert.ok(ring.length < raw.length, "a " + tolerance + " unit tolerance removes vertices: " +
    raw.length + " -> " + ring.length);
  assert.ok(ring.length >= 3);

  /* The fan's own corners, not the snapped ones: the snapping adds at most the
   * lattice error on top of the simplification bound. */
  const worst = corners.reduce((most, point) => Math.max(most, distanceToRing(point, ring)), 0);
  assert.ok(worst <= tolerance + lattice,
    "the farthest fan corner is " + worst + " from the simplified ring, past " + (tolerance + lattice));

  const areaError = Math.abs(Math.abs(ringArea(ring)) - fanArea);
  assert.ok(areaError < tolerance * perimeter,
    "the area moved by " + areaError + ", past tolerance times perimeter " + tolerance * perimeter);
});

test("ground truth: the rings agree with point sampling of the union", () => {
  const random = seeded(20240917);
  const triangles = [];
  for (let i = 0; i < 60; i++) {
    let corners;
    let guard = 0;
    do {
      const cx = random() * 50;
      const cy = random() * 50;
      corners = [0, 1, 2].map(() => [cx + (random() - 0.5) * 30, cy + (random() - 0.5) * 30]);
      guard += 1;
    } while (guard < 20 && Math.abs(
      (corners[1][0] - corners[0][0]) * (corners[2][1] - corners[0][1]) -
      (corners[1][1] - corners[0][1]) * (corners[2][0] - corners[0][0])) < 1);
    triangles.push(corners);
  }
  const tris = flat(triangles);
  const box = boundsOf(tris);
  const width = box.maxX - box.minX;
  const height = box.maxY - box.minY;
  const SAMPLES = 400;

  const disagreement = (lattice, tolerance) => {
    const { rings, stats } = unionOutline(tris, { lattice, tolerance });
    assert.equal(stats.openChains, 0, "no chain is left open at lattice " + lattice);
    let wrong = 0;
    for (let row = 0; row < SAMPLES; row++) {
      const y = box.minY + ((row + 0.5) * height) / SAMPLES;
      for (let column = 0; column < SAMPLES; column++) {
        const x = box.minX + ((column + 0.5) * width) / SAMPLES;
        if (pointInRings(rings, x, y) !== insideAnyTriangle(tris, x, y)) wrong += 1;
      }
    }
    return wrong / (SAMPLES * SAMPLES);
  };

  const fine = disagreement(0.001, 0.001);
  const coarse = disagreement(0.01, 0.01);
  assert.ok(fine < 0.005, "the fine lattice disagrees at " + (fine * 100).toFixed(3) + " percent");
  assert.ok(coarse < 0.005, "the coarse lattice disagrees at " + (coarse * 100).toFixed(3) + " percent");
  assert.ok(coarse > fine, "a coarser lattice is the sloppier one");
});

test("stats: degenerate triangles are dropped and counted, the same input gives the same answer", () => {
  const tris = [0, 0, 4, 0, 0, 4,   0, 0, 2, 0, 4, 0];
  const first = unionOutline(tris, { lattice: 1, tolerance: 1 });
  assert.equal(first.stats.triangles, 2);
  assert.equal(first.stats.degenerateDropped, 1);
  assert.equal(first.stats.openChains, 0);
  assert.equal(first.rings.length, 1);

  const second = unionOutline(tris, { lattice: 1, tolerance: 1 });
  assert.deepEqual(second.rings, first.rings);
  assert.deepEqual(second.stats, first.stats);

  assert.throws(() => unionOutline([0, 0, 1e7, 0, 0, 1e7], { lattice: 0.01, tolerance: 0.01 }),
    /lattice units/);
  assert.throws(() => unionOutline([0, 0, 1, 0, 0, 1], { lattice: 0, tolerance: 1 }), /lattice/);
  assert.throws(() => unionOutline([0, 0, 1, 0, 0, 1], { lattice: 1, tolerance: 0.5 }), /tolerance/);
  assert.throws(() => unionOutline([0, 0, 1, 0, 0, 1], { lattice: 1, tolerance: 1, minArea: -1 }), /minArea/);
});

test("minArea drops the small rings and keeps the big ones", () => {
  const mesh = [[[0, 0], [10, 0], [0, 10]], [[20, 0], [21, 0], [20, 1]]];
  const all = unionOutline(flat(mesh), { lattice: 1, tolerance: 1 });
  assert.equal(all.stats.openChains, 0);
  assert.equal(all.rings.length, 2);
  const kept = unionOutline(flat(mesh), { lattice: 1, tolerance: 1, minArea: 1 });
  assert.equal(kept.stats.openChains, 0);
  assert.equal(kept.rings.length, 1);
  assert.ok(Math.abs(Math.abs(ringArea(kept.rings[0])) - 50) < 1e-9);
  assert.equal(kept.stats.rings, 1);
});

test("real-mesh-like: two nearly coincident projected spheres give one ring", () => {
  /* Fifteen subdivisions put 4500 triangles per sphere; the second copy has a
   * radius one lattice unit larger, so its projected edges run within a lattice
   * unit of the first one's everywhere. */
  const tris = sphereProjection(15, 10).concat(sphereProjection(15, 10.005));
  const lattice = 0.005;
  const tolerance = 0.05;
  const { rings, stats } = unionOutline(tris, { lattice, tolerance });
  assert.equal(stats.openChains, 0, "the sphere left " + stats.openChains + " open chains");
  assert.equal(rings.length, 1, "the projection of two nested spheres is one blob, got " + rings.length + " rings");
  const ring = rings[0];
  const area = Math.abs(ringArea(ring));
  const bound = tolerance * ringPerimeter(ring);
  assert.ok(Math.abs(area - Math.PI * 100) < bound,
    "outline area " + area + " is further than " + bound + " from " + Math.PI * 100);
});

test("a hollow tube wall: an outer ring and a hole, and a plate leaves only the outer ring", () => {
  const lattice = 0.01;
  const tolerance = 0.01;
  /* Two long thin tubes (the bars) capped at both ends by two short ones: a
   * closed wall around the hole [-6, 6] x [-1, 1]. */
  const wall = [
    ...quad([[-10, -3], [10, -3], [10, -1], [-10, -1]]),
    ...quad([[-10, 1], [10, 1], [10, 3], [-10, 3]]),
    ...quad([[-10, -1], [-6, -1], [-6, 1], [-10, 1]]),
    ...quad([[6, -1], [10, -1], [10, 1], [6, 1]]),
  ];
  const hollow = unionOutline(flat(wall), { lattice, tolerance });
  assert.equal(hollow.stats.openChains, 0);
  assert.equal(hollow.rings.length, 2, "the wall shows its outer boundary and the hole");
  const signed = hollow.rings.map((ring) => ringArea(ring)).sort((p, q) => q - p);
  assert.ok(signed[0] > 0 && signed[1] < 0, "the hole runs the other way");
  assert.ok(Math.abs(signed[0] - 120) < 1e-6, "outer area " + signed[0]);
  assert.ok(Math.abs(signed[1] + 24) < 1e-6, "hole area " + signed[1]);

  /* The same wall with the hole's interior covered: nothing is left to see but
   * the outer boundary. */
  const plated = unionOutline(
    flat([...wall, ...quad([[-6, -1], [6, -1], [6, 1], [-6, 1]])]),
    { lattice, tolerance },
  );
  assert.equal(plated.stats.openChains, 0);
  assert.equal(plated.rings.length, 1);
  assert.ok(Math.abs(ringArea(plated.rings[0]) - 120) < 1e-6,
    "the plated tube is the full rectangle, got " + ringArea(plated.rings[0]));
});

test("duplicated triangles, half of them reversed, give the single mesh's rings", () => {
  const mesh = [
    ...quad([[-8, -2], [8, -2], [8, 2], [-8, 2]]),
    ...quad([[-2, -8], [2, -8], [2, 8], [-2, 8]]),
    [[0, 0], [6, 0], [0, 6]],
    [[10, 10], [16, 10], [10, 16]],
  ];
  const doubled = [];
  for (const [a, b, c] of mesh) {
    doubled.push([a, b, c]);
    doubled.push([c, b, a]);
  }
  const settings = { lattice: 0.01, tolerance: 0.01 };
  const single = unionOutline(flat(mesh), settings);
  const both = unionOutline(flat(doubled), settings);
  assert.equal(single.stats.openChains, 0);
  assert.equal(both.stats.openChains, 0);
  assert.equal(both.rings.length, single.rings.length);
  assert.deepEqual(both.rings, single.rings, "a duplicate adds no boundary and no vertex");
});

test("two long edges one lattice unit apart: covered sliver merges them, an open gap keeps them", () => {
  const lattice = 1;
  const tolerance = 1;
  const lower = quad([[0, 0], [30, 0], [30, 6], [0, 6]]);
  const sliver = quad([[0, 6], [30, 6], [30, 7], [0, 7]]);
  const upper = quad([[0, 7], [30, 7], [30, 13], [0, 13]]);

  const covered = unionOutline(flat([...lower, ...sliver, ...upper]), { lattice, tolerance });
  assert.equal(covered.stats.openChains, 0);
  assert.equal(covered.rings.length, 1);
  assert.equal(covered.rings[0].length, 4, "the two edges are interior once the sliver is covered");
  assert.equal(Math.abs(ringArea(covered.rings[0])), 390);

  const gap = unionOutline(flat([...lower, ...upper]), { lattice, tolerance });
  assert.equal(gap.stats.openChains, 0);
  assert.equal(gap.rings.length, 2, "one lattice unit of uncovered gap is two boundaries, not one");
  assert.deepEqual(areas(gap.rings), [180, 180]);
});

test("ground truth: four hundred random triangles over twenty seeds", () => {
  const samples = 600;
  const lattice = 0.002;
  for (let seed = 1; seed <= 20; seed++) {
    const random = seeded(seed * 7919);
    const triangles = [];
    for (let i = 0; i < 400; i++) {
      const cx = random() * 40;
      const cy = random() * 40;
      triangles.push([0, 1, 2].map(() => [cx + (random() - 0.5) * 8, cy + (random() - 0.5) * 8]));
    }
    const tris = flat(triangles);
    const { rings, stats } = unionOutline(tris, { lattice, tolerance: lattice });
    assert.equal(stats.openChains, 0, "seed " + seed + " left " + stats.openChains + " open chains");
    const wrong = disagreementFraction(rings, tris, boundsOf(tris), samples);
    assert.ok(wrong < 0.005,
      "seed " + seed + " disagrees with the sampling at " + (wrong * 100).toFixed(3) + " percent");
  }
});

test("timing: twenty thousand small triangles finish inside the guard", () => {
  const random = seeded(7);
  const triangles = [];
  for (let i = 0; i < 20000; i++) {
    const cx = random() * 1000;
    const cy = random() * 1000;
    triangles.push([0, 1, 2].map(() => [cx + (random() - 0.5) * 8, cy + (random() - 0.5) * 8]));
  }
  const started = Date.now();
  const { rings, stats } = unionOutline(flat(triangles), { lattice: 0.25, tolerance: 0.25 });
  const elapsed = Date.now() - started;
  assert.equal(stats.openChains, 0);
  assert.ok(rings.length > 100, "the mesh really produced outlines, got " + rings.length);
  assert.ok(elapsed < 30000, "the run took " + elapsed + " ms");
});