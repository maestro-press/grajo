/**
 * Blocking 6 (lane B, round 3): the jail had no seccomp filter.
 *
 * The runner's tier had bubblewrap's namespaces, a dropped capability set, a
 * closed network and no /dev/dri, but the kernel surface a run has no use for
 * (keyrings, io_uring, ptrace, bpf, perf_event_open, userfaultfd, kexec, the mount
 * API, unshare, setns, pivot_root) was all reachable. The filter is the one the
 * contain tier already uses, `scripts/pi-bots/pi_seccomp.mjs`: it is handed to
 * bwrap as `--seccomp <fd>` from an extra stdio fd, exactly as pi_contain does.
 *
 * There is no "no seccomp" tier here: an architecture with no filter table is a
 * frozen refusal, never an unfiltered run.
 *
 * The live cases (a real jail, real syscalls) are in
 * tests/jailed-runner-live.test.js.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";

import { runnerWorld, blenderRun } from "./helpers/jailed-runner-scratch.mjs";
import * as core from "../scripts/jailed-runner/core.mjs";
import { DENY_EPERM, SYSCALLS, buildSeccompProgram, seccompSupported } from "../scripts/pi-bots/pi_seccomp.mjs";

const made = [];
const world = (opts = {}) => {
  const w = runnerWorld({ prefix: "crow-jr-seccomp-", ...opts });
  made.push(w.root);
  return w;
};
after(() => { for (const root of made) rmSync(root, { recursive: true, force: true }); });

/** Lane B's list: every call the jail must refuse with EPERM. */
const LANE_B = Object.freeze([
  "keyctl", "add_key", "request_key",
  "io_uring_setup", "io_uring_enter", "io_uring_register",
  "bpf", "perf_event_open", "ptrace", "userfaultfd",
  "kexec_load", "kexec_file_load",
  "mount", "umount2", "move_mount", "open_tree", "fsopen", "fsconfig", "fsmount", "fspick", "mount_setattr", "pivot_root",
  "unshare", "setns",
]);

test("the filter denies every call on lane B's list, on both architectures", () => {
  for (const name of LANE_B) assert.ok(DENY_EPERM.includes(name), `pi_seccomp's DENY_EPERM is missing ${name}`);
  for (const arch of ["x64", "arm64"]) {
    const numbered = SYSCALLS[arch];
    for (const name of LANE_B) assert.equal(typeof numbered[name], "number", `${arch} has no syscall number for ${name}`);
  }
  // And the program really builds for this host, which is what the runner needs.
  if (seccompSupported()) {
    const program = buildSeccompProgram();
    assert.ok(Buffer.isBuffer(program) && program.length >= 8 && program.length % 8 === 0, "a classic-BPF program");
  }
});

test("the jail argv hands bwrap the filter as --seccomp <fd>, from an extra stdio fd", async () => {
  const w = world();
  const r = await core.runJailed(blenderRun(), w.deps);
  assert.equal(r.status, "ok", r.message);
  assert.equal(typeof core.SECCOMP_CHILD_FD, "number");
  const argv = w.calls[0].argv;
  const at = argv.indexOf("--seccomp");
  assert.ok(at > 0, `the bwrap argv carries the filter: ${JSON.stringify(argv)}`);
  assert.equal(argv[at + 1], String(core.SECCOMP_CHILD_FD), "the fd is the one the runner hands over");
  assert.ok(at < argv.lastIndexOf("--"), "the flag is bwrap's, before the command line");
  assert.ok(argv.indexOf("--cap-drop") < at, "the filter is installed after the isolation flags");
});

test("an architecture with no filter table is refused: there is no unfiltered tier", async () => {
  const w = world();
  const r = await core.runJailed(blenderRun(), {
    ...w.deps,
    seccompSupported: () => false,
  });
  assert.equal(r.status, "refused", `a host without the filter must refuse, got ${r.status}`);
  assert.match(r.message, /seccomp/, `the refusal names the filter: ${r.message}`);
  assert.match(r.message, /architecture/, `the refusal says why: ${r.message}`);
  assert.equal(w.calls.length, 0, "nothing was started");
});

test("the filter's bytes really reach the child on the agreed fd", async () => {
  if (!seccompSupported()) return;
  const program = buildSeccompProgram();
  const child = [
    "const fs = require('node:fs');",
    "const buf = Buffer.alloc(4096);",
    `const n = fs.readSync(${core.SECCOMP_CHILD_FD}, buf, 0, 4096, 0);`,
    "process.stdout.write(buf.subarray(0, n).toString('hex'));",
  ].join("\n");
  const r = await core.spawnCommand([process.execPath, "-e", child], { timeoutMs: 30000, seccomp: program });
  assert.equal(r.startError, undefined);
  assert.equal(r.exitCode, 0, `the child could not read the fd: ${r.stderr}`);
  assert.equal(r.stdout, program.toString("hex"), "the child reads exactly the filter's bytes on that fd");
});

test("a run that cannot be handed the filter is never started unfiltered", async () => {
  const w = world();
  // No seccomp bytes can be built for this host, but the table says the arch is
  // supported: the spawn seam reports it, and the run is refused as startFailed.
  const r = await core.runJailed(blenderRun(), {
    ...w.deps,
    seccompSupported: () => true,
    buildSeccompProgram: () => { throw new Error("no program"); },
  });
  assert.equal(r.status, "refused", `a run without a filter must be refused, got ${r.status}`);
  assert.match(r.message, /seccomp/, `the refusal names the filter: ${r.message}`);
  assert.equal(w.calls.length, 0);
});