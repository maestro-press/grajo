/**
 * Sample render: one or more library entries through the whole anatomy pipeline.
 *
 * Steps, in order: the landmarks of the source body, a cross-check of the
 * figure engine's segment fractions against that body's measurements, the
 * vocabulary the drawings use (the shipped one, merged with the detailed skull
 * entries of vocab-detail.json and the separate vertebrae, ribs and sternum of
 * vocab-spine.json when those files are there), then for every entry: the
 * figure engine's pose.json for each key position (the stick figure and the
 * overlay ride its joints; it is never posed and no mesh is drawn from it), one
 * posed mesh set per key position in the body's own proportions, its layered
 * SVG (all layers and skeleton only) with a PNG preview, an optional head
 * close-up sheet, one comparison sheet with the honest notes under it, and one
 * report.
 *
 * Only the native variant is posed and drawn: its proportions are the source
 * body's own, so nothing is stretched to the figure engine's segment lengths.
 * The posing step runs with `--rigid-lengths`, so every bone keeps its own
 * length and the report carries how far an unscaled bone's tail lands from the
 * figure's joint instead of scaling that away.
 * `--variants` still accepts `figure` for old callers; it selects no mesh work.
 *
 * `--entry` may be repeated or given comma separated. Every entry gets its own
 * drawings, sheet and report; a single entry keeps the plain `report.json`, and
 * with several entries each report is named `<entry>-report.json`.
 *
 * The posing step is the expensive one, so it only ever starts inside a
 * registered CPU window (`RAMBLE_ANATOMY_WINDOW=registered`) and only under
 * `taskset`/`nice`. `--dry-run` prints the plan and touches nothing.
 *
 * Every command runs through spawnSync with an argv array: no shell, no string
 * building. Paths inside the repository are resolved from this file, so the
 * script works from any directory. `--cache` and `--out` are refused when they
 * point inside the repository: a run's meshes, drawings and work files are
 * scratch, and they never belong in the tree.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { gzipSync } from "node:zlib";

import { crossCheck, formatCrossCheck } from "./lib/cross-check.mjs";
import { buildNerves } from "./lib/nerves.mjs";
import { loadPosedDir } from "./lib/obj.mjs";
import { buildPoseInput } from "./lib/pose-input.mjs";
import { buildSheet, innerSvg, stickFigureSvgBody } from "./lib/sheet.mjs";
import { buildLayeredSvg } from "./lib/svg-writer.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "../..");
const POSE_DIR = join(REPO, "scripts", "ramble-anatomy", "pose");
const LANDMARKS_PY = join(POSE_DIR, "landmarks.py");
const BPY_POSE_PY = join(POSE_DIR, "bpy_pose.py");
const RIG_FILE = join(REPO, "scripts", "ramble-anatomy", "rig.json");
const VOCAB_FILE = join(REPO, "bundles", "ramble", "server", "moves", "anatomy", "vocab.json");
/* The separate skull parts and the spine and rib cage opened into their own
 * parts; written by companion steps, each absent on its own. */
const VOCAB_DETAIL_FILE = join(REPO, "scripts", "ramble-anatomy", "vocab-detail.json");
const VOCAB_SPINE_FILE = join(REPO, "scripts", "ramble-anatomy", "vocab-spine.json");
const LIBRARY_DIR = join(REPO, "bundles", "ramble", "server", "moves", "library");

/* What `--variants` accepts, and the only variant that is posed, drawn and
 * reported: the body's own proportions. The figure engine supplies the joints
 * of the stick figure and the overlay, never a stretched mesh. */
const VARIANTS = ["figure", "native"];
const MESH_VARIANTS = ["native"];
const MESH_VARIANT = MESH_VARIANTS[0];
const ENGINES = ["blender", "numpy"];
const WINDOW_ENV = "RAMBLE_ANATOMY_WINDOW";
const WINDOW_VALUE = "registered";
const DEFAULT_CORES = "12-31";
const DEFAULT_BLENDER = "/opt/blender/blender";
/* Preview sizes: the single drawing is tall, the sheet is wide, the head
 * close-up is wide too. Tunable, unverified. */
const PREVIEW_HEIGHT_PX = "1400";
const SHEET_WIDTH_PX = "2600";
const HEAD_PREVIEW_WIDTH_PX = "1600";
/* A fallback frame when no drawing exists to take one from. Tunable, unverified. */
const DEFAULT_SHEET_VIEWBOX = "-10 -112 120 120";
const SHEET_PAD_UNITS = 1;
/* How far past the head joint the close-up reaches, as a share of |crown - chin|. */
const HEAD_VIEW_FACTOR = 0.9;
/* The key positions the head close-up draws, one row each. */
const HEAD_POSITIONS = [0, 1];
/* The outline settings handed to the writer, both in millimetres at true scale:
 * the lattice the projected vertices are snapped to, and the simplification
 * tolerance on top of it. Accuracy comes before size. Tunable, unverified. */
export const OUTLINE_TOLERANCE_MM = 0.1;
export const OUTLINE_LATTICE_MM = 0.01;
const ALL_LAYERS = ["skin", "skeleton", "muscles", "nerves"];
const SKELETON_ONLY = ["skeleton"];

/**
 * The line under the comparison sheet's title: the stick figure is the figure
 * engine's body, not the one the anatomy has.
 */
export const SHEET_SUBTITLE = "The stick figure keeps the figure engine's proportions and will be corrected to match the real body in a later step.";

/**
 * What every sheet says under its grid: what these drawings still get wrong,
 * written out rather than implied. One exported list, so a reader and the
 * report read the same sentences.
 */
