/**
 * Should-fix 5, the nits, and the end-of-run mapping (lane B, round 3).
 *
 * - `AllowedCPUs` is a no-op where the user manager's cgroup has no cpuset
 *   controller, so the scope also carries `CPUQuota=<100 x the cpuset size>%`,
 *   which is the guaranteed cap. The runner also reports the scope's own
 *   `cpu.max` (read from the host side, /sys is not mounted in the jail).
 * - The scope gets `TimeoutStopSec=5`.
 * - `sweepStaleUnits()` clears the FAILED state of the runner's `crow-jailed-*`
 *   units and never stops anything: an active `--scope` reports an empty
 *   `MainPID` on systemd 255, so a sweep that stopped units without a live pid
 *   stopped every other run in flight. The CLI runs it before each run.
 * - Only the kernel's own OOM evidence (`memory.events`, or the unit's
 *   `Result=oom-kill`) may report `oom`. The old "any SIGKILL under a memory cap"
 *   fallback is gone: the jail's own `kill -9` is not an OOM.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";

import { runnerWorld, blenderRun } from "./helpers/jailed-runner-scratch.mjs";
import * as core from "../scripts/jailed-runner/core.mjs";

const made = [];
const world = (opts = {}) => {
  const w = runnerWorld({ prefix: "crow-jr-scope-", ...opts });
  made.push(w.root);
  return w;
};
after(() => { for (const root of made) rmSync(root, { recursive: true, force: true }); });

const argsWith = (argv, prefix) => argv.filter((a) => String(a).startsWith(prefix));

test("the scope carries CPUQuota for the cpuset, and keeps AllowedCPUs", async () => {
  const w = world();
  const r = await core.runJailed(blenderRun({ limits: { memoryMaxMb: 2048, wallMs: 60000, cpuset: [2, 3] } }), w.deps);
  assert.equal(r.status, "ok", r.message);
  const argv = w.calls[0].argv;
  assert.deepEqual(argsWith(argv, "AllowedCPUs="), ["AllowedCPUs=2,3"], "the pin is still asked for");
  assert.deepEqual(argsWith(argv, "CPUQuota="), ["CPUQuota=200%"], "the quota is the guaranteed cap");
  // Eight CPUs is 800%, one CPU is 100%.
  const eight = world();
  await core.runJailed(blenderRun({ limits: { memoryMaxMb: 2048, wallMs: 60000, cpuset: [0, 1, 2, 3, 4, 5, 6, 7] } }), eight.deps);
  assert.deepEqual(argsWith(eight.calls[0].argv, "CPUQuota="), ["CPUQuota=800%"]);
});

test("the scope is not left hanging: TimeoutStopSec is set", async () => {
  const w = world();
  await core.runJailed(blenderRun(), w.deps);
  assert.deepEqual(argsWith(w.calls[0].argv, "TimeoutStopSec="), ["TimeoutStopSec=5"]);
});

test("the scope's own cpu.max is reported from the host side", async () => {
  const w = world();
  const cgroup = "/sys/fs/cgroup/user.slice/user-1000.slice/user@1000.service/crow-jailed-test.scope";
  const r = await core.runJailed(blenderRun({ limits: { memoryMaxMb: 2048, wallMs: 60000, cpuset: [0, 1] } }), {
    ...w.deps,
    readFile: (p) => {
      if (p === `${cgroup}/cpu.max`) return "200000 100000\n";
      return w.deps.readFile(p);
    },
  });
  assert.equal(r.status, "ok", r.message);
  assert.equal(r.cpuMax, "200000 100000", "the reading the kernel enforces is in the result");
  // The quota is the cpuset's size: 200000us per 100000us period is 2 CPUs.
  const [quota, period] = r.cpuMax.split(/\s+/).map(Number);
  assert.equal(quota / period, 2);
});

/**
 * The sweep's own exec seam: `list-units` answers with `units` (or fails), `show`
 * answers an EMPTY `MainPID` unless `mainPids` names the unit (the value systemd
 * 255 gives for an active `--scope`, i.e. exactly the reading the old sweep took
 * for a dead run), and every call is recorded so a `stop` could be found.
 */
