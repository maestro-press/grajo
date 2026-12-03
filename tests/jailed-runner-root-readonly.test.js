/**
 * The jail's root is read-only (#57 build step 2, round 1 fix).
 *
 * The spec says only `out/`, `/tmp` and `$HOME` are writable. The argv built a
 * tmpfs `/` and then mounted `out/` inside it, so a run could still write
 * anywhere else on that tmpfs (it never reached the host, but the jail's own
 * shape promised more than it delivered). The fix is one `--remount-ro /` placed
 * AFTER every bind and mount, which leaves those three as their own writable
 * mounts and makes the rest of the root read-only.
 *
 * The argv is data, so this is a pure ordering pin: nothing is started.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { JAIL, jailArgs, jailCommand } from "../scripts/jailed-runner/jail.mjs";

const T = realpathSync(mkdtempSync(join(tmpdir(), "crow-jailed-ro-")));
after(() => rmSync(T, { recursive: true, force: true }));

/** Every bwrap flag that places a mount (a bind, a tmpfs, a fresh /proc or /dev, a link). */
const MOUNT_FLAGS = Object.freeze(["--ro-bind", "--bind", "--tmpfs", "--proc", "--dev", "--symlink", "--remount-ro"]);

let seq = 0;
function fixture() {
  const root = join(T, `case-${++seq}`);
  const runDir = join(root, "run");
  mkdirSync(join(runDir, "out"), { recursive: true });
  const scriptPath = join(runDir, "script.py");
  writeFileSync(scriptPath, "print('x')\n");
  const driverPath = join(runDir, "driver.py");
  writeFileSync(driverPath, "print('d')\n");
  const blend = join(root, "scene.blend");
  writeFileSync(blend, "BLENDER");
  const install = join(root, "blender");
  mkdirSync(install);
  const binary = join(install, "blender");
  writeFileSync(binary, "#!/bin/sh\n");
  chmodSync(binary, 0o755);
  return { root, runDir, scriptPath, driverPath, blend, install, binary, outDir: join(runDir, "out") };
}

/** The indexes of every mount-placing flag in the argv. */
const mountIndexes = (argv) => argv.reduce((acc, a, i) => (MOUNT_FLAGS.includes(a) ? [...acc, i] : acc), []);

test("the root is remounted read-only, once, after every bind and mount", () => {
  const f = fixture();
  const reads = [{ source: f.install, dest: f.install }, { source: f.binary, dest: f.binary }];
  const argv = jailArgs({
    runDir: f.runDir,
    outDir: f.outDir,
    scriptPath: f.scriptPath,
    inputBlend: f.blend,
    reads,
    command: jailCommand({ profile: "blender", binary: f.binary, op: "still", scriptPath: f.scriptPath, inputBlend: f.blend }),
  });
  const remount = argv.indexOf("--remount-ro");
  assert.ok(remount > 0, "the jail remounts its root read-only");
  assert.equal(argv.filter((a) => a === "--remount-ro").length, 1, "exactly one remount");
  assert.equal(argv[remount + 1], "/", "it is the root that is remounted");
  const mounts = mountIndexes(argv);
  assert.ok(mounts.length > 5, `expected the jail's mounts, got ${mounts.length}`);
  assert.equal(mounts[mounts.length - 1], remount, `the remount is the LAST mount-placing flag: ${JSON.stringify(argv)}`);
  for (const index of mounts.slice(0, -1)) assert.ok(index < remount, `${argv[index]} at ${index} must come before the remount`);
  // It is placed before the jail enters the run dir and before the command line.
  assert.ok(remount < argv.indexOf("--chdir"), "the remount comes before --chdir");
  assert.ok(remount < argv.indexOf("--clearenv"), "the remount comes before the environment");
  assert.ok(remount < argv.lastIndexOf("--"), "the remount comes before the command");
  // The one writable host path and the two writable tmpfs mounts are separate
  // mounts placed before the remount, so the remount cannot take them away.
  assert.deepEqual(argv[argv.indexOf("--bind") + 1], f.outDir);
  assert.ok(argv.indexOf(f.outDir) < remount, "out/ is mounted before the remount");
  const writable = [f.outDir, "/tmp", JAIL.homePath];
  for (const path of writable) {
    const mountAt = argv.findIndex((a, i) => MOUNT_FLAGS.includes(argv[i - 1] ?? "") && a === path);
    assert.ok(mountAt > 0, `${path} is a mount of its own`);
    assert.ok(mountAt < remount, `${path} is mounted before the remount`);
  }
});

test("a cad-python jail has the same read-only root", () => {
  const f = fixture();
  const argv = jailArgs({
    runDir: f.runDir,
    outDir: f.outDir,
    scriptPath: f.scriptPath,
    driverPath: f.driverPath,
    reads: [{ source: f.install, dest: f.install }],
    command: jailCommand({ profile: "cad-python", binary: f.binary, op: "build", driverPath: f.driverPath }),
  });
  const remount = argv.indexOf("--remount-ro");
  assert.ok(remount > 0);
  const mounts = mountIndexes(argv);
  assert.equal(mounts[mounts.length - 1], remount);
});

test("the writable set is still exactly out/, /tmp and $HOME", () => {
  const f = fixture();
  const argv = jailArgs({ runDir: f.runDir, outDir: f.outDir, scriptPath: f.scriptPath, command: [f.binary] });
  const writes = argv.reduce((acc, a, i) => (a === "--bind" ? [...acc, argv[i + 1]] : acc), []);
  assert.deepEqual(writes, [f.outDir], "one writable host path");
  assert.ok(!argv.includes("--dev-bind"), "no read-write device binds");
  const tmpfs = argv.reduce((acc, a, i) => (a === "--tmpfs" ? [...acc, argv[i + 1]] : acc), []);
  assert.deepEqual([...tmpfs].sort(), ["/", "/home/jailed", "/tmp"].sort(), "the three tmpfs mounts, and no more");
});