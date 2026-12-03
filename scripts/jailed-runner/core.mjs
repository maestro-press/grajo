/**
 * The jailed runner's core: one interpreter, one operation, one jail (spec §9).
 *
 * A caller names a PROFILE (`blender`, `cad-python`), an OPERATION of that
 * profile, a RUN ID and the script as CONTENT. It never passes a command line, an
 * interpreter, an extra bind, a path for its run directory or an environment
 * variable: the interpreter, every read-only bind path and the run base come from
 * the operator config (./config.mjs), and the jail (./jail.mjs) is the same for
 * every profile.
 *
 * The run directory is the CORE's to make, under ONE fixed base: the operator's
 * `runBase`, else `<home>/.local/state/crow-jailed-runner/runs` where `<home>` is
 * the operating system's home for this user (`os.userInfo().homedir`), never
 * `$HOME` and never `$XDG_STATE_HOME`. Either way it is a real folder this user
 * owns with mode 0700 that resolves to the path it spells. The caller names a run
 * id (or the core generates one), the core does a non-recursive `mkdir` of that
 * new direct child, resolves it, lstats it, makes `out/` the same way, and reports
 * the resolved path back as `runDir`. An existing path is never reused, so an
 * earlier run's code cannot plant a link where the next run's folder or output
 * will be: `runDir` as a free path is gone.
 *
 * Every file the HOST writes (script.py, driver.py, input.blend, log.txt,
 * result.json) is created with `O_CREAT|O_EXCL|O_NOFOLLOW` at 0600, so a link at
 * any of those names is an error, never a write through it.
 *
 * The order of a call is the design:
 *   1. validate the profile, the operation, the device, the arguments, the
 *      limits and the input .blend, and make the run dir and its out/;
 *   2. SCAN the script (./scanner.mjs). A flagged script is refused with its
 *      findings and NOTHING is written or spawned;
 *   3. resolve the interpreter and its bind paths from the operator config, and
 *      build the seccomp filter (there is no unfiltered tier);
 *   4. take the admission slot (5 runs, one start at a time, 30 GB free memory);
 *   5. copy any input .blend INTO the run dir, write script.py (plus the fixed CAD
 *      driver), build the bwrap argv, wrap it in a systemd-run --user scope, and
 *      start it;
 *   6. after the run ended, read the scope one last time (the kernel's own
 *      oom_kill count is there) AND ask systemd for the unit's own Result (the
 *      cgroup can be gone by then; `Result=oom-kill` survives until the unit is
 *      reset), release the unit, then map how it ended (ok, failed, timeout,
 *      oom), enforce the out/ caps and the per-op output contract, and write
 *      log.txt and result.json.
 *
 * `oom` comes only from the kernel's own evidence: the scope's `memory.events`
 * (oom/oom_kill) or the unit's `Result=oom-kill`. A bare SIGKILL is `failed`:
 * the jail's own `kill -9` is not an OOM.
 *
 * A caller may narrow the limits, never widen them, and that includes the CPU
 * set: the DEFAULT cpuset comes from the operator config (a box's other work owns
 * some cores), and a caller may only choose a subset of it.
 *
 * `device: "gpu"` (or any device but "cpu") is refused with the frozen GPU
 * message: no code path in this module, in ./jail.mjs or in an argv binds
 * /dev/dri. A GPU run arrives later as a grant only lane A's job runner can mint
 * (spec §9.5), never as something a caller says.
 *
 * Every refusal is a RESULT (`status: "refused"`), never a throw: runJailed
 * throws only on a programming error. The refusal also lands in the run dir's
 * result.json (when a run dir was made) and in the host-side refusal log
 * (./refusal-log.mjs).
 *
 * The dependency object is a TEST SEAM, and only that: a caller that passes
 * `spawn`/`exec`/`clock`/`readFile`/`env` is a unit test, `scan` is the test-only
 * bypass the live containment suite needs (it must get past the scanner to prove
 * the JAIL walls), `installRoots` is how a unit test lets its scratch tree stand
 * in for /opt, and `seccompSupported`/`buildSeccompProgram` are the filter seams.
 * None of it exists in the CLI (tests/jailed-runner-cli.test.js pins that).
 */
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  readFileSync, readSync, readdirSync, realpathSync, rmSync, rmdirSync, statSync, unlinkSync, writeFileSync, writeSync,
} from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { dirname, isAbsolute, join, sep } from "node:path";

import { FAILURES, REFUSALS, Refused, say } from "./messages.mjs";
import { scanScript } from "./scanner.mjs";
import {
  BWRAP_CANDIDATES,
  IONICE_CANDIDATES,
  JAIL,
  NICE_CANDIDATES,
  PRLIMIT_CANDIDATES,
  SENSITIVE_ROOTS,
  SYSTEMCTL_CANDIDATES,
  SYSTEMD_RUN_CANDIDATES,
  FILE_SIZE_CAP_BYTES,
  firstExisting,
  jailArgs,
  jailCommand,
  resolveBindTarget,
  scopeEnv,
  wrapLimited,
} from "./jail.mjs";
import { CONFIG_MAX_BYTES, CONFIG_FILE_NAME, DEFAULT_BLENDER_BINARY, configPath, defaultRunBase, loadConfig } from "./config.mjs";
import { buildSeccompProgram, seccompSupported } from "../pi-bots/pi_seccomp.mjs";
import { blenderScriptText, cadDriverText } from "./scripts.mjs";
import { appendRefusal, refusalLogPath } from "./refusal-log.mjs";
import { capTail, clip, formatBytes, stripControl } from "./text.mjs";

// ---------------------------------------------------------------------------
// Frozen tables
// ---------------------------------------------------------------------------

/** The profiles fixed in code. A profile or op that is not here is refused. */
export const PROFILES = Object.freeze({
  blender: Object.freeze({ id: "blender", ops: Object.freeze(["build", "check", "still", "scene_info"]) }),
  "cad-python": Object.freeze({ id: "cad-python", ops: Object.freeze(["schema", "build"]) }),
});

/** What each operation accepts as `args` (anything else is refused). */
export const OP_ARGS = Object.freeze({
  blender: Object.freeze({
    build: Object.freeze([]),
    check: Object.freeze([]),
    still: Object.freeze(["frame", "width", "height", "samples", "camera", "engine"]),
    scene_info: Object.freeze([]),
  }),
  "cad-python": Object.freeze({ schema: Object.freeze([]), build: Object.freeze([]) }),
});

/** Argument names that would ask a still for a range or for animation: never allowed. */
const STILL_FRAME_RANGE_KEYS = Object.freeze(["frameStart", "frameEnd", "frames", "frameRange", "frame_start", "frame_end"]);
const STILL_ANIMATION_KEYS = Object.freeze(["animation", "video", "videoOutput", "renderAnimation", "ffmpeg"]);

/** The ceilings. A caller may lower a limit, never raise it past these. */
export const LIMIT_CEILINGS = Object.freeze({
  memoryMaxMb: 16384,
  memoryMinMb: 256,
  wallMs: 600000,
  wallMinMs: 1000,
  cpusetMaxCount: 8,
  cpusetMaxCpu: 31,
  inputBlendMaxBytes: 2 * 1024 ** 3,
});

/**
 * Defaults, from the measurements in spec §4 and the 11-30 hang post-mortem.
 * `cpuset` here is only the fallback: the operator config's `cpuset` is the
 * default when it names one (`configuredCpuset`), and it is the set a caller may
 * narrow either way.
 */
export const LIMITS = Object.freeze({
  blender: Object.freeze({
    memoryMaxMb: 16384,
    wallMs: Object.freeze({ build: 600000, check: 600000, still: 300000, scene_info: 60000 }),
    cpuset: Object.freeze([0, 1, 2, 3, 4, 5, 6, 7]),
  }),
  // Not measured yet (spec §9.4): no defaults, so a caller must pass all three.
  "cad-python": Object.freeze({ memoryMaxMb: null, wallMs: Object.freeze({}), cpuset: null }),
});

/** The still caps (§3.3): one frame, 1920x1080, a sample ceiling, no video. */
export const STILL_CAPS = Object.freeze({
  maxWidth: 1920,
  maxHeight: 1080,
  maxSamples: 512,
  defaultWidth: 1280,
  defaultHeight: 720,
  defaultSamples: 32,
  defaultFrame: 1,
  defaultEngine: "CYCLES",
  engines: Object.freeze(["CYCLES", "BLENDER_WORKBENCH"]),
});

/**
 * Caps on what a run may leave in out/: how many files, how many bytes, and how
 * deep. The byte count is still counted after the run (a run may write many
 * files, and may write in /tmp and $HOME inside the jail too), so the per-file
 * `RLIMIT_FSIZE` is a second, independent wall (FILE_SIZE_CAP_BYTES, one file).
 */
export const OUTPUT_CAPS = Object.freeze({ maxFiles: 200, maxBytes: FILE_SIZE_CAP_BYTES });
/** The deepest chain of folders a run's out/ may hold; deeper entries are removed. */
export const OUT_DEPTH_MAX = 20;
/** The most one output-contract file (check.json, scene_info.json, schema.json) may hold. */
export const OUT_JSON_MAX_BYTES = 8 * 1024 * 1024;

/** The one .blend a Blender run may take, copied into the run dir: its byte cap. */
export const INPUT_BLEND_MAX_BYTES = LIMIT_CEILINGS.inputBlendMaxBytes;

/** Where a Blender install may live: anything else is refused (see resolveTarget). */
export const BLENDER_INSTALL_ROOTS = Object.freeze(["/opt", "/usr/local"]);

/** Admission, from lim.sh: 5 runs, one start at a time, a 30 GB free-memory floor. */
export const ADMISSION = Object.freeze({
  maxConcurrentRuns: 5,
  minMemAvailableBytes: 30 * 1024 ** 3,
  startLockBudgetMs: 5000,
  startLockStaleMs: 30000,
  lockDirName: "jailed-runner",
  pollMs: 200,
});

/** Sizes: the script the caller may pass, the log that is kept, the tail in the result. */
export const SCRIPT_CAP_BYTES = 512 * 1024;
export const LOG_CAP_BYTES = 2 * 1024 * 1024;
export const LOG_TAIL_CHARS = 4000;

