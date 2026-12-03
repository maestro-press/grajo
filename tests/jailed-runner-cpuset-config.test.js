/**
 * The default CPU set comes from the operator config (#57 build step 2, round 1
 * fix).
 *
 * The default was hard-coded to CPUs 0-7, which collides with the box's other
 * headless Blender batches. The rule now: the default is the operator config's
 * `blender.cpuset` (or `cad.cpuset`), validated against the same ceilings a
 * caller's choice is; a caller may name a SUBSET of that default and never a CPU
 * outside it; and with no configured value the old 0-7 default stands.
 *
 * The run seam is injected, so the argv (and the refusal) is all these cases
 * read. Nothing is started. Scratch lives outside /tmp (the jail mounts its own
 * tmpfs there, so the core refuses a run dir on it).
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { scratchRoot } from "./helpers/jailed-runner-scratch.mjs";
import { runJailed, LIMITS, LIMIT_CEILINGS, say } from "../scripts/jailed-runner/core.mjs";

const T = scratchRoot("crow-jailed-cpuset-");
after(() => rmSync(T, { recursive: true, force: true }));

let seq = 0;

function world() {
  const root = join(T, `case-${++seq}`);
  const base = join(root, "runs");
  const home = join(T, `home-${seq}`);
  const xdg = join(root, "xdg");
  for (const d of [base, home, xdg]) {
    mkdirSync(d, { recursive: true, mode: 0o700 });
    chmodSync(d, 0o700);
  }
  const blenderDir = join(root, "blender");
  mkdirSync(blenderDir, { recursive: true });
  const blenderBin = join(blenderDir, "blender");
  writeFileSync(blenderBin, "#!/bin/sh\n");
  chmodSync(blenderBin, 0o755);
  return { root, base, home, xdg, blenderDir, blenderBin };
}

/**
 * Write the operator config and return the injected deps. `cpuset === undefined`
 * leaves the key out entirely; anything else is written as it is, so a malformed
 * value can be tested too.
 */
function seam(w, { cpuset = undefined, cad = false } = {}) {
  const config = cad
    ? { cad: { root: w.root, venvDir: w.blenderDir, python: w.blenderBin, readOnlyPaths: [] } }
    : { blender: { binary: w.blenderBin, installDir: w.blenderDir } };
  if (cpuset !== undefined) {
    const section = cad ? "cad" : "blender";
    config[section] = { ...config[section], cpuset };
  }
  const configFile = join(w.root, "jailed-runner.json");
  writeFileSync(configFile, JSON.stringify({ runBase: w.base, ...config }), { mode: 0o600 });
  chmodSync(configFile, 0o600);
  const env = { HOME: w.home, XDG_RUNTIME_DIR: w.xdg, XDG_STATE_HOME: join(w.root, "state"), CROW_JAILED_RUNNER_CONFIG: configFile };
  const calls = [];
  const deps = {
    env,
    uid: process.getuid(),
    unit: "crow-jailed-test.scope",
    clock: () => 1000,
    tools: { bwrap: "/usr/bin/bwrap", systemdRun: "/usr/bin/systemd-run", nice: "/usr/bin/nice", ionice: "/usr/bin/ionice" },
    installRoots: [w.root],
    exists: (p) => existsSync(p),
    stat: (p) => statSync(p),
    readFile: (p) => (p === "/proc/meminfo" ? "MemAvailable: 67108864 kB\n" : readFileSync(p, "utf8")),
    pidAlive: () => true,
    sleep: async () => {},
    spawn: async (argv, opts) => {
      calls.push(argv);
      // A cad-python op has an output contract, so the fake run writes it.
      if (cad) {
        mkdirSync(join(opts.cwd, "out"), { recursive: true });
        writeFileSync(join(opts.cwd, "out", "schema.json"), JSON.stringify({ name: "probe", params: [] }));
      }
      return { exitCode: 0, signal: null, timedOut: false, stdout: "", stderr: "" };
    },
  };
  return { deps, calls, configFile };
}

const blender = (w, limits) => ({ profile: "blender", op: "build", scriptText: "print('x')\n", caller: "cpuset-test", limits });
const cadRun = (w, limits) => ({ profile: "cad-python", op: "schema", scriptText: "PARAMS = None\n", caller: "cpuset-test", limits });

const allowedCpus = (argv) => argv.find((a) => a.startsWith("AllowedCPUs="));

