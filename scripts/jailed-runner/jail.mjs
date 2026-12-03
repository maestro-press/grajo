/**
 * The jailed runner's bubblewrap argv (spec §3.2, and §4's measured prototype).
 *
 * One jail for every profile: an empty tmpfs root holding only what the
 * interpreter needs read-only, an empty tmpfs $HOME, a sized tmpfs /tmp, a fresh
 * /dev with no /dev/dri, no network, every capability dropped, its own
 * namespaces, and a wall-clock cap that takes the whole tree with it (the
 * wrapper adds it out of process).
 *
 * The SINGLE writable host path is the run dir's out/. The script, the fixed
 * driver and any input .blend are read-only, so a run can read what it was given
 * and write only where it was told. Every other writable mount is the jail's own:
 * a sized tmpfs /tmp and an empty tmpfs $HOME. Once every bind and mount is in
 * place the root itself is remounted read-only, so the tmpfs / is not a place a
 * run can write to either (spec §3.2: only out/, /tmp and $HOME are writable).
 *
 * The environment is cleared by bwrap itself and then set to exactly HOME,
 * TMPDIR, LANG and PATH: no key, no token, no operator variable can board.
 *
 * Every bind source is the RESOLVED path, so a link planted on the host cannot
 * smuggle a folder into the jail, and the path is judged (absolute, no `..`, not
 * the whole filesystem, not a system folder, not the home itself or one of its
 * hidden folders) before it is used.
 *
 * The whole bwrap command runs inside a `systemd-run --user --scope` (memory,
 * task, CPU-set and wall caps) behind `nice -n 15` and `ionice -c3`, so a model
 * run never gets ahead of the box's real work. The scope is NOT `--collect`ed:
 * the runner reads the scope's own `memory.events` (where the kernel records an
 * OOM kill) one last time after the process ended, and only then stops the unit
 * and clears its failed state (./core.mjs releaseUnit). A collected unit would
 * be gone before that reading.
 */
import { existsSync, lstatSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, sep } from "node:path";

import { Refused } from "./messages.mjs";

const MiB = 1024 * 1024;

/** The jail's fixed shape. Frozen: nothing a caller says changes any of it. */
export const JAIL = Object.freeze({
  homePath: "/home/jailed",
  systemDirs: Object.freeze(["/usr"]),
  rootTmpfsBytes: 64 * MiB,
  tmpTmpfsBytes: 2048 * MiB,
  homeTmpfsBytes: 64 * MiB,
  path: "/usr/local/bin:/usr/bin:/bin",
  lang: "C.UTF-8",
  tasksMax: 1024,
  niceLevel: 15,
  ioniceClass: 3,
  stopTimeoutSec: 5,
  runtimeGraceMs: 30000,
});

/**
 * The `/etc` entries Blender needs, read-only. `/etc/fonts` is the one the
 * measurements named (§4); the loader cache and its config are what any
 * dynamically linked binary needs once `/` is a fresh tmpfs. Nothing else under
 * /etc is ever bound, and never /etc/crow (an operator env folder).
 */
export const ETC_BINDS = Object.freeze(["/etc/fonts", "/etc/ld.so.cache", "/etc/ld.so.conf", "/etc/ld.so.conf.d", "/etc/alternatives"]);

/** usr-merge links recreated INSIDE the jail (the host's /bin -> usr/bin is not there). */
export const USR_MERGE = Object.freeze([["/bin", "usr/bin"], ["/sbin", "usr/sbin"], ["/lib", "usr/lib"], ["/lib64", "usr/lib64"], ["/lib32", "usr/lib32"]]);

/**
 * Folders whose contents are never a jail bind: they belong to the system (or to
 * every user), not to one run's inputs.
 */
export const SENSITIVE_ROOTS = Object.freeze(["/etc", "/root", "/proc", "/sys", "/dev", "/boot", "/run", "/var/lib", "/var/run"]);