export const SHEET_NOTES = [
  "Each limb joint turns about one landmark point (femoral and humeral head are sphere fits; knee, ankle, elbow and wrist are bounding-box centres of the bones); real joint axes move as the joint bends.",
  "All motion is in the side plane: there is no rotation about the long axis and no lateral bend. Both arms and both legs of a pose copy the same side-view joints.",
  "Every vertebra has its own joint, and a spine or neck angle is shared over the joints in proportion to the representative segmental ranges of White and Panjabi (Clinical Biomechanics of the Spine, 2nd ed., 1990). Those are population mid values, not this body's; each vertebra turns about the midpoint of its neighbours' centroids, which the spinous processes bias backwards, not about its true instantaneous centre. The discs are not drawn.",
  "The figure's spine angle is 0 in these exercises, so the thorax and lumbar spine ride the pelvis in their resting curve; the per-vertebra sharing is built and tested but only the neck moves here.",
  "Each rib rides its own vertebra; the sternum, costal cartilage, clavicle and shoulder blade ride T4. Ribs do not move at their joints, and the shoulder blade does not slide on the ribs.",
  "Muscles are pinned rigidly to the bones they touch in BodyParts3D at rest (within 3 mm) and blend between those attachments by position along the muscle; there is no volume preservation, no collision between muscles, and tendons are not modelled, so an attachment the mesh does not touch is inferred from the neighbouring bone.",
  "The skin follows the nearest bone mesh by linear blend skinning: no soft-tissue motion.",
  "Outlines are the exact polygon union of each part's projected triangles (vector, no raster), snapped to a 0.01 mm lattice and simplified to within 0.1 mm; part borders show sutures but folds inside a part are not drawn. Draw order comes from sampled depth overlaps between parts, not from an exact visibility test.",
  "Proportions are one adult reference body's own; only the pose angles come from the figure, so the anatomy's head and shoulders sit where the real skeleton puts them and differ from the stick figure's.",
  "Hands, feet, ribs and the cranial bones are drawn part by part from BodyParts3D; the colours are a calm first guess.",
];

const isRecord = (value) => !!value && typeof value === "object" && !Array.isArray(value);

function fail(message) {
  throw new Error("render-sample: " + message);
}

/**
 * One or more entries from `--entry` (repeated, or comma separated): trimmed,
 * de-duplicated, in the order given.
 */
function entryList(raw) {
  const list = Array.isArray(raw) ? raw : typeof raw === "string" ? [raw] : [];
  const out = [];
  for (const item of list) {
    for (const piece of String(item === undefined || item === null ? "" : item).split(",")) {
      const name = piece.trim();
      if (name === "") continue;
      if (name.includes("/") || name.includes("\\") || name.includes("..")) {
        fail('--entry must be a library entry id, got "' + name + '"');
      }
      if (!out.includes(name)) out.push(name);
    }
  }
  if (out.length === 0) fail("--entry is required");
  return out;
}

/** figure,native (or an array) as a validated, de-duplicated list. */
function variantList(raw) {
  const list = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(",") : VARIANTS;
  const out = [];
  for (const item of list) {
    const name = String(item === undefined || item === null ? "" : item).trim();
    if (name === "") continue;
    if (!VARIANTS.includes(name)) fail('unknown variant "' + name + '" (expected ' + VARIANTS.join(" or ") + ")");
    if (!out.includes(name)) out.push(name);
  }
  if (out.length === 0) fail("no variants to render");
  return out;
}

/**
 * The variants whose meshes are posed and drawn: `--variants` is read and
 * validated as it always was, then narrowed to the body's own proportions.
 * A caller that still asks for `figure` (or for `figure` alone) gets the native
 * drawings; the figure variant is only ever a pose.json write, never a mesh.
 */
function meshVariantList(raw) {
  const requested = variantList(raw);
  const out = requested.filter((name) => MESH_VARIANTS.includes(name));
  return out.length > 0 ? out : MESH_VARIANTS.slice();
}

/** `taskset` core list, kept as the string it is, so `12-31` stays `12-31`. */
function coreList(raw) {
  const value = raw === undefined || raw === null ? DEFAULT_CORES : String(raw).trim();
  if (!/^\d+(-\d+)?(,\d+(-\d+)?)*$/.test(value)) {
    fail('--cores must look like "12-31" or "4,8-11", got "' + value + '"');
  }
  return value;
}

/** Every path and setting the plan needs, from the CLI options. */
function normalizeOptions(opts) {
  const raw = isRecord(opts) ? opts : {};
  const entries = entryList(raw.entry);
  const outDir = assertOutsideRepo(resolve(requiredText(raw.out, "--out")), "--out");
  const engine = raw.engine === undefined || raw.engine === null ? "blender" : String(raw.engine).trim();
  if (!ENGINES.includes(engine)) fail('unknown engine "' + engine + '" (expected ' + ENGINES.join(" or ") + ")");
  const variants = meshVariantList(raw.variants);
  const headCloseup = raw.headCloseup === true;
  return {
    entries,
    cache: assertOutsideRepo(resolve(requiredText(raw.cache, "--cache")), "--cache"),
    outDir,
    libraryDir: raw.libraryDir === undefined ? LIBRARY_DIR : resolve(requiredText(raw.libraryDir, "libraryDir")),
    variants,
    cores: coreList(raw.cores),
    blender: resolve(raw.blender || process.env.BLENDER || DEFAULT_BLENDER),
    engine,
    creditFile: raw.creditFile === undefined || raw.creditFile === null || raw.creditFile === ""
      ? null
      : resolve(String(raw.creditFile)),
    skipLandmarks: raw.skipLandmarks === true,
    headCloseup,
    dryRun: raw.dryRun === true,
    landmarksPath: join(outDir, "landmarks.json"),
    crossCheckPath: join(outDir, "cross-check.txt"),
    mergedVocabPath: join(outDir, "work", "vocab-merged.json"),
  };
}

const workDirOf = (o, entry, position, variant) =>
  join(o.outDir, "work", entry + "-p" + position + "-" + variant);