test("with no configured cpuset the default is still CPUs 0-7", async () => {
  const w = world();
  const { deps, calls } = seam(w);
  assert.deepEqual([...LIMITS.blender.cpuset], [0, 1, 2, 3, 4, 5, 6, 7], "the in-code default is unchanged");
  const r = await runJailed(blender(w, { memoryMaxMb: 2048, wallMs: 60000 }), deps);
  assert.equal(r.status, "ok", r.message);
  assert.equal(allowedCpus(calls[0]), "AllowedCPUs=0-7");
});

test("the configured cpuset is the default, and it is what the scope gets", async () => {
  const w = world();
  const { deps, calls } = seam(w, { cpuset: [28, 29] });
  const r = await runJailed(blender(w, { memoryMaxMb: 2048, wallMs: 60000 }), deps);
  assert.equal(r.status, "ok", r.message);
  assert.equal(allowedCpus(calls[0]), "AllowedCPUs=28,29");
});

test("a caller may lower the configured set to a subset of it", async () => {
  const w = world();
  const { deps, calls } = seam(w, { cpuset: [8, 9, 10, 11] });
  const r = await runJailed(blender(w, { memoryMaxMb: 2048, wallMs: 60000, cpuset: [9, 10] }), deps);
  assert.equal(r.status, "ok", r.message);
  assert.equal(allowedCpus(calls[0]), "AllowedCPUs=9,10");
});

test("a CPU outside the configured set is refused, and nothing is started", async () => {
  const w = world();
  const { deps, calls } = seam(w, { cpuset: [8, 9, 10, 11] });
  const r = await runJailed(blender(w, { memoryMaxMb: 2048, wallMs: 60000, cpuset: [8, 28] }), deps);
  assert.equal(r.status, "refused");
  assert.equal(r.message, say("limitCpusetSubset"));
  assert.equal(calls.length, 0);
});

test("a configured cpuset is held to the same ceilings a caller's choice is", async () => {
  const cases = [
    [[0, 1, 2, 3, 4, 5, 6, 7, 8], /more than|at most/],
    [[0, 32], /between 0 and/],
    [[], /at least one/],
    [[1, 1], /distinct/],
    ["0-7", /list/],
  ];
  for (const [cpuset, re] of cases) {
    const w = world();
    const { deps, calls } = seam(w, { cpuset });
    const r = await runJailed(blender(w, { memoryMaxMb: 2048, wallMs: 60000 }), deps);
    assert.equal(r.status, "refused", `cpuset ${JSON.stringify(cpuset)} must be refused`);
    assert.match(r.message, /^Cannot run: the operator config file \(/, `cpuset ${JSON.stringify(cpuset)}: ${r.message}`);
    assert.match(r.message, re, `cpuset ${JSON.stringify(cpuset)}: ${r.message}`);
    assert.equal(calls.length, 0);
  }
});

test("cad-python takes its default from the cad section, and a caller narrows it", async () => {
  const w = world();
  const { deps, calls } = seam(w, { cpuset: [4, 5], cad: true });
  const ok = await runJailed(cadRun(w, { memoryMaxMb: 4096, wallMs: 120000, cpuset: [4] }), deps);
  assert.equal(ok.status, "ok", ok.message);
  assert.equal(allowedCpus(calls[0]), "AllowedCPUs=4");

  const w2 = world();
  const second = seam(w2, { cpuset: [4, 5], cad: true });
  const outside = await runJailed(cadRun(w2, { memoryMaxMb: 4096, wallMs: 120000, cpuset: [6] }), second.deps);
  assert.equal(outside.status, "refused");
  assert.equal(outside.message, say("limitCpusetSubset"));
  assert.equal(second.calls.length, 0);
});

test("cad-python with no configured cpuset keeps its own rule: all three limits, within the ceilings", async () => {
  const w = world();
  const { deps, calls } = seam(w, { cad: true });
  // No configured default means there is no set to be a subset of, so a CPU
  // inside the ceilings is accepted.
  const r = await runJailed(cadRun(w, { memoryMaxMb: 4096, wallMs: 120000, cpuset: [12] }), deps);
  assert.equal(r.status, "ok", r.message);
  assert.equal(allowedCpus(calls[0]), "AllowedCPUs=12");
  assert.equal(LIMIT_CEILINGS.cpusetMaxCpu, 31);
});