/**
 * Vector outline of a projected mesh: the boundary of the union of its
 * triangles.
 *
 * The outline of a part is the boundary of the union of its projected
 * triangles, built in the plane from the projected geometry itself. Every
 * vertex is first snapped to a lattice, so all of the geometry below is exact
 * integer arithmetic.
 *
 * The plane is cut into vertical slabs at the sorted distinct vertex x values
 * and swept from left to right. A triangle is active from its smallest to its
 * largest x. Inside that span its cross-section is bounded by two of its own
 * edges, evaluated at the probe x from the same two endpoint integers in the
 * same canonical order (smaller x first, ties by smaller y), so the same edge
 * gives a bit-identical value in the slab on either side of a vertex. The
 * active cross-sections are merged into vertical intervals, merging two whose
 * gap is at most half a lattice unit, and each merged interval remembers which
 * edge holds its lowest bottom and which holds its highest top. A slab whose
 * two ends agree on the interval count and on those edges is crossed by nothing
 * inside, so it is emitted as exact trapezoids: its bottom edge
 * (x0, lo0) -> (x1, lo1) and its top edge (x1, hi1) -> (x0, hi0), directed so
 * that the covered region is on their LEFT. A slab whose ends disagree is split
 * at its midpoint, recursively, until both halves agree or it is one lattice
 * unit wide; the last one takes its middle cross-section for both ends and is
 * counted in `unresolvedSlabs`. Where a slab shows an interval at a boundary
 * that its neighbour does not, the difference becomes a vertical piece: upward
 * when only the left side covers it, downward when only the right side does.
 * The directed pieces chain into closed rings through their exact integer
 * endpoints (a vertex has as many pieces in as out, so a chain closes), taking
 * the most-left turn where several leave a vertex. Collinear intermediate
 * points are removed exactly, then Douglas-Peucker simplifies.
 *
 * Guarantee: the union boundary is built exactly from the snapped triangles'
 * own edges (no sampling, no raster, no probe points); inside a slab the
 * boundary is exactly an edge of one triangle; endpoints are rounded to the
 * lattice (error at most lattice * sqrt(2) / 2); a slab whose boundary edges
 * cross is split until each half is crossing-free or one lattice unit wide;
 * simplification keeps every vertex within `tolerance` of the unsimplified
 * ring.
 *
 * Orientation. Every ring keeps the covered region on its left, so an outer
 * boundary and a hole run opposite ways. `ringArea` is the signed shoelace
 * area: a ring with a positive area runs counter-clockwise in a y-up frame, a
 * hole runs the other way. Consumers draw the rings of one part together with
 * fill-rule evenodd, so the sign only has to be consistent, and every ring is
 * implicitly closed (the first point is not repeated at the end).
 *
 * The rings are a subset of the unsimplified ring's vertices: Douglas-Peucker
 * keeps input vertices, so the drawing can never drift further than `tolerance`
 * from it.
 */

/* The snapping and the exact collinear tests stay exact while coordinate
 * products fit in 2^53, which holds while the projection spans less than ~9e7
 * lattice units. */
const MAX_COORD = 9e7;
/* How deep a slab may be halved before it is taken as it is. A slab one
 * lattice unit wide is already handled below this, so the cap only guards
 * against a degenerate extent. */
const MAX_SPLIT_DEPTH = 40;
/* Two cross-sections at most this many lattice units apart are merged into one
 * interval: triangles that share an edge, and the one-ulp difference between
 * two evaluations of the same edge, always merge. Half a lattice unit is inside
 * the lattice's own resolution, so no geometry above that resolution is lost. */
const MERGE_GAP = 0.5;

/**
 * Step 1: snap every triangle to the lattice, dropping the ones that collapse.
 */
