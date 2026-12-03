/**
 * Draw order from the real depth of the parts.
 *
 * The side view is a flat projection of a stack, so what a viewer sees of a
 * structure is its FRONT surface: the nearest point of that structure over
 * every spot. Ordering parts by their mean depth cannot express that. A
 * sphenoid wing reaches far forward while most of it sits deep, so its mean
 * lands in front of a cheekbone — the wing is then drawn last and its outline
 * covers the eye socket behind it.
 *
 * So two parts are compared only where their boxes overlap, at points spread
 * over the overlap, and each point asks a narrow question: which part's front
 * surface is nearer here? A part's front depth at a point is the maximum, over
 * its triangles that contain the point, of the barycentric interpolation of
 * that triangle's three corner depths — the nearest surface of the part at that
 * spot, taken from the real corner depths rather than from a per-part average.
 *
 * The votes over one overlap become one directed edge (farther -> nearer,
 * weighted by the vote difference), and a linear order is built from the edges
 * with the greedy feedback-arc heuristic of Eades, Lin and Smyth: sinks are
 * placed last, sources first, and when neither exists the node with the largest
 * (out weight - in weight) is moved to the front, which breaks a cycle. Pairs
 * that no sample could decide keep the base order — the parts by mean corner
 * depth — and every tie inside the heuristic is broken by a part's position in
 * that base order, so the same input always gives the same order.
 *
 * Both searches go through uniform grids instead of a nested loop over parts: a
 * grid over part bounding boxes finds the overlapping pairs, and each part gets
 * its own grid over its triangle bounding boxes, built the first time a sample
 * has to ask that part for its depth.
 *
 * Depth is the side-view Y axis: larger is nearer to the viewer, matching the
 * posed meshes the caller feeds in. Coordinates are SVG units, y down.
 */

/* Cells one part may occupy in the box grid before it is treated as a part that
 * covers everything; and one triangle before it is always checked. Sizes are
 * engineering choices: tunable, unverified. */
const PART_CELL_CAP = 4096;
const TRIANGLE_CELL_CAP = 256;
/* The box grid never grows past this many cells per axis, so a drawing of many
 * parts cannot build an unbounded hash. */
const GRID_SPAN = 512;
/* A sample on a triangle's border counts as inside it. */
const BORDER_TOL = 1e-9;
/* A triangle whose three corners sit on one line has no plane to interpolate. */
const AREA_EPS = 1e-12;

const isNumber = (value) => typeof value === "number" && Number.isFinite(value);

/** The sampling settings, checked once at the entry point. */
function readSettings(options) {
  if (options === null || options === undefined) return readSettings({});
  if (typeof options !== "object") throw new Error("depthOrder: options must be an object");
  const sampleUnits = options.sampleUnits === undefined ? 0.25 : options.sampleUnits;
  const maxSamples = options.maxSamples === undefined ? 48 : options.maxSamples;
  const epsilon = options.epsilon === undefined ? 1e-6 : options.epsilon;
  if (!isNumber(sampleUnits) || sampleUnits <= 0) {
    throw new Error("depthOrder: sampleUnits must be a positive number");
  }
  if (!isNumber(maxSamples) || maxSamples < 1) {
    throw new Error("depthOrder: maxSamples must be at least 1");
  }
  if (!isNumber(epsilon) || epsilon < 0) {
    throw new Error("depthOrder: epsilon must be a number from 0 up");
  }
  return { sampleUnits, maxSamples: Math.floor(maxSamples), epsilon };
}

/** The box a part's triangles cover, or null when the part carries no triangle. */
function boundsOf(tris) {
  if (!tris || typeof tris.length !== "number" || tris.length < 6) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i + 1 < tris.length; i += 2) {
    const x = tris[i];
    const y = tris[i + 1];
    if (!isNumber(x) || !isNumber(y)) continue;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  if (!isNumber(minX) || !isNumber(minY)) return null;
  return { minX, minY, maxX, maxY };
}

