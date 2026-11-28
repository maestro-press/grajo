// C2 option A: the userns tier's /proc/<pid>/root probe (pi_sandbox.mjs
// probeProcRoot). Where bubblewrap can make a user namespace but not a PID
// namespace, host /proc is visible inside the sandbox; whether a bot can open a
// same-uid host process's /proc/<pid>/root depends on the kernel, so Crow
// PROBES it with a child of the spawn's exact shape and never assumes it.
//
// These tests pin:
//   - the token parsing, fail closed (denied / reachable / error, and anything
//     odd, a throw or no output is `error`);
//   - that probePiSandbox consults the probe ONLY in the userns tier, and that
//     a full (pidns) tier never runs it;
//   - parity: the probe's argv starts with exactly the userns spawn's /proc and
//     unshare flags, from the one shared builder (bwrapTierBase);
//   - defaultTierHoldsMask and the launch's `masksHold`;
//   - on a host where bubblewrap really runs: the real probe answers one of the
//     three tokens, and the same child OUTSIDE bwrap answers `reachable` (the
//     control: the child can tell the two apart). Skipped cleanly elsewhere.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

import {
  BWRAP_BASE, BWRAP_BASE_NO_PIDNS, PROC_ROOT_ANSWERS, bwrapTierBase, defaultTierHoldsMask, probePiSandbox,
  probeProcRoot, procRootProbeArgs, wrapPiSpawn, _resetPiSandboxForTest,
} from "../scripts/pi-bots/pi_sandbox.mjs";

/** The /proc- and namespace-shaping flags of an argv (before its `--`). */
function procAndUnshare(args) {
  const end = args.indexOf("--");
  const head = end === -1 ? args : args.slice(0, end);
  const out = [];
  for (let i = 0; i < head.length; i++) {
    const a = head[i];
    if (a.startsWith("--unshare-")) out.push(a);
    else if (a === "--proc") out.push(a, head[i + 1]);
    else if (a === "--dev-bind" && head[i + 1] === "/" && head[i + 2] === "/") out.push(a, "/", "/");
  }
  return out;
}

test("probeProcRoot: exactly one known token counts; everything else is `error` (fail closed)", () => {
  assert.deepEqual([...PROC_ROOT_ANSWERS], ["denied", "reachable", "error"]);
  const ask = (out) => probeProcRoot("/b", { run: () => out, nodeBin: "/n", targetPid: 42 });
  assert.equal(ask("denied"), "denied");
  assert.equal(ask("denied\n"), "denied", "a trailing newline is the same token");
  assert.equal(ask("reachable"), "reachable");
  assert.equal(ask("error"), "error");
  for (const odd of [null, undefined, "", "denied reachable", "DENIED", "denied\nreachable", "ok", 0, {}]) {
    assert.equal(ask(odd), "error", "odd output " + JSON.stringify(odd) + " is not an answer");
  }
  assert.equal(probeProcRoot("/b", { run: () => { throw new Error("timeout"); } }), "error", "a throwing runner is error");
});

test("parity: the probe child runs under the userns spawn's exact /proc and unshare flags (one builder)", () => {
  assert.deepEqual(bwrapTierBase(false), [...BWRAP_BASE_NO_PIDNS]);
  assert.deepEqual(bwrapTierBase(true), [...BWRAP_BASE]);
  assert.notEqual(bwrapTierBase(false), bwrapTierBase(false), "a fresh array every call");
  const probeArgs = procRootProbeArgs("/n/node", 4242);
  assert.deepEqual(probeArgs.slice(0, BWRAP_BASE_NO_PIDNS.length + 1), [...BWRAP_BASE_NO_PIDNS, "--"]);
  assert.deepEqual(probeArgs.slice(-1), ["4242"]);
  assert.ok(!probeArgs.includes("--proc") && !probeArgs.includes("--unshare-pid"), "no fresh /proc, no PID namespace");

  const userns = { ok: true, pidns: false, bindFd: false, bwrap: "/b", procRoot: "denied" };
  const w = wrapPiSpawn("/n/node", ["cli.js"], { mode: "auto", probe: userns, env: {}, sockets: [], runtimeDirs: [], roDirs: [] });
  assert.equal(w.tier, "userns");
  assert.deepEqual(procAndUnshare(probeArgs), procAndUnshare(w.args), "the probe's /proc and unshare parts are the spawn's");
  // And with masks/pins in the argv the /proc and unshare parts still match.
  const masked = wrapPiSpawn("/n/node", ["cli.js"], { mode: "auto", probe: userns, env: {}, sockets: ["/run/docker.sock"],
    runtimeDirs: ["/tmp"], roDirs: [], infoFd: 3 });
  assert.deepEqual(procAndUnshare(probeArgs), procAndUnshare(masked.args));
});