function snapTriangles(tris, lattice) {
  if (!tris || typeof tris.length !== "number") {
    throw new Error("unionOutline: tris must be a flat list of numbers, six per triangle");
  }
  const count = Math.floor(tris.length / 6);
  const snapped = [];
  let degenerateDropped = 0;
  let maxAbs = 0;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const corners = new Float64Array(6);
  for (let t = 0; t < count; t++) {
    const at = t * 6;
    for (let k = 0; k < 6; k++) {
      const raw = tris[at + k];
      if (typeof raw !== "number" || !Number.isFinite(raw)) {
        throw new Error("unionOutline: triangle " + t + " has a coordinate that is not a finite number");
      }
      const value = Math.round(raw / lattice);
      const magnitude = value < 0 ? -value : value;
      if (magnitude > maxAbs) maxAbs = magnitude;
      corners[k] = value;
    }
    for (let k = 0; k < 6; k += 2) {
      if (corners[k] < minX) minX = corners[k];
      if (corners[k] > maxX) maxX = corners[k];
      if (corners[k + 1] < minY) minY = corners[k + 1];
      if (corners[k + 1] > maxY) maxY = corners[k + 1];
    }
    const area2 = (corners[2] - corners[0]) * (corners[5] - corners[1]) -
      (corners[3] - corners[1]) * (corners[4] - corners[0]);
    if (area2 === 0) {
      degenerateDropped += 1;
      continue;                                    // covers nothing after snapping
    }
    for (let k = 0; k < 6; k++) snapped.push(corners[k]);
  }
  const span = Math.max(maxX - minX, maxY - minY);
  if (maxAbs > MAX_COORD || span > MAX_COORD) {
    throw new Error("unionOutline: the projection reaches " + Math.max(maxAbs, span) + " lattice units, past the " +
      MAX_COORD + " where the integer arithmetic stays exact — use a larger lattice");
  }
  return { tris: snapped, triangles: count, degenerateDropped };
}

/**
 * Step 2: every triangle as one or two x-monotone sub-ranges.
 *
 * The vertices are sorted by x (ties by y) into a, b, c. Over [a.x, b.x] the
 * cross-section is bounded by the edges a-b and a-c, over [b.x, c.x] by b-c and
 * a-c; a sub-range of zero width contributes nothing, which is also how a
 * vertical edge (a.x == b.x) is handled. Every edge is stored from its smaller
 * x end (ties by the smaller y), so it evaluates identically from either side.
 */
function buildRanges(tris) {
  const triangles = Math.floor(tris.length / 6);
  const startX = new Int32Array(triangles * 2);
  const endX = new Int32Array(triangles * 2);
  const edges = new Int32Array(triangles * 16);
  const pair = new Int32Array(8);
  let count = 0;

  const addRange = (x0, x1, ax, ay, bx, by, cx, cy) => {
    let at = 0;
    const put = (px, py, qx, qy) => {
      if (qx < px || (qx === px && qy < py)) {
        pair[at] = qx; pair[at + 1] = qy; pair[at + 2] = px; pair[at + 3] = py;
      } else {
        pair[at] = px; pair[at + 1] = py; pair[at + 2] = qx; pair[at + 3] = qy;
      }
      at += 4;
    };
    put(ax, ay, bx, by);
    put(ax, ay, cx, cy);
    startX[count] = x0;
    endX[count] = x1;
    const base = count * 8;
    for (let k = 0; k < 8; k++) edges[base + k] = pair[k];
    count += 1;
  };

  for (let t = 0; t < triangles; t++) {
    const at = t * 6;
    let ax = tris[at], ay = tris[at + 1];
    let bx = tris[at + 2], by = tris[at + 3];
    let cx = tris[at + 4], cy = tris[at + 5];
    if (bx < ax || (bx === ax && by < ay)) {
      let tx = ax, ty = ay; ax = bx; ay = by; bx = tx; by = ty;
    }
    if (cx < bx || (cx === bx && cy < by)) {
      let tx = bx, ty = by; bx = cx; by = cy; cx = tx; cy = ty;
    }
    if (bx < ax || (bx === ax && by < ay)) {
      let tx = ax, ty = ay; ax = bx; ay = by; bx = tx; by = ty;
    }
    if (ax === cx) continue;                       // zero width after snapping
    if (ax < bx) addRange(ax, bx, ax, ay, bx, by, cx, cy);   // edges a-b, a-c (pivot a)
    if (bx < cx) addRange(bx, cx, cx, cy, bx, by, ax, ay);   // edges c-b, c-a (pivot c)
  }
  return { count, startX, endX, edges };
}

/* --------------------------------- edges --------------------------------- */

/** The two stored edges of one sub-range are slots 2 * range and 2 * range + 1. */
function edgeValueAt(edges, slot, x) {
  const at = slot * 4;
  const ax = edges[at], ay = edges[at + 1], bx = edges[at + 2], by = edges[at + 3];
  if (bx === ax) return ay;
  return ay + ((by - ay) * (x - ax)) / (bx - ax);
}

