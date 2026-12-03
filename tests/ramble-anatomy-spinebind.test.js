/**
 * Ramble anatomy — the bending spine wired into the pose pipeline.
 *
 * The spine is one bone per vertebra with one joint per interspace: every
 * vertebra rides its own `vert-*` bone, every rib rides the thoracic vertebra it
 * hangs from, the shoulder girdle rides T4 and the skull hangs from the atlas at
 * the C0-C1 joint. The checks here run on synthetic data only — a straight
 * column of boxes, a sacrum slab, an occipital plate 1 mm above the atlas — with
 * no BodyParts3D cache, no Blender and no network.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..");
const POSE_DIR = join(REPO, "scripts", "ramble-anatomy", "pose");
/* The driver lives beside the modules it drives: nothing outside pose/ imports
 * bpy_pose.py, a test only spawns this file as its own process. */
const DRIVER_PATH = join(POSE_DIR, "tests", "drive_spinebind.py");
const RIG_FILE = join(REPO, "scripts", "ramble-anatomy", "rig.json");
const BINDING_FILE = join(REPO, "scripts", "ramble-anatomy", "binding.json");
const DETAIL_FILE = join(REPO, "scripts", "ramble-anatomy", "vocab-detail.json");
const SPINE_VOCAB_FILE = join(REPO, "scripts", "ramble-anatomy", "vocab-spine.json");
const VOCAB_FILE = join(REPO, "bundles", "ramble", "server", "moves", "anatomy", "vocab.json");

const binding = JSON.parse(readFileSync(BINDING_FILE, "utf8"));
const rig = JSON.parse(readFileSync(RIG_FILE, "utf8"));
const vocab = JSON.parse(readFileSync(VOCAB_FILE, "utf8")).vocab;
const detail = JSON.parse(readFileSync(DETAIL_FILE, "utf8")).vocab;
const spineVocab = JSON.parse(readFileSync(SPINE_VOCAB_FILE, "utf8")).vocab;

const byId = new Map(spineVocab.map((record) => [record.id, record]));

const CERVICAL = ["c1", "c2", "c3", "c4", "c5", "c6", "c7"];
const THORACIC = Array.from({ length: 12 }, (_unused, index) => "t" + (index + 1));
const LUMBAR = ["l1", "l2", "l3", "l4", "l5"];
const VERTEBRA_IDS = [...LUMBAR, ...THORACIC, ...CERVICAL].map((name) => "vertebra-" + name);

/* ── vocab-spine.json: the parts ──────────────────────────────────────────── */

test("vocab-spine.json: 24 vertebrae, 12 ribs, the sternum and the rib cartilages", () => {
  assert.ok(Array.isArray(spineVocab), "the file carries a vocab list");
  assert.equal(spineVocab.length, 38, "24 vertebrae + 12 ribs + sternum + costal cartilage");

  for (const record of spineVocab) {
    assert.equal(record.layer, "bone", record.id + " is a bone");
    assert.equal(record.area, null, record.id + " has no area");
    assert.deepEqual(record.segments, [], record.id + " names no segment of its own");
    assert.equal(record.sideView, true, record.id + " is drawn from the side");
    assert.ok(typeof record.name === "string" && record.name.length > 0, record.id + " has a learner name");
    assert.ok(typeof record.anatomical === "string" && record.anatomical.length > 0, record.id + " has an anatomical name");
    assert.ok(Array.isArray(record.bodyParts3D) && record.bodyParts3D.length > 0, record.id + " names its BodyParts3D parts");
  }

  const ids = spineVocab.map((record) => record.id);
  assert.equal(new Set(ids).size, ids.length, "no id repeats: " + ids.join(", "));
  const skinIds = new Set([...vocab.map((record) => record.id), ...detail.map((record) => record.id)]);
  for (const id of ids) assert.ok(!skinIds.has(id), id + " is unique across the vocabulary files");
});

