/**
 * Layered anatomy SVG writer.
 *
 * Input is the posed meshes (one OBJ per vocabulary id, in the pipeline's
 * millimetre side-view frame, Y toward the viewer) plus our own nerve paths in
 * SVG units. Output is one standalone SVG whose layers stack back to front —
 * skin, skeleton, muscles, nerves — with one path per PART, so every structure
 * BodyParts3D gives us carries its own outline: the cranial sutures read as the
 * borders between the cranial bones, the orbit rim and the zygomatic arch as
 * the edges of those bones, the jaw line and the tooth line as the mandible's
 * and the teeth's own outlines. The deep bones that line the orbit and the nasal
 * cavity carry a darker bone fill on their own path, so those hollows read as
 * recesses rather than as pale windows.
 *
 * Shape of the document: a layer group (`<g id="skin">`, `<g id="skeleton">`,
 * `<g id="muscles">`, `<g id="nerves">`) holding its `<path>`s directly, in the
 * order they are drawn. A part path carries its own identity —
 * `id="<vocabId>--<elementId>"`, `data-vocab="<vocabId>"` and
 * `data-part="<partName>"` — so a consumer reads the structure off the path and
 * no per-vocabulary group is wrapped around it. The skin stays one path (it is
 * one BodyParts3D surface, not a set of parts) and a nerve strand is one open
 * path. An object named without the pipes (a whole-mesh side, as the skin
 * keeps) falls back to `<vocabId>--<side>` and carries no data-part. No id
 * appears twice in a document.
 *
 * Tolerance. An outline is the polygon union of the part's projected triangles:
 * a vector construction made from the projected geometry itself, with nothing
 * sampled on a raster. Its vertices are snapped to a lattice whose step is
 * `latticeMm` at true scale, so a drawn vertex sits at most lattice / sqrt(2)
 * from the exact union's boundary, and the ring is then simplified with a
 * Douglas-Peucker tolerance of `toleranceMm`. A drawn outline is therefore
 * within toleranceMm plus latticeMm * sqrt(1/2) of the true surface projection;
 * the report carries both terms and their sum, and `toleranceUnits()` converts
 * a millimetre setting into the drawing units the geometry works in.
 *
 * Order. Within a layer the paths are drawn in true depth order (`depthOrder`):
 * two parts are compared only where their boxes overlap, at points spread over
 * the overlap, and at each point the part whose FRONT surface is nearer wins,
 * interpolated from the triangles' own corner depths. A structure that reaches
 * forward therefore covers what sits behind it, instead of the whole part being
 * placed by one average. A part on the anatomical LEFT (the far side of the
 * body) carries class="far", a reduced opacity and a lighter outline. The
 * nerves layer keeps the order its strands are given in.
 *
 * Size. There is no byte budget: the parts stay separate paths, so the drawing
 * is as large as the real geometry needs and accuracy comes before size. The
 * report still counts `bytes` and `gzipBytes`, and states `budgetBytes` and
 * `withinBudget` as null.
 *
 * A vocabulary entry with `replaces: "<id>"` retires that id: when the caller
 * has meshes for both, the replaced id is not drawn (the merged skull gives way
 * to its separate cranial bones, mandible and teeth).
 *
 * The credit wording is never written here: the caller passes a string and it
 * lands in <metadata>, XML-escaped, or there is no <metadata> element at all.
 */
import { gzipSync } from "node:zlib";
import { depthOrder } from "./order.mjs";
import { unionOutline } from "./outline.mjs";
import { pathData, toleranceUnits } from "./trace.mjs";

const SVG_NS = "http://www.w3.org/2000/svg";
/* Draw order, back to front. Only the requested layers are emitted. */
const LAYER_ORDER = ["skin", "skeleton", "muscles", "nerves"];
/* Colours and widths are first guesses: tunable, unverified. */
const GROUP_STYLE = {
  skin: 'fill="#e8c9a8" opacity="0.35" stroke="#b08968" stroke-width="0.3"',
  skeleton: 'fill="#f1ece0" stroke="#6b6558" stroke-width="0.25"',
  muscles: 'stroke="#8a4a44" stroke-width="0.2"',
  nerves: 'fill="none" stroke="#e1b100" stroke-width="0.35" stroke-linecap="round" stroke-linejoin="round"',
};
/* ONE muted red family for muscles — working, lengthening, everything else.
 * No orange, pink or purple: tunable, unverified. */
