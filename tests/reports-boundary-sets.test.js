// T4a: a boundary set is the owner's own GeoJSON in the project's folder, plus the receipt that says where
// it came from. What this file pins:
//   - a set is loaded BY ID ONLY: `..`, an absolute path, a URL, a dotted name and a stray segment are all
//     refused by the id regex before any path is built or the filesystem is touched;
//   - the read is confined the way `workspace-file.js` confines one: a symlink out of the folder, a FIFO, a
//     file that grew past the cap and a missing receipt are each refused with their own code word, and no
//     filesystem message ever reaches the answer;
//   - every required receipt field is refused when it is absent, and the receipt's `id`, its `joinKey` and
//     its `features` count must describe the file that sits beside it;
//   - simplification reduces a ring's points, keeps a closed ring closed, and refuses a ring it would leave
//     with fewer than four positions;
//   - a set over the vertex cap (200,000 positions) or the ring cap (20,000 rings) is refused at load, before
//     any simplification.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "reports-boundary-sets-"));
process.env.CROW_DATA_DIR = join(root, "data");
process.env.CROW_HOME = join(root, "home");
delete process.env.CROW_DB_PATH;
mkdirSync(process.env.CROW_DATA_DIR, { recursive: true });
mkdirSync(process.env.CROW_HOME, { recursive: true });

const FIXTURES = new URL("./fixtures/boundaries/", import.meta.url).pathname;

const {
  BOUNDARY_SET_ID_RE, MAX_BOUNDARY_BYTES, MAX_BOUNDARY_RINGS, MAX_BOUNDARY_VERTICES, MAX_PROVENANCE_BYTES,
  boundaryDirFor, boundaryFileNames, geometryPointCount, isBoundarySetId, loadBoundarySet, parseGeoJson,
  parseProvenance, readConfinedFile, simplifyCollection, simplifyGeometry, simplifyRing,
} = await import("../servers/shared/boundary-sets.js");
const { main: boundarySetCli } = await import("../scripts/cli/boundary-set.mjs");

const ID = "choropleth-3";

after(() => {
  rmSync(root, { recursive: true, force: true });
});

/** A fresh folder holding the 3-region fixture pair under its own id. */
function fixtureDir() {
  const dir = mkdtempSync(join(root, "bound-"));
  copyFileSync(join(FIXTURES, "choropleth-3.geojson"), join(dir, `${ID}.geojson`));
  copyFileSync(join(FIXTURES, "choropleth-3.provenance.json"), join(dir, `${ID}.provenance.json`));
  return dir;
}

/** The fixture's own FeatureCollection, as an object this file may edit. */
function fixtureCollection() {
  return JSON.parse(readFileSync(join(FIXTURES, "choropleth-3.geojson"), "utf8"));
}

/** The fixture's own receipt, as an object this file may edit. */
const RECEIPT = JSON.parse(readFileSync(join(FIXTURES, "choropleth-3.provenance.json"), "utf8"));

