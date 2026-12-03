/**
 * The jailed runner's bubblewrap argv (#57 build step 2, spec §3.2 and §4's
 * measured prototype, and §9.1's two profiles).
 *
 * What is pinned here:
 *   - the isolation flags, in order, and no /dev/dri for ANY input (the GPU
 *     seam is a refusal, not a bind);
 *   - read-only binds for the system dirs, the interpreter and the run dir's
 *     inputs, exactly ONE writable host path (the run dir's out/);
 *   - a cleared environment holding exactly HOME, TMPDIR, LANG and PATH;
 *   - sized tmpfs /tmp and $HOME;
 *   - Blender's `-b --factory-startup` (and never --enable-autoexec);
 *   - the systemd-run --user scope that carries the limits, plus nice/ionice;
 *   - bind-path assertions (absolute, no `..`, not the whole filesystem, not a
 *     system folder, not the home itself or one of its hidden folders, and the
 *     source is the RESOLVED path so a link cannot smuggle a path in).
 *
 * Nothing is started here: the argv is data. Scratch dirs only, nothing of a
 * real instance is read.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  JAIL,
  ETC_BINDS,
  USR_MERGE,
  SENSITIVE_ROOTS,
  jailArgs,
  jailEnv,
  jailCommand,
  resolveBindTarget,
  wrapLimited,
} from "../scripts/jailed-runner/jail.mjs";
import { Refused } from "../scripts/jailed-runner/messages.mjs";

const T = realpathSync(mkdtempSync(join(tmpdir(), "crow-jailed-jail-")));
after(() => rmSync(T, { recursive: true, force: true }));

let seq = 0;
/** A run dir with a script.py, an out/ and an input .blend, plus a fake install. */
function fixture() {
  const root = join(T, `fx-${++seq}`);
  const runDir = join(root, "run");
  mkdirSync(join(runDir, "out"), { recursive: true });
  const scriptPath = join(runDir, "script.py");
  writeFileSync(scriptPath, "print('x')\n");
  const driverPath = join(runDir, "driver.py");
  writeFileSync(driverPath, "print('d')\n");
  const blend = join(root, "scene.blend");
  writeFileSync(blend, "BLENDER");
  const install = join(root, "blender");
  mkdirSync(install, { recursive: true });
  const binary = join(install, "blender");
  writeFileSync(binary, "#!/bin/sh\n");
  chmodSync(binary, 0o755);
  return { root, runDir, scriptPath, driverPath, blend, install, binary, outDir: join(runDir, "out") };
}

const TOOLS = Object.freeze({
  bwrap: "/usr/bin/bwrap",
  systemdRun: "/usr/bin/systemd-run",
  nice: "/usr/bin/nice",
  ionice: "/usr/bin/ionice",
});

const LIMITS = Object.freeze({ memoryMaxMb: 16384, wallMs: 300000, cpuset: Object.freeze([0, 1, 2, 3, 4, 5, 6, 7]) });

const setenvNames = (argv) => {
  const out = [];
  for (let i = 0; i < argv.length - 1; i++) if (argv[i] === "--setenv") out.push(argv[i + 1]);
  return out;
};
const flag = (argv, name) => argv.filter((a) => a === name).length;
const afterDoubleDash = (argv) => argv.slice(argv.indexOf("--") + 1);

test("a blender still: the isolation flags come first, in this order", () => {
  const f = fixture();
  const command = jailCommand({ profile: "blender", binary: f.binary, op: "still", scriptPath: f.scriptPath, inputBlend: f.blend });
  const argv = jailArgs({ runDir: f.runDir, outDir: f.outDir, scriptPath: f.scriptPath, inputBlend: f.blend, command });
  assert.deepEqual(argv.slice(0, 11), [
    "--die-with-parent", "--unshare-all", "--unshare-user", "--disable-userns", "--cap-drop", "ALL", "--new-session",
    "--size", String(JAIL.rootTmpfsBytes), "--tmpfs", "/",
  ]);
  console.log("\n[blender still] bwrap argv:\n" + JSON.stringify(argv, null, 1) + "\n");
});