/** The run id shape: a name, never a path. */
export const RUN_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** bwrap reads the seccomp program here (the contain tier's own fd convention). */
export const SECCOMP_CHILD_FD = 6;

export { REFUSALS, FAILURES, say, configPath, refusalLogPath, defaultRunBase, DEFAULT_BLENDER_BINARY, CONFIG_FILE_NAME, CONFIG_MAX_BYTES };

// ---------------------------------------------------------------------------
// The API
// ---------------------------------------------------------------------------

/**
 * Run one jailed operation.
 *
 * @param {{profile: string, op: string, runId?: string, scriptText?: string,
 *          inputBlend?: string|null, args?: object, limits?: object,
 *          device?: string, caller?: string}} input `runId` names a NEW folder
 *        under the operator's run base (the core makes it); the result carries
 *        the resolved `runDir` and `runBase`.
 * @param {object} [deps] test seam only (spawn, exec, clock, readFile, exists,
 *        stat, realpath, env, home, uid, ownUid, unit, scan, sleep, pidAlive,
 *        tools, stopUnit, pollMs, installRoots, seccompSupported,
 *        buildSeccompProgram, openConfig). `home` is the operating system's home
 *        for this user (`os.userInfo().homedir`), the ONLY source of the default
 *        run base. See the header.
 * @returns {Promise<object>} the result object (also written to result.json).
 */
export async function runJailed(input = {}, deps = {}) {
  const d = makeDeps(deps);
  const ctx = {
    caller: callerName(input && input.caller),
    profile: typeof (input && input.profile) === "string" ? input.profile.trim() : "",
    op: typeof (input && input.op) === "string" ? input.op.trim() : "",
    runDir: null,
    runBase: null,
    runId: null,
    scriptText: typeof (input && input.scriptText) === "string" ? input.scriptText : "",
    startedAt: null,
  };
  try {
    // The operator config is read ONCE: it holds the run base, the interpreter,
    // the bind roots AND the profile's default cpuset.
    const loaded = loadConfig({ env: d.env, ownUid: d.ownUid, openConfig: d.openConfig });
    const prepared = prepareRunDir(input || {}, d, loaded);
    ctx.runDir = prepared.runDir;
    ctx.runBase = prepared.base;
    ctx.runId = prepared.runId;
    return await planRun(prepared, input || {}, d, ctx, loaded);
  } catch (error) {
    if (!(error instanceof Refused)) throw error;
    return refusalResult(error, ctx, d);
  }
}

/**
 * The real run seam: `deps.spawn`. Starts `argv`, captures a capped stdout and
 * stderr, and enforces the wall cap by killing the whole process group (bwrap's
 * `--die-with-parent` then takes its own children with it).
 *
 * `seccomp` is the filter's bytes: they go to an already-unlinked temp file and
 * reach the child as fd SECCOMP_CHILD_FD, which is the fd the jail argv hands to
 * bwrap's `--seccomp`. Exactly what the contain tier does (pi_contain.mjs). A run
 * that asked for a filter and cannot have one does NOT start: the payload comes
 * back as a `startError`.
 */
export function spawnCommand(argv, { env = {}, cwd, timeoutMs = 0, graceMs = JAIL.runtimeGraceMs, cap = LOG_CAP_BYTES, seccomp = null } = {}) {
  return new Promise((resolve) => {
    const out = { parts: [], length: 0 };
    const err = { parts: [], length: 0 };
    let settled = false;
    let timedOut = false;
    let wallTimer = null;
    let killTimer = null;
    const finish = (payload) => {
      if (settled) return;
      settled = true;
      if (wallTimer) clearTimeout(wallTimer);
      if (killTimer) clearTimeout(killTimer);
      resolve(payload);
    };
    const grab = (stream, sink) => {
      if (!stream) return;
      stream.setEncoding("utf8");
      stream.on("data", (chunk) => {
        if (sink.length >= cap) return;
        const text = String(chunk);
        const piece = text.length > cap - sink.length ? text.slice(0, cap - sink.length) : text;
        sink.parts.push(piece);
        sink.length += piece.length;
      });
    };
    const stdio = ["ignore", "pipe", "pipe"];
    let seccompFd = null;
    if (seccomp) {
      seccompFd = seccompFileFd(seccomp);
      if (seccompFd === null) {
        finish({ exitCode: null, signal: null, timedOut: false, stdout: "", stderr: "", startError: new Error("the seccomp filter could not be handed to the jail") });
        return;
      }
      while (stdio.length < SECCOMP_CHILD_FD) stdio.push("ignore");
      stdio[SECCOMP_CHILD_FD] = seccompFd;
    }
    let child;
    try {
      child = spawn(argv[0], argv.slice(1), { env, cwd, stdio, detached: true });
    } catch (error) {
      if (seccompFd !== null) { try { closeSync(seccompFd); } catch { /* closed */ } }
      finish({ exitCode: null, signal: null, timedOut: false, stdout: "", stderr: "", startError: error });
      return;
    }
    // bwrap (or the runtime in front of it) has its own copy now.
    if (seccompFd !== null) { try { closeSync(seccompFd); } catch { /* closed */ } }
    let startError = null;
    child.on("error", (error) => { startError = error; });
    grab(child.stdout, out);
    grab(child.stderr, err);
    if (timeoutMs > 0) {
      wallTimer = setTimeout(() => {
        timedOut = true;
        killTree(child.pid, "SIGTERM");
        killTimer = setTimeout(() => killTree(child.pid, "SIGKILL"), graceMs);
      }, timeoutMs);
    }
    child.on("close", (code, signal) => {
      finish({
        exitCode: typeof code === "number" ? code : null,
        signal: signal || null,
        timedOut,
        stdout: out.parts.join(""),
        stderr: err.parts.join(""),
        startError: startError || undefined,
      });
    });
  });
}

/** The host flags of every file the HOST writes: a new file, never a link, 0600. */
const HOST_FILE_FLAGS = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;

/** Create `path` (which must not exist) at 0600 and write `data` into it. */
function writeHostFile(path, data) {
  const fd = openSync(path, HOST_FILE_FLAGS, 0o600);
  try {
    writeFileSync(fd, data);
  } finally {
    closeSync(fd);
  }
}

/** The filter's bytes on an already-unlinked fd, or null when it cannot be made. */
function seccompFileFd(program) {
  let dir = null;
  let fd = null;
  try {
    dir = mkdtempSync(join(tmpdir(), `crow-jailed-seccomp-${process.pid}-`));
    const file = join(dir, "filter.bpf");
    const writer = openSync(file, HOST_FILE_FLAGS, 0o600);
    try { writeFileSync(writer, program); } finally { closeSync(writer); }
    fd = openSync(file, constants.O_RDONLY | constants.O_CLOEXEC);
    unlinkSync(file);
    return fd;
  } catch {
    if (fd !== null) { try { closeSync(fd); } catch { /* closed */ } }
    return null;
  } finally {
    if (dir !== null) { try { rmdirSync(dir); } catch { /* gone */ } }
  }
}

/** Signal a whole process group, falling back to the one pid. */
function killTree(pid, signal) {
  if (!pid) return;
  try { process.kill(-pid, signal); return; } catch { /* not a group leader */ }
  try { process.kill(pid, signal); } catch { /* already gone */ }
}

// ---------------------------------------------------------------------------
// The sweep of dead scopes
// ---------------------------------------------------------------------------

/**
 * Clear the runner's own leftover units, and never touch a live one.
 *
 * The ONE command the sweep runs that changes anything is
 * `systemctl --user reset-failed 'crow-jailed-*'`. That clears the failed (or
 * inactive) record of the runner's units and leaves any unit whose `ActiveState`
 * is `active`, `activating`, `reloading` or `deactivating` alone, which is exactly
 * what a run in flight needs. The sweep NEVER runs `stop`.
 *
 * That is the fix for a real outage: on systemd 255 an active `--scope` reports an
 * EMPTY `MainPID`, so a sweep that stopped whatever had no living pid stopped every
 * OTHER run in flight, not just dead leftovers.
 *
 * The listing is read only, so the report can say what the host has and in what
 * state; nothing is ever decided from it.
 *
 * @param {{exec?: Function, systemctl?: string|null, env?: object, prefix?: string}} [deps]
 * @returns {Promise<{ok: boolean, reason?: string, checked: {name: string, activeState: string}[], reset: boolean}>}
 */
export async function sweepStaleUnits({ exec, systemctl, env = {}, prefix = "crow-jailed-" } = {}) {
  const empty = { ok: false, reason: "there is no systemctl on this host", checked: [], reset: false };
  if (typeof systemctl !== "string" || !systemctl || typeof exec !== "function") return empty;
  const call = async (args) => {
    try {
      const out = await exec([systemctl, "--user", ...args], { env: scopeEnv(env), timeoutMs: 5000 });
      if (!out || out.startError) return null;
      return out;
    } catch {
      return null;
    }
  };
  // Read only: the runner's own units and their state (`NAME LOAD ACTIVE SUB ...`).
  const listed = await call(["list-units", `${prefix}*`, "--all", "--no-legend", "--plain"]);
  const checked = [];
  for (const line of String((listed && listed.stdout) || "").split("\n")) {
    const fields = line.trim().split(/\s+/);
    const name = (fields[0] || "").trim();
    if (!name.startsWith(prefix) || checked.some((entry) => entry.name === name)) continue;
    checked.push({ name, activeState: fields[2] || "unknown" });
  }
  // The only command that changes anything at all: it clears a failed or inactive
  // unit's record, and there is no `stop` in this function to reach a live one.
  const reset = (await call(["reset-failed", `${prefix}*`])) !== null;
  return { ok: true, checked, reset };
}

// ---------------------------------------------------------------------------
// Input validation (nothing is started here)
// ---------------------------------------------------------------------------

function makeDeps(overrides = {}) {
  const env = overrides.env || process.env;
  return {
    env,
    // The default run base's home: the operating system's, never `env.HOME`.
    home: typeof overrides.home === "string" ? overrides.home : osHome(),
    uid: overrides.uid ?? (typeof process.getuid === "function" ? process.getuid() : 0),
    ownUid: overrides.ownUid ?? (typeof process.getuid === "function" ? process.getuid() : 0),
    clock: overrides.clock || (() => Date.now()),
    readFile: overrides.readFile || ((p) => readFileSync(p, "utf8")),
    exists: overrides.exists || ((p) => existsSync(p)),
    stat: overrides.stat || ((p) => statSync(p)),
    realpath: overrides.realpath || ((p) => realpathSync(p)),
    openConfig: overrides.openConfig,
    spawn: overrides.spawn || spawnCommand,
    // The systemctl seam (the unit's Result and MemoryPeak, and the cleanup): the
    // run itself is `spawn`, and a query about the scope is never the run.
    exec: overrides.exec || spawnCommand,
    scan: overrides.scan,
    sleep: overrides.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
    pidAlive: overrides.pidAlive || defaultPidAlive,
    unit: overrides.unit || `crow-jailed-${process.pid}-${randomBytes(3).toString("hex")}.scope`,
    tools: overrides.tools || null,
    installRoots: Array.isArray(overrides.installRoots) ? Object.freeze([...overrides.installRoots]) : BLENDER_INSTALL_ROOTS,
    seccompSupported: typeof overrides.seccompSupported === "function" ? overrides.seccompSupported : seccompSupported,
    buildSeccompProgram: typeof overrides.buildSeccompProgram === "function" ? overrides.buildSeccompProgram : buildSeccompProgram,
    stopUnit: typeof overrides.stopUnit === "function" ? overrides.stopUnit : null,
    pollMs: overrides.pollMs || ADMISSION.pollMs,
  };
}

/** The operating system's home for this user, or "" when it cannot be known. */
function osHome() {
  try {
    const info = userInfo();
    const home = info && typeof info.homedir === "string" ? info.homedir.trim() : "";
    return home || "";
  } catch {
    return "";
  }
}

function defaultPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !!error && error.code === "EPERM";
  }
}

