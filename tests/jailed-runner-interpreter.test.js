/**
 * The interpreter the jail runs (#57 build step 2, round 1 fix).
 *
 * A Blender install is commonly a versioned folder behind a stable name:
 * `/opt/blender -> /opt/blender-4.2.0`. The jail mounts what it is told to
 * mount, so a config that names the SYMLINK binds the versioned folder (the
 * RESOLVED path) and then exec'd the symlink's spelling, which is not a path
 * inside the jail: Blender died with "error while loading shared libraries"
 * (exit 127). The rule pinned here: the binary and its root are both resolved,
 * the resolved binary must be inside the resolved root (a refused run otherwise,
 * never a broken exec), and the RESOLVED path is what is mounted and run. The
 * same rule covers the CAD python.
 *
 * Scratch dirs only, and OUTSIDE /tmp (the jail mounts its own tmpfs there, so
 * the core refuses a run dir on it), and the run seam is injected: nothing is
 * started.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { scratchRoot } from "./helpers/jailed-runner-scratch.mjs";
import { runJailed, say } from "../scripts/jailed-runner/core.mjs";

const T = scratchRoot("crow-jailed-interp-");
after(() => rmSync(T, { recursive: true, force: true }));

let seq = 0;

/** A case's world: a run base, a home (outside the case root), an XDG runtime dir and a config file. */
function fixture() {
  const root = join(T, `case-${++seq}`);
  const base = join(root, "runs");
  const home = join(T, `home-${seq}`);
  const xdg = join(root, "xdg");
  const state = join(root, "state");
  for (const d of [base, home, xdg, state]) {
    mkdirSync(d, { recursive: true, mode: 0o700 });
    chmodSync(d, 0o700);
  }
  return { root, base, home, xdg, state };
}

/** A versioned install folder, holding an executable binary. */
function install(dir, name = "blender") {
  mkdirSync(dir, { recursive: true });
  const binary = join(dir, name);
  writeFileSync(binary, "#!/bin/sh\n");
  chmodSync(binary, 0o755);
  return binary;
}

/** Write the operator config and return the injected dependency object. */
function seam(f, config, overrides = {}) {
  const configFile = join(f.root, "jailed-runner.json");
  writeFileSync(configFile, JSON.stringify({ runBase: f.base, ...config }), { mode: 0o600 });
  chmodSync(configFile, 0o600);
  const env = { HOME: f.home, XDG_RUNTIME_DIR: f.xdg, XDG_STATE_HOME: f.state, CROW_JAILED_RUNNER_CONFIG: configFile };
  const calls = [];
  const deps = {
    env,
    uid: process.getuid(),
    unit: "crow-jailed-test.scope",
    clock: () => 1000,
    tools: { bwrap: "/usr/bin/bwrap", systemdRun: "/usr/bin/systemd-run", nice: "/usr/bin/nice", ionice: "/usr/bin/ionice" },
    // A scratch tree is not under /opt: the install-root confinement is judged
    // against the case's own root.
    installRoots: [f.root],
    exists: (p) => existsSync(p),
    stat: (p) => statSync(p),
    readFile: (p) => (p === "/proc/meminfo" ? "MemAvailable: 67108864 kB\n" : readFileSync(p, "utf8")),
    pidAlive: () => true,
    sleep: async () => {},
    spawn: async (argv, opts) => {
      calls.push(argv);
      // A cad-python op has an output contract, so the fake run writes it.
      if (config.cad) {
        mkdirSync(join(opts.cwd, "out"), { recursive: true });
        writeFileSync(join(opts.cwd, "out", "schema.json"), JSON.stringify({ name: "probe", params: [] }));
      }
      return { exitCode: 0, signal: null, timedOut: false, stdout: "", stderr: "" };
    },
    ...overrides,
  };
  return { deps, calls, configFile, env };
}

const blenderRun = (f) => ({ profile: "blender", op: "build", scriptText: "print('hi')\n", caller: "interp-test" });
const CAD_LIMITS = { memoryMaxMb: 4096, wallMs: 120000, cpuset: [0] };
const cadRun = (f) => ({ profile: "cad-python", op: "schema", scriptText: "PARAMS = None\n", caller: "interp-test", limits: CAD_LIMITS });

/** The pairs of a `--ro-bind SOURCE DEST` argv. */
function roBinds(argv) {
  const out = [];
  for (let i = 0; i < argv.length - 2; i++) if (argv[i] === "--ro-bind") out.push({ source: argv[i + 1], dest: argv[i + 2] });
  return out;
}

const execPath = (argv) => argv[argv.lastIndexOf("--") + 1];

test("a binary behind a symlinked install dir is run from the RESOLVED path, and that path is mounted", async () => {
  const f = fixture();
  const versioned = join(f.root, "blender-4.2.0");
  const binary = install(versioned);
  // The library the broken run could not load: it lives beside the versioned binary.
  writeFileSync(join(versioned, "libblender_cpu_check.so"), "");
  const link = join(f.root, "blender");
  symlinkSync(versioned, link);
  const { deps, calls } = seam(f, { blender: { binary: join(link, "blender"), installDir: link } });
  const r = await runJailed(blenderRun(f), deps);
  assert.equal(r.status, "ok", r.message);
  assert.equal(calls.length, 1);
  const argv = calls[0];
  const resolved = realpathSync(binary);
  assert.equal(execPath(argv), resolved, `the jail must exec the resolved binary, got ${execPath(argv)}`);
  assert.notEqual(execPath(argv), join(link, "blender"), "the symlink's spelling does not exist inside the jail");
  const binds = roBinds(argv);
  const installBind = binds.find((b) => b.source === realpathSync(versioned));
  assert.ok(installBind, `the versioned install folder is bound, got ${JSON.stringify(binds.map((b) => b.source))}`);
  assert.equal(installBind.dest, realpathSync(versioned), "it is mounted at the path the exec path lives at");
  assert.ok(!argv.includes(link), "the symlink's spelling is never a mount");
});

