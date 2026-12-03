/**
 * Ramble anatomy — the binding map.
 *
 * Every drawable id is bound by anatomical identity, not by distance: a bone is
 * rigid (one bone, weight exactly 1.0), a muscle crossing a joint is blended
 * over exactly its two neighbouring segments, and the skin keeps the whole-body
 * distance blend, gated by the bone whose MESH vertex is nearest it (the bone
 * axes only decide for a vertex no bone mesh comes near) so a vertex hands
 * itself to one limb chain and its trunk neighbour. Weights are computed per
 * part, so each part resolves its own side. Synthetic rigs, landmarks and poses
 * only — no BodyParts3D cache, no Blender, no network.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..");
const POSE_DIR = join(REPO, "scripts", "ramble-anatomy", "pose");
/* The driver lives beside the module it drives: nothing outside pose/ imports
 * bpy_pose.py, a test only spawns this file as its own process. */
const DRIVER_PATH = join(POSE_DIR, "tests", "drive_binding.py");
const RIG_FILE = join(REPO, "scripts", "ramble-anatomy", "rig.json");
const BINDING_FILE = join(REPO, "scripts", "ramble-anatomy", "binding.json");
const DETAIL_FILE = join(REPO, "scripts", "ramble-anatomy", "vocab-detail.json");
const SPINE_FILE = join(REPO, "scripts", "ramble-anatomy", "vocab-spine.json");
const VOCAB_FILE = join(REPO, "bundles", "ramble", "server", "moves", "anatomy", "vocab.json");

const MODES = ["rigid", "blend", "all"];
const SIDES = ["right", "left", "mid"];

const binding = JSON.parse(readFileSync(BINDING_FILE, "utf8"));
const rig = JSON.parse(readFileSync(RIG_FILE, "utf8"));
const vocab = JSON.parse(readFileSync(VOCAB_FILE, "utf8")).vocab;
const detail = JSON.parse(readFileSync(DETAIL_FILE, "utf8")).vocab;
const spineVocab = JSON.parse(readFileSync(SPINE_FILE, "utf8")).vocab;

/* ── the binding map as data ──────────────────────────────────────────────── */

/** The spine's 24 virtual bone names, from the vocabulary's own vertebra ids. */
const SPINE_BONES = new Set(spineVocab.map((record) => record.id)
  .filter((id) => id.startsWith("vertebra-"))
  .map((id) => "vert-" + id.slice("vertebra-".length).toUpperCase()));
assert.equal(SPINE_BONES.size, 24, "the spine vocabulary carries 24 vertebrae");

/** Ids the mesh pipeline can draw: side-view entries with BodyParts3D names, the detail ids, the spine ids, the skin. */
const meshIds = [
  ...vocab
    .filter((record) => record.sideView === true && (record.bodyParts3D || []).some((name) => String(name).trim()))
    .map((record) => record.id),
  ...detail.map((record) => record.id),
  ...spineVocab.map((record) => record.id),
  "skin",
];

/** Every mode an id is listed under in binding.json. */
const modesOf = (id) =>
  MODES.filter((mode) => (mode === "all" ? binding.all || [] : Object.keys(binding[mode] || {})).includes(id));

test("binding.json: every drawable id sits in exactly one mode, and nothing else is listed", () => {
  assert.ok(meshIds.length > 40, "the vocabulary contributes a real set of ids, got " + meshIds.length);
  const problems = [];
  for (const id of meshIds) {
    if (binding.rigid && binding.rigid[id]) {
      if (typeof binding.rigid[id] !== "string" || binding.rigid[id].trim() === "") problems.push(id + ": rigid names no segment");
      continue;
    }
    if (binding.blend && binding.blend[id]) {
      const pair = binding.blend[id];
      if (!Array.isArray(pair) || pair.length !== 2) problems.push(id + ": blend is not a pair");
      continue;
    }
    if (!(binding.all || []).includes(id)) problems.push(id + ": no binding mode");
  }
  assert.deepEqual(problems, [], problems.join("\n  "));

  for (const id of meshIds) assert.equal(modesOf(id).length, 1, id + " is bound once: " + modesOf(id).join("+"));

  const listed = [
    ...Object.keys(binding.rigid || {}),
    ...Object.keys(binding.blend || {}),
    ...(binding.all || []),
  ];
  const expected = new Set(meshIds);
  const stale = listed.filter((id) => !expected.has(id));
  assert.deepEqual(stale, [], "binding.json names only drawable ids: " + stale.join(", "));
  assert.equal(listed.length, new Set(listed).size, "no id is listed twice");
  assert.ok((binding.all || []).includes("skin"), "the skin keeps the whole-body blend");
});

