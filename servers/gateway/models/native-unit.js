/**
 * The native model runtime under its OWN transient user (C6, Revision 1; flag
 * `CROW_NATIVE_RUNTIME_UNIT=1`, off otherwise).
 *
 * WHY. llama.cpp's HTTP server sets SO_REUSEPORT, and the kernel admits a socket
 * into a reuseport group only when its effective uid equals the group's first
 * socket's. Run in-process, llama-server has the gateway's uid — which every bot
 * also has — so a bot on the host network could join the model's port and be
 * handed connections. Run under another uid, no gateway-uid process can ever join.
 *
 * HOW. The gateway runs unprivileged (NoNewPrivileges, no capabilities), so it
 * cannot switch uid itself. Instead:
 *   - a template unit `crow-native@<port>.service` (scripts/ops/native-runtime/)
 *     with `DynamicUser=yes`: EVERY unit gets its own transient uid from systemd's
 *     dynamic range, so units cannot join each other's reuseport groups either.
 *     It sees the model blobs and the runtime binaries only through read-only bind
 *     mounts, and runs a fixed root-owned wrapper;
 *   - the request reaches the wrapper as DATA, never as environment: this module
 *     writes `<CROW_HOME>/native-units/<port>.args` (dir 0700, file 0600, atomic),
 *     the unit passes it as a credential (`LoadCredential=args:…`), and the wrapper
 *     parses six keys out of it and execs llama-server under `env -i`. (An
 *     EnvironmentFile could set LD_PRELOAD/LD_AUDIT, which run inside /bin/sh before
 *     any check, or llama.cpp's LLAMA_ARG_* / LLAMA_API_KEY, which set flags the
 *     command line never names.)
 *   - a polkit rule lets the gateway's user start/stop/restart exactly
 *     `crow-native@181NN.service`, nothing else;
 *   - the launch is ALWAYS `systemctl restart`, so a unit an earlier (crashed)
 *     gateway left running is replaced, never adopted;
 *   - after the launch the gateway VERIFIES what runs: /proc/<MainPID>/status has
 *     one uid in the dynamic range (that uid is the handle's), /proc/<MainPID>/cgroup
 *     is the unit's, and /proc/<MainPID>/cmdline is exactly the argv it planned —
 *     any mismatch stops the unit;
 *   - it supervises by polling MainPID; a stop that fails leaves a TOMBSTONE (the
 *     handle stays visible to the listener rule, which refuses its port, until
 *     MainPID reads 0).
 *
 * FAIL CLOSED. With the flag set, an input the unit cannot express (an adopted
 * model outside the blob dir, a runtime override outside the runtimes dir, another
 * host, a port outside the native pool, an unknown flag), a failing systemctl or a
 * failed verification refuses the start. There is never an in-process fallback.
 *
 * Every host call goes through `execFile(cmd, args) => Promise<{stdout}>` and a
 * `procRoot`, so tests never run systemctl or read a real process.
 */

