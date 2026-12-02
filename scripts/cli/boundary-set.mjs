#!/usr/bin/env node
/**
 * `boundary-set` — the owner's own boundary sets: add one, list them, show one, remove one.
 *
 * A boundary set is the pair of files a `choropleth` report block draws (`servers/shared/boundary-sets.js`):
 *
 *   <data-dir>/projects/<projectId>/boundaries/<id>.geojson
 *   <data-dir>/projects/<projectId>/boundaries/<id>.provenance.json
 *
 * Nothing here is in the repo and nothing is fetched: the GeoJSON is a file the owner already has, and the
 * receipt records where it came from as WORDS (publisher and layer), the licence as the owner knows it (the
 * literal `unverified` is a perfectly good licence until it is checked), and the date it was retrieved.
 *
 * `add` simplifies the file (Ramer-Douglas-Peucker at `--precision` degrees, 0.001 by default: about 111 m)
 * and writes both files 0644. A ring the tolerance would
 * leave with fewer than four positions is refused rather than written as a shape with no area. An existing
 * set is never overwritten without `--replace`, and nothing is written until the new pair has been checked
 * back through the same loader a report uses.
 *
 * Usage (run in this instance's own environment, with the gateway's CROW_DATA_DIR):
 *   node scripts/cli/boundary-set.mjs list <projectId>
 *   node scripts/cli/boundary-set.mjs show <projectId> <id>
 *   node scripts/cli/boundary-set.mjs add <projectId> <file.geojson> --id <id> --title <title>
 *        --source <publisher and layer> --licence <licence> [--join-key <property>]
 *        [--retrieved YYYY-MM-DD] [--precision 0.001] [--replace]
 *   node scripts/cli/boundary-set.mjs remove <projectId> <id>
 */
import {
  closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync,
  unlinkSync, writeSync,
} from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  BOUNDARY_SET_ID_RE, MAX_BOUNDARY_BYTES, MAX_PROVENANCE_BYTES, boundaryDirFor, boundaryFileNames,
  geometryPointCount, isBoundarySetId, loadBoundarySet, parseGeoJson, simplifyCollection,
} from "../../servers/shared/boundary-sets.js";

const USAGE = `Usage:
  node scripts/cli/boundary-set.mjs list <projectId>
  node scripts/cli/boundary-set.mjs show <projectId> <id>
  node scripts/cli/boundary-set.mjs add <projectId> <file.geojson> --id <id> --title <title>
       --source <publisher and layer> --licence <licence> [--join-key <property>]
       [--retrieved YYYY-MM-DD] [--precision 0.001] [--replace]
  node scripts/cli/boundary-set.mjs remove <projectId> <id>`;

/** The tolerance `add` simplifies at when `--precision` names none: about 111 m, a usual export value. */
const DEFAULT_PRECISION = 0.001;

/** Today, as the receipt's `retrieved` when the owner names no date. */
function today() {
  return new Date().toISOString().slice(0, 10);
}

/** A project id as the folder path uses it: digits only, so no id can walk out of the data dir. */
function projectIdOf(value) {
  const text = String(value == null ? "" : value);
  return /^\d+$/.test(text) ? Number(text) : null;
}

/** One command line split into its positional words and its `--name value` / bare `--name` flags. */
function parseArgs(argv) {
  const positional = [];
  const flags = {};
  const bare = new Set();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const name = arg.slice(2);
    const next = argv[index + 1];
    if (next === undefined || next.startsWith("--")) {
      bare.add(name);
      continue;
    }
    flags[name] = next;
    index += 1;
  }
  return { positional, flags, bare };
}

/** Write one file in the folder: 0644, through a temporary name, so a half-written set is never loaded. */
function writeFileAtomic(dir, name, bytes) {
  const target = join(dir, name);
  const tmp = join(dir, `.${name}.${process.pid}.tmp`);
  try { unlinkSync(tmp); } catch { /* nothing left over */ }
  const fd = openSync(tmp, "wx", 0o644);
  try {
    writeSync(fd, bytes);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmp, target);
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* gone */ }
    throw err;
  }
}