/** The mean of the finite corner depths; a part with no depth has none. */
function meanDepth(depths) {
  let sum = 0;
  let count = 0;
  for (let i = 0; i < depths.length; i++) {
    const depth = depths[i];
    if (!isNumber(depth)) continue;
    sum += depth;
    count += 1;
  }
  return count === 0 ? 0 : sum / count;
}

/**
 * One part, read and checked: its index, its flat triangle list, its flat corner
 * depths, its box and its mean corner depth. Missing or mismatched depths are
 * the caller's mistake, so they name the part.
 */
function readPart(part, index) {
  if (!part || typeof part !== "object") {
    throw new Error("depthOrder: part " + index + " is not an object");
  }
  const tris = part.tris && typeof part.tris.length === "number" ? part.tris : null;
  const triCount = tris ? Math.floor(tris.length / 6) : 0;
  const depths = part.depths;
  if (!depths || typeof depths.length !== "number") {
    throw new Error("depthOrder: part " + index + " has no depths");
  }
  if (depths.length !== triCount * 3) {
    throw new Error("depthOrder: part " + index + " has " + depths.length
      + " depths for " + triCount + " triangles, expected " + triCount * 3);
  }
  return {
    index,
    tris: tris || new Float64Array(0),
    depths,
    triCount,
    bounds: triCount > 0 ? boundsOf(tris) : null,
    mean: meanDepth(depths),
  };
}

/** Which cell a coordinate falls in, clamped to the grid. */
function cellCoord(value, min, size, count) {
  if (!(size > 0) || count < 2) return 0;
  const at = Math.floor((value - min) / size);
  if (at < 1) return 0;
  if (at >= count) return count - 1;
  return at;
}

/**
 * The pairs of parts whose boxes overlap with area. A grid over the boxes does
 * the finding: two overlapping boxes always share a cell, so walking one part's
 * cells is enough to see every candidate. A part that would touch too many cells
 * is compared against the whole set instead, which keeps the grid from growing
 * with the square of the drawing.
 */
function findOverlaps(models) {
  const live = models.filter((model) => model.bounds);
  if (live.length < 2) return [];

  let originX = Infinity;
  let originY = Infinity;
  let spanMaxX = -Infinity;
  let spanMaxY = -Infinity;
  const extents = [];
  for (const model of live) {
    const box = model.bounds;
    if (box.minX < originX) originX = box.minX;
    if (box.minY < originY) originY = box.minY;
    if (box.maxX > spanMaxX) spanMaxX = box.maxX;
    if (box.maxY > spanMaxY) spanMaxY = box.maxY;
    extents.push(Math.max(box.maxX - box.minX, box.maxY - box.minY));
  }
  extents.sort((a, b) => a - b);
  const median = extents[Math.floor(extents.length / 2)];
  const span = Math.sqrt(Math.max(spanMaxX - originX, 0) * Math.max(spanMaxY - originY, 0));
  const cellSize = Math.max(median, span / GRID_SPAN, 1e-9);

  const cells = new Map();
  const wide = [];
  for (const model of live) {
    const box = model.bounds;
    const cx0 = cellCoord(box.minX, originX, cellSize, GRID_SPAN);
    const cx1 = cellCoord(box.maxX, originX, cellSize, GRID_SPAN);
    const cy0 = cellCoord(box.minY, originY, cellSize, GRID_SPAN);
    const cy1 = cellCoord(box.maxY, originY, cellSize, GRID_SPAN);
    if ((cx1 - cx0 + 1) * (cy1 - cy0 + 1) > PART_CELL_CAP) {
      wide.push(model);
      continue;
    }
    for (let cy = cy0; cy <= cy1; cy++) {
      for (let cx = cx0; cx <= cx1; cx++) {
        const key = cy * GRID_SPAN + cx;
        const list = cells.get(key);
        if (list) list.push(model.index);
        else cells.set(key, [model.index]);
      }
    }
  }

  const pairs = [];
  const seen = new Set();
  const consider = (a, b) => {
    if (a === b) return;
    const lower = a < b ? a : b;
    const upper = a < b ? b : a;
    const key = lower * models.length + upper;
    if (seen.has(key)) return;
    const boxA = models[lower].bounds;
    const boxB = models[upper].bounds;
    if (!boxA || !boxB) return;
    /* Positive area only, so a shared border is not an overlap to sample. */
    if (!(Math.min(boxA.maxX, boxB.maxX) > Math.max(boxA.minX, boxB.minX))) return;
    if (!(Math.min(boxA.maxY, boxB.maxY) > Math.max(boxA.minY, boxB.minY))) return;
    seen.add(key);
    pairs.push([lower, upper]);
  };

  for (const model of live) {
    if (wide.includes(model)) continue;
    const box = model.bounds;
    const cx0 = cellCoord(box.minX, originX, cellSize, GRID_SPAN);
    const cx1 = cellCoord(box.maxX, originX, cellSize, GRID_SPAN);
    const cy0 = cellCoord(box.minY, originY, cellSize, GRID_SPAN);
    const cy1 = cellCoord(box.maxY, originY, cellSize, GRID_SPAN);
    for (let cy = cy0; cy <= cy1; cy++) {
      for (let cx = cx0; cx <= cx1; cx++) {
        const list = cells.get(cy * GRID_SPAN + cx);
        if (!list) continue;
        for (const other of list) consider(model.index, other);
      }
    }
  }
  for (const model of wide) {
    for (const other of live) consider(model.index, other.index);
  }
  return pairs;
}

