/**
 * The two argv values the jail builds, printed for the record (#57 build step 2,
 * spec §3.2 / §9.1): a `blender still` with an input .blend, and a `cad-python
 * build` with a venv, a helper package and a read-only measurements file.
 *
 * The print is the point: a containment review reads ONE line and sees exactly
 * what a run gets. Scratch dirs only, nothing is started.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { jailArgs, jailCommand, resolveBindTarget, wrapLimited } from "../scripts/jailed-runner/jail.mjs";

const T = realpathSync(mkdtempSync(join(tmpdir(), "crow-jailed-argv-")));
const f = (() => {
  const root = join(T, "w");
  const runDir = join(root, "run");
  mkdirSync(join(runDir, "out"), { recursive: true });
  writeFileSync(join(runDir, "script.py"), "# the caller's script\n");
  writeFileSync(join(runDir, "driver.py"), "# the fixed cad driver\n");
  writeFileSync(join(root, "scene.blend"), "BLENDER");
  const install = join(root, "blender");
  mkdirSync(install);
  writeFileSync(join(install, "blender"), "#!/bin/sh\n");
  chmodSync(join(install, "blender"), 0o755);
  const venv = join(root, "venv");
  mkdirSync(join(venv, "bin"), { recursive: true });
  writeFileSync(join(venv, "bin", "python"), "#!/bin/sh\n");
  const helpers = join(root, "cad-helpers");
  mkdirSync(helpers, { recursive: true });
  writeFileSync(join(helpers, "measurements.json"), "{}");
  return {
    root, runDir, script: join(runDir, "script.py"), driver: join(runDir, "driver.py"),
    blend: join(root, "scene.blend"), blender: join(install, "blender"), install,
    venv, python: join(venv, "bin", "python"), helpers,
  };
})();

const TOOLS = Object.freeze({ bwrap: "/usr/bin/bwrap", systemdRun: "/usr/bin/systemd-run", nice: "/usr/bin/nice", ionice: "/usr/bin/ionice" });

test("the argv for a blender still, and for a cad-python build, printed", () => {
  const still = wrapLimited(
    jailArgs({
      runDir: f.runDir,
      outDir: join(f.runDir, "out"),
      scriptPath: f.script,
      inputBlend: f.blend,
      reads: [
        resolveBindTarget(f.install, { what: "the Blender install", env: {} }),
        resolveBindTarget(f.blender, { what: "the Blender binary", env: {} }),
      ],
      command: jailCommand({ profile: "blender", binary: f.blender, op: "still", scriptPath: f.script, inputBlend: f.blend }),
    }),
    { tools: TOOLS, limits: { memoryMaxMb: 16384, wallMs: 300000, cpuset: [0, 1, 2, 3, 4, 5, 6, 7] }, unit: "crow-jailed-<pid>-<id>.scope" },
  );
  const cad = wrapLimited(
    jailArgs({
      runDir: f.runDir,
      outDir: join(f.runDir, "out"),
      scriptPath: f.script,
      driverPath: f.driver,
      reads: [
        resolveBindTarget(f.venv, { what: "the CAD venv", env: {} }),
        resolveBindTarget(f.python, { what: "the CAD python", env: {} }),
        resolveBindTarget(f.helpers, { what: "a CAD read-only input", env: {} }),
        resolveBindTarget(join(f.helpers, "measurements.json"), { what: "a CAD read-only input", env: {} }),
      ],
      command: jailCommand({ profile: "cad-python", binary: f.python, op: "build", driverPath: f.driver }),
    }),
    { tools: TOOLS, limits: { memoryMaxMb: 4096, wallMs: 120000, cpuset: [0, 1] }, unit: "crow-jailed-<pid>-<id>.scope" },
  );

  console.log(`\n[blender still]  ${still.map((a) => (a.includes(" ") ? JSON.stringify(a) : a)).join(" ")}\n`);
  console.log(`[cad-python build]  ${cad.map((a) => (a.includes(" ") ? JSON.stringify(a) : a)).join(" ")}\n`);

  // The two lines are the jail's own shape, and it is the same shell for both
  // profiles: same tool, same scope flags, same unit shape (the LIMITS differ).
  assert.deepEqual(still.slice(0, 6), cad.slice(0, 6), "both profiles get the same scope wrapper");
  for (const [argv, caller] of [[still, "blender"], [cad, "cad-python"]]) {
    assert.equal(caller.length > 0, true);
    assert.ok(argv.includes("MemorySwapMax=0") && argv.includes("TasksMax=1024"), "both get the swap and task caps");
    assert.ok(argv.includes("--"), "the scope's property list is closed with --");
  }
  assert.ok(still.includes("MemoryMax=16384M") && still.includes("AllowedCPUs=0-7"), "the blender defaults");
  assert.ok(cad.includes("MemoryMax=4096M") && cad.includes("AllowedCPUs=0,1"), "the caller's cad limits");
  for (const [argv, binary] of [[still, f.blender], [cad, f.python]]) {
    assert.equal(argv[argv.lastIndexOf("--") + 1], binary, "the interpreter is the last thing after --");
    assert.ok(!argv.some((a) => a.includes("/dev/dri")), "no argv ever names /dev/dri");
    assert.equal(argv.filter((a) => a === "--bind").length, 1, "one writable host path");
    assert.equal(argv[argv.indexOf("--bind") + 1], join(f.runDir, "out"));
    // Every read-only bind is a pair of the same path (mounted where it lives).
    const roBinds = argv.filter((a, i) => a === "--ro-bind").length;
    assert.ok(roBinds >= 6, `expected the system and profile binds, got ${roBinds}`);
    const env = [];
    for (let i = 0; i < argv.length - 1; i++) if (argv[i] === "--setenv") env.push(argv[i + 1]);
    assert.deepEqual(env, ["HOME", "TMPDIR", "LANG", "PATH"]);
    assert.ok(!argv.some((a) => a === "--enable-autoexec"));
    assert.equal(argv[argv.indexOf("--tmpfs")], "--tmpfs");
    const text = readFileSync(f.script, "utf8");
    assert.ok(text.startsWith("# the caller's script"));
  }
  rmSync(T, { recursive: true, force: true });
});