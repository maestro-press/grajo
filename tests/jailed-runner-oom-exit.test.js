/**
 * How a run the kernel OOM-killed is reported (#57 build step 2, rounds 1 and 2).
 *
 * `systemd-run --collect` removes the scope the moment it ends, so the cgroup's
 * own `memory.events` (where the kernel's `oom_kill` count lives) was gone
 * before the runner's first reading after the process exited: a 512 MB cap and a
 * script that allocated until the kernel killed it came back as `failed` with an
 * empty message and `peakRssBytes` stale from the last live poll.
 *
 * Round 1 removed `--collect` and read `memory.events` once more AFTER the
 * process exited. That is not enough on its own: the cgroup DIRECTORY still goes
 * away with the scope's last process, even though the unit itself stays loaded
 * (systemd records `Failed with result 'oom-kill'` in the user journal every
 * time), so the live suite's memory-cap case still came back `failed` about half
 * the time.
 *
 * Round 2's rule, pinned here: two sources, either one saying OOM means `oom`.
 * The cgroup's own `memory.events` (live polls and the post-exit reading), and
 * the unit's own `Result`, asked of systemd AFTER the process exited and BEFORE
 * the unit is stopped and `reset-failed` (`Result=oom-kill` survives until that
 * reset). `MemoryPeak` is the fallback for a peak no cgroup read could give.
 * When neither source says OOM, the old mapping stands (SIGKILL under a memory
 * cap, else a non-zero exit).
 *
 * Scratch lives outside /tmp (the jail mounts its own tmpfs there, so the core
 * refuses a run dir on it). Nothing is really started: both seams are injected.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { scratchRoot } from "./helpers/jailed-runner-scratch.mjs";
import { runJailed } from "../scripts/jailed-runner/core.mjs";

const T = scratchRoot("crow-jailed-oom-");
after(() => rmSync(T, { recursive: true, force: true }));

const UNIT = "crow-jailed-test.scope";
const MiB = 1024 * 1024;
const UID = typeof process.getuid === "function" ? process.getuid() : 0;
const CGROUP = `/sys/fs/cgroup/user.slice/user-${UID}.slice/user@${UID}.service/${UNIT}`;

let seq = 0;

/**
 * A world whose cgroup behaves like systemd's: the files are there while the
 * unit is loaded, the oom counters only show the kill once the process has
 * exited, and the whole DIRECTORY can be gone by the post-exit reading (that is
 * the live race this round fixes).
 *
 * `spawnDelayMs` keeps the run "alive" long enough for the live polling to take
 * a reading first, which is what makes the post-exit reading the decisive one.
 * `systemdResult` / `systemdPeak` are what `systemctl show` answers; the calls
 * go into `execCalls`, so the exact command and its place in the sequence are
 * pinned.
 */