export const BWRAP_CANDIDATES = Object.freeze(["/usr/bin/bwrap", "/bin/bwrap", "/usr/local/bin/bwrap"]);
export const SYSTEMD_RUN_CANDIDATES = Object.freeze(["/usr/bin/systemd-run", "/bin/systemd-run"]);
export const SYSTEMCTL_CANDIDATES = Object.freeze(["/usr/bin/systemctl", "/bin/systemctl"]);
export const NICE_CANDIDATES = Object.freeze(["/usr/bin/nice", "/bin/nice"]);
export const IONICE_CANDIDATES = Object.freeze(["/usr/bin/ionice", "/bin/ionice"]);
export const PRLIMIT_CANDIDATES = Object.freeze(["/usr/bin/prlimit", "/bin/prlimit"]);

/**
 * The per-file size cap a run gets (`RLIMIT_FSIZE`), equal to the out/ byte cap:
 * a run cannot write one file larger than all of out/ may hold. The out/ cap
 * itself is still counted after the run (./core.mjs OUTPUT_CAPS), because a run
 * may write many files and may write in /tmp and $HOME too.
 */
export const FILE_SIZE_CAP_BYTES = 512 * 1024 * 1024;

const under = (p, root) => p === root || p.startsWith(root.endsWith(sep) ? root : root + sep);
const isSymlink = (p) => { try { return lstatSync(p).isSymbolicLink(); } catch { return false; } };

/** The home dir and its resolved form, when the environment knows one. */
function homeForms(env = {}) {
  const home = typeof env.HOME === "string" && env.HOME.trim() ? env.HOME.trim() : null;
  if (!home || !isAbsolute(home)) return [];
  const forms = [home.replace(/\/+$/, "")];
  try {
    const real = realpathSync(home);
    if (real && !forms.includes(real)) forms.push(real);
  } catch { /* no home on this host */ }
  return forms;
}

/** Why `p` may never be a jail bind, or null. Judged on the path's SPELLING and, again, on its RESOLVED form. */
function forbiddenReason(p, env) {
  if (p === "/") return "it is the whole filesystem";
  for (const root of SENSITIVE_ROOTS) if (under(p, root)) return `it is inside the system folder ${root}`;
  for (const home of homeForms(env)) {
    if (p === home) return "it is the home directory itself";
    if (under(home, p)) return "it contains the home directory";
    if (under(p, home)) {
      const top = p.slice(home.length + 1).split(sep)[0];
      if (top.startsWith(".")) return "it is a hidden folder of the home directory";
    }
  }
  return null;
}

/**
 * Resolve one path that will be bound into the jail.
 *
 * @returns {{source: string, dest: string}} the RESOLVED path to mount, and the
 *          path it is mounted at (the caller's spelling, so the interpreter's own
 *          path keeps working inside the jail).
 * @throws {Refused} bindPath when the path is relative, holds `.`/`..`, is the
 *         filesystem root, is in a system folder, is the home or a hidden folder
 *         of it, does not exist, or RESOLVES to any of those.
 */
export function resolveBindTarget(p, { what = "the path", env = {} } = {}) {
  if (typeof p !== "string" || !p.trim()) throw new Refused("bindPath", { what, reason: "it is not a path" });
  const dest = p.trim();
  if (!isAbsolute(dest)) throw new Refused("bindPath", { what, reason: "it is not an absolute path" });
  if (dest.split(sep).some((part) => part === "." || part === "..")) throw new Refused("bindPath", { what, reason: "it contains . or .." });
  const spelled = forbiddenReason(dest, env);
  if (spelled) throw new Refused("bindPath", { what, reason: spelled });
  let source;
  try { source = realpathSync(dest); } catch { throw new Refused("bindPath", { what, reason: "it does not exist" }); }
  if (source !== dest) {
    const resolved = forbiddenReason(source, env);
    if (resolved) throw new Refused("bindPath", { what, reason: `it resolves to a path where ${resolved.replace(/^it /, "")}` });
  }
  return { source, dest };
}

/** The environment bwrap sets inside the jail: exactly these four names. */
export function jailEnv() {
  return { HOME: JAIL.homePath, TMPDIR: "/tmp", LANG: JAIL.lang, PATH: JAIL.path };
}

/**
 * The interpreter command for one profile and op. A caller never supplies any
 * part of this line: the binary comes from the operator config, the script paths
 * from the run dir the core made, and the operation is baked into the script.
 */