const MUSCLE_ROLE_FILL = { working: "#a94a42", lengthening: "#d99a92", other: "#ead7d2" };
/* The deep bones whose inner walls the eye socket and the nasal cavity are cut
 * into sit behind the pale surface bone, so they are drawn in a slightly darker
 * bone tone of their own and the orbit reads as a recess instead of a window.
 * Colour and id list are first guesses: tunable, unverified. */
export const DEEP_BONE_FILL = "#d6cdb8";
export const DEEP_BONE_IDS = [
  "lacrimal-bone",
  "ethmoid-bone",
  "palatine-bone",
  "vomer",
  "inferior-nasal-concha",
];
/* The far side is drawn softer: see-through, and with no darker outline. Both
 * land on the far part's own path (class="far" plus these two), because the
 * document carries no <style> element — a consumer can still restyle .far. */
const FAR_OPACITY = "0.55";
const FAR_STROKE = { skin: 'stroke="#c9ab90"', skeleton: 'stroke="#a8a294"', muscles: 'stroke="#c39b95"' };
/* The outline settings, both in millimetres at true scale: the lattice the
 * projected vertices are snapped to, and the simplification tolerance on top of
 * it. Tunable, unverified. */
const DEFAULT_LATTICE_MM = 0.01;
const DEFAULT_TOLERANCE_MM = 0.1;
/* Rings whose absolute area is under this many square drawing units are
 * dropped: the bits a projected sliver leaves behind are not visible. */
const DEFAULT_MIN_AREA = 0.01;
/* Path coordinates keep three decimals, so rounding a written number costs at
 * most 0.001 drawing units — well under the tolerance the ring has to hold. */
const PATH_DECIMALS = 3;
const DECIMALS = 2;
/* The skin group is <g id="skin">, so its one path needs an id of its own. */
const SKIN_PATH_ID = "skin-outline";

const isRecord = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const isNumber = (v) => typeof v === "number" && Number.isFinite(v);

