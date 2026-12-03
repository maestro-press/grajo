/**
 * Ramble anatomy — muscles anchored at their real origin and insertion.
 *
 * A muscle mesh touches a bone mesh only at its footprints, so those vertices
 * are pinned rigidly to the bone they touch and only the free belly is blended,
 * by position along the origin -> insertion path. The scenes here are synthetic:
 * two flat plates (bones) and a bar of vertices from one to the other, its end
 * stations half a millimetre off each plate. No BodyParts3D cache, no Blender,
 * no network.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const POSE_DIR = join(HERE, "..", "scripts", "ramble-anatomy", "pose");
/* The driver lives beside the module it drives: nothing outside pose/ imports
 * attach.py, a test only spawns this file as its own process. */
const DRIVER_PATH = join(POSE_DIR, "tests", "drive_attach.py");

const havePython = () => {
  try {
    execFileSync("python3", ["-I", "-c", "import numpy"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};
const python = havePython();
const SKIP_REASON = "numpy not installed: python half not run";

/** A test of the python half: skipped, visibly, when this host has no numpy. */
const pythonTest = (name, body) => test(name, (t) => {
  if (!python) return t.skip(SKIP_REASON);
  return body(t);
});

/**
 * The scenes live in `pose/tests/drive_attach.py`, which every test here spawns
 * as a separate process: a plate is a 3x3 grid of bone vertices in the Y/Z
 * plane at one X, and the bar repeats the same 3x3 grid at every station (every
 * millimetre, so a plate half a millimetre off a station touches that station's
 * nine vertices). The driver prints one JSON report per run.
 */
const runDriver = (scenario) =>
  JSON.parse(execFileSync("python3", ["-I", DRIVER_PATH, scenario], { encoding: "utf8" }));

const ROW_SUM = 1e-12;
const approx = (actual, expected, tolerance, label) =>
  assert.ok(Math.abs(actual - expected) <= tolerance,
    (label || "value") + ": expected " + expected + " +/- " + tolerance + ", got " + actual);

/* ── contact: the nearest bone vertex within reach ────────────────────────── */

pythonTest("nearest_contact: the nearest bone vertex in reach, and nothing outside it", () => {
  const report = runDriver("contact");
  assert.deepEqual(report.distance, [0.5, 0.5, 2.0, null], "distances to the nearest bone vertex");
  assert.deepEqual(report.label, [7, 7, 7, -1], "a point out of reach is labelled -1");
  assert.deepEqual(report.index, [0, 0, 0, -1], "and names no bone vertex");

  assert.equal(report.tieDistance, 1, "two bone vertices at the same distance");
  assert.equal(report.tieIndex, 0, "the lower bone vertex index wins the tie");
  assert.equal(report.tieLabel, 4);
});

/* ── the path ─────────────────────────────────────────────────────────────── */

pythonTest("path_axis: the long axis, sign fixed positive, and the coordinate spans the bar", () => {
  const report = runDriver("axis");
  approx(report.axis[0], 1, 1e-12, "the axis runs along X");
  approx(report.axis[1], 0, 1e-12, "with no Y");
  approx(report.axis[2], 0, 1e-12, "and no Z");
  for (let index = 0; index < 3; index += 1) approx(report.centre[index], [100, 0, 0][index], 1e-12, "centre[" + index + "]");

  assert.ok(report.spanLength > 199.9 && report.spanLength < 200.1,
    "the path spans the 200 mm bar, got " + report.spanLength);
  approx(report.spanMin, -100, 1e-9, "the near end is half a bar before the centre");
  approx(report.spanMax, 100, 1e-9, "and the far one half a bar after it");

  assert.ok(report.mirrorAxis[0] > 0.999, "the sign rule keeps the largest component positive when the bar is mirrored: " + report.mirrorAxis[0]);
  assert.ok(report.tallAxis[2] > 0.999, "a vertical bar takes the Z axis: " + report.tallAxis[2]);
});

/* ── two anchors: the ends are pinned, the belly blends ───────────────────── */

pythonTest("anchor_weights: both footprints are one-hot on their plate and bone A fades along the path", () => {
  const report = runDriver("two");
  assert.equal(report.contactVertices, 54, "three 9-vertex stations touch each plate");
  assert.deepEqual(report.contactLabels, [0, 1], "and they name the two plates");
  assert.equal(report.oneHotContacts, true, "every touching vertex is one-hot on the plate it touches");

  const w0 = report.stationW0;
  for (let index = 1; index < w0.length; index += 1) {
    assert.ok(w0[index] <= w0[index - 1] + 1e-12,
      "bone A never grows along the path: station " + index + " is " + w0[index] + " after " + w0[index - 1]);
  }
  approx(w0[0], 1, 1e-12, "the near end is all bone A");
  approx(w0[200], 0, 1e-12, "the far end is none of it");
  assert.ok(w0[3] > w0[197], "and it falls all the way, " + w0[3] + " -> " + w0[197]);

  const half = report.halfWeights;
  approx(half[0], 0.5, 1e-9, "halfway is half bone A");
  approx(half[1], 0.5, 1e-9, "and half bone B");

  approx(report.summary.rowSumMin, 1, ROW_SUM, "every row sums to 1");
  approx(report.summary.rowSumMax, 1, ROW_SUM, "every row sums to 1");
  assert.ok(report.summary.weightMin >= 0, "no negative weight: " + report.summary.weightMin);

  assert.equal(report.info.origin, 0, "the origin is the first anchor");
  assert.equal(report.info.insertion, 1, "the insertion the last");
  assert.equal(report.info.inferred, false);
  assert.equal(report.info.fallbackUsed, false);
  approx(report.info.pathLengthMm, 200, 1e-9, "pathLengthMm");
  assert.ok(report.info.contactFraction > 0 && report.info.contactFraction < 1,
    "contactFraction lies between 0 and 1: " + report.info.contactFraction);
  assert.equal(report.info.anchors.length, 2);
  assert.deepEqual(report.info.anchors.map((anchor) => anchor.bone), [0, 1], "the anchors run along the path");
  for (const anchor of report.info.anchors) {
    assert.ok(anchor.vertices > 0 && anchor.loMm <= anchor.meanMm && anchor.meanMm <= anchor.hiMm,
      "each footprint brackets its mean: " + JSON.stringify(anchor));
  }
});

/* ── three anchors: the middle footprint holds, the transitions stay local ── */

pythonTest("anchor_weights: a middle plate claims its footprint and each transition blends two bones", () => {
  const report = runDriver("three");
  assert.equal(report.middleOneHot, true, "the vertices inside the middle footprint are one-hot on it");
  assert.deepEqual(report.middleLabels, [2], "and they touch the middle plate");

  assert.deepEqual(report.leftNonzero, [0, 2],
    "before the middle footprint only the first and middle bones hold weight");
  approx(report.leftWeights[0] + report.leftWeights[2], 1, ROW_SUM, "and they add to 1");
  assert.ok(report.leftWeights[0] > 0 && report.leftWeights[2] > 0,
    "both neighbours of that transition hold the vertex: " + JSON.stringify(report.leftWeights));

  assert.deepEqual(report.rightNonzero, [1, 2],
    "past it only the middle and last bones hold weight");
  approx(report.rightWeights[1] + report.rightWeights[2], 1, ROW_SUM, "and they add to 1");
  assert.equal(report.rightWeights[0], 0, "the far segment is exactly 0, not merely small");

  approx(report.summary.rowSumMin, 1, ROW_SUM, "every row sums to 1");
  approx(report.summary.rowSumMax, 1, ROW_SUM, "every row sums to 1");
  assert.ok(report.summary.weightMin >= 0, "no negative weight");
  assert.deepEqual(report.info.anchors.map((anchor) => anchor.bone), [0, 2, 1], "three anchors, sorted along the path");
  assert.equal(report.info.origin, 0);
  assert.equal(report.info.insertion, 1);
});

/* ── one anchor: the far end comes from the binding map ───────────────────── */

pythonTest("anchor_weights: one anchor infers the far end from the fallback bone", () => {
  const report = runDriver("one");
  assert.equal(report.inferred, true, "the far end is inferred");
  assert.equal(report.fallbackUsed, false, "the anchor still drives the weights");
  assert.equal(report.origin, 0);
  assert.equal(report.insertion, 1, "the inferred end is the fallback bone");

  assert.equal(report.anchors.length, 2);
  assert.equal(report.anchors[0].bone, 0, "the real footprint first");
  assert.ok(report.anchors[0].vertices > 0);
  assert.equal(report.anchors[1].bone, 1, "the inferred one last");
  assert.equal(report.anchors[1].vertices, 0, "it touches nothing");
  approx(report.anchors[1].hiMm, report.pathHighMm, 1e-9, "it sits at the far end of the path");
  approx(report.anchors[1].loMm, report.pathHighMm - 0.1 * (report.pathHighMm - report.pathLowMm), 1e-9,
    "covering the last tenth of it");

  assert.deepEqual(report.farWeights, [0, 1], "a vertex inside the inferred footprint is one-hot on its bone");
  assert.ok(report.midWeights[0] > 0 && report.midWeights[1] > 0,
    "the belly blends the two: " + JSON.stringify(report.midWeights));
  approx(report.summary.rowSumMin, 1, ROW_SUM, "every row sums to 1");
});

/* ── no anchor: the v2 fallback, and the corner with nothing at all ───────── */

pythonTest("anchor_weights: no anchor falls back to the two binding bones, and to bone 0 when there are none", () => {
  const report = runDriver("zero");
  assert.deepEqual(report.anchors, [], "nothing touches a bone");
  assert.equal(report.fallbackUsed, true);
  assert.equal(report.inferred, false);

  assert.deepEqual(report.startWeights, [1, 0], "the near end of the path is the first fallback bone");
  assert.deepEqual(report.endWeights, [0, 1], "the far end the second");
  approx(report.midWeights[0], 0.5, 1e-9, "the middle is an even smoothstep");
  approx(report.midWeights[1], 0.5, 1e-9, "the middle is an even smoothstep");
  approx(report.summary.rowSumMin, 1, ROW_SUM, "every row sums to 1");
  approx(report.summary.rowSumMax, 1, ROW_SUM, "every row sums to 1");

  /* No fallback bone either: no anchor, no pair, no crash — bone 0, reported. */
  assert.deepEqual(report.aloneFirst, [1, 0], "with no fallback every vertex takes bone 0");
  approx(report.aloneSummary.rowSumMin, 1, ROW_SUM, "and still adds to 1");
  approx(report.aloneSummary.rowSumMax, 1, ROW_SUM, "and still adds to 1");
  assert.equal(report.aloneInfo.unbound, true, "the report says the part is unbound");
  assert.equal(report.aloneInfo.fallbackUsed, true);
});

/* ── a touched bone below the contact count is pinned but not an anchor ───── */

pythonTest("anchor_weights: a vertex touching a bone that is no anchor is still one-hot on it", () => {
  const report = runDriver("minor");
  assert.deepEqual(report.anchorBones, [0, 1], "the four-contact bone stays out of the anchor list");
  assert.equal(report.contactCounts["2"], 4, "four vertices touch it, under the eight an anchor needs");
  assert.equal(report.stuckCount, 4);
  for (const row of report.stuckWeights) {
    assert.deepEqual(row, [0, 0, 1], "so they are rigid on the bone they touch, not on an anchor: " + JSON.stringify(row));
  }
  for (const row of report.freeAtStation) {
    assert.deepEqual(nonzeroOf(row), [0, 1],
      "the station's other vertices blend the two anchors only: " + JSON.stringify(row));
  }
  assert.deepEqual(nonzeroOf(report.nextWeights), [0, 1],
    "and so does the next station: " + JSON.stringify(report.nextWeights));
  approx(report.summary.rowSumMin, 1, ROW_SUM, "every row sums to 1");
  approx(report.summary.rowSumMax, 1, ROW_SUM, "every row sums to 1");
  assert.equal(report.origin, 0);
  assert.equal(report.insertion, 1);
});

/* ── the headline: the footprints stay on their bone under a pose ─────────── */

pythonTest("attachment_drift: the contact vertices keep their bone when bone B turns 40 degrees and moves 50 mm", () => {
  const report = runDriver("pose");
  assert.ok(report.contactVertices > 100, "the scene has real footprints: " + report.contactVertices);
  assert.ok(report.middleContactVertices > 0, "and a middle footprint that a two-segment blend would drag");
  assert.ok(report.poseMovedMm > 30, "the pose does move the far plate: " + report.poseMovedMm + " mm");

  assert.ok(report.driftMax < 1e-9,
    "no touching vertex leaves its bone vertex by more than 1e-9 mm, got " + report.driftMax);
  assert.ok(report.driftMiddleMax < 1e-9,
    "the vertices on the middle plate included, got " + report.driftMiddleMax);

  /* The same scene under a plain two-segment distance blend: those vertices are
   * half-way between the plates, so half of bone B's motion moves them. */
  assert.ok(report.plainDriftMiddleMax > 5,
    "the two-segment blend drags the middle footprint off its plate, " + report.plainDriftMiddleMax + " mm");
  assert.ok(report.plainDriftMax > 5, "and some footprint by that much at most, " + report.plainDriftMax + " mm");
});

/* ── pin-and-belly: footprints pinned, the belly rides the binding blend ─── */

/* The belly row the scene hands in: the binding's thigh/shank blend, 0.6/0.4. */
const BELLY = [0, 0.6, 0.4];

/* The weights the same scene produced before the belly argument existed, kept
 * here as the record of the old path blend: bone A's share per station of a
 * 200 mm bar whose plates sit half a millimetre off its two ends. */
const PATH_BLEND_ROWS = [
  [1, 0],
  [0.95703125, 0.04296875],
  [0.84375, 0.15625],
  [0.68359375, 0.31640625],
  [0.5, 0.5],
  [0.31640625, 0.68359375],
  [0.15625, 0.84375],
  [0.04296875, 0.95703125],
  [0, 1],
];

pythonTest("anchor_weights with a belly: contacts one-hot, the pin fades over the falloff, the belly row elsewhere", () => {
  const report = runDriver("pin");
  assert.ok(report.contactVertices > 18, "the bar touches both plates: " + report.contactVertices);
  assert.deepEqual(report.contactLabels, [0, 2], "which are the pelvis and the shank");
  assert.ok(report.contactOneHotMax < 1e-12,
    "a touching vertex is one-hot on the bone it touches, off by " + report.contactOneHotMax);
  assert.deepEqual(report.rows["0"], [1, 0, 0], "the pelvis footprint is rigid on the pelvis");
  assert.deepEqual(report.rows["200"], [0, 0, 1], "and the shank footprint rigid on the shank");

  /* A station 20 mm from the nearest touching vertex mixes the belly with that
   * vertex's bone at s = smoothstep(1 - 20 / 40) = 0.5. The touching stations
   * are 0..2 mm off a plate, so this one sits at 22 mm. */
  const s = 0.5;
  const mix = BELLY.map((value, index) => (1 - s) * value + s * (index === 0 ? 1 : 0));
  for (let column = 0; column < 3; column += 1) {
    approx(report.rows["22"][column], mix[column], 1e-12, "22 mm out, column " + column);
  }
  assert.ok(report.spread < 1e-12,
    "every vertex of a station is weighted alike, off by " + report.spread);

  /* 40 mm out the fade has reached zero: the belly row exactly, and it stays
   * that row until the far footprint's own falloff. */
  for (const mark of ["42", "62", "100"]) {
    for (let column = 0; column < 3; column += 1) {
      approx(report.rows[mark][column], BELLY[column], 1e-12, "station " + mark + " mm, column " + column);
    }
  }

  approx(report.summary.rowSumMin, 1, ROW_SUM, "every row sums to 1");
  approx(report.summary.rowSumMax, 1, ROW_SUM, "every row sums to 1");
  assert.ok(report.summary.weightMin >= 0, "no negative weight: " + report.summary.weightMin);
  for (const [mark, row] of Object.entries(report.rows)) {
    for (const value of row) {
      assert.ok(value >= 0 && value <= 1, "station " + mark + " is a convex mix: " + JSON.stringify(row));
    }
  }

  const info = report.info;
  assert.equal(info.mode, "pin-and-belly", "the report says which belly it weighted");
  approx(info.falloffMm, 40, 1e-12, "falloffMm is the default reach of a pin");
  assert.deepEqual(info.anchors.map((anchor) => anchor.bone), [0, 2], "the anchors still run along the path");
  assert.equal(info.origin, 0, "the pelvis is the trunk-side end");
  assert.equal(info.insertion, 2);

  assert.deepEqual(report.narrowInfo, { mode: "pin-and-belly", falloffMm: 20 },
    "the falloff is an argument, and the report names the one used");
  for (let column = 0; column < 3; column += 1) {
    approx(report.narrowRows["12"][column], mix[column], 1e-12,
      "a 20 mm falloff reaches half strength 10 mm out, column " + column);
    approx(report.narrowRows["22"][column], BELLY[column], 1e-12,
      "and nothing at 20 mm out, column " + column);
  }
});

pythonTest("anchor_weights with a belly: a turned plate leaves its footprint on the plate", () => {
  const report = runDriver("pinpose");
  assert.ok(report.contactVertices > 10, "the scene has real footprints: " + report.contactVertices);
  assert.ok(report.movedMm > 30, "the pose moves the shank plate: " + report.movedMm + " mm");

  assert.ok(report.driftMax < 1e-9,
    "no touching vertex leaves its bone vertex by more than 1e-9 mm, got " + report.driftMax);
  assert.ok(report.driftTouchingMax < 1e-9,
    "the pinned vertices included, got " + report.driftTouchingMax);

  /* The belly itself is the binding's blend and nothing else: a thigh-like bar
   * keeps its middle on the thigh and the shank, never on the pelvis. */
  assert.ok(report.bellyVertices > 100, "the bar has a real belly: " + report.bellyVertices);
  assert.deepEqual(report.bellyBones, [1, 2], "the belly holds the thigh and the shank only");
  assert.equal(report.bellyPelvisMax, 0, "and not one weight on the pelvis");
  approx(report.summary.rowSumMin, 1, ROW_SUM, "every row sums to 1");
  approx(report.summary.rowSumMax, 1, ROW_SUM, "every row sums to 1");
});

pythonTest("anchor_weights without a belly: exactly the path blend it always produced", () => {
  const report = runDriver("pinold");
  assert.equal(report.mode, "path", "the report says the path blend was used");
  assert.ok(report.spread < 1e-12, "every vertex of a station is weighted alike: " + report.spread);
  assert.equal(report.rows.length, PATH_BLEND_ROWS.length, "one row per station of the bar");
  for (let index = 0; index < PATH_BLEND_ROWS.length; index += 1) {
    for (let column = 0; column < 2; column += 1) {
      approx(report.rows[index][column], PATH_BLEND_ROWS[index][column], 1e-12,
        "station " + index * 25 + " mm, column " + column);
    }
  }
});

/* ── the two ends in anatomical order ─────────────────────────────────────── */

pythonTest("anchor_weights names the trunk-nearer end the origin, whatever way the path runs", () => {
  const report = runDriver("order");

  /* An upper-arm-like muscle: the path axis happens to run from the forearm
   * bone to the trunk bone, so the path order alone would call the forearm the
   * origin. */
  assert.deepEqual(report.armAnchors, [0, 1], "the anchors are sorted along the path, forearm first");
  assert.equal(report.armOrigin, 1, "the origin is the trunk-side bone, the upper arm");
  assert.equal(report.armInsertion, 0, "the insertion the forearm");

  assert.equal(report.pathOrigin, 0, "without ranks the path order stands, as before");
  assert.equal(report.pathInsertion, 1);

  /* A thigh muscle: shank footprint at the low end of the path, the pelvis at
   * the high one — the pelvis is still the origin. */
  assert.deepEqual(report.legAnchors, [0, 2], "the anchors run shank, pelvis");
  assert.equal(report.legOrigin, 2, "the pelvis is the origin");
  assert.equal(report.legInsertion, 0, "and the shank the insertion");
});

/* ── determinism ─────────────────────────────────────────────────────────── */

const nonzeroOf = (weights) => weights
  .map((value, index) => (value > 0 ? index : -1))
  .filter((index) => index >= 0);

pythonTest("anchor_weights: the same input twice gives identical weights and info", () => {
  const report = runDriver("stable");
  assert.equal(report.identical, true, "the weight array is bit-identical");
  assert.equal(report.infoIdentical, true, "and so is the report");
});

/* ── argument validation ─────────────────────────────────────────────────── */

pythonTest("attach: a bad argument is refused with a ValueError naming it", () => {
  const { messages } = runDriver("invalid");
  const named = {
    boneCount: "bone_count",
    boneCountFraction: "bone_count",
    labels: "bone_labels",
    points: "points",
    reach: "reach_mm",
    fallback: "fallback",
    belly: "belly",
    falloff: "falloff_mm",
    trunkRank: "trunk_rank",
    drift: "posed_vertices",
  };
  for (const [key, argument] of Object.entries(named)) {
    assert.ok(messages[key].includes(argument),
      key + " should name " + argument + " in its message, got " + JSON.stringify(messages[key]));
  }
});