const posedDirOf = (o, entry, position, variant) => join(workDirOf(o, entry, position, variant), "posed");
const posePathOf = (o, entry, position, variant) => join(workDirOf(o, entry, position, variant), "pose.json");
const svgPathOf = (o, entry, position, variant, skeleton) =>
  join(o.outDir, entry + "-p" + position + "-" + variant + (skeleton ? "-skeleton" : "") + ".svg");
const pngPathOf = (o, entry, position, variant, skeleton) =>
  svgPathOf(o, entry, position, variant, skeleton).replace(/\.svg$/, ".png");
const headSvgPathOf = (o, entry) => join(o.outDir, entry + "-head.svg");
const headPngPathOf = (o, entry) => join(o.outDir, entry + "-head.png");
const sheetPathOf = (o, entry) => join(o.outDir, entry + "-sheet.svg");
const sheetPngPathOf = (o, entry) => sheetPathOf(o, entry).replace(/\.svg$/, ".png");
/* One report per entry: a single entry keeps the plain name, several name theirs. */
const reportPathOf = (o, entry) =>
  join(o.outDir, o.entries.length === 1 ? "report.json" : entry + "-report.json");
const layerKey = (position, variant) => position + "-" + variant;

function requiredText(raw, name) {
  if (typeof raw !== "string" || raw.trim() === "") fail(name + " is required");
  return raw.trim();
}

/**
 * A run's cache and its output directory must both live outside the repository:
 * they are megabytes of meshes, drawings and work files, and the .gitignore is
 * only a backstop. The repo root is found from this file's own location, so the
 * check holds wherever the script is run from.
 */
function assertOutsideRepo(path, flag) {
  if (path === REPO || path.startsWith(REPO + sep)) {
    fail(flag + " must be outside the repository (" + REPO + "), got " + path);
  }
  return path;
}

/**
 * The muscle roles a library entry's `anatomy` blocks give: the union of every
 * block's working and lengthening ids, where a muscle named in both is working.
 */
export function muscleRolesOf(entry) {
  const roles = {};
  const blocks = Array.isArray(entry.anatomy) ? entry.anatomy : [];
  for (const block of blocks) {
    if (!isRecord(block)) continue;
    for (const id of Array.isArray(block.lengthening) ? block.lengthening : []) {
      if (typeof id === "string" && roles[id] !== "working") roles[id] = "lengthening";
    }
    for (const id of Array.isArray(block.working) ? block.working : []) {
      if (typeof id === "string") roles[id] = "working";
    }
  }
  return roles;
}

/** The library entry, plus how many key positions it carries. */
function readEntry(o, entryId) {
  const path = join(o.libraryDir, entryId + ".json");
  let entry;
  try {
    entry = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    fail("cannot load library entry " + entryId + " from " + path + ": " + err.message);
  }
  if (!isRecord(entry)) fail("library entry " + entryId + " is not a JSON object");
  const count = Array.isArray(entry.poses) ? entry.poses.length : isRecord(entry.pose) ? 1 : 0;
  if (count === 0) fail("library entry " + entryId + " carries no poses to render");
  return {
    name: entryId,
    positions: Array.from({ length: count }, (_, index) => index),
    title: typeof entry.title === "string" ? entry.title : null,
    muscleRoles: muscleRolesOf(entry),
  };
}

/** Every entry of this run, read and checked, in the order they were given. */
function readEntries(o) {
  return o.entries.map((name) => readEntry(o, name));
}

/** The posing step's argv: taskset and nice first, then Blender or plain python3. */
function poseArgv(o, entry, position, variant) {
  const runner = o.engine === "blender"
    ? [o.blender, "-b", "--factory-startup", "--python", BPY_POSE_PY, "--"]
    : ["python3", "-I", BPY_POSE_PY];
  return [
    "taskset", "-c", o.cores, "nice", "-n", "10",
    ...runner,
    "--cache", o.cache,
    "--vocab", o.mergedVocabPath,
    "--rig", RIG_FILE,
    "--landmarks", o.landmarksPath,
    "--pose", posePathOf(o, entry, position, variant),
    "--out", workDirOf(o, entry, position, variant),
    "--engine", o.engine,
    /* Native is the only posed variant, and native means every bone keeps its
     * own length: the tail's miss from the figure's joint is recorded, never
     * scaled away. */
    "--rigid-lengths",
  ];
}

const previewArgv = (svgPath, pngPath) =>
  ["rsvg-convert", "-b", "white", "-h", PREVIEW_HEIGHT_PX, svgPath, "-o", pngPath];

const sheetPreviewArgv = (svgPath, pngPath) =>
  ["rsvg-convert", "-b", "white", "-w", SHEET_WIDTH_PX, svgPath, "-o", pngPath];

const headPreviewArgv = (svgPath, pngPath) =>
  ["rsvg-convert", "-b", "white", "-w", HEAD_PREVIEW_WIDTH_PX, svgPath, "-o", pngPath];