/** Rise over run; every stored edge has bx > ax, so the divisor is positive. */
function edgeSlopeOf(edges, slot) {
  const at = slot * 4;
  const bx = edges[at + 2], ax = edges[at];
  if (bx === ax) return 0;
  return (edges[at + 3] - edges[at + 1]) / (bx - ax);
}

/**
 * Edge identity is the edge itself, not the triangle it came from: coincident
 * edges of duplicated or subdivided triangles are the same boundary edge.
 */
function sameEdge(edges, first, second) {
  if (first === second) return true;
  const a = first * 4;
  const b = second * 4;
  return edges[a] === edges[b] && edges[a + 1] === edges[b + 1] &&
    edges[a + 2] === edges[b + 2] && edges[a + 3] === edges[b + 3];
}

function compareEdges(edges, first, second) {
  const a = first * 4;
  const b = second * 4;
  for (let k = 0; k < 4; k++) {
    const difference = edges[a + k] - edges[b + k];
    if (difference !== 0) return difference;
  }
  return 0;
}

/* --------------------------------- probes --------------------------------- */

/** The scratch buffers one outline run reuses for its probes. */
function makeScratch() {
  return {
    lo: [], hi: [], loEdge: [], hiEdge: [], loSlope: [], hiSlope: [], order: [],
  };
}

/**
 * Step 3: the merged vertical intervals of the active sub-ranges at x.
 *
 * `side` is 1 at a slab's left end (the slab's interior lies to the right), -1
 * at its right end, and 0 strictly inside, where no sub-range ends and so no
 * cross-section can collapse to a single point.
 */
function probeIntervals(edges, active, x, side, scratch) {
  const { lo, hi, loEdge, hiEdge, loSlope, hiSlope, order } = scratch;
  const count = active.length;
  for (let i = 0; i < count; i++) {
    const first = active[i] * 2;
    const second = first + 1;
    const firstY = edgeValueAt(edges, first, x);
    const secondY = edgeValueAt(edges, second, x);
    const firstSlope = edgeSlopeOf(edges, first);
    const secondSlope = edgeSlopeOf(edges, second);
    let firstIsLower;
    if (firstY < secondY) firstIsLower = true;
    else if (secondY < firstY) firstIsLower = false;
    /* Both edges end at this x, so the cross-section is that single point: the
     * edge that bounds it inside the slab is the one that turns away from it,
     * the smaller slope to the right and the larger one to the left. */
    else firstIsLower = side < 0 ? firstSlope > secondSlope : firstSlope < secondSlope;
    if (firstIsLower) {
      lo[i] = firstY; loEdge[i] = first; loSlope[i] = firstSlope;
      hi[i] = secondY; hiEdge[i] = second; hiSlope[i] = secondSlope;
    } else {
      lo[i] = secondY; loEdge[i] = second; loSlope[i] = secondSlope;
      hi[i] = firstY; hiEdge[i] = first; hiSlope[i] = firstSlope;
    }
    order[i] = i;
  }
  order.length = count;
  order.sort((p, q) => (lo[p] - lo[q]) || (hi[p] - hi[q]) ||
    compareEdges(edges, loEdge[p], loEdge[q]) || compareEdges(edges, hiEdge[p], hiEdge[q]));

  const merged = [];
  for (let k = 0; k < count; k++) {
    const i = order[k];
    const last = merged.length > 0 ? merged[merged.length - 1] : null;
    if (last && lo[i] <= last.hi + MERGE_GAP) {
      if (hi[i] > last.hi) {
        last.hi = hi[i]; last.hiEdge = hiEdge[i]; last.hiSlope = hiSlope[i];
      } else if (hi[i] === last.hi) {
        /* The top that bounds the union inside the slab wins the tie: the
         * larger slope to the right, the smaller one to the left. */
        const better = side < 0 ? hiSlope[i] < last.hiSlope : hiSlope[i] > last.hiSlope;
        if (better) { last.hiEdge = hiEdge[i]; last.hiSlope = hiSlope[i]; }
      }
      if (lo[i] === last.lo) {
        const better = side < 0 ? loSlope[i] > last.loSlope : loSlope[i] < last.loSlope;
        if (better) { last.loEdge = loEdge[i]; last.loSlope = loSlope[i]; }
      }
    } else {
      merged.push({
        lo: lo[i], hi: hi[i], loEdge: loEdge[i], hiEdge: hiEdge[i],
        loSlope: loSlope[i], hiSlope: hiSlope[i],
      });
    }
  }
  for (const interval of merged) {
    interval.lo = Math.round(interval.lo);
    interval.hi = Math.round(interval.hi);
  }
  return merged;
}