/** Write one set into `dir`: the receipt and the collection this test composed. */
function writeSet(dir, receipt, collection, id = ID) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${id}.provenance.json`), JSON.stringify(receipt), "utf8");
  writeFileSync(join(dir, `${id}.geojson`), JSON.stringify(collection), "utf8");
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

/* ------------------------------------------------------------------ where a set lives */

test("a set's folder is the project's own boundaries folder", () => {
  assert.equal(boundaryDirFor(6), join(process.env.CROW_DATA_DIR, "projects", "6", "boundaries"));
  assert.deepEqual(boundaryFileNames("tx-school-districts"), {
    geojson: "tx-school-districts.geojson",
    provenance: "tx-school-districts.provenance.json",
  });
});

test("the id regex is the whole of where a set may be", () => {
  assert.equal(BOUNDARY_SET_ID_RE.test("tx-school-districts-2024"), true);
  assert.equal(isBoundarySetId("choropleth-3"), true);
  for (const bad of [
    "../outside", "/etc/passwd", "https://example.com/districts.geojson", "tx-districts.geojson",
    "C:\\districts", "Upper", "9-districts", "tx/districts", "tx districts", "", "tx..", "a".repeat(65),
  ]) {
    assert.equal(isBoundarySetId(bad), false, `${JSON.stringify(bad)} is not a boundary set id`);
  }
  const dir = fixtureDir();
  for (const bad of ["../choropleth-3", "/etc/passwd", "choropleth-3.geojson", "https://example.com/x"]) {
    assert.equal(codeOf(() => loadBoundarySet(dir, bad)), "bad_settings", `${bad} never reaches the filesystem`);
  }
});

/* ------------------------------------------------------------------ the confined read */

test("a set loads by id, with the receipt the map prints", () => {
  const set = loadBoundarySet(fixtureDir(), ID);
  assert.equal(set.id, ID);
  assert.equal(set.title, "Sample districts");
  assert.equal(set.source, "Example bureau, Districts layer (sample)");
  assert.equal(set.licence, "unverified", "an unverified licence is a value, shown as it is");
  assert.equal(set.retrieved, "2026-02-07");
  assert.equal(set.joinKey, "region_id");
  assert.equal(set.featureCount, 3);
  assert.deepEqual(set.features.map((feature) => feature.key), ["001", "002", "003"]);
  assert.deepEqual(set.properties, ["region_id", "name"]);
  assert.equal(set.precision, 0.001);
  assert.equal(geometryPointCount(set.features[0].geometry), 5);
});

test("a missing receipt, a missing file and an oversize file are each refused", () => {
  const onlyGeoJson = mkdtempSync(join(root, "bound-"));
  copyFileSync(join(FIXTURES, "choropleth-3.geojson"), join(onlyGeoJson, `${ID}.geojson`));
  assert.equal(codeOf(() => loadBoundarySet(onlyGeoJson, ID)), "file_not_found",
    "the receipt is required, not optional");

  const onlyReceipt = mkdtempSync(join(root, "bound-"));
  copyFileSync(join(FIXTURES, "choropleth-3.provenance.json"), join(onlyReceipt, `${ID}.provenance.json`));
  assert.equal(codeOf(() => loadBoundarySet(onlyReceipt, ID)), "file_not_found");

  const big = fixtureDir();
  writeFileSync(join(big, `${ID}.geojson`), Buffer.alloc(MAX_BOUNDARY_BYTES + 1, 0x20));
  assert.equal(codeOf(() => loadBoundarySet(big, ID)), "too_large");
  assert.equal(MAX_PROVENANCE_BYTES, 64 * 1024);
});

test("a symlink out of the folder is refused even with an innocent name", () => {
  const outside = join(root, "outside.geojson");
  writeFileSync(outside, JSON.stringify(fixtureCollection()), "utf8");
  const dir = mkdtempSync(join(root, "bound-"));
  copyFileSync(join(FIXTURES, "choropleth-3.provenance.json"), join(dir, `${ID}.provenance.json`));
  symlinkSync(outside, join(dir, `${ID}.geojson`));
  assert.equal(codeOf(() => loadBoundarySet(dir, ID)), "path_refused");
});

test("a FIFO is refused as not a file, without being read", { skip: mkfifoSkipped() }, () => {
  const dir = mkdtempSync(join(root, "bound-"));
  copyFileSync(join(FIXTURES, "choropleth-3.provenance.json"), join(dir, `${ID}.provenance.json`));
  execFileSync("mkfifo", [join(dir, `${ID}.geojson`)]);
  assert.equal(codeOf(() => loadBoundarySet(dir, ID)), "not_a_file");
});

/** Can this computer make a FIFO? The FIFO test skips with a reason when it cannot. */
function mkfifoSkipped() {
  try {
    const probe = join(root, "mkfifo-probe");
    execFileSync("mkfifo", [probe]);
    rmSync(probe, { force: true });
    return false;
  } catch {
    return "mkfifo is not on this computer";
  }
}

test("a confined read refuses a name that is not a plain file name", () => {
  const dir = fixtureDir();
  for (const name of ["", ".", "..", "../choropleth-3.geojson", "sub/choropleth-3.geojson", "a\\b"]) {
    assert.equal(codeOf(() => readConfinedFile(dir, name, 1024)), "path_refused", JSON.stringify(name));
  }
});

/* ------------------------------------------------------------------ the receipt */

test("every required receipt field is refused when it is absent", () => {
  const dir = fixtureDir();
  for (const field of ["id", "title", "source", "licence", "retrieved", "joinKey", "features"]) {
    const receipt = { ...RECEIPT };
    delete receipt[field];
    const code = codeOf(() => parseProvenance(JSON.stringify(receipt), ID));
    assert.ok(code === "bad_shape" || code === "boundary_set_mismatch", `${field} absent: ${code}`);
  }
  // A receipt that names another set is a receipt for another map.
  assert.equal(codeOf(() => parseProvenance(JSON.stringify({ ...RECEIPT, id: "other-set" }), ID)),
    "boundary_set_mismatch");
  // Shapes, not just presence.
  for (const broken of [
    { ...RECEIPT, title: "" },
    { ...RECEIPT, title: "x".repeat(121) },
    { ...RECEIPT, source: "x".repeat(301) },
    { ...RECEIPT, licence: "x".repeat(121) },
    { ...RECEIPT, retrieved: "7 February 2026" },
    { ...RECEIPT, joinKey: "" },
    { ...RECEIPT, features: 0 },
    { ...RECEIPT, features: 3.5 },
    { ...RECEIPT, properties: [1] },
    { ...RECEIPT, precision: 0 },
    { ...RECEIPT, title: "two\nlines" },
  ]) {
    assert.equal(codeOf(() => parseProvenance(JSON.stringify(broken), ID)), "bad_shape", JSON.stringify(broken));
  }
  assert.equal(codeOf(() => parseProvenance("{", ID)), "bad_json");
  // The OPTIONAL fields may be absent.
  const lean = { ...RECEIPT };
  delete lean.properties;
  delete lean.precision;
  const parsed = parseProvenance(JSON.stringify(lean), ID);
  assert.equal(parsed.properties, null);
  assert.equal(parsed.precision, null);
});

test("a feature count, a duplicate key and a missing join key are mismatches", () => {
  const dir = fixtureDir();
  const collection = fixtureCollection();

  const wrongCount = writeSet(mkdtempSync(join(root, "bound-")), { ...RECEIPT, features: 4 }, collection);
  assert.equal(codeOf(() => loadBoundarySet(wrongCount, ID)), "boundary_set_mismatch");

  const duplicate = fixtureCollection();
  duplicate.features[1].properties.region_id = duplicate.features[0].properties.region_id;
  const dirDuplicate = writeSet(mkdtempSync(join(root, "bound-")), RECEIPT, duplicate);
  assert.equal(codeOf(() => loadBoundarySet(dirDuplicate, ID)), "boundary_set_mismatch");

  const missing = fixtureCollection();
  delete missing.features[2].properties.region_id;
  const dirMissing = writeSet(mkdtempSync(join(root, "bound-")), RECEIPT, missing);
  assert.equal(codeOf(() => loadBoundarySet(dirMissing, ID)), "boundary_set_mismatch");

  // The receipt the fixture ships is the one that describes the file it ships.
  assert.equal(loadBoundarySet(dir, ID).featureCount, 3);
});

test("a file that is not a polygon FeatureCollection is bad_shape", () => {
  const dir = mkdtempSync(join(root, "bound-"));
  for (const broken of [
    { type: "Feature", features: [] },
    { type: "FeatureCollection", features: [] },
    { type: "FeatureCollection", features: [{ type: "Feature", properties: {} }] },
    {
      type: "FeatureCollection",
      features: [{
        type: "Feature",
        properties: { region_id: "001" },
        geometry: { type: "Point", coordinates: [0, 0] },
      }],
    },
    {
      type: "FeatureCollection",
      features: [{
        type: "Feature",
        properties: { region_id: "001" },
        geometry: { type: "Polygon", coordinates: [[[0, 0], [1, 0], [1, 1]]] },
      }],
    },
    {
      type: "FeatureCollection",
      features: [{
        type: "Feature",
        properties: { region_id: "001" },
        geometry: { type: "Polygon", coordinates: [[[0, 0], [1, 0], [1, 1], [500, 0], [0, 0]]] },
      }],
    },
  ]) {
    writeSet(dir, { ...RECEIPT, features: 1 }, broken);
    assert.equal(codeOf(() => loadBoundarySet(dir, ID)), "bad_shape", JSON.stringify(broken));
  }
  assert.equal(codeOf(() => parseGeoJson("{", { ...RECEIPT, features: 1 })), "bad_json");
});

test("a set over the vertex or ring cap is refused at load, before any simplification", () => {
  assert.equal(MAX_BOUNDARY_VERTICES, 200_000);
  assert.equal(MAX_BOUNDARY_RINGS, 20_000);

  // One closed ring carrying one position past the vertex cap. Built here, never shipped as a fixture.
  const dense = [];
  for (let index = 0; index <= MAX_BOUNDARY_VERTICES; index += 1) dense.push([(index % 360) - 180, 0]);
  dense[dense.length - 1] = dense[0].slice();
  const denseCollection = {
    type: "FeatureCollection",
    features: [{
      type: "Feature",
      properties: { region_id: "001" },
      geometry: { type: "Polygon", coordinates: [dense] },
    }],
  };
  const denseDir = writeSet(mkdtempSync(join(root, "bound-")), { ...RECEIPT, features: 1 }, denseCollection);
  assert.equal(codeOf(() => loadBoundarySet(denseDir, ID)), "too_large",
    "the loader refuses a set past the vertex cap");
  // The CLI simplifies BEFORE it writes, so the same cap is checked before its first RDP pass.
  assert.equal(codeOf(() => simplifyCollection(denseCollection, 0.001)), "too_large",
    "and simplification refuses it before simplifying anything");

  // One MultiPolygon carrying one ring past the ring cap, well under the vertex cap: the other bound bites.
  const manyRings = [];
  for (let index = 0; index <= MAX_BOUNDARY_RINGS; index += 1) {
    manyRings.push([[[0, 0], [1, 0], [1, 1], [0, 0]]]);
  }
  const ringCollection = {
    type: "FeatureCollection",
    features: [{
      type: "Feature",
      properties: { region_id: "001" },
      geometry: { type: "MultiPolygon", coordinates: manyRings },
    }],
  };
  const ringDir = writeSet(mkdtempSync(join(root, "bound-")), { ...RECEIPT, features: 1 }, ringCollection);
  assert.equal(codeOf(() => loadBoundarySet(ringDir, ID)), "too_large",
    "the loader refuses a set past the ring cap");
  assert.equal(codeOf(() => simplifyCollection(ringCollection, 0.001)), "too_large");
});

test("a join key is a string, so a padded number and a plain one stay apart", () => {
  const collection = fixtureCollection();
  collection.features[0].properties.region_id = "001234";
  collection.features[1].properties.region_id = 1234;
  const dir = writeSet(mkdtempSync(join(root, "bound-")), { ...RECEIPT, features: 3 }, collection);
  const set = loadBoundarySet(dir, ID);
  assert.deepEqual(set.features.map((feature) => feature.key), ["001234", "1234", "003"]);
});

/* ------------------------------------------------------------------ simplification */

test("simplification drops points and keeps a closed ring closed", () => {
  const ring = [[0, 0], [1, 0.0001], [2, 0], [2, 2], [0, 2], [0, 0]];
  const simplified = simplifyRing(ring, 0.001);
  assert.equal(simplified.length, 5, "the mid point a tenth of a metre off the line is gone");
  assert.deepEqual(simplified[0], simplified[simplified.length - 1], "the ring is still closed");
  assert.deepEqual(simplified, [[0, 0], [2, 0], [2, 2], [0, 2], [0, 0]]);
  // A tolerance that keeps every point changes nothing.
  assert.equal(simplifyRing(ring, 0).length, ring.length);
});

test("a ring the tolerance would empty is refused, not written", () => {
  const thin = [[0, 0], [10, 0], [10, 0.00001], [0, 0]];
  assert.equal(codeOf(() => simplifyRing(thin, 0.001)), "ring_emptied");
  const collection = {
    type: "FeatureCollection",
    features: [{ type: "Feature", properties: { region_id: "001" }, geometry: { type: "Polygon", coordinates: [thin] } }],
  };
  assert.equal(codeOf(() => simplifyCollection(collection, 0.001)), "ring_emptied");
  // The draw-time simplifier keeps the ring whole instead: a map never loses a region to its own budget.
  const kept = simplifyGeometry({ type: "Polygon", coordinates: [thin] }, 0.001);
  assert.deepEqual(kept.coordinates[0], thin);

  assert.equal(simplifyCollection(fixtureCollection(), 0.001).features.length, 3);
  assert.equal(codeOf(() => simplifyCollection(fixtureCollection(), 0)), "bad_settings");
  assert.equal(codeOf(() => simplifyCollection({ type: "Feature" }, 0.001)), "bad_shape");
});

/* ------------------------------------------------------------------ the owner's CLI */

/** Run the CLI with captured output. */
async function cli(...argv) {
  const stdout = { text: "", write(chunk) { this.text += chunk; return true; } };
  const stderr = { text: "", write(chunk) { this.text += chunk; return true; } };
  const code = await boundarySetCli({ argv, stdout, stderr });
  return { code, out: stdout.text, err: stderr.text };
}

test("the CLI adds a set, prints it, refuses to overwrite it and removes it", async () => {
  const added = await cli(
    "add", "4", join(FIXTURES, "choropleth-3.geojson"),
    "--id", ID, "--title", "Sample districts", "--source", "Example bureau (sample)",
    "--licence", "unverified", "--join-key", "region_id", "--retrieved", "2026-02-07",
  );
  assert.equal(added.code, 0, added.err);
  assert.match(added.out, /^added choropleth-3: 3 features, 15 points, simplified at 0\.001/);

  const loaded = loadBoundarySet(boundaryDirFor(4), ID);
  assert.equal(loaded.title, "Sample districts");
  assert.equal(loaded.joinKey, "region_id");
  assert.equal(loaded.retrieved, "2026-02-07");
  assert.deepEqual(loaded.properties, ["region_id", "name"], "the receipt records the properties it saw");

  const listed = await cli("list", "4");
  assert.match(listed.out, /^choropleth-3 {2}3 features {2}Sample districts/m);

  const shown = await cli("show", "4", ID);
  assert.match(shown.out, /^join key: {3}region_id$/m);
  assert.match(shown.out, /^features: {3}3$/m);

  const again = await cli(
    "add", "4", join(FIXTURES, "choropleth-3.geojson"),
    "--id", ID, "--title", "Sample districts", "--source", "Example bureau (sample)",
    "--licence", "unverified", "--join-key", "region_id",
  );
  assert.equal(again.code, 1);
  assert.match(again.err, /already exists .*pass --replace/);

  const replaced = await cli(
    "add", "4", join(FIXTURES, "choropleth-3.geojson"),
    "--id", ID, "--title", "Sample districts, again", "--source", "Example bureau (sample)",
    "--licence", "unverified", "--join-key", "region_id", "--replace",
  );
  assert.equal(replaced.code, 0, replaced.err);
  assert.equal(loadBoundarySet(boundaryDirFor(4), ID).title, "Sample districts, again");

  const removed = await cli("remove", "4", ID);
  assert.equal(removed.code, 0);
  assert.match(removed.out, /^removed choropleth-3$/m);
  assert.equal(codeOf(() => loadBoundarySet(boundaryDirFor(4), ID)), "file_not_found");
});

test("the CLI refuses a bad id, a missing flag and a tolerance that would empty a ring", async () => {
  const source = join(FIXTURES, "choropleth-3.geojson");
  const base = ["--title", "T", "--source", "S", "--licence", "unverified", "--join-key", "region_id"];
  assert.equal((await cli("add", "5", source, "--id", "../escape", ...base)).code, 1);
  assert.equal((await cli("add", "5", source, "--id", "ok-set", "--title", "T")).code, 1);

  const thin = join(root, "thin.geojson");
  writeFileSync(thin, JSON.stringify({
    type: "FeatureCollection",
    features: [{
      type: "Feature",
      properties: { region_id: "001" },
      geometry: { type: "Polygon", coordinates: [[[0, 0], [10, 0], [10, 0.00001], [0, 0]]] },
    }],
  }), "utf8");
  const refused = await cli("add", "5", thin, "--id", "thin-set", ...base);
  assert.equal(refused.code, 1);
  assert.match(refused.err, /fewer than four points: use a smaller --precision/);
});