test("binding.json: every segment names bones the rig has, on both sides", () => {
  const boneNames = new Set(rig.bones.map((bone) => bone.name));
  const problems = [];
  const named = [];
  for (const [id, segment] of Object.entries(binding.rigid || {})) named.push([id, [segment]]);
  for (const [id, pair] of Object.entries(binding.blend || {})) named.push([id, pair]);
  assert.ok(named.length > 60, "the map names most of the vocabulary");

  for (const [id, segments] of named) {
    for (const segment of segments) {
      if (boneNames.has(segment)) continue;
      /* The 24 vertebra bones are virtual: the spine chain builds them, so they
       * are in the armature without being entries of rig.json. */
      if (SPINE_BONES.has(segment)) continue;
      const paired = boneNames.has(segment + ".R") && boneNames.has(segment + ".L");
      if (!paired) problems.push(id + ": segment " + segment + " is no bone in rig.json");
    }
  }
  assert.deepEqual(problems, [], problems.join("\n  "));

  /* The head bone turns about the skull's own centre, not about the chin. */
  const head = rig.bones.find((bone) => bone.name === "head");
  assert.equal(head.lmFrom, "headCentre");
  assert.equal(head.figFrom, "head");
  assert.equal(head.lmTo, "crown");
  assert.equal(head.figTo, "crown");
});

test("binding.json: the muscle of a joint is blended only across that joint", () => {
  assert.deepEqual(binding.blend.biceps, ["upperArm", "forearm"]);
  assert.deepEqual(binding.blend.glutes, ["pelvis", "thigh"]);
  assert.deepEqual(binding.blend.calf, ["shank", "foot"]);
  assert.deepEqual(binding.blend.trapezius, ["torso", "neck"]);
  assert.equal(binding.rigid["hand-bones"], "hand", "a bone never blends");
  assert.equal(binding.rigid.femur, "thigh");
  for (const id of detail.map((record) => record.id).filter((id) => id !== "hyoid-bone")) {
    assert.equal(binding.rigid[id], "head", id + " is part of the skull and rides the head bone");
  }
});

test("binding.json: the medial orbit wall rides the head bone, and the hyoid the C3 vertebra", () => {
  /* The eye socket is a window between the cheek and brow bones; these are the
   * bones seen through it. */
  const orbitWall = ["lacrimal-bone", "ethmoid-bone", "palatine-bone", "vomer", "inferior-nasal-concha"];
  for (const id of orbitWall) {
    assert.equal(binding.rigid[id], "head", id + " closes the eye socket and rides the head bone");
  }
  assert.equal(binding.rigid["hyoid-bone"], "vert-C3", "the hyoid rides the C3 vertebra bone");
  assert.match(binding.note, /hyoid/i, "the note says which bone carries the hyoid");
  assert.match(binding.note, /muscles and ligaments/, "and that this is an approximation, not a joint");

  const detailById = new Map(detail.map((record) => [record.id, record]));
  for (const id of [...orbitWall, "hyoid-bone"]) {
    assert.ok(detailById.has(id), id + " is a detail vocabulary id");
    assert.equal(modesOf(id).length, 1, id + " is bound once: " + modesOf(id).join("+"));
    const record = detailById.get(id);
    assert.equal(record.layer, "bone", id + " is a bone");
    assert.equal(record.area, null, id + " has no area");
    assert.deepEqual(record.segments, [], id + " names no segment of its own");
    assert.equal(record.sideView, true, id + " is drawn from the side");
    assert.ok(Array.isArray(record.bodyParts3D) && record.bodyParts3D.length > 0, id + " names its BodyParts3D parts");
  }
  for (const id of orbitWall) {
    assert.equal(detailById.get(id).replaces, "skull", id + " replaces the merged skull mesh");
  }
  assert.equal(detailById.get("hyoid-bone").replaces, undefined,
    "the hyoid replaces nothing: it is its own bone, not a part of the skull");
});
/* ── the same map, through the python side ───────────────────────────────── */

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
 * The synthetic scenes live in `pose/tests/drive_binding.py`, which every test
 * here spawns as a separate process. It reads the rig, the binding map and the
 * spine vocabulary from argv, writes the OBJ it is asked for to the out path,
 * and prints one JSON report.
 */