function sweepExec(units, { mainPids = {}, listFails = false } = {}) {
  const calls = [];
  const exec = async (argv) => {
    calls.push(argv);
    const command = argv.slice(2).join(" ");
    if (command.startsWith("list-units")) {
      if (listFails) return { exitCode: 1, stdout: "" };
      return { exitCode: 0, stdout: `${units.join("\n")}\n` };
    }
    if (command.startsWith("show")) {
      const unit = argv[3];
      return { exitCode: 0, stdout: `${mainPids[unit] || ""}\n` };
    }
    return { exitCode: 0, stdout: "" };
  };
  return { calls, exec };
}

/** Every argument of every call, so a `stop` cannot hide inside one.
 * @param {string[][]} calls */
const stopping = (calls) => calls.filter((argv) => argv.some((a) => String(a).includes("stop")));

test("sweeping stale units: a failed unit is reset, and an ACTIVE unit with no MainPID is left alone", async () => {
  assert.equal(typeof core.sweepStaleUnits, "function", "the sweep is exported for the CLI");
  const { calls, exec } = sweepExec([
    "crow-jailed-1-a.scope loaded active running a live run",
    "crow-jailed-2-b.scope loaded failed failed a dead run",
    "other-unit.scope loaded active running not ours",
  ]);
  const report = await core.sweepStaleUnits({
    exec,
    systemctl: "/usr/bin/systemctl",
    env: { XDG_RUNTIME_DIR: "/run/user/1000" },
  });
  assert.equal(report.ok, true);
  // The one command that changes anything: the pattern's failed/inactive records.
  assert.deepEqual(calls[calls.length - 1], ["/usr/bin/systemctl", "--user", "reset-failed", "crow-jailed-*"]);
  assert.equal(report.reset, true, "the failed unit's record is reset");
  const failed = report.checked.find((u) => u.name === "crow-jailed-2-b.scope");
  assert.equal(failed && failed.activeState, "failed", `the failed unit is in the report: ${JSON.stringify(report.checked)}`);
  const live = report.checked.find((u) => u.name === "crow-jailed-1-a.scope");
  assert.equal(live && live.activeState, "active", "a live unit is reported as active, and nothing more is done to it");
  assert.ok(!report.checked.some((u) => u.name === "other-unit.scope"), "another program's units are not touched");
  // A host with no systemctl is a no-op, never a throw.
  const none = await core.sweepStaleUnits({ exec, systemctl: null });
  assert.equal(none.ok, false);
});

test("an active scope with an EMPTY MainPID is never stopped: the sweep leaves every run in flight alone", async () => {
  // systemd 255 reports `MainPID=` EMPTY for an active `--scope`, so a sweep that
  // stopped whatever had no live pid stopped every other run in flight.
  const { calls, exec } = sweepExec([
    "crow-jailed-11-a.scope loaded active running a run in flight",
    "crow-jailed-12-b.scope loaded active running another run in flight",
  ], { mainPids: {} });
  const report = await core.sweepStaleUnits({ exec, systemctl: "/usr/bin/systemctl", env: {} });
  assert.equal(report.ok, true);
  assert.deepEqual(report.checked.map((u) => u.activeState), ["active", "active"], "both runs are in flight");
  // `show` is not even asked: the sweep has no use for a scope's MainPID.
  assert.deepEqual(calls.filter((argv) => argv.includes("show")), [], "the sweep never asks for a live scope's pid");
  assert.deepEqual(stopping(calls), [], "an active run is never stopped");
});

test("no code path in the sweep ever issues stop, whatever the units look like", async () => {
  const listings = [
    [],
    ["crow-jailed-1.scope loaded active running x"],
    ["crow-jailed-1.scope loaded activating start x", "crow-jailed-2.scope loaded reloading reload x", "crow-jailed-3.scope loaded deactivating stop x"],
    ["crow-jailed-4.scope loaded failed failed x", "crow-jailed-5.scope loaded inactive dead x"],
    ["crow-jailed-6.scope not-found inactive dead x"],
  ];
  for (const units of listings) {
    for (const listFails of [false, true]) {
      const { calls, exec } = sweepExec(units, { listFails });
      await core.sweepStaleUnits({ exec, systemctl: "/usr/bin/systemctl", env: {}, prefix: "crow-jailed-" });
      assert.deepEqual(stopping(calls), [], `the sweep called stop for ${JSON.stringify(units)} (listFails ${listFails}): ${JSON.stringify(calls)}`);
    }
  }
});

