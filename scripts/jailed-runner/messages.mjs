/**
 * The jailed runner's ONE frozen table of fixed English strings, and the refusal
 * error that carries a key from it.
 *
 * House style (#218): a refusal says what was refused, why, and the next step or
 * "never allowed". No owner UI text and no i18n lives here: these strings are
 * read by operators and by the callers' own logs, and a caller may show them as
 * they are. Placeholders are `{name}`; a value is clipped and control-stripped
 * before it lands in a sentence.
 *
 * The core re-exports this table (scripts/jailed-runner/core.mjs), so a caller
 * needs one import to pre-check the wording it may see.
 */
import { clip } from "./text.mjs";

/** Refusals: the run never started. Status `refused`. */
export const REFUSALS = Object.freeze({
  // Who / what was asked for.
  profileMissing: "Cannot run: no profile was named; this runner has \"blender\" and \"cad-python\".",
  profileUnknown: "Cannot run: \"{profile}\" is not a profile this runner has; it has \"blender\" and \"cad-python\".",
  opMissing: "Cannot run: no operation was named; the {profile} profile runs {ops}.",
  opUnknown: "Cannot run: \"{op}\" is not an operation of the {profile} profile; it runs {ops}.",
  // Devices. The GPU seam's wording is fixed by the spec.
  gpu: "GPU not enabled: Blender runs on the CPU for now; GPU stills come with the GPU job runner",
  // The run directory: one fixed base, a run id, and the folder the CORE makes.
  runDirFailed: "Cannot run: the run directory could not be created or written ({reason}); give a folder this user can write.",
  runDirNotAccepted: "Cannot run: a run-directory path is not taken any more; pass a run id and the runner makes that folder under its run base, then reports the resolved path as runDir.",
  runBaseMissing: "Cannot run: the run base ({dir}) is not an existing folder; create it with mode 0700 and this user as its owner, then try again.",
  runBaseUnsafe: "Cannot run: the run base ({dir}) must be a real folder (never a link) owned by this user with mode 0700 ({reason}); fix that, then try again.",
  runBaseLink: "Cannot run: the run base ({dir}) has a link in its path ({part}); a run base is a real folder all the way down, so nothing is ever made through a link; remove the link and try again.",
  runBaseNotReal: "Cannot run: the run base ({dir}) does not resolve to itself (it resolves to {real}); point \"runBase\" at the real folder's own path, never a link's.",
  runBaseSensitive: "Cannot run: the run base ({dir}) may not be the home directory, inside a system folder, or under /tmp or the jail's home; point the operator config's \"runBase\" at a folder in the project or the state directory.",
  runIdBad: "Cannot run: \"{id}\" is not a run id; use at most 64 characters of a-z, 0-9 and \"-\", starting with a letter or a digit.",
  runIdExists: "Cannot run: run \"{id}\" already exists under the run base; pass a new run id, because a run's folder is never reused.",
  // The script.
  scriptMissing: "Cannot run: no script text was given; pass the script as content (or --script-file).",
  scriptTooLarge: "Cannot run: the script is larger than {cap} bytes; keep it under that cap.",
  scriptNotUsed: "Cannot run: scene_info is a fixed read-only script, so no caller script is run with it; pass no script text.",
  scanFlagged: "Refused: the script was flagged by the runner's rules, so nothing was started; review the findings, then rewrite the script.",
  // Arguments.
  argsUnknown: "Cannot run: \"{arg}\" is not an argument of {profile} {op}; it takes {accepted}.",
  argsFrame: "Cannot run: \"frame\" must be a whole number of at least 1; a still renders exactly one frame.",
  argsSize: "Cannot run: \"width\" and \"height\" must be whole numbers of at least 16 pixels.",
  argsSamples: "Cannot run: \"samples\" must be a whole number of at least 1.",
  argsEngine: "Cannot run: \"engine\" must be \"CYCLES\" or \"BLENDER_WORKBENCH\".",
  argsCamera: "Cannot run: \"camera\" must name a camera in the scene (letters, digits, \"_\", \"-\", \".\", at most 64 characters).",
  stillFrameRange: "Refused: a still renders exactly one frame, so a frame range is never allowed; pass a single \"frame\".",
  stillAnimation: "Refused: a still renders one still image, so animation and video output are never allowed; pass a single \"frame\" and no animation settings.",
  stillResolution: "Refused: a still is capped at {width}x{height}; lower the resolution.",
  stillSamples: "Refused: a still is capped at {cap} samples; lower the samples.",
  // The input .blend.
  inputBlendBad: "Cannot run: the input .blend must be an existing regular file under the runner's run base; check the path, then try again.",
  inputBlendExt: "Cannot run: the input file must be a .blend file; convert it first.",
  inputBlendProfile: "Cannot run: {profile} does not read an input .blend; only the blender profile takes one.",
  inputBlendOutside: "Cannot run: the input .blend ({path}) is not inside the runner's run base; pass an earlier run's file as \"<run-id>/out/<name>.blend\", or an absolute path under the run base.",
  inputBlendLink: "Cannot run: the input .blend ({path}) is a link, or has a link in its path; the runner copies a run's input from a real file under the run base, so remove the link and pass the file itself.",
  inputBlendTooLarge: "Refused: the input .blend is larger than {cap} bytes; the runner copies it into the run dir, so it must stay under that cap.",
  inputBlendLive: "Cannot run: the input .blend belongs to run \"{id}\", which is still running; wait for that run to finish, then pass its file again.",
  // Limits.
  limitUnknown: "Cannot run: \"{arg}\" is not a limit this runner takes; it takes memoryMaxMb, wallMs and cpuset.",
  limitMemory: "Cannot run: \"memoryMaxMb\" must be a whole number of megabytes between {min} and {cap}.",
  limitMemoryCeiling: "Refused: \"memoryMaxMb\" is above this runner's ceiling of {cap}; a run may lower a limit, never raise it past the ceiling.",
  limitWall: "Cannot run: \"wallMs\" must be a whole number of milliseconds between {min} and {max}.",
  limitWallCeiling: "Refused: \"wallMs\" is above this runner's ceiling of {cap}; a run may lower a limit, never raise it past the ceiling.",
  limitCpuset: "Cannot run: \"cpuset\" must be a list of at most {cap} distinct CPU numbers between 0 and {max}.",
  limitCpusetCeiling: "Refused: \"cpuset\" names more than {cap} CPUs; a run may lower a limit, never raise it past the ceiling.",
  limitCpusetSubset: "Refused: \"cpuset\" names CPUs this profile's default set does not include; a run may choose a subset of the default, never a CPU outside it.",
  limitsRequired: "Cannot run: the cad-python profile has no measured defaults yet, so pass all three limits (memoryMaxMb, wallMs and cpuset).",
  // The operator config and the interpreter.
  configInvalid: "Cannot run: the operator config file ({file}) could not be used ({reason}); fix it, then try again.",
  profileNotConfigured: "Cannot run: {profile} is not configured on this machine; set \"{section}\" in {file} and try again.",
  interpreterMissing: "Cannot run: the interpreter for {profile} is missing ({binary}); set \"{section}\" in the operator config file, or install it, then try again.",
  interpreterOutside: "Cannot run: {what} resolves to {binary}, which is outside {root}; the jail can only run a path it mounts, so move the interpreter inside it, or name that folder in the operator config's \"{section}\" section.",
  installDirOutside: "Cannot run: the Blender install folder ({dir}) is outside /opt and /usr/local; the jail binds only an install under one of those, so move the install there or fix \"blender.installDir\".",
  cadRootMissing: "Cannot run: cad-python needs \"cad.root\" in the operator config ({file}), the folder its venv and read-only inputs must live under; set it, then try again.",
  cadRootHidden: "Cannot run: the CAD root ({dir}) contains the hidden folder \"{part}\"; point \"cad.root\" at a visible project folder, then try again.",
  bindOutsideRoot: "Cannot run: {what} ({path}) is outside the CAD root ({root}); the jail binds only what lives under it, so move the file there or fix \"cad.root\".",
  // The filter. A jailed run has no unfiltered tier.
  seccompUnsupported: "Cannot run: this machine's architecture ({arch}) has no seccomp filter table, and a jailed run never starts without the filter; run it on x86_64 or aarch64.",
  seccompUnavailable: "Cannot run: the seccomp filter could not be built ({reason}), and a jailed run never starts without it; report this to the runner's operator.",
  // The tools the jail needs.
  bwrapMissing: "Cannot run: bubblewrap (bwrap) is not installed, so the jail cannot be built; install bubblewrap and try again.",
  systemdMissing: "Cannot run: systemd-run --user is not available, so a run cannot be given its limits; run this from a logged-in user session.",
  bindPath: "Cannot run: {what} cannot be mounted into the jail because {reason}; fix the operator config or the path, then try again.",
  // Admission (the host is busy, not the request).
  busyRuns: "Busy: {cap} jailed runs are already running on this machine; try again later.",
  busyStart: "Busy: another jailed run is starting right now; try again in a moment.",
  lowMemory: "Busy: less than {cap} of memory is available on this machine; try again later.",
  meminfoUnreadable: "Cannot run: free memory could not be read ({reason}), and the runner will not start a run without knowing it; try again after checking the host's memory accounting.",
  startFailed: "Cannot run: the jailed run could not be started ({reason}); this is a fault in the runner, not in the script.",
});

