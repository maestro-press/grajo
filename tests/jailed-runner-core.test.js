/**
 * The jailed runner's decisions (#57 build step 2, spec §9.1 to §9.5).
 *
 * Every case here is a decision ON THE WAY IN, so nothing is started: the run
 * seam (deps.spawn) is injected and a refusal must never reach it. What is
 * pinned: the frozen profile/op table, the argument and limit validation
 * (including the ceilings and the still caps), the GPU seam, the operator config
 * (regular, owner-only, size-capped), the admission rule (5 runs, one start at a
 * time, 30 GB free), the refusal log, and the refusal wording.
 *
 * Scratch dirs only, and OUTSIDE /tmp (the jail mounts a tmpfs there, so the core
 * refuses a run dir on it): no real ~/.crow, no real ~/.config, no real home.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";

import { scratchRoot } from "./helpers/jailed-runner-scratch.mjs";
import { JAIL } from "../scripts/jailed-runner/jail.mjs";
import {
  runJailed,
  REFUSALS,
  FAILURES,
  say,
  PROFILES,
  LIMITS,
  LIMIT_CEILINGS,
  ADMISSION,
  STILL_CAPS,
  OUTPUT_CAPS,
  DEFAULT_BLENDER_BINARY,
  refusalLogPath,
} from "../scripts/jailed-runner/core.mjs";

const T = scratchRoot("crow-jailed-core-");
after(() => rmSync(T, { recursive: true, force: true }));

let seq = 0;

/** A fake Blender install: a real (never executed) binary so the existence check passes. */
function fakeBlender(root) {
  const dir = join(root, "blender");
  mkdirSync(dir, { recursive: true });
  const binary = join(dir, "blender");
  writeFileSync(binary, "#!/bin/sh\nexit 0\n");
  chmodSync(binary, 0o755);
  return { binary, installDir: dir };
}

/**
 * One case's world: a home (OUTSIDE the case root, because a CAD root may not
 * contain it), a state dir, an XDG runtime dir, a run base, an operator config
 * and an injectable environment. `spawn` records every call and writes `writeOut`
 * into out/ as if the run had written those files.
 */
function world({ config = null, configMode = 0o600, withBlender = true, memAvailable = 64 * 1024 ** 3, locks = 0, writeOut = null, result = {}, clock = () => 1000 } = {}) {
  const root = join(T, `case-${++seq}`);
  const base = join(root, "runs");
  const home = join(T, `home-${seq}`);
  const xdg = join(root, "xdg");
  const state = join(root, "state");
  for (const d of [base, home, xdg, state]) {
    mkdirSync(d, { recursive: true, mode: 0o700 });
    chmodSync(d, 0o700);
  }
  const blender = withBlender ? fakeBlender(root) : null;
  const settings = config === null ? (blender ? { blender: { binary: blender.binary, installDir: blender.installDir } } : {}) : config;
  const cfg = { runBase: base, ...settings };
  const configFile = join(root, "jailed-runner.json");
  if (config !== null || blender) {
    writeFileSync(configFile, JSON.stringify(cfg), { mode: configMode });
    chmodSync(configFile, configMode);
  }
  const env = { HOME: home, XDG_RUNTIME_DIR: xdg, XDG_STATE_HOME: state, CROW_JAILED_RUNNER_CONFIG: configFile };
  const calls = [];
  const cgroupRoot = `/sys/fs/cgroup/user.slice/user-${process.getuid()}.slice/user@${process.getuid()}.service/crow-jailed-test.scope`;
  const files = { "/proc/meminfo": `MemTotal: 131072000 kB\nMemAvailable: ${Math.max(0, Math.round(memAvailable / 1024))} kB\n` };
  const deps = {
    env,
    // The default run base comes from the operating system's home for this user
    // (os.userInfo().homedir); this case's scratch home stands in for it, so a
    // case that drops `runBase` never writes into the real home.
    home,
    uid: process.getuid(),
    unit: "crow-jailed-test.scope",
    clock,
    tools: { bwrap: "/usr/bin/bwrap", systemdRun: "/usr/bin/systemd-run", nice: "/usr/bin/nice", ionice: "/usr/bin/ionice" },
    // A scratch tree is not under /opt: the install-root confinement is judged
    // against this case's own root, which is the only test hook for it.
    installRoots: [root],
    exists: (p) => (p === DEFAULT_BLENDER_BINARY ? false : existsSync(p)),
    readFile: (p) => {
      if (Object.hasOwn(files, p)) return files[p];
      if (p.startsWith(cgroupRoot)) return readFileSync(p, "utf8");
      // Everything else (the operator config) is a real file in this case's world.
      return readFileSync(p, "utf8");
    },
    pidAlive: () => true,
    sleep: async () => {},
    spawn: async (argv, opts) => {
      calls.push({ argv, opts });
      if (writeOut) for (const [rel, content] of Object.entries(writeOut)) {
        const p = join(opts.cwd, "out", rel);
        mkdirSync(dirname(p), { recursive: true });
        writeFileSync(p, content);
      }
      return { exitCode: 0, signal: null, timedOut: false, stdout: "ran\n", stderr: "", ...result };
    },
  };
  const lockDir = join(xdg, "jailed-runner");
  mkdirSync(lockDir, { recursive: true });
  for (let i = 0; i < locks; i++) writeFileSync(join(lockDir, `blender-${i}.run.lock`), JSON.stringify({ pid: 4000 + i, at: 1000 }));
  return { root, base, env, deps, calls, files, cgroupRoot, blender, configFile, lockDir, config: cfg };
}