/** Do the two ends of a slab show the same intervals, bounded by the same edges? */
function sameIntervals(edges, a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (!sameEdge(edges, a[i].loEdge, b[i].loEdge)) return false;
    if (!sameEdge(edges, a[i].hiEdge, b[i].hiEdge)) return false;
  }
  return true;
}

/* ------------------------------- the sweep ------------------------------- */

/** The directed pieces in flat arrays: a full-body mesh makes millions of them. */
function makePieces() {
  const capacity = 1024;
  return {
    count: 0, capacity,
    ax: new Int32Array(capacity), ay: new Int32Array(capacity),
    bx: new Int32Array(capacity), by: new Int32Array(capacity),
  };
}

function growPieces(pieces) {
  const capacity = pieces.capacity * 2;
  const ax = new Int32Array(capacity);
  const ay = new Int32Array(capacity);
  const bx = new Int32Array(capacity);
  const by = new Int32Array(capacity);
  ax.set(pieces.ax);
  ay.set(pieces.ay);
  bx.set(pieces.bx);
  by.set(pieces.by);
  pieces.capacity = capacity;
  pieces.ax = ax;
  pieces.ay = ay;
  pieces.bx = bx;
  pieces.by = by;
}

/** One directed boundary piece; the covered region is on its left. */
function addPiece(state, ax, ay, bx, by) {
  if (ax === bx && ay === by) return;              // nothing to draw or to chain
  const pieces = state.pieces;
  if (pieces.count === pieces.capacity) growPieces(pieces);
  const i = pieces.count++;
  pieces.ax[i] = ax;
  pieces.ay[i] = ay;
  pieces.bx[i] = bx;
  pieces.by[i] = by;
}

/**
 * The integer parts of `from` that `to` does not cover, as ylo, yhi pairs.
 * Both lists are merged intervals, so they are sorted and never overlap.
 */
function uncoveredParts(from, to) {
  const parts = [];
  for (const interval of from) {
    let y = interval.lo;
    const end = interval.hi;
    for (const cover of to) {
      if (cover.hi <= y) continue;
      if (cover.lo >= end) break;
      if (cover.lo > y) parts.push(y, cover.lo);
      if (cover.hi > y) y = cover.hi;
      if (y >= end) break;
    }
    if (y < end) parts.push(y, end);
  }
  return parts;
}

/**
 * Step 5: the vertical pieces at one slab boundary. What only the left side
 * covers runs upward (the covered region stays on the left of the direction),
 * what only the right side covers runs downward.
 */
function addVerticalPieces(state, x, left, right) {
  const upward = uncoveredParts(left, right);
  for (let i = 0; i < upward.length; i += 2) addPiece(state, x, upward[i], x, upward[i + 1]);
  const downward = uncoveredParts(right, left);
  for (let i = 0; i < downward.length; i += 2) addPiece(state, x, downward[i + 1], x, downward[i]);
}

/**
 * Emit one leaf slab and connect its interval sets to its left neighbour's, so
 * the vertical pieces of the boundary at that x are known.
 */
function closeSlab(state, x0, x1, left, right) {
  const previous = state.previous;
  if (previous) addVerticalPieces(state, previous.x1, previous.right, left);
  else addVerticalPieces(state, x0, [], left);
  state.previous = { x1, right };
}