test("vocab-spine.json: every vertebra names its BodyParts3D part and replaces its merged id", () => {
  const ordinal = [
    "first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth",
    "ninth", "tenth", "eleventh", "twelfth",
  ];
  const expected = new Map([
    ["vertebra-c1", ["atlas", "cervical-spine"]],
    ["vertebra-c2", ["axis", "cervical-spine"]],
    ["vertebra-c3", ["third cervical vertebra", "cervical-spine"]],
    ["vertebra-c4", ["fourth cervical vertebra", "cervical-spine"]],
    ["vertebra-c5", ["fifth cervical vertebra", "cervical-spine"]],
    ["vertebra-c6", ["sixth cervical vertebra", "cervical-spine"]],
    ["vertebra-c7", ["seventh cervical vertebra", "cervical-spine"]],
  ]);
  THORACIC.forEach((name, index) => {
    expected.set("vertebra-" + name, [ordinal[index] + " thoracic vertebra", "thoracic-spine"]);
  });
  LUMBAR.forEach((name, index) => {
    expected.set("vertebra-" + name, [ordinal[index] + " lumbar vertebra", "lumbar-spine"]);
  });

  for (const [id, [part, replaces]] of expected) {
    const record = byId.get(id);
    assert.ok(record, id + " is in the file");
    assert.deepEqual(record.bodyParts3D, [part], id + " names " + part);
    assert.equal(record.replaces, replaces, id + " replaces the merged " + replaces);
  }

  /* The learner names are plain words, the anatomical ones are the term. */
  assert.equal(byId.get("vertebra-c1").name, "Atlas (C1)");
  assert.equal(byId.get("vertebra-c1").anatomical, "Atlas");
  assert.equal(byId.get("vertebra-c2").name, "Axis (C2)");
  assert.equal(byId.get("vertebra-c3").name, "Third neck vertebra (C3)");
  assert.equal(byId.get("vertebra-t5").name, "Chest vertebra T5");
  assert.equal(byId.get("vertebra-l3").name, "Lower-back vertebra L3");
  assert.equal(byId.get("vertebra-t5").anatomical, "Fifth thoracic vertebra");
  assert.equal(byId.get("vertebra-l3").anatomical, "Third lumbar vertebra");
});

test("vocab-spine.json: every rib names both sides and replaces the rib cage", () => {
  const ordinal = [
    "first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth",
    "ninth", "tenth", "eleventh", "twelfth",
  ];
  for (let number = 1; number <= 12; number += 1) {
    const record = byId.get("rib-" + number);
    assert.ok(record, "rib-" + number + " is in the file");
    assert.deepEqual(record.bodyParts3D, ["right " + ordinal[number - 1] + " rib", "left " + ordinal[number - 1] + " rib"],
      "rib-" + number + " names the right and left element meshes");
    assert.equal(record.replaces, "rib-cage", "rib-" + number + " replaces the merged rib cage");
  }
  assert.equal(byId.get("sternum-bone").bodyParts3D[0], "sternum");
  assert.equal(byId.get("costal-cartilage").bodyParts3D[0], "costal cartilage");
  for (const id of ["sternum-bone", "costal-cartilage"]) {
    assert.equal(byId.get(id).replaces, "rib-cage", id + " also replaces the merged rib cage, so it is not drawn twice");
  }
  assert.equal(spineVocab.filter((record) => record.replaces === "rib-cage").length, 14,
    "the twelve ribs, the sternum and the rib cartilages each replace the cage");
});

/* ── binding.json: the parts to the vertebra bones ────────────────────────── */

