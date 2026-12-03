/**
 * The fixed scripts the core writes into a run directory (spec §9 item 9).
 *
 * The caller's text goes into script.py and NOWHERE else: a prelude and an
 * epilogue wrap it per operation, and every other file (the CAD driver) is fixed
 * code this module holds. That is what makes "the script is the only thing the
 * caller controls" true even for the helpers that run it.
 *
 * Values from validated arguments are embedded as Python literals through
 * pyValue, never interpolated as text: a camera name or an engine string is a
 * value, not code.
 */

/** A JSON-like value as a Python literal. */
export function pyValue(value) {
  if (value === null || value === undefined) return "None";
  if (value === true) return "True";
  if (value === false) return "False";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "None";
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(pyValue).join(", ")}]`;
  if (typeof value === "object") {
    return `{${Object.entries(value).map(([k, v]) => `${JSON.stringify(k)}: ${pyValue(v)}`).join(", ")}}`;
  }
  return "None";
}

/** The prelude every Blender run gets: the out dir, the validated op arguments, and bpy. */
function blenderPrelude(args) {
  return [
    "# --- fixed jailed-runner prelude (do not edit) ---",
    "import os",
    "import sys",
    "import json",
    "import traceback",
    'try:',
    '    import bpy',
    'except Exception:',
    '    bpy = None',
    'OUT_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "out")',
    "if not os.path.isdir(OUT_DIR):",
    "    os.makedirs(OUT_DIR, exist_ok=True)",
    `ARGS = ${pyValue(args || {})}`,
    "",
  ].join("\n");
}

/** The epilogue a `still` gets: one frame, the validated settings, one PNG. */
function stillEpilogue() {
  return [
    "",
    "# --- fixed jailed-runner still epilogue: ONE frame, ONE image (do not edit) ---",
    'if bpy is None:',
    '    raise RuntimeError("Blender is not available in this run")',
    "SCENE = bpy.context.scene",
    'FRAME = int(ARGS.get("frame", 1))',
    "SCENE.frame_start = FRAME",
    "SCENE.frame_end = FRAME",
    "SCENE.frame_step = 1",
    "SCENE.frame_set(FRAME)",
    'SCENE.render.resolution_x = int(ARGS["width"])',
    'SCENE.render.resolution_y = int(ARGS["height"])',
    "SCENE.render.resolution_percentage = 100",
    'SCENE.render.image_settings.file_format = "PNG"',
    'SCENE.render.filepath = os.path.join(OUT_DIR, "still.png")',
    'ENGINE = str(ARGS["engine"])',
    "SCENE.render.engine = ENGINE",
    'if ENGINE == "CYCLES":',
    '    SCENE.cycles.device = "CPU"',
    '    SCENE.cycles.samples = int(ARGS["samples"])',
    "    SCENE.cycles.use_denoising = False",
    "else:",
    '    SCENE.display.render_aa = "8"',
    'CAMERA = ARGS.get("camera")',
    "if CAMERA:",
    "    SCENE.camera = bpy.data.objects[CAMERA]",
    "bpy.ops.render.render(write_still=True)",
    "",
  ].join("\n");
}

/** scene_info's fixed, read-only script: objects, cameras, frame range, render settings. */
function sceneInfoScript() {
  return [
    "# --- fixed jailed-runner scene_info script (read-only, do not edit) ---",
    "import os",
    "import json",
    "import bpy",
    'OUT_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "out")',
    "if not os.path.isdir(OUT_DIR):",
    "    os.makedirs(OUT_DIR, exist_ok=True)",
    "SCENE = bpy.context.scene",
    "INFO = {",
    '    "file": bpy.data.filepath or "",',
    '    "objects": [{"name": obj.name, "type": obj.type} for obj in SCENE.objects],',
    '    "cameras": [obj.name for obj in SCENE.objects if obj.type == "CAMERA"],',
    '    "activeCamera": SCENE.camera.name if SCENE.camera else None,',
    '    "frameStart": SCENE.frame_start,',
    '    "frameEnd": SCENE.frame_end,',
    '    "frameCurrent": SCENE.frame_current,',
    '    "fps": SCENE.render.fps,',
    '    "resolution": {"x": SCENE.render.resolution_x, "y": SCENE.render.resolution_y, "percentage": SCENE.render.resolution_percentage},',
    '    "engine": SCENE.render.engine,',
    "}",
    'with open(os.path.join(OUT_DIR, "scene_info.json"), "w") as fh:',
    "    json.dump(INFO, fh, indent=2)",
    "",
  ].join("\n");
}

/**
 * The text of script.py for one profile and op.
 * `scene_info` never reaches here with caller text (the core refuses it).
 */
export function blenderScriptText({ op, args, callerText }) {
  if (op === "scene_info") return sceneInfoScript();
  const prelude = blenderPrelude(args || {});
  if (op === "still") return `${prelude}${callerText}\n${stillEpilogue()}`;
  // build and check run the caller's script; check's contract is out/check.json,
  // which the core validates after the run.
  return `${prelude}${callerText}\n`;
}

/**
 * The fixed CAD driver. `schema` imports the caller's module and writes
 * PARAMS.to_schema(); `build` imports it and calls the project's
 * export_part(module, out_dir), which does its own staged writes, so a failed
 * export leaves no partial STEP, STL, 3MF or GLB behind.
 *
 * The read-only input paths (the helper package, measurements.json, ...) and the
 * run dir go on sys.path; nothing else is importable.
 */
export function cadDriverText({ op, readOnlyPaths = [], helperModule = "crow_cad" }) {
  const head = [
    "# --- fixed jailed-runner cad driver (do not edit) ---",
    "import json",
    "import os",
    "import sys",
    'RUN_DIR = os.path.dirname(os.path.abspath(__file__))',
    'OUT_DIR = os.path.join(RUN_DIR, "out")',
    "if not os.path.isdir(OUT_DIR):",
    "    os.makedirs(OUT_DIR, exist_ok=True)",
    `READ_ONLY_PATHS = ${pyValue(readOnlyPaths)}`,
    "for entry in reversed(READ_ONLY_PATHS):",
    "    sys.path.insert(0, entry)",
    "sys.path.insert(0, RUN_DIR)",
    `HELPER_MODULE = ${pyValue(helperModule)}`,
  ].join("\n");
  if (op === "schema") {
    return `${head}${[
      "import script",
      "SCHEMA = script.PARAMS.to_schema()",
      'with open(os.path.join(OUT_DIR, "schema.json"), "w") as fh:',
      "    json.dump(SCHEMA, fh, indent=2, default=str)",
      "",
    ].join("\n")}`;
  }
  return `${head}${[
    `from ${helperModule} import export_part`,
    "import script",
    "export_part(script, OUT_DIR)",
    "",
  ].join("\n")}`;
}