function world({
  result = { exitCode: null, signal: null, timedOut: false, stdout: "", stderr: "" },
  spawnDelayMs = 20,
  spawnThrows = false,
  cgroup = true,
  systemdResult = "success",
  systemdPeak = "",
  stopViaSystemctl = false,
} = {}) {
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
  const configFile = join(root, "jailed-runner.json");
  writeFileSync(configFile, JSON.stringify({ runBase: base, blender: { binary: blenderBin, installDir: blenderDir } }), { mode: 0o600 });
  chmodSync(configFile, 0o600);
  const env = { HOME: home, XDG_RUNTIME_DIR: xdg, XDG_STATE_HOME: join(root, "state"), CROW_JAILED_RUNNER_CONFIG: configFile };
  const timeline = [];
  const execCalls = [];
  const state = { argv: null, exited: false };
  const collected = () => !!state.argv && state.argv.includes("--collect") && state.exited;
  const cgroupRead = (p, name, value) => {
    if (p !== join(CGROUP, name)) return undefined;
    timeline.push(`read:${name}`);
    // A collected unit, or the scope's cgroup folder that went away with its
    // last process: nothing to read, exactly what the live race looked like.
    if (!cgroup || collected()) throw Object.assign(new Error("the cgroup is gone"), { code: "ENOENT" });
    return value();
  };
  const deps = {
    env,
    uid: UID,
    unit: UNIT,
    clock: () => 1000,
    pollMs: 2,
    tools: { bwrap: "/usr/bin/bwrap", systemdRun: "/usr/bin/systemd-run", nice: "/usr/bin/nice", ionice: "/usr/bin/ionice", systemctl: "/usr/bin/systemctl" },
    installRoots: [root],
    exists: (p) => p !== "/opt/blender/blender" && existsSync(p),
    stat: (p) => statSync(p),
    readFile: (p) => {
      if (p === "/proc/meminfo") return "MemAvailable: 67108864 kB\n";
      const peak = cgroupRead(p, "memory.peak", () => `${state.exited ? 480 * MiB : 64 * MiB}\n`);
      if (peak !== undefined) return peak;
      const events = cgroupRead(p, "memory.events", () => (
        // The kernel's kill lands as the scope ends: only a reading taken after
        // the process exited can see it.
        state.exited ? "low 0\nhigh 0\nmax 480\noom 1\noom_kill 1\n" : "low 0\nhigh 0\nmax 0\noom 0\noom_kill 0\n"
      ));
      if (events !== undefined) return events;
      return readFileSync(p, "utf8");
    },
    pidAlive: () => true,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 2))),
    spawn: async (argv) => {
      if (spawnThrows) {
        timeline.push("start-failed");
        throw new Error("the scope could not be started");
      }
      state.argv = argv;
      if (spawnDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, spawnDelayMs));
      state.exited = true;
      timeline.push("exit");
      return { ...result };
    },
    // Every systemctl call of the runner: the Result/MemoryPeak queries and the
    // cleanup. Recorded so the order "query, then stop, then reset-failed" is a
    // test, not a comment.
    exec: async (argv) => {
      const property = argv[0] === "/usr/bin/systemctl" && argv[2] === "show" ? argv[argv.indexOf("-p") + 1] : null;
      execCalls.push(argv);
      if (property) {
        timeline.push(`systemctl:${property}`);
        return { exitCode: 0, signal: null, timedOut: false, stdout: `${property === "Result" ? systemdResult : systemdPeak}\n`, stderr: "" };
      }
      timeline.push(`systemctl:${argv[2]}`);
      return { exitCode: 0, signal: null, timedOut: false, stdout: "", stderr: "" };
    },
    ...(stopViaSystemctl ? {} : {
      stopUnit: async (unit) => {
        timeline.push("stop-unit");
        assert.equal(unit, UNIT, "the runner cleans up its own unit");
      },
    }),
  };
  return { root, base, env, deps, state, timeline, execCalls };
}

const run = (w) => runJailed(
  { profile: "blender", op: "build", scriptText: "print('allocate')\n", caller: "oom-test", limits: { memoryMaxMb: 512, wallMs: 60000, cpuset: [0] } },
  w.deps,
);

test("a kernel OOM kill is reported as oom from the reading taken after the process exited", async () => {
  const w = world();
  const r = await run(w);
  assert.equal(r.status, "oom", `expected oom, got ${r.status} ${r.message || ""}`);
  assert.equal(r.exitCode, null);
  assert.equal(r.peakRssBytes, 480 * MiB, "the peak from the final reading is reported");
});

test("nothing collects the scope behind the runner's back", async () => {
  const w = world();
  await run(w);
  assert.ok(Array.isArray(w.state.argv) && w.state.argv.length > 0, "the run reached the spawn seam");
  assert.ok(!w.state.argv.includes("--collect"), `the argv still asks systemd to collect the unit: ${w.state.argv.filter((a) => a.includes("collect"))}`);
});

test("the runner reads the scope AFTER the process exited, then stops and clears its own unit", async () => {
  const w = world();
  const r = await run(w);
  assert.equal(r.status, "oom");
  const exitAt = w.timeline.indexOf("exit");
  const stopAt = w.timeline.indexOf("stop-unit");
  assert.ok(exitAt >= 0, "the fake run exited");
  assert.ok(stopAt > exitAt, "the unit is cleaned up only after the run ended");
  const eventsAfterExit = w.timeline.findIndex((entry, i) => i > exitAt && entry === "read:memory.events");
  assert.ok(eventsAfterExit > exitAt, `memory.events must be read after the process exited: ${JSON.stringify(w.timeline)}`);
  assert.ok(eventsAfterExit < stopAt, `the reading must happen before the unit is cleaned up: ${JSON.stringify(w.timeline)}`);
  assert.equal(w.timeline.filter((e) => e === "stop-unit").length, 1, "one cleanup, not one per poll");
});