import { execFile as execFileCb } from "node:child_process";
import {
  chmodSync,
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { basename, isAbsolute, join, normalize, relative, sep } from "node:path";

import { resolveCrowHome } from "../../shared/crow-home.js";
import { renderLaunchArgs } from "./launch.js";

export const NATIVE_RUNTIME_UNIT_ENV = "CROW_NATIVE_RUNTIME_UNIT";
/** Where the unit binds the runtimes and blobs (the wrapper's NATIVE_ROOT). */
export const NATIVE_ROOT = "/run/crow-native";
/** The native port pool (state.js), and the only ports the polkit rule names. */
export const NATIVE_PORT_MIN = 18100;
export const NATIVE_PORT_MAX = 18199;

/**
 * systemd's dynamic-user uid range — the build defaults DYNAMIC_UID_MIN 61184 and
 * DYNAMIC_UID_MAX 65519 (meson options `dynamic-uid-min`/`dynamic-uid-max`; the
 * same 0xEF00..0xFFEF on every mainstream distro build). A DynamicUser= unit runs
 * as a uid from this range, allocated to THAT unit alone for as long as it runs.
 * The listener rule refuses any socket of a uid in this range that no live native
 * unit handle accounts for, flag on or off (local-model-servers.js).
 */
export const DYNAMIC_UID_MIN = 61184;
export const DYNAMIC_UID_MAX = 65519;
export function isDynamicUid(uid) {
  return Number.isInteger(uid) && uid >= DYNAMIC_UID_MIN && uid <= DYNAMIC_UID_MAX;
}

/** The flag: `CROW_NATIVE_RUNTIME_UNIT=1` is on; anything else is off. */
export function nativeRuntimeUnit(env = process.env) {
  const v = env && env[NATIVE_RUNTIME_UNIT_ENV];
  return typeof v === "string" && v.trim() === "1";
}

// ---------------------------------------------------------------------------
// The flag allow-list (mirrored, item for item, by native-launch.sh)
// ---------------------------------------------------------------------------

/** Long flags that take a NUMBER (a leading "-" is allowed only for a number, M1).
 * Sources: launch.js `renderLaunchArgs` (ctx, ngl, parallel, spec.draft_n_max,
 * sampling), the catalog's `extra_args` (--reasoning-budget, -b, -ub), threads. */
export const NATIVE_NUMERIC_FLAGS = Object.freeze([
  "--ctx-size",
  "--n-gpu-layers",
  "--parallel",
  "--spec-draft-n-max",
  "--temp",
  "--top-p",
  "--top-k",
  "--min-p",
  "--presence-penalty",
  "--reasoning-budget",
  "--batch-size",
  "--ubatch-size",
  "--threads",
  "--threads-batch",
]);
/** Long flags that take a WORD (never starting with "-"). Sources: runtime.js
 * `buildLlamaServerArgs` (--alias), launch.js (flash_attn, kv_type, spec.type), the
 * catalog's `extra_args` (--pooling). */
export const NATIVE_TEXT_FLAGS = Object.freeze([
  "--alias",
  "--flash-attn",
  "--cache-type-k",
  "--cache-type-v",
  "--spec-type",
  "--pooling",
]);
export const NATIVE_VALUE_FLAGS = Object.freeze([...NATIVE_NUMERIC_FLAGS, ...NATIVE_TEXT_FLAGS]);
/** Long flags that take no value. Sources: launch.js (--no-mmap, --no-op-offload,
 * --jinja), gpu-orchestrator.js task flags (--embedding, --reranking). */
export const NATIVE_BOOL_FLAGS = Object.freeze(["--jinja", "--no-mmap", "--no-op-offload", "--embedding", "--reranking"]);

/** The short (or alternate) spellings the gateway's argv builders emit. */
const FLAG_ALIASES = Object.freeze({
  "-c": "--ctx-size",
  "-ngl": "--n-gpu-layers",
  "-fa": "--flash-attn",
  "-np": "--parallel",
  "-ctk": "--cache-type-k",
  "-ctv": "--cache-type-v",
  "-b": "--batch-size",
  "-ub": "--ubatch-size",
  "-t": "--threads",
  "-tb": "--threads-batch",
  "--embeddings": "--embedding",
});

const NUMERIC_SET = new Set(NATIVE_NUMERIC_FLAGS);
const VALUE_SET = new Set(NATIVE_VALUE_FLAGS);
const BOOL_SET = new Set(NATIVE_BOOL_FLAGS);
const NAME_RE = /^[A-Za-z0-9._-]+$/;
const VALUE_RE = /^[A-Za-z0-9._:-]+$/;
/** A number as the wrapper accepts one after a leading "-": digits, one optional
 * inner dot. */
const NUMBER_RE = /^[0-9]+(?:\.[0-9]+)?$/;
/** The binary shapes a release extracts to, keyed by the CROW_NATIVE_BIN_SHAPE value
 * the wrapper takes (it uses exactly the shape the plan chose, never a guess of its
 * own). `nested` is the real layout of the pinned ubuntu tarballs (b10068 extracts to
 * `llama-b10068/llama-server`, its .so files beside it): ONLY `llama-<release>` with
 * the same validated release name, never a free-form directory. */
const BIN_SHAPES = Object.freeze({
  top: () => ["llama-server"],
  build: () => ["build", "bin", "llama-server"],
  nested: (release) => [`llama-${release}`, "llama-server"],
});

function refused(message) {
  return Object.assign(new Error(`native unit: ${message}`), { code: "NATIVE_UNIT_REFUSED" });
}

/** A file or directory name the wrapper accepts: `[A-Za-z0-9._-]+`, no `..`. */
function nameOk(v) {
  return typeof v === "string" && NAME_RE.test(v) && !v.includes("..") && v !== ".";
}

/** A flag value the wrapper accepts (M1: a leading "-" only for a numeric flag's number). */
function valueOk(flag, value) {
  if (typeof value !== "string" || !VALUE_RE.test(value)) return false;
  if (!value.startsWith("-")) return true;
  return NUMERIC_SET.has(flag) && NUMBER_RE.test(value.slice(1));
}

/**
 * Translate a llama-server argv tail (everything after the identity flags the
 * wrapper sets itself) into the `--flag[=value]` items CROW_NATIVE_ARGS carries.
 * Throws NATIVE_UNIT_REFUSED on any flag outside the allow-list or any value
 * the wrapper would refuse.
 */
export function translateLaunchArgs(argv) {
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    const tok = String(argv[i]);
    const eq = tok.startsWith("--") ? tok.indexOf("=") : -1;
    const rawFlag = eq > 0 ? tok.slice(0, eq) : tok;
    const flag = FLAG_ALIASES[rawFlag] || rawFlag;
    if (BOOL_SET.has(flag)) {
      if (eq > 0) throw refused(`flag ${flag} takes no value`);
      out.push(flag);
      continue;
    }
    if (!VALUE_SET.has(flag)) throw refused(`flag ${JSON.stringify(rawFlag)} is not on the native unit's allow-list`);
    let value;
    if (eq > 0) value = tok.slice(eq + 1);
    else {
      if (i + 1 >= argv.length) throw refused(`flag ${flag} has no value`);
      value = String(argv[++i]);
    }
    if (!valueOk(flag, value)) throw refused(`the value of ${flag} is not one the launcher accepts`);
    out.push(`${flag}=${value}`);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Names, paths, systemctl argv, /proc parsing
// ---------------------------------------------------------------------------

/** `crow-native@<port>.service` — the native pool 18100-18199 only (I3), the
 * same `^crow-native@181[0-9]{2}\.service$` the polkit rule allows. */
export function nativeUnitName(port) {
  if (!Number.isInteger(port) || port < NATIVE_PORT_MIN || port > NATIVE_PORT_MAX) {
    throw refused(`port ${port} is not in the native pool ${NATIVE_PORT_MIN}-${NATIVE_PORT_MAX}`);
  }
  return `crow-native@${port}.service`;
}

export function nativeUnitArgsDir(crowHome) { return join(crowHome, "native-units"); }
export function nativeUnitArgsPath(crowHome, port) { return join(nativeUnitArgsDir(crowHome), `${port}.args`); }

export const systemctlRestartArgs = (unit) => ["--no-ask-password", "restart", unit];
export const systemctlStopArgs = (unit) => ["--no-ask-password", "stop", unit];
export const systemctlShowMainPidArgs = (unit) => ["show", "-p", "MainPID", "--value", unit];

/** `systemctl show -p MainPID --value` output -> a pid > 1. 0, empty or anything
 * else is an error (the unit has no running main process). */
export function parseMainPid(stdout) {
  const t = String(stdout ?? "").trim();
  if (!/^\d+$/.test(t) || Number(t) <= 1) {
    throw Object.assign(new Error(`native unit: no MainPID (systemctl said ${JSON.stringify(t)})`), { code: "NATIVE_UNIT_NO_PID" });
  }
  return Number(t);
}

/** The ONE uid of a `/proc/<pid>/status` (real = effective = saved = fs), or null. */
export function parseProcStatusUid(text) {
  const m = /^Uid:\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s*$/m.exec(String(text ?? ""));
  if (!m) return null;
  const [r, e, s, f] = m.slice(1).map(Number);
  return r === e && e === s && s === f ? r : null;
}

/** Does a `/proc/<pid>/cgroup` name `crow-native@<port>.service` as the process's own cgroup? */
export function cgroupIsUnit(text, port) {
  return new RegExp(`/crow-native@${Number(port)}\\.service(?:/|$)`, "m").test(String(text ?? ""));
}

/** The repo's default execFile seam: `(cmd, args) => Promise<{stdout, stderr}>`. */
export function defaultExecFile(cmd, args, { timeout = 60_000 } = {}) {
  return new Promise((resolveP, reject) => {
    execFileCb(cmd, args, { timeout, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(Object.assign(err, { stdout, stderr }));
      else resolveP({ stdout, stderr });
    });
  });
}

// ---------------------------------------------------------------------------
// The plan: everything the args file says, judged before anything runs
// ---------------------------------------------------------------------------

/** `child` relative to `root` as segments, or null when it is not strictly inside. */
function segmentsUnder(root, child) {
  if (typeof child !== "string" || !isAbsolute(child)) return null;
  const rel = relative(root, normalize(child));
  if (!rel || isAbsolute(rel)) return null;
  const segs = rel.split(sep);
  if (segs.includes("..")) return null;
  return segs;
}

/**
 * Turn startModel's inputs into the unit's args file and the argv the wrapper will
 * exec. Throws NATIVE_UNIT_REFUSED for anything the fixed unit and wrapper cannot
 * express. Pure (no host reads).
 */
export function planNativeUnit({ binPath, ggufPath, alias, port, host = "127.0.0.1", launch = null, extraArgs = [], crowHome }) {
  if (typeof crowHome !== "string" || !isAbsolute(crowHome)) throw refused("CROW_HOME is not an absolute path");
  const unit = nativeUnitName(port);
  if (host !== "127.0.0.1") throw refused(`host ${host}: the unit always binds 127.0.0.1`);
  const dataDir = join(crowHome, "data");

  // The runtime binary: <CROW_HOME>/data/runtimes/llamacpp/<release>/<a known shape>.
  const runtimesRoot = join(dataDir, "runtimes", "llamacpp");
  const binSegs = segmentsUnder(runtimesRoot, binPath);
  const relOk = !!binSegs && nameOk(binSegs[0]);
  const shapeKey = relOk ? Object.keys(BIN_SHAPES).find((k) => {
    const sh = BIN_SHAPES[k](binSegs[0]);
    return sh.length === binSegs.length - 1 && sh.every((s, i) => binSegs[i + 1] === s);
  }) : null;
  const shape = shapeKey ? BIN_SHAPES[shapeKey](binSegs[0]) : null;
  if (!shape) {
    throw refused(`the runtime binary must be <CROW_HOME>/data/runtimes/llamacpp/<release>/llama-server (or build/bin/llama-server, or llama-<release>/llama-server), the tree the unit binds; got ${binPath}`);
  }
  const release = binSegs[0];

  // The model (and an mmproj companion): a plain file name in the blob dir.
  const blobDir = join(dataDir, "models", "blobs");
  const blobName = (p, what) => {
    const segs = segmentsUnder(blobDir, p);
    if (!segs || segs.length !== 1 || !nameOk(segs[0])) {
      throw refused(`${what} must be a plain file name in <CROW_HOME>/data/models/blobs, the directory the unit binds; got ${p}`);
    }
    return segs[0];
  };
  const model = blobName(ggufPath, "the model file");

  let mmproj = null;
  const rest = [];
  const extra = Array.isArray(extraArgs) ? extraArgs : [];
  for (let i = 0; i < extra.length; i++) {
    if (extra[i] === "--mmproj") {
      if (mmproj !== null) throw refused("more than one --mmproj");
      mmproj = blobName(extra[i + 1], "the mmproj file");
      i++;
    } else rest.push(extra[i]);
  }

  if (!valueOk("--alias", alias)) throw refused(`alias ${JSON.stringify(alias)} is not a value the launcher accepts`);
  const args = translateLaunchArgs(["--alias", alias, ...renderLaunchArgs(launch), ...rest]);

  const lines = [`CROW_NATIVE_RELEASE=${release}`, `CROW_NATIVE_BIN_SHAPE=${shapeKey}`, `CROW_NATIVE_MODEL=${model}`];
  if (mmproj) lines.push(`CROW_NATIVE_MMPROJ=${mmproj}`);
  lines.push(`CROW_NATIVE_PORT=${port}`, `CROW_NATIVE_ARGS=${args.join(" ")}`, "");

  // EXACTLY what the wrapper will exec (and what /proc/<MainPID>/cmdline must read).
  const argv = [
    `${NATIVE_ROOT}/runtimes/${release}/${shape.join("/")}`,
    "--host", "127.0.0.1", "--port", String(port), "--model", `${NATIVE_ROOT}/blobs/${model}`,
    ...(mmproj ? ["--mmproj", `${NATIVE_ROOT}/blobs/${mmproj}`] : []),
    ...args.flatMap((a) => { const at = a.indexOf("="); return at > 0 ? [a.slice(0, at), a.slice(at + 1)] : [a]; }),
  ];

  return { unit, port, release, binShape: shapeKey, model, mmproj, args, argsText: lines.join("\n"), argsPath: nativeUnitArgsPath(crowHome, port), argsDir: nativeUnitArgsDir(crowHome), argv };
}

/** Write the args file atomically: dir 0700 (never a symlink), file 0600. */
export function writeNativeUnitArgs(argsDir, argsPath, text) {
  let st = null;
  try { st = lstatSync(argsDir); } catch { st = null; }
  if (st && !st.isDirectory()) throw refused(`${argsDir} exists and is not a directory (a symlink is refused)`);
  if (!st) mkdirSync(argsDir, { recursive: true, mode: 0o700 });
  chmodSync(argsDir, 0o700);
  const tmp = join(argsDir, `.${basename(argsPath)}.tmp-${process.pid}-${Date.now()}`);
  const fd = openSync(tmp, "wx", 0o600);
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    chmodSync(tmp, 0o600);
    renameSync(tmp, argsPath);
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* best effort */ }
    throw err;
  }
}