/** Rewrite the operator config of a case: `undefined` drops the key. */
function setConfig(w, patch) {
  const next = { ...w.config, ...patch };
  for (const key of Object.keys(next)) if (next[key] === undefined) delete next[key];
  writeFileSync(w.configFile, JSON.stringify(next), { mode: 0o600 });
  chmodSync(w.configFile, 0o600);
  w.config = next;
}

const base = (w, extra = {}) => ({ profile: "blender", op: "build", scriptText: "print('hello')\n", caller: "test", ...extra });

async function refusal(w, extra, deps = {}) {
  const result = await runJailed(base(w, extra), { ...w.deps, ...deps });
  assert.equal(result.status, "refused", `expected a refusal, got ${result.status}: ${result.message}`);
  return result;
}

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

test("the tables are frozen, and every message is a fixed English sentence", () => {
  assert.ok(Object.isFrozen(PROFILES) && Object.isFrozen(PROFILES.blender) && Object.isFrozen(PROFILES["cad-python"]));
  assert.deepEqual([...PROFILES.blender.ops], ["build", "check", "still", "scene_info"]);
  assert.deepEqual([...PROFILES["cad-python"].ops], ["schema", "build"]);
  assert.ok(Object.isFrozen(LIMITS) && Object.isFrozen(LIMITS.blender) && Object.isFrozen(LIMIT_CEILINGS));
  assert.ok(Object.isFrozen(LIMITS.blender.wallMs));
  assert.ok(Object.isFrozen(ADMISSION) && Object.isFrozen(STILL_CAPS) && Object.isFrozen(OUTPUT_CAPS));
  assert.ok(Object.isFrozen(REFUSALS) && Object.isFrozen(FAILURES));
  assert.ok(Object.keys(REFUSALS).length >= 25, "the refusal table covers every branch the runner has");
  for (const [key, text] of Object.entries({ ...REFUSALS, ...FAILURES })) {
    assert.equal(typeof text, "string", key);
    assert.ok(text.length > 12, `${key} says too little`);
    assert.ok(!/\u2014/.test(text), `${key} carries an em dash`);
    assert.ok(/^[A-Z]/.test(text), `${key} starts a sentence`);
    assert.ok(/[.;:]/.test(text), `${key} must say what to do next or never allowed`);
    assert.ok(/^[A-Za-z][A-Za-z ]*: /.test(text), `${key} leads with what was refused`);
  }
  assert.equal(say("gpu"), "GPU not enabled: Blender runs on the CPU for now; GPU stills come with the GPU job runner");
  assert.throws(() => say("no-such-key"), /unknown message key/);
});

test("an unknown profile is refused, and nothing is started", async () => {
  const w = world();
  const r = await refusal(w, { profile: "graphite" });
  assert.equal(r.message, say("profileUnknown", { profile: "graphite" }));
  assert.equal(w.calls.length, 0);
});