test("a cad-python build: the venv, the helper package and the driver, all read-only", () => {
  const f = fixture();
  const venv = join(f.root, "venv");
  mkdirSync(join(venv, "bin"), { recursive: true });
  const python = join(venv, "bin", "python");
  writeFileSync(python, "#!/bin/sh\n");
  const helpers = join(f.root, "helpers");
  mkdirSync(helpers, { recursive: true });
  writeFileSync(join(helpers, "measurements.json"), "{}");
  const reads = [
    resolveBindTarget(venv, { what: "the CAD venv" }),
    resolveBindTarget(python, { what: "the CAD python" }),
    resolveBindTarget(helpers, { what: "a CAD read-only input" }),
    resolveBindTarget(join(helpers, "measurements.json"), { what: "a CAD read-only input" }),
  ];
  const command = jailCommand({ profile: "cad-python", binary: python, op: "build", driverPath: f.driverPath });
  const argv = jailArgs({ runDir: f.runDir, outDir: f.outDir, scriptPath: f.scriptPath, driverPath: f.driverPath, reads, command });
  for (const r of reads) {
    const binds = argv.filter((a, i) => a === "--ro-bind" && argv[i + 1] === r.source);
    assert.equal(binds.length, 1, `${r.source} is bound read-only exactly once`);
    assert.ok(argv.includes(r.dest), `${r.dest} is the path it is mounted at`);
  }
  assert.ok(argv.includes(f.driverPath), "the driver is bound read-only");
  console.log("\n[cad-python build] bwrap argv:\n" + JSON.stringify(argv, null, 1) + "\n");
});

test("/dev/dri never appears in any argv, whatever the caller asks for", () => {
  const f = fixture();
  const variants = [
    { profile: "blender", op: "still", inputBlend: f.blend, device: "cpu" },
    { profile: "blender", op: "still", inputBlend: null, device: "gpu" },
    { profile: "blender", op: "build", inputBlend: null, device: "gpu" },
    { profile: "blender", op: "scene_info", inputBlend: null, device: "gpu" },
    { profile: "cad-python", op: "build", inputBlend: null, device: "gpu" },
  ];
  for (const v of variants) {
    const command = jailCommand({ profile: v.profile, binary: f.binary, op: v.op, scriptPath: f.scriptPath, driverPath: f.driverPath, inputBlend: v.inputBlend });
    const argv = jailArgs({ runDir: f.runDir, outDir: f.outDir, scriptPath: f.scriptPath, driverPath: v.profile === "cad-python" ? f.driverPath : null, inputBlend: v.inputBlend, command });
    assert.ok(!argv.some((a) => a.includes("/dev/dri")), `${v.profile} ${v.op} bound /dev/dri`);
    assert.ok(!argv.some((a) => a.includes("gpu")), `${v.profile} ${v.op} mentions a gpu flag`);
    // a fresh /dev only, never a bind of the host's /dev
    assert.equal(flag(argv, "--dev"), 1);
    assert.ok(!argv.includes("--bind") || argv[argv.indexOf("--bind") + 1] === f.outDir);
  }
});

test("exactly one host path is writable, and it is the run dir's out/", () => {
  const f = fixture();
  const argv = jailArgs({ runDir: f.runDir, outDir: f.outDir, scriptPath: f.scriptPath, command: [f.binary, "-b"] });
  const writes = argv.reduce((acc, a, i) => (a === "--bind" ? [...acc, argv[i + 1]] : acc), []);
  assert.deepEqual(writes, [f.outDir]);
  assert.ok(!argv.includes("--dev-bind"), "no read-write device binds");
  // The script and its folder are read-only, never bound writable.
  assert.ok(!writes.includes(f.scriptPath));
  assert.ok(!writes.includes(f.runDir));
});

test("the root itself is remounted read-only after every bind and mount", () => {
  const f = fixture();
  const argv = jailArgs({ runDir: f.runDir, outDir: f.outDir, scriptPath: f.scriptPath, inputBlend: f.blend, command: [f.binary] });
  const remount = argv.indexOf("--remount-ro");
  assert.ok(remount > 0, "the jail remounts its root read-only");
  assert.equal(argv[remount + 1], "/");
  assert.equal(flag(argv, "--remount-ro"), 1, "exactly one remount");
  const mountFlags = ["--ro-bind", "--bind", "--tmpfs", "--proc", "--dev", "--symlink"];
  const lastMount = argv.reduce((last, a, i) => (mountFlags.includes(a) ? i : last), -1);
  assert.ok(remount > lastMount, `the remount must come after every mount (last at ${lastMount}): ${JSON.stringify(argv)}`);
  assert.ok(remount < argv.indexOf("--chdir"), "and before the jail enters the run dir");
  // out/, /tmp and $HOME are mounts of their own, so they stay writable.
  for (const path of [f.outDir, "/tmp", JAIL.homePath]) assert.ok(argv.indexOf(path) < remount, `${path} is mounted before the remount`);
});