test("binding.json: every spine part is rigid once, on its own vertebra bone", () => {
  const problems = [];
  const vertebraOfBone = new Map();  /* vert-C4 -> [ids] */
  for (const id of [...VERTEBRA_IDS, ...Array.from({ length: 12 }, (_unused, index) => "rib-" + (index + 1)),
    "sternum-bone", "costal-cartilage"]) {
    const segments = [binding.rigid[id], binding.blend?.[id], binding.all?.includes(id) ? "all" : undefined]
      .filter((entry) => entry !== undefined);
    if (segments.length !== 1) problems.push(id + " sits in " + segments.length + " mode(s)");
    if (typeof binding.rigid[id] !== "string") problems.push(id + " is not rigid");
    const bone = binding.rigid[id];
    if (bone) vertebraOfBone.set(bone, [...(vertebraOfBone.get(bone) ?? []), id]);
  }
  assert.deepEqual(problems, [], problems.join("\n  "));

  for (const name of [...CERVICAL, ...THORACIC, ...LUMBAR]) {
    const vertebra = name.toUpperCase();
    assert.equal(binding.rigid["vertebra-" + name], "vert-" + vertebra,
      "vertebra-" + name + " rides its own bone");
  }
  for (let number = 1; number <= 12; number += 1) {
    assert.equal(binding.rigid["rib-" + number], "vert-T" + number,
      "rib " + number + " rides T" + number);
  }
  for (const id of ["sternum-bone", "costal-cartilage", "clavicle", "scapula"]) {
    assert.equal(binding.rigid[id], "vert-T4", id + " rides T4 with the rest of the shoulder girdle");
  }
  for (const id of ["cervical-spine", "thoracic-spine", "lumbar-spine", "rib-cage"]) {
    assert.ok(binding.rigid[id], id + " stays in the map for the merged meshes");
  }
  assert.equal(binding.rigid["cervical-spine"], "vert-C4");
  assert.equal(binding.rigid["thoracic-spine"], "vert-T6");
  assert.equal(binding.rigid["lumbar-spine"], "vert-L3");
  assert.equal(binding.rigid["rib-cage"], "vert-T6");
  /* The hyoid is neither a vertebra nor a rib, but it rides one of the column's
   * bones: an approximation, since muscles and ligaments hold it, not a joint. */
  assert.equal(binding.rigid["hyoid-bone"], "vert-C3", "the hyoid rides the third cervical vertebra bone");
  assert.match(binding.note, /vert-T4/, "the note says why one carrier holds the girdle");

  /* A muscle is blended, never fused to one bone. */
  assert.equal(binding.rigid.serratus, undefined, "the serratus is no longer bound rigid to the torso");
  assert.deepEqual(binding.blend.serratus, ["torso", "upperArm"], "it spans the torso and the arm like the chest");
});

test("binding.json: every replaces target is a real vocabulary id, and the spine bones are 24", () => {
  const known = new Set([...vocab.map((record) => record.id), ...detail.map((record) => record.id),
    ...spineVocab.map((record) => record.id)]);
  for (const record of spineVocab) {
    assert.ok(known.has(record.replaces), record.id + " replaces " + record.replaces + ", which exists");
    assert.notEqual(record.replaces, record.id);
  }
  for (const record of detail) {
    if (record.id === "hyoid-bone") {
      assert.equal(record.replaces, undefined, "the hyoid replaces nothing; it is a bone of its own");
      continue;
    }
    assert.equal(record.replaces, "skull", record.id + " replaces the merged skull mesh");
    assert.ok(known.has(record.replaces), record.id + " replaces " + record.replaces + ", which exists");
    assert.notEqual(record.replaces, record.id);
  }
  const spineBones = Object.entries(binding.rigid)
    .filter(([_id, segment]) => String(segment).startsWith("vert-"))
    .map(([_id, segment]) => segment);
  assert.equal(new Set(spineBones).size, 24, "the map uses exactly 24 vertebra bones");
  for (const name of spineBones) {
    assert.match(name, /^vert-(C[1-7]|T([1-9]|1[0-2])|L[1-5])$/, name + " is a vert-<V> name");
  }
  assert.deepEqual(rig.spine, {
    radiusMm: { cervical: 40, thoracic: 70, lumbar: 70 },
    note: "tunable, unverified; the distance falloff radius of a vertebra bone, used for the skin",
  }, "rig.json carries the tunable per-region radius");
});

/* ── the same rules, through the python pipeline ──────────────────────────── */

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
 * The synthetic scenes live in `pose/tests/drive_spinebind.py`, which every test
 * here spawns as a separate process: it reads the rig and the binding map from
 * argv and prints one JSON report.
 */
const runDriver = (scenario) =>
  JSON.parse(execFileSync(
    "python3",
    ["-I", DRIVER_PATH, RIG_FILE, BINDING_FILE, scenario],
    { encoding: "utf8" },
  ));