/** Steps 4 and 5: trapezoids of one slab, split until its ends agree. */
function resolveSlab(state, x0, x1, active, depth, left, right) {
  const leftIntervals = left || probeIntervals(state.edges, active, x0, 1, state.scratch);
  const rightIntervals = right || probeIntervals(state.edges, active, x1, -1, state.scratch);
  if (sameIntervals(state.edges, leftIntervals, rightIntervals)) {
    for (let i = 0; i < leftIntervals.length; i++) {
      addPiece(state, x0, leftIntervals[i].lo, x1, rightIntervals[i].lo);
      addPiece(state, x1, rightIntervals[i].hi, x0, leftIntervals[i].hi);
    }
    closeSlab(state, x0, x1, leftIntervals, rightIntervals);
    return;
  }
  const mid = Math.round((x0 + x1) / 2);
  if (mid === x0 || mid === x1 || depth >= MAX_SPLIT_DEPTH) {
    /* One lattice unit wide and still the two ends disagree: take the middle
     * cross-section for both ends, so the sliver becomes a plain rectangle. */
    const middle = probeIntervals(state.edges, active, (x0 + x1) / 2, 0, state.scratch);
    for (let i = 0; i < middle.length; i++) {
      addPiece(state, x0, middle[i].lo, x1, middle[i].lo);
      addPiece(state, x1, middle[i].hi, x0, middle[i].hi);
    }
    state.unresolvedSlabs += 1;
    closeSlab(state, x0, x1, middle, middle);
    return;
  }
  state.splitSlabs += 1;
  resolveSlab(state, x0, mid, active, depth + 1, leftIntervals, null);
  resolveSlab(state, mid, x1, active, depth + 1, null, rightIntervals);
}

/** The index of a value known to be present in a sorted, deduped list. */
function indexOfValue(values, count, value) {
  let low = 0;
  let high = count - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const candidate = values[middle];
    if (candidate === value) return middle;
    if (candidate < value) low = middle + 1;
    else high = middle - 1;
  }
  return -1;
}

/**
 * Steps 1 and 4: the slab boundaries, the active list that walks them, and the
 * resolve call per slab. Only the sub-ranges crossing a slab are kept, so no
 * slab ever looks at the whole mesh.
 */
function sweepSlabs(ranges, state) {
  const { count, startX, endX } = ranges;
  if (count === 0) return 0;
  const boundaries = new Int32Array(count * 2);
  for (let i = 0; i < count; i++) {
    boundaries[i * 2] = startX[i];
    boundaries[i * 2 + 1] = endX[i];
  }
  boundaries.sort();
  let unique = 1;
  for (let i = 1; i < boundaries.length; i++) {
    if (boundaries[i] !== boundaries[unique - 1]) boundaries[unique++] = boundaries[i];
  }
  const slabs = unique - 1;

  const offsets = new Int32Array(slabs + 1);
  const startSlab = new Int32Array(count);
  for (let i = 0; i < count; i++) {
    const index = indexOfValue(boundaries, unique, startX[i]);
    startSlab[i] = index;
    offsets[index + 1] += 1;
  }
  for (let s = 0; s < slabs; s++) offsets[s + 1] += offsets[s];
  const order = new Int32Array(count);
  const cursor = Int32Array.from(offsets);
  for (let i = 0; i < count; i++) order[cursor[startSlab[i]]++] = i;
  const endSlab = new Int32Array(count);
  for (let i = 0; i < count; i++) endSlab[i] = indexOfValue(boundaries, unique, endX[i]);

  const active = [];
  for (let s = 0; s < slabs; s++) {
    for (let k = offsets[s]; k < offsets[s + 1]; k++) active.push(order[k]);
    let kept = 0;
    for (let i = 0; i < active.length; i++) {
      if (endSlab[active[i]] > s) active[kept++] = active[i];
    }
    active.length = kept;
    resolveSlab(state, boundaries[s], boundaries[s + 1], active, 0, null, null);
  }
  return slabs;
}

/* -------------------------------- chaining -------------------------------- */

function vertexKey(x, y) {
  return x + "," + y;
}

/**
 * Step 6a: the next piece leaving a vertex: the one that turns most to the left
 * from the incoming direction, so rings that only touch stay simple. A U-turn is
 * only taken when there is nothing else.
 */
function nextPiece(bucket, pieces, used, dx, dy) {
  if (!bucket) return -1;
  let best = -1;
  let bestAngle = -Infinity;
  let fallback = -1;
  let fallbackAngle = -Infinity;
  for (const i of bucket) {
    if (used[i]) continue;
    const ox = pieces.bx[i] - pieces.ax[i];
    const oy = pieces.by[i] - pieces.ay[i];
    const cross = dx * oy - dy * ox;
    const dot = dx * ox + dy * oy;
    const angle = Math.atan2(cross, dot);
    if (cross === 0 && dot < 0) {                  // straight back the way we came
      if (angle > fallbackAngle) { fallbackAngle = angle; fallback = i; }
      continue;
    }
    if (angle > bestAngle) { bestAngle = angle; best = i; }
  }
  return best >= 0 ? best : fallback;
}