/** Failures: the run happened. Status `failed`. */
export const FAILURES = Object.freeze({
  outSymlink: "Failed: the run left a symlink in out/ ({path}); out/ may hold regular files and folders only, so this run's output is refused.",
  outCapFiles: "Failed: the run wrote more than {cap} files into out/; a run may write at most that many.",
  outCapBytes: "Failed: the run wrote more than {cap} bytes into out/; a run may write at most that many bytes.",
  outCapFile: "Failed: a file reached the per-file size cap ({cap}); the run could not write past it, so its output is incomplete.",
  checkMissing: "Failed: the check script did not write out/check.json; a check must write {\"pass\": true|false, \"findings\": [...]}.",
  checkInvalid: "Failed: out/check.json is not {\"pass\": true|false, \"findings\": [...]}; write that shape and try again.",
  checkFailed: "Failed: the check reported pass: false; read its findings in out/check.json.",
  stillMissing: "Failed: the run did not write out/still.png, so nothing was rendered; check the log for the interpreter's error.",
  sceneInfoMissing: "Failed: the run did not write out/scene_info.json; check the log for the interpreter's error.",
  schemaMissing: "Failed: the schema driver did not write out/schema.json; check the log for the Python error.",
  buildEmpty: "Failed: the run wrote no files into out/; nothing was exported.",
  outSpecial: "Failed: the run left something in out/ that is not a regular file or a folder ({path}); it was removed, and a run's output holds regular files only.",
  outDepth: "Failed: the run nested folders more than {cap} levels deep in out/; the deep entries were removed, and a run's output must stay inside that depth.",
});

const ALL = Object.freeze({ ...REFUSALS, ...FAILURES });

/**
 * The sentence for a message key, with its placeholders filled in.
 * Values are clipped and control-stripped; an unknown key is a programming
 * error (a caller must never see an empty refusal).
 */
export function say(key, vars = {}) {
  const template = ALL[key];
  if (typeof template !== "string") throw new Error(`unknown message key: ${key}`);
  return template.replace(/\{(\w+)\}/g, (match, name) => {
    const value = vars[name];
    if (value === undefined || value === null) return match;
    return clip(value, 160);
  });
}

/** True when `key` is a message this runner knows. */
export function hasMessage(key) {
  return Object.hasOwn(ALL, key);
}

/**
 * A refusal thrown on the way in. The core turns it into
 * `{status: "refused", message, findings}`, writes result.json, appends the
 * refusal log, and never starts anything. It is not an exception a caller sees:
 * runJailed only throws on a programming error.
 */
export class Refused extends Error {
  constructor(key, vars = {}, extra = {}) {
    super(key);
    this.name = "Refused";
    this.key = key;
    this.vars = vars;
    this.findings = Array.isArray(extra.findings) ? extra.findings : [];
  }
}