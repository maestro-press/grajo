/**
 * Scratch roots for the jailed runner's tests, OUTSIDE /tmp, and one shared
 * world builder.
 *
 * The jail mounts its own tmpfs over /tmp and over its $HOME, so the core refuses
 * a run base there (the `runBaseSensitive` refusal): the run-dir binds would sit
 * inside a writable tmpfs, which is neither a host write nor read-only. A
 * `mkdtemp` under `os.tmpdir()` is exactly that (`/tmp/crow-run-*` under
 * `npm test`, `/tmp/...` standalone), so every case that calls `runJailed` builds
 * its world somewhere else.
 *
 * The candidate bases are `/var/tmp`, then `/dev/shm`, then `~/.cache`. A base
 * under /tmp is never used, and /var/tmp comes first because a case may name its
 * scratch tree as the operator config's `cad.root`, which the runner refuses when
 * it carries a hidden path component (`~/.cache` has one). The caller removes the
 * folder it is given.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const underTmp = (p) => p === "/tmp" || p.startsWith("/tmp/");

/**
 * A new scratch folder with `prefix` in its name, outside /tmp.
 * @param {string} prefix e.g. "crow-jailed-core-"
 * @returns {string} the RESOLVED path of the folder
 */
export function scratchRoot(prefix) {
  const bases = ["/var/tmp", "/dev/shm", join(homedir(), ".cache")].filter((p) => !underTmp(p));
  for (const base of bases) {
    try {
      mkdirSync(base, { recursive: true, mode: 0o755 });
      return realpathSync(mkdtempSync(join(base, prefix)));
    } catch { /* not writable here; try the next one */ }
  }
  throw new Error(`no writable scratch folder outside /tmp for ${prefix}`);
}

/** The free memory the admission rule reads: comfortably above the 30 GB floor. */
export const MEMINFO_PLENTY = "MemTotal: 131072000 kB\nMemAvailable: 67108864 kB\n";

/** A fake Blender install: a real (never executed) binary, so the existence checks pass. */
export function fakeBlender(dir) {
  mkdirSync(dir, { recursive: true });
  const binary = join(dir, "blender");
  writeFileSync(binary, "#!/bin/sh\nexit 0\n");
  chmodSync(binary, 0o755);
  return { binary, installDir: dir };
}

/**
 * One test case's world: a scratch root holding a home, an XDG runtime dir, an
 * XDG state dir, the run base and a fake Blender install, plus the injected
 * dependency object the core takes.
 *
 * The run base is ALWAYS set explicitly in the operator config (`runBase`), so no
 * case ever depends on the runner's default base, which is under the real
 * `os.userInfo().homedir`. `deps.home` is the seam for that default: it is this
 * case's scratch home, so a case that drops `runBase` (`config: { runBase:
 * undefined }` or an edit of the file it gets back) gets a default base inside
 * the scratch tree and the real home is never touched. `HOME` and
 * `XDG_STATE_HOME` in `deps.env` are the caller's environment and never decide
 * where runs live.
 *
 * `installRoots` is the test seam for the Blender install confinement: it
 * defaults to this case's own root, because a scratch tree is not under /opt; a
 * case that wants the real rule passes `installRoots: undefined`.
 *
 * `writeOut` is written into out/ as if the jailed run had written it, `onRun`
 * gets `(spawnOptions, argv)` for a case that plants something itself, and
 * `result` overrides the fake run's exit/signal.
 */
export function runnerWorld(opts = {}) {
  const root = scratchRoot(opts.prefix || "crow-jr-world-");
  const home = join(root, "home");
  const xdg = join(root, "xdg");
  const state = join(root, "state");
  const base = join(root, "runs");
  for (const dir of [home, xdg, state, base]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
  }
  const config = { runBase: base, ...(opts.config || {}) };
  if (opts.blender !== false) {
    const b = fakeBlender(join(root, "blender"));
    config.blender = { binary: b.binary, installDir: b.installDir, ...(opts.blenderConfig || {}) };
  }
  if (opts.cad) config.cad = opts.cad;
  const configFile = join(root, "jailed-runner.json");
  writeFileSync(configFile, JSON.stringify(config, null, 2), { mode: 0o600 });
  chmodSync(configFile, 0o600);
  const env = { HOME: home, XDG_RUNTIME_DIR: xdg, XDG_STATE_HOME: state, CROW_JAILED_RUNNER_CONFIG: configFile };
  const calls = [];
  const cgroupRoot = "/sys/fs/cgroup/user.slice/user-1000.slice/user@1000.service/crow-jailed-test.scope";
  const files = { "/proc/meminfo": opts.meminfo || MEMINFO_PLENTY, ...(opts.files || {}) };
  const tools = {
    bwrap: "/usr/bin/bwrap",
    systemdRun: "/usr/bin/systemd-run",
    nice: "/usr/bin/nice",
    ionice: "/usr/bin/ionice",
    systemctl: "/usr/bin/systemctl",
    ...(opts.prlimit === false ? {} : { prlimit: "/usr/bin/prlimit" }),
    ...(opts.tools || {}),
  };
  const deps = {
    env,
    // The default run base comes from here (os.userInfo().homedir in the real
    // runner), never from `env.HOME`: a case that drops `runBase` still writes
    // inside its own scratch tree.
    home,
    uid: opts.uid === undefined ? process.getuid() : opts.uid,
    unit: "crow-jailed-test.scope",
    clock: opts.clock || (() => 1000),
    tools,
    exists: (p) => (p === "/opt/blender/blender" ? false : existsSync(p)),
    stat: (p) => statSync(p),
    readFile: (p) => {
      if (Object.hasOwn(files, p)) return files[p];
      if (p.startsWith(cgroupRoot)) return readFileSync(p, "utf8");
      return readFileSync(p, "utf8");
    },
    pidAlive: opts.pidAlive || (() => true),
    sleep: async () => {},
    spawn: async (argv, spawnOptions) => {
      calls.push({ argv, options: spawnOptions });
      if (opts.writeOut) {
        for (const [rel, content] of Object.entries(opts.writeOut)) {
          const p = join(spawnOptions.cwd, "out", rel);
          mkdirSync(dirname(p), { recursive: true });
          writeFileSync(p, content);
        }
      }
      if (opts.onRun) await opts.onRun(spawnOptions, argv);
      return { exitCode: 0, signal: null, timedOut: false, stdout: opts.stdout || "ran\n", stderr: "", ...(opts.result || {}) };
    },
    ...(opts.installRoots === undefined ? { installRoots: [root] } : opts.installRoots === null ? {} : { installRoots: opts.installRoots }),
  };
  const lockDir = join(xdg, "jailed-runner");
  mkdirSync(lockDir, { recursive: true });
  return { root, home, xdg, state, base, env, deps, calls, files, cgroupRoot, configFile, lockDir, config };
}

/** The call object of one blender run in a `runnerWorld`. */
export const blenderRun = (extra = {}) => ({ profile: "blender", op: "build", scriptText: "print('hello')\n", caller: "test", ...extra });

/** The call object of one cad-python run, with the three limits the profile requires. */
export const cadRun = (extra = {}) => ({
  profile: "cad-python",
  op: "schema",
  scriptText: "PARAMS = None\n",
  caller: "test",
  limits: { memoryMaxMb: 4096, wallMs: 120000, cpuset: [0] },
  ...extra,
});