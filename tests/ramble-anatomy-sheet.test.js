/**
 * Ramble anatomy pipeline — nerves, the comparison sheet and the sample runner.
 *
 * Synthetic data only: poses come from the figure engine's own solve(), the
 * sheet is fed markup written here, and the runner is planned (or dry-run)
 * without a Blender, rsvg-convert or source model anywhere in sight.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { buildNerves } from "../scripts/ramble-anatomy/lib/nerves.mjs";
import { loadPosedDir } from "../scripts/ramble-anatomy/lib/obj.mjs";
import { buildSheet, innerSvg, stickFigureSvgBody, viewBoxOf } from "../scripts/ramble-anatomy/lib/sheet.mjs";
import { buildLayeredSvg } from "../scripts/ramble-anatomy/lib/svg-writer.mjs";
import { toleranceUnits } from "../scripts/ramble-anatomy/lib/trace.mjs";
import {
  OUTLINE_LATTICE_MM, OUTLINE_TOLERANCE_MM, SHEET_NOTES, SHEET_SUBTITLE, assertWindow,
  headSheetTitle, headViewBox, mergeVocabRecords, muscleRolesOf, planRun,
} from "../scripts/ramble-anatomy/render-sample.mjs";

const require = createRequire(import.meta.url);
const Figure = require("../bundles/ramble/server/moves/figure.cjs");

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..");
const VOCAB_FILE = join(REPO, "bundles", "ramble", "server", "moves", "anatomy", "vocab.json");
const RENDER_SAMPLE = join(REPO, "scripts", "ramble-anatomy", "render-sample.mjs");
const vocab = JSON.parse(readFileSync(VOCAB_FILE, "utf8")).vocab;

const HEIGHT_MM = 1700;
const SCALE = 100 / HEIGHT_MM;
const NERVE_IDS = [
  "sciatic-nerve", "femoral-nerve", "tibial-nerve", "common-fibular-nerve",
  "median-nerve", "ulnar-nerve", "radial-nerve", "axillary-nerve",
];

const STANDING = { support: "feet" };
const SQUAT = {
  neck: 0, spine: 0,
  shoulderL: 125, elbowL: 5, wristL: 0,
  shoulderR: 125, elbowR: 5, wristR: 0,
  hipL: 110, kneeL: 95, ankleL: 20,
  hipR: 110, kneeR: 95, ankleR: 20,
  rootAngle: 35, support: "feet",
};

/** figure.cjs solve() as pose.json carries it: millimetres, x forward, z up, plus crown. */
function jointsFrom(pose) {
  const solved = Figure.solve(pose, HEIGHT_MM);
  const joints = {};
  for (const [name, point] of Object.entries(solved.joints)) joints[name] = { x: point.x, z: -point.y };
  const chin = joints.chin;
  const head = joints.head;
  joints.crown = { x: chin.x + 2 * (head.x - chin.x), z: chin.z + 2 * (head.z - chin.z) };
  return joints;
}

const toSvg = (joint) => ({ x: joint.x * SCALE, y: -joint.z * SCALE });

/** The box every solved joint falls in, in SVG units. */
function figureBox(joints) {
  let box = null;
  for (const joint of Object.values(joints)) {
    const point = toSvg(joint);
    box = box
      ? {
        minX: Math.min(box.minX, point.x),
        minY: Math.min(box.minY, point.y),
        maxX: Math.max(box.maxX, point.x),
        maxY: Math.max(box.maxY, point.y),
      }
      : { minX: point.x, minY: point.y, maxX: point.x, maxY: point.y };
  }
  return box;
}

/* ── buildNerves ──────────────────────────────────────────────────────────── */

test("buildNerves: exactly the vocabulary's eight nerves, finite points inside the figure's frame", () => {
  const joints = jointsFrom(SQUAT);
  const nerves = buildNerves(joints, HEIGHT_MM);

  assert.deepEqual(nerves.map((nerve) => nerve.id), NERVE_IDS, "every nerve id, in vocabulary order");
  assert.equal(new Set(nerves.map((nerve) => nerve.id)).size, 8);

  const records = new Map(vocab.map((record) => [record.id, record]));
  const box = figureBox(joints);
  for (const nerve of nerves) {
    const record = records.get(nerve.id);
    assert.ok(record, nerve.id + " is a vocabulary id");
    assert.equal(record.layer, "nerve", nerve.id + " is layer nerve");
    assert.ok(nerve.points.length >= 3, nerve.id + " is a strand of at least three points");
    for (const point of nerve.points) {
      assert.equal(point.length, 2, nerve.id + " points are [x, y] pairs");
      assert.ok(Number.isFinite(point[0]) && Number.isFinite(point[1]), nerve.id + " has a finite point");
      assert.ok(point[0] >= box.minX - 10 && point[0] <= box.maxX + 10,
        nerve.id + " x stays near the figure: " + point[0]);
      assert.ok(point[1] >= box.minY - 10 && point[1] <= box.maxY + 10,
        nerve.id + " y stays near the figure: " + point[1]);
    }
  }
});

test("buildNerves: the sciatic strand runs behind the femoral one through the thigh", () => {
  const joints = jointsFrom(STANDING);
  const nerves = buildNerves(joints, HEIGHT_MM);
  const pointsOf = (id) => nerves.find((nerve) => nerve.id === id).points;
  const sciatic = pointsOf("sciatic-nerve");
  const femoral = pointsOf("femoral-nerve");

  /* Both strands have a waypoint halfway down the thigh, so those two face each other. */
  assert.ok(sciatic[1][0] < femoral[1][0] - 1,
    "the sciatic is posterior of the femoral at mid-thigh: " + sciatic[1][0] + " vs " + femoral[1][0]);
  assert.ok(Math.abs(sciatic[1][1] - femoral[1][1]) < 3, "and they sit at about the same height");

  const thighMidX = (toSvg(joints.hip).x + toSvg(joints.kneeL).x) / 2;
  assert.ok(sciatic[1][0] < thighMidX, "posterior is the smaller x for a limb hanging straight down");
  assert.ok(femoral[1][0] > thighMidX, "anterior is the larger x");
});