test("the environment is exactly HOME, TMPDIR, LANG and PATH, after --clearenv", () => {
  const f = fixture();
  const argv = jailArgs({ runDir: f.runDir, outDir: f.outDir, scriptPath: f.scriptPath, command: [f.binary] });
  const clear = argv.indexOf("--clearenv");
  const firstSet = argv.indexOf("--setenv");
  assert.ok(clear > 0, "--clearenv is present");
  assert.ok(firstSet > clear, "--setenv comes after --clearenv");
  assert.deepEqual(setenvNames(argv), ["HOME", "TMPDIR", "LANG", "PATH"]);
  const env = jailEnv();
  assert.equal(env.HOME, JAIL.homePath);
  assert.equal(env.TMPDIR, "/tmp");
  assert.equal(env.PATH, JAIL.path);
  assert.equal(env.LANG, JAIL.lang);
  // The jail's HOME is a fixed path, never the host's home (which is not bound either).
  assert.ok(!env.HOME.includes(homedir()), "the jail's HOME names no real home folder");
  for (const name of setenvNames(argv)) assert.ok(Object.hasOwn(env, name));
});

test("tmpfs sizes are capped, and /tmp and $HOME are empty tmpfs mounts", () => {
  const f = fixture();
  const argv = jailArgs({ runDir: f.runDir, outDir: f.outDir, scriptPath: f.scriptPath, command: [f.binary] });
  const pairs = [];
  for (let i = 0; i < argv.length - 3; i++) if (argv[i] === "--size" && argv[i + 2] === "--tmpfs") pairs.push({ size: Number(argv[i + 1]), path: argv[i + 3] });
  assert.deepEqual(pairs.map((p) => p.path).sort(), ["/", "/home/jailed", "/tmp"].sort());
  for (const p of pairs) assert.ok(Number.isFinite(p.size) && p.size > 0, `${p.path} has a size cap`);
  assert.ok(flag(argv, "--tmpfs") === 3, "only the root, /tmp and $HOME are tmpfs");
});

test("blender runs headless with --factory-startup and never --enable-autoexec", () => {
  const f = fixture();
  const withoutBlend = jailCommand({ profile: "blender", binary: f.binary, op: "build", scriptPath: f.scriptPath });
  assert.deepEqual(withoutBlend.slice(0, 3), [f.binary, "-b", "--factory-startup"]);
  assert.equal(withoutBlend[withoutBlend.indexOf("--python") + 1], f.scriptPath);
  const withBlend = jailCommand({ profile: "blender", binary: f.binary, op: "still", scriptPath: f.scriptPath, inputBlend: f.blend });
  assert.ok(withBlend.indexOf(f.blend) > 0, "the input .blend is opened");
  assert.ok(withBlend.indexOf(f.blend) < withBlend.indexOf("--python"), "the scene is opened before the script runs");
  for (const c of [withoutBlend, withBlend]) {
    assert.ok(!c.some((a) => a.includes("--enable-autoexec")), "auto-run of embedded Python is never enabled");
    assert.equal(flag(c, "-b"), 1);
    assert.equal(flag(c, "--factory-startup"), 1);
  }
  // Blender is only ever the profile's own binary, never a caller's command line.
  assert.equal(withoutBlend[0], f.binary);
});

test("the whole thing sits in a systemd-run --user scope with the limits, nice and ionice", () => {
  const f = fixture();
  const bwrapArgs = jailArgs({ runDir: f.runDir, outDir: f.outDir, scriptPath: f.scriptPath, command: [f.binary] });
  const argv = wrapLimited(bwrapArgs, { tools: TOOLS, limits: LIMITS, unit: "crow-jailed-test.scope" });
  assert.equal(argv[0], TOOLS.systemdRun);
  assert.deepEqual(argv.slice(1, 4), ["--user", "--scope", "--quiet"]);
  // The unit is NOT collected by systemd: the core reads the scope's own
  // memory.events once more after the process ended (that is where a kernel OOM
  // kill is recorded), and only then stops the unit and clears its failed state
  // (releaseUnit, tests/jailed-runner-oom-exit.test.js).
  assert.ok(!argv.includes("--collect"), "a collected unit would be gone before the final reading");
  assert.ok(argv.includes("--unit=crow-jailed-test.scope"));
  assert.ok(argv.includes("MemoryMax=16384M"), `no memory cap in ${JSON.stringify(argv.slice(0, 20))}`);
  assert.ok(argv.includes("MemorySwapMax=0"));
  assert.ok(argv.includes("AllowedCPUs=0-7"));
  assert.ok(argv.some((a) => a.startsWith("TasksMax=")));
  assert.ok(argv.some((a) => /^RuntimeMaxSec=\d+$/.test(a)), "an out-of-process wall cap");
  const dashDash = argv.indexOf("--");
  assert.ok(dashDash > 0, "the scope's property list is closed with --");
  assert.deepEqual(argv.slice(dashDash + 1, dashDash + 6), [TOOLS.nice, "-n", "15", TOOLS.ionice, "-c"]);
  assert.equal(argv[dashDash + 6], "3");
  assert.equal(argv[dashDash + 7], TOOLS.bwrap);
  // the bwrap argv arrives intact
  assert.deepEqual(argv.slice(dashDash + 8), bwrapArgs);
});

