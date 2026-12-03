/**
 * Ramble anatomy pipeline — the tolerance stated in millimetres, and the report
 * that carries it.
 *
 * The drawing is 100 units tall for the body's heightMm, so a tolerance in
 * millimetres at true scale is a fixed multiple of drawing units. This file
 * pins that conversion, the raster module's own pixel conversion, and what
 * `buildLayeredSvg` reports about the outline construction it used.
 *
 * Everything here is synthetic: no source model, no Blender, no network.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { pixelMm, toleranceUnits } from "../scripts/ramble-anatomy/lib/trace.mjs";
import { buildLayeredSvg } from "../scripts/ramble-anatomy/lib/svg-writer.mjs";
import { parseObj } from "../scripts/ramble-anatomy/lib/obj.mjs";
import {
  OUTLINE_LATTICE_MM, OUTLINE_TOLERANCE_MM, SHEET_COLUMNS, SHEET_NOTES,
  buildReport, comparisonSheet, headSheet, planRun,
} from "../scripts/ramble-anatomy/render-sample.mjs";

const require = createRequire(import.meta.url);
const Figure = require("../bundles/ramble/server/moves/figure.cjs");

const HEIGHT_MM = 1700;
const TOLERANCE_MM = 0.1;

test("tolerance: one millimetre at true scale is 100 / heightMm drawing units", () => {
  assert.equal(toleranceUnits(1, 1700), 100 / 1700);
  assert.equal(toleranceUnits(0, 1700), 0);
  assert.ok(Math.abs(toleranceUnits(2, 1000) - 0.2) < 1e-12);
  assert.throws(() => toleranceUnits(-1, 1700), /toleranceMm/);
  assert.throws(() => toleranceUnits(1, 0), /heightMm/);

  /* The raster module keeps its own pixel conversion, though the layered writer
   * no longer samples anything: one pixel of 1 / 40 unit on a 1700 mm body. */
  assert.equal(pixelMm(40, 1700), 1700 / 4000);
  assert.equal(pixelMm(10, 1700), 1.7);
  assert.throws(() => pixelMm(0, 1700), /pxPerUnit/);
  assert.throws(() => pixelMm(10, -1), /heightMm/);
});

test("the writer states the outline it built: the union method, the lattice and the tolerance", () => {
  const triangle = parseObj(["v 0 0 0", "v 100 0 0", "v 100 0 100", "o mid|FJ9|part", "f 1 2 3"].join("\n") + "\n");
  const vocab = [{ id: "femur", layer: "bone", area: null, name: "Thigh bone", segments: ["thigh"], sideView: true }];
  const build = (extra = {}) => buildLayeredSvg({
    vocab, heightMm: HEIGHT_MM, meshes: { femur: triangle }, toleranceMm: TOLERANCE_MM, ...extra,
  }).report;

  const report = build();
  assert.equal(report.outline.method, "polygon union of the projected triangles");
  assert.equal(report.toleranceMm, TOLERANCE_MM);
  assert.equal(report.outline.toleranceMm, TOLERANCE_MM);
  assert.equal(report.outline.toleranceUnits, toleranceUnits(TOLERANCE_MM, HEIGHT_MM));
  assert.equal(report.outline.toleranceUnits, report.toleranceUnits, "the drawing units are stated once, twice over");
  assert.ok(Math.abs(report.outline.boundMm - (report.outline.toleranceMm + report.outline.maxVertexErrorMm)) < 1e-12,
    "the reported bound is the tolerance plus the lattice's vertex error");
  assert.ok(Math.abs(report.outline.maxVertexErrorMm - report.outline.latticeMm * Math.SQRT1_2) < 1e-12);
  assert.ok(report.outline.triangles >= 1, "the report counts the triangles it took the union of");
  assert.equal(report.outline.openChains, 0);
  assert.equal(report.outline.degenerateDropped, 0);
  assert.ok(report.outline.rings >= 1, "and the rings the drawing carries");

  /* The lattice and the tolerance are settings, and both reach the report in
   * millimetres and in drawing units. */
  const finer = build({ latticeMm: 0.005, toleranceMm: 0.5 });
  assert.equal(finer.outline.latticeMm, 0.005);
  assert.equal(finer.outline.toleranceMm, 0.5);
  assert.equal(finer.outline.latticeUnits, toleranceUnits(0.005, HEIGHT_MM));
  assert.equal(finer.outline.toleranceUnits, toleranceUnits(0.5, HEIGHT_MM));
  assert.ok(finer.outline.boundMm > report.outline.boundMm, "a coarser tolerance states a looser bound");

  assert.throws(() => build({ toleranceMm: -1 }), /toleranceMm/);
  assert.throws(() => build({ toleranceMm: "1mm" }), /toleranceMm/);
  assert.throws(() => build({ latticeMm: 0 }), /latticeMm/);
  assert.throws(() => build({ minArea: -1 }), /minArea/);
});