test("buildNerves: a missing joint throws an Error that names it", () => {
  const joints = jointsFrom(SQUAT);

  const withoutKnee = { ...joints };
  delete withoutKnee.kneeL;
  assert.throws(() => buildNerves(withoutKnee, HEIGHT_MM), /kneeL/);

  const withoutHand = { ...joints };
  delete withoutHand.handL;
  assert.throws(() => buildNerves(withoutHand, HEIGHT_MM), /handL/);

  const withoutShoulder = { ...joints };
  delete withoutShoulder.shoulder;
  assert.throws(() => buildNerves(withoutShoulder, HEIGHT_MM), /"shoulder"/);

  assert.throws(() => buildNerves(joints, 0), /heightMm/);
  assert.throws(() => buildNerves(null, HEIGHT_MM), /"hip"/);
});

/* ── stickFigureSvgBody ───────────────────────────────────────────────────── */

test("stickFigureSvgBody: one head circle, the poseSvg segments and a ground line", () => {
  const joints = jointsFrom(SQUAT);
  const body = stickFigureSvgBody(joints, HEIGHT_MM);

  assert.equal((body.match(/<circle /g) || []).length, 1, "one head circle");
  /* 9 near-side lines + 6 far-side lines + the ground line. */
  assert.equal((body.match(/<line /g) || []).length, 16);
  assert.ok(body.includes('stroke="#2b2f3a" stroke-width="1.2"'), "the near limb is dark");
  assert.ok(body.includes('stroke="#b6bac7" stroke-width="0.9"'), "the far limb is light");
  assert.ok(body.startsWith('<g fill="none" stroke="#b6bac7" stroke-width="0.3">'),
    "a thin ground line comes first");
  assert.ok(body.includes('stroke-linecap="round"'), "round caps, as poseSvg draws them");
  assert.ok(!body.includes("<svg"), "bare markup, no outer svg");

  const circle = /<circle cx="(-?[\d.]+)" cy="(-?[\d.]+)" r="(-?[\d.]+)"\/>/.exec(body);
  assert.ok(circle, "the head is a circle");
  const [cx, cy, radius] = circle.slice(1).map(Number);
  assert.ok(Math.abs(cx - toSvg(joints.head).x) < 0.01, "centred on the head joint");
  assert.ok(Math.abs(cy - toSvg(joints.head).y) < 0.01);
  const expected = Math.hypot(
    toSvg(joints.crown).x - toSvg(joints.chin).x,
    toSvg(joints.crown).y - toSvg(joints.chin).y,
  ) / 2;
  assert.ok(Math.abs(radius - expected) < 0.01, "radius is half the chin-crown distance: " + radius);

  const nearOnly = stickFigureSvgBody(joints, HEIGHT_MM, { far: false });
  assert.equal((nearOnly.match(/<line /g) || []).length, 10, "the ground plus the nine near-side lines");
  assert.ok(!nearOnly.includes('stroke="#b6bac7" stroke-width="0.9"'), "no far limb");
  assert.equal((nearOnly.match(/<circle /g) || []).length, 1);

  assert.throws(() => stickFigureSvgBody({ hip: { x: 0, z: 0 } }, HEIGHT_MM), /"mid"/);
  assert.throws(() => stickFigureSvgBody(joints, -1), /heightMm/);
});

/* ── buildSheet, innerSvg, viewBoxOf ─────────────────────────────────────── */

const CELL = { body: '<line x1="0" y1="0" x2="1" y2="1"/>', viewBox: "-5 -105 10 110" };
const SHEET_COLUMNS = [
  { label: "first", cells: [CELL, { body: '<circle cx="0" cy="0" r="2"/>', viewBox: "-5 -105 10 110" }] },
  { label: "second <&", cells: [CELL, { body: "", viewBox: "-5 -105 10 110" }] },
];

test("buildSheet: one root svg, one nested svg per cell, and every label escaped", () => {
  const sheet = buildSheet({
    title: "Sheet <&>",
    rows: ["p0", "p1 <&"],
    columns: SHEET_COLUMNS,
    cellW: 60,
    cellH: 110,
  });

  assert.ok(sheet.startsWith('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 142 240"'),
    "one standalone svg of the laid-out grid: " + sheet.slice(0, 80));
  assert.equal((sheet.match(/<svg\b/g) || []).length, 5, "the root plus one per cell");
  assert.equal((sheet.match(/<\/svg>/g) || []).length, 5);
  assert.equal((sheet.match(/viewBox="-5 -105 10 110"/g) || []).length, 4, "every cell shares one frame");
  assert.equal((sheet.match(/<rect /g) || []).length, 5, "a white sheet and a grid line per cell");

  assert.ok(sheet.includes("Sheet &lt;&amp;&gt;"), "the title is escaped");
  assert.ok(sheet.includes(">p1 &lt;&amp;</text>"), "a row label is escaped");
  assert.ok(sheet.includes(">second &lt;&amp;</text>"), "a column label is escaped");
  assert.ok(!sheet.includes("p1 <&"), "the raw label never reaches the markup");
  assert.ok(!sheet.includes("Sheet <&>"));

  assert.ok(sheet.includes(CELL.body), "cell markup is written as markup");
  assert.ok(sheet.includes('<svg x="18" y="16" width="60" height="110" viewBox="-5 -105 10 110">'),
    "the first cell sits inside the left margin");

  assert.throws(() => buildSheet({ rows: [], columns: SHEET_COLUMNS }), /rows/);
  assert.throws(() => buildSheet({ rows: ["a"], columns: [] }), /columns/);
  assert.throws(() => buildSheet({ rows: ["a"], columns: SHEET_COLUMNS, cellW: 0 }), /cellW/);
  assert.throws(() => buildSheet({ rows: ["a"], columns: SHEET_COLUMNS, notes: "one note" }), /notes/);
});