test("a missing or unknown operation is refused, naming the ops the profile runs", async () => {
  const w = world();
  const missing = await refusal(w, { op: "" });
  assert.equal(missing.message, say("opMissing", { profile: "blender", ops: "build, check, still, scene_info" }));
  const unknown = await refusal(w, { op: "render" });
  assert.equal(unknown.message, say("opUnknown", { op: "render", profile: "blender", ops: "build, check, still, scene_info" }));
  assert.equal(w.calls.length, 0);
});

test('any device other than "cpu" is the frozen GPU refusal, and no argv ever binds a GPU', async () => {
  const w = world();
  for (const device of ["gpu", "GPU", "cuda", "nvidia", "vulkan"]) {
    const r = await refusal(w, { op: "still", device });
    assert.equal(r.message, REFUSALS.gpu, `device ${device}`);
  }
  assert.equal(w.calls.length, 0);
  // "cpu" and no device at all are the only accepted values.
  const ok = await runJailed(base(w, { device: "cpu" }), w.deps);
  assert.equal(ok.status, "ok", ok.message);
  const none = await runJailed(base(w, { device: null }), w.deps);
  assert.equal(none.status, "ok", none.message);
  for (const call of w.calls) assert.ok(!call.argv.some((a) => String(a).includes("/dev/dri")));
});

test("a still accepts one frame, a capped resolution and sample count, and refuses the rest", async () => {
  const w = world({ writeOut: { "still.png": PNG } });
  const refused = async (args) => refusal(w, { op: "still", args });
  assert.equal((await refused({ frameStart: 1, frameEnd: 10 })).message, REFUSALS.stillFrameRange);
  assert.equal((await refused({ frames: [1, 2, 3] })).message, REFUSALS.stillFrameRange);
  assert.equal((await refused({ animation: true })).message, REFUSALS.stillAnimation);
  assert.equal((await refused({ video: "out.mp4" })).message, REFUSALS.stillAnimation);
  assert.equal((await refused({ width: 3840 })).message, say("stillResolution", { width: STILL_CAPS.maxWidth, height: STILL_CAPS.maxHeight }));
  assert.equal((await refused({ height: 2160 })).message, say("stillResolution", { width: STILL_CAPS.maxWidth, height: STILL_CAPS.maxHeight }));
  assert.equal((await refused({ samples: STILL_CAPS.maxSamples + 1 })).message, say("stillSamples", { cap: STILL_CAPS.maxSamples }));
  assert.equal((await refused({ frame: 0 })).message, REFUSALS.argsFrame);
  assert.equal((await refused({ frame: 1.5 })).message, REFUSALS.argsFrame);
  assert.equal((await refused({ width: 12 })).message, REFUSALS.argsSize);
  assert.equal((await refused({ samples: 0 })).message, REFUSALS.argsSamples);
  assert.equal((await refused({ engine: "EEVEE" })).message, REFUSALS.argsEngine);
  assert.equal((await refused({ camera: "../etc/passwd" })).message, REFUSALS.argsCamera);
  assert.equal(w.calls.length, 0, "no refused still reached the spawn seam");
  // The caps are inclusive: exactly 1920x1080 and exactly the sample ceiling run.
  const ok = await runJailed(base(w, { op: "still", args: { width: 1920, height: 1080, samples: STILL_CAPS.maxSamples, engine: "BLENDER_WORKBENCH", frame: 7 } }), w.deps);
  assert.equal(ok.status, "ok", ok.message);
  assert.equal(w.calls.length, 1);
});

test("only an operation's own arguments are taken, and none for build, check or scene_info", async () => {
  const w = world();
  const unknown = await refusal(w, { op: "still", args: { flourescence: 3 } });
  assert.equal(unknown.message, say("argsUnknown", { arg: "flourescence", profile: "blender", op: "still", accepted: "frame, width, height, samples, camera, engine" }));
  const onBuild = await refusal(w, { op: "build", args: { frame: 2 } });
  assert.equal(onBuild.message, say("argsUnknown", { arg: "frame", profile: "blender", op: "build", accepted: "no arguments" }));
  const notAnObject = await refusal(w, { op: "build", args: ["-b", "x.blend"] });
  assert.equal(notAnObject.status, "refused");
  assert.equal(w.calls.length, 0);
});