/** `add`: simplify the file, compose the receipt, check the pair, then write both. */
function add({ projectId, file, flags, bare, stdout }) {
  const id = flags.id;
  if (!isBoundarySetId(id)) {
    return `that is not a boundary set id: use lower case letters, digits and hyphens, starting with a letter (${BOUNDARY_SET_ID_RE})\n`;
  }
  for (const required of ["id", "title", "source", "licence", "join-key"]) {
    if (!flags[required]) return `--${required} is required${required === "join-key" ? ": the feature property that names a region" : ""}\n`;
  }
  const joinKey = flags["join-key"];
  const retrieved = flags.retrieved || today();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(retrieved)) return `--retrieved must be YYYY-MM-DD\n`;
  const precision = flags.precision === undefined ? DEFAULT_PRECISION : Number(flags.precision);
  if (!(Number.isFinite(precision) && precision > 0)) return `--precision must be a number above zero\n`;

  const dir = boundaryDirFor(projectId);
  const names = boundaryFileNames(id);
  if (!bare.has("replace") && (existsSync(join(dir, names.geojson)) || existsSync(join(dir, names.provenance)))) {
    return `boundary set ${id} already exists in ${dir}: pass --replace to overwrite it\n`;
  }

  let raw;
  try {
    raw = readFileSync(file);
  } catch {
    return `cannot read ${file}\n`;
  }
  if (raw.length > MAX_BOUNDARY_BYTES) {
    return `${file} is larger than the ${MAX_BOUNDARY_BYTES}-byte limit for a boundary set\n`;
  }
  let collection;
  try {
    collection = JSON.parse(raw.toString("utf8"));
  } catch {
    return `${file} is not JSON\n`;
  }
  let simplified;
  try {
    simplified = simplifyCollection(collection, precision);
  } catch (err) {
    const code = err && err.code ? err.code : "bad_shape";
    return code === "ring_emptied"
      ? `simplifying at ${precision} would leave a ring with fewer than four points: use a smaller --precision\n`
      : `${file} is not a FeatureCollection of polygons (${code})\n`;
  }

  const receipt = {
    id,
    title: flags.title,
    source: flags.source,
    licence: flags.licence,
    retrieved,
    joinKey,
    features: simplified.features.length,
    properties: [...new Set(simplified.features.flatMap((feature) => Object.keys(feature.properties || {})))],
    precision,
  };
  const receiptBytes = Buffer.from(`${JSON.stringify(receipt, null, 2)}\n`, "utf8");
  if (receiptBytes.length > MAX_PROVENANCE_BYTES) return `the receipt is larger than ${MAX_PROVENANCE_BYTES} bytes\n`;
  const geojsonBytes = Buffer.from(JSON.stringify(simplified), "utf8");
  if (geojsonBytes.length > MAX_BOUNDARY_BYTES) {
    return `the simplified set is still larger than ${MAX_BOUNDARY_BYTES} bytes\n`;
  }

  // Check the pair the way a report will read it BEFORE anything is written: the same loader.
  let points = 0;
  try {
    const features = parseGeoJson(geojsonBytes, receipt);
    for (const feature of features) points += geometryPointCount(feature.geometry);
  } catch (err) {
    const code = err && err.code ? err.code : "bad_shape";
    return code === "boundary_set_mismatch"
      ? `every feature needs a non-empty "${joinKey}" property, and no two may share one\n`
      : `${file} is not a usable boundary set (${code})\n`;
  }

  mkdirSync(dir, { recursive: true });
  writeFileAtomic(dir, names.provenance, receiptBytes);
  writeFileAtomic(dir, names.geojson, geojsonBytes);
  let checked;
  try {
    checked = loadBoundarySet(dir, id);
  } catch (err) {
    return `the set was written but does not load (${err && err.code ? err.code : "read_failed"})\n`;
  }
  stdout.write(`added ${id}: ${checked.featureCount} features, ${points} points, simplified at ${precision} in ${dir}\n`);
  return 0;
}

export async function main({ argv = process.argv.slice(2), stdout = process.stdout, stderr = process.stderr } = {}) {
  const out = (text) => stdout.write(text);
  const fail = (text) => { stderr.write(text); return 1; };
  if (argv.includes("--help") || argv.includes("-h")) { out(`${USAGE}\n`); return 0; }

  const [verb, ...rest] = argv;
  const { positional, flags, bare } = parseArgs(rest);
  const projectId = projectIdOf(positional[0]);
  if (projectId === null) return fail(`needs a numeric project id\n${USAGE}\n`);
  const dir = boundaryDirFor(projectId);

  if (verb === "list") {
    let names = [];
    try {
      names = readdirSync(dir);
    } catch {
      out(`no boundary sets in ${dir}\n`);
      return 0;
    }
    const ids = names
      .filter((name) => name.endsWith(".provenance.json"))
      .map((name) => name.slice(0, -".provenance.json".length))
      .filter((id) => isBoundarySetId(id))
      .sort();
    if (!ids.length) out(`no boundary sets in ${dir}\n`);
    for (const id of ids) {
      try {
        const set = loadBoundarySet(dir, id);
        out(`${set.id}  ${set.featureCount} features  ${set.title}  (${set.licence}, retrieved ${set.retrieved})\n`);
      } catch (err) {
        out(`${id}  UNUSABLE (${err && err.code ? err.code : "read_failed"})\n`);
      }
    }
    return 0;
  }

  if (verb === "show") {
    const id = positional[1];
    if (!isBoundarySetId(id)) return fail(`that is not a boundary set id\n${USAGE}\n`);
    let set;
    try {
      set = loadBoundarySet(dir, id);
    } catch (err) {
      return fail(`cannot load ${id}: ${err && err.code ? err.code : "read_failed"}\n`);
    }
    out(`id:         ${set.id}\n`);
    out(`title:      ${set.title}\n`);
    out(`source:     ${set.source}\n`);
    out(`licence:    ${set.licence}\n`);
    out(`retrieved:  ${set.retrieved}\n`);
    out(`join key:   ${set.joinKey}\n`);
    out(`features:   ${set.featureCount}\n`);
    if (set.precision) out(`precision:  ${set.precision}\n`);
    if (set.properties && set.properties.length) out(`properties: ${set.properties.join(", ")}\n`);
    let points = 0;
    for (const feature of set.features) points += geometryPointCount(feature.geometry);
    out(`points:     ${points}\n`);
    out(`folder:     ${dir}\n`);
    return 0;
  }

  if (verb === "add") {
    const file = positional[1];
    if (!file) return fail(`add needs a GeoJSON file\n${USAGE}\n`);
    const answer = add({ projectId, file, flags, bare, stdout });
    if (typeof answer === "string") return fail(answer);
    return answer;
  }

  if (verb === "remove") {
    const id = positional[1];
    if (!isBoundarySetId(id)) return fail(`that is not a boundary set id\n${USAGE}\n`);
    const names = boundaryFileNames(id);
    let removed = 0;
    for (const name of [names.provenance, names.geojson]) {
      try {
        unlinkSync(join(dir, name));
        removed += 1;
      } catch {
        // Already gone: removing a set twice is not an error.
      }
    }
    out(removed ? `removed ${id}\n` : `no boundary set ${id} in ${dir}\n`);
    return 0;
  }

  return fail(`${verb ? `unknown command "${verb}"` : "needs a command"}\n${USAGE}\n`);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.exitCode = await main();
}