/** The ordered steps of a run, without running any of them. */
function buildPlan(o, plans) {
  const steps = [];
  if (!o.skipLandmarks) {
    steps.push({
      kind: "landmarks",
      argv: ["python3", "-I", LANDMARKS_PY, "--cache", o.cache, "--out", o.landmarksPath],
    });
  }
  steps.push({ kind: "write", what: "cross-check", path: o.crossCheckPath });
  steps.push({ kind: "write", what: "vocab-merged", path: o.mergedVocabPath });
  for (const plan of plans) {
    const entry = plan.name;
    const at = (step) => ({ ...step, entry });
    /* The stick figure and the overlay ride the figure engine's joints, so its
     * pose.json is written for every key position — but the figure variant is
     * never posed and no mesh is drawn from it. */
    for (const position of plan.positions) {
      steps.push(at({
        kind: "write",
        what: "pose-input",
        position,
        variant: "figure",
        path: posePathOf(o, entry, position, "figure"),
      }));
      for (const variant of o.variants) {
        steps.push(at({
          kind: "write",
          what: "pose-input",
          position,
          variant,
          path: posePathOf(o, entry, position, variant),
        }));
        steps.push(at({ kind: "pose", position, variant, argv: poseArgv(o, entry, position, variant) }));
      }
    }
    for (const position of plan.positions) {
      for (const variant of o.variants) {
        for (const skeleton of [false, true]) {
          steps.push(at({
            kind: "write",
            what: skeleton ? "skeleton-svg" : "anatomy-svg",
            position,
            variant,
            path: svgPathOf(o, entry, position, variant, skeleton),
          }));
        }
        steps.push(at({
          kind: "preview",
          position,
          variant,
          argv: previewArgv(svgPathOf(o, entry, position, variant, false), pngPathOf(o, entry, position, variant, false)),
        }));
        steps.push(at({
          kind: "preview",
          position,
          variant,
          argv: previewArgv(svgPathOf(o, entry, position, variant, true), pngPathOf(o, entry, position, variant, true)),
        }));
      }
    }
    if (o.headCloseup) {
      steps.push(at({ kind: "write", what: "head-sheet", path: headSvgPathOf(o, entry) }));
      steps.push(at({
        kind: "preview",
        argv: headPreviewArgv(headSvgPathOf(o, entry), headPngPathOf(o, entry)),
      }));
    }
    steps.push(at({ kind: "write", what: "sheet", path: sheetPathOf(o, entry) }));
    steps.push(at({
      kind: "preview",
      argv: sheetPreviewArgv(sheetPathOf(o, entry), sheetPngPathOf(o, entry)),
    }));
    steps.push(at({ kind: "write", what: "report", path: reportPathOf(o, entry) }));
  }
  return steps;
}

/**
 * Renders may only run inside a registered CPU window: the pose step is the
 * expensive one, and the window is the operator's own bookkeeping that says
 * whose cores these are.
 */
export function assertWindow(env) {
  const value = env && typeof env === "object" ? env[WINDOW_ENV] : undefined;
  if (value !== WINDOW_VALUE) {
    fail("renders may only run inside a registered CPU window (" + WINDOW_ENV + "=" + WINDOW_VALUE +
      "), and the environment says " + (value === undefined ? "nothing" : '"' + String(value) + '"'));
  }
  return true;
}

/**
 * The ordered steps of a run: `{ kind, argv }` for a command, and
 * `{ kind: "write", path }` for a file the run produces — a write step also
 * says which writer makes it (`what`), which entry it belongs to, and, where it
 * belongs to one, the key position and variant. Nothing is executed here.
 */
export function planRun(opts) {
  const o = normalizeOptions(opts);
  return buildPlan(o, readEntries(o));
}

/** One plan step as a line of text, for --dry-run. */
function describeStep(step) {
  if (step.kind === "write") return (step.kind + "          ").slice(0, 10) + step.path;
  return (step.kind + "          ").slice(0, 10) + step.argv.join(" ");
}

function readJsonFile(path, what) {
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    fail("cannot read the " + what + " at " + path + ": " + err.message);
  }
  try {
    return JSON.parse(text);
  } catch (err) {
    fail("the " + what + " at " + path + " is not JSON: " + err.message);
  }
}

/** The credit-file text, trimmed, or undefined: the wording is never ours. */
function readCredit(o) {
  if (!o.creditFile) return undefined;
  let text;
  try {
    text = readFileSync(o.creditFile, "utf8");
  } catch (err) {
    fail("cannot read the credit file " + o.creditFile + ": " + err.message);
  }
  const trimmed = text.trim();
  return trimmed === "" ? undefined : trimmed;
}

const vocabRecords = (data) => (Array.isArray(data) ? data : Array.isArray(data && data.vocab) ? data.vocab : []);

/**
 * The shipped vocabulary followed by the companion files, without repeating an
 * id: the first file that carries an id keeps it. `replaces` is honoured by the
 * writer, so a later entry retires the merged id it opens up.
 */
export function mergeVocabRecords(...files) {
  const seen = new Set();
  const merged = [];
  for (const file of files) {
    for (const record of vocabRecords(file)) {
      if (!isRecord(record) || typeof record.id !== "string" || seen.has(record.id)) continue;
      seen.add(record.id);
      merged.push(record);
    }
  }
  return merged;
}

/**
 * The vocabulary every drawing of this run uses: the shipped one, then the
 * detailed entries of vocab-detail.json (the separate cranial bones, mandible
 * and teeth) and then vocab-spine.json (one entry per vertebra, one per rib,
 * the sternum and the rib cartilages), each when the file exists. Those entries
 * carry `replaces`, which retires the merged skull, spine and rib cage ids.
 */
function mergedVocabOf(ctx) {
  if (ctx.vocab) return ctx.vocab;
  const shipped = vocabRecords(readJsonFile(VOCAB_FILE, "vocabulary file"));
  const detail = existsSync(VOCAB_DETAIL_FILE)
    ? vocabRecords(readJsonFile(VOCAB_DETAIL_FILE, "detailed vocabulary file"))
    : [];
  const spine = existsSync(VOCAB_SPINE_FILE)
    ? vocabRecords(readJsonFile(VOCAB_SPINE_FILE, "spine vocabulary file"))
    : [];
  ctx.vocab = {
    merged: mergeVocabRecords(shipped, detail, spine),
    shippedCount: shipped.length,
    detailCount: detail.length,
    spineCount: spine.length,
  };
  return ctx.vocab;
}

/* ── running ─────────────────────────────────────────────────────────────── */

function runStep(step) {
  const [command, ...args] = step.argv;
  const started = Date.now();
  const result = spawnSync(command, args, { stdio: "inherit" });
  if (result.error) fail(step.kind + " step could not start " + command + ": " + result.error.message);
  if (result.status !== 0) {
    fail(step.kind + " step exited with " + String(result.status) + ": " + step.argv.join(" "));
  }
  return (Date.now() - started) / 1000;
}