const codeOf = (error) => (error && (error.code || error.name)) || "error";

function callerName(caller) {
  if (typeof caller !== "string") return "unknown";
  const name = caller.trim();
  return name ? clip(name, 64) : "unknown";
}

function sha256(text) {
  return createHash("sha256").update(String(text ?? ""), "utf8").digest("hex");
}

const underPath = (p, root) => p === root || p.startsWith(root.endsWith(sep) ? root : root + sep);

/**
 * The paths the jail mounts a writable tmpfs over: its own /tmp and its $HOME.
 * A run base on either one is refused (./jail.mjs JAIL.homePath, tmpTmpfsBytes).
 */
const JAIL_TMPFS_ROOTS = Object.freeze(["/tmp", JAIL.homePath]);

/** The jail tmpfs `p` sits on, or null. */
const jailTmpfsRootOf = (p) => JAIL_TMPFS_ROOTS.find((root) => underPath(p, root)) || null;

/** Why `p` may never be the run base, or null. `home` is the operating system's
 * home for this user (never `$HOME`): the home directory itself is not a base. */
function runBaseProblem(p, home) {
  if (p === "/") return "it is the whole filesystem";
  const root = SENSITIVE_ROOTS.find((r) => underPath(p, r));
  if (root) return `it is inside the system folder ${root}`;
  const spelledHome = typeof home === "string" ? home.replace(/\/+$/, "") : "";
  if (spelledHome && p === spelledHome) return "it is the home directory itself";
  const tmp = jailTmpfsRootOf(p);
  if (tmp) return `it is under ${tmp}, which the jail mounts a writable tmpfs over`;
  return null;
}

/**
 * Make the DEFAULT run base, one level at a time.
 *
 * Each missing component is a NON-recursive `mkdir` at 0700 (its own mode is then
 * set to 0700, because a umask may narrow the create mode: that folder is the
 * one this call just made, so nothing the operator already had is chmodded). Each
 * component that is already there must be a real folder, and a LINK anywhere in
 * the path is refused, so nothing is ever created through one.
 */
function makeDefaultRunBase(spelled) {
  let current = sep;
  for (const part of spelled.split(sep).filter((p) => p !== "")) {
    current = join(current, part);
    let st = null;
    try {
      st = lstatSync(current);
    } catch (error) {
      if (!error || error.code !== "ENOENT") throw new Refused("runBaseMissing", { dir: clip(spelled) });
    }
    if (st) {
      if (st.isSymbolicLink()) throw new Refused("runBaseLink", { dir: clip(spelled), part: clip(current) });
      if (!st.isDirectory()) throw new Refused("runBaseMissing", { dir: clip(spelled) });
      continue;
    }
    try {
      mkdirSync(current, { mode: 0o700 });
      chmodSync(current, 0o700);
    } catch {
      throw new Refused("runBaseMissing", { dir: clip(spelled) });
    }
  }
}

/**
 * The resolved run base: somewhere a run may write (judged on the spelled path), a
 * real folder that RESOLVES TO ITSELF, this user's, mode 0700.
 *
 * Where it is spelled from matters: the operator config's `runBase`, else
 * `<home>/.local/state/crow-jailed-runner/runs` with `<home>` from
 * `os.userInfo().homedir` (`d.home`). Never `$HOME`, never `$XDG_STATE_HOME`: the
 * environment is the caller's, the run base is not.
 */
function resolveRunBase(d, loaded) {
  const configured = loaded && loaded.ok && typeof loaded.config.runBase === "string" && loaded.config.runBase.trim()
    ? loaded.config.runBase.trim()
    : null;
  const spelled = configured || defaultRunBase(d.home);
  if (!spelled) {
    throw new Refused("runBaseMissing", { dir: clip("the operator config names no runBase and this host reports no home directory") });
  }
  if (!isAbsolute(spelled)) throw new Refused("runBaseMissing", { dir: clip(spelled) });
  if (spelled.split(sep).some((part) => part === "." || part === "..")) throw new Refused("runBaseMissing", { dir: clip(spelled) });
  // WHERE it sits is judged on the SPELLED path FIRST, before any existence,
  // type, owner or mode check: /tmp, the jail's home and a system folder are
  // refused as a location whether or not the folder is there, so the operator
  // never reads "not an existing folder" for a place no run base may be.
  const spelledProblem = runBaseProblem(spelled, d.home);
  if (spelledProblem) throw new Refused("runBaseSensitive", { dir: clip(spelled) });
  // The default is the runner's own to make, one level at a time. A CONFIGURED
  // base must be there: a typo in the operator's file should never create a tree.
  if (!configured) makeDefaultRunBase(spelled);
  let st;
  try {
    st = lstatSync(spelled);
  } catch {
    throw new Refused("runBaseMissing", { dir: clip(spelled) });
  }
  if (st.isSymbolicLink()) throw new Refused("runBaseUnsafe", { dir: clip(spelled), reason: "it is a symbolic link" });
  if (!st.isDirectory()) throw new Refused("runBaseMissing", { dir: clip(spelled) });
  let real;
  try {
    real = realpathSync(spelled);
  } catch {
    throw new Refused("runBaseMissing", { dir: clip(spelled) });
  }
  // The base is the folder it spells. A link anywhere in its path would make the
  // judged path and the used path differ (and could be repointed between the two),
  // so it is a refusal, never something resolved quietly.
  if (real !== spelled) throw new Refused("runBaseNotReal", { dir: clip(spelled), real: clip(real) });
  if (typeof st.uid === "number" && st.uid !== d.ownUid) throw new Refused("runBaseUnsafe", { dir: clip(spelled), reason: "it belongs to another user" });
  // An EXISTING folder is never chmodded: a base that is not 0700 is a refusal.
  const mode = typeof st.mode === "number" ? st.mode & 0o777 : 0;
  if (mode !== 0o700) throw new Refused("runBaseUnsafe", { dir: clip(spelled), reason: `its mode is 0${mode.toString(8)}, not 0700` });
  return real;
}

/** A new run id for a caller that named none. */
function generateRunId() {
  return `run-${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`;
}

/**
 * The run directory, made by the CORE: one new direct child of the run base, and
 * a new out/ inside it. Both are non-recursive `mkdir`s (so an existing entry is
 * refused, never reused), then resolved and lstat'ed as real folders.
 *
 * @returns {{base: string, runId: string, runDir: string, outDir: string}}
 */
function prepareRunDir(input, d, loaded) {
  const given = input && input.runDir;
  if (given !== undefined && given !== null && given !== "") throw new Refused("runDirNotAccepted");
  const base = resolveRunBase(d, loaded);
  let runId;
  if (input && input.runId !== undefined && input.runId !== null && input.runId !== "") {
    runId = typeof input.runId === "string" ? input.runId.trim() : String(input.runId);
    if (!RUN_ID_RE.test(runId)) throw new Refused("runIdBad", { id: clip(runId) });
  } else {
    runId = generateRunId();
  }
  const dir = join(base, runId);
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (error) {
    if (error && error.code === "EEXIST") throw new Refused("runIdExists", { id: runId });
    throw new Refused("runDirFailed", { reason: codeOf(error) });
  }
  let real;
  try {
    real = realpathSync(dir);
  } catch (error) {
    throw new Refused("runDirFailed", { reason: codeOf(error) });
  }
  if (real !== dir || !underPath(real, base) || real === base) throw new Refused("runDirFailed", { reason: "the run dir did not resolve to a new folder under the run base" });
  const dirStat = lstatSync(real);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) throw new Refused("runDirFailed", { reason: "the run dir is not a real folder" });
  const outDir = join(real, "out");
  try {
    mkdirSync(outDir, { mode: 0o700 });
  } catch (error) {
    throw new Refused("runDirFailed", { reason: codeOf(error) });
  }
  const outStat = lstatSync(outDir);
  if (outStat.isSymbolicLink() || !outStat.isDirectory()) throw new Refused("runDirFailed", { reason: "out/ is not a real folder" });
  const realOut = realpathSync(outDir);
  if (realOut !== outDir) throw new Refused("runDirFailed", { reason: "out/ did not resolve to the folder the runner made" });
  return { base, runId, runDir: real, outDir: realOut };
}

function profileOf(name) {
  if (!name) throw new Refused("profileMissing");
  if (!Object.hasOwn(PROFILES, name)) throw new Refused("profileUnknown", { profile: name });
  return PROFILES[name];
}

