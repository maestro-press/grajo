/**
 * Ramble anatomy pipeline — the draw order of the parts, from their real depth.
 *
 * These are synthetic parts in SVG units: a flat triangle list per part, plus
 * the depth of each corner (larger is nearer). What is asked of the module is
 * that the overlap decides a pair, not the mean depth of a part, so the cases
 * below are built around that difference: a part whose mean says "far" while
 * its front surface is nearer over most of an overlap, a tilted part that is
 * nearer on one side of a crossing line than the other, and a set of three
 * parts that no linear order can satisfy.
 *
 * Everything here is synthetic: no source model, no Blender, no network.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { depthOrder } from "../scripts/ramble-anatomy/lib/order.mjs";

/**
 * A part from a quad of corners, each corner carrying a depth: two triangles,
 * split on the diagonal from the first corner to the third.
 */
function quad(corners, depthOf) {
  const tris = [];
  const depths = [];
  for (const triangle of [[corners[0], corners[1], corners[2]], [corners[0], corners[2], corners[3]]]) {
    for (const corner of triangle) {
      tris.push(corner[0], corner[1]);
      depths.push(depthOf(corner));
    }
  }
  return { tris: Float64Array.from(tris), depths: Float64Array.from(depths) };
}

/** A rectangle as a part, with one depth for all four corners. */
const flat = (x0, y0, x1, y1, depth) =>
  quad([[x0, y0], [x1, y0], [x1, y1], [x0, y1]], () => depth);

/** The mean corner depth, the number a mean-based order would sort a part by. */
const meanDepth = (part) => part.depths.reduce((total, depth) => total + depth, 0) / part.depths.length;

