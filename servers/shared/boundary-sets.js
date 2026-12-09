/**
 * Boundary sets: the owner's own GeoJSON, kept in the project's folder, plus the receipt that says where
 * it came from.
 *
 * A boundary set is TWO files in `<data-dir>/projects/<projectId>/boundaries/` (the folder beside
 * `databases/`, the same per-project place `sqlite-datasets.js` uses, and one a contained bot cannot
 * reach: `scripts/pi-bots/pi_contain.mjs` masks `<data>/projects` wholesale, so a bot never sees a
 * boundary file):
 *
 *   <id>.geojson             the FeatureCollection, WGS84 lon/lat
 *   <id>.provenance.json     the receipt: id, title, source, licence, retrieved, joinKey, features
 *
 * A set is named by ID ONLY. `BOUNDARY_SET_ID_RE` (lower case, a leading letter, then letters, digits and
 * hyphens) has no `/`, no `.` and no `:`, so `..`, an absolute path, a drive letter, a URL and a second
 * extension are all refused BEFORE a path is built or the filesystem is touched. The block that draws a
 * map and this module's CLI both take that regex as the whole of "where may a set be".
 *
 * NO NETWORK. There is no URL, fetch, redirect or remote lookup anywhere in this module: a boundary set
 * is a local file the owner put there, and its `source` field is words to print, never an address to read.
 *
 * THE READ IS CONFINED, in `workspace-file.js`'s six steps, against `realpath(dir)` for BOTH files:
 *   1. the name as written is `<id>.geojson` / `<id>.provenance.json`, built from a regex-checked id, so
 *      it carries no segment, no `.`-, no `..`, no NUL and no separator;
 *   2. `realpath` of the file must stay inside `realpath` of the boundaries folder, so a SYMLINK pointing
 *      out of the folder is refused (`path_refused`) whatever its innocent name;
 *   3. the open is `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`: nothing is followed and nothing waits on a pipe;
 *   4. `fstat` of the handle must say REGULAR, and its device and inode must be the ones a fresh `stat` of
 *      the real path named, so a FIFO, a socket, a device or a directory is `not_a_file` BEFORE the read;
 *   5. `readlink` of `/proc/self/fd/<fd>`, where this host has it, must still resolve inside the folder;
 *   6. at most the cap is read, one byte past it, so a file that GREW after the `fstat` is `too_large`.
 * Every filesystem failure leaves as one of the code words below; the OS's own message never escapes.
 *
 * THE PROVENANCE, all required unless marked:
 *   `id` (equals the id AND the file's base name), `title` (1-120), `source` (1-300, publisher and layer
 *   as words), `licence` (1-120; the literal `unverified` is allowed and is shown as it is), `retrieved`
 *   (`YYYY-MM-DD`), `joinKey` (1-60: the feature property that names a region), `features` (an integer
 *   above zero that must EQUAL the file's own feature count). Optional: `properties` (the property names
 *   the file carries, for `--show`) and `precision` (the simplification tolerance in degrees the file was
 *   written at).
 *
 * THE AUDIENCE is the receipt's optional `audience`, and its ONLY value is the literal `private` (`--private`
 * on the CLI). A set carrying it came from a source whose terms allow it in the owner's own household
 * reports and nowhere else (a county appraisal district's subdivision layer): `loadBoundarySet` hands it
 * back, a map block (`layered_map` or `choropleth`) will not draw it on a run that could mint a public link,
 * and that run's mail seal carries the fact so no public `/r/` token is ever minted for it. A receipt whose
 * `audience` is present but is ANYTHING else (a typo, an empty string, `null`) is `boundary_set_mismatch`: an
 * unknown audience is never read as "public".
 *
 * THE FILE, checked after the parse: a `FeatureCollection` whose `features` is a non-empty array; every
 * feature a plain object with a plain `properties` and a `Polygon`/`MultiPolygon`/`LineString`/
 * `MultiLineString` geometry. A polygon's every ring is closed and has at least four positions; a
 * `LineString` is an OPEN path of at least two positions, and a `MultiLineString` is a non-empty array of
 * such lines. Every coordinate of either kind is a FINITE number in range (lon -180..180, lat -90..90).
 * Lines are allowed because a road layer is a line layer: the map block draws a `line`-styled layer as an
 * open stroke and refuses to draw a line feature in any of its area styles. A feature whose
 * `properties[joinKey]` is absent or empty, a duplicate join-key value, and a feature count that disagrees
 * with the receipt are all `boundary_set_mismatch`: the file and the receipt must describe the same map.
 *
 * THE SIZE IS CAPPED, before anything is simplified: a set carrying more than `MAX_BOUNDARY_VERTICES`
 * (200,000) positions in total, or more than `MAX_BOUNDARY_RINGS` (20,000) rings, is `too_large`. A line
 * counts as ONE ring for that second cap and its positions toward the first, so a set of lines cannot dodge
 * either bound by having no area. `bad_shape` is the code word for a file that is neither a polygon nor a
 * line FeatureCollection at all; a set that is well formed but bigger than this product will draw is the
 * same refusal as a file over its byte cap, which is `too_large` already. The map block turns either into
 * its one honest sentence plus that code word.
 *
 * SIMPLIFICATION is Ramer-Douglas-Peucker, and it happens when a set is ADDED (the CLI), not per run. A
 * closed ring stays closed, and a ring the tolerance would leave with fewer than four positions is refused
 * (`ring_emptied`) rather than written as a degenerate shape. A LINE runs through the same pass as an OPEN
 * path: its two endpoints are always kept and it never drops below two positions, so a line can never be
 * emptied the way a ring can. The map block may simplify again at draw time to stay inside its own byte
 * budget; that is a rendering detail and changes no stored file.
 */