test("buildSheet: a notes strip is drawn small under the grid, numbered and escaped", () => {
  const rows = ["p0"];
  const bare = buildSheet({ rows, columns: SHEET_COLUMNS, cellW: 60, cellH: 110 });
  const noted = buildSheet({
    rows,
    columns: SHEET_COLUMNS,
    cellW: 60,
    cellH: 110,
    notes: ["Bones are rigid & scaled.", "A long second note that has to wrap onto more than one line " +
      "because it keeps going well past the width of a two column sheet, which is 142 units wide."],
  });

  const [bareX, bareY, bareW, bareH] = viewBoxOf(bare).split(" ").map(Number);
  const [noteX, noteY, noteW, noteH] = viewBoxOf(noted).split(" ").map(Number);
  assert.equal(noteW, bareW, "the notes do not widen the sheet");
  assert.ok(noteH > bareH, "they make it taller: " + bareH + " -> " + noteH);
  assert.ok(Math.abs(noteX - bareX) < 1e-9 && Math.abs(noteY - bareY) < 1e-9);

  assert.ok(noted.includes("Bones are rigid &amp; scaled."), "a note is escaped like any other text");
  assert.ok(!noted.includes("Bones are rigid & scaled."), "the raw ampersand never reaches the markup");
  assert.match(noted, /<text [^>]*>1\. Bones are rigid/, "notes are numbered");
  assert.match(noted, /<text [^>]*>2\. A long second note/, "and the second follows");
  assert.ok(noted.includes('font-size="2.8"'), "the strip is set in small type");
  assert.ok(noted.includes("which is 142 units wide."), "the wrapped tail is there too");

  /* The strip sits below the last row of cells, not over them. */
  const lastCellTop = 16 + 110 * rows.length;
  const noteYs = [...noted.matchAll(/<text x="18" y="([\d.]+)">[12]\./g)].map((match) => Number(match[1]));
  assert.ok(noteYs.length >= 2);
  for (const y of noteYs) assert.ok(y > lastCellTop, "note baseline " + y + " is under the grid;");
  assert.ok(noteYs[1] > noteYs[0], "and one note follows the other down the page");

  assert.ok(!bare.includes("Bones are rigid"), "no notes, no strip");
  assert.equal(viewBoxOf(buildSheet({ rows, columns: SHEET_COLUMNS, notes: ["  ", 7, null] })), viewBoxOf(bare),
    "blank and non-string notes leave no strip");
});

test("buildSheet: a line under the title is small, escaped, and pushes the grid down", () => {
  const rows = ["p0"];
  const bare = buildSheet({ title: "T", rows, columns: SHEET_COLUMNS });
  const lined = buildSheet({ title: "T", subtitle: "A <body> line.", rows, columns: SHEET_COLUMNS });

  const [, , bareW, bareH] = viewBoxOf(bare).split(" ").map(Number);
  const [, , linedW, linedH] = viewBoxOf(lined).split(" ").map(Number);
  assert.equal(linedW, bareW, "the line does not widen the sheet");
  assert.ok(linedH > bareH, "it makes the sheet taller: " + bareH + " -> " + linedH);
  assert.ok(lined.includes("A &lt;body&gt; line."), "the line is escaped like any other text");
  assert.ok(!lined.includes("A <body> line."), "the raw text never reaches the markup");
  assert.ok(lined.indexOf(">T</text>") < lined.indexOf("A &lt;body&gt; line."), "it comes under the title");
  assert.ok(lined.indexOf("A &lt;body&gt; line.") < lined.indexOf(">p0</text>"), "and above the grid");

  /* The cells of the bare sheet start at the top margin; the lined sheet's move down. */
  assert.ok(bare.includes('<svg x="18" y="16" width="60" height="110"'));
  assert.ok(!lined.includes('<svg x="18" y="16" width="60" height="110"'));

  for (const blank of ["", "   ", 7, null]) {
    assert.equal(viewBoxOf(buildSheet({ title: "T", subtitle: blank, rows, columns: SHEET_COLUMNS })),
      viewBoxOf(bare), "a missing or blank line leaves the sheet as it was");
  }
});

test("innerSvg and viewBoxOf read back what a written SVG holds", () => {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="-8 -112 61 120">\n'
    + '<g id="skeleton"><path id="femur" d="M 0 0 l 1 1 z"/></g>\n</svg>\n';
  assert.equal(viewBoxOf(svg), "-8 -112 61 120");
  assert.equal(innerSvg(svg), '<g id="skeleton"><path id="femur" d="M 0 0 l 1 1 z"/></g>');
  assert.throws(() => innerSvg("no markup at all"), /root <svg>/);
  assert.throws(() => innerSvg('<svg viewBox="0 0 1 1"><g>'), /never closed/);
  assert.throws(() => viewBoxOf("<svg></svg>"), /viewBox/);

  const sheet = buildSheet({ title: "T", rows: ["p0"], columns: SHEET_COLUMNS });
  assert.match(viewBoxOf(sheet), /^0 0 [\d.]+ [\d.]+$/);
  assert.ok(innerSvg(sheet).startsWith("<rect "), "the sheet's children start with its background");
});

/* ── the sheet's own pieces, composed ────────────────────────────────────── */

/** A box mesh as the posing step writes it, in the millimetre side-view frame. */
function boxObj({ x0, x1, y0, y1, z0, z1, name = "mid" }) {
  const corners = [
    [x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0],
    [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1],
  ];
  const faces = [[1, 2, 3, 4], [5, 8, 7, 6], [1, 5, 6, 2], [2, 6, 7, 3], [3, 7, 8, 4], [4, 8, 5, 1]];
  return ["o " + name, ...corners.map((corner) => "v " + corner.join(" ")),
    ...faces.map((face) => "f " + face.join(" "))].join("\n") + "\n";
}