function writeOutput(path, text) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function landmarksOf(ctx) {
  if (!ctx.landmarks) ctx.landmarks = readJsonFile(ctx.o.landmarksPath, "landmarks file");
  return ctx.landmarks;
}

/** One entry's run state: the poses and drawings of this entry alone. */
function entryState(ctx, name) {
  let state = ctx.states.get(name);
  if (!state) {
    const plan = ctx.plans.get(name);
    state = {
      ctx,
      entry: name,
      positions: plan.positions,
      entryTitle: plan.title,
      muscleRoles: plan.muscleRoles,
      poses: new Map(),
      layers: new Map(),
      walls: [],
      sheet: null,
      headSheet: null,
    };
    ctx.states.set(name, state);
  }
  return state;
}

const poseOf = (state, position, variant) => state.poses.get(layerKey(position, variant));
const layersOf = (state, position, variant, skeleton) =>
  state.layers.get(layerKey(position, variant) + (skeleton ? "-skeleton" : ""));

function writeCrossCheck(step, ctx) {
  const result = crossCheck(landmarksOf(ctx));
  ctx.crossCheck = result;
  writeOutput(step.path, formatCrossCheck(result) + "\n");
}

/** The vocabulary handed to the posing step and to every drawing, as a file. */
function writeVocabMerged(step, ctx) {
  const vocab = mergedVocabOf(ctx);
  const files = ["the shipped vocabulary"];
  files.push(vocab.detailCount > 0 ? "vocab-detail.json" : "no vocab-detail.json");
  files.push(vocab.spineCount > 0 ? "vocab-spine.json" : "no vocab-spine.json");
  const data = {
    note: "merged by render-sample from " + files.join(", "),
    vocab: vocab.merged,
  };
  writeOutput(step.path, JSON.stringify(data, null, 2) + "\n");
}

function writePoseInput(step, state) {
  const pose = buildPoseInput({
    entryId: state.entry,
    position: step.position,
    variant: step.variant,
    landmarks: landmarksOf(state.ctx),
    libraryDir: state.ctx.o.libraryDir,
  });
  writeOutput(step.path, JSON.stringify(pose, null, 2) + "\n");
  state.poses.set(layerKey(step.position, step.variant), pose);
}

/** The posed meshes the posing step left for one key position and variant. */
function posedMeshes(state, position, variant) {
  const dir = posedDirOf(state.ctx.o, state.entry, position, variant);
  try {
    return loadPosedDir(dir);
  } catch (err) {
    return fail("cannot read the posed meshes in " + dir + ": " + err.message);
  }
}

function writeAnatomySvg(step, state) {
  const ctx = state.ctx;
  const pose = poseOf(state, step.position, step.variant);
  if (!pose) fail("no pose was built for position " + step.position + " variant " + step.variant);
  const skeleton = step.what === "skeleton-svg";
  const meshes = posedMeshes(state, step.position, step.variant);
  const { svg, report } = buildLayeredSvg({
    vocab: mergedVocabOf(ctx).merged,
    heightMm: pose.heightMm,
    meshes,
    /* A skeleton-only drawing has no nerve layer, so its frame stays the bones'. */
    nerves: skeleton ? [] : buildNerves(pose.joints, pose.heightMm),
    credit: ctx.credit,
    title: state.entry + " p" + step.position + " " + step.variant + (skeleton ? " (skeleton)" : ""),
    layers: skeleton ? SKELETON_ONLY : ALL_LAYERS,
    muscleRoles: state.muscleRoles,
    /* The vector outline settings: no raster, so no pixel size to set. */
    toleranceMm: OUTLINE_TOLERANCE_MM,
    latticeMm: OUTLINE_LATTICE_MM,
  });
  writeOutput(step.path, svg);
  state.layers.set(layerKey(step.position, step.variant) + (skeleton ? "-skeleton" : ""), { svg, report });
}

/** The union of svg-writer viewBox strings, so every cell of the sheet shares one scale. */
function viewBoxUnion(viewBoxes) {
  let box = null;
  for (const text of viewBoxes) {
    if (typeof text !== "string") continue;
    const parts = text.trim().split(/\s+/).map(Number);
    if (parts.length !== 4 || !parts.every((value) => Number.isFinite(value))) continue;
    const [x, y, width, height] = parts;
    box = box
      ? {
        minX: Math.min(box.minX, x),
        minY: Math.min(box.minY, y),
        maxX: Math.max(box.maxX, x + width),
        maxY: Math.max(box.maxY, y + height),
      }
      : { minX: x, minY: y, maxX: x + width, maxY: y + height };
  }
  if (!box) return DEFAULT_SHEET_VIEWBOX;
  const round = (value) => Number(value.toFixed(2));
  const minX = round(box.minX - SHEET_PAD_UNITS);
  const minY = round(box.minY - SHEET_PAD_UNITS);
  const width = round(box.maxX - box.minX + SHEET_PAD_UNITS * 2);
  const height = round(box.maxY - box.minY + SHEET_PAD_UNITS * 2);
  return [minX, minY, width, height].join(" ");
}

/**
 * The frame of one pose's stick figure, in SVG units: every joint plus the
 * ground line, padded like the anatomy drawings. Null when the pose is not a
 * pose.json object.
 */