import {
  closeSync, constants, fstatSync, openSync, readSync, readlinkSync, realpathSync, statSync,
} from "node:fs";
import { join, sep } from "node:path";
import { resolveDataDir } from "../db.js";

/** The bytes one boundary file may hold. */
export const MAX_BOUNDARY_BYTES = 20 * 1024 * 1024;

/** The bytes one receipt may hold. */
export const MAX_PROVENANCE_BYTES = 64 * 1024;

/**
 * The most positions (vertices) one boundary set may carry, and the most rings. A set over either is refused
 * at LOAD, before any simplification or drawing, with `too_large`: it is well formed, but it is bigger than
 * this product will draw. These two caps are what makes the map block's own work bounded (its drawing loop
 * spends at most a fixed number of passes, and no single pass can be over a capped set).
 */
export const MAX_BOUNDARY_VERTICES = 200_000;

/** The most rings one boundary set may carry. */
export const MAX_BOUNDARY_RINGS = 20_000;

/**
 * A boundary set's id: lower case, a leading letter, letters/digits/hyphens, at most 64 characters. No
 * `/`, no `.`, no `:` and no space, so an id can never be a path, a URL or a second extension.
 */
export const BOUNDARY_SET_ID_RE = /^[a-z][a-z0-9-]{0,63}$/;

/** C0 controls, DEL, C1 controls and the Unicode line and paragraph separators. */
const CONTROL_CHARS = /[\u0000-\u001f\u007f\u0080-\u009f\u2028\u2029]/;