function opOf(profile, op) {
  const ops = profile.ops.join(", ");
  if (!op) throw new Refused("opMissing", { profile: profile.id, ops });
  if (!profile.ops.includes(op)) throw new Refused("opUnknown", { op, profile: profile.id, ops });
  return op;
}

/** "cpu" and nothing else. Any other device is the GPU seam's refusal. */
function validateDevice(device) {
  if (device === undefined || device === null || device === "") return "cpu";
  if (typeof device === "string" && device.trim().toLowerCase() === "cpu") return "cpu";
  throw new Refused("gpu");
}

function validateScriptText(text, profile, op) {
  const src = typeof text === "string" ? text : "";
  if (profile.id === "blender" && op === "scene_info") {
    // A fixed read-only script: caller text here would be silently ignored, so
    // it is refused instead.
    if (src.trim()) throw new Refused("scriptNotUsed");
    return "";
  }
  if (!src.trim()) throw new Refused("scriptMissing");
  if (Buffer.byteLength(src, "utf8") > SCRIPT_CAP_BYTES) throw new Refused("scriptTooLarge", { cap: SCRIPT_CAP_BYTES });
  return src;
}

const acceptedText = (accepted) => (accepted.length === 0 ? "no arguments" : accepted.join(", "));

/** The op's own argument object, validated. */
function validateArgs(profile, op, raw) {
  const accepted = OP_ARGS[profile.id][op];
  const args = raw === undefined || raw === null ? {} : raw;
  if (typeof args !== "object" || Array.isArray(args)) {
    throw new Refused("argsUnknown", { arg: clip(String(args)), profile: profile.id, op, accepted: acceptedText(accepted) });
  }
  const keys = Object.keys(args);
  if (profile.id === "blender" && op === "still") {
    for (const key of keys) {
      if (STILL_FRAME_RANGE_KEYS.includes(key)) throw new Refused("stillFrameRange");
      if (STILL_ANIMATION_KEYS.includes(key)) throw new Refused("stillAnimation");
    }
  }
  for (const key of keys) {
    if (!accepted.includes(key)) throw new Refused("argsUnknown", { arg: key, profile: profile.id, op, accepted: acceptedText(accepted) });
  }
  if (profile.id !== "blender" || op !== "still") return Object.freeze({});
  const frame = args.frame === undefined ? STILL_CAPS.defaultFrame : args.frame;
  if (!Number.isInteger(frame) || frame < 1 || frame > 1e7) throw new Refused("argsFrame");
  const width = args.width === undefined ? STILL_CAPS.defaultWidth : args.width;
  const height = args.height === undefined ? STILL_CAPS.defaultHeight : args.height;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 16 || height < 16) throw new Refused("argsSize");
  if (width > STILL_CAPS.maxWidth || height > STILL_CAPS.maxHeight) throw new Refused("stillResolution", { width: STILL_CAPS.maxWidth, height: STILL_CAPS.maxHeight });
  const samples = args.samples === undefined ? STILL_CAPS.defaultSamples : args.samples;
  if (!Number.isInteger(samples) || samples < 1) throw new Refused("argsSamples");
  if (samples > STILL_CAPS.maxSamples) throw new Refused("stillSamples", { cap: STILL_CAPS.maxSamples });
  const engine = args.engine === undefined ? STILL_CAPS.defaultEngine : args.engine;
  if (!STILL_CAPS.engines.includes(engine)) throw new Refused("argsEngine");
  const camera = args.camera === undefined || args.camera === null ? null : args.camera;
  if (camera !== null && (typeof camera !== "string" || !/^[A-Za-z0-9_.-]{1,64}$/.test(camera))) throw new Refused("argsCamera");
  return Object.freeze({ frame, width, height, samples, camera, engine });
}

/**
 * Why a CPU set is not one this runner may use, or null. Shared by the operator
 * config's default (which is the ceiling for every caller) and a caller's own
 * choice, so the two can never drift apart.
 */
function cpusetProblem(cpuset) {
  const ceil = LIMIT_CEILINGS;
  if (!Array.isArray(cpuset)) return "must be a list of CPU numbers";
  if (cpuset.length === 0) return "must name at least one CPU";
  if (cpuset.length > ceil.cpusetMaxCount) return `names more than ${ceil.cpusetMaxCount} CPUs`;
  const seen = new Set();
  for (const cpu of cpuset) {
    if (!Number.isInteger(cpu) || cpu < 0 || cpu > ceil.cpusetMaxCpu) return `must hold whole CPU numbers between 0 and ${ceil.cpusetMaxCpu}`;
    if (seen.has(cpu)) return "must hold distinct CPU numbers";
    seen.add(cpu);
  }
  return null;
}

/**
 * The config sections that may carry a profile's default cpuset. `cad` is the
 * documented section for the cad-python profile; a `cad-python` section is read
 * too, for the cpuset only, so an operator who spells the section the profile's
 * way is not surprised (the interpreter paths themselves stay under `cad`).
 */
const CPUSET_SECTIONS = Object.freeze({
  blender: Object.freeze(["blender"]),
  "cad-python": Object.freeze(["cad", "cad-python"]),
});

/**
 * The profile's default cpuset: the operator config's own value, held to the
 * same ceilings a caller's choice is, or null when the operator names none.
 * An unusable configured value is a refusal, never a silent fallback: it is the
 * set every caller is a subset of, so ignoring it would quietly give runs CPUs
 * the operator did not offer.
 */
function configuredCpuset(profile, loaded) {
  if (!loaded || !loaded.ok) return null;
  for (const name of CPUSET_SECTIONS[profile.id] || []) {
    const section = loaded.config[name];
    if (!section || typeof section !== "object" || Array.isArray(section)) continue;
    if (section.cpuset === undefined) continue;
    const problem = cpusetProblem(section.cpuset);
    if (problem) throw new Refused("configInvalid", { file: loaded.file, reason: `"${name}.cpuset" ${problem}` });
    return Object.freeze([...section.cpuset].sort((a, b) => a - b));
  }
  return null;
}

/** Limits: defaults from the table (and the operator config), a ceiling on every one, and no defaults at all for cad-python. */
function validateLimits(profile, op, raw, loaded = null) {
  const table = LIMITS[profile.id];
  const ceil = LIMIT_CEILINGS;
  const provided = raw === undefined || raw === null ? {} : raw;
  if (typeof provided !== "object" || Array.isArray(provided)) throw new Refused("limitUnknown", { arg: clip(String(provided)) });
  for (const key of Object.keys(provided)) {
    if (!["memoryMaxMb", "wallMs", "cpuset"].includes(key)) throw new Refused("limitUnknown", { arg: key });
  }
  if (profile.id === "cad-python") {
    for (const key of ["memoryMaxMb", "wallMs", "cpuset"]) if (provided[key] === undefined) throw new Refused("limitsRequired");
  }
  const memoryMaxMb = provided.memoryMaxMb === undefined ? table.memoryMaxMb : provided.memoryMaxMb;
  if (!Number.isInteger(memoryMaxMb) || memoryMaxMb < ceil.memoryMinMb) throw new Refused("limitMemory", { min: ceil.memoryMinMb, cap: ceil.memoryMaxMb });
  if (memoryMaxMb > ceil.memoryMaxMb) throw new Refused("limitMemoryCeiling", { cap: ceil.memoryMaxMb });
  const wallMs = provided.wallMs === undefined ? table.wallMs[op] : provided.wallMs;
  if (!Number.isInteger(wallMs) || wallMs < ceil.wallMinMs) throw new Refused("limitWall", { min: ceil.wallMinMs, max: ceil.wallMs });
  if (wallMs > ceil.wallMs) throw new Refused("limitWallCeiling", { cap: ceil.wallMs });
  // The default set comes from the operator config (0-7 when it names none), and
  // a caller may narrow it; it is never a set the caller replaces.
  const defaultCpuset = configuredCpuset(profile, loaded) || table.cpuset;
  const cpuset = provided.cpuset === undefined ? defaultCpuset : provided.cpuset;
  const cpusetReason = { cap: ceil.cpusetMaxCount, max: ceil.cpusetMaxCpu };
  if (!Array.isArray(cpuset) || cpuset.length === 0) throw new Refused("limitCpuset", cpusetReason);
  if (cpuset.length > ceil.cpusetMaxCount) throw new Refused("limitCpusetCeiling", { cap: ceil.cpusetMaxCount });
  const seen = new Set();
  for (const cpu of cpuset) {
    if (!Number.isInteger(cpu) || cpu < 0 || cpu > ceil.cpusetMaxCpu) throw new Refused("limitCpuset", cpusetReason);
    if (seen.has(cpu)) throw new Refused("limitCpuset", cpusetReason);
    seen.add(cpu);
  }
  if (defaultCpuset) {
    const allowed = new Set(defaultCpuset);
    if ([...seen].some((cpu) => !allowed.has(cpu))) throw new Refused("limitCpusetSubset");
  }
  return Object.freeze({ memoryMaxMb, wallMs, cpuset: Object.freeze([...cpuset].sort((a, b) => a - b)) });
}

/**
 * The one input .blend a Blender run may take: a path UNDER the run base, spelled
 * `<earlier-run-id>/out/<name>.blend` (or absolutely, under the base).
 *
 * Nothing is opened and nothing is lstat'ed here: the SHAPE is checked (absolute
 * or relative, `.blend`, no `.` or `..`), and the descent that really reads the
 * file happens once, in copyInputBlend, by directory fds. So there is no window
 * between a check and the open for an earlier run to swap a component for a link.
 *
 * @returns {{base: string, parts: string[], rel: string}|null}
 */
function resolveInputBlend(input, profile, base) {
  if (input === undefined || input === null || input === "") return null;
  if (profile.id !== "blender") throw new Refused("inputBlendProfile", { profile: profile.id });
  if (typeof input !== "string" || !input.trim()) throw new Refused("inputBlendBad");
  const spelled = input.trim();
  if (!/\.blend$/i.test(spelled)) throw new Refused("inputBlendExt");
  let rel;
  if (isAbsolute(spelled)) {
    if (!underPath(spelled, base) || spelled === base) throw new Refused("inputBlendOutside", { path: clip(spelled) });
    rel = spelled.slice(base.length + 1);
  } else {
    rel = spelled;
  }
  const parts = rel.split(sep).filter((part) => part !== "");
  if (parts.length === 0) throw new Refused("inputBlendOutside", { path: clip(spelled) });
  if (parts.some((part) => part === "." || part === "..")) throw new Refused("inputBlendOutside", { path: clip(spelled) });
  return { base, parts, rel: parts.join("/") };
}