export function jailCommand({ profile, binary, op, scriptPath, driverPath = null, inputBlend = null }) {
  void op;
  if (typeof binary !== "string" || !isAbsolute(binary)) throw new Refused("interpreterMissing", { profile, binary: String(binary), section: profile === "blender" ? "blender" : "cad" });
  if (profile === "blender") {
    const argv = [binary, "-b", "--factory-startup"];
    // The scene, when the caller gave one, is opened AFTER --factory-startup so
    // the operator's preferences and add-ons never load, and BEFORE the script.
    if (inputBlend) argv.push(inputBlend);
    // A Python exception then exits non-zero, so a failed script is a failed run.
    argv.push("--python-exit-code", "1", "--python", scriptPath);
    return argv;
  }
  if (profile === "cad-python") {
    if (!driverPath) throw new Refused("startFailed", { reason: "the cad-python driver is missing" });
    return [binary, driverPath];
  }
  throw new Refused("profileUnknown", { profile: String(profile) });
}

/**
 * The bubblewrap argument list, up to and including the interpreter command.
 * @param {{runDir: string, outDir: string, scriptPath: string, driverPath?: string|null,
 *          inputBlend?: string|null, reads?: Array<{source: string, dest: string}>, command: string[],
 *          seccompFd?: number|null}} plan
 */
export function jailArgs({ runDir, outDir, scriptPath, driverPath = null, inputBlend = null, reads = [], command, seccompFd = null }) {
  if (!Array.isArray(command) || command.length === 0) throw new Refused("startFailed", { reason: "no command to run" });
  for (const p of [runDir, outDir, scriptPath, driverPath, inputBlend].filter(Boolean)) {
    if (!isAbsolute(p)) throw new Refused("bindPath", { what: "a run directory path", reason: "it is not an absolute path" });
  }
  const a = [
    "--die-with-parent", "--unshare-all", "--unshare-user", "--disable-userns", "--cap-drop", "ALL", "--new-session",
    "--size", String(JAIL.rootTmpfsBytes), "--tmpfs", "/",
  ];
  // The kernel surface a run has no use for, on the fd the runner hands over
  // (./core.mjs spawnCommand, exactly as the contain tier does it). bwrap installs
  // it last, right before it execs the interpreter, so it covers every child.
  if (Number.isInteger(seccompFd) && seccompFd >= 3) a.push("--seccomp", String(seccompFd));
  for (const dir of JAIL.systemDirs) if (existsSync(dir)) a.push("--ro-bind", dir, dir);
  for (const [link, target] of USR_MERGE) if (isSymlink(link)) a.push("--symlink", target, link);
  for (const file of ETC_BINDS) if (existsSync(file)) a.push("--ro-bind", file, file);
  // The profile's own read-only binds (the interpreter's install, the CAD venv
  // and the project's read-only inputs), each at its own path.
  for (const read of reads) {
    if (!read || typeof read.source !== "string" || typeof read.dest !== "string") continue;
    a.push("--ro-bind", read.source, read.dest);
  }
  // A fresh procfs of the jail's own pid namespace, and a fresh /dev: no /dev/dri
  // is ever created, so there is no GPU to reach whichever device a caller names.
  a.push("--proc", "/proc", "--dev", "/dev");
  a.push("--size", String(JAIL.tmpTmpfsBytes), "--tmpfs", "/tmp");
  a.push("--size", String(JAIL.homeTmpfsBytes), "--tmpfs", JAIL.homePath);
  // What the run may READ of its own inputs, and the one thing it may write.
  a.push("--ro-bind", scriptPath, scriptPath);
  if (driverPath) a.push("--ro-bind", driverPath, driverPath);
  if (inputBlend) a.push("--ro-bind", inputBlend, inputBlend);
  a.push("--bind", outDir, outDir);
  // Everything else on the jail's tmpfs root becomes read-only: a run may write
  // to out/, /tmp and $HOME, which are their own mounts, and to nothing else.
  a.push("--remount-ro", "/");
  a.push("--chdir", runDir);
  a.push("--clearenv");
  for (const [name, value] of Object.entries(jailEnv())) a.push("--setenv", name, value);
  a.push("--", ...command);
  return a;
}