export function poseViewBox(pose, pad = SHEET_PAD_UNITS) {
  if (!isRecord(pose) || !isRecord(pose.joints)) return null;
  const heightMm = pose.heightMm;
  if (typeof heightMm !== "number" || !Number.isFinite(heightMm) || heightMm <= 0) return null;
  const scale = 100 / heightMm;
  let box = null;
  for (const joint of Object.values(pose.joints)) {
    if (!isRecord(joint) || !Number.isFinite(joint.x) || !Number.isFinite(joint.z)) continue;
    const x = joint.x * scale;
    const y = -joint.z * scale;
    box = box
      ? {
        minX: Math.min(box.minX, x),
        minY: Math.min(box.minY, y),
        maxX: Math.max(box.maxX, x),
        maxY: Math.max(box.maxY, y),
      }
      : { minX: x, minY: y, maxX: x, maxY: y };
  }
  if (!box) return null;
  /* The stick figure's ground line runs two units past the joints either way. */
  box.minX -= 2;
  box.maxX += 2;
  box.minY = Math.min(box.minY, 0);
  box.maxY = Math.max(box.maxY, 0);
  const round = (value) => Number(value.toFixed(2));
  return [
    round(box.minX - pad),
    round(box.minY - pad),
    round(box.maxX - box.minX + pad * 2),
    round(box.maxY - box.minY + pad * 2),
  ].join(" ");
}

/** The variant whose meshes are drawn: the body's own proportions. */
const meshVariantOf = (o) => (o.variants.includes(MESH_VARIANT) ? MESH_VARIANT : o.variants[0]);

/**
 * The four columns of the comparison sheet, left to right: the figure engine's
 * stick figure, the anatomy in the body's own proportions, its skeleton alone,
 * and the stick figure at half opacity over that anatomy.
 */
export const SHEET_COLUMNS = [
  { key: "stick", label: "stick figure" },
  { key: "anatomy", label: "anatomy (native proportions)" },
  { key: "skeleton", label: "skeleton only" },
  { key: "overlay", label: "overlay" },
];

/** The comparison sheet: one row per key position, four views of each. */
export function comparisonSheet(state) {
  const variant = meshVariantOf(state.ctx.o);
  const frames = [];
  for (const position of state.positions) {
    const entry = layersOf(state, position, variant, false);
    if (entry) frames.push(entry.report.viewBox);
    const pose = poseOf(state, position, "figure");
    if (pose) frames.push(poseViewBox(pose));
  }
  const viewBox = viewBoxUnion(frames);
  const empty = () => ({ body: "", viewBox });
  const cellOf = (position, skeleton) => {
    const entry = layersOf(state, position, variant, skeleton);
    return entry ? { body: innerSvg(entry.svg), viewBox } : empty();
  };
  const stickBody = (position) => {
    const pose = poseOf(state, position, "figure");
    return pose ? stickFigureSvgBody(pose.joints, pose.heightMm) : "";
  };

  const columns = SHEET_COLUMNS.map((column) => {
    if (column.key === "stick") {
      return {
        label: column.label,
        cells: state.positions.map((position) => {
          const body = stickBody(position);
          return body === "" ? empty() : { body, viewBox };
        }),
      };
    }
    if (column.key === "overlay") {
      return {
        label: column.label,
        cells: state.positions.map((position) => {
          const entry = layersOf(state, position, variant, false);
          const body = stickBody(position);
          if (!entry || body === "") return empty();
          /* The stick figure over the anatomy at half opacity, in the same frame. */
          return { body: innerSvg(entry.svg) + '\n<g opacity="0.5">' + body + "</g>", viewBox };
        }),
      };
    }
    return {
      label: column.label,
      cells: state.positions.map((position) => cellOf(position, column.key === "skeleton")),
    };
  });

  return buildSheet({
    title: state.entryTitle ? state.entry + ": " + state.entryTitle : state.entry,
    subtitle: SHEET_SUBTITLE,
    rows: state.positions.map((position) => state.entry + " p" + position),
    columns,
    notes: SHEET_NOTES,
  });
}

function writeSheet(step, state) {
  const svg = comparisonSheet(state);
  writeOutput(step.path, svg);
  const bytes = Buffer.byteLength(svg, "utf8");
  state.sheet = {
    path: basename(step.path),
    bytes,
    gzipBytes: gzipSync(Buffer.from(svg, "utf8"), { level: 9 }).length,
  };
}

/**
 * The close-up frame: the head joint, plus and minus 0.9 * |crown - chin| in
 * SVG units, so the whole skull and the top of the neck fill the cell.
 */
export function headViewBox(pose) {
  const scale = 100 / pose.heightMm;
  const point = (joint) => ({ x: joint.x * scale, y: -joint.z * scale });
  const head = point(pose.joints.head);
  const crown = point(pose.joints.crown);
  const chin = point(pose.joints.chin);
  const reach = HEAD_VIEW_FACTOR * Math.hypot(crown.x - chin.x, crown.y - chin.y);
  const round = (value) => Number(value.toFixed(2));
  return [round(head.x - reach), round(head.y - reach), round(reach * 2), round(reach * 2)].join(" ");
}

/**
 * The close-up sheet's title: the entry's own title and "head". The entry id
 * and the key position are in the row label, so the title stays short enough to
 * fit the sheet's width.
 */
export function headSheetTitle(name, entryTitle) {
  return (typeof entryTitle === "string" && entryTitle.trim() !== "" ? entryTitle : name) + ": head";
}

/** The key positions the close-up draws, in order: the entry's first two. */
const headPositionsOf = (state) => HEAD_POSITIONS.filter((position) => state.positions.includes(position));

/**
 * The head close-up: position 0 and position 1 of the body's own anatomy, each
 * all layers and skeleton only, in a frame taken from that position's native
 * pose joints so the whole skull and neck show.
 */
export function headSheet(state) {
  const variant = meshVariantOf(state.ctx.o);
  const positions = headPositionsOf(state);
  const cell = (position, skeleton) => {
    const pose = poseOf(state, position, variant);
    if (!pose) fail(state.entry + ": --head-closeup needs the native pose for position " + position);
    const viewBox = headViewBox(pose);
    const entry = layersOf(state, position, variant, skeleton);
    return { body: entry ? innerSvg(entry.svg) : "", viewBox };
  };
  return buildSheet({
    title: headSheetTitle(state.entry, state.entryTitle),
    rows: positions.map((position) => state.entry + " p" + position + " head"),
    columns: [
      { label: "all layers", cells: positions.map((position) => cell(position, false)) },
      { label: "skeleton only", cells: positions.map((position) => cell(position, true)) },
    ],
    notes: SHEET_NOTES,
    cellW: 70,
    cellH: 70,
  });
}