const wrap = (angle) => ((angle + Math.PI) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI) - Math.PI;
const VERTEBRAE_UP = [
  "L5", "L4", "L3", "L2", "L1", "T12", "T11", "T10", "T9", "T8", "T7", "T6", "T5", "T4", "T3", "T2", "T1",
  "C7", "C6", "C5", "C4", "C3", "C2", "C1",
];

/* ── the rest pivots ──────────────────────────────────────────────────────── */

pythonTest("rest_spine: 25 pivots off the rest meshes, and a missing mesh raises by name", () => {
  const report = runDriver("restpivots");
  assert.equal(report.count, 25, "one pivot per interspace");
  for (const [index, pivot] of report.pivots.entries()) {
    assert.equal(pivot.length, 3, "pivot " + index + " is a point");
    for (const value of pivot) assert.ok(Number.isFinite(value));
  }
  /* The synthetic column is straight and vertical: every pivot sits on X = 0. */
  for (const pivot of report.pivots) assert.ok(Math.abs(pivot[0]) < 1e-9, "a straight spine's pivots stay on X = 0");

  /* L5-S1 is the midpoint of the L5 centroid and the sacrum's upper slab. */
  assert.ok(Math.abs(report.pivots[0][2] - 792.5) < 1e-6,
    "L5-S1 sits between the L5 centroid (800) and the sacrum cap (785): " + report.pivots[0][2]);
  /* C0-C1 is the occipital condyle patch, above the atlas. */
  assert.ok(Math.abs(report.pivots[24][2] - 1503) < 1e-6,
    "C0-C1 is the contact patch's centroid: " + report.pivots[24][2]);
  for (let index = 1; index < 25; index += 1) {
    assert.ok(report.pivots[index][2] > report.pivots[index - 1][2],
      "the joints run bottom to top: pivot " + index + " sits above " + (index - 1));
  }

  for (const [label, pattern] of [["atlas", /vertebra-c1/], ["sacrum", /sacrum/], ["occipital", /occipital-bone/]]) {
    assert.ok(report.raised[label].raised, label + " missing raises");
    assert.match(report.raised[label].message, pattern, label + " names the mesh: " + report.raised[label].message);
  }
});

/* ── the column bends, vertebra by vertebra ──────────────────────────────── */