test("a contiguous cpuset is written as a systemd range, a sparse one as a list", () => {
  const f = fixture();
  const bwrapArgs = jailArgs({ runDir: f.runDir, outDir: f.outDir, scriptPath: f.scriptPath, command: [f.binary] });
  const one = wrapLimited(bwrapArgs, { tools: TOOLS, limits: { ...LIMITS, cpuset: [3] }, unit: "u.scope" });
  assert.ok(one.includes("AllowedCPUs=3"));
  const sparse = wrapLimited(bwrapArgs, { tools: TOOLS, limits: { ...LIMITS, cpuset: [0, 1, 4, 5] }, unit: "u.scope" });
  assert.ok(sparse.includes("AllowedCPUs=0,1,4,5"), `got ${sparse.filter((a) => a.startsWith("AllowedCPUs="))}`);
  const range = wrapLimited(bwrapArgs, { tools: TOOLS, limits: { ...LIMITS, cpuset: [1, 2, 3, 6] }, unit: "u.scope" });
  assert.ok(range.includes("AllowedCPUs=1-3,6"));
});

test("bind paths must be absolute, resolved, outside the system folders and not the home", () => {
  const env = { HOME: join(T, "fakehome") };
  mkdirSync(join(T, "fakehome", ".ssh"), { recursive: true });
  mkdirSync(join(T, "fakehome", "project"), { recursive: true });
  const ok = resolveBindTarget(join(T, "fakehome", "project"), { what: "a project", env });
  assert.equal(ok.source, realpathSync(join(T, "fakehome", "project")));
  assert.equal(ok.dest, join(T, "fakehome", "project"));
  const bad = [
    ["relative/path", /absolute/],
    [`${T}/../etc`, /\.\./],
    ["/", /whole filesystem/],
    [SENSITIVE_ROOTS[0], /system folder/],
    [join(SENSITIVE_ROOTS[0], "passwd"), /system folder/],
    [join(T, "fakehome"), /home directory/],
    [T, /home directory/],
    [join(T, "fakehome", ".ssh"), /hidden folder/],
    [join(T, "does-not-exist-anywhere"), /does not exist/],
  ];
  for (const [p, re] of bad) {
    assert.throws(() => resolveBindTarget(p, { what: "the thing", env }), (err) => {
      assert.ok(err instanceof Refused, `${p}: expected a Refused, got ${err && err.name}`);
      assert.match(err.vars.reason, re, `${p}: reason was ${JSON.stringify(err.vars.reason)}`);
      return true;
    }, `${p} must be refused`);
  }
});

test("a link cannot smuggle a system folder into the jail: the RESOLVED path is what is judged", () => {
  const link = join(T, "smuggle");
  try { rmSync(link, { force: true }); } catch { /* absent */ }
  symlinkSync("/etc", link);
  assert.throws(() => resolveBindTarget(link, { what: "a link", env: {} }), (err) => {
    assert.ok(err instanceof Refused);
    assert.match(err.vars.reason, /system folder/);
    return true;
  });
});

test("the /etc files Blender needs are bound read-only, and nothing else under /etc is", () => {
  const f = fixture();
  const argv = jailArgs({ runDir: f.runDir, outDir: f.outDir, scriptPath: f.scriptPath, command: [f.binary] });
  const etcBinds = [];
  for (let i = 0; i < argv.length - 2; i++) if (argv[i] === "--ro-bind" && argv[i + 1].startsWith("/etc")) etcBinds.push(argv[i + 1]);
  assert.ok(ETC_BINDS.includes("/etc/fonts"), "Blender needs /etc/fonts");
  for (const p of etcBinds) assert.ok(ETC_BINDS.includes(p), `/etc bind outside the reviewed list: ${p}`);
  assert.ok(!etcBinds.includes("/etc"), "/etc is never bound whole");
  assert.ok(!etcBinds.includes("/etc/crow"), "an operator env folder is never bound");
  assert.ok(argv.includes("/usr"), "/usr is bound (Mesa's software renderer lives there)");
  // The usr-merge links are recreated as symlinks inside the jail (the host's
  // /bin -> usr/bin and friends are not there once / is a fresh tmpfs).
  for (const [link, target] of USR_MERGE) {
    const at = argv.indexOf(link);
    if (at < 0) continue;
    assert.equal(argv[at - 2], "--symlink", `${link} is a symlink to the merged dir`);
    assert.equal(argv[at - 1], target);
  }
});