/** A grid over one part's triangle boxes, built the first time it is asked. */
function buildTriangleIndex(part) {
  const { tris, bounds, triCount } = part;
  const width = bounds.maxX - bounds.minX;
  const height = bounds.maxY - bounds.minY;
  const per = Math.max(1, Math.ceil(Math.sqrt(triCount)));
  const nx = width > 0 ? per : 1;
  const ny = height > 0 ? per : 1;
  const cellW = width > 0 ? width / nx : 0;
  const cellH = height > 0 ? height / ny : 0;
  const cells = new Map();
  const wide = [];
  for (let t = 0; t < triCount; t++) {
    const at = t * 6;
    let minX = tris[at];
    let maxX = minX;
    let minY = tris[at + 1];
    let maxY = minY;
    for (let corner = 1; corner < 3; corner++) {
      const x = tris[at + corner * 2];
      const y = tris[at + corner * 2 + 1];
      if (!isNumber(x) || !isNumber(y)) continue;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    if (!isNumber(minX) || !isNumber(minY)) continue;
    const cx0 = cellCoord(minX, bounds.minX, cellW, nx);
    const cx1 = cellCoord(maxX, bounds.minX, cellW, nx);
    const cy0 = cellCoord(minY, bounds.minY, cellH, ny);
    const cy1 = cellCoord(maxY, bounds.minY, cellH, ny);
    if ((cx1 - cx0 + 1) * (cy1 - cy0 + 1) > TRIANGLE_CELL_CAP) {
      wide.push(t);
      continue;
    }
    for (let cy = cy0; cy <= cy1; cy++) {
      for (let cx = cx0; cx <= cx1; cx++) {
        const key = cy * nx + cx;
        const list = cells.get(key);
        if (list) list.push(t);
        else cells.set(key, [t]);
      }
    }
  }
  return { nx, ny, cellW, cellH, bounds, cells, wide };
}

/**
 * The interpolated depth of one triangle at (x, y), or null when the point is
 * outside it (its border counts as inside) or the triangle has no area.
 */
function triangleDepthAt(part, t, x, y) {
  const tris = part.tris;
  const depths = part.depths;
  const at = t * 6;
  const x0 = tris[at];
  const y0 = tris[at + 1];
  const x1 = tris[at + 2];
  const y1 = tris[at + 3];
  const x2 = tris[at + 4];
  const y2 = tris[at + 5];
  const den = (x1 - x0) * (y2 - y0) - (x2 - x0) * (y1 - y0);
  if (!(Math.abs(den) > AREA_EPS)) return null;
  const w1 = ((x - x0) * (y2 - y0) - (x2 - x0) * (y - y0)) / den;
  const w2 = ((x1 - x0) * (y - y0) - (x - x0) * (y1 - y0)) / den;
  const w0 = 1 - w1 - w2;
  if (w0 < -BORDER_TOL || w1 < -BORDER_TOL || w2 < -BORDER_TOL) return null;
  const d0 = depths[t * 3];
  const d1 = depths[t * 3 + 1];
  const d2 = depths[t * 3 + 2];
  if (!isNumber(d0) || !isNumber(d1) || !isNumber(d2)) return null;
  return w0 * d0 + w1 * d1 + w2 * d2;
}

/**
 * A part's front depth at (x, y): the nearest of the triangles that contain the
 * point. Null means the part has nothing to say there.
 */
function frontDepthAt(part, x, y, indexes) {
  if (!part.bounds) return null;
  let index = indexes[part.index];
  if (index === null || index === undefined) {
    index = buildTriangleIndex(part);
    indexes[part.index] = index;
  }
  let best = null;
  const cx = cellCoord(x, index.bounds.minX, index.cellW, index.nx);
  const cy = cellCoord(y, index.bounds.minY, index.cellH, index.ny);
  const list = index.cells.get(cy * index.nx + cx);
  if (list) {
    for (const t of list) {
      const depth = triangleDepthAt(part, t, x, y);
      if (depth !== null && (best === null || depth > best)) best = depth;
    }
  }
  for (const t of index.wide) {
    const depth = triangleDepthAt(part, t, x, y);
    if (depth !== null && (best === null || depth > best)) best = depth;
  }
  return best;
}

/**
 * One overlapping pair as votes: how often each part was the nearer one over a
 * regular grid of points on the shared box. A pair whose votes are equal keeps
 * no edge — the samples saw no winner.
 */
function decidePair(partA, partB, settings, indexes) {
  const ix0 = Math.max(partA.bounds.minX, partB.bounds.minX);
  const ix1 = Math.min(partA.bounds.maxX, partB.bounds.maxX);
  const iy0 = Math.max(partA.bounds.minY, partB.bounds.minY);
  const iy1 = Math.min(partA.bounds.maxY, partB.bounds.maxY);
  const width = ix1 - ix0;
  const height = iy1 - iy0;
  const step = Math.max(settings.sampleUnits, Math.max(width, height) / settings.maxSamples);
  const nx = Math.min(settings.maxSamples, Math.max(1, Math.ceil(width / step)));
  const ny = Math.min(settings.maxSamples, Math.max(1, Math.ceil(height / step)));
  let votesA = 0;
  let votesB = 0;
  for (let j = 0; j < ny; j++) {
    const y = iy0 + ((j + 0.5) * height) / ny;
    for (let i = 0; i < nx; i++) {
      const x = ix0 + ((i + 0.5) * width) / nx;
      const depthA = frontDepthAt(partA, x, y, indexes);
      if (depthA === null) continue;
      const depthB = frontDepthAt(partB, x, y, indexes);
      if (depthB === null) continue;
      const delta = depthA - depthB;
      if (delta > settings.epsilon) votesA += 1;
      else if (delta < -settings.epsilon) votesB += 1;
    }
  }
  if (votesA === votesB) return null;
  const aNearer = votesA > votesB;
  return {
    far: aNearer ? partB.index : partA.index,
    near: aNearer ? partA.index : partB.index,
    weight: Math.abs(votesA - votesB),
  };
}

/**
 * A linear order that respects the decided edges, by the greedy feedback-arc
 * heuristic of Eades, Lin and Smyth: place sinks at the back, sources at the
 * front, and when a cycle leaves neither, take the node with the largest
 * (out weight - in weight) and start over — that removal is one broken cycle.
 */
function orderFromEdges(count, basePos, edges) {
  const out = new Array(count);
  const into = new Array(count);
  for (let i = 0; i < count; i++) {
    out[i] = [];
    into[i] = [];
  }
  const outCount = new Int32Array(count);
  const inCount = new Int32Array(count);
  const outWeight = new Float64Array(count);
  const inWeight = new Float64Array(count);
  for (const edge of edges) {
    out[edge.far].push(edge);
    into[edge.near].push(edge);
    outCount[edge.far] += 1;
    inCount[edge.near] += 1;
    outWeight[edge.far] += edge.weight;
    inWeight[edge.near] += edge.weight;
  }

  const removed = new Uint8Array(count);
  const result = new Array(count);
  let front = 0;
  let back = count - 1;
  let left = count;
  let cycles = 0;

  const remove = (node) => {
    removed[node] = 1;
    for (const edge of out[node]) {
      inCount[edge.near] -= 1;
      inWeight[edge.near] -= edge.weight;
    }
    for (const edge of into[node]) {
      outCount[edge.far] -= 1;
      outWeight[edge.far] -= edge.weight;
    }
    outCount[node] = 0;
    inCount[node] = 0;
  };

  while (left > 0) {
    let pick = -1;
    for (let node = 0; node < count; node++) {
      if (removed[node] || outCount[node] !== 0) continue;
      if (pick === -1 || basePos[node] > basePos[pick]) pick = node;
    }
    if (pick !== -1) {
      remove(pick);
      result[back] = pick;
      back -= 1;
      left -= 1;
      continue;
    }
    for (let node = 0; node < count; node++) {
      if (removed[node] || inCount[node] !== 0) continue;
      if (pick === -1 || basePos[node] < basePos[pick]) pick = node;
    }
    if (pick !== -1) {
      remove(pick);
      result[front] = pick;
      front += 1;
      left -= 1;
      continue;
    }
    let bestDelta = -Infinity;
    for (let node = 0; node < count; node++) {
      if (removed[node]) continue;
      const delta = outWeight[node] - inWeight[node];
      if (pick === -1 || delta > bestDelta || (delta === bestDelta && basePos[node] < basePos[pick])) {
        pick = node;
        bestDelta = delta;
      }
    }
    cycles += 1;
    remove(pick);
    result[front] = pick;
    front += 1;
    left -= 1;
  }
  return { order: result, cycles };
}

/**
 * The drawing order of the parts, far to near.
 *
 * `parts` is a list of `{ tris, depths }`: `tris` holds six numbers per triangle
 * (x0, y0, x1, y1, x2, y2, SVG units, y down) and `depths` holds the three
 * corner depths of each triangle, larger being nearer. The result is the part
 * indices in drawing order and a count of what the decision rested on.
 */
export function depthOrder(parts, options = {}) {
  const settings = readSettings(options);
  if (!Array.isArray(parts)) throw new Error("depthOrder: parts must be an array");
  const count = parts.length;
  const stats = { parts: count, overlappingPairs: 0, decidedPairs: 0, cycles: 0 };
  if (count === 0) return { order: [], stats };

  const models = parts.map((part, index) => readPart(part, index));

  /* The base sequence: mean corner depth, ties kept in index order. It is both
   * the fallback for pairs without evidence and the tie-break everywhere else. */
  const baseOrder = models.map((model) => model.index)
    .sort((a, b) => (models[a].mean - models[b].mean) || (a - b));
  const basePos = new Int32Array(count);
  for (let at = 0; at < baseOrder.length; at++) basePos[baseOrder[at]] = at;

  if (count === 1) return { order: [0], stats };

  const pairs = findOverlaps(models);
  stats.overlappingPairs = pairs.length;
  const indexes = new Array(count);
  const edges = [];
  for (const [a, b] of pairs) {
    const decided = decidePair(models[a], models[b], settings, indexes);
    if (decided) edges.push(decided);
  }
  stats.decidedPairs = edges.length;

  const ordered = orderFromEdges(count, basePos, edges);
  stats.cycles = ordered.cycles;
  return { order: ordered.order, stats };
}