pythonTest("distribution: a 40 degree trunk is shared down the column, L5 first and T1 last", () => {
  const report = runDriver("distribution");
  assert.equal(report.count, 40, "16 rig bones plus the 24 vertebra bones");
  assert.equal(report.spineNames.length, 24, "one bone per vertebra");
  assert.deepEqual(report.spineNames, VERTEBRAE_UP.map((name) => "vert-" + name), "named bottom to top");
  assert.equal(report.jointKeys.length, 25, "every interspace is reported");
  assert.equal(report.jointKeys[0], "L5-S1");
  assert.equal(report.jointKeys[24], "C0-C1");

  const turned = (index) => wrap((report.perVertebraDeg[index] - report.pelvisDeg) * Math.PI / 180);
  /* Forward flexion is a negative side-view angle, so the shared trunk angle is
   * accumulated as a rising magnitude from L5 up to T1 and the sign does not
   * change on the way. */
  for (let index = 0; index < 16; index += 1) {
    assert.ok(turned(index) < 0, "trunk flexion keeps one sign at vertebra " + VERTEBRAE_UP[index]);
    assert.ok(Math.abs(turned(index + 1)) > Math.abs(turned(index)) + 1e-9,
      "vertebra " + VERTEBRAE_UP[index + 1] + " is turned further than " + VERTEBRAE_UP[index]);
  }
  const t1 = report.perVertebraDeg[VERTEBRAE_UP.indexOf("T1")];
  assert.ok(Math.abs(wrap((t1 - report.pelvisDeg - report.trunkTotalDeg) * Math.PI / 180)) < 1e-9,
    "T1 ends at the pelvis plus the whole trunk total: " + t1 + " against " +
    (report.pelvisDeg + report.trunkTotalDeg));
  assert.ok(Math.abs(report.trunkTotalDeg + 40) < 15,
    "the fitted trunk total follows the requested 40 degrees: " + report.trunkTotalDeg);
  assert.ok(Math.abs(report.fitResidualDeg) < 1e-6, "the shoulder stays on its ray: " + report.fitResidualDeg);

  /* The neck closes the head angle on top of the trunk. */
  assert.ok(Math.abs(report.neckTotalDeg - (-30 - (0 + report.trunkTotalDeg))) < 1e-9,
    "the neck takes the head angle less the trunk: " + report.neckTotalDeg);
  assert.ok(Math.abs(wrap((report.headDeg - -30) * Math.PI / 180)) < 1e-9,
    "the skull bone ends at the requested head angle: " + report.headDeg);

  /* A mobile lumbar joint moves more than a stiff thoracic one, and the two
   * legacy bones ride the chain instead of a single rigid torso. */
  const l5Share = wrap((report.perVertebraDeg[VERTEBRAE_UP.indexOf("L5")] - report.pelvisDeg) * Math.PI / 180);
  const t3Own = wrap((report.perVertebraDeg[VERTEBRAE_UP.indexOf("T3")] -
    report.perVertebraDeg[VERTEBRAE_UP.indexOf("T2")]) * Math.PI / 180);
  assert.ok(Math.abs(l5Share) > Math.abs(t3Own) * 2,
    "L5's own joint turns further than T3's: " + l5Share + " against " + t3Own);
  const t6 = report.perVertebraDeg[VERTEBRAE_UP.indexOf("T6")];
  assert.ok(Math.abs(wrap((report.torsoDeg - t6) * Math.PI / 180)) < 1e-9,
    "the legacy torso matrix is the T6 vertebra: " + report.torsoDeg + " against " + t6);
  const c4 = report.perVertebraDeg[VERTEBRAE_UP.indexOf("C4")];
  assert.ok(Math.abs(wrap((report.neckDeg - c4) * Math.PI / 180)) < 1e-9,
    "the legacy neck matrix is the C4 vertebra: " + report.neckDeg + " against " + c4);
});

/* ── the skull hangs from the atlas ──────────────────────────────────────── */

pythonTest("condyle: the atlas meets the occipital patch in every pose, within 3 mm", () => {
  const report = runDriver("condyle");
  assert.ok(Math.abs(report.restGapMm - 1) < 1e-9, "the synthetic patch sits 1 mm above the atlas: " + report.restGapMm);
  assert.equal(report.rows.length, 5, "five (trunk, head) pairs");

  const trunks = report.rows.map((row) => row.trunkDeg);
  assert.ok(Math.min(...trunks) <= -70, "one pair is a deep forward flexion: " + trunks.join(", "));
  assert.ok(Math.max(...trunks) > 0, "one pair is an extension: " + trunks.join(", "));

  for (const row of report.rows) {
    const drift = row.gapReport.posedMm - row.gapReport.restMm;
    assert.ok(Math.abs(drift) <= 3.0,
      "trunk " + row.trunkDeg + " head " + row.headDeg + ": the gap drifts " + drift + " mm");
    assert.ok(Math.abs(drift - row.gapReport.driftMm) < 1e-9, "the drift is the posed gap less the rest gap");
    assert.ok(Math.abs(row.gapReport.posedMm - row.posedGapMm) < 1e-9,
      "the manifest gap is the smallest atlas-to-occipital distance: " + row.gapReport.posedMm);
    assert.ok(Math.abs(row.gapReport.restMm - report.restGapMm) < 1e-9, "the rest gap is measured once");
    assert.ok(Math.abs(wrap((row.headOrientationDeg - row.headDeg) * Math.PI / 180)) < 1e-9,
      "the head orientation is the requested head angle: " + row.headOrientationDeg + " against " + row.headDeg);
  }

  /* A mesh that was not posed leaves the posed number and the drift null. */
  assert.equal(report.unposed.restMm === null, false, "the rest gap only needs the rest meshes");
  assert.equal(report.unposed.posedMm, null, "no posed atlas, no posed gap");
  assert.equal(report.unposed.driftMm, null, "and no drift to report");
});