test("limits: the measured defaults, and a caller may lower a limit but never raise it past the ceiling", async () => {
  const w = world();
  assert.equal(LIMITS.blender.memoryMaxMb, 16384);
  assert.deepEqual({ ...LIMITS.blender.wallMs }, { build: 600000, check: 600000, still: 300000, scene_info: 60000 });
  assert.deepEqual([...LIMITS.blender.cpuset], [0, 1, 2, 3, 4, 5, 6, 7]);
  assert.equal(LIMIT_CEILINGS.memoryMaxMb, 16384);
  assert.equal(LIMIT_CEILINGS.wallMs, 600000);
  assert.equal(LIMIT_CEILINGS.cpusetMaxCount, 8);

  const overMemory = await refusal(w, { limits: { memoryMaxMb: 32768 } });
  assert.equal(overMemory.message, say("limitMemoryCeiling", { cap: LIMIT_CEILINGS.memoryMaxMb }));
  const overWall = await refusal(w, { limits: { wallMs: 900000 } });
  assert.equal(overWall.message, say("limitWallCeiling", { cap: LIMIT_CEILINGS.wallMs }));
  const overCpus = await refusal(w, { limits: { cpuset: [0, 1, 2, 3, 4, 5, 6, 7, 8] } });
  assert.equal(overCpus.message, say("limitCpusetCeiling", { cap: LIMIT_CEILINGS.cpusetMaxCount }));
  const badCpu = await refusal(w, { limits: { cpuset: [0, 999] } });
  assert.equal(badCpu.message, say("limitCpuset", { cap: LIMIT_CEILINGS.cpusetMaxCount, max: LIMIT_CEILINGS.cpusetMaxCpu }));
  const dupCpu = await refusal(w, { limits: { cpuset: [1, 1] } });
  assert.equal(dupCpu.message, say("limitCpuset", { cap: LIMIT_CEILINGS.cpusetMaxCount, max: LIMIT_CEILINGS.cpusetMaxCpu }));
  const unknown = await refusal(w, { limits: { memoryMax: 100 } });
  assert.equal(unknown.message, say("limitUnknown", { arg: "memoryMax" }));
  const tooSmall = await refusal(w, { limits: { memoryMaxMb: 16 } });
  assert.equal(tooSmall.message, say("limitMemory", { min: LIMIT_CEILINGS.memoryMinMb, cap: LIMIT_CEILINGS.memoryMaxMb }));
  assert.equal(w.calls.length, 0);

  const lowered = await runJailed(base(w, { limits: { memoryMaxMb: 2048, wallMs: 60000, cpuset: [2, 3] } }), w.deps);
  assert.equal(lowered.status, "ok", lowered.message);
  const argv = w.calls[0].argv;
  assert.ok(argv.includes("MemoryMax=2048M"), `got ${argv.filter((a) => a.startsWith("MemoryMax="))}`);
  assert.ok(argv.includes("AllowedCPUs=2,3"), `got ${argv.filter((a) => a.startsWith("AllowedCPUs="))}`);
});

test("cad-python has no measured defaults yet: all three limits are required", async () => {
  const w = world();
  const venv = join(w.root, "venv");
  mkdirSync(join(venv, "bin"), { recursive: true });
  writeFileSync(join(venv, "bin", "python"), "#!/bin/sh\n");
  chmodSync(join(venv, "bin", "python"), 0o755);
  writeFileSync(w.configFile, JSON.stringify({ cad: { venvDir: venv, python: join(venv, "bin", "python"), readOnlyPaths: [] } }), { mode: 0o600 });
  chmodSync(w.configFile, 0o600);
  const r = await refusal(w, { profile: "cad-python", op: "schema", scriptText: "PARAMS = None\n" });
  assert.equal(r.message, REFUSALS.limitsRequired);
  const partial = await refusal(w, { profile: "cad-python", op: "schema", scriptText: "PARAMS = None\n", limits: { memoryMaxMb: 4096, wallMs: 120000 } });
  assert.equal(partial.message, REFUSALS.limitsRequired);
  assert.equal(w.calls.length, 0);
});

