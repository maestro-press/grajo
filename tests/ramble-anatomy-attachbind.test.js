/**
 * Ramble anatomy — the muscle anchors wired into the pose pipeline.
 *
 * A `blend` id is no longer weighted by the two-segment distance falloff: per
 * PART, the vertices within the contact reach of a bone MESH vertex are pinned
 * rigidly to that bone, and the free belly between those footprints rides the
 * binding map's own two-segment distance blend. A two-joint muscle therefore
 * keeps its belly on the bones it crosses instead of splitting it between the
 * two bones its ends happen to touch, and the manifest names the trunk-nearer
 * end its origin. A part never anchors on a limb bone of the other side. The
 * scenes here are synthetic: flat plates of bone vertices and a bar of muscle
 * vertices passing within a millimetre of them, plus a tiny fake BodyParts3D
 * cache for the whole numpy run. No source models, no Blender, no network.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..");
const POSE_DIR = join(REPO, "scripts", "ramble-anatomy", "pose");
/* The driver lives beside the modules it drives: nothing outside pose/ imports
 * attach.py or bpy_pose.py, a test only spawns this file as its own process. */
const DRIVER_PATH = join(POSE_DIR, "tests", "drive_attachbind.py");
const RIG_FILE = join(REPO, "scripts", "ramble-anatomy", "rig.json");
const BINDING_FILE = join(REPO, "scripts", "ramble-anatomy", "binding.json");
const SPINE_VOCAB_FILE = join(REPO, "scripts", "ramble-anatomy", "vocab-spine.json");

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
 * The synthetic scenes live in `pose/tests/drive_attachbind.py`, which every
 * test here spawns as a separate process: it reads the rig, the binding map and
 * the spine vocabulary from argv and prints one JSON report.
 */
const runDriver = (scenario) =>
  JSON.parse(execFileSync(
    "python3",
    ["-I", DRIVER_PATH, RIG_FILE, BINDING_FILE, SPINE_VOCAB_FILE, scenario],
    { encoding: "utf8" },
  ));

const ROW_SUM = 1e-12;
const approx = (actual, expected, tolerance, label) =>
  assert.ok(Math.abs(actual - expected) <= tolerance,
    (label || "value") + ": expected " + expected + " +/- " + tolerance + ", got " + actual);

/* ── the anchors, through mesh_weights ────────────────────────────────────── */

pythonTest("mesh_weights with a bone cloud: contact vertices are one-hot on the bone they touch", () => {
  const report = runDriver("weights");
  assert.equal(report.mode, "blend");
  assert.ok(report.contactVertices > 20, "the bar touches both plates: " + report.contactVertices);
  assert.deepEqual(report.contactLabels, [0, 1], "and touches both bones");

  assert.ok(report.contactOneHotMax < 1e-12,
    "a touching vertex weighs exactly 1.0 on its bone and 0.0 elsewhere, off by " + report.contactOneHotMax);
  assert.equal(report.thirdBoneMax, 0, "the thigh, the third bone of the rig, holds nothing");
  assert.ok(Math.abs(report.summary.rowSumMin - 1) < ROW_SUM, "every row sums to 1");
  assert.ok(Math.abs(report.summary.rowSumMax - 1) < ROW_SUM, "every row sums to 1");
  assert.ok(report.summary.weightMin >= 0, "no negative weight: " + report.summary.weightMin);

  /* Halfway along the bar the two anchors' footprints are behind and ahead of
   * the vertex, so the belly blends them. */
  for (const share of report.stationShares) {
    assert.ok(share > 0 && share < 1, "the middle of the path is a blend, not a step: " + share);
  }

  const anchors = report.anchors;
  assert.equal(anchors.part, "right|FJ9001|biceps muscle", "the report names the part");
  assert.equal(anchors.side, "right");
  assert.equal(anchors.inferred, false, "two real footprints, nothing inferred");
  assert.equal(anchors.fallbackUsed, false, "and no fallback either");
  assert.deepEqual(anchors.anchorBones.map((entry) => entry.bone), ["upperArm.R", "forearm.R"],
    "the anchors run along the path");
  assert.equal(anchors.origin, "upperArm.R");
  assert.equal(anchors.insertion, "forearm.R");
  for (const entry of anchors.anchorBones) {
    assert.ok(entry.vertices >= 8, entry.bone + " has a real footprint: " + entry.vertices);
  }
  assert.ok(anchors.contactFraction > 0 && anchors.contactFraction < 1,
    "only the footprints are in contact: " + anchors.contactFraction);
  assert.ok(anchors.pathLengthMm > 190 && anchors.pathLengthMm < 210,
    "the path runs the length of the bar: " + anchors.pathLengthMm);
});