/**
 * The flags of one step of the input's descent: no link, and no block.
 *
 * `O_DIRECTORY` is deliberately NOT among them: with `O_NOFOLLOW`, Linux answers
 * `ENOTDIR` for a symlink (the link itself is not a directory) instead of the
 * `ELOOP` that says "this is a link", which would hide the link. The fstat after
 * the open proves the fd is a folder, and `O_NONBLOCK` means a FIFO planted
 * mid-path opens at once and is refused by that same fstat.
 */
const DESCENT_STEP_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_CLOEXEC;
/** The run base itself: this one IS known to be a folder, and a link is refused. */
const DESCENT_BASE_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_CLOEXEC;

/**
 * A run's own liveness marker, inside its run dir: `{pid, at}`, written `wx`.
 *
 * The admission lock the runner takes (`<pid>-<hex>.run.lock`) records a pid but
 * never WHICH run it belongs to, so it cannot answer "is THIS earlier run still
 * going". The marker can: it lives in the run dir, it is written before anything
 * of the run starts, and it is removed in the run's own `finally`.
 */
export const RUN_LIVE_MARKER = ".live";

/** One component below a directory fd: the path is `/proc/self/fd/<fd>/<name>`, so
 * the kernel starts from the fd that was already opened, never from a re-spelled
 * path. `O_NOFOLLOW` is about that last component only. */
const belowFd = (dirfd, name) => `/proc/self/fd/${dirfd}/${name}`;

/**
 * Refuse when the run that owns the folder at `dirfd` is still LIVE: its run dir
 * holds a `.live` marker naming a pid this host still answers for.
 *
 * Fail closed: a marker that cannot be opened, read or parsed is treated as a
 * live run too, because a run dir is never reused, so a marker that is there was
 * written by the run that owns it.
 */
function refuseLiveRun(dirfd, runId, d) {
  let fd;
  try {
    fd = openSync(belowFd(dirfd, RUN_LIVE_MARKER), DESCENT_STEP_FLAGS);
  } catch (error) {
    const code = error && error.code;
    if (code === "ENOENT" || code === "ENOTDIR") return;
    throw new Refused("inputBlendLive", { id: runId });
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > 4096) throw new Refused("inputBlendLive", { id: runId });
    const buf = Buffer.alloc(st.size);
    let total = 0;
    while (total < st.size) {
      const n = readSync(fd, buf, total, st.size - total, total);
      if (n <= 0) break;
      total += n;
    }
    let entry = null;
    try { entry = JSON.parse(buf.subarray(0, total).toString("utf8")); } catch { entry = null; }
    const pid = entry && Number(entry.pid);
    if (!Number.isInteger(pid) || pid <= 0) throw new Refused("inputBlendLive", { id: runId });
    if (d.pidAlive(pid)) throw new Refused("inputBlendLive", { id: runId });
  } catch (error) {
    if (error instanceof Refused) throw error;
    throw new Refused("inputBlendLive", { id: runId });
  } finally {
    try { closeSync(fd); } catch { /* closed */ }
  }
}

/**
 * Copy the input's BYTES into the run dir as input.blend, walking to it by
 * DIRECTORY FDS: the run base is opened `O_RDONLY|O_DIRECTORY|O_NOFOLLOW`, each
 * next component is opened as `/proc/self/fd/<dirfd>/<name>` with `O_NOFOLLOW`
 * (plus `O_DIRECTORY` for a folder), and each parent fd is closed on the way down.
 * The final file is opened `O_RDONLY|O_NOFOLLOW|O_NONBLOCK`, `fstat`ed (a regular
 * file, under the cap) and copied FROM THAT FD, so no path is ever re-resolved and
 * no component can be swapped for a link between a check and the read.
 *
 * A run that is still LIVE owns its output: its run dir's `.live` marker refuses
 * the copy.
 *
 * @returns {string} the copy's path (the only path that is bound and opened)
 */
function copyInputBlend(resolved, runDir, d) {
  const dest = join(runDir, "input.blend");
  const parts = resolved.parts;
  let dirfd = null;
  let source = null;
  let sink = null;
  let fileSize = null;
  let spelledAt = resolved.base;
  try {
    try {
      dirfd = openSync(resolved.base, DESCENT_BASE_FLAGS);
    } catch {
      throw new Refused("inputBlendBad");
    }
    for (let i = 0; i < parts.length; i++) {
      const last = i === parts.length - 1;
      spelledAt = join(spelledAt, parts[i]);
      let next;
      try {
        next = openSync(belowFd(dirfd, parts[i]), DESCENT_STEP_FLAGS);
      } catch (error) {
        // O_NOFOLLOW says ELOOP for a link, which is its own refusal.
        if (error && error.code === "ELOOP") throw new Refused("inputBlendLink", { path: clip(spelledAt) });
        throw new Refused("inputBlendBad");
      }
      closeSync(dirfd);
      dirfd = next;
      // The fd that was opened is the one that is judged: a folder on the way
      // down, a regular file at the end (a FIFO lands here and is refused).
      const st = fstatSync(dirfd);
      if (last) {
        if (!st.isFile()) throw new Refused("inputBlendBad");
        fileSize = st.size;
      } else {
        if (!st.isDirectory()) throw new Refused("inputBlendBad");
        // The first component under the base is the earlier run's own folder.
        if (i === 0) refuseLiveRun(dirfd, parts[0], d);
      }
    }
    if (fileSize > INPUT_BLEND_MAX_BYTES) throw new Refused("inputBlendTooLarge", { cap: formatBytes(INPUT_BLEND_MAX_BYTES) });
    source = dirfd;
    try {
      sink = openSync(dest, HOST_FILE_FLAGS, 0o600);
    } catch (error) {
      throw new Refused("runDirFailed", { reason: codeOf(error) });
    }
    const buf = Buffer.allocUnsafe(1024 * 1024);
    let total = 0;
    for (;;) {
      const n = readSync(source, buf, 0, buf.length, null);
      if (n <= 0) break;
      total += n;
      if (total > INPUT_BLEND_MAX_BYTES) throw new Refused("inputBlendTooLarge", { cap: formatBytes(INPUT_BLEND_MAX_BYTES) });
      writeSync(sink, buf, 0, n);
    }
  } finally {
    if (sink !== null) { try { closeSync(sink); } catch { /* closed */ } }
    // `source` is the fd the descent ended on; before that it is the folder it is
    // standing in, which the descent has not closed yet.
    const open = source !== null ? source : dirfd;
    if (open !== null) { try { closeSync(open); } catch { /* closed */ } }
  }
  return dest;
}

// ---------------------------------------------------------------------------
// The operator config, the tools and the admission rule
// ---------------------------------------------------------------------------

function resolveTools(d) {
  if (d.tools) {
    if (!d.tools.bwrap) throw new Refused("bwrapMissing");
    if (!d.tools.systemdRun) throw new Refused("systemdMissing");
    return {
      bwrap: d.tools.bwrap,
      systemdRun: d.tools.systemdRun,
      nice: d.tools.nice || null,
      ionice: d.tools.ionice || null,
      prlimit: d.tools.prlimit || null,
      systemctl: d.tools.systemctl || null,
    };
  }
  const bwrap = firstExisting(d.exists, BWRAP_CANDIDATES);
  if (!bwrap) throw new Refused("bwrapMissing");
  const systemdRun = firstExisting(d.exists, SYSTEMD_RUN_CANDIDATES);
  if (!systemdRun) throw new Refused("systemdMissing");
  return {
    bwrap,
    systemdRun,
    nice: firstExisting(d.exists, NICE_CANDIDATES),
    ionice: firstExisting(d.exists, IONICE_CANDIDATES),
    // One file may not grow past the out/ byte cap when prlimit can say so.
    prlimit: firstExisting(d.exists, PRLIMIT_CANDIDATES),
    // The unit is the runner's to clean up (nothing collects it), so systemctl is
    // looked for beside systemd-run; a host without it still runs, and only the
    // cleanup is skipped.
    systemctl: firstExisting(d.exists, SYSTEMCTL_CANDIDATES),
  };
}