/** Step 6b: chain the directed pieces into closed rings. */
function chainRings(pieces) {
  const { ax, ay, bx, by, count } = pieces;
  const outgoing = new Map();
  for (let i = 0; i < count; i++) {
    const key = vertexKey(ax[i], ay[i]);
    const bucket = outgoing.get(key);
    if (bucket) bucket.push(i);
    else outgoing.set(key, [i]);
  }
  const used = new Uint8Array(count);
  const rings = [];
  let openChains = 0;
  for (let start = 0; start < count; start++) {
    if (used[start]) continue;
    const firstKey = vertexKey(ax[start], ay[start]);
    const points = [];
    let current = start;
    let closed = false;
    while (current >= 0) {
      used[current] = 1;
      points.push([ax[current], ay[current]]);
      if (vertexKey(bx[current], by[current]) === firstKey) {
        closed = true;
        break;
      }
      current = nextPiece(outgoing.get(vertexKey(bx[current], by[current])), pieces, used,
        bx[current] - ax[current], by[current] - ay[current]);
    }
    if (closed && points.length >= 3) rings.push(points);
    else if (!closed) openChains += 1;
  }
  return { rings, openChains };
}

/**
 * Step 6c: drop the intermediate points that lie exactly on the line through
 * their neighbours, in the integer lattice where the cross product is exact.
 * This also collapses the spikes a zero-area trapezoid leaves behind.
 */
function removeCollinear(points) {
  let ring = [];
  for (const point of points) {
    const last = ring.length > 0 ? ring[ring.length - 1] : null;
    if (!last || last[0] !== point[0] || last[1] !== point[1]) ring.push(point);
  }
  if (ring.length > 1) {
    const first = ring[0];
    const last = ring[ring.length - 1];
    if (first[0] === last[0] && first[1] === last[1]) ring.pop();
  }
  let changed = true;
  while (changed && ring.length >= 3) {
    changed = false;
    const kept = [];
    const n = ring.length;
    for (let i = 0; i < n; i++) {
      const previous = ring[(i + n - 1) % n];
      const current = ring[i];
      const next = ring[(i + 1) % n];
      const cross = (current[0] - previous[0]) * (next[1] - current[1]) -
        (current[1] - previous[1]) * (next[0] - current[0]);
      if (cross === 0) { changed = true; continue; }
      kept.push(current);
    }
    ring = kept;
  }
  return ring;
}

/** Douglas-Peucker on an open chain; the two ends are always kept. */
function douglasPeucker(points, epsilon) {
  const count = points.length;
  if (count < 3) return points.slice();
  const keep = new Uint8Array(count);
  keep[0] = 1;
  keep[count - 1] = 1;
  const stack = [[0, count - 1]];
  while (stack.length > 0) {
    const [first, last] = stack.pop();
    if (last - first < 2) continue;
    const ax = points[first][0];
    const ay = points[first][1];
    const dx = points[last][0] - ax;
    const dy = points[last][1] - ay;
    const length = Math.hypot(dx, dy);
    let worst = -1;
    let worstIndex = -1;
    for (let i = first + 1; i < last; i++) {
      const px = points[i][0] - ax;
      const py = points[i][1] - ay;
      const distance = length === 0 ? Math.hypot(px, py) : Math.abs(dy * px - dx * py) / length;
      if (distance > worst) {
        worst = distance;
        worstIndex = i;
      }
    }
    if (worstIndex < 0 || worst <= epsilon) continue;
    keep[worstIndex] = 1;
    stack.push([first, worstIndex], [worstIndex, last]);
  }
  const out = [];
  for (let i = 0; i < count; i++) if (keep[i]) out.push(points[i]);
  return out;
}