const DRIVER_DIR = mkdtempSync(join(tmpdir(), "ramble-anatomy-binding-"));
const runDriver = (scenario, outPath = "") =>
  JSON.parse(execFileSync(
    "python3",
    ["-I", DRIVER_PATH, RIG_FILE, BINDING_FILE, SPINE_FILE, scenario, outPath],
    { encoding: "utf8" },
  ));

process.on("exit", () => rmSync(DRIVER_DIR, { recursive: true, force: true }));

/* ── rigid: a bone follows its own bone and nothing else ──────────────────── */

pythonTest("rigid binding: one-hot on the bound bone, no stray, and a part near another bone stays put", () => {
  const report = runDriver("rigid");
  assert.equal(report.mode, "rigid");
  assert.deepEqual(report.bones, ["hand.R", "thigh.R"]);

  assert.equal(report.handMin, 1, "every vertex of a rigid part weighs exactly 1.0 on the bone");
  assert.equal(report.handMax, 1);
  assert.equal(report.otherMax, 0, "and 0.0 on every other bone");
  for (const sum of report.rowSums) assert.ok(Math.abs(sum - 1) < 1e-12, "a vertex's weights add to 1: " + sum);

  assert.ok(report.spread < 1e-9, "the box moves with the hand bone exactly: " + report.spread);
  assert.ok(Math.abs(report.translation[0] - 50) < 1e-9 && Math.abs(report.translation[2] - 50) < 1e-9,
    "the bone's own translation, got " + report.translation.join(", "));
  for (const stray of report.stray) assert.ok(stray < 1, "a rigid part does not deform, stray " + stray + " mm");
});

pythonTest("rigid binding: the old all-bone distance weights hand the same part to the thigh (the regression)", () => {
  const report = runDriver("rigid");
  const worst = Math.max(...report.oldThigh);
  assert.ok(worst > 0.9, "the distance formula gives the part to the thigh it hangs beside: " + worst);
  assert.ok(Math.max(...report.oldHand) < 1e-3, "the hand barely reaches it: " + Math.max(...report.oldHand));
  assert.ok(report.oldPosedVsRigidMm > 50,
    "so the old weights leave the part at the hip while the hand moves, " + report.oldPosedVsRigidMm + " mm apart");

  const nearHand = Math.max(...report.oldFingerHand);
  const nearThigh = Math.max(...report.oldFingerThigh);
  assert.ok(nearHand > 0.05 && nearThigh > 0.05,
    "a thin part between the two bones is blended by the old formula, " + nearHand + " / " + nearThigh);

  /* The nearest-limb gate of the skin removes exactly that: each vertex of the
   * thin part takes the one bone it is nearest, so nothing blends it across the
   * gap between the hand and the thigh and nothing stretches. */
  const gatedPairs = report.gatedFingerHand.map((hand, index) => [hand, report.gatedFingerThigh[index]]);
  assert.ok(Math.max(...report.gatedFingerHand) > 0.99, "the corners nearest the hand are all hand");
  assert.ok(Math.max(...report.gatedFingerThigh) > 0.99, "the corners nearest the thigh are all thigh");
  for (const [hand, thigh] of gatedPairs) {
    assert.ok(Math.abs(hand + thigh - 1) < 1e-12, "and no vertex shares the two: " + hand + " / " + thigh);
  }
  assert.ok(Math.max(...report.gatedThigh) > 0.99, "a part nearest the thigh is all thigh");
  assert.equal(Math.max(...report.gatedHand), 0);
});