pythonTest("mesh_weights without a cloud: exactly the two-segment blend of v2", () => {
  const report = runDriver("weights");
  assert.equal(report.oldMode, "blend");
  assert.equal(report.defaultMatchesBlend, true,
    "the default call is the falloff over the binding map's two bones, unchanged");
  assert.ok(Math.abs(report.defaultRowSums.rowSumMin - 1) < ROW_SUM, "and still sums to 1");

  /* That falloff splits the touching vertices between both bones, which is what
   * the anchors exist to stop: no touching vertex is one-hot under it. */
  for (const share of report.defaultTouchShare) {
    assert.ok(share < 0.999, "the old blend is not one-hot on the touched bone: " + share);
  }
  const halves = report.defaultOtherShare.filter((value) => value > 0.001);
  assert.ok(halves.length > 0, "the far bone keeps a share of the touching vertices");
});

/* ── the belly rides the binding's blend, the footprints stay pinned ──────── */

pythonTest("mesh_weights: a rectus-femoris-like bar keeps its belly on the thigh and the shank", () => {
  const report = runDriver("belly");
  assert.deepEqual(report.bones, ["pelvis", "thigh.R", "shank.R"]);
  assert.deepEqual(report.ranks, [0, 1, 2], "the pelvis is nearest the trunk, the shank farthest out");

  const natural = report.rows.natural;
  assert.deepEqual(natural.anchorBones, ["pelvis", "shank.R"],
    "the bar touches the pelvis at one end and the shank at the other");
  assert.equal(natural.origin, "pelvis", "the pelvis is the origin");
  assert.equal(natural.insertion, "shank.R", "and the shank the insertion");
  assert.ok(natural.contactVertices > 18, "both footprints are real: " + natural.contactVertices);
  assert.ok(natural.contactOneHotMax < 1e-12,
    "a touching vertex is one-hot on the bone it touches, off by " + natural.contactOneHotMax);

  /* Mid-bar is the binding's own thigh/shank blend — no share of the pelvis,
   * which is what a path blend between the two footprints gave it. */
  assert.ok(natural.midDiff < 1e-12,
    "the middle rides exactly the binding blend, off by " + natural.midDiff);
  approx(natural.midWeights[0], 0, 1e-12, "no weight on the pelvis mid-bar");
  approx(natural.midWeights[1], 0.5, 1e-9, "half the thigh, " + JSON.stringify(natural.midWeights));
  approx(natural.midWeights[2], 0.5, 1e-9, "and half the shank");

  assert.deepEqual(natural.endWeights.low, [1, 0, 0], "the low end is one-hot on the pelvis");
  assert.deepEqual(natural.endWeights.high, [0, 0, 1], "and the high end one-hot on the shank");

  /* 20 mm out from the footprint the pin is half strength: half the belly row,
   * half the bone the footprint sits on. */
  approx(natural.pinWeights[0], 0.5, 1e-9,
    "the pelvis holds half of a vertex 20 mm from its footprint: " + JSON.stringify(natural.pinWeights));
  approx(natural.pinWeights[0] + natural.pinWeights[1] + natural.pinWeights[2], 1, ROW_SUM,
    "and the row still sums to 1");
  assert.ok(natural.pinWeights[1] > 0.4,
    "the rest is the thigh-heavy flesh near that end: " + natural.pinWeights[1]);

  for (const sum of [natural.summary.rowSumMin, natural.summary.rowSumMax]) {
    assert.ok(Math.abs(sum - 1) < ROW_SUM, "every row sums to 1");
  }
  assert.ok(natural.summary.weightMin >= 0, "no negative weight: " + natural.summary.weightMin);

  /* The same bar with its plates swapped end for end: the path now runs from
   * the shank to the pelvis, so the anchors read the other way round — and the
   * origin is still the pelvis. */
  const flipped = report.rows.flipped;
  assert.deepEqual(flipped.anchorBones, ["shank.R", "pelvis"], "the anchors follow the path");
  assert.equal(flipped.origin, "pelvis", "the pelvis is the origin however the path runs");
  assert.equal(flipped.insertion, "shank.R");
  assert.ok(flipped.midDiff < 1e-12, "the belly is the same blend: " + flipped.midDiff);
  approx(flipped.midWeights[0], 0, 1e-12, "and none of it on the pelvis");
  assert.deepEqual(flipped.endWeights.low, [0, 0, 1], "the low end is one-hot on the shank now");
  assert.deepEqual(flipped.endWeights.high, [1, 0, 0], "and the high end on the pelvis");
  approx(flipped.pinWeights[0], 0, 1e-12, "the pelvis pin sits at the other end now");
});

/* ── the side guard ──────────────────────────────────────────────────────── */