test("probePiSandbox: the userns tier runs the probe and caches its answer; the pidns tier never runs it", () => {
  const prevMode = process.env.CROW_PI_SANDBOX;
  delete process.env.CROW_PI_SANDBOX;
  try {
    for (const answer of ["denied", "reachable", "garbage", null]) {
      _resetPiSandboxForTest();
      const asked = [];
      const p = probePiSandbox({
        force: true, bwrap: "/b", setpriv: null, bwrapHelp: "",
        runProbe: (bin, args) => (args.includes("--unshare-pid") ? "no pidns" : null),
        runProcRootProbe: (bin, args) => { asked.push([bin, args]); return answer; },
      });
      assert.deepEqual([p.ok, p.pidns], [true, false]);
      assert.equal(asked.length, 1, "consulted once for the userns tier");
      assert.equal(asked[0][0], "/b");
      assert.deepEqual(asked[0][1].slice(0, BWRAP_BASE_NO_PIDNS.length), [...BWRAP_BASE_NO_PIDNS]);
      assert.equal(asked[0][1].at(-1), String(process.pid), "the target is this process, outside the sandbox");
      assert.equal(p.procRoot, answer === "denied" || answer === "reachable" ? answer : "error");
      assert.equal(defaultTierHoldsMask(p), answer === "denied");
      // Cached on the tier's own cadence: a second call inside the retry window runs nothing.
      probePiSandbox({ runProcRootProbe: () => { asked.push("again"); return "denied"; } });
      assert.equal(asked.length, 1);
    }
    // The full tier: the probe is never consulted, and its answer is null.
    _resetPiSandboxForTest();
    let consulted = 0;
    const full = probePiSandbox({ force: true, bwrap: "/b", setpriv: null, bwrapHelp: "", runProbe: () => null,
      runProcRootProbe: () => { consulted += 1; return "reachable"; } });
    assert.deepEqual([full.ok, full.pidns, full.procRoot, consulted], [true, true, null, 0]);
    assert.equal(defaultTierHoldsMask(full), true);
    // No bubblewrap at all: no userns tier, nothing to ask.
    _resetPiSandboxForTest();
    const none = probePiSandbox({ force: true, bwrap: null, setpriv: null, runProcRootProbe: () => { consulted += 1; return "denied"; } });
    assert.deepEqual([none.ok, none.procRoot, consulted], [false, null, 0]);
    assert.equal(defaultTierHoldsMask(none), false);
  } finally {
    if (prevMode === undefined) delete process.env.CROW_PI_SANDBOX; else process.env.CROW_PI_SANDBOX = prevMode;
    _resetPiSandboxForTest();
  }
});

test("the launch's masksHold: pidns always; userns only after a `denied` answer", () => {
  const launch = (probe) => wrapPiSpawn("/n/node", ["cli.js"], { mode: "auto", probe, env: {}, sockets: [], runtimeDirs: [], roDirs: [] });
  const base = { ok: true, bindFd: false, bwrap: "/b" };
  assert.equal(launch({ ...base, pidns: true }).masksHold, true);
  assert.equal(launch({ ...base, pidns: false, procRoot: "denied" }).masksHold, true);
  for (const procRoot of ["reachable", "error", null, undefined]) {
    const w = launch({ ...base, pidns: false, procRoot });
    assert.deepEqual([w.tier, w.masksHold], ["userns", false], String(procRoot));
  }
});

// ---- the real thing, where bubblewrap runs ----
_resetPiSandboxForTest();
const REAL = probePiSandbox({ force: true });
_resetPiSandboxForTest();
const noBwrap = REAL.ok ? false : "bubblewrap unavailable here: " + REAL.reason;

test("real bwrap: a normal host has the PID-namespace tier, so the probe is not consulted", { skip: noBwrap }, () => {
  if (REAL.pidns !== true) return; // a host with only the userns tier is the next test's business
  assert.equal(REAL.procRoot, null, "the pidns tier records no /proc/<pid>/root answer");
  assert.equal(defaultTierHoldsMask(REAL), true);
});

test("real bwrap: the userns-shaped child answers one token, and the same child outside bwrap reaches /proc/<pid>/root", { skip: noBwrap }, (t) => {
  // Is the userns-only shape itself runnable here? (On a host where it is not,
  // there is no userns tier and nothing to probe.)
  const shape = spawnSync(REAL.bwrap, [...bwrapTierBase(false), "--", "/bin/true"], { timeout: 5000 });
  if (shape.status !== 0) { t.skip("bwrap cannot run the userns-only shape here"); return; }
  const answer = probeProcRoot(REAL.bwrap);
  assert.ok(PROC_ROOT_ANSWERS.includes(answer), answer);
  t.diagnostic("userns-tier /proc/<pid>/root answer on this host: " + answer);
  // The kernel's ptrace-read check (commoncap) refuses a caller in a child user
  // namespace with no capability in the target's: a userns-only child must never
  // reach a host process's root. `error` (e.g. a hidepid /proc) fails closed.
  assert.notEqual(answer, "reachable", "a userns-only bwrap child must not reach /proc/<host pid>/root");
  // The control: the same child, NOT in a sandbox, against the same target. A
  // same-uid process in the same user namespace may open it, so it must say
  // `reachable` — otherwise the child could not tell the two apart.
  const args = procRootProbeArgs(process.execPath, process.pid);
  const childArgs = args.slice(args.indexOf("--") + 1);
  const control = spawnSync(childArgs[0], childArgs.slice(1), { timeout: 5000, encoding: "utf8", env: { PATH: "/usr/bin:/bin" } });
  assert.equal(control.status, 0, control.stderr);
  assert.equal(control.stdout.trim(), "reachable", "outside the sandbox the target's root opens");
});