/** XML-escape text that goes between tags. */
function escapeXml(text) {
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Numbers without trailing zeros. */
function num(value) {
  const rounded = Number(value.toFixed(DECIMALS));
  return rounded === 0 ? "0" : String(rounded);
}

/** An id that is not in `used` yet, taken and remembered. */
function uniqueId(base, used) {
  let candidate = base;
  let n = 2;
  while (used.has(candidate)) {
    candidate = base + "-" + n;
    n += 1;
  }
  used.add(candidate);
  return candidate;
}

/** Which layer a mesh id belongs to, or null when it is not drawn from the side. */
function layerOf(id, vocabById) {
  if (id === "skin") return "skin";
  const record = vocabById.get(id);
  if (!record || record.sideView !== true) return null;
  if (record.layer === "bone") return "skeleton";
  if (record.layer === "muscle") return "muscles";
  return null;
}

/**
 * Every triangle of one object, projected to SVG units, plus the depth of each
 * corner (the side-view Y, larger being nearer the viewer) and the mean depth.
 */
function projectObject(object, scale) {
  const tris = [];
  const depths = [];
  let depthSum = 0;
  let depthCount = 0;
  const positions = object ? object.positions : null;
  const indices = object ? object.indices : null;
  if (positions && indices) {
    for (let i = 0; i + 2 < indices.length; i += 3) {
      const corners = [];
      for (let corner = 0; corner < 3; corner++) {
        const at = indices[i + corner] * 3;
        corners.push(positions[at], positions[at + 1], positions[at + 2]);
      }
      if (!corners.every(isNumber)) continue;
      for (let corner = 0; corner < 3; corner++) {
        tris.push(corners[corner * 3] * scale, -corners[corner * 3 + 2] * scale);
        depths.push(corners[corner * 3 + 1]);
      }
      depthSum += (corners[1] + corners[4] + corners[7]) / 3;
      depthCount += 1;
    }
  }
  return {
    tris: Float64Array.from(tris),
    depths: Float64Array.from(depths),
    depth: depthCount ? depthSum / depthCount : 0,
  };
}

/**
 * The parts of one mesh, projected: one part per `o` object, or a single part
 * for a whole surface (the skin), whose side objects make one outline.
 */
function projectParts(mesh, scale, whole) {
  const objects = Array.isArray(mesh && mesh.objects) ? mesh.objects : [];
  if (whole) {
    const tris = [];
    const depths = [];
    let depthSum = 0;
    let count = 0;
    for (const object of objects) {
      const part = projectObject(object, scale);
      if (part.tris.length === 0) continue;
      for (let i = 0; i < part.tris.length; i++) tris.push(part.tris[i]);
      for (let i = 0; i < part.depths.length; i++) depths.push(part.depths[i]);
      depthSum += part.depth;
      count += 1;
    }
    if (tris.length === 0) return [];
    return [{
      tris: Float64Array.from(tris),
      depths: Float64Array.from(depths),
      depth: count ? depthSum / count : 0,
      side: null,
      elementId: null,
      partName: null,
    }];
  }
  const parts = [];
  for (const object of objects) {
    const part = projectObject(object, scale);
    if (part.tris.length === 0) continue;
    parts.push({
      tris: part.tris,
      depths: part.depths,
      depth: part.depth,
      side: typeof object.side === "string" ? object.side : null,
      elementId: typeof object.elementId === "string" ? object.elementId : null,
      partName: typeof object.partName === "string" ? object.partName : null,
    });
  }
  return parts;
}

/** An open polyline path for a nerve strand, from points already in SVG units. */
function polylinePath(points) {
  let d = "M " + num(points[0][0]) + " " + num(points[0][1]);
  for (let i = 1; i < points.length; i++) d += " L " + num(points[i][0]) + " " + num(points[i][1]);
  return d;
}

function extend(box, point) {
  if (!box) return { minX: point[0], minY: point[1], maxX: point[0], maxY: point[1] };
  if (point[0] < box.minX) box.minX = point[0];
  if (point[1] < box.minY) box.minY = point[1];
  if (point[0] > box.maxX) box.maxX = point[0];
  if (point[1] > box.maxY) box.maxY = point[1];
  return box;
}

/**
 * One part path: id, the vocabulary id it belongs to, its part name, the
 * even-odd fill rule the union's rings need, and the far-side styling when the
 * part is far.
 */
function pathMarkup({ id, vocabId, partName, far, fill, farStroke, d }) {
  const attrs = ['id="' + escapeXml(id) + '"'];
  if (typeof vocabId === "string" && vocabId !== "") {
    attrs.push('data-vocab="' + escapeXml(vocabId) + '"');
  }
  if (typeof partName === "string" && partName !== "") {
    attrs.push('data-part="' + escapeXml(partName) + '"');
  }
  if (far) {
    attrs.push('class="far"', 'opacity="' + FAR_OPACITY + '"');
    if (farStroke) attrs.push(farStroke);
  }
  if (fill) attrs.push('fill="' + fill + '"');
  attrs.push('fill-rule="evenodd"');
  attrs.push('d="' + d + '"');
  return "<path " + attrs.join(" ") + "/>";
}

/** An empty depth-order summary, for a layer that keeps its given order. */
const noOrder = (parts) => ({ parts, overlappingPairs: 0, decidedPairs: 0, cycles: 0 });

/**
 * Build the layered SVG and a report on what went into it.
 *
 * layers decides which groups exist (and in which order they are written);
 * nerves are accepted only for vocabulary ids whose layer is "nerve".
 * muscleRoles maps a vocabulary id to "working" or "lengthening"; every other
 * muscle is drawn as "other".
 *
 * `pxPerUnit` is still accepted, and ignored: the outlines are a vector
 * construction now, so there is no raster resolution to set.
 */
export function buildLayeredSvg({
  vocab,
  heightMm,
  meshes,
  nerves = [],
  credit,
  title,
  layers = LAYER_ORDER,
  pxPerUnit = 10,
  latticeMm = DEFAULT_LATTICE_MM,
  toleranceMm = DEFAULT_TOLERANCE_MM,
  minArea = DEFAULT_MIN_AREA,
  pad = 4,
  muscleRoles = {},
} = {}) {
  if (!isNumber(heightMm) || heightMm <= 0) throw new Error("buildLayeredSvg: heightMm must be a positive number");
  if (!isRecord(meshes)) throw new Error("buildLayeredSvg: meshes must be the object loadPosedDir returns");
  if (!isNumber(pxPerUnit) || pxPerUnit <= 0) throw new Error("buildLayeredSvg: pxPerUnit must be positive");
  if (!isNumber(pad) || pad < 0) throw new Error("buildLayeredSvg: pad must be a number from 0 up");
  if (!isNumber(latticeMm) || latticeMm <= 0) {
    throw new Error("buildLayeredSvg: latticeMm must be a positive number");
  }
  if (!isNumber(toleranceMm) || toleranceMm < 0) {
    throw new Error("buildLayeredSvg: toleranceMm must be a number from 0 up");
  }
  if (!isNumber(minArea) || minArea < 0) {
    throw new Error("buildLayeredSvg: minArea must be a number from 0 up");
  }
  if (muscleRoles !== undefined && muscleRoles !== null && !isRecord(muscleRoles)) {
    throw new Error("buildLayeredSvg: muscleRoles must be an object of vocabulary id -> role");
  }
  const roles = isRecord(muscleRoles) ? muscleRoles : {};
  const lattice = toleranceUnits(latticeMm, heightMm);
  /* The simplifier works on the snapped ring, so its tolerance can never be
   * finer than the lattice. */
  const tolerance = Math.max(lattice, toleranceUnits(toleranceMm, heightMm));

  const keep = new Set(Array.isArray(layers) ? layers : LAYER_ORDER);
  const writable = LAYER_ORDER.filter((layer) => keep.has(layer));

  const vocabById = new Map();
  for (const record of Array.isArray(vocab) ? vocab : []) {
    if (isRecord(record) && typeof record.id === "string") vocabById.set(record.id, record);
  }

  /* `replaces`: the replaced id gives way, but only when the caller really has
   * a drawn mesh for the id that replaces it. */
  const replacedIds = new Set();
  for (const record of vocabById.values()) {
    if (typeof record.replaces !== "string") continue;
    const replacementLayer = layerOf(record.id, vocabById);
    const replacedLayer = layerOf(record.replaces, vocabById);
    if (!replacementLayer || !replacedLayer) continue;
    if (!meshes[record.id] || !meshes[record.replaces]) continue;
    replacedIds.add(record.replaces);
  }

  /* Project every part that is drawn from the side, and take the union bounds
   * of all of them, so every part shares one scale and one frame. */
  const scale = 100 / heightMm;
  const drawn = [];
  let projected = null;
  for (const id of Object.keys(meshes)) {
    const layer = layerOf(id, vocabById);
    if (!layer) continue;
    if (replacedIds.has(id)) continue;
    const parts = projectParts(meshes[id], scale, id === "skin");
    if (parts.length === 0) continue;
    drawn.push({ id, layer, role: muscleRoleOf(roles, id), parts });
    for (const part of parts) {
      for (let i = 0; i + 1 < part.tris.length; i += 2) projected = extend(projected, [part.tris[i], part.tris[i + 1]]);
    }
  }

  const box = projected
    ? { minX: projected.minX - pad, minY: projected.minY - pad, maxX: projected.maxX + pad, maxY: projected.maxY + pad }
    : null;

  /* The union outline of every part on its own, collected per layer. The frame
   * grows with everything that actually lands in the drawing, starting from the
   * padded union box. */
  const layerPaths = { skin: [], skeleton: [], muscles: [], nerves: [] };
  const outlineTotals = { rings: 0, openChains: 0, triangles: 0, degenerateDropped: 0 };
  let frame = box ? { minX: box.minX, minY: box.minY, maxX: box.maxX, maxY: box.maxY } : null;
  const usedIds = new Set();
  if (box) {
    for (const item of drawn) {
      for (const part of item.parts) {
        const { rings, stats } = unionOutline(part.tris, { lattice, tolerance, minArea });
        outlineTotals.rings += stats.rings;
        outlineTotals.openChains += stats.openChains;
        outlineTotals.triangles += stats.triangles;
        outlineTotals.degenerateDropped += stats.degenerateDropped;
        if (rings.length === 0) continue;
        for (const ring of rings) for (const point of ring) frame = extend(frame, point);
        const far = part.side === "left";
        const partId = item.id === "skin"
          ? uniqueId(SKIN_PATH_ID, usedIds)
          : uniqueId(item.id + "--" + (part.elementId || part.side || "part"), usedIds);
        const fill = item.layer === "muscles"
          ? MUSCLE_ROLE_FILL[item.role]
          : item.layer === "skeleton" && DEEP_BONE_IDS.includes(item.id) ? DEEP_BONE_FILL : null;
        const markup = pathMarkup({
          id: partId,
          vocabId: item.id,
          partName: part.partName,
          far,
          fill,
          farStroke: FAR_STROKE[item.layer],
          d: pathData(rings, PATH_DECIMALS),
        });
        layerPaths[item.layer].push({
          id: partId,
          vocabId: item.id,
          tris: part.tris,
          depths: part.depths,
          far,
          markup,
          loops: rings.length,
          points: rings.reduce((total, ring) => total + ring.length, 0),
          side: part.side,
          elementId: part.elementId,
          partName: part.partName,
        });
      }
    }
  }

  for (const nerve of Array.isArray(nerves) ? nerves : []) {
    if (!isRecord(nerve) || typeof nerve.id !== "string") continue;
    const record = vocabById.get(nerve.id);
    if (!record || record.layer !== "nerve") continue;
    const points = (Array.isArray(nerve.points) ? nerve.points : [])
      .filter((point) => Array.isArray(point) && point.length >= 2 && isNumber(point[0]) && isNumber(point[1]))
      .map((point) => [point[0], point[1]]);
    if (points.length < 2) continue;
    for (const point of points) frame = extend(frame, point);
    const id = uniqueId(nerve.id, usedIds);
    layerPaths.nerves.push({
      id,
      vocabId: nerve.id,
      far: false,
      markup: '<path id="' + escapeXml(id) + '" data-vocab="' + escapeXml(nerve.id)
        + '" d="' + polylinePath(points) + '"/>',
      loops: 1,
      points: points.length,
      side: null,
      elementId: null,
      partName: null,
    });
  }

  /* Far to near, by the real depth of every part of the layer. The nerves keep
   * the order their strands came in. */
  const orderReport = {};
  for (const layer of LAYER_ORDER) {
    const entries = layerPaths[layer];
    if (entries.length === 0) continue;
    if (layer === "nerves") {
      orderReport[layer] = noOrder(entries.length);
      continue;
    }
    const { order, stats } = depthOrder(entries.map((entry) => ({ tris: entry.tris, depths: entry.depths })));
    layerPaths[layer] = order.map((at) => entries[at]);
    orderReport[layer] = stats;
  }

  /* The frame is everything that is drawn, plus the same pad. An empty drawing
   * still needs a frame, so there is a plain fallback. */
  if (!frame) frame = { minX: 0, minY: 0, maxX: 100, maxY: 100 };
  const viewBox = [
    num(frame.minX), num(frame.minY),
    num(frame.maxX - frame.minX), num(frame.maxY - frame.minY),
  ].join(" ");

  const markup = [];
  const reportIds = [];
  markup.push('<svg xmlns="' + SVG_NS + '" viewBox="' + viewBox + '">');
  if (typeof title === "string" && title !== "") markup.push("<title>" + escapeXml(title) + "</title>");
  if (typeof credit === "string" && credit !== "") markup.push("<metadata>" + escapeXml(credit) + "</metadata>");
  for (const layer of writable) {
    const entries = layerPaths[layer];
    if (entries.length === 0) continue;
    markup.push('<g id="' + layer + '" ' + GROUP_STYLE[layer] + ">");
    for (const entry of entries) {
      markup.push(entry.markup);
      reportIds.push({
        id: entry.id,
        layer,
        vocabId: entry.vocabId,
        elementId: entry.elementId,
        partName: entry.partName,
        side: entry.side,
        far: entry.far,
        loops: entry.loops,
        points: entry.points,
        bytes: Buffer.byteLength(entry.markup, "utf8"),
      });
    }
    markup.push("</g>");
  }
  markup.push("</svg>");
  const svg = markup.join("\n") + "\n";

  const bytes = Buffer.byteLength(svg, "utf8");
  const gzipBytes = gzipSync(Buffer.from(svg, "utf8"), { level: 9 }).length;
  return {
    svg,
    report: {
      viewBox,
      ids: reportIds,
      /* The tolerance the simplifier was given, in millimetres at true scale and
       * in drawing units, and the outline construction it belongs to. */
      toleranceMm,
      outline: {
        method: "polygon union of the projected triangles",
        latticeMm,
        toleranceMm,
        latticeUnits: lattice,
        toleranceUnits: tolerance,
        /* A vertex snapped to the lattice sits at most half a diagonal off, and
         * the simplified ring is within the tolerance of the snapped one. */
        maxVertexErrorMm: latticeMm * Math.SQRT1_2,
        boundMm: toleranceMm + latticeMm * Math.SQRT1_2,
        rings: outlineTotals.rings,
        openChains: outlineTotals.openChains,
        triangles: outlineTotals.triangles,
        degenerateDropped: outlineTotals.degenerateDropped,
      },
      toleranceUnits: tolerance,
      /* What the drawing order rested on, layer by layer. */
      order: orderReport,
      bytes,
      gzipBytes,
      /* No budget: the parts stay separate paths, so the size follows the real
       * geometry rather than a download target. */
      budgetBytes: null,
      withinBudget: null,
    },
  };
}

/** A muscle's role, as `muscleRoles` gives it: working, lengthening or other. */
function muscleRoleOf(roles, id) {
  const role = roles[id];
  return role === "working" || role === "lengthening" ? role : "other";
}