function removeArgs(path) {
  try { unlinkSync(path); } catch { /* already gone */ }
}

// ---------------------------------------------------------------------------
// The supervised unit handle
// ---------------------------------------------------------------------------

/** Unit handles this process started (the shutdown path stops them). */
const _unitHandles = new Set();

/** Stop every unit this process started (`systemctl stop`). No-op when the flag
 * never started one. */
export async function stopAllNativeUnits() {
  await Promise.allSettled([..._unitHandles].map((h) => h.stop()));
}

export const NATIVE_UNIT_POLL_MS = 5_000;
/** How long the wrapper may take to exec llama-server (sh -> env -> llama-server). */
export const NATIVE_CMDLINE_TIMEOUT_MS = 10_000;
const CMDLINE_POLL_MS = 50;

/**
 * Restart `crow-native@<port>.service`, verify what runs, and return a handle with
 * the same surface as `superviseProcess`'s (`live`, `state`, `status()`, `touch()`,
 * `stop()`, `onTerminal` exactly once) plus `pid` (the unit's MainPID), `uid` (the
 * unit's transient uid), `unit` and `tombstone`.
 */
export async function startNativeUnit({
  binPath, ggufPath, alias, port, host = "127.0.0.1", launch = null, extraArgs = [],
  execFile = defaultExecFile,
  crowHome = resolveCrowHome(),
  gatewayUid = typeof process.getuid === "function" ? process.getuid() : null,
  procRoot = "/proc",
  readFile = (p) => readFileSync(p, "utf8"),
  sleepFn = (ms) => new Promise((r) => setTimeout(r, ms)),
  cmdlineTimeoutMs = NATIVE_CMDLINE_TIMEOUT_MS,
  nowFn = Date.now,
  keepWarm = false,
  alwaysResident = false,
  idleMinutes = 0,
  maxRestarts = 3,
  backoffMs = (attemptIndex) => Math.min(1000 * 2 ** attemptIndex, 30000),
  pollMs = NATIVE_UNIT_POLL_MS,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
  onTerminal = () => {},
  registry = null,
}) {
  const plan = planNativeUnit({ binPath, ggufPath, alias, port, host, launch, extraArgs, crowHome });
  const { unit } = plan;
  const readProc = (pid, name) => { try { return readFile(join(procRoot, String(pid), name)); } catch { return null; } };

  const systemctl = async (args, code) => {
    try {
      return await execFile("systemctl", args);
    } catch (err) {
      const detail = String((err && (err.stderr || err.message)) || "").trim().split("\n")[0];
      throw Object.assign(new Error(`native unit: systemctl ${args.filter((a) => !a.startsWith("--")).join(" ")} failed: ${detail}`), { code });
    }
  };
  const readMainPid = async () => parseMainPid((await systemctl(systemctlShowMainPidArgs(unit), "NATIVE_UNIT_NO_PID")).stdout);
  const tryStop = async () => {
    try { await execFile("systemctl", systemctlStopArgs(unit)); return true; } catch { return false; }
  };

  const unverified = (message) => Object.assign(new Error(`native unit: ${message}`), { code: "NATIVE_UNIT_UNVERIFIED" });

  /** The uid rule and the cgroup rule for one look at MainPID; returns the uid. */
  function uidAndCgroup(pid) {
    const uid = parseProcStatusUid(readProc(pid, "status"));
    if (!isDynamicUid(uid) || uid === gatewayUid || uid === 0) throw unverified(`MainPID ${pid} does not run as one transient (DynamicUser) uid (got ${uid})`);
    if (!cgroupIsUnit(readProc(pid, "cgroup"), port)) throw unverified(`MainPID ${pid} is not in ${unit}'s cgroup`);
    return uid;
  }

  /**
   * C1/I1: who runs at MainPID? One dynamic uid, the unit's cgroup, the planned argv
   * — and, AFTER the cmdline matched, the same uid, the same cgroup and the same
   * MainPID again (`systemctl show`), so a process that changed between the looks
   * (a restart under us, a recycled pid) is refused rather than trusted.
   */
  async function verify(pid) {
    const uid = uidAndCgroup(pid);
    // The wrapper is still exec'ing for a moment (sh, then env): poll until the
    // cmdline is the planned one, or give up and refuse.
    const want = plan.argv.join("\0");
    const deadline = nowFn() + Math.max(0, cmdlineTimeoutMs);
    for (;;) {
      const raw = readProc(pid, "cmdline");
      const got = raw == null ? null : String(raw).replace(/\0$/, "");
      if (got === want) break;
      if (nowFn() >= deadline) {
        throw Object.assign(new Error(`native unit: MainPID ${pid} does not run the planned command line`), { code: "NATIVE_UNIT_CMDLINE_MISMATCH" });
      }
      await sleepFn(CMDLINE_POLL_MS);
    }
    if (uidAndCgroup(pid) !== uid) throw unverified(`MainPID ${pid}'s uid changed while it was being checked`);
    let again;
    try { again = await readMainPid(); } catch { again = 0; }
    if (again !== pid) throw unverified(`MainPID changed while it was being checked (${pid} -> ${again})`);
    return uid;
  }

  /** Write the args, `systemctl restart` (never adopt), read MainPID, verify. */
  async function launchUnit() {
    writeNativeUnitArgs(plan.argsDir, plan.argsPath, plan.argsText);
    try {
      await systemctl(systemctlRestartArgs(unit), "NATIVE_UNIT_START_FAILED");
      const pid = await readMainPid();
      const uid = await verify(pid);
      return { pid, uid };
    } catch (err) {
      await tryStop();
      removeArgs(plan.argsPath);
      throw err;
    }
  }

  const first = await launchUnit();

  const idleDisabled = !!keepWarm || !!alwaysResident || !(idleMinutes > 0);
  let terminalFired = false;
  const fireTerminal = (reason) => {
    if (terminalFired) return;
    terminalFired = true;
    try { onTerminal(reason); } catch { /* never break supervision */ }
  };

  const handle = {
    key: alias,
    alias,
    port,
    unit,
    uid: first.uid,
    host: "127.0.0.1",
    argv: plan.argv,
    pid: first.pid,
    live: true,
    tombstone: false,
    state: "running",
    restartCount: 0,
    lastError: null,
    startedAt: new Date().toISOString(),
    _stopped: false,
    _pollTimer: null,
    _idleTimer: null,
    _restartTimer: null,
  };

  const clearTimers = () => {
    for (const k of ["_pollTimer", "_idleTimer", "_restartTimer"]) {
      if (handle[k]) clearTimeoutFn(handle[k]);
      handle[k] = null;
    }
  };

  const finishStopped = () => {
    handle.tombstone = false;
    handle.live = false;
    handle.state = "stopped";
    _unitHandles.delete(handle);
    if (registry && registry.get(alias) === handle) registry.delete(alias);
    fireTerminal("stopped");
  };

  /**
   * I4: a stop that did not take leaves a TOMBSTONE — not live, still registered
   * (pid and uid kept) so the listener rule keeps refusing that port — and polls
   * MainPID until it reads 0. Only then does onTerminal fire (the host lock is not
   * released while the process may still hold the GPU).
   */
  function tombstone(why) {
    handle.tombstone = true;
    handle.live = false;
    handle.state = "stopping";
    handle.lastError = why;
    const look = async () => {
      handle._pollTimer = null;
      let pid = 0;
      try { pid = await readMainPid(); } catch { pid = 0; }
      if (!pid) { finishStopped(); return; }
      await tryStop();
      handle._pollTimer = setTimeoutFn(look, pollMs);
    };
    handle._pollTimer = setTimeoutFn(look, pollMs);
  }

  async function stopUnit(reason) {
    clearTimers();
    const ok = await tryStop();
    removeArgs(plan.argsPath); // M2
    if (ok) {
      if (reason === "stopped") finishStopped();
      else { handle.live = false; handle.state = reason; _unitHandles.delete(handle); fireTerminal(reason); }
    } else {
      tombstone(`systemctl stop failed (${reason})`);
    }
  }

  function resetIdleTimer() {
    if (idleDisabled || handle._stopped) return;
    if (handle._idleTimer) clearTimeoutFn(handle._idleTimer);
    handle._idleTimer = setTimeoutFn(() => handle.stop(), idleMinutes * 60 * 1000);
  }

  function schedulePoll() {
    if (handle._stopped) return;
    handle._pollTimer = setTimeoutFn(poll, pollMs);
  }

  function unexpectedExit(why) {
    handle.live = false;
    handle.lastError = why;
    if (handle.restartCount >= maxRestarts) {
      handle._stopped = true;
      handle.state = "unhealthy";
      // The unit may still run a MainPID we did not start: stop it (tombstone if that fails).
      return stopUnit("unhealthy").catch(() => {});
    }
    handle.restartCount += 1;
    handle.state = "restarting";
    handle._restartTimer = setTimeoutFn(restart, backoffMs(handle.restartCount - 1));
    return Promise.resolve();
  }

  async function poll() {
    handle._pollTimer = null;
    if (handle._stopped) return;
    let pid;
    try { pid = await readMainPid(); } catch { pid = 0; }
    if (handle._stopped) return;
    if (pid === handle.pid) { schedulePoll(); return; }
    await unexpectedExit(pid ? `MainPID changed (${handle.pid} -> ${pid}) outside the gateway` : "the unit exited");
  }

  async function restart() {
    handle._restartTimer = null;
    if (handle._stopped) return;
    try {
      const { pid, uid } = await launchUnit();
      if (handle._stopped) return;
      handle.pid = pid;
      handle.uid = uid;
      handle.live = true;
      handle.state = "running";
      handle.startedAt = new Date().toISOString();
      resetIdleTimer();
      schedulePoll();
    } catch (err) {
      if (handle._stopped) return;
      await unexpectedExit(err && err.message);
    }
  }

  handle.status = function status() {
    return {
      key: alias,
      alias,
      port,
      unit,
      uid: handle.uid,
      argv: plan.argv,
      state: handle.state,
      live: handle.live,
      tombstone: handle.tombstone,
      restartCount: handle.restartCount,
      lastError: handle.lastError,
      startedAt: handle.startedAt,
      pid: handle.live || handle.tombstone ? handle.pid : null,
      stderrTail: [],
    };
  };

  handle.touch = function touch() { resetIdleTimer(); };

  handle.stop = async function stop() {
    if (handle._stopped) return;
    handle._stopped = true;
    await stopUnit("stopped");
  };

  _unitHandles.add(handle);
  if (registry) registry.set(alias, handle);
  resetIdleTimer();
  schedulePoll();
  return handle;
}