/** The document date shape a receipt's `retrieved` must have. */
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** A plain object: not null, not an array. */
function isPlainObject(value) {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

function fail(code) {
  const err = new Error(code);
  err.code = code;
  return err;
}

/** The instance data dir (`CROW_DATA_DIR`, else the instance's own data folder). */
function dataDir() {
  return resolveDataDir();
}

/**
 * The folder one project's boundary sets live in.
 * @param {number|string} projectId
 * @returns {string}
 */
export function boundaryDirFor(projectId) {
  return join(dataDir(), "projects", String(projectId), "boundaries");
}

/** The two file names of one set, built from an id that already passed the regex. */
export function boundaryFileNames(id) {
  return Object.freeze({ geojson: `${id}.geojson`, provenance: `${id}.provenance.json` });
}

/** Is this a boundary set id at all? */
export function isBoundarySetId(value) {
  return typeof value === "string" && BOUNDARY_SET_ID_RE.test(value);
}

/** The id, or `bad_settings` when it is not one (the caller's setting was wrong, never a path problem). */
export function requireBoundarySetId(value) {
  if (!isBoundarySetId(value)) throw fail("bad_settings");
  return value;
}

/**
 * Read one confined file out of `dirPath`: the recipe in this module's header, steps 1-6. The caller
 * supplies the name, which is built from a regex-checked id and never from a caller's path.
 *
 * @param {string} dirPath the boundaries folder
 * @param {string} name the file's base name inside it
 * @param {number} maxBytes the most this file may hold
 * @returns {Buffer}
 * @throws {Error} `file_not_found` | `path_refused` | `not_a_file` | `too_large` | `read_failed`
 */
export function readConfinedFile(dirPath, name, maxBytes) {
  if (typeof dirPath !== "string" || !dirPath) throw fail("file_not_found");
  if (typeof name !== "string" || !name || name.includes("/") || name.includes("\\")
    || name === "." || name === "..") {
    throw fail("path_refused");
  }
  let base;
  try {
    base = realpathSync(dirPath);
  } catch {
    throw fail("file_not_found");
  }
  const inside = (candidate) => candidate === base
    || candidate.startsWith(base.endsWith(sep) ? base : base + sep);
  const target = join(base, name);

  let real;
  try {
    real = realpathSync(target);
  } catch {
    throw fail("file_not_found");
  }
  if (!inside(real)) throw fail("path_refused");

  let named = null;
  try {
    named = statSync(real);
  } catch {
    throw fail("file_not_found");
  }

  let fd;
  try {
    fd = openSync(real, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch (err) {
    throw fail(err && err.code === "ELOOP" ? "path_refused" : "file_not_found");
  }
  try {
    let opened;
    try {
      opened = fstatSync(fd);
    } catch {
      throw fail("read_failed");
    }
    if (!opened.isFile()) throw fail("not_a_file");
    if (named && Number(named.dev) > 0 && Number(named.ino) > 0
      && (Number(opened.dev) !== Number(named.dev) || Number(opened.ino) !== Number(named.ino))) {
      throw fail("path_refused");
    }
    let link = null;
    try {
      link = readlinkSync("/proc/self/fd/" + fd);
    } catch {
      // No /proc on this host: steps 2 and 4 are the whole check there.
    }
    if (link && !inside(link)) throw fail("path_refused");
    if (Number(opened.size) > maxBytes) throw fail("too_large");

    const bytes = Buffer.allocUnsafe(maxBytes + 1);
    let total = 0;
    while (total < bytes.length) {
      let read;
      try {
        read = readSync(fd, bytes, total, bytes.length - total, null);
      } catch {
        throw fail("read_failed");
      }
      if (read <= 0) break;
      total += read;
    }
    if (total > maxBytes) throw fail("too_large");
    return bytes.subarray(0, total);
  } finally {
    try {
      closeSync(fd);
    } catch {
      // The read is over either way.
    }
  }
}

/** One receipt string field: present, a string, non-empty, within its cap, and free of control characters. */
function receiptText(value, max) {
  if (typeof value !== "string") return false;
  if (!value.trim() || value.length > max) return false;
  return !CONTROL_CHARS.test(value);
}

/**
 * Parse and check a receipt against the id the caller asked for.
 *
 * @param {Buffer|string} bytes the file's bytes
 * @param {string} id the set id (already regex-checked)
 * @returns {{id: string, title: string, source: string, licence: string, retrieved: string,
 *   joinKey: string, features: number, properties: string[]|null, precision: number|null,
 *   audience: "private"|null}}
 * @throws {Error} `bad_json` | `bad_shape` | `boundary_set_mismatch`
 */
export function parseProvenance(bytes, id) {
  let receipt;
  try {
    receipt = JSON.parse(typeof bytes === "string" ? bytes : new TextDecoder("utf-8", { fatal: false }).decode(bytes));
  } catch {
    throw fail("bad_json");
  }
  if (!isPlainObject(receipt)) throw fail("bad_shape");
  // The receipt says WHICH set it is: a receipt filed under another name describes another map.
  if (receipt.id !== id) throw fail("boundary_set_mismatch");
  if (!receiptText(receipt.title, 120)) throw fail("bad_shape");
  if (!receiptText(receipt.source, 300)) throw fail("bad_shape");
  if (!receiptText(receipt.licence, 120)) throw fail("bad_shape");
  if (typeof receipt.retrieved !== "string" || !DATE_RE.test(receipt.retrieved)) throw fail("bad_shape");
  if (!receiptText(receipt.joinKey, 60)) throw fail("bad_shape");
  if (!Number.isInteger(receipt.features) || receipt.features <= 0) throw fail("bad_shape");

  let properties = null;
  if (Object.hasOwn(receipt, "properties") && receipt.properties !== null) {
    if (!Array.isArray(receipt.properties)) throw fail("bad_shape");
    for (const name of receipt.properties) {
      if (typeof name !== "string" || !name.trim() || name.length > 120 || CONTROL_CHARS.test(name)) {
        throw fail("bad_shape");
      }
    }
    properties = receipt.properties.slice();
  }
  let precision = null;
  if (Object.hasOwn(receipt, "precision") && receipt.precision !== null) {
    if (typeof receipt.precision !== "number" || !Number.isFinite(receipt.precision)
      || receipt.precision <= 0) {
      throw fail("bad_shape");
    }
    precision = receipt.precision;
  }
  // The audience: absent is an ordinary set, present is EXACTLY `private`. Anything else is refused rather
  // than read as public, so a mistyped audience can never widen where a set may be drawn.
  let audience = null;
  if (Object.hasOwn(receipt, "audience")) {
    if (receipt.audience !== "private") throw fail("boundary_set_mismatch");
    audience = "private";
  }
  return {
    id,
    title: receipt.title,
    source: receipt.source,
    licence: receipt.licence,
    retrieved: receipt.retrieved,
    joinKey: receipt.joinKey,
    features: receipt.features,
    properties,
    precision,
    audience,
  };
}

/** Is this position `[lon, lat, ...]` inside the range a WGS84 boundary file may carry? */
function isPosition(value) {
  if (!Array.isArray(value) || value.length < 2) return false;
  const lon = value[0];
  const lat = value[1];
  if (typeof lon !== "number" || !Number.isFinite(lon) || lon < -180 || lon > 180) return false;
  if (typeof lat !== "number" || !Number.isFinite(lat) || lat < -90 || lat > 90) return false;
  return true;
}

/** One linear ring: at least four positions, closed, every one in range. */
function isRing(value) {
  if (!Array.isArray(value) || value.length < 4) return false;
  if (!value.every(isPosition)) return false;
  const first = value[0];
  const last = value[value.length - 1];
  return first[0] === last[0] && first[1] === last[1];
}

/** One LineString: an OPEN path of at least two positions, every one in range (a road, never an area). */
function isLine(value) {
  return Array.isArray(value) && value.length >= 2 && value.every(isPosition);
}

/**
 * A Polygon's coordinate array (rings), a MultiPolygon's (polygons of rings), a LineString's (one open path)
 * or a MultiLineString's (a non-empty array of open paths), every ring and every line checked.
 */
function isGeometry(value) {
  if (!isPlainObject(value)) return false;
  if (value.type === "Polygon") {
    return Array.isArray(value.coordinates) && value.coordinates.length > 0
      && value.coordinates.every(isRing);
  }
  if (value.type === "MultiPolygon") {
    return Array.isArray(value.coordinates) && value.coordinates.length > 0
      && value.coordinates.every((polygon) => Array.isArray(polygon) && polygon.length > 0
        && polygon.every(isRing));
  }
  if (value.type === "LineString") return isLine(value.coordinates);
  if (value.type === "MultiLineString") {
    return Array.isArray(value.coordinates) && value.coordinates.length > 0
      && value.coordinates.every(isLine);
  }
  return false;
}

/** The lines one LineString/MultiLineString carries, or null for a geometry that is not a line. */
function linesOf(geometry) {
  if (!isPlainObject(geometry)) return null;
  if (geometry.type === "LineString") return [geometry.coordinates];
  if (geometry.type === "MultiLineString") return geometry.coordinates;
  return null;
}

/**
 * Add one already-validated geometry's rings and positions to `total`, and refuse the set (`too_large`) the
 * moment either cap is passed. Counting happens while the file is validated and BEFORE anything is
 * simplified, so one oversized set costs a bounded read and no RDP pass.
 *
 * A LINE counts as one ring for the ring cap and every position it carries toward the vertex cap: a set of
 * lines has no enclosed area, so it must not be able to slip past either bound by being made of lines.
 */
function countGeometry(geometry, total) {
  const lines = linesOf(geometry);
  if (lines) {
    for (const line of lines) {
      total.rings += 1;
      if (total.rings > MAX_BOUNDARY_RINGS) throw fail("too_large");
      total.vertices += line.length;
      if (total.vertices > MAX_BOUNDARY_VERTICES) throw fail("too_large");
    }
    return;
  }
  const polygons = geometry.type === "Polygon" ? [geometry.coordinates] : geometry.coordinates;
  for (const polygon of polygons) {
    total.rings += polygon.length;
    if (total.rings > MAX_BOUNDARY_RINGS) throw fail("too_large");
    for (const ring of polygon) {
      total.vertices += ring.length;
      if (total.vertices > MAX_BOUNDARY_VERTICES) throw fail("too_large");
    }
  }
}

/**
 * One feature's join-key value as the map compares it: a trimmed STRING, never a Number, so `001234` and
 * `1234` stay two different regions.
 */
export function joinKeyValue(properties, joinKey) {
  if (!isPlainObject(properties)) return "";
  const raw = properties[joinKey];
  if (typeof raw === "string") return raw.trim();
  if (typeof raw === "number" && Number.isFinite(raw)) return String(raw);
  return "";
}

/**
 * Parse and check a FeatureCollection against its receipt's join key and feature count.
 *
 * @param {Buffer|string} bytes
 * @param {{joinKey: string, features: number}} receipt
 * @returns {{key: string, properties: object, geometry: object}[]} one entry per feature, in file order
 * @throws {Error} `bad_json` | `bad_shape` | `too_large` | `boundary_set_mismatch`
 */
export function parseGeoJson(bytes, receipt) {
  let collection;
  try {
    collection = JSON.parse(typeof bytes === "string" ? bytes : new TextDecoder("utf-8", { fatal: false }).decode(bytes));
  } catch {
    throw fail("bad_json");
  }
  if (!isPlainObject(collection) || collection.type !== "FeatureCollection") throw fail("bad_shape");
  if (!Array.isArray(collection.features) || collection.features.length === 0) throw fail("bad_shape");

  const joinKey = receipt && typeof receipt.joinKey === "string" ? receipt.joinKey : "";
  const features = [];
  const seen = new Set();
  const total = { rings: 0, vertices: 0 };
  for (const feature of collection.features) {
    if (!isPlainObject(feature)) throw fail("bad_shape");
    if (!isPlainObject(feature.properties)) throw fail("bad_shape");
    if (!isGeometry(feature.geometry)) throw fail("bad_shape");
    countGeometry(feature.geometry, total);
    const key = joinKeyValue(feature.properties, joinKey);
    if (!key) throw fail("boundary_set_mismatch");
    if (seen.has(key)) throw fail("boundary_set_mismatch");
    seen.add(key);
    features.push({ key, properties: feature.properties, geometry: feature.geometry });
  }
  if (receipt && Number.isInteger(receipt.features) && receipt.features !== features.length) {
    throw fail("boundary_set_mismatch");
  }
  return features;
}

/**
 * Load one boundary set by id: the confined read of BOTH files, the receipt's checks, then the file's.
 *
 * @param {string} dirPath the project's boundaries folder (`boundaryDirFor`)
 * @param {string} id the set id
 * @returns {{id: string, title: string, source: string, licence: string, retrieved: string,
 *   joinKey: string, featureCount: number, properties: string[]|null, precision: number|null,
 *   audience: "private"|null, features: {key: string, properties: object, geometry: object}[]}}
 * @throws {Error} one of the code words this module's header lists
 */
export function loadBoundarySet(dirPath, id) {
  const setId = requireBoundarySetId(id);
  const names = boundaryFileNames(setId);
  const receipt = parseProvenance(
    readConfinedFile(dirPath, names.provenance, MAX_PROVENANCE_BYTES),
    setId,
  );
  const features = parseGeoJson(
    readConfinedFile(dirPath, names.geojson, MAX_BOUNDARY_BYTES),
    receipt,
  );
  return {
    id: receipt.id,
    title: receipt.title,
    source: receipt.source,
    licence: receipt.licence,
    retrieved: receipt.retrieved,
    joinKey: receipt.joinKey,
    featureCount: features.length,
    properties: receipt.properties,
    precision: receipt.precision,
    // `"private"` or null: the map block and the report's seal are what act on it.
    audience: receipt.audience,
    features,
  };
}

/* ------------------------------------------------------------------ simplification */

/** Is this position the same point as that one (lon, lat)? */
function samePoint(a, b) {
  return a[0] === b[0] && a[1] === b[1];
}

/** The distance from `point` to the segment `from`-`to`, in degrees (the coordinates' own units). */
function segmentDistance(point, from, to) {
  const dx = to[0] - from[0];
  const dy = to[1] - from[1];
  if (dx === 0 && dy === 0) return Math.hypot(point[0] - from[0], point[1] - from[1]);
  const t = ((point[0] - from[0]) * dx + (point[1] - from[1]) * dy) / (dx * dx + dy * dy);
  const clamped = t < 0 ? 0 : (t > 1 ? 1 : t);
  return Math.hypot(point[0] - (from[0] + clamped * dx), point[1] - (from[1] + clamped * dy));
}

/**
 * Ramer-Douglas-Peucker over an open sequence of positions, keeping the first and the last. Iterative, so a
 * ring with a very large number of points cannot exhaust the stack.
 */
function douglasPeucker(points, tolerance) {
  if (points.length <= 2) return points.slice();
  const keep = new Uint8Array(points.length);
  keep[0] = 1;
  keep[points.length - 1] = 1;
  const stack = [[0, points.length - 1]];
  while (stack.length) {
    const [first, last] = stack.pop();
    let farthest = -1;
    let at = -1;
    for (let index = first + 1; index < last; index += 1) {
      const distance = segmentDistance(points[index], points[first], points[last]);
      if (distance > farthest) {
        farthest = distance;
        at = index;
      }
    }
    if (at > first && farthest > tolerance) {
      keep[at] = 1;
      stack.push([first, at], [at, last]);
    }
  }
  const out = [];
  for (let index = 0; index < points.length; index += 1) if (keep[index]) out.push(points[index]);
  return out;
}

/**
 * One ring, simplified. A closed ring stays closed; a ring the tolerance would leave with fewer than four
 * positions is refused (`ring_emptied`), because it could no longer be drawn as an area.
 *
 * @param {number[][]} ring a linear ring as the file carries it
 * @param {number} tolerance the RDP tolerance, in degrees
 * @returns {number[][]}
 * @throws {Error} `ring_emptied` | `bad_shape`
 */
export function simplifyRing(ring, tolerance) {
  if (!isRing(ring)) throw fail("bad_shape");
  const closed = samePoint(ring[0], ring[ring.length - 1]);
  const open = closed ? ring.slice(0, -1) : ring.slice();
  const simplified = douglasPeucker(open, tolerance);
  const out = closed ? [...simplified, simplified[0]] : simplified;
  if (out.length < 4) throw fail("ring_emptied");
  return out;
}

/**
 * One open line, simplified. Ramer-Douglas-Peucker always keeps a path's first and last position, so the
 * two endpoints survive and the answer can never hold fewer than two positions; the guard below is the
 * promise written down (with `keepWhole` a line is kept as it was rather than shortened, and the CLI's
 * write path refuses), exactly the way a ring the tolerance would empty is treated.
 */
function simplifyLine(line, tolerance, keepWhole) {
  const simplified = douglasPeucker(line, tolerance);
  if (simplified.length >= 2) return simplified;
  if (keepWhole) return line.map((position) => position.slice());
  throw fail("ring_emptied");
}

/**
 * One Polygon/MultiPolygon's coordinates, each ring simplified, or one LineString/MultiLineString's lines,
 * each run through the same pass as an OPEN path. With `keepWhole`, a shape the tolerance would empty is
 * kept as it was; without it, the refusal is passed on (the CLI writes what it is given).
 */
function simplifyCoordinates(geometry, tolerance, keepWhole) {
  const lines = linesOf(geometry);
  if (lines) {
    const simplifiedLines = lines.map((line) => simplifyLine(line, tolerance, keepWhole));
    return geometry.type === "LineString"
      ? { type: "LineString", coordinates: simplifiedLines[0] }
      : { type: "MultiLineString", coordinates: simplifiedLines };
  }
  const simplifyRings = (rings) => rings.map((ring) => {
    try {
      return simplifyRing(ring, tolerance);
    } catch (err) {
      // A map that keeps a small region whole is better than one that drops it. (The CLI, which WRITES a set,
      // refuses instead: `simplifyRing`.)
      if (keepWhole && err && err.code === "ring_emptied") return ring.map((position) => position.slice());
      throw err;
    }
  });
  if (geometry.type === "Polygon") {
    return { type: "Polygon", coordinates: simplifyRings(geometry.coordinates) };
  }
  return {
    type: "MultiPolygon",
    coordinates: geometry.coordinates.map((polygon) => simplifyRings(polygon)),
  };
}

/**
 * One geometry, simplified at this tolerance. Used at draw time to keep a map inside its byte budget; a
 * ring that would be emptied is kept whole rather than dropped, and a line is never shortened below two
 * positions. A LineString/MultiLineString is simplified as an OPEN path, its endpoints always kept.
 *
 * @param {{type: string, coordinates: *}} geometry
 * @param {number} tolerance degrees
 * @returns {{type: string, coordinates: *}}
 */
export function simplifyGeometry(geometry, tolerance) {
  if (!isGeometry(geometry)) throw fail("bad_shape");
  if (!(typeof tolerance === "number" && Number.isFinite(tolerance) && tolerance > 0)) {
    throw fail("bad_settings");
  }
  return simplifyCoordinates(geometry, tolerance, true);
}

/**
 * A whole FeatureCollection as the CLI writes it: every feature's geometry simplified at this tolerance,
 * its properties kept as they are. A ring the tolerance would empty is REFUSED (`ring_emptied`), because
 * this answer is written to disk, and a set over the vertex/ring cap is refused (`too_large`) BEFORE the
 * first ring is simplified (a line counts as one ring and its positions toward the vertex cap, and never
 * drops below two positions).
 *
 * @param {object} collection a parsed FeatureCollection
 * @param {number} tolerance degrees
 * @returns {{type: string, features: object[]}}
 * @throws {Error} `bad_shape` | `bad_settings` | `too_large` | `ring_emptied`
 */
export function simplifyCollection(collection, tolerance) {
  if (!isPlainObject(collection) || collection.type !== "FeatureCollection"
    || !Array.isArray(collection.features)) {
    throw fail("bad_shape");
  }
  if (!(typeof tolerance === "number" && Number.isFinite(tolerance) && tolerance > 0)) {
    throw fail("bad_settings");
  }
  // Shape and size first, in one pass and BEFORE any simplification: a set over the vertex/ring cap is
  // `too_large` rather than an RDP pass over a file this product would never draw.
  const total = { rings: 0, vertices: 0 };
  for (const feature of collection.features) {
    if (!isPlainObject(feature) || !isGeometry(feature.geometry)) throw fail("bad_shape");
    countGeometry(feature.geometry, total);
  }
  const features = collection.features.map((feature) => {
    const geometry = simplifyCoordinates(feature.geometry, tolerance, false);
    return { type: "Feature", properties: feature.properties ?? {}, geometry };
  });
  return { type: "FeatureCollection", features };
}

/**
 * Every position one geometry carries, for a receipt's own point count and for size measurements. A line's
 * positions count exactly as a ring's do (each line is measured on its own, so one unreadable entry in a
 * MultiLineString is measured as nothing rather than breaking the count).
 */
export function geometryPointCount(geometry) {
  if (!isPlainObject(geometry)) return 0;
  const lines = linesOf(geometry);
  if (lines) {
    let lineTotal = 0;
    for (const line of lines) if (Array.isArray(line)) lineTotal += line.length;
    return lineTotal;
  }
  const rings = geometry.type === "Polygon" ? [geometry.coordinates]
    : (geometry.type === "MultiPolygon" ? geometry.coordinates : []);
  let total = 0;
  for (const polygon of rings) for (const ring of polygon) total += ring.length;
  return total;
}