const dedupeReads = (reads) => {
  const seen = new Set();
  const out = [];
  for (const r of reads) {
    const key = `${r.source}\u0000${r.dest}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(r);
  }
  return out;
};

/**
 * The interpreter's RESOLVED path, and the rule that makes it runnable.
 *
 * The jail runs and mounts the paths it is given, and it mounts a root at its
 * RESOLVED path (a stable name over a versioned Blender install is a symlink).
 * So the binary is resolved too, it must live inside a resolved folder the jail
 * mounts, and the RESOLVED path is what is both mounted and exec'd. Anything
 * else would be an exec of a path that does not exist inside the jail (Blender's
 * "error while loading shared libraries", exit 127).
 *
 * @returns {string} the resolved path to mount and run.
 */
function resolveInterpreter({ profile, binary, roots, rootPhrase, what, d }) {
  const section = profile === "cad-python" ? "cad" : "blender";
  if (!d.exists(binary)) throw new Refused("interpreterMissing", { profile, binary, section });
  let resolved;
  try {
    resolved = d.realpath(binary);
  } catch {
    throw new Refused("interpreterMissing", { profile, binary, section });
  }
  let regular = false;
  try { regular = !!d.stat(resolved).isFile(); } catch { regular = false; }
  if (!regular) throw new Refused("interpreterMissing", { profile, binary, section });
  if (!roots.some((root) => underPath(resolved, root))) {
    throw new Refused("interpreterOutside", { what, binary: resolved, root: rootPhrase, section });
  }
  return resolved;
}

/** The first path component that is hidden (`.ssh`, `.cache`), or null. */
function hiddenComponent(p) {
  const parts = String(p).split(sep).filter((part) => part !== "");
  return parts.find((part) => part.startsWith(".")) || null;
}

/**
 * What the profile runs, and what it may read: from the operator config only, and
 * only from the roots that config is allowed to name. `blender`'s install must
 * resolve under /opt or /usr/local; the CAD venv and its read-only inputs must
 * resolve under `cad.root`, a real folder that is not the home and carries no
 * hidden component. `blender` falls back to the default binary when the config is
 * missing or unusable, but ONLY if that binary exists; `cad-python` has no
 * default.
 */
function resolveTarget(profile, d, loaded = null) {
  const config = loaded || loadConfig({ env: d.env, ownUid: d.ownUid, openConfig: d.openConfig });
  if (profile.id === "cad-python") {
    if (!config.ok) {
      if (config.missing) throw new Refused("profileNotConfigured", { profile: profile.id, section: "cad", file: config.file });
      throw new Refused("configInvalid", { file: config.file, reason: config.reason });
    }
    const cad = config.config.cad;
    if (!cad || typeof cad !== "object" || Array.isArray(cad)) throw new Refused("profileNotConfigured", { profile: profile.id, section: "cad", file: config.file });
    const venvDir = typeof cad.venvDir === "string" && cad.venvDir.trim() ? cad.venvDir.trim() : null;
    const python = typeof cad.python === "string" && cad.python.trim() ? cad.python.trim() : null;
    if (!venvDir || !python) throw new Refused("configInvalid", { file: config.file, reason: "cad.venvDir and cad.python are both required" });
    const helperModule = typeof cad.helperModule === "string" && cad.helperModule.trim() ? cad.helperModule.trim() : "crow_cad";
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(helperModule)) throw new Refused("configInvalid", { file: config.file, reason: "cad.helperModule is not a Python module name" });
    const readOnlyPaths = Array.isArray(cad.readOnlyPaths) ? cad.readOnlyPaths.filter((p) => typeof p === "string" && p.trim()).map((p) => p.trim()) : [];
    // The one root this profile's binds must live under.
    const rootSpelled = typeof cad.root === "string" && cad.root.trim() ? cad.root.trim() : null;
    if (!rootSpelled) throw new Refused("cadRootMissing", { file: config.file });
    const cadRoot = resolveBindTarget(rootSpelled, { what: "the CAD root", env: d.env });
    for (const form of new Set([rootSpelled, cadRoot.source])) {
      const hidden = hiddenComponent(form);
      if (hidden) throw new Refused("cadRootHidden", { dir: clip(form), part: hidden });
    }
    const insideCadRoot = (what, target) => {
      if (!underPath(target.source, cadRoot.source)) throw new Refused("bindOutsideRoot", { what, path: clip(target.dest), root: clip(cadRoot.source) });
      return target;
    };
    if (!d.exists(python)) throw new Refused("interpreterMissing", { profile: profile.id, binary: python, section: "cad" });
    const venv = insideCadRoot("the CAD venv", resolveBindTarget(venvDir, { what: "the CAD venv", env: d.env }));
    const inputs = readOnlyPaths.map((p) => insideCadRoot("a CAD read-only input", resolveBindTarget(p, { what: "a CAD read-only input", env: d.env })));
    const resolvedPython = resolveInterpreter({
      profile: profile.id,
      binary: python,
      roots: [venv.source, ...inputs.map((r) => r.source)],
      rootPhrase: "the CAD venv and its CAD read-only inputs",
      what: "the CAD python",
      d,
    });
    if (!underPath(resolvedPython, cadRoot.source)) throw new Refused("bindOutsideRoot", { what: "the CAD python", path: clip(resolvedPython), root: clip(cadRoot.source) });
    // The venv and the python are mounted where they RESOLVE, because that is
    // where the interpreter looks for its own prefix and site-packages.
    const reads = dedupeReads([
      { source: venv.source, dest: venv.source },
      { source: resolvedPython, dest: resolvedPython },
      ...inputs,
    ]);
    return { binary: resolvedPython, reads, readOnlyPaths, helperModule };
  }
  let binary = DEFAULT_BLENDER_BINARY;
  let installDir = null;
  // A config that is PRESENT but is a link is a refusal, never a fallback: a
  // broken JSON is an operator typo the default binary may cover, redirected
  // credentials are not.
  if (config.ok === false && config.linked) throw new Refused("configInvalid", { file: config.file, reason: config.reason });
  if (config.ok && config.config.blender && typeof config.config.blender === "object" && !Array.isArray(config.config.blender)) {
    const cfgBinary = config.config.blender.binary;
    const cfgInstall = config.config.blender.installDir;
    if (typeof cfgBinary === "string" && cfgBinary.trim()) binary = cfgBinary.trim();
    if (typeof cfgInstall === "string" && cfgInstall.trim()) installDir = cfgInstall.trim();
  }
  // The install folder defaults to THAT binary's folder (never to the default
  // path's folder for a binary the operator put somewhere else).
  if (!installDir) installDir = dirname(binary);
  if (!d.exists(binary)) throw new Refused("interpreterMissing", { profile: profile.id, binary, section: "blender" });
  const install = resolveBindTarget(installDir, { what: "the Blender install", env: d.env });
  // A config may not point the jail at any folder it likes: an install under the
  // home or in a project would be a read-only bind into a jail for every run.
  const installRoots = d.installRoots && d.installRoots.length ? d.installRoots : BLENDER_INSTALL_ROOTS;
  if (!installRoots.some((root) => underPath(install.source, root))) throw new Refused("installDirOutside", { dir: clip(install.source) });
  const resolvedBinary = resolveInterpreter({
    profile: profile.id,
    binary,
    roots: [install.source],
    rootPhrase: `the Blender install folder (${install.source})`,
    what: "the Blender binary",
    d,
  });
  const reads = dedupeReads([
    { source: install.source, dest: install.source },
    { source: resolvedBinary, dest: resolvedBinary },
  ]);
  return { binary: resolvedBinary, reads };
}

function lockDirFor(runDir, env) {
  const xdg = typeof env.XDG_RUNTIME_DIR === "string" ? env.XDG_RUNTIME_DIR.trim() : "";
  if (xdg && isAbsolute(xdg)) return join(xdg, ADMISSION.lockDirName);
  return join(dirname(runDir), `.${ADMISSION.lockDirName}`);
}

/** The free memory the admission rule needs, in bytes. */
function readMemAvailable(d) {
  let text;
  try {
    text = d.readFile("/proc/meminfo");
  } catch (error) {
    throw new Refused("meminfoUnreadable", { reason: codeOf(error) });
  }
  const match = /^MemAvailable:\s+(\d+)\s*kB/m.exec(String(text));
  if (!match) throw new Refused("meminfoUnreadable", { reason: "MemAvailable is not in /proc/meminfo" });
  return Number(match[1]) * 1024;
}

/** Drop locks whose process is gone, and a start lock left behind by a dead run. */
function pruneStaleLocks(dir, d) {
  let names;
  try { names = readdirSync(dir); } catch { return; }
  for (const name of names) {
    if (name !== "start.lock" && !name.endsWith(".run.lock")) continue;
    const path = join(dir, name);
    let entry = null;
    try { entry = JSON.parse(readFileSync(path, "utf8")); } catch { entry = null; }
    const stale = name === "start.lock"
      ? (!entry || !Number.isFinite(entry.at) || d.clock() - entry.at > ADMISSION.startLockStaleMs)
      : (!entry || !Number.isFinite(entry.pid) || !d.pidAlive(entry.pid));
    if (stale) { try { unlinkSync(path); } catch { /* a peer pruned it */ } }
  }
}

/** Take the one-start-at-a-time lock, waiting a little. */
async function acquireStart(path, d) {
  const attempts = Math.max(1, Math.ceil(ADMISSION.startLockBudgetMs / 50) + 1);
  const startedAt = d.clock();
  for (let attempt = 0; attempt < attempts; attempt++) {
    let fd = null;
    try {
      fd = openSync(path, "wx", 0o600);
      writeFileSync(fd, JSON.stringify({ pid: process.pid, at: d.clock() }));
      closeSync(fd);
      return true;
    } catch (error) {
      if (fd !== null) { try { closeSync(fd); } catch { /* closed below */ } }
      if (error && error.code !== "EEXIST") return false;
    }
    if (d.clock() - startedAt >= ADMISSION.startLockBudgetMs) return false;
    await d.sleep(50);
  }
  return false;
}

/**
 * The admission rule (lim.sh): at most 5 jailed runs, ONE start at a time, and
 * at least 30 GB of free memory. Over the line, the result is a refusal telling
 * the caller to try later, never a run.
 */
async function admit({ runDir, d }) {
  const dir = lockDirFor(runDir, d.env);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
  } catch (error) {
    throw new Refused("runDirFailed", { reason: codeOf(error) });
  }
  pruneStaleLocks(dir, d);
  const startPath = join(dir, "start.lock");
  if (!(await acquireStart(startPath, d))) throw new Refused("busyStart");
  let startHeld = true;
  const releaseStart = () => {
    if (!startHeld) return;
    startHeld = false;
    try { unlinkSync(startPath); } catch { /* a peer pruned it */ }
  };
  try {
    const live = readdirSync(dir).filter((name) => name.endsWith(".run.lock"));
    if (live.length >= ADMISSION.maxConcurrentRuns) throw new Refused("busyRuns", { cap: ADMISSION.maxConcurrentRuns });
    const available = readMemAvailable(d);
    if (available < ADMISSION.minMemAvailableBytes) throw new Refused("lowMemory", { cap: formatBytes(ADMISSION.minMemAvailableBytes) });
    const lockPath = join(dir, `blender-${process.pid}-${randomBytes(3).toString("hex")}.run.lock`);
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, at: d.clock() }), { mode: 0o600, flag: "wx" });
    let held = true;
    return {
      releaseStart,
      release() {
        if (!held) return;
        held = false;
        try { unlinkSync(lockPath); } catch { /* already gone */ }
        releaseStart();
      },
    };
  } catch (error) {
    releaseStart();
    if (error instanceof Refused) throw error;
    throw new Refused("runDirFailed", { reason: codeOf(error) });
  }
}

// ---------------------------------------------------------------------------
// The scope's memory: peak, the OOM counter and the CPU quota
// ---------------------------------------------------------------------------

/** The cgroup folders a `systemd-run --user --scope` unit may land in. */
function scopeCgroupCandidates(unit, uid) {
  const user = `/sys/fs/cgroup/user.slice/user-${uid}.slice`;
  return [
    `${user}/user@${uid}.service/app.slice/${unit}`,
    `${user}/user@${uid}.service/${unit}`,
    `${user}/${unit}`,
    `/sys/fs/cgroup/${unit}`,
  ];
}

/**
 * Read the scope's memory once: the peak, the kernel's oom counters, and the CPU
 * quota the kernel is really enforcing (`cpu.max`, read on the HOST side: /sys is
 * not mounted in the jail).
 *
 * `memory.peak` is null when nothing could be read, never a guess. The oom
 * counters are the kernel's own record of a kill (`oom_kill`, and `oom` for the
 * cgroup being out of memory), which is what makes a run OOM even when the exit
 * status carries no signal the runner can see.
 */
function readScope(d, unit, state) {
  const bases = scopeCgroupCandidates(unit, d.uid);
  const read = (name) => {
    for (const base of [...(state.cgroup ? [state.cgroup] : []), ...bases]) {
      try { return { base, text: String(d.readFile(join(base, name))) }; } catch { /* gone or not there */ }
    }
    return null;
  };
  const peak = read("memory.peak");
  if (peak) {
    state.cgroup = peak.base;
    const value = Number(peak.text.trim());
    if (Number.isFinite(value) && value >= 0) state.peak = state.peak === null ? value : Math.max(state.peak, value);
  }
  const events = read("memory.events");
  if (events && /^(?:oom|oom_kill|oom_group_kill)\s+[1-9]/m.test(events.text)) state.oom = true;
  const cpu = read("cpu.max");
  if (cpu) {
    const text = cpu.text.trim();
    if (/^\d+\s+\d+$/.test(text)) state.cpuMax = text;
  }
}

/**
 * Ask systemd how the scope ended: the second source for a kernel OOM kill, and
 * the CPU quota when the cgroup's own `cpu.max` could not be read.
 *
 * The cgroup directory goes away with the scope's last process, even though the
 * unit itself stays loaded (nothing collects it) until the runner resets it, so
 * the final `memory.events` read can find nothing at all. The unit's own
 * `Result` does not disappear: it stays until `reset-failed`, and `oom-kill`
 * there is the same kill the kernel counted (`crow-jailed-...scope: Failed with
 * result 'oom-kill'` in the user journal). Either source saying OOM makes the
 * run an OOM; a peak no cgroup reading could give falls back to the unit's own
 * `MemoryPeak`.
 *
 * Best effort, like the cleanup: no systemctl, no answer, no throw. Called
 * after the process exited and BEFORE the unit is stopped and reset.
 */
async function readUnitResult({ tools, unit, d, state }) {
  if (!tools || !tools.systemctl || typeof d.exec !== "function") return;
  const env = scopeEnv(d.env);
  const show = async (property) => {
    try {
      const out = await d.exec([tools.systemctl, "--user", "show", "-p", property, "--value", unit], { env, timeoutMs: 5000 });
      if (!out || out.startError) return null;
      if (Number.isInteger(out.exitCode) && out.exitCode !== 0) return null;
      return String(out.stdout ?? "").trim();
    } catch {
      return null;
    }
  };
  if (!state.oom) {
    const result = await show("Result");
    if (result === "oom-kill") state.oom = true;
  }
  if (state.peak === null) {
    // `systemctl show` prints a size property as plain bytes; an unknown unit is
    // empty, and no reading of anything else is a peak.
    const peak = await show("MemoryPeak");
    if (peak && /^\d+$/.test(peak) && Number.isFinite(Number(peak))) state.peak = Number(peak);
  }
  if (state.cpuMax === null) {
    const quota = await show("CPUQuotaPerSecUSec");
    if (quota && /^\d+$/.test(quota) && Number.isFinite(Number(quota))) state.cpuQuotaPerSecUSec = Number(quota);
  }
}

/**
 * Poll the scope while the run is live. The caller takes one more reading with
 * readScope (never through this loop) once the process has exited, and only then
 * releases the unit: that reading is the one that sees a kernel OOM kill, and it
 * works because nothing collects the cgroup behind the runner's back (see
 * ./jail.mjs). Everything that reads the scope goes through readScope, so the
 * last reading is the same judgement as every live one.
 */
async function pollScope(d, unit, state, stop) {
  do {
    readScope(d, unit, state);
    if (stop()) break;
    await d.sleep(d.pollMs);
  } while (!stop());
}

/**
 * Stop the scope and clear its failed state: the unit is the runner's own (the
 * argv asks systemd not to collect it, so the final reading has something to
 * read). Best effort, and only when a systemctl was found; never a throw.
 */
async function releaseUnit(tools, unit, d) {
  if (d.stopUnit) {
    await d.stopUnit(unit);
    return;
  }
  if (!tools || !tools.systemctl) return;
  // The same two names systemd-run itself needs: without them systemctl cannot
  // reach the user manager, and the unit would stay loaded (and failed).
  const env = scopeEnv(d.env);
  for (const args of [["--user", "stop", unit], ["--user", "reset-failed", unit]]) {
    try { await d.exec([tools.systemctl, ...args], { env, timeoutMs: 5000 }); } catch { /* best effort */ }
  }
}

// ---------------------------------------------------------------------------
// out/: what a run may leave behind
// ---------------------------------------------------------------------------

/**
 * Open one entry of out/ the only way the host ever reads one: `O_RDONLY` with
 * `O_NOFOLLOW` and `O_NONBLOCK`, then fstat'ed as a regular file. A FIFO opens at
 * once under O_NONBLOCK and is refused by the fstat, so a planted FIFO can never
 * hang the runner.
 *
 * @returns {{fd: number, size: number}|null}
 */
function openOutEntry(path) {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_CLOEXEC);
  } catch {
    return null;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      closeSync(fd);
      return null;
    }
    return { fd, size: st.size };
  } catch {
    try { closeSync(fd); } catch { /* closed */ }
    return null;
  }
}

/** One of out/'s files by name, read from a checked fd, or null. */
function readOutText(outDir, relPath) {
  const opened = openOutEntry(join(outDir, relPath));
  if (!opened) return null;
  try {
    if (opened.size > OUT_JSON_MAX_BYTES) return null;
    const buf = Buffer.alloc(opened.size);
    let total = 0;
    while (total < opened.size) {
      const n = readSync(opened.fd, buf, total, opened.size - total, total);
      if (n <= 0) break;
      total += n;
    }
    return buf.subarray(0, total).toString("utf8");
  } catch {
    return null;
  } finally {
    try { closeSync(opened.fd); } catch { /* closed */ }
  }
}

/** Delete one entry of out/, whatever it is (a link is unlinked, never followed). */
function removeOutEntry(path) {
  try { rmSync(path, { recursive: true, force: true }); } catch { /* best effort */ }
}

/**
 * What a run left in out/: the regular files (with their sizes), and every entry
 * that is NOT kept, each removed and named.
 *
 * Only `isFile()` and `isDirectory()` are kept. A symlink, a FIFO, a socket and a
 * device are deleted and reported; a folder deeper than OUT_DEPTH_MAX is removed
 * whole with everything under it, and reported, because an unbounded tree is how
 * a run fills a disk a file at a time.
 */
function inspectOut(dir, { depth = 0, prefix = "" } = {}, acc = { files: [], removed: [], totalBytes: 0 }) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return acc;
  }
  for (const entry of entries) {
    const abs = join(dir, entry.name);
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    let st;
    try {
      st = lstatSync(abs);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) {
      removeOutEntry(abs);
      acc.removed.push({ path: rel, kind: "symlink" });
      continue;
    }
    if (st.isDirectory()) {
      if (depth + 1 > OUT_DEPTH_MAX) {
        removeOutEntry(abs);
        acc.removed.push({ path: rel, kind: "depth" });
        continue;
      }
      inspectOut(abs, { depth: depth + 1, prefix: rel }, acc);
      continue;
    }
    if (!st.isFile()) {
      removeOutEntry(abs);
      acc.removed.push({ path: rel, kind: "special" });
      continue;
    }
    const opened = openOutEntry(abs);
    if (!opened) {
      removeOutEntry(abs);
      acc.removed.push({ path: rel, kind: "special" });
      continue;
    }
    try { closeSync(opened.fd); } catch { /* closed */ }
    acc.files.push({ path: rel, size: opened.size });
    acc.totalBytes += opened.size;
  }
  return acc;
}

/** An operation's own output contract, checked after a clean exit. */
function checkOutputs({ profile, op }, outDir, info) {
  const has = (name) => info.files.some((f) => f.path === name);
  const readJson = (name) => JSON.parse(readOutText(outDir, name));
  if (profile.id === "blender" && op === "still" && !has("still.png")) return { message: say("stillMissing") };
  if (profile.id === "blender" && op === "scene_info") {
    if (!has("scene_info.json")) return { message: say("sceneInfoMissing") };
    try { return { extra: { scene: readJson("scene_info.json") } }; } catch { return { message: say("sceneInfoMissing") }; }
  }
  if (profile.id === "blender" && op === "check") {
    if (!has("check.json")) return { message: say("checkMissing") };
    let report;
    try { report = readJson("check.json"); } catch { return { message: say("checkInvalid") }; }
    if (!report || typeof report !== "object" || typeof report.pass !== "boolean" || !Array.isArray(report.findings)) return { message: say("checkInvalid") };
    const check = { pass: report.pass, findings: report.findings };
    return report.pass ? { extra: { check } } : { message: say("checkFailed"), extra: { check } };
  }
  if (profile.id === "cad-python" && op === "schema") {
    if (!has("schema.json")) return { message: say("schemaMissing") };
    try { return { extra: { schema: readJson("schema.json") } }; } catch { return { message: say("schemaMissing") } };
  }
  if (profile.id === "cad-python" && op === "build" && info.files.length === 0) return { message: say("buildEmpty") };
  return {};
}

// ---------------------------------------------------------------------------
// The run itself
// ---------------------------------------------------------------------------

/**
 * Mark this run LIVE for as long as it runs, and hand back the marker's path.
 *
 * The marker is `<runDir>/.live`, holding this process's pid, created `wx` at the
 * start of the run and removed in the `finally` of planRun. It is what the input
 * .blend rule reads: an earlier run that is still going owns its own output, so
 * its files are never copied out from under it.
 */
function markRunLive(runDir, d) {
  const path = join(runDir, RUN_LIVE_MARKER);
  try {
    writeHostFile(path, JSON.stringify({ pid: process.pid, at: d.clock() }));
  } catch (error) {
    throw new Refused("runDirFailed", { reason: codeOf(error) });
  }
  return path;
}

async function planRun(prepared, input, d, ctx, loaded) {
  // This run is LIVE from here until it is done, whatever it ends as.
  const livePath = markRunLive(prepared.runDir, d);
  try {
    return await planRunBody(prepared, input, d, ctx, loaded);
  } finally {
    try { unlinkSync(livePath); } catch { /* already gone */ }
  }
}

async function planRunBody(prepared, input, d, ctx, loaded) {
  const { runDir, outDir, base } = prepared;
  const profile = profileOf(ctx.profile);
  const op = opOf(profile, ctx.op);
  validateDevice(input.device);
  const scriptText = validateScriptText(input.scriptText, profile, op);
  ctx.scriptText = scriptText;
  const args = validateArgs(profile, op, input.args);
  const limits = validateLimits(profile, op, input.limits, loaded);
  const inputBlend = resolveInputBlend(input.inputBlend, profile, base);

  // 2. The scanner runs before anything is written or started.
  const scan = typeof d.scan === "function" ? d.scan : scanScript;
  const findings = await scan(scriptText, profile.id);
  if (Array.isArray(findings) && findings.length > 0) throw new Refused("scanFlagged", {}, { findings });

  const target = resolveTarget({ id: profile.id, ops: profile.ops }, d, loaded);
  const tools = resolveTools(d);
  // The filter first: a host without one never starts a run at all.
  const filter = buildFilter(d);
  const notes = [];
  if (!tools.prlimit) {
    notes.push(`prlimit is not installed, so no RLIMIT_FSIZE was set: one file in out/ is bounded only by the out/ byte cap (${formatBytes(OUTPUT_CAPS.maxBytes)}).`);
  }
  const gate = await admit({ runDir, d });
  try {
    const scriptPath = join(runDir, "script.py");
    const driverPath = profile.id === "cad-python" ? join(runDir, "driver.py") : null;
    const text = profile.id === "blender"
      ? blenderScriptText({ op, args, callerText: scriptText })
      : scriptText;
    // The input's bytes are COPIED here, after the scan: the jail binds the copy,
    // never a path the caller spelled.
    const boundBlend = inputBlend ? copyInputBlend(inputBlend, runDir, d) : null;
    try {
      writeHostFile(scriptPath, text);
      if (driverPath) writeHostFile(driverPath, cadDriverText({ op, readOnlyPaths: target.readOnlyPaths, helperModule: target.helperModule }));
    } catch (error) {
      throw new Refused("runDirFailed", { reason: codeOf(error) });
    }
    const command = jailCommand({ profile: profile.id, binary: target.binary, op, scriptPath, driverPath, inputBlend: boundBlend });
    const bwrapArgs = jailArgs({ runDir, outDir, scriptPath, driverPath, inputBlend: boundBlend, reads: target.reads, command, seccompFd: SECCOMP_CHILD_FD });
    const argv = wrapLimited(bwrapArgs, { tools, limits, unit: d.unit });

    ctx.startedAt = d.clock();
    const polled = { peak: null, oom: false, cgroup: null, cpuMax: null, cpuQuotaPerSecUSec: null };
    let stop = false;
    let poller = null;
    let startedScope = false;
    try {
      let running;
      try {
        running = d.spawn(argv, { env: scopeEnv(d.env), cwd: runDir, timeoutMs: limits.wallMs, caller: ctx.caller, seccomp: filter });
        startedScope = true;
      } catch (error) {
        throw new Refused("startFailed", { reason: codeOf(error) });
      }
      poller = pollScope(d, d.unit, polled, () => stop).catch(() => {});
      gate.releaseStart();
      let proc;
      try {
        proc = await running;
      } catch (error) {
        stop = true;
        await poller;
        throw new Refused("startFailed", { reason: codeOf(error) });
      }
      stop = true;
      await poller;
      // The run has ended and the unit is still loaded, so this is the reading
      // that sees a kernel OOM kill: `--collect` is gone from the argv (nothing
      // removes the cgroup before it is read), and the unit is released below.
      readScope(d, d.unit, polled);
      if (proc && proc.startError) throw new Refused("startFailed", { reason: codeOf(proc.startError) });
      // The cgroup directory can still be gone already (it disappears with the
      // scope's last process, while the unit stays loaded), so systemd's own
      // record of the unit is asked too, BEFORE the unit is stopped and reset.
      await readUnitResult({ tools, unit: d.unit, d, state: polled });
      const wallMs = Math.max(0, d.clock() - ctx.startedAt);
      return finishRun({ runDir, outDir, base, profile, op, proc, wallMs, polled, ctx, notes });
    } finally {
      stop = true;
      if (poller) await poller;
      if (startedScope) await releaseUnit(tools, d.unit, d);
    }
  } finally {
    gate.release();
  }
}

/**
 * The seccomp filter's bytes, or a refusal. There is no unfiltered tier: a host
 * whose architecture has no table, or whose program cannot be built, does not run.
 */
function buildFilter(d) {
  let supported = false;
  try { supported = d.seccompSupported() === true; } catch { supported = false; }
  if (!supported) throw new Refused("seccompUnsupported", { arch: process.arch });
  let program;
  try {
    program = d.buildSeccompProgram();
  } catch (error) {
    throw new Refused("seccompUnavailable", { reason: codeOf(error) });
  }
  if (!Buffer.isBuffer(program) || program.length < 8) throw new Refused("seccompUnavailable", { reason: "the program is empty" });
  return program;
}

function finishRun({ runDir, outDir, base, profile, op, proc, wallMs, polled, ctx, notes = [] }) {
  const log = stripControl([proc.stdout, proc.stderr].filter(Boolean).join("\n"));
  try { writeHostFile(join(runDir, "log.txt"), capTail(log, LOG_CAP_BYTES)); } catch { /* the run dir is the caller's */ }
  const info = inspectOut(outDir);
  const findings = info.removed.map((entry) => ({
    rule: entry.kind === "symlink" ? "out-symlink" : entry.kind === "depth" ? "out-depth" : "out-special",
    path: entry.path,
  }));
  const firstOf = (kind) => info.removed.find((entry) => entry.kind === kind);
  let status = "ok";
  let message = null;
  let cap = null;
  if (proc.timedOut) status = "timeout";
  else if (polled.oom) status = "oom";
  else if (proc.exitCode !== 0 || proc.signal) status = "failed";
  // What out/ holds is judged whatever the run's exit status: an entry that is not
  // a regular file or a folder is never the next run's input.
  const symlink = firstOf("symlink");
  const special = firstOf("special");
  const depth = firstOf("depth");
  // A file that reached the per-file `RLIMIT_FSIZE` was cut off by the kernel, and
  // a file that ends exactly at the cap cannot be told apart from one that was cut
  // off there: either way its output is incomplete, so the run fails and the cap
  // is named instead of being reported as an ok run.
  const atFileCap = info.files.find((entry) => entry.size === OUTPUT_CAPS.maxBytes);
  if (symlink) {
    status = "failed";
    cap = "symlink";
    message = say("outSymlink", { path: symlink.path });
  } else if (special) {
    status = "failed";
    cap = "special";
    message = say("outSpecial", { path: special.path });
  } else if (depth) {
    status = "failed";
    cap = "depth";
    message = say("outDepth", { cap: OUT_DEPTH_MAX });
  } else if (atFileCap) {
    status = "failed";
    cap = "perFile";
    message = say("outCapFile", { cap: formatBytes(OUTPUT_CAPS.maxBytes) });
  } else if (status === "ok" && info.files.length > OUTPUT_CAPS.maxFiles) {
    status = "failed";
    cap = "files";
    message = say("outCapFiles", { cap: OUTPUT_CAPS.maxFiles });
  } else if (status === "ok" && info.totalBytes > OUTPUT_CAPS.maxBytes) {
    status = "failed";
    cap = "bytes";
    message = say("outCapBytes", { cap: OUTPUT_CAPS.maxBytes });
  }
  const extra = status === "ok" ? checkOutputs({ profile, op }, outDir, info) : {};
  if (extra.message) {
    status = "failed";
    message = extra.message;
  }
  const result = {
    status,
    message,
    cap,
    exitCode: proc.exitCode === undefined ? null : proc.exitCode,
    wallMs,
    peakRssBytes: polled.peak,
    cpuMax: polled.cpuMax,
    cpuQuotaPerSecUSec: polled.cpuQuotaPerSecUSec,
    files: info.files,
    notes,
    logTail: capTail(log, LOG_TAIL_CHARS),
    findings,
    profile: profile.id,
    op,
    caller: ctx.caller,
    runBase: base,
    runId: ctx.runId,
    runDir,
    ...(extra.extra || {}),
  };
  try { writeHostFile(join(runDir, "result.json"), `${JSON.stringify(result, null, 2)}\n`); } catch { /* see above */ }
  return result;
}

/** A refusal as a result: result.json in the run dir, one line in the refusal log. */
function refusalResult(refused, ctx, d) {
  const result = {
    status: "refused",
    message: say(refused.key, refused.vars),
    cap: null,
    exitCode: null,
    wallMs: null,
    peakRssBytes: null,
    cpuMax: null,
    cpuQuotaPerSecUSec: null,
    files: [],
    notes: [],
    logTail: "",
    findings: refused.findings,
    profile: ctx.profile || null,
    op: ctx.op || null,
    caller: ctx.caller,
    runBase: ctx.runBase,
    runId: ctx.runId,
    runDir: ctx.runDir,
  };
  if (ctx.runDir) {
    try { writeHostFile(join(ctx.runDir, "result.json"), `${JSON.stringify(result, null, 2)}\n`); } catch { /* nothing to write into */ }
  }
  appendRefusal({
    time: new Date(d.clock()).toISOString(),
    caller: ctx.caller,
    profile: ctx.profile || null,
    op: ctx.op || null,
    findings: result.findings,
    sha256: sha256(ctx.scriptText),
  }, { env: d.env });
  return result;
}