pythonTest("a right part does not anchor on the left hand's bone, and the mirror holds", () => {
  const report = runDriver("side");
  const right = report.rows.right;
  const left = report.rows.left;

  assert.equal(right.columns["hand.L"], 0, "no weight lands on the other side's hand");
  assert.equal(right.columns["upperArm.L"], 0, "nor on the other side's arm");
  assert.ok(right.columns["hand.R"] > 0, "its own hand holds the near end: " + right.columns["hand.R"]);
  assert.ok(right.columns["upperArm.R"] > 0,
    "and the far end falls to the fallback's other bone: " + right.columns["upperArm.R"]);

  assert.deepEqual(right.anchorBones, ["hand.R", "upperArm.R"],
    "the far end is the inferred one, never the other side's hand");
  assert.equal(right.anchorCounts[1], 0, "the inferred end touches nothing");
  assert.ok(right.anchorCounts[0] >= 8, "the real footprint has its vertices: " + right.anchorCounts[0]);
  assert.equal(right.inferred, true);
  assert.equal(right.fallbackUsed, false);
  assert.equal(right.origin, "upperArm.R", "the trunk-nearer end is the origin");
  assert.equal(right.insertion, "hand.R", "and the hand the insertion, whatever way the path ran");
  assert.ok(right.contactFraction > 0 && right.contactFraction < 0.5,
    "only the near end touches anything: " + right.contactFraction);
  for (const sum of [right.summary.rowSumMin, right.summary.rowSumMax]) {
    assert.ok(Math.abs(sum - 1) < ROW_SUM, "every row sums to 1");
  }

  /* The same vertices as a left part swap the sides and nothing else: the
   * footprint it keeps is the far one, so the path runs the other way. */
  assert.equal(left.columns["hand.R"], 0, "the left part never anchors on the right hand");
  assert.equal(left.columns["upperArm.R"], 0);
  assert.deepEqual(left.anchorBones, ["upperArm.L", "hand.L"],
    "only the left hand's footprint is an anchor, the left arm the inferred end");
  assert.equal(left.origin, "upperArm.L");
  assert.equal(left.insertion, "hand.L");
  assert.equal(left.inferred, true);
});

/* ── the whole run over a synthetic cache ─────────────────────────────────── */

pythonTest("a numpy run records the muscle's anchors and a rigid pose leaves the contacts on their bones", () => {
  const report = runDriver("run");
  const manifest = report.manifest;
  assert.equal(manifest.engine, "numpy");
  assert.deepEqual(report.missing, ["skin"], "the fake cache carries no whole-body skin");
  assert.match(report.bicepsObj, /^o right\|FJ0003\|biceps brachii$/m, "the muscle is written part by part");

  const entries = manifest.anchors.biceps;
  assert.ok(Array.isArray(entries) && entries.length === 1, "the muscle has one part in the manifest");
  const [entry] = entries;
  assert.equal(entry.part, "right|FJ0003|biceps brachii");
  assert.equal(entry.side, "right", "the part's side resolves to the right");
  assert.equal(entry.inferred, false);
  assert.equal(entry.fallbackUsed, false);
  assert.deepEqual(entry.anchorBones.map((anchor) => anchor.bone).sort(), ["forearm.R", "upperArm.R"],
    "the muscle anchors between the upper arm and the forearm");
  for (const anchor of entry.anchorBones) {
    assert.ok(anchor.vertices >= 8, anchor.bone + " carries a footprint: " + anchor.vertices);
  }
  assert.ok([entry.origin, entry.insertion].sort().join() === "forearm.R,upperArm.R",
    "the origin and the insertion are the two anchors: " + entry.origin + " -> " + entry.insertion);
  assert.ok(entry.contactFraction > 0 && entry.contactFraction < 1);
  assert.ok(entry.pathLengthMm > 100, "the path runs down the arm: " + entry.pathLengthMm);

  assert.equal(manifest.anchors.humerus, undefined, "a rigid id has no anchor entry");
  assert.equal(manifest.anchors.skin, undefined, "and neither does the whole-body blend");
  assert.equal(manifest.ids.biceps.binding, "blend", "the muscle keeps its binding mode");

  /* The arm turns 40 degrees in this pose, and every bone transform of it is a
   * rigid one, so a pinned vertex keeps its distance to its bone vertex. */
  assert.ok(manifest.attachmentDriftMm < 1e-6,
    "no touching vertex came off its bone, drifted " + manifest.attachmentDriftMm + " mm");
  assert.deepEqual(manifest.attachmentDriftWorst,
    { id: "biceps", part: "right|FJ0003|biceps brachii" },
    "the largest drift is named by id and part");
  assert.equal(typeof manifest.timingsSeconds.attachment, "number");
});

/* ── the pose keeps the contacts on the bone ──────────────────────────────── */

pythonTest("a bone turned 40 degrees leaves every touching vertex within the reach of the same bone", () => {
  const report = runDriver("pose");
  assert.ok(report.contactVertices > 20, "the scene has real footprints: " + report.contactVertices);
  assert.ok(report.movedMm > 10, "the pose moves the far end of the bar: " + report.movedMm + " mm");

  assert.ok(report.worstOffMm <= report.reachMm + 1e-6,
    "every rest contact stays within " + report.reachMm + " mm of its own bone's posed surface, worst " +
    report.worstOffMm + " mm");

  /* Under the two-segment blend the same vertices slide off the turned bone. */
  assert.ok(report.oldWorstOffMm > report.reachMm,
    "the old blend drags them out of reach, " + report.oldWorstOffMm + " mm");
});