/* ── blend: exactly the two neighbouring segments ─────────────────────────── */

pythonTest("blend binding: an elbow muscle weighs only its two segments, never a third bone", () => {
  const report = runDriver("blend");
  assert.equal(report.mode, "blend");
  assert.deepEqual(report.nonzero, ["forearm.R", "upperArm.R"], "only the two neighbours hold weight");
  assert.equal(report.columns["thigh.R"], 0, "the thigh is 1 mm away and still gets nothing");
  assert.ok(report.columns["upperArm.R"] > 0 && report.columns["forearm.R"] > 0,
    "both neighbours are used: " + JSON.stringify(report.columns));
  for (const sum of report.rowSums) assert.ok(Math.abs(sum - 1) < 1e-12, "a vertex's weights add to 1: " + sum);
});

/* ── side resolution ──────────────────────────────────────────────────────── */

const nonzeroOf = (weights) => Object.keys(weights).filter((name) => weights[name] > 0).sort();

const SAME_SIDE_ARM = ["forearm.R", "hand.R", "upperArm.R"];

pythonTest("skin gate: a vertex nearest a limb bone weighs that limb chain and its trunk, nothing else", () => {
  const report = runDriver("skingate");
  assert.deepEqual(report.nearest, ["hand.R", "torso"], "the two vertices are nearest the hand and the torso");

  const [limbWeights, trunkWeights] = report.gated;
  const armCandidates = [...SAME_SIDE_ARM, "torso"];
  for (const name of nonzeroOf(limbWeights)) {
    assert.ok(armCandidates.includes(name), "only the same-side arm chain and the torso may hold the vertex, got " + name);
  }
  assert.equal(limbWeights["pelvis"], 0, "the pelvis shares nothing with it, and so cannot stretch it to the hip");
  assert.equal(limbWeights["thigh.R"], 0, "the thigh neither, though the skin hangs beside it");
  assert.ok(limbWeights["hand.R"] > 0.5, "the hand keeps most of it: " + limbWeights["hand.R"]);
  /* The arm's trunk neighbour in LIMB_CHAINS is the whole spine now, and this
   * miniature rig has no vertebra bone, so the arm chain is all the gate keeps;
   * the legacy torso is retired from the blend besides. */
  assert.deepEqual(report.spineBonesInRig, [], "the miniature rig carries no vertebra bone");
  assert.ok(!report.armCandidates.includes("torso"), "an arm no longer hangs from the legacy torso");
  assert.ok(!report.legCandidates.includes("torso"), "and a leg hangs from the pelvis, not the torso");
  assert.equal(limbWeights["torso"], 0, "the retired torso holds nothing: " + limbWeights["torso"]);  /* Without the gate the same vertex rides the pelvis, the thigh and the hand
   * at once — the pale sliver this gate removes. */
  const ungated = report.ungated[0];
  assert.ok(ungated["pelvis"] > 0.02, "the distance formula alone gives it the pelvis: " + ungated["pelvis"]);
  assert.ok(ungated["thigh.R"] > 0.02, "and the thigh: " + ungated["thigh.R"]);
  assert.ok(ungated["hand.R"] > 0, "and the hand: " + ungated["hand.R"]);

  /* A vertex nearest the torso is not gated: it keeps blending across bones of
   * different chains, exactly as the whole-body blend always did — except that
   * the legacy torso itself is retired from the blend and holds nothing. */
  assert.equal(trunkWeights["torso"], 0,
    "the legacy torso is masked out of the whole-body blend: " + trunkWeights["torso"]);
  assert.ok(trunkWeights["pelvis"] > 0 && trunkWeights["thigh.R"] > 0,
    "a torso-labelled vertex keeps its blend over trunk and leg bones: " + JSON.stringify(trunkWeights));
  for (const name of nonzeroOf(trunkWeights)) {
    assert.ok([...SAME_SIDE_ARM, "pelvis", "thigh.R"].includes(name),
      "a trunk-labelled vertex keeps every bone the blend still has, got " + name);
  }

  for (const sum of report.rowSums) assert.ok(Math.abs(sum - 1) < 1e-12, "a vertex's weights add to 1: " + sum);
});