/* ── the sample runner: variants, columns, notes and the report ──────────── */

const SCRATCH = mkdtempSync(join(tmpdir(), "ramble-anatomy-render-run-"));
process.on("exit", () => rmSync(SCRATCH, { recursive: true, force: true }));
writeFileSync(join(SCRATCH, "x.json"), JSON.stringify({
  id: "x", kind: "exercise", title: "Test exercise",
  poses: [{ support: "feet" }, { neck: 25, support: "feet" }],
}));
const CALL = {
  entry: "x",
  cache: join(SCRATCH, "cache"),
  out: join(SCRATCH, "out"),
  libraryDir: SCRATCH,
};

test("planRun: the body's own proportions are posed, the figure only gets a pose.json", () => {
  const steps = planRun(CALL);
  const poses = steps.filter((step) => step.kind === "pose");
  assert.deepEqual(poses.map((step) => step.variant), ["native", "native"],
    "two key positions, and only the native variant is posed");
  assert.deepEqual(steps.filter((step) => step.what === "pose-input").map((step) => step.variant),
    ["figure", "native", "figure", "native"],
    "a figure pose.json per key position, then the native pose.json that is run");
  for (const at of steps.map((step, index) => (step.variant === "figure" ? index : -1)).filter((index) => index >= 0)) {
    assert.equal(steps[at].what, "pose-input", "the figure variant is only ever written");
    assert.notEqual(steps[at + 1].kind, "pose", "and no posing step follows it");
  }
  const drawings = steps.filter((step) => step.what === "anatomy-svg" || step.what === "skeleton-svg");
  assert.equal(drawings.length, 4, "two key positions, all layers and skeleton only");
  assert.ok(!drawings.some((step) => (step.path || "").includes("figure")),
    "no drawing is made from the figure variant");
});

test("planRun: the posing step asks for the body's own, unscaled bone lengths", () => {
  const poses = planRun(CALL).filter((step) => step.kind === "pose");
  assert.ok(poses.length > 0, "there is a posing step to read");
  for (const step of poses) {
    assert.ok(step.argv.includes("--rigid-lengths"),
      "the pose step is given --rigid-lengths: " + step.argv.join(" "));
  }
});

test("SHEET_COLUMNS: the four columns, left to right", () => {
  assert.deepEqual(SHEET_COLUMNS.map((column) => column.label), [
    "stick figure",
    "anatomy (native proportions)",
    "skeleton only",
    "overlay",
  ]);
  assert.equal(SHEET_COLUMNS.length, 4);
  assert.ok(!SHEET_COLUMNS.some((column) => column.label.includes("armature")),
    "the own armature column is gone");
});

test("planRun: --head-closeup plans one sheet, with both native drawings before it", () => {
  const steps = planRun({ ...CALL, headCloseup: true });
  const headAt = steps.findIndex((step) => step.what === "head-sheet");
  assert.ok(headAt >= 0);
  for (const position of [0, 1]) {
    for (const suffix of ["-native.svg", "-native-skeleton.svg"]) {
      const at = steps.findIndex((step) => step.kind === "write" &&
        step.path.endsWith("x-p" + position + suffix));
      assert.ok(at >= 0 && at < headAt, "the close-up follows x-p" + position + suffix);
    }
  }
  /* No figure variant is needed for it any more. */
  assert.doesNotThrow(() => planRun({ ...CALL, headCloseup: true, variants: "native" }));
});