test("when the cgroup is already gone, the unit's own Result still reports the OOM kill", async () => {
  // The live race: systemd recorded the kill, the cgroup directory vanished with
  // the scope's last process, and the exit status carries no signal at all.
  const w = world({ cgroup: false, systemdResult: "oom-kill" });
  const r = await run(w);
  assert.equal(r.status, "oom", `expected oom from the unit's Result, got ${r.status} ${r.message || ""}`);
  assert.deepEqual(
    w.execCalls[0],
    ["/usr/bin/systemctl", "--user", "show", "-p", "Result", "--value", UNIT],
    "systemd is asked for the unit's own Result",
  );
  const exitAt = w.timeline.indexOf("exit");
  const queryAt = w.timeline.indexOf("systemctl:Result");
  const stopAt = w.timeline.indexOf("stop-unit");
  assert.ok(queryAt > exitAt, `the Result is read after the process exited: ${JSON.stringify(w.timeline)}`);
  assert.ok(queryAt < stopAt, `the Result is read before the unit is cleaned up: ${JSON.stringify(w.timeline)}`);
});

test("the unit's MemoryPeak is the fallback when no cgroup reading gave a peak", async () => {
  const w = world({ cgroup: false, systemdResult: "oom-kill", systemdPeak: String(512 * MiB) });
  const r = await run(w);
  assert.equal(r.status, "oom");
  assert.equal(r.peakRssBytes, 512 * MiB, "the unit's own peak is reported when the cgroup had none");
  assert.ok(
    w.execCalls.some((a) => a.includes("MemoryPeak")),
    `the fallback asks for MemoryPeak: ${JSON.stringify(w.execCalls.map((a) => a.slice(2).join(" ")))}`,
  );
});

test("Result success with an oom_kill count in memory.events is still oom", async () => {
  const w = world({ systemdResult: "success" });
  const r = await run(w);
  assert.equal(r.status, "oom", "either source saying OOM is enough");
});

test("with neither source saying OOM a SIGKILL is failed, and a non-zero exit is failed", async () => {
  const killed = world({ cgroup: false, systemdResult: "success", result: { exitCode: null, signal: "SIGKILL", timedOut: false } });
  assert.equal((await run(killed)).status, "failed", "a bare SIGKILL is not an OOM: the jail's own kill looks the same");

  const failedRun = world({ cgroup: false, systemdResult: "success", result: { exitCode: 1, signal: null, timedOut: false } });
  const failed = await run(failedRun);
  assert.equal(failed.status, "failed", "systemd's success is never an OOM");
  assert.equal(failed.exitCode, 1);
});

test("the unit is asked before it is stopped and reset-failed", async () => {
  // No stopUnit fake here: the cleanup itself goes through the same seam, so the
  // whole systemctl sequence of one run is the timeline.
  const w = world({ cgroup: false, systemdResult: "oom-kill", stopViaSystemctl: true });
  const r = await run(w);
  assert.equal(r.status, "oom");
  const queries = w.execCalls.map((argv) => argv.slice(2).join(" "));
  assert.deepEqual(queries, [
    `show -p Result --value ${UNIT}`,
    `show -p MemoryPeak --value ${UNIT}`,
    `show -p CPUQuotaPerSecUSec --value ${UNIT}`,
    `stop ${UNIT}`,
    `reset-failed ${UNIT}`,
  ], `one query, the peak and quota fallbacks, then the cleanup: ${JSON.stringify(queries)}`);
  const resetAt = w.timeline.indexOf("systemctl:reset-failed");
  const resultAt = w.timeline.indexOf("systemctl:Result");
  assert.ok(resultAt >= 0 && resetAt > resultAt, "the Result is read while it still exists");
});

test("a run that could not be started still clears its unit", async () => {
  const w = world({ spawnThrows: true });
  const r = await run(w);
  assert.equal(r.status, "refused");
  assert.match(r.message, /^Cannot run: the jailed run could not be started/);
  assert.ok(w.timeline.includes("stop-unit"), `the unit is released on the failure path too: ${JSON.stringify(w.timeline)}`);
});