pythonTest("skin labels: the nearest bone MESH, not the nearest bone axis, decides the limb chain", () => {
  const report = runDriver("skinlabels");
  assert.equal(report.axisNearest, "thigh.R", "the finger skin's nearest bone axis is the thigh");
  assert.equal(report.meshLabel, "hand.R", "its nearest bone mesh vertex belongs to the hand");

  const armCandidates = [...SAME_SIDE_ARM, "torso"];
  for (const name of nonzeroOf(report.labelled)) {
    assert.ok(armCandidates.includes(name),
      "only the same-side arm chain and the torso may hold the vertex, got " + name);
  }
  assert.equal(report.labelled["thigh.R"], 0, "the thigh the axis chose holds nothing");
  assert.equal(report.labelled.pelvis, 0, "and the pelvis neither, so nothing stretches back to the hip");
  assert.ok(report.labelled["hand.R"] > 0, "the hand keeps some of it: " + report.labelled["hand.R"]);
  /* The arm's trunk neighbour is the spine now, and this miniature rig has no
   * vertebra bone, so the arm chain is all that is left; the legacy torso is
   * retired from the blend and takes nothing. */
  assert.deepEqual(report.spineBonesInRig, [], "the miniature rig carries no vertebra bone");
  assert.ok(!report.armCandidates.includes("torso"), "the arm no longer hangs from the legacy torso");
  assert.ok(!report.armCandidates.includes("pelvis"), "nor from the pelvis");
  assert.equal(report.labelled.torso, 0, "the retired torso holds nothing: " + report.labelled.torso);

  /* Asked of the bone axes alone, the same vertex is handed the leg chain. */
  assert.ok(report.axisGated.pelvis > 0,
    "the axis gate gives the vertex the pelvis: " + report.axisGated.pelvis);
  assert.ok(report.axisGated["thigh.R"] > 0,
    "and the thigh: " + report.axisGated["thigh.R"]);
});

pythonTest("skin labels: a vertex with no bone mesh within five cells falls back to the axis nearest bone", () => {
  const report = runDriver("skinlabels");
  assert.deepEqual(report.fallback, [false, true], "the near vertex finds a bone mesh, the far one does not");
  assert.equal(report.labels[1], report.farAxisNearest, "the far vertex keeps the axis nearest bone");
});

pythonTest("skin labels: the voxel lookup names the same bone as brute force over the whole cloud", () => {
  const report = runDriver("skinlabels");
  assert.equal(report.voxel.length, report.brute.length, "one label per skin vertex");
  for (const [index, label] of report.voxel.entries()) {
    assert.equal(label, report.brute[index],
      "skin vertex " + index + " is labelled by the nearest bone vertex, got " + label + " not " + report.brute[index]);
  }
});

pythonTest("side resolution: a part's own side wins, a mid part takes the side its centroid falls on", () => {
  const report = runDriver("sides");
  const byName = new Map(report.parts.map((entry) => [entry.name, entry]));
  const resolved = (name) => byName.get(name).resolved;

  assert.equal(resolved("explicit right, far in Y"), "hand.R", "an explicitly right part stays right at Y -200");
  assert.equal(resolved("explicit left, near in Y"), "hand.L", "an explicitly left part stays left at Y +200");
  assert.equal(resolved("mid, centroid Y positive"), "hand.R", "mid with Y >= 0 is the near right side");
  assert.equal(resolved("mid, centroid Y negative"), "hand.L", "mid with Y < 0 is the far left side");
  for (const entry of report.parts) {
    assert.equal(entry.weights.length, 2, entry.name + " sees exactly the two bones");
    const first = entry.weights[0];
    assert.ok(first === 0 || first === 1, entry.name + " is one-hot, got " + first);
  }
});

/* ── the map, through python: unmapped ids raise ──────────────────────────── */