function writeHeadSheet(step, state) {
  const svg = headSheet(state);
  writeOutput(step.path, svg);
  const bytes = Buffer.byteLength(svg, "utf8");
  const variant = meshVariantOf(state.ctx.o);
  state.headSheet = {
    path: basename(step.path),
    viewBoxes: headPositionsOf(state).map((position) => {
      const pose = poseOf(state, position, variant);
      return pose ? headViewBox(pose) : null;
    }),
    bytes,
    gzipBytes: gzipSync(Buffer.from(svg, "utf8"), { level: 9 }).length,
  };
}

/** The pose step's manifest for one key position, or null when there is none. */
function manifestOf(state, position, variant) {
  const path = join(posedDirOf(state.ctx.o, state.entry, position, variant), "_manifest.json");
  try {
    const data = JSON.parse(readFileSync(path, "utf8"));
    return isRecord(data) ? data : null;
  } catch {
    return null;
  }
}

function timingsOf(state) {
  const o = state.ctx.o;
  return state.positions.flatMap((position) => o.variants.map((variant) => {
    const manifest = manifestOf(state, position, variant);
    const wall = state.walls.find((entry) => entry.position === position && entry.variant === variant);
    return {
      position,
      variant,
      engine: isRecord(manifest) && typeof manifest.engine === "string" ? manifest.engine : o.engine,
      stagesSeconds: isRecord(manifest) && isRecord(manifest.timingsSeconds) ? manifest.timingsSeconds : null,
      wallSeconds: wall ? wall.wallSeconds : null,
    };
  }));
}

/** The rig's own 16 bone names, read once: the bones nothing may stretch. */
let rigBoneNamesCache = null;
function rigBoneNames() {
  if (rigBoneNamesCache) return rigBoneNamesCache;
  let rig = null;
  try {
    rig = JSON.parse(readFileSync(RIG_FILE, "utf8"));
  } catch {
    rig = null;
  }
  rigBoneNamesCache = (isRecord(rig) && Array.isArray(rig.bones) ? rig.bones : [])
    .map((bone) => (isRecord(bone) && typeof bone.name === "string" ? bone.name : null))
    .filter((name) => name !== null);
  return rigBoneNamesCache;
}

const numberOrNull = (value) => (typeof value === "number" && Number.isFinite(value) ? value : null);
const textOrNull = (value) => (typeof value === "string" ? value : null);

/**
 * The largest |scale - 1| over the rig bones the manifest lists: the proof that
 * no bone of the body is stretched. Null when there is no manifest.
 */
export function maxBoneScaleDeviation(manifest, boneNames = rigBoneNames()) {
  if (!isRecord(manifest) || !Array.isArray(manifest.bones)) return null;
  const wanted = Array.isArray(boneNames) && boneNames.length > 0 ? boneNames : null;
  let worst = null;
  for (const bone of manifest.bones) {
    if (!isRecord(bone)) continue;
    if (wanted && !wanted.includes(bone.name)) continue;
    if (!Number.isFinite(bone.scale)) continue;
    const deviation = Math.abs(bone.scale - 1);
    if (worst === null || deviation > worst) worst = deviation;
  }
  return worst;
}

/**
 * One muscle's attachments, from the manifest's `anchors` block: for each
 * muscle id the list of part rows the posing step wrote, with the origin and
 * insertion as the bone NAMES it names them by, whether either end was
 * inferred and how much of the part touches its bones. Each muscle also
 * carries the sorted distinct bone names over its rows, and whether any part
 * was inferred. Null when the manifest states no anchors.
 */
export function anchorsOf(manifest) {
  if (!isRecord(manifest) || !isRecord(manifest.anchors)) return null;
  const summary = {};
  for (const [id, value] of Object.entries(manifest.anchors)) {
    const stated = Array.isArray(value) ? value : [value];
    const rows = stated.filter(isRecord).map((row) => ({
      part: textOrNull(row.part),
      side: textOrNull(row.side),
      origin: textOrNull(row.origin),
      insertion: textOrNull(row.insertion),
      inferred: row.inferred === true,
      fallbackUsed: row.fallbackUsed === true,
      contactFraction: numberOrNull(row.contactFraction),
      pathLengthMm: numberOrNull(row.pathLengthMm),
    }));
    if (rows.length === 0) continue;
    const names = (key) => [...new Set(rows.map((row) => row[key]).filter((name) => name !== null))].sort();
    summary[id] = {
      parts: rows,
      inferred: rows.some((row) => row.inferred),
      origins: names("origin"),
      insertions: names("insertion"),
    };
  }
  return Object.keys(summary).length > 0 ? summary : null;
}

/**
 * What the posing run stated about one key position of the native variant: the
 * spine, the muscle attachments, the attachment drift, how far the rig bones
 * were scaled from 1, how far an unscaled tail misses its joint, and the stray
 * and fallback vertex counts.
 */
function positionsOf(state) {
  const o = state.ctx.o;
  return state.positions.flatMap((position) => o.variants.map((variant) => {
    const manifest = manifestOf(state, position, variant);
    return {
      position,
      variant,
      manifest: join("work", state.entry + "-p" + position + "-" + variant, "posed", "_manifest.json"),
      spine: isRecord(manifest) && isRecord(manifest.spine) ? manifest.spine : null,
      anchors: anchorsOf(manifest),
      attachmentDriftMm: numberOrNull(manifest && manifest.attachmentDriftMm),
      attachmentDriftWorst: isRecord(manifest) ? manifest.attachmentDriftWorst ?? null : null,
      maxBoneScaleDeviation: maxBoneScaleDeviation(manifest),
      /* The pose step's own statement of native lengths: the flag it ran with,
       * and the worst tail miss over the rig bones the vertebra chain does not
       * re-point, with the bone that has it. */
      rigidLengths:
        isRecord(manifest) && typeof manifest.rigidLengths === "boolean" ? manifest.rigidLengths : null,
      maxTailErrorMm: numberOrNull(manifest && manifest.maxTailErrorMm),
      maxTailErrorBone: textOrNull(manifest && manifest.maxTailErrorBone),
      strayMm: numberOrNull(manifest && manifest.strayMm),
      skinFallbackVertices:
        isRecord(manifest) && Number.isFinite(manifest.skinFallbackVertices) ? manifest.skinFallbackVertices : null,
    };
  }));
}