/** A small deterministic generator, so a random set is the same set on every run. */
function lcg(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

/** Parts of a random size, place and tilt, for the cost and permutation cases. */
function randomParts(count, seed, { span = 120, sizeMax = 8 } = {}) {
  const rand = lcg(seed);
  const parts = [];
  for (let i = 0; i < count; i++) {
    const width = 1 + rand() * (sizeMax - 1);
    const height = 1 + rand() * (sizeMax - 1);
    const x = rand() * span;
    const y = rand() * span;
    const base = rand() * 10;
    const tilt = (rand() * 4) - 2;
    parts.push(quad(
      [[x, y], [x + width, y], [x + width, y + height], [x, y + height]],
      (corner) => base + (tilt * (corner[0] - x)) / width,
    ));
  }
  return parts;
}

/** `order` is a permutation of 0..n-1. */
function assertPermutation(order, count) {
  assert.equal(order.length, count, "the order names every part");
  const sorted = [...order].sort((a, b) => a - b);
  assert.deepEqual(sorted, Array.from({ length: count }, (unused, i) => i), "and none of them twice");
}

test("order: the overlap decides a pair, not the mean depth", () => {
  /* The near square reads deep only where it overlaps; one corner of it, far
   * outside the overlap, is deep enough to drag its mean below the other's. */
  const nearPart = quad([[2, 0], [12, 0], [12, 10], [2, 10]], (corner) =>
    (corner[0] === 12 && corner[1] === 10 ? -2 : 7));
  const farPart = flat(0, 6, 4, 10, 5);

  assert.ok(meanDepth(nearPart) < meanDepth(farPart),
    "the near part has the lower mean: " + meanDepth(nearPart) + " vs " + meanDepth(farPart));

  const straight = depthOrder([farPart, nearPart]);
  const swapped = depthOrder([nearPart, farPart]);

  assert.equal(straight.stats.decidedPairs, 1, "the one overlap has a winner");
  assert.equal(straight.order.length, 2);
  assert.equal(straight.order[1], 1, "the near part of the second input is drawn last");
  assert.equal(swapped.order[1], 0, "and of the first input too");

  /* The same drawn structures, whatever order the caller lists them in. */
  assert.equal(straight.order[0], 0, "the far part is drawn first");
  assert.equal(swapped.order[0], 1);
});

test("order: a tilted part is judged by its interpolated depth across the overlap", () => {
  /* A wide square tilted from depth 0 on its left edge to 10 on its right,
   * and a narrower flat one on top of its right end. They cross where the tilt
   * reaches 7: the flat part is nearer on the left of that line, the tilted one
   * on the right, and the larger area on the right wins. */
  const tilted = quad([[0, 0], [10, 0], [10, 10], [0, 10]], (corner) => corner[0]);
  const flatPart = flat(6, 0, 10, 10, 7);

  assert.ok(meanDepth(tilted) < meanDepth(flatPart), "the mean would put the tilted part in front");

  const { order, stats } = depthOrder([tilted, flatPart]);
  assert.equal(stats.overlappingPairs, 1);
  assert.equal(stats.decidedPairs, 1, "the crossing line leaves a winner");
  assert.deepEqual(order, [1, 0], "the part that is nearer over the larger area is drawn last");

  /* The reverse tilt flips the winner, and the larger area still decides. */
  const reversed = quad([[0, 0], [10, 0], [10, 10], [0, 10]], (corner) => 10 - corner[0]);
  const other = flat(6, 0, 10, 10, 7);
  const second = depthOrder([reversed, other]);
  assert.deepEqual(second.order, [0, 1], "the flat part is nearer where the tilt falls below it");
  assert.equal(second.stats.decidedPairs, 1);
});

test("order: parts that do not overlap keep their mean-depth order", () => {
  const parts = [flat(0, 0, 4, 4, 3), flat(10, 0, 14, 4, 1), flat(20, 0, 24, 4, 2)];
  const { order, stats } = depthOrder(parts);
  assert.equal(stats.overlappingPairs, 0);
  assert.equal(stats.decidedPairs, 0);
  assert.equal(stats.cycles, 0);
  assert.deepEqual(order, [1, 2, 0], "sorted by mean corner depth, nearest last");
});

test("order: parts that only share a border are not an overlap", () => {
  const left = flat(0, 0, 10, 10, 1);
  const right = flat(10, 0, 20, 10, 9);
  const { order, stats } = depthOrder([left, right]);
  assert.equal(stats.overlappingPairs, 0, "a shared edge has no area to sample");
  assert.deepEqual(order, [0, 1]);
  assertPermutation(order, 2);

  /* The same along the other axis, and with a third part touching both. */
  const below = flat(0, 10, 20, 20, 5);
  const stacked = depthOrder([left, right, below]);
  assertPermutation(stacked.order, 3);
});

test("order: a three-part cycle gives a permutation, a broken cycle and the same answer again", () => {
  /* Three parts over one box, each with three vertical bands: in band one the
   * first is nearest, in band two the second, in band three the third. The
   * bands are 30%, 30% and 40% of the width, so each pair has a majority:
   * first over second, second over third, third over first. */
  const bandedPart = (depths) => {
    const tris = [];
    const corners = [];
    const edges = [0, 3, 6, 10];
    for (let band = 0; band < 3; band++) {
      const x0 = edges[band];
      const x1 = edges[band + 1];
      const depth = depths[band];
      for (const triangle of [
        [[x0, 0], [x1, 0], [x1, 10]],
        [[x0, 0], [x1, 10], [x0, 10]],
      ]) {
        for (const corner of triangle) {
          tris.push(corner[0], corner[1]);
          corners.push(depth);
        }
      }
    }
    return { tris: Float64Array.from(tris), depths: Float64Array.from(corners) };
  };
  const parts = [bandedPart([9, 1, 5]), bandedPart([5, 9, 1]), bandedPart([1, 5, 9])];

  const first = depthOrder(parts);
  assertPermutation(first.order, 3);
  assert.equal(first.stats.overlappingPairs, 3, "every pair shares the box");
  assert.equal(first.stats.decidedPairs, 3, "and each pair has a winner");
  assert.ok(first.stats.cycles >= 1, "the winners form a cycle, got " + first.stats.cycles);

  const second = depthOrder(parts);
  assert.deepEqual(second.order, first.order, "the same parts give the same order");
  assert.equal(second.stats.cycles, first.stats.cycles);
});

test("order: a part without depths is refused, and the error names the part", () => {
  const parts = [flat(0, 0, 4, 4, 1), { tris: Float64Array.from([0, 0, 1, 0, 1, 1]) }];
  assert.throws(() => depthOrder(parts), /part 1\b/);

  const short = [flat(0, 0, 4, 4, 1), { tris: Float64Array.from([0, 0, 1, 0, 1, 1]), depths: Float64Array.from([1, 2]) }];
  assert.throws(() => depthOrder(short), /part 1\b/);

  const empty = depthOrder([]);
  assert.deepEqual(empty.order, []);
  assert.deepEqual(empty.stats, { parts: 0, overlappingPairs: 0, decidedPairs: 0, cycles: 0 });
});

test("order: 700 small random parts stay well inside the time budget", () => {
  const parts = randomParts(700, 20240607, { span: 40, sizeMax: 14 });
  const started = performance.now();
  const { order, stats } = depthOrder(parts);
  const elapsed = performance.now() - started;
  assertPermutation(order, 700);
  assert.equal(stats.parts, 700);
  assert.ok(stats.overlappingPairs > 0, "the set really has overlaps to decide");
  assert.ok(elapsed < 20000, "700 parts took " + Math.round(elapsed) + " ms");
});

test("order: the order is always a permutation of the parts given", () => {
  const sizes = [0, 1, 2, 5, 13, 40];
  for (let seed = 0; seed < sizes.length; seed++) {
    const parts = randomParts(sizes[seed], 1000 + seed * 7, { span: 40, sizeMax: 14 });
    const { order, stats } = depthOrder(parts);
    assertPermutation(order, parts.length);
    assert.equal(stats.parts, parts.length);
  }

  /* Dense: every part lies inside one small box, so most pairs overlap. */
  const dense = randomParts(25, 77, { span: 6, sizeMax: 14 });
  assertPermutation(depthOrder(dense).order, dense.length);
});