pythonTest("binding map: an unmapped id is an error naming the id, never a silent fall back", () => {
  const report = runDriver("mapping");
  assert.ok(report.unmapped.raised, "binding_entry raises for an id the map does not name");
  assert.match(report.unmapped.message, /not-a-part/, "the message names the id: " + report.unmapped.message);
  assert.match(report.unmapped.message, /rigid, blend or all/);

  assert.ok(report.twice.raised, "an id in two sections is refused");
  assert.match(report.twice.message, /some-part/);

  assert.deepEqual(report.unresolved, [], report.unresolved.join("\n  "));
  assert.equal(report.counts.rigid + report.counts.blend + report.counts.all, Object.keys(report.modes).length);
  assert.equal(report.modes["hand-bones"], "rigid");
  assert.equal(report.modes.biceps, "blend");
  assert.equal(report.modes.skin, "all");
});

/* ── the OBJ writer: one object per part ──────────────────────────────────── */

/** Object blocks of an OBJ: name, vertex count and the face indices it uses. */
function objBlocks(text) {
  const blocks = [];
  let current = null;
  for (const line of text.split("\n")) {
    const fields = line.trim().split(/\s+/);
    if (fields[0] === "o") {
      current = { name: fields.slice(1).join(" "), vertices: 0, faces: [] };
      blocks.push(current);
    } else if (fields[0] === "v" && current) {
      current.vertices += 1;
    } else if (fields[0] === "f" && current) {
      current.faces.push(fields.slice(1).map(Number));
    }
  }
  return blocks;
}

pythonTest("part objects: each o name parses back to side, element id and part name", () => {
  const outPath = join(DRIVER_DIR, "parts.obj");
  const report = runDriver("obj", outPath);

  assert.deepEqual(report.names, [
    "right|FJ0777|frontal bone",
    "left|FJ0778|parietal bone",
    "mid|FJ0779|mandible",
  ]);

  const blocks = objBlocks(report.obj);
  assert.equal(blocks.length, 3, "one o object per part");
  assert.deepEqual(blocks.map((block) => block.name), report.names, "names are written verbatim, spaces kept");

  const parsed = blocks.map((block) => {
    const [side, elementId, ...rest] = block.name.split("|");
    return { side, elementId, partName: rest.join("|") };
  });
  for (const [index, entry] of parsed.entries()) {
    assert.ok(SIDES.includes(entry.side), "the side is the prefix before the first |: " + entry.side);
    assert.equal(entry.side, report.parts[index].side);
    assert.equal(entry.elementId, report.parts[index].elementId);
    assert.equal(entry.partName, report.parts[index].name);
  }

  let running = 0;
  for (const block of blocks) {
    const first = running + 1;
    const last = running + block.vertices;
    for (const face of block.faces) {
      assert.equal(face.length, 3, "faces are triangles");
      for (const index of face) {
        assert.ok(index >= first && index <= last,
          "indices are 1-based and global within the file: " + index + " outside " + first + ".." + last);
      }
    }
    running = last;
  }
  assert.equal(running, 3 * 8, "every part's eight corners are in the file");
});

const block0 = (text, index) => objBlocks(text)[index].name;

pythonTest("skin keeps its three per-side objects instead of one per part", () => {
  const report = runDriver("obj", join(DRIVER_DIR, "skin.obj"));
  assert.deepEqual(report.skinNames, ["right", "left", "mid"], "the skin stays grouped by side");
  for (const name of report.skinNames) assert.ok(!name.includes("|"), "a skin object keeps the bare side name");
});

/* ── the whole run over a synthetic cache ────────────────────────────────── */