/** Total and largest size of one entry's layered drawings. */
function sizesOf(svgs) {
  let bytes = 0;
  let gzipBytes = 0;
  let largest = null;
  for (const svg of svgs) {
    bytes += svg.bytes;
    gzipBytes += svg.gzipBytes;
    if (!largest || svg.bytes > largest.bytes) {
      largest = { path: svg.path, bytes: svg.bytes, gzipBytes: svg.gzipBytes };
    }
  }
  return { svgCount: svgs.length, bytes, gzipBytes, largest };
}

/** The report object of one entry: the numbers, the outlines and the notes. */
export function buildReport(state) {
  const o = state.ctx.o;
  const svgs = [];
  for (const position of state.positions) {
    for (const variant of o.variants) {
      for (const skeleton of [false, true]) {
        const entry = layersOf(state, position, variant, skeleton);
        if (!entry) continue;
        svgs.push({
          path: basename(svgPathOf(o, state.entry, position, variant, skeleton)),
          position,
          variant,
          layers: skeleton ? "skeleton" : "all",
          viewBox: entry.report.viewBox,
          /* One path per part, so this is the number of drawn parts. */
          ids: entry.report.ids.length,
          bytes: entry.report.bytes,
          gzipBytes: entry.report.gzipBytes,
          /* The outline construction and the drawing order as the writer states
           * them. There is no pixel term and no byte budget any more. */
          outline: entry.report.outline,
          order: entry.report.order,
        });
      }
    }
  }
  return {
    version: 1,
    entry: state.entry,
    title: state.entryTitle,
    heightMm: state.ctx.landmarks ? state.ctx.landmarks.heightMm : null,
    engine: o.engine,
    cores: o.cores,
    variants: o.variants,
    skipLandmarks: o.skipLandmarks,
    entries: o.entries,
    muscleRoles: state.muscleRoles,
    positions: positionsOf(state),
    svgs,
    sizes: sizesOf(svgs),
    sheet: state.sheet || null,
    headSheet: state.headSheet || null,
    notes: SHEET_NOTES,
    crossCheck: state.ctx.crossCheck
      ? { rows: state.ctx.crossCheck.rows, flaggedCount: state.ctx.crossCheck.flaggedCount }
      : null,
    timings: timingsOf(state),
  };
}

function writeReport(step, state) {
  writeOutput(step.path, JSON.stringify(buildReport(state), null, 2) + "\n");
}

/** Runs one "write" step: the writers are keyed by what the step produces. */
function writeStep(step, ctx) {
  switch (step.what) {
    case "cross-check": return writeCrossCheck(step, ctx);
    case "vocab-merged": return writeVocabMerged(step, ctx);
    case "pose-input": return writePoseInput(step, entryState(ctx, step.entry));
    case "anatomy-svg":
    case "skeleton-svg": return writeAnatomySvg(step, entryState(ctx, step.entry));
    case "head-sheet": return writeHeadSheet(step, entryState(ctx, step.entry));
    case "sheet": return writeSheet(step, entryState(ctx, step.entry));
    case "report": return writeReport(step, entryState(ctx, step.entry));
    default: return fail("no writer for the write step " + String(step.what));
  }
}

function runAll(opts) {
  const o = normalizeOptions(opts);
  const plans = readEntries(o);
  const plan = buildPlan(o, plans);
  if (o.dryRun) {
    for (const step of plan) console.log(describeStep(step));
    return;
  }
  assertWindow(process.env);
  mkdirSync(o.outDir, { recursive: true });
  const ctx = {
    o,
    credit: readCredit(o),
    landmarks: null,
    vocab: null,
    crossCheck: null,
    plans: new Map(plans.map((entry) => [entry.name, entry])),
    states: new Map(),
  };
  for (const step of plan) {
    if (step.kind === "write") {
      writeStep(step, ctx);
      continue;
    }
    const seconds = runStep(step);
    if (step.kind === "pose") {
      const state = entryState(ctx, step.entry);
      state.walls.push({ position: step.position, variant: step.variant, wallSeconds: seconds });
    }
  }
}

function main(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      entry: { type: "string", multiple: true },
      cache: { type: "string" },
      out: { type: "string" },
      variants: { type: "string", default: VARIANTS.join(",") },
      cores: { type: "string", default: DEFAULT_CORES },
      blender: { type: "string" },
      engine: { type: "string", default: "blender" },
      "credit-file": { type: "string" },
      "skip-landmarks": { type: "boolean", default: false },
      "head-closeup": { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
    },
  });
  try {
    runAll({
      entry: values.entry,
      cache: values.cache,
      out: values.out,
      variants: values.variants,
      cores: values.cores,
      blender: values.blender,
      engine: values.engine,
      creditFile: values["credit-file"],
      skipLandmarks: values["skip-landmarks"] === true,
      headCloseup: values["head-closeup"] === true,
      dryRun: values["dry-run"] === true,
    });
  } catch (err) {
    console.error(err && err.message ? err.message : String(err));
    process.exitCode = 1;
  }
}

const invoked = process.argv[1] ? resolve(process.argv[1]) : null;
if (invoked === fileURLToPath(import.meta.url)) main(process.argv.slice(2));