test("a sheet of a layered drawing, the same drawing skeleton only, and the stick figure over it", () => {
  const dir = mkdtempSync(join(tmpdir(), "ramble-anatomy-stack-"));
  try {
    writeFileSync(join(dir, "skin.obj"), boxObj({ x0: -100, x1: 100, y0: -100, y1: -60, z0: 0, z1: HEIGHT_MM }));
    writeFileSync(join(dir, "femur.obj"), boxObj({ x0: -20, x1: 20, y0: -40, y1: -20, z0: 400, z1: 850, name: "right" }));
    const meshes = loadPosedDir(dir);
    const joints = jointsFrom(SQUAT);

    const all = buildLayeredSvg({
      vocab, heightMm: HEIGHT_MM, meshes, nerves: buildNerves(joints, HEIGHT_MM), credit: "A credit",
    });
    const bones = buildLayeredSvg({
      vocab, heightMm: HEIGHT_MM, meshes, layers: ["skeleton"],
    });
    assert.ok(all.report.ids.some((entry) => entry.id === "sciatic-nerve" && entry.layer === "nerves"),
      "the drawing carries the nerves");
    assert.deepEqual(bones.report.ids.map((entry) => entry.layer), ["skeleton"], "the skeleton drawing is bones only");

    const viewBox = viewBoxOf(all.svg);
    const stick = stickFigureSvgBody(joints, HEIGHT_MM);
    const sheet = buildSheet({
      title: "stack",
      rows: ["p0"],
      columns: [
        { label: "stick figure", cells: [{ body: stick, viewBox }] },
        { label: "anatomy (native proportions)", cells: [{ body: innerSvg(all.svg), viewBox }] },
        { label: "skeleton only", cells: [{ body: innerSvg(bones.svg), viewBox }] },
        {
          label: "overlay",
          cells: [{ body: innerSvg(all.svg) + '\n<g opacity="0.5">' + stick + "</g>", viewBox }],
        },
      ],
    });

    assert.equal((sheet.match(/<svg\b/g) || []).length, 5, "the sheet plus four cells");
    assert.equal((sheet.match(new RegExp('viewBox="' + viewBox + '"', "g")) || []).length, 4,
      "every cell takes the drawing's frame, so they share one scale");
    assert.equal((sheet.match(/<path id="femur--right"/g) || []).length, 3,
      "the femur is in the armature and the overlay, not in the string of the labels");
    assert.equal((sheet.match(/<circle /g) || []).length, 2, "one head in the stick figure, one in the overlay");
    assert.ok(sheet.includes('<g opacity="0.5">'), "the overlay is half transparent");
    assert.ok(sheet.includes("<metadata>A credit</metadata>"), "the credit rides along in the nested drawing");
    assert.match(viewBoxOf(sheet), /^0 0 [\d.]+ [\d.]+$/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ── planRun / assertWindow ──────────────────────────────────────────────── */

const SAMPLE_DIR = resolve(mkdtempSync(join(tmpdir(), "ramble-anatomy-sheet-")));
writeFileSync(join(SAMPLE_DIR, "fake.json"), JSON.stringify({
  id: "fake", kind: "exercise", title: "Fake <two>", poses: [{ support: "feet" }, { support: "feet" }],
}));
writeFileSync(join(SAMPLE_DIR, "single.json"), JSON.stringify({
  id: "single", kind: "pose", title: "Single", pose: { support: "feet" },
}));
const OUT_DIR = join(SAMPLE_DIR, "out");
const CACHE_DIR = join(SAMPLE_DIR, "cache");
const CALL = { entry: "fake", cache: CACHE_DIR, out: OUT_DIR, libraryDir: SAMPLE_DIR };

test("planRun: landmarks, pose writes and runs, then the drawings, the sheet and the report", () => {
  const steps = planRun(CALL);
  assert.ok(Array.isArray(steps) && steps.length > 0);

  assert.equal(steps[0].kind, "landmarks", "the landmarks come first");
  assert.deepEqual(steps[0].argv.slice(0, 2), ["python3", "-I"]);
  assert.ok(steps[0].argv[2].endsWith(join("scripts", "ramble-anatomy", "pose", "landmarks.py")));
  assert.deepEqual(steps[0].argv.slice(3), ["--cache", CACHE_DIR, "--out", join(OUT_DIR, "landmarks.json")]);

  assert.equal(steps[1].what, "cross-check");
  assert.equal(steps[1].path, join(OUT_DIR, "cross-check.txt"));

  const vocabAt = steps.findIndex((step) => step.what === "vocab-merged");
  assert.equal(vocabAt, 2, "the merged vocabulary is written before any posing run");
  assert.equal(steps[vocabAt].path, join(OUT_DIR, "work", "vocab-merged.json"));

  const poseWrites = steps.map((step, index) => (step.what === "pose-input" ? index : -1)).filter((index) => index >= 0);
  const poseRuns = steps.map((step, index) => (step.kind === "pose" ? index : -1)).filter((index) => index >= 0);
  assert.equal(poseWrites.length, 4, "two key positions: the figure's pose.json and the native one");
  assert.equal(poseRuns.length, 2, "only the body's own proportions are posed");
  assert.deepEqual(poseWrites.map((index) => steps[index].path), [
    join(OUT_DIR, "work", "fake-p0-figure", "pose.json"),
    join(OUT_DIR, "work", "fake-p0-native", "pose.json"),
    join(OUT_DIR, "work", "fake-p1-figure", "pose.json"),
    join(OUT_DIR, "work", "fake-p1-native", "pose.json"),
  ], "key positions outer, the figure's write then the native one");
  assert.deepEqual(poseRuns.map((index) => steps[index].variant), ["native", "native"],
    "the figure variant is never posed");
  for (const run of poseRuns.map((index) => index)) {
    const write = steps[run - 1];
    assert.equal(write.what, "pose-input", "each posing run follows the pose.json it reads");
    assert.equal(write.variant, steps[run].variant);
    assert.equal(write.position, steps[run].position);
    assert.ok(run > vocabAt, "and comes after the landmarks, the cross-check and the merged vocabulary");
  }
  const figureWrites = poseWrites.map((index) => steps[index]).filter((step) => step.variant === "figure");
  assert.equal(figureWrites.length, 2, "one figure pose.json per key position");
  for (const write of figureWrites) {
    const at = steps.indexOf(write);
    assert.notEqual(steps[at + 1].kind, "pose", "a figure pose.json write has no posing step after it");
  }

  for (const step of steps.filter((entry) => entry.kind === "pose")) {
    assert.deepEqual(step.argv.slice(0, 6), ["taskset", "-c", "12-31", "nice", "-n", "10"],
      "every posing run is bounded: " + step.argv.slice(0, 6).join(" "));
    assert.equal(step.argv[6], "/opt/blender/blender", "the default Blender");
    assert.deepEqual(step.argv.slice(7, 10), ["-b", "--factory-startup", "--python"]);
    assert.ok(step.argv[10].endsWith(join("scripts", "ramble-anatomy", "pose", "bpy_pose.py")));
    assert.equal(step.argv[11], "--");
    assert.equal(step.argv[12], "--cache");
    for (const flag of ["--landmarks", "--rig", "--vocab", "--pose", "--out", "--engine"]) {
      assert.ok(step.argv.includes(flag), "the run names " + flag);
    }
    assert.equal(step.argv[step.argv.indexOf("--engine") + 1], "blender");
    assert.equal(step.argv[step.argv.indexOf("--vocab") + 1], join(OUT_DIR, "work", "vocab-merged.json"),
      "the posing step reads the merged vocabulary, not the shipped file");
    assert.equal(step.argv[step.argv.indexOf("--out") + 1],
      join(OUT_DIR, "work", "fake-p" + step.position + "-" + step.variant));
    assert.equal(step.entry, "fake", "every step of an entry names it");
  }

  const firstDrawing = steps.findIndex((step) => step.what === "anatomy-svg");
  assert.ok(firstDrawing > Math.max(...poseRuns), "the drawings come after every posed mesh");
  assert.deepEqual(
    steps.filter((step) => step.kind === "write" && step.what.endsWith("-svg")).map((step) => step.path),
    [
      join(OUT_DIR, "fake-p0-native.svg"),
      join(OUT_DIR, "fake-p0-native-skeleton.svg"),
      join(OUT_DIR, "fake-p1-native.svg"),
      join(OUT_DIR, "fake-p1-native-skeleton.svg"),
    ],
    "one layered drawing and its skeleton twin per key position, native only",
  );

  const previews = steps.filter((step) => step.kind === "preview");
  assert.equal(previews.length, 5, "four drawings and the sheet");
  for (const preview of previews) {
    assert.equal(preview.argv[0], "rsvg-convert");
    assert.equal(preview.argv[1], "-b");
    assert.equal(preview.argv[2], "white");
  }
  assert.deepEqual(previews[0].argv.slice(3, 5), ["-h", "1400"]);
  assert.deepEqual(previews[4].argv.slice(3, 5), ["-w", "2600"], "the sheet is the wide one");

  const sheetAt = steps.findIndex((step) => step.what === "sheet");
  assert.ok(sheetAt > firstDrawing);
  assert.equal(steps[sheetAt].path, join(OUT_DIR, "fake-sheet.svg"));
  assert.ok(previews[4].argv.includes(join(OUT_DIR, "fake-sheet.svg")));
  assert.equal(steps[steps.length - 1].what, "report");
  assert.equal(steps[steps.length - 1].path, join(OUT_DIR, "report.json"));

  for (const step of steps.filter((entry) => entry.kind === "write")) {
    assert.ok(step.path.startsWith(sep) || /^[A-Za-z]:/.test(step.path), "a plan names absolute paths: " + step.path);
  }
});

test("planRun: --skip-landmarks drops the landmark step, --variants picks the columns", () => {
  const steps = planRun({ ...CALL, skipLandmarks: true });
  assert.equal(steps.some((step) => step.kind === "landmarks"), false, "no landmark step");
  assert.equal(steps[0].what, "cross-check", "the cross-check moves to the front");

  /* An old caller that still asks for the figure variant gets the native
   * drawings: the figure is only a pose.json write. */
  const figureOnly = planRun({ ...CALL, variants: "figure" });
  assert.equal(figureOnly.filter((step) => step.kind === "pose").length, 2, "two key positions, one variant");
  assert.equal(figureOnly.filter((step) => step.kind === "pose" && step.variant === "figure").length, 0,
    "no pose step for the figure variant");
  assert.ok(figureOnly.some((step) => (step.path || "").includes("-native.svg")),
    "and the body's own proportions are still drawn");

  assert.throws(() => planRun({ ...CALL, variants: "figure,mirror" }), /mirror/);
  assert.throws(() => planRun({ ...CALL, cores: "all" }), /--cores/);
  assert.throws(() => planRun({ ...CALL, entry: "no-such-entry" }), /no-such-entry/);
  assert.throws(() => planRun({ entry: "fake", out: OUT_DIR, libraryDir: SAMPLE_DIR }), /--cache/);
});

test("planRun: the numpy engine runs bpy_pose.py under python3, still bounded", () => {
  const steps = planRun({ ...CALL, engine: "numpy", cores: "4,8-11" });
  const run = steps.find((step) => step.kind === "pose");
  assert.deepEqual(run.argv.slice(0, 6), ["taskset", "-c", "4,8-11", "nice", "-n", "10"]);
  assert.equal(run.argv[6], "python3");
  assert.equal(run.argv[7], "-I");
  assert.ok(run.argv[8].endsWith(join("scripts", "ramble-anatomy", "pose", "bpy_pose.py")));
  assert.equal(run.argv[run.argv.indexOf("--engine") + 1], "numpy");
  assert.throws(() => planRun({ ...CALL, engine: "pybullet" }), /pybullet/);
});

test("planRun: an entry with a single pose has one key position", () => {
  const steps = planRun({ ...CALL, entry: "single" });
  const writes = steps.filter((step) => step.what === "pose-input");
  assert.equal(writes.length, 2, "one key position: the figure's pose.json and the native one");
  for (const write of writes) {
    assert.match(write.path, /single-p0-(figure|native)[\\/]pose\.json$/);
  }
  assert.equal(steps.filter((step) => step.kind === "pose").length, 1, "only the native variant is posed");
  assert.equal(steps.some((step) => (step.path || "").includes("-p1-")), false, "no second key position");
});

test("planRun: two entries give one sheet and one report each, entry by entry", () => {
  const steps = planRun({ ...CALL, entry: ["fake", "single"] });
  const orders = [];
  for (const step of steps) if (step.entry && !orders.includes(step.entry)) orders.push(step.entry);
  assert.deepEqual(orders, ["fake", "single"], "one entry is finished before the next starts");

  assert.equal(steps.filter((step) => step.kind === "landmarks").length, 1, "the landmarks are the same body for both");
  assert.equal(steps.filter((step) => step.what === "vocab-merged").length, 1, "and so is the vocabulary");

  assert.deepEqual(steps.filter((step) => step.what === "pose-input").map((step) => step.path), [
    join(OUT_DIR, "work", "fake-p0-figure", "pose.json"),
    join(OUT_DIR, "work", "fake-p0-native", "pose.json"),
    join(OUT_DIR, "work", "fake-p1-figure", "pose.json"),
    join(OUT_DIR, "work", "fake-p1-native", "pose.json"),
    join(OUT_DIR, "work", "single-p0-figure", "pose.json"),
    join(OUT_DIR, "work", "single-p0-native", "pose.json"),
  ], "every entry has its own work directory");
  const sheets = steps.filter((step) => step.what === "sheet").map((step) => step.path);
  assert.deepEqual(sheets, [join(OUT_DIR, "fake-sheet.svg"), join(OUT_DIR, "single-sheet.svg")]);
  const reports = steps.filter((step) => step.what === "report").map((step) => step.path);
  assert.deepEqual(reports, [join(OUT_DIR, "fake-report.json"), join(OUT_DIR, "single-report.json")],
    "several entries cannot share one report.json");

  /* The report of an entry comes after that entry's own sheet, and each entry's
   * drawings come after its own posing runs. */
  for (const entry of ["fake", "single"]) {
    const mine = steps.filter((step) => step.entry === entry);
    const lastPose = mine.map((step) => (step.kind === "pose" ? step : null)).filter(Boolean).pop();
    const firstDrawing = mine.find((step) => step.what === "anatomy-svg");
    assert.ok(steps.indexOf(firstDrawing) > steps.indexOf(lastPose), entry + ": drawings after its poses");
    const sheetAt = steps.indexOf(mine.find((step) => step.what === "sheet"));
    const reportAt = steps.indexOf(mine.find((step) => step.what === "report"));
    assert.ok(sheetAt < reportAt, entry + ": the report is written last");
  }

  assert.deepEqual(planRun({ ...CALL, entry: "fake,single" }).filter((step) => step.what === "report").map((s) => s.path),
    reports, "a comma separated list means the same as a repeated flag");
  assert.equal(planRun({ ...CALL, entry: ["fake", "fake"] }).filter((step) => step.what === "report").length, 1,
    "the same entry twice is one entry");
});

test("planRun: --head-closeup adds a cropped head sheet and its wide preview", () => {
  const plain = planRun(CALL);
  assert.equal(plain.some((step) => (step.path || "").includes("-head")), false, "no head sheet by default");

  const steps = planRun({ ...CALL, headCloseup: true });
  const headSheet = steps.find((step) => step.what === "head-sheet");
  assert.ok(headSheet, "the head sheet is written");
  assert.equal(headSheet.path, join(OUT_DIR, "fake-head.svg"));
  assert.equal(headSheet.entry, "fake");

  const headPreview = steps.find((step) => step.kind === "preview" && step.argv.includes(join(OUT_DIR, "fake-head.svg")));
  assert.ok(headPreview, "and rendered to a PNG");
  assert.deepEqual(headPreview.argv.slice(3, 5), ["-w", "1600"], "at a large width");
  assert.equal(headPreview.argv[5], join(OUT_DIR, "fake-head.svg"));
  assert.equal(headPreview.argv[7], join(OUT_DIR, "fake-head.png"));

  /* The close-up draws both key positions, so both native drawings and their
   * skeleton twins have to be written before it. */
  const headAt = steps.indexOf(headSheet);
  for (const position of [0, 1]) {
    for (const suffix of ["-native.svg", "-native-skeleton.svg"]) {
      const svgAt = steps.findIndex((step) => step.kind === "write" && step.path.endsWith("fake-p" + position + suffix));
      assert.ok(svgAt >= 0 && svgAt < headAt, "the close-up comes after fake-p" + position + suffix);
    }
  }
  assert.ok(headAt < steps.findIndex((step) => step.what === "sheet"), "and before the whole-figure sheet");

  assert.equal(steps.filter((step) => step.what === "head-sheet").length, 1, "one close-up file");
  /* It needs no figure variant any more. */
  assert.ok(planRun({ ...CALL, headCloseup: true, variants: "native" }).some((step) => step.what === "head-sheet"));
});

test("headViewBox: the head joint plus and minus 0.9 of the crown-chin span, in SVG units", () => {
  const joints = jointsFrom(SQUAT);
  const pose = { heightMm: HEIGHT_MM, joints };
  const box = headViewBox(pose).split(" ").map(Number);
  const head = toSvg(joints.head);
  const crown = toSvg(joints.crown);
  const chin = toSvg(joints.chin);
  const reach = 0.9 * Math.hypot(crown.x - chin.x, crown.y - chin.y);

  assert.equal(box.length, 4);
  assert.ok(Math.abs(box[2] - reach * 2) < 0.01, "a square window of twice the reach: " + box);
  assert.ok(Math.abs(box[3] - box[2]) < 1e-9);
  assert.ok(Math.abs(box[0] + box[2] / 2 - head.x) < 0.01, "centred on the head joint horizontally");
  assert.ok(Math.abs(box[1] + box[3] / 2 - head.y) < 0.01, "and vertically");
  assert.ok(box[1] + box[3] > chin.y, "the window reaches below the chin");
  assert.ok(box[1] < crown.y, "and above the crown");

  const wider = headViewBox({ heightMm: HEIGHT_MM * 2, joints }).split(" ").map(Number);
  assert.ok(wider[2] < box[2], "on a taller body the same head takes less of the drawing frame");
});

test("headSheetTitle: the close-up title is the entry title and \"head\", inside the sheet's width", () => {
  assert.equal(headSheetTitle("body-squat", "Bodyweight squat"), "Bodyweight squat: head");
  assert.equal(headSheetTitle("body-squat", null), "body-squat: head", "no title falls back to the entry id");
  assert.equal(headSheetTitle("body-squat", "  "), "body-squat: head", "a blank title falls back too");
  assert.ok(!headSheetTitle("body-squat", "Bodyweight squat").includes("position"),
    "the key position lives in the row label, not in the title");

  /* The close-up is two columns of 70 units, so buildSheet lays it out
   * 18 + 4 + 2 * 70 = 162 units wide and sets the title at x = 18, size 6.5.
   * The character width below is a deliberately generous estimate. */
  const sheetWidth = 18 + 4 + 2 * 70;
  const marginLeft = 18;
  const titleSize = 6.5;
  const charWidth = titleSize * 0.6;
  const available = sheetWidth - marginLeft;

  for (const [name, title] of [
    ["body-squat", "Bodyweight squat"],
    ["body-side-leg-lift", "Side leg lift at the wall"],
  ]) {
    const text = headSheetTitle(name, title);
    assert.ok(text.length * charWidth <= available,
      text + " is " + Math.round(text.length * charWidth) + " units of " + available);
  }

  /* The title this replaced ran past the right edge of the same sheet. */
  const before = "body-squat: Bodyweight squat — head, position 0";
  assert.ok(before.length * charWidth > available,
    "the old title did not fit: " + Math.round(before.length * charWidth) + " of " + available);
});

test("the outline: the sample renderer hands the writer a lattice and a tolerance, both in millimetres", () => {
  assert.equal(OUTLINE_TOLERANCE_MM, 0.1, "the simplification tolerance the drawings are built with");
  assert.equal(OUTLINE_LATTICE_MM, 0.01, "and the lattice their vertices are snapped to");
  const { report } = buildLayeredSvg({
    vocab, heightMm: HEIGHT_MM, meshes: {}, toleranceMm: OUTLINE_TOLERANCE_MM, latticeMm: OUTLINE_LATTICE_MM,
  });
  assert.equal(report.outline.method, "polygon union of the projected triangles");
  assert.equal(report.outline.latticeMm, OUTLINE_LATTICE_MM);
  assert.equal(report.outline.toleranceMm, OUTLINE_TOLERANCE_MM);
  assert.equal(report.outline.latticeUnits, toleranceUnits(OUTLINE_LATTICE_MM, HEIGHT_MM));
  assert.equal(report.outline.toleranceUnits, toleranceUnits(OUTLINE_TOLERANCE_MM, HEIGHT_MM));
  assert.ok(report.outline.boundMm < 0.11,
    "the bound is the tolerance plus the lattice error, about 0.107 mm on any body: " + report.outline.boundMm);
  assert.ok(!("pixelMm" in report), "no pixel term is reported any more");
  assert.ok(!("boundMm" in report));
  assert.equal(report.budgetBytes, null, "and no byte budget");
});

/* ── the vocabulary, the muscle roles and the notes ─────────────────────── */

test("mergeVocabRecords: the shipped entries first, then the detailed ones, one per id", () => {
  const shipped = [
    { id: "skull", layer: "bone", sideView: true },
    { id: "femur", layer: "bone", sideView: true },
    { id: "skull", layer: "bone", sideView: true, duplicate: true },
  ];
  const detail = [
    { id: "frontal-bone", layer: "bone", sideView: true, replaces: "skull" },
    { id: "femur", layer: "bone", sideView: true, fromDetail: true },
    null,
    { layer: "bone" },
    { id: 7 },
  ];
  const merged = mergeVocabRecords(shipped, detail);
  assert.deepEqual(merged.map((record) => record.id), ["skull", "femur", "frontal-bone"],
    "the shipped entries keep their order and their place, the detail ids follow");
  assert.equal(merged[1].fromDetail, undefined, "the shipped entry wins when both carry an id");
  assert.equal(merged[0].duplicate, undefined, "a repeated id is taken once");
  assert.equal(merged[2].replaces, "skull", "the detail entry keeps its replaces field");

  assert.deepEqual(mergeVocabRecords({ vocab: [{ id: "a" }] }, { vocab: [{ id: "b" }] }).map((r) => r.id), ["a", "b"],
    "a { vocab: [...] } file reads like a bare list");
  assert.deepEqual(mergeVocabRecords([{ id: "a" }], []).map((r) => r.id), ["a"],
    "with no detail file the shipped vocabulary is the vocabulary");
  assert.deepEqual(mergeVocabRecords([], []), []);

  /* A third file follows the same rule: appended, and an id already taken is
   * not repeated. */
  const spine = [
    { id: "vertebra-c1", layer: "bone", sideView: true, replaces: "cervical-spine" },
    { id: "skull", layer: "bone", sideView: true, replaces: "nothing" },
  ];
  assert.deepEqual(mergeVocabRecords(shipped, detail, spine).map((record) => record.id),
    ["skull", "femur", "frontal-bone", "vertebra-c1"],
    "the spine file is appended after the detail file, and its repeated id is dropped");
  assert.deepEqual(mergeVocabRecords(shipped, detail, spine).find((record) => record.id === "vertebra-c1").replaces,
    "cervical-spine", "a spine entry keeps the merged id it retires");
});

test("muscleRolesOf: the union of every anatomy block, and working beats lengthening", () => {
  const roles = muscleRolesOf({
    anatomy: [
      { at: 0, working: ["quadriceps", "glutes"], lengthening: ["hip-flexors"] },
      { at: 1, working: ["side-hip"], lengthening: ["glutes", "hamstrings", 7, null] },
      { at: 2, working: null, lengthening: ["calf"] },
      { not: "a block" },
      null,
    ],
  });
  assert.deepEqual(roles, {
    quadriceps: "working",
    glutes: "working",
    "hip-flexors": "lengthening",
    "side-hip": "working",
    hamstrings: "lengthening",
    calf: "lengthening",
  }, "every id of every block, working first where a muscle is in both");

  assert.deepEqual(muscleRolesOf({}), {}, "an entry with no anatomy blocks has no roles");
  assert.deepEqual(muscleRolesOf({ anatomy: "quadriceps" }), {}, "and junk is not read as roles");
});

test("SHEET_NOTES: the ten honest notes every sheet carries", () => {
  assert.equal(SHEET_NOTES.length, 10);
  for (const note of SHEET_NOTES) {
    assert.equal(typeof note, "string");
    assert.ok(note.trim().length > 40, "a note says something: " + note);
    assert.ok(note.endsWith("."), "and is a sentence");
  }
  const text = SHEET_NOTES.join(" ");
  for (const subject of [
    "limb joint", "side plane", "White and Panjabi", "spine angle is 0", "rib rides its own vertebra",
    "pinned rigidly", "linear blend skinning", "polygon union", "reference body", "part by part",
  ]) {
    assert.ok(text.includes(subject), "the list names " + subject);
  }
  for (const gone of ["raster trace", "rigid torso", "The spine and rib cage move as one"]) {
    assert.ok(!text.includes(gone), gone + " is no longer in the notes");
  }
  assert.equal(SHEET_SUBTITLE.includes("stick figure keeps the figure engine's proportions"), true,
    "and one line says which body the stick figure is");
});

test("assertWindow: only a registered CPU window opens the gate", () => {
  assert.throws(() => assertWindow({}), /registered CPU window/);
  assert.throws(() => assertWindow({ RAMBLE_ANATOMY_WINDOW: "" }), /registered CPU window/);
  assert.throws(() => assertWindow({ RAMBLE_ANATOMY_WINDOW: "open" }), /registered CPU window/);
  assert.throws(() => assertWindow(undefined), /registered CPU window/);
  assert.equal(assertWindow({ RAMBLE_ANATOMY_WINDOW: "registered" }), true);
});

/* ── the CLI ─────────────────────────────────────────────────────────────── */

test("the CLI: --dry-run prints the plan and writes nothing, and a closed window refuses to run", () => {
  const dryOut = join(SAMPLE_DIR, "dry-out");
  const printed = execFileSync(process.execPath, [
    RENDER_SAMPLE,
    "--entry", "body-squat", "--cache", CACHE_DIR, "--out", dryOut, "--dry-run",
  ], { encoding: "utf8" });
  assert.match(printed, /landmarks +python3 -I .*landmarks\.py/);
  assert.match(printed, /cross-check\.txt/);
  assert.match(printed, /taskset -c 12-31 nice -n 10 .*bpy_pose\.py/);
  assert.match(printed, /body-squat-p1-native\.svg/);
  assert.match(printed, /body-squat-p1-figure[\\/]pose\.json/);
  assert.match(printed, /body-squat-sheet\.svg/);
  assert.match(printed, /report\.json/);
  assert.equal(existsSync(dryOut), false, "a dry run creates no output directory");

  /* Two entries and the head close-up reach the plan through the real CLI. */
  const many = execFileSync(process.execPath, [
    RENDER_SAMPLE,
    "--entry", "body-squat", "--entry", "body-split-squat",
    "--cache", CACHE_DIR, "--out", dryOut, "--head-closeup", "--dry-run",
  ], { encoding: "utf8" });
  assert.match(many, /vocab-merged\.json/);
  assert.match(many, /body-squat-sheet\.svg/);
  assert.match(many, /body-split-squat-sheet\.svg/);
  assert.match(many, /body-squat-head\.svg/);
  assert.match(many, /body-split-squat-head\.png/);
  assert.match(many, /body-split-squat-report\.json/, "several entries each name their report");
  assert.equal(existsSync(dryOut), false);

  /* A library entry the CLI can find, so it gets as far as the window check. */
  const closedOut = join(SAMPLE_DIR, "closed-out");
  const cleanEnv = { ...process.env };
  delete cleanEnv.RAMBLE_ANATOMY_WINDOW;
  assert.throws(
    () => execFileSync(process.execPath, [
      RENDER_SAMPLE,
      "--entry", "body-squat", "--cache", CACHE_DIR, "--out", closedOut,
    ], { encoding: "utf8", env: cleanEnv, stdio: "pipe" }),
    (err) => {
      assert.match(String(err.stderr), /registered CPU window/);
      return true;
    },
  );
  assert.equal(existsSync(closedOut), false, "nothing runs outside a window");

  assert.throws(
    () => execFileSync(process.execPath, [RENDER_SAMPLE, "--out", closedOut, "--dry-run"],
      { encoding: "utf8", stdio: "pipe" }),
    (err) => {
      assert.match(String(err.stderr), /--entry/);
      return true;
    },
  );
});

/* The scratch library directory goes when the file is done. */
process.on("exit", () => rmSync(SAMPLE_DIR, { recursive: true, force: true }));