/* ── the arms follow the girdle ──────────────────────────────────────────── */

pythonTest("arms: each arm is carried onto the T4 shoulder landmark, its angles and lengths kept", () => {
  const report = runDriver("arms");
  assert.equal(report.rows.length, 2, "both arms");
  for (const row of report.rows) {
    const gap = Math.hypot(row.posedHead[0] - row.girdle[0], row.posedHead[2] - row.girdle[2]);
    assert.ok(gap < 1e-9,
      "the " + row.side + " arm's head lands on the T4-carried shoulder, " + gap + " mm off");
    assert.ok(row.offsetMm > 1, "the girdle really moved the arm: " + row.offsetMm + " mm");
    assert.ok(row.offsetMm <= 200, "and by an arm's reach, not across the body: " + row.offsetMm);
    for (const ratio of row.lengthRatios) {
      assert.ok(Math.abs(ratio - 1) < 1e-9, "the " + row.side + " arm keeps its length: " + ratio);
    }
  }
  assert.equal(typeof report.armOffsetMm.R, "number");
  assert.equal(typeof report.armOffsetMm.L, "number");
  assert.equal(typeof report.headCentreErrorMm, "number", "the skull's head-centre error is reported");
});

/* ── the skin rides the vertebra bones ───────────────────────────────────── */

pythonTest("skin: the legacy torso and neck hold no weight, and a leg stays inside its own chain", () => {
  const report = runDriver("skin");
  assert.equal(report.spineBones.length, 24, "the skin's bones include the 24 vertebrae");
  for (const name of ["torso", "neck"]) {
    assert.equal(report.retiredMax[name], 0, name + " holds no skin weight at all");
  }
  for (const sum of report.rowSums) assert.ok(Math.abs(sum - 1) < 1e-12, "a vertex's weights add to 1: " + sum);

  const legRow = report.rows[0];
  const legAllowed = new Set(["thigh.R", "shank.R", "foot.R", "pelvis"]);
  for (const name of Object.keys(legRow)) {
    assert.ok(legAllowed.has(name), "a leg-labelled vertex keeps only its leg chain and the pelvis, got " + name);
  }
  assert.ok(legRow["thigh.R"] > 0, "and the thigh holds it: " + legRow["thigh.R"]);

  const trunkRow = report.rows[1];
  assert.ok(Object.keys(trunkRow).length > 1, "a vertebra-labelled vertex blends over the bones around it");
  for (const name of Object.keys(trunkRow)) {
    assert.ok(name !== "torso" && name !== "neck", "and never over a retired bone: " + name);
  }

  const armRow = report.rows[2];
  const armAllowed = new Set(report.armCandidates);
  assert.ok(report.armCandidates.includes("vert-T4"), "an arm's trunk neighbour is the vertebra column");
  for (const name of Object.keys(armRow)) {
    assert.ok(armAllowed.has(name), "an arm-labelled vertex keeps its arm chain and the vertebrae, got " + name);
  }
  assert.ok(!report.legCandidates.includes("vert-T4"), "the leg's trunk neighbour stays the pelvis");
  assert.deepEqual(report.legCandidates.sort(), ["foot.R", "pelvis", "shank.R", "thigh.R"],
    "a leg vertex sees its own chain and the pelvis, nothing else");
});

pythonTest("part weights: a rib and a vertebra ride one vertebra bone at weight exactly 1.0", () => {
  const report = runDriver("skin");
  for (const [key, bone] of [["ribRigid", "vert-T1"], ["vertebraRigid", "vert-C4"]]) {
    const entry = report[key];
    assert.equal(entry.mode, "rigid", key + " is bound rigid");
    assert.equal(entry.bone, bone, key + " resolves to " + bone);
    assert.equal(entry.boundMin, 1, key + " weighs exactly 1.0 on its bone");
    assert.equal(entry.boundMax, 1);
    assert.equal(entry.otherMax, 0, key + " weighs nothing on any other bone");
  }
});