/** Douglas-Peucker on a closed ring, split at its two mutually farthest vertices. */
function simplifyRing(points, epsilon) {
  const count = points.length;
  if (count <= 3) return points.slice();
  const distanceSquared = (p, q) => (p[0] - q[0]) * (p[0] - q[0]) + (p[1] - q[1]) * (p[1] - q[1]);
  let firstFar = 0;
  let best = -1;
  for (let i = 1; i < count; i++) {
    const d = distanceSquared(points[0], points[i]);
    if (d > best) { best = d; firstFar = i; }
  }
  let secondFar = firstFar;
  best = -1;
  for (let i = 0; i < count; i++) {
    const d = distanceSquared(points[firstFar], points[i]);
    if (d > best) { best = d; secondFar = i; }
  }
  if (secondFar === firstFar) return points.slice();
  const head = [];
  for (let i = firstFar; ; i = (i + 1) % count) {
    head.push(points[i]);
    if (i === secondFar) break;
  }
  const tail = [];
  for (let i = secondFar; ; i = (i + 1) % count) {
    tail.push(points[i]);
    if (i === firstFar) break;
  }
  const headSimplified = douglasPeucker(head, epsilon);
  const tailSimplified = douglasPeucker(tail, epsilon);
  const merged = headSimplified.slice(0, -1).concat(tailSimplified.slice(0, -1));
  return merged.length >= 3 ? merged : points.slice();
}

/** Signed shoelace area of one closed ring; positive when it runs counter-clockwise. */
export function ringArea(ring) {
  if (!Array.isArray(ring)) throw new Error("ringArea: ring must be an array of [x, y] points");
  if (ring.length < 3) return 0;
  let sum = 0;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i];
    const b = ring[(i + 1) % ring.length];
    sum += a[0] * b[1] - b[0] * a[1];
  }
  return sum / 2;
}

/**
 * The rings of the union of a flat triangle list.
 *
 * `lattice` is the grid every vertex is snapped to, `tolerance` (at least the
 * lattice) is the Douglas-Peucker bound of the final simplification, and
 * `minArea` drops rings whose absolute area is smaller.
 *
 * `stats` reports the work: the input triangle count, how many collapsed on the
 * lattice, how many vertical slabs the vertex x values divide the plane into,
 * how many of those had to be split further, how many slivers were left
 * unresolved at one lattice unit wide, how many directed boundary pieces there
 * were, how many rings came out (after the area filter), how many chains failed
 * to close and were dropped, and the two settings echoed in the units they were
 * given.
 */
export function unionOutline(tris, options) {
  const settings = options || {};
  const lattice = settings.lattice;
  const tolerance = settings.tolerance;
  const minArea = settings.minArea === undefined ? 0 : settings.minArea;
  if (typeof lattice !== "number" || !Number.isFinite(lattice) || lattice <= 0) {
    throw new Error("unionOutline: lattice must be a positive number");
  }
  if (typeof tolerance !== "number" || !Number.isFinite(tolerance) || tolerance < lattice) {
    throw new Error("unionOutline: tolerance must be a number at least as large as the lattice");
  }
  if (typeof minArea !== "number" || !Number.isFinite(minArea) || minArea < 0) {
    throw new Error("unionOutline: minArea must be a number from 0 up");
  }

  const snapped = snapTriangles(tris, lattice);
  const ranges = buildRanges(snapped.tris);
  const state = {
    edges: ranges.edges,
    scratch: makeScratch(),
    pieces: makePieces(),
    splitSlabs: 0,
    unresolvedSlabs: 0,
    previous: null,
  };
  const slabs = sweepSlabs(ranges, state);
  if (state.previous) addVerticalPieces(state, state.previous.x1, state.previous.right, []);

  const chained = chainRings(state.pieces);

  const rings = [];
  for (const ring of chained.rings) {
    const cleaned = removeCollinear(ring);
    if (cleaned.length < 3) continue;
    const scaled = cleaned.map((point) => [point[0] * lattice, point[1] * lattice]);
    const simplified = simplifyRing(scaled, tolerance);
    if (simplified.length < 3) continue;
    if (Math.abs(ringArea(simplified)) < minArea) continue;
    rings.push(simplified);
  }

  return {
    rings,
    stats: {
      triangles: snapped.triangles,
      degenerateDropped: snapped.degenerateDropped,
      slabs,
      splitSlabs: state.splitSlabs,
      unresolvedSlabs: state.unresolvedSlabs,
      boundaryPieces: state.pieces.count,
      rings: rings.length,
      openChains: chained.openChains,
      latticeUnits: lattice,
      toleranceUnits: tolerance,
    },
  };
}