test("the operator config is a regular, owner-only, size-capped file, and cad-python needs it", async () => {
  const loose = world({ configMode: 0o644 });
  const r = await refusal(loose, { profile: "cad-python", op: "schema", scriptText: "PARAMS = None\n", limits: { memoryMaxMb: 4096, wallMs: 120000, cpuset: [0] } });
  assert.match(r.message, /^Cannot run: the operator config file \(/);
  assert.match(r.message, /readable by other users/);

  const absent = world({ config: null, withBlender: false });
  rmSync(absent.configFile, { force: true });
  const noCfg = await refusal(absent, { profile: "cad-python", op: "schema", scriptText: "PARAMS = None\n", limits: { memoryMaxMb: 4096, wallMs: 120000, cpuset: [0] } });
  assert.match(noCfg.message, /not configured on this machine/);

  const noSection = world({ config: { blender: { binary: "/nope" } } });
  const section = await refusal(noSection, { profile: "cad-python", op: "schema", scriptText: "PARAMS = None\n", limits: { memoryMaxMb: 4096, wallMs: 120000, cpuset: [0] } });
  assert.match(section.message, /not configured on this machine/);
  assert.ok(section.message.includes('"cad"'), `the message names the section: ${section.message}`);

  const notJson = world({ config: null, withBlender: false });
  writeFileSync(notJson.configFile, "{ nope", { mode: 0o600 });
  chmodSync(notJson.configFile, 0o600);
  const broken = await refusal(notJson, { profile: "cad-python", op: "schema", scriptText: "PARAMS = None\n", limits: { memoryMaxMb: 4096, wallMs: 120000, cpuset: [0] } });
  assert.match(broken.message, /not valid JSON/);

  const huge = world({ config: null, withBlender: false });
  writeFileSync(huge.configFile, JSON.stringify({ cad: { pad: "x".repeat(70 * 1024) } }), { mode: 0o600 });
  chmodSync(huge.configFile, 0o600);
  const big = await refusal(huge, { profile: "cad-python", op: "schema", scriptText: "PARAMS = None\n", limits: { memoryMaxMb: 4096, wallMs: 120000, cpuset: [0] } });
  assert.match(big.message, /larger than/);
});

test("blender without a usable config falls back to the default path, and only when that binary exists", async () => {
  const w = world({ config: null, withBlender: false });
  rmSync(w.configFile, { force: true });
  const r = await refusal(w, {});
  assert.equal(r.message, say("interpreterMissing", { profile: "blender", binary: DEFAULT_BLENDER_BINARY, section: "blender" }));
  assert.equal(w.calls.length, 0);
  const broken = world({ config: null, withBlender: false });
  writeFileSync(broken.configFile, "{ oops", { mode: 0o600 });
  chmodSync(broken.configFile, 0o600);
  const r2 = await refusal(broken, {});
  assert.equal(r2.message, say("interpreterMissing", { profile: "blender", binary: DEFAULT_BLENDER_BINARY, section: "blender" }));
});

test("script text is required, capped, and scene_info takes no caller script", async () => {
  const w = world();
  const missing = await refusal(w, { scriptText: "" });
  assert.equal(missing.message, REFUSALS.scriptMissing);
  const big = await refusal(w, { scriptText: "x".repeat(600 * 1024) });
  assert.match(big.message, /larger than/);
  const notUsed = await refusal(w, { op: "scene_info", scriptText: "print('hi')\n" });
  assert.equal(notUsed.message, REFUSALS.scriptNotUsed);
  assert.equal(w.calls.length, 0);
});

test("the run directory is made by the core: a path is refused, an id is a name, and a used id is never reused", async () => {
  const w = world();
  const freePath = await refusal(w, { runDir: join(w.base, "run") });
  assert.equal(freePath.message, REFUSALS.runDirNotAccepted);
  for (const runId of ["UPPER", "with space", "../escape", "a/b", "-leading", "x".repeat(65)]) {
    const r = await refusal(w, { runId });
    assert.equal(r.message, say("runIdBad", { id: runId.trim() }), `${runId}: ${r.message}`);
  }
  assert.equal(w.calls.length, 0);
  const first = await runJailed(base(w, { runId: "the-run" }), w.deps);
  assert.equal(first.status, "ok", first.message);
  assert.equal(first.runId, "the-run");
  assert.equal(first.runBase, w.base);
  assert.equal(first.runDir, join(w.base, "the-run"));
  const again = await refusal(w, { runId: "the-run" });
  assert.equal(again.message, say("runIdExists", { id: "the-run" }));
  // Without an id the core makes one, and it is a fresh folder every time.
  const generated = await runJailed(base(w), w.deps);
  assert.equal(generated.status, "ok", generated.message);
  assert.match(generated.runId, /^[a-z0-9][a-z0-9-]{0,63}$/);
  assert.equal(generated.runDir, join(w.base, generated.runId));
});

test("the run base may not sit on a tmpfs the jail mounts over, or on the home or a system folder", async () => {
  const inTmp = `/tmp/crow-jailed-refused-${process.pid}`;
  for (const base of ["/tmp", inTmp, JAIL.homePath, join(JAIL.homePath, "run"), "/etc"]) {
    const w = world();
    setConfig(w, { runBase: base });
    const r = await refusal(w, {});
    assert.match(r.message, /^Cannot run: the run base \(/, `${base}: ${r.message}`);
  }
  assert.equal(existsSync(inTmp), false, "a refused run never creates its run base");

  const w = world();
  setConfig(w, { runBase: w.env.HOME });
  const home = await refusal(w, {});
  assert.match(home.message, /^Cannot run: the run base \(/);
  assert.equal(w.calls.length, 0);

  // A link where the base should be is refused: the base is a place, not a path
  // an earlier run's code could point somewhere else.
  const linked = world();
  const realBase = join(linked.root, "real-base");
  mkdirSync(realBase, { recursive: true, mode: 0o700 });
  chmodSync(realBase, 0o700);
  rmSync(linked.base, { recursive: true, force: true });
  symlinkSync(realBase, linked.base);
  const viaLink = await refusal(linked, {});
  assert.match(viaLink.message, /symbolic link/, `the base is never a link: ${viaLink.message}`);
  assert.equal(linked.calls.length, 0);
});

test("a flagged script is refused with its findings, and NOTHING is spawned", async () => {
  const w = world();
  const r = await runJailed(base(w, { scriptText: "import socket\n" }), w.deps);
  assert.equal(r.status, "refused");
  assert.equal(r.message, REFUSALS.scanFlagged);
  assert.ok(Array.isArray(r.findings) && r.findings.length >= 1);
  assert.deepEqual(r.findings.map((f) => f.rule), ["net-socket"]);
  assert.equal(w.calls.length, 0, "a flagged script must never reach the spawn seam");
  assert.equal(existsSync(join(r.runDir, "script.py")), false, "a refused script never lands on disk");
  const written = JSON.parse(readFileSync(join(r.runDir, "result.json"), "utf8"));
  assert.equal(written.status, "refused");
  assert.deepEqual(written.findings, r.findings);
});

test("the refusal log is one JSON line outside any project, holding no script text", async () => {
  const w = world();
  const script = "import subprocess\nsubprocess.run(['id'])\n";
  const r = await runJailed(base(w, { scriptText: script, caller: "alex-runner" }), w.deps);
  assert.equal(r.status, "refused");
  const file = refusalLogPath(w.env);
  assert.equal(file, join(w.env.XDG_STATE_HOME, "jailed-runner", "refusals.jsonl"));
  assert.equal(statSync(join(w.env.XDG_STATE_HOME, "jailed-runner")).mode & 0o777, 0o700, "the refusal log's folder is 0700");
  assert.equal(statSync(file).mode & 0o777, 0o600, "the refusal log is 0600");
  const lines = readFileSync(file, "utf8").trim().split("\n");
  assert.equal(lines.length, 1);
  const entry = JSON.parse(lines[0]);
  // The frozen field list: time, caller, profile, op, findings, sha256. There is
  // no field that could hold the script, and a finding's excerpt is capped.
  assert.deepEqual(Object.keys(entry).sort(), ["caller", "findings", "op", "profile", "sha256", "time"]);
  assert.equal(entry.caller, "alex-runner");
  assert.equal(entry.profile, "blender");
  assert.equal(entry.op, "build");
  assert.ok(typeof entry.time === "string" && entry.time.includes("T"), "an ISO time");
  assert.ok(Array.isArray(entry.findings) && entry.findings.some((f) => f.rule === "process-subprocess"));
  for (const finding of entry.findings) assert.ok(finding.excerpt.length <= 160, "an excerpt is capped");
  assert.match(entry.sha256, /^[0-9a-f]{64}$/);
  assert.equal(entry.sha256, createHash("sha256").update(script, "utf8").digest("hex"), "the log identifies the script by hash");
  await runJailed(base(w, { scriptText: "import socket\n" }), w.deps);
  assert.equal(readFileSync(file, "utf8").trim().split("\n").length, 2);
});

test("admission: five live runs is busy, and a stale lock frees its slot", async () => {
  const busy = world({ locks: ADMISSION.maxConcurrentRuns });
  const r = await refusal(busy, {});
  assert.equal(r.message, say("busyRuns", { cap: ADMISSION.maxConcurrentRuns }));
  assert.equal(busy.calls.length, 0);
  const stale = world({ locks: ADMISSION.maxConcurrentRuns });
  const ok = await runJailed(base(stale, {}), { ...stale.deps, pidAlive: () => false });
  assert.equal(ok.status, "ok", ok.message);
  assert.equal(stale.calls.length, 1);
});

test("admission: a start lock that cannot be taken is busy, and an old one is cleared", async () => {
  const w = world();
  writeFileSync(join(w.lockDir, "start.lock"), JSON.stringify({ pid: 999999, at: 1000 }));
  const r = await refusal(w, {}, { clock: () => 1001 });
  assert.equal(r.message, REFUSALS.busyStart);
  assert.equal(w.calls.length, 0);
  writeFileSync(join(w.lockDir, "start.lock"), JSON.stringify({ pid: 999999, at: 1000 }));
  const ok = await runJailed(base(w, {}), { ...w.deps, clock: () => 1000 + 120000 });
  assert.equal(ok.status, "ok", ok.message);
});

test("admission: the free-memory floor is 30 GB, and an unreadable meminfo refuses", async () => {
  const low = world({ memAvailable: 8 * 1024 ** 3 });
  const r = await refusal(low, {});
  assert.match(r.message, /^Busy: less than /);
  assert.match(r.message, /available/);
  assert.equal(low.calls.length, 0);
  const unreadable = world();
  const r2 = await refusal(unreadable, {}, {
    readFile: (p) => {
      if (p === "/proc/meminfo") throw Object.assign(new Error("nope"), { code: "EACCES" });
      return readFileSync(p, "utf8");
    },
  });
  assert.equal(r2.message, say("meminfoUnreadable", { reason: "EACCES" }));
  assert.equal(ADMISSION.minMemAvailableBytes, 30 * 1024 ** 3);
});

test("the run dir layout is fixed: out/, script.py, log.txt and result.json, all created by the runner", async () => {
  const w = world({ writeOut: { "still.png": PNG } });
  const r = await runJailed(base(w, { op: "still", args: { width: 160, height: 120, engine: "BLENDER_WORKBENCH", samples: 8 } }), w.deps);
  assert.equal(r.status, "ok", r.message);
  assert.ok(statSync(join(r.runDir, "out")).isDirectory());
  assert.ok(statSync(join(r.runDir, "script.py")).isFile());
  assert.ok(statSync(join(r.runDir, "log.txt")).isFile());
  const written = JSON.parse(readFileSync(join(r.runDir, "result.json"), "utf8"));
  assert.equal(written.status, "ok");
  assert.equal(written.exitCode, 0);
  assert.equal(written.runDir, r.runDir, "result.json names the resolved run dir");
  assert.deepEqual(written.files, [{ path: "still.png", size: PNG.length }]);
  const script = readFileSync(join(r.runDir, "script.py"), "utf8");
  assert.ok(script.includes("print('hello')"));
  assert.ok(script.indexOf("print('hello')") < script.indexOf("still.png"), "the fixed epilogue renders after the caller's scene");
  assert.deepEqual(readdirSync(w.lockDir), [], "the admission lock is released afterwards");
});