/** A CPU set as a systemd AllowedCPUs value: `0-7`, `1-3,6`, `3`. */
export function formatCpuSet(cpuset) {
  const sorted = [...new Set(cpuset)].map(Number).sort((a, b) => a - b);
  const parts = [];
  for (let i = 0; i < sorted.length;) {
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1] === sorted[j] + 1) j += 1;
    const run = j - i + 1;
    parts.push(run >= 3 ? `${sorted[i]}-${sorted[j]}` : sorted.slice(i, j + 1).join(","));
    i = j + 1;
  }
  return parts.join(",");
}

/** systemd-run's own environment: only what it needs to reach the user manager. */
export function scopeEnv(parent = {}) {
  const env = { PATH: "/usr/bin:/bin" };
  for (const name of ["XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"]) if (parent[name]) env[name] = parent[name];
  return env;
}

/**
 * The program and argv that run the jail inside a capped user scope:
 * memory, tasks, CPU set, a CPU QUOTA and a wall cap systemd enforces out of
 * process (so a run outlives no dead parent), behind nice and ionice, and, when
 * the host has prlimit, an `RLIMIT_FSIZE` per file.
 *
 * `AllowedCPUs` only takes effect where the user manager's cgroup has the cpuset
 * controller (a host needs `Delegate=cpuset` on its user manager for that), so
 * `CPUQuota` carries the same CPU budget as a quota, which always applies:
 * 100% per CPU in the set. The pin is still asked for; the quota is the
 * guaranteed cap.
 *
 * The scope is deliberately NOT `--collect`ed: the runner needs one more reading
 * of the scope's `memory.events` after the process ends (a kernel OOM kill shows
 * up there), so it stops the unit and clears its failed state itself.
 * @param {{tools: {bwrap: string, systemdRun: string, nice?: string|null, ionice?: string|null, prlimit?: string|null},
 *          limits: {memoryMaxMb: number, wallMs: number, cpuset: number[]}, unit: string,
 *          fileSizeCapBytes?: number}} plan
 */
export function wrapLimited(bwrapArgs, { tools, limits, unit, fileSizeCapBytes = FILE_SIZE_CAP_BYTES }) {
  if (!tools || !tools.bwrap || !tools.systemdRun) throw new Refused("bwrapMissing");
  const runtimeSec = Math.ceil(limits.wallMs / 1000) + Math.ceil(JAIL.runtimeGraceMs / 1000);
  const cpuQuota = Math.max(1, limits.cpuset.length) * 100;
  const argv = [
    tools.systemdRun, "--user", "--scope", "--quiet", `--unit=${unit}`,
    "-p", `MemoryMax=${Math.round(limits.memoryMaxMb)}M`,
    "-p", "MemorySwapMax=0",
    "-p", `TasksMax=${JAIL.tasksMax}`,
    "-p", `RuntimeMaxSec=${runtimeSec}`,
    "-p", `TimeoutStopSec=${JAIL.stopTimeoutSec}`,
    "-p", `AllowedCPUs=${formatCpuSet(limits.cpuset)}`,
    "-p", `CPUQuota=${cpuQuota}%`,
    "--",
  ];
  if (tools.nice) argv.push(tools.nice, "-n", String(JAIL.niceLevel));
  if (tools.ionice) argv.push(tools.ionice, "-c", String(JAIL.ioniceClass));
  // One file may not grow past the out/ byte cap. prlimit is optional (util-linux);
  // without it the run still starts, and the result says the per-file cap is not
  // enforced. It sits inside nice/ionice so the whole tree is capped.
  if (tools.prlimit) argv.push(tools.prlimit, `--fsize=${Math.round(fileSizeCapBytes)}`, "--");
  argv.push(tools.bwrap, ...bwrapArgs);
  return argv;
}

/** The first candidate that exists, or null. */
export function firstExisting(exists, candidates) {
  return candidates.find((p) => exists(p)) || null;
}

/** True when `p` is an existing regular file (used for the interpreter and the input .blend). */
export function isRegularFile(p) {
  try { return statSync(p).isFile(); } catch { return false; }
}