pythonTest("a numpy run writes one object per part and records each rigid id's stray", () => {
  const report = runDriver("run");
  const manifest = report.manifest;
  assert.equal(manifest.engine, "numpy");
  const ids = Object.keys(manifest.ids).sort();
  assert.ok(ids.includes("humerus") && ids.includes("skin"), "the humerus and the skin are posed: " + ids.join(", "));
  assert.equal(ids.filter((id) => id.startsWith("vertebra-")).length, 24,
    "every vertebra is posed as its own id, so the column can bend");
  assert.equal(ids.filter((id) => id.startsWith("rib-")).length, 12, "and every rib");
  assert.deepEqual(report.missing, [], "every id in the fake vocabulary resolved");

  const bone = manifest.ids.humerus;
  assert.equal(bone.binding, "rigid", "a bone is bound to one bone");
  assert.equal(typeof bone.maxStrayMm, "number");
  assert.ok(bone.maxStrayMm >= 0, "the stray is a distance: " + bone.maxStrayMm);
  assert.equal(bone.worstPart, "right|FJ1001|right humerus", "the manifest names the worst part");
  assert.ok(Math.abs(bone.sides.right.vertices - 8) < 1e-9, "the eight corners are counted under their side");

  assert.equal(typeof manifest.strayMm, "number");
  assert.ok(manifest.strayMm >= bone.maxStrayMm - 1e-9, "the total is the worst rigid id");
  assert.ok(manifest.ids.skin.binding === "all" && manifest.ids.skin.maxStrayMm === undefined,
    "the skin keeps the whole-body blend and is not audited as rigid");

  const counted = Object.values(manifest.skinLabels).reduce((total, count) => total + count, 0);
  assert.equal(counted, manifest.ids.skin.vertices,
    "every skin vertex is labelled with one bone, a fallback one by its axis nearest");
  assert.equal(typeof manifest.skinFallbackVertices, "number");
  assert.ok(manifest.skinFallbackVertices <= manifest.ids.skin.vertices,
    "the fallback count is a share of the skin's vertices, not a second tally");
  for (const [name, count] of Object.entries(manifest.skinLabels)) {
    assert.ok(manifest.bones.some((entry) => entry.name === name), "the label '" + name + "' is a rig bone");
    assert.ok(count > 0, "a label in the manifest has at least one vertex: " + name);
  }

  assert.match(report.humerusObj, /^o right\|FJ1001\|right humerus$/m, "one object, named part by part");
  assert.equal((report.humerusObj.match(/^o /gm) || []).length, 1, "one part, one object");
  assert.match(report.skinObj, /^o mid$/m, "the skin object keeps its bare side");

  /* 16 rig bones plus the 24 virtual vertebra bones, and the spine's own numbers. */
  assert.equal(manifest.bones.length, 40, "the armature carries one bone per vertebra on top of the rig");
  for (const name of ["vert-C1", "vert-T4", "vert-L5"]) {
    assert.ok(manifest.bones.some((entry) => entry.name === name), name + " is in the manifest's bone list");
  }
  const spine = manifest.spine;
  assert.equal(Object.keys(spine.jointDeg).length, 25, "one joint angle per interspace");
  for (const key of ["trunkTotalDeg", "neckTotalDeg", "fitResidualDeg", "shoulderErrorMm", "headCentreErrorMm"]) {
    assert.equal(typeof spine[key], "number", "the spine report carries " + key);
  }
  assert.equal(typeof spine.armOffsetMm.R, "number");
  assert.equal(typeof spine.armOffsetMm.L, "number");
  assert.equal(typeof spine.atlasOccipitalGapMm.restMm, "number", "the rest gap is measured");
  assert.equal(typeof spine.atlasOccipitalGapMm.posedMm, "number", "and the posed gap, both meshes being posed");
  assert.ok(Math.abs(spine.atlasOccipitalGapMm.driftMm -
    (spine.atlasOccipitalGapMm.posedMm - spine.atlasOccipitalGapMm.restMm)) < 1e-6,
    "the drift is the posed gap less the rest gap");

  /* The vertebra bones label trunk skin now, and the legacy trunk bones hold none. */
  assert.ok(Object.keys(manifest.skinLabels).some((name) => name.startsWith("vert-")),
    "trunk skin is labelled with the vertebra bones: " + Object.keys(manifest.skinLabels).join(", "));
  assert.equal(manifest.skinLabels.torso, undefined, "the legacy torso labels no skin vertex");
  assert.equal(manifest.skinLabels.neck, undefined, "and neither does the legacy neck");
});