test("a binary that resolves outside the install dir is refused, and nothing is started", async () => {
  const f = fixture();
  const versioned = join(f.root, "blender-4.2.0");
  install(versioned);
  const elsewhere = install(join(f.root, "elsewhere"));
  const { deps, calls } = seam(f, { blender: { binary: elsewhere, installDir: versioned } });
  const r = await runJailed(blenderRun(f), deps);
  assert.equal(r.status, "refused");
  assert.equal(
    r.message,
    say("interpreterOutside", {
      what: "the Blender binary",
      binary: realpathSync(elsewhere),
      root: `the Blender install folder (${realpathSync(versioned)})`,
      section: "blender",
    }),
  );
  assert.match(r.message, /outside/);
  assert.equal(calls.length, 0, "a refused interpreter never reaches the spawn seam");
});

test("the resolution is the rule, not the host filesystem: an injected realpath decides what runs", async () => {
  const f = fixture();
  const installDir = join(f.root, "install");
  install(installDir);
  // The binary's spelling does not exist on this host at all; the injected
  // realpath and stat say it is the real install's binary. Nothing here depends
  // on a symlink existing, so the rule itself is what is pinned.
  const spelledBinary = "/opt/blender/blender";
  const { deps, calls } = seam(
    f,
    { blender: { binary: spelledBinary, installDir } },
    {
      exists: (p) => p === spelledBinary || existsSync(p),
      realpath: (p) => (p === spelledBinary ? join(installDir, "blender") : realpathSync(p)),
      stat: (p) => (p === spelledBinary ? { isFile: () => true } : statSync(p)),
      readFile: (p) => (p === "/proc/meminfo" ? "MemAvailable: 67108864 kB\n" : readFileSync(p, "utf8")),
    },
  );
  const r = await runJailed(blenderRun(f), deps);
  assert.equal(r.status, "ok", r.message);
  assert.equal(execPath(calls[0]), join(installDir, "blender"), "the resolved path is what runs");
});

test("a config that names only the binary uses that binary's own folder as the install dir", async () => {
  const f = fixture();
  const installDir = join(f.root, "install");
  const binary = install(installDir);
  const { deps, calls } = seam(f, { blender: { binary } });
  const r = await runJailed(blenderRun(f), deps);
  assert.equal(r.status, "ok", r.message);
  assert.equal(execPath(calls[0]), realpathSync(binary), "the binary's own folder is what the jail mounts");
  const binds = roBinds(calls[0]);
  assert.ok(binds.some((b) => b.source === realpathSync(installDir)), "the install folder is bound");
});

test("a CAD python inside a symlinked venv is run from the resolved path, mounted at the resolved path", async () => {
  const f = fixture();
  const venvReal = join(f.root, "venv-real");
  const python = install(join(venvReal, "bin"), "python");
  const venvLink = join(f.root, "venv");
  symlinkSync(venvReal, venvLink);
  const { deps, calls } = seam(f, { cad: { root: f.root, venvDir: venvLink, python: join(venvLink, "bin", "python"), readOnlyPaths: [] } });
  const r = await runJailed(cadRun(f), deps);
  assert.equal(r.status, "ok", r.message);
  const argv = calls[0];
  const resolvedPython = realpathSync(python);
  assert.equal(execPath(argv), resolvedPython, `the CAD python runs from ${resolvedPython}`);
  const binds = roBinds(argv);
  assert.ok(binds.some((b) => b.source === realpathSync(venvReal) && b.dest === realpathSync(venvReal)), "the venv is mounted where the python resolves");
  assert.ok(binds.some((b) => b.source === resolvedPython && b.dest === resolvedPython), "the python itself is mounted at its resolved path");
});

test("a CAD python that resolves outside the venv is refused", async () => {
  const f = fixture();
  const venv = join(f.root, "venv");
  install(join(venv, "bin"), "python");
  const elsewhere = install(join(f.root, "elsewhere"), "python");
  const { deps, calls } = seam(f, { cad: { root: f.root, venvDir: venv, python: elsewhere, readOnlyPaths: [] } });
  const r = await runJailed(cadRun(f), deps);
  assert.equal(r.status, "refused");
  assert.equal(
    r.message,
    say("interpreterOutside", {
      what: "the CAD python",
      binary: realpathSync(elsewhere),
      root: "the CAD venv and its CAD read-only inputs",
      section: "cad",
    }),
  );
  assert.equal(calls.length, 0);
});

test("a CAD python inside one of the read-only inputs is accepted", async () => {
  const f = fixture();
  const venv = join(f.root, "venv");
  mkdirSync(join(venv, "bin"), { recursive: true });
  const store = join(f.root, "python-store");
  const python = install(store, "python3.12");
  const { deps, calls } = seam(f, { cad: { root: f.root, venvDir: venv, python, readOnlyPaths: [store] } });
  const r = await runJailed(cadRun(f), deps);
  assert.equal(r.status, "ok", r.message);
  assert.equal(execPath(calls[0]), realpathSync(python));
});