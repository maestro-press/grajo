/**
 * Ramble anatomy — the spine's segmental kinematics.
 *
 * Every interspace from L5-S1 to C0-C1 is its own joint, and a total trunk or
 * neck angle is shared over its joints in proportion to the published
 * flexion-extension range of each interspace, so the neck's vertebrae travel
 * with the angle they are given instead of staying with the torso. Synthetic
 * data only: a straight vertical spine with 25 pivots 20 mm apart, no
 * BodyParts3D cache, no Blender, no network.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..");
const POSE_DIR = join(REPO, "scripts", "ramble-anatomy", "pose");
/* The driver lives beside the module it drives: nothing outside pose/ imports
 * spine.py, a test only spawns this file as its own process. */
const DRIVER_PATH = join(POSE_DIR, "tests", "drive_spine.py");

const haveNumpy = () => {
  try {
    execFileSync("python3", ["-I", "-c", "import numpy"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};
const python = haveNumpy();
const SKIP_REASON = "numpy not installed: python half not run";

/** A test of the python half: skipped, visibly, when this host has no numpy. */
const pythonTest = (name, body) => test(name, (t) => {
  if (!python) return t.skip(SKIP_REASON);
  return body(t);
});

/**
 * The spine module is driven from `pose/tests/drive_spine.py`, which every test
 * here spawns as a separate process: one JSON report per scenario, printed to
 * stdout.
 */
const runDriver = (scenario) =>
  JSON.parse(execFileSync("python3", ["-I", DRIVER_PATH, scenario], { encoding: "utf8" }));

/** An angle folded into [-pi, pi). */
const wrap = (angle) => ((angle + Math.PI) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI) - Math.PI;

/* ── the ranges ───────────────────────────────────────────────────────────── */

pythonTest("ROM_DEG: 25 interspaces with the cited ranges, ordered like JOINTS_UP", () => {
  const report = runDriver("rom");
  assert.equal(report.count, 25, "one entry per interspace");
  assert.deepEqual(report.order, report.joinOrder, "the table runs bottom to top, as JOINTS_UP does");

  const cited = {
    "C0-C1": 25,
    "C1-C2": 20,
    "C5-C6": 20,
    "T1-T2": 4,
    "T7-T8": 6,
    "T12-L1": 12,
    "L4-L5": 16,
    "L5-S1": 17,
  };
  for (const [name, degrees] of Object.entries(cited)) {
    assert.equal(report.rom[name], degrees, name + " has the cited range");
  }

  assert.equal(report.trunk.length, 17, "17 trunk joints");
  assert.equal(report.neck.length, 8, "8 neck joints");
  assert.equal(report.trunk[0], "L5-S1", "the trunk starts at the lumbosacral joint");
  assert.equal(report.trunk[report.trunk.length - 1], "T1-T2", "and ends between the first two thoracic vertebrae");
  assert.equal(report.neck[0], "C7-T1");
  assert.equal(report.neck[report.neck.length - 1], "C0-C1", "the topmost joint is the skull's");
  assert.deepEqual([...report.trunk, ...report.neck], report.joinOrder, "the two spans cover the chain once");

  assert.equal(report.vertebrae.length, 24, "24 vertebrae");
  assert.deepEqual(report.vertebrae.slice(0, 2), ["L5", "L4"], "the vertebrae start at the bottom");
  assert.deepEqual(report.vertebrae.slice(-2), ["C2", "C1"]);

  for (let index = 0; index < 24; index += 1) {
    assert.equal(report.joinOrder[index].split("-")[0], report.vertebrae[index],
      report.joinOrder[index] + " sits below " + report.vertebrae[index]);
  }
  assert.equal(report.joinOrder[24], "C0-C1", "joint 24 is the one between the atlas and the skull");
});

/* ── sharing an angle over the joints ─────────────────────────────────────── */

pythonTest("share_angle: shares add to the total and follow the ranges", () => {
  const report = runDriver("share");
  assert.ok(Math.abs(report.sum - report.total) < 1e-15, "the trunk shares add to the total: " + report.sum);
  assert.ok(Math.abs(report.allSums - report.total) < 1e-15, "as do all 25: " + report.allSums);
  assert.ok(Math.abs(report.neckSum - report.neckTotal) < 1e-15, "and the neck's: " + report.neckSum);

  for (const ratio of report.ratios) {
    assert.ok(Math.abs(ratio - 1) < 1e-12, "each share is proportional to ROM_DEG: " + ratio);
  }

  assert.ok(report.shares["L5-S1"] > report.shares["T3-T4"],
    "the mobile lumbosacral joint moves more than a stiff thoracic one: " +
    report.shares["L5-S1"] + " against " + report.shares["T3-T4"]);

  for (const value of report.zero) assert.equal(value, 0, "a zero total leaves every joint at zero");

  assert.ok(report.unknown.raised, "an unknown interspace raises");
  assert.match(report.unknown.message, /C1-L2/, "the message names it: " + report.unknown.message);
  assert.ok(report.empty.raised, "an empty joint list raises");
  assert.match(report.empty.message, /empty/);
});

/* ── the chain ────────────────────────────────────────────────────────────── */

pythonTest("chain: zero angles leave every vertebra and the skull where the base puts them", () => {
  const report = runDriver("chain");
  assert.ok(report.zeroIdentities < 1e-15, "every entry of a zero-angle chain is the identity: " + report.zeroIdentities);
  assert.ok(report.zeroOrientationMax < 1e-15, "and carries no orientation");
  assert.ok(Math.abs(report.baseOrientation) < 1e-15, "the identity base has no orientation");
  assert.equal(report.rigid.length, 25, "24 vertebrae and the skull");
});

pythonTest("chain: every vertebra transform is a proper rigid motion about Y", () => {
  for (const [index, entry] of runDriver("chain").rigid.entries()) {
    assert.ok(entry.orthonormal < 1e-12, "R^T R is the identity at entry " + index + ": " + entry.orthonormal);
    assert.ok(Math.abs(entry.det - 1) < 1e-12, "det 1 at entry " + index + ": " + entry.det);
    assert.deepEqual(entry.bottomRow, [0, 0, 0, 1], "an affine transform at entry " + index);
    assert.ok(Math.abs(entry.yRow[1] - 1) < 1e-15, "the Y row stays (0, 1, 0) at entry " + index);
    assert.deepEqual([entry.yRow[0], entry.yRow[2]], [0, 0], "nothing leaks into or out of Y at entry " + index);
    assert.deepEqual(entry.yColumn, [0, 1, 0], "nor across it: the column is (0, 1, 0) at entry " + index);
    assert.equal(entry.yTranslation, 0, "Y is untouched by the pose at entry " + index);
  }
});

pythonTest("chain: a vertebra's orientation is the base's plus the joints below it and its own", () => {
  const report = runDriver("chain");
  for (const [index, orientation] of report.orientations.entries()) {
    const expected = report.baseOrientation + report.sums[index];
    assert.ok(Math.abs(wrap(orientation - expected)) < 1e-12,
      "entry " + index + " turns by the angles 0.." + index + ": " + orientation + " against " + expected);
  }
  assert.equal(report.orientations.length, 25, "vertebra by vertebra, the skull last");
});

pythonTest("chain: a joint rotation leaves its own pivot where it is", () => {
  const report = runDriver("chain");
  assert.ok(report.pivotMovedMm < 1e-12, "the pivot is a fixed point: " + report.pivotMovedMm + " mm");
  assert.ok(report.zeroPivotMovedMm < 1e-15, "and a zero rotation moves nothing at all");
});

/* ── bending the trunk ────────────────────────────────────────────────────── */

pythonTest("bend: a 40 degree trunk angle turns T1 by exactly 40 degrees, one joint at a time", () => {
  const report = runDriver("bend");
  const turned = wrap((report.degrees[report.t1] - report.baseOrientationDeg) * Math.PI / 180) * 180 / Math.PI;
  assert.ok(Math.abs(turned - report.total) < 1e-9, "T1 ends up at the shared total: " + turned + " degrees");

  for (let index = 0; index < report.t1; index += 1) {
    assert.ok(report.degrees[index + 1] > report.degrees[index],
      "the orientation grows from " + report.degrees[index] + " to " + report.degrees[index + 1] + " at entry " + index);
  }
  for (let index = report.t1 + 1; index < 24; index += 1) {
    assert.ok(Math.abs(wrap((report.degrees[index] - report.degrees[report.t1]) * Math.PI / 180)) < 1e-12,
      "with the neck joints at zero the cervical vertebrae keep T1's orientation: entry " + index);
  }
});

/* ── the head ─────────────────────────────────────────────────────────────── */

pythonTest("head: the skull ends at the head angle for every head and pelvis angle", () => {
  const report = runDriver("head");
  const headAngles = new Set();
  const trunkByPelvis = new Map();
  for (const row of report.rows) {
    const turned = wrap((row.headOrientationDeg - row.headDeg) * Math.PI / 180) * 180 / Math.PI;
    assert.ok(Math.abs(turned) < 1e-9,
      "head " + row.headDeg + " over a pelvis at " + row.pelvisDeg + " lands at " + row.headOrientationDeg);
    headAngles.add(row.headDeg);

    /* The trunk fit never sees the head, so the pelvis alone sets the trunk total. */
    if (trunkByPelvis.has(row.pelvisDeg)) {
      const expected = trunkByPelvis.get(row.pelvisDeg);
      assert.ok(Math.abs(row.trunkTotalDeg - expected) < 1e-9,
        "the trunk total does not follow the head: " + row.trunkTotalDeg + " against " + expected);
    } else {
      trunkByPelvis.set(row.pelvisDeg, row.trunkTotalDeg);
    }
    assert.ok(row.pivotSplitMm < 1e-9,
      "the C0-C1 pivot rides C1 at head " + row.headDeg + ": " + row.pivotSplitMm + " mm");
  }
  assert.deepEqual([...headAngles].sort((a, b) => a - b), [-30, 0, 55], "three head angles");
  assert.equal(report.rows.length, 9, "three head angles over three pelvis angles");
  for (const row of report.rows) {
    assert.deepEqual(row.matrixShape, [25, 4, 4]);
    assert.equal(row.jointNames.length, 25, "every interspace is reported");
    assert.equal(row.jointNames[0], "L5-S1");
    assert.equal(row.jointNames[24], "C0-C1");
    assert.ok(Math.abs(row.fitResidualDeg) < 1e-6, "the trunk fit leaves the shoulder on its target: " + row.fitResidualDeg);
  }
});

pythonTest("head: the skull's own joint turns the skull about the C0-C1 pivot and nothing else", () => {
  const report = runDriver("skull");
  const first = report.rows[0];
  for (const row of report.rows) {
    assert.ok(row.splitMm < 1e-9,
      "the C1 transform and the skull put the C0-C1 pivot in the same place: " + row.splitMm + " mm");
    const apart = Math.hypot(row.pivot[0] - first.pivot[0], row.pivot[2] - first.pivot[2]);
    assert.ok(apart < 1e-9,
      "a skull at " + row.skullDeg + " degrees leaves the pivot where it was: " + apart + " mm");
    const turned = wrap((row.headOrientationDeg - row.c1OrientationDeg - row.skullDeg) * Math.PI / 180) * 180 / Math.PI;
    assert.ok(Math.abs(turned) < 1e-9,
      "the skull is turned on from C1 by its own angle alone: " + turned + " degrees off");
    assert.ok(Math.abs(row.c1OrientationDeg - first.c1OrientationDeg) < 1e-12,
      "and C1 itself does not move for any skull angle: " + row.c1OrientationDeg + " against " + first.c1OrientationDeg);
  }
});

/* ── fitting the trunk to the figure's shoulder ───────────────────────────── */

pythonTest("fit: the posed shoulder lands on the target direction", () => {
  const report = runDriver("fit");
  assert.equal(report.fits.length, 5, "five target directions");
  for (const fit of report.fits) {
    assert.ok(Math.abs(fit.residualRad) < 1e-6,
      "target " + fit.targetDeg + " leaves a residual of " + fit.residualRad + " rad");
    assert.ok(Math.abs(fit.directionErrorRad) < 1e-6,
      "the posed shoulder points at " + fit.targetDeg + " within " + fit.directionErrorRad + " rad");
    assert.ok(fit.distanceMm > 0, "the shoulder keeps its distance from the origin: " + fit.distanceMm);
  }
});

pythonTest("fit: a target the spine can never point at falls back to the nearest angle", () => {
  const report = runDriver("fit");
  assert.equal(typeof report.fallbackTotalDeg, "number", "the fallback returns an angle");
  assert.ok(Number.isFinite(report.fallbackResidualRad), "and its residual");
  assert.ok(Math.abs(report.fallbackResidualRad) > 0.1, "the residual is a real miss, not a root: " + report.fallbackResidualRad);
});

/* ── validation ───────────────────────────────────────────────────────────── */

pythonTest("validation: a wrong shape raises a ValueError naming the argument", () => {
  const report = runDriver("errors");
  const naming = {
    base: /base/,
    pivots: /pivots/,
    angles: /angles/,
    pivot: /pivot/,
    pelvis: /pelvis_matrix/,
    rest: /rest/,
    shoulder: /point_rest/,
    indexOrder: /trunk_indices/,
  };
  for (const [key, pattern] of Object.entries(naming)) {
    assert.ok(report[key].raised, key + " raises");
    assert.match(report[key].message, pattern, key + " names its argument: " + report[key].message);
  }
});