test("a SIGKILL with no OOM evidence is failed, not oom: the jail's own kill is not an OOM", async () => {
  const w = world();
  const r = await core.runJailed(blenderRun({ limits: { memoryMaxMb: 512, wallMs: 60000, cpuset: [0] } }), {
    ...w.deps,
    spawn: async (argv, opts) => {
      w.calls.push({ argv, options: opts });
      return { exitCode: null, signal: "SIGKILL", timedOut: false, stdout: "", stderr: "" };
    },
  });
  assert.equal(r.status, "failed", `a SIGKILL with no OOM evidence must be failed, got ${r.status} ${r.message || ""}`);
  assert.equal(r.cap, null, "no cap is named: this is a plain failure");
});

test("an OOM is still reported from the kernel's own count", async () => {
  const w = world();
  const cgroup = "/sys/fs/cgroup/user.slice/user-1000.slice/user@1000.service/crow-jailed-test.scope";
  const r = await core.runJailed(blenderRun({ limits: { memoryMaxMb: 512, wallMs: 60000, cpuset: [0] } }), {
    ...w.deps,
    spawn: async (argv, opts) => {
      w.calls.push({ argv, options: opts });
      return { exitCode: null, signal: "SIGKILL", timedOut: false, stdout: "", stderr: "" };
    },
    readFile: (p) => {
      if (p === `${cgroup}/memory.events`) return "low 0\nhigh 0\nmax 9\noom 1\noom_kill 1\n";
      return w.deps.readFile(p);
    },
  });
  assert.equal(r.status, "oom", r.message);
});

/** A world with a fake `systemctl` answer, for the unit-result seam. */
function systemdWorld({ result = "success", quotaPerSec = "" } = {}) {
  const w = world();
  const exec = async (argv) => {
    const property = argv[0] === "/usr/bin/systemctl" && argv[2] === "show" ? argv[argv.indexOf("-p") + 1] : null;
    if (property === "Result") return { exitCode: 0, stdout: `${result}\n` };
    if (property === "CPUQuotaPerSecUSec") return { exitCode: 0, stdout: `${quotaPerSec}\n` };
    return { exitCode: 0, stdout: "\n" };
  };
  return { ...w, deps: { ...w.deps, exec } };
}

test("the unit's Result is still the second OOM source", async () => {
  const w = systemdWorld({ result: "oom-kill" });
  const r = await core.runJailed(blenderRun({ limits: { memoryMaxMb: 512, wallMs: 60000, cpuset: [0] } }), {
    ...w.deps,
    spawn: async (argv, opts) => {
      w.calls.push({ argv, options: opts });
      return { exitCode: null, signal: null, timedOut: false, stdout: "", stderr: "" };
    },
  });
  assert.equal(r.status, "oom", r.message);
});

test("when the cgroup has no cpu.max, the unit's own CPUQuotaPerSecUSec is the reading", async () => {
  const w = systemdWorld({ quotaPerSec: "2000000" });
  const r = await core.runJailed(blenderRun({ limits: { memoryMaxMb: 2048, wallMs: 60000, cpuset: [0, 1] } }), w.deps);
  assert.equal(r.status, "ok", r.message);
  assert.equal(r.cpuQuotaPerSecUSec, 2000000, "the quota systemd applied is in the result");
});

test("the CLI sweeps stale units before a run, and takes a run id", async () => {
  const { readFileSync } = await import("node:fs");
  const text = readFileSync(new URL("../scripts/jailed-runner/cli.mjs", import.meta.url), "utf8");
  assert.match(text, /sweepStaleUnits/, "the CLI calls the sweep");
  assert.ok(text.indexOf("sweepStaleUnits") < text.indexOf("runJailed("), "the sweep runs before the run");
  assert.ok(!/--run-dir/.test(text), "the CLI takes a run id, not a run directory path");
  assert.match(text, /--run-id/, "the CLI documents --run-id");
});