/** figure.cjs solve() as pose.json carries it: millimetres, x forward, z up, plus crown. */
function poseJoints(pose) {
  const solved = Figure.solve(Figure.clampPose(pose), HEIGHT_MM);
  const joints = {};
  for (const [name, point] of Object.entries(solved.joints)) joints[name] = { x: point.x, z: -point.y };
  const chin = joints.chin;
  const head = joints.head;
  joints.crown = { x: chin.x + 2 * (head.x - chin.x), z: chin.z + 2 * (head.z - chin.z) };
  return joints;
}

const STUB_VOCAB = [
  { id: "femur", layer: "bone", area: null, name: "Thigh bone", segments: ["thigh"], sideView: true },
];

/** A tiny posed mesh set and the two drawings the runner would make of it. */
function stubDrawings() {
  const meshes = {
    skin: parseObj(["v 0 0 0", "v 80 0 0", "v 80 0 200", "v 0 0 200", "o mid", "f 1 2 3", "f 1 3 4"].join("\n") + "\n"),
    femur: parseObj(["v 10 0 20", "v 40 0 20", "v 40 0 180", "o right|FJ1|femur", "f 1 2 3"].join("\n") + "\n"),
  };
  const build = (layers) => buildLayeredSvg({
    vocab: STUB_VOCAB,
    heightMm: HEIGHT_MM,
    meshes,
    layers,
    toleranceMm: OUTLINE_TOLERANCE_MM,
    latticeMm: OUTLINE_LATTICE_MM,
  });
  return { all: build(undefined), bones: build(["skeleton"]) };
}

/**
 * A stubbed run state: two key positions, the drawings of both, and a manifest
 * for position 0 only (a missing manifest is a state the report has to read).
 */
function stubState() {
  const outDir = join(SCRATCH, "stub-out");
  const posedDir = join(outDir, "work", "e-p0-native", "posed");
  mkdirSync(posedDir, { recursive: true });
  writeFileSync(join(posedDir, "_manifest.json"), JSON.stringify({
    engine: "numpy",
    strayMm: 0.4,
    skinFallbackVertices: 12,
    attachmentDriftMm: 0.8,
    attachmentDriftWorst: "quadriceps--FJ1001",
    rigidLengths: true,
    maxTailErrorMm: 12.5,
    maxTailErrorBone: "foot.R",
    spine: { trunkTotalDeg: 0, neckTotalDeg: 12.5, jointDeg: { "vert-c2": 3.125 } },
    bones: [
      { name: "pelvis", scale: 1 },
      { name: "torso", scale: 1.05 },
      { name: "vert-c3", scale: 2.5 },
    ],
    anchors: {
      quadriceps: [
        {
          part: "right|FJ1001|rectus femoris",
          side: "right",
          origin: "pelvis",
          insertion: "femur.R",
          inferred: false,
          fallbackUsed: false,
          contactFraction: 0.62,
          pathLengthMm: 421.3,
          anchorBones: [{ bone: "pelvis", vertices: 41 }, { bone: "femur.R", vertices: 22 }],
        },
        {
          part: "right|FJ1001|vastus lateralis",
          side: "right",
          origin: "femur.R",
          insertion: "tibia.R",
          inferred: false,
          fallbackUsed: true,
          contactFraction: 0.35,
          pathLengthMm: 388.75,
          anchorBones: [{ bone: "femur.R", vertices: 18 }],
        },
      ],
      iliopsoas: [
        {
          part: "left|FJ1002|psoas major",
          side: "left",
          origin: "vert-l3",
          insertion: "femur.L",
          inferred: true,
          fallbackUsed: true,
          contactFraction: 0.12,
          pathLengthMm: 240,
          anchorBones: [],
        },
      ],
    },
    timingsSeconds: { total: 1.5 },
  }, null, 2));

  const drawings = stubDrawings();
  const standing = { heightMm: HEIGHT_MM, joints: poseJoints({ support: "feet" }) };
  const leaning = { heightMm: HEIGHT_MM, joints: poseJoints({ neck: 25, support: "feet" }) };
  return {
    ctx: {
      o: {
        outDir,
        variants: ["native"],
        entries: ["e"],
        engine: "blender",
        cores: "12-31",
        skipLandmarks: true,
      },
      landmarks: { heightMm: HEIGHT_MM },
      crossCheck: null,
    },
    entry: "e",
    entryTitle: "Test entry",
    positions: [0, 1],
    muscleRoles: { quadriceps: "working" },
    poses: new Map([
      ["0-figure", standing],
      ["0-native", standing],
      ["1-figure", leaning],
      ["1-native", leaning],
    ]),
    layers: new Map([
      ["0-native", drawings.all],
      ["0-native-skeleton", drawings.bones],
      ["1-native", drawings.all],
      ["1-native-skeleton", drawings.bones],
    ]),
    walls: [{ position: 0, variant: "native", wallSeconds: 1.25 }],
    sheet: { path: "e-sheet.svg", bytes: 1200, gzipBytes: 400 },
    headSheet: { path: "e-head.svg", viewBoxes: [], bytes: 900, gzipBytes: 300 },
  };
}

test("the comparison sheet: the four views, the line under the title, and the notes", () => {
  const state = stubState();
  const sheet = comparisonSheet(state);
  for (const column of SHEET_COLUMNS) {
    assert.ok(sheet.includes(">" + column.label + "</text>"), "the sheet names the column " + column.label);
  }
  assert.ok(sheet.includes("will be corrected to match the real body in a later step"),
    "the line under the title says which body the stick figure is");
  assert.ok(sheet.includes("e p0") && sheet.includes("e p1"), "one row per key position");
  assert.match(sheet, /<text [^>]*>1\. Each limb joint/, "the notes are numbered under the grid");
  assert.ok(sheet.includes("White and Panjabi"), "and one of them cites the source by name");
  assert.ok(!sheet.includes("Own armature") && !sheet.includes("own armature"), "no armature column");
});

test("the head close-up: position 0 and position 1, all layers and skeleton only", () => {
  const state = stubState();
  const sheet = headSheet(state);
  assert.ok(sheet.includes(">e p0 head</text>"), "first row");
  assert.ok(sheet.includes(">e p1 head</text>"), "and the second key position");
  assert.ok(sheet.includes(">all layers</text>") && sheet.includes(">skeleton only</text>"));
  assert.ok(!sheet.includes(">armature only</text>"), "the skeleton column is not the old armature one");

  /* Each row is framed on its own native pose, so the two frames differ. */
  const frames = [...sheet.matchAll(/<svg x="[\d.]+" y="[\d.]+" width="[\d.]+" height="[\d.]+" viewBox="([^"]+)"/g)]
    .map((match) => match[1]);
  assert.ok(frames.length >= 4, "four cells");
  assert.notEqual(frames[0], frames[2], "position 0 and position 1 do not share a head frame");
});

test("the report: sizes, the writer's outline and order, and what the manifest stated", () => {
  const report = buildReport(stubState());

  assert.equal(report.entry, "e");
  assert.deepEqual(report.variants, ["native"]);
  assert.equal(report.notes, SHEET_NOTES, "the report carries the same notes the sheets do");
  assert.ok(!("approximations" in report) && !("pixelMm" in report) && !("boundMm" in report),
    "the retired fields are gone");

  /* Four drawings: all layers and skeleton only, per key position. */
  assert.equal(report.svgs.length, 4);
  for (const svg of report.svgs) {
    assert.ok(Number.isInteger(svg.bytes) && svg.bytes > 0, svg.path + " has a byte count");
    assert.ok(Number.isInteger(svg.gzipBytes) && svg.gzipBytes > 0);
    assert.equal(svg.outline.latticeMm, OUTLINE_LATTICE_MM, "the writer's outline object, per drawing");
    assert.equal(svg.outline.toleranceMm, OUTLINE_TOLERANCE_MM);
    assert.ok(typeof svg.order === "object" && svg.order !== null, svg.path + " carries its draw order");
    assert.ok(!("budgetBytes" in svg) && !("withinBudget" in svg), "no byte budget per drawing");
  }
  const totalBytes = report.svgs.reduce((sum, svg) => sum + svg.bytes, 0);
  const totalGzip = report.svgs.reduce((sum, svg) => sum + svg.gzipBytes, 0);
  assert.equal(report.sizes.bytes, totalBytes, "the summary adds every drawing up");
  assert.equal(report.sizes.gzipBytes, totalGzip);
  assert.equal(report.sizes.svgCount, 4);
  assert.equal(report.sizes.largest.bytes, Math.max(...report.svgs.map((svg) => svg.bytes)), "and names the largest");
  assert.ok(report.svgs.some((svg) => svg.path === report.sizes.largest.path));

  /* The first key position has a manifest; the second one has none. */
  const [first, second] = report.positions;
  assert.equal(first.position, 0);
  assert.equal(first.variant, "native");
  assert.equal(first.manifest, join("work", "e-p0-native", "posed", "_manifest.json"));
  assert.deepEqual(first.spine, { trunkTotalDeg: 0, neckTotalDeg: 12.5, jointDeg: { "vert-c2": 3.125 } });
  assert.deepEqual(first.anchors, {
    quadriceps: {
      parts: [
        {
          part: "right|FJ1001|rectus femoris",
          side: "right",
          origin: "pelvis",
          insertion: "femur.R",
          inferred: false,
          fallbackUsed: false,
          contactFraction: 0.62,
          pathLengthMm: 421.3,
        },
        {
          part: "right|FJ1001|vastus lateralis",
          side: "right",
          origin: "femur.R",
          insertion: "tibia.R",
          inferred: false,
          fallbackUsed: true,
          contactFraction: 0.35,
          pathLengthMm: 388.75,
        },
      ],
      inferred: false,
      origins: ["femur.R", "pelvis"],
      insertions: ["femur.R", "tibia.R"],
    },
    iliopsoas: {
      parts: [
        {
          part: "left|FJ1002|psoas major",
          side: "left",
          origin: "vert-l3",
          insertion: "femur.L",
          inferred: true,
          fallbackUsed: true,
          contactFraction: 0.12,
          pathLengthMm: 240,
        },
      ],
      inferred: true,
      origins: ["vert-l3"],
      insertions: ["femur.L"],
    },
  }, "origin and insertion are the manifest's bone names, its per-part numbers come through, and the anchors it never named are absent rather than null");
  assert.equal(first.attachmentDriftMm, 0.8);
  assert.equal(first.attachmentDriftWorst, "quadriceps--FJ1001");
  assert.ok(Math.abs(first.maxBoneScaleDeviation - 0.05) < 1e-12,
    "the largest |scale - 1| over the rig bones only, got " + first.maxBoneScaleDeviation);
  assert.equal(first.rigidLengths, true, "the pose step's own statement that nothing was stretched");
  assert.equal(first.maxTailErrorMm, 12.5);
  assert.equal(first.maxTailErrorBone, "foot.R");
  assert.equal(first.strayMm, 0.4);
  assert.equal(first.skinFallbackVertices, 12);

  assert.equal(second.position, 1);
  assert.equal(second.spine, null, "no manifest, no claim");
  assert.equal(second.anchors, null);
  assert.equal(second.attachmentDriftMm, null);
  assert.equal(second.attachmentDriftWorst, null);
  assert.equal(second.maxBoneScaleDeviation, null);
  assert.equal(second.rigidLengths, null, "no manifest, no claim about the lengths either");
  assert.equal(second.maxTailErrorMm, null);
  assert.equal(second.maxTailErrorBone, null);
  assert.equal(second.strayMm, null);
  assert.equal(second.skinFallbackVertices, null);

  assert.deepEqual(report.sheet, { path: "e-sheet.svg", bytes: 1200, gzipBytes: 400 });
  assert.deepEqual(report.headSheet, { path: "e-head.svg", viewBoxes: [], bytes: 900, gzipBytes: 300 });
  assert.equal(report.timings[0].engine, "numpy", "the manifest names the engine that ran");
  assert.equal(report.timings[0].wallSeconds, 1.25);
});