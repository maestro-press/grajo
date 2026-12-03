/**
 * The jailed runner's outputs and end-of-run mapping (#57 build step 2, spec
 * §9.3): result.json's fields, log.txt's cap and escaping, the caps on out/,
 * the symlink refusal, the per-op output checks, and the mapping of how a run
 * ended (ok, failed, timeout, oom) plus the scope's memory.peak.
 *
 * Nothing is started: the run seam is injected, and the fake run writes into the
 * run dir exactly as a jailed interpreter would. Scratch lives outside /tmp (the
 * jail mounts its own tmpfs there, so the core refuses a run dir on it).
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { scratchRoot } from "./helpers/jailed-runner-scratch.mjs";
import { runJailed, FAILURES, OUTPUT_CAPS, LOG_CAP_BYTES, LOG_TAIL_CHARS, say } from "../scripts/jailed-runner/core.mjs";
import { FILE_SIZE_CAP_BYTES } from "../scripts/jailed-runner/jail.mjs";

const T = scratchRoot("crow-jailed-outputs-");
after(() => rmSync(T, { recursive: true, force: true }));

let seq = 0;

function world({ config = "blender", result = {}, writeOut = null, onRun = null, memoryPeak = null, memoryEvents = null } = {}) {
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
  let cfg = { blender: { binary: blenderBin, installDir: blenderDir } };
  if (config === "cad") {
    const venv = join(root, "venv");
    mkdirSync(join(venv, "bin"), { recursive: true });
    const python = join(venv, "bin", "python");
    writeFileSync(python, "#!/bin/sh\n");
    chmodSync(python, 0o755);
    cfg = { cad: { root, venvDir: venv, python, readOnlyPaths: [venv] } };
  }
  const configFile = join(root, "jailed-runner.json");
  writeFileSync(configFile, JSON.stringify({ runBase: base, ...cfg }), { mode: 0o600 });
  chmodSync(configFile, 0o600);
  const env = { HOME: home, XDG_RUNTIME_DIR: xdg, XDG_STATE_HOME: join(root, "state"), CROW_JAILED_RUNNER_CONFIG: configFile };
  const uid = process.getuid();
  const cgroup = `/sys/fs/cgroup/user.slice/user-${uid}.slice/user@${uid}.service/crow-jailed-test.scope`;
  const files = { "/proc/meminfo": "MemAvailable: 67108864 kB\n" };
  if (memoryPeak !== null) files[`${cgroup}/memory.peak`] = `${memoryPeak}\n`;
  if (memoryEvents !== null) files[`${cgroup}/memory.events`] = memoryEvents;
  let scriptPath = null;
  const deps = {
    env,
    uid,
    unit: "crow-jailed-test.scope",
    clock: () => 1000,
    tools: { bwrap: "/usr/bin/bwrap", systemdRun: "/usr/bin/systemd-run", nice: "/usr/bin/nice", ionice: "/usr/bin/ionice" },
    installRoots: [root],
    exists: (p) => p !== "/opt/blender/blender",
    readFile: (p) => {
      if (Object.hasOwn(files, p)) return files[p];
      // Everything else (the operator config) is a real file in this case's world.
      return readFileSync(p, "utf8");
    },
    pidAlive: () => true,
    sleep: async () => {},
    spawn: async (argv, opts) => {
      scriptPath = join(opts.cwd, "script.py");
      if (writeOut) for (const [rel, content] of Object.entries(writeOut)) {
        const p = join(opts.cwd, "out", rel);
        mkdirSync(dirname(p), { recursive: true });
        writeFileSync(p, content);
      }
      if (onRun) onRun(opts, argv);
      return { exitCode: 0, signal: null, timedOut: false, stdout: "ran\n", stderr: "", ...result };
    },
  };
  return { root, base, env, deps, configFile, scriptPath: () => scriptPath };
}

const input = (w, extra = {}) => ({
  profile: "blender", op: "build", scriptText: "print('hello')\n", caller: "outputs-test", ...extra,
});

test("an ok run reports exit code, wall time, files and the log tail, and writes all of it", async () => {
  let t = 500;
  const w = world({ writeOut: { "a.txt": "aaaa", "sub/b.txt": "bb" }, result: { stdout: "line one\nline two\n", stderr: "" } });
  const deps = { ...w.deps, clock: () => (t += 250) };
  const r = await runJailed(input(w), deps);
  assert.equal(r.status, "ok", r.message);
  assert.equal(r.exitCode, 0);
  assert.ok(r.wallMs > 0, `wallMs was ${r.wallMs}`);
  assert.equal(r.peakRssBytes, null, "no readable memory.peak means null, never a guess");
  assert.deepEqual(r.files, [{ path: "a.txt", size: 4 }, { path: "sub/b.txt", size: 2 }]);
  assert.equal(r.logTail, "line one\nline two\n");
  assert.deepEqual(r.findings, []);
  const written = JSON.parse(readFileSync(join(r.runDir, "result.json"), "utf8"));
  for (const key of ["status", "exitCode", "wallMs", "peakRssBytes", "files", "logTail", "findings"]) {
    assert.ok(Object.hasOwn(written, key), `result.json must hold ${key}`);
  }
  assert.equal(readFileSync(join(r.runDir, "log.txt"), "utf8"), "line one\nline two\n");
});

test("the scope's memory.peak is reported as peakRssBytes when it is readable", async () => {
  const w = world({ memoryPeak: 15234 * 1024 * 1024 });
  const r = await runJailed(input(w), w.deps);
  assert.equal(r.status, "ok", r.message);
  assert.equal(r.peakRssBytes, 15234 * 1024 * 1024);
});
test("log.txt and logTail are control-stripped and capped", async () => {
  const noisy = `\u001b[31mred\u001b[0m\u0007 ok\n${"z".repeat(LOG_TAIL_CHARS * 2)}`;
  const w = world({ result: { stdout: noisy } });
  const r = await runJailed(input(w), w.deps);
  assert.equal(r.status, "ok", r.message);
  const log = readFileSync(join(r.runDir, "log.txt"), "utf8");
  assert.ok(!/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/.test(log), "no control characters survive");
  assert.ok(!log.includes("\u001b[31m"), "ANSI colours are stripped");
  assert.ok(log.includes("red ok"));
  assert.ok(r.logTail.length <= LOG_TAIL_CHARS, `logTail was ${r.logTail.length} chars`);
  assert.ok(log.length <= LOG_CAP_BYTES);
  assert.ok(r.logTail.endsWith("z"), "the tail is the END of the log");
});

test("a run that ends by the wall cap is a timeout, and the tree is reported as killed", async () => {
  const w = world({ result: { exitCode: null, signal: "SIGKILL", timedOut: true, stdout: "started\n" } });
  const r = await runJailed(input(w), w.deps);
  assert.equal(r.status, "timeout");
  assert.equal(r.exitCode, null);
  assert.ok(r.wallMs >= 0);
});

test("a run the scope OOM-killed is oom, from the cgroup's own oom_kill count", async () => {
  const w = world({
    result: { exitCode: null, signal: "SIGKILL", timedOut: false },
    memoryEvents: "low 0\nhigh 0\nmax 12\noom 1\noom_kill 1\n",
  });
  const r = await runJailed(input(w), w.deps);
  assert.equal(r.status, "oom");
});

test("a SIGKILL with no OOM evidence is failed: the jail's own kill is not an OOM", async () => {
  const w = world({ result: { exitCode: null, signal: "SIGKILL", timedOut: false } });
  const r = await runJailed(input(w, { limits: { memoryMaxMb: 512, wallMs: 60000, cpuset: [0] } }), w.deps);
  assert.equal(r.status, "failed", "only the kernel's own oom evidence may report oom");
  assert.equal(r.cap, null);
});

test("a non-zero exit is failed, and the log tail says what the interpreter printed", async () => {
  const w = world({ result: { exitCode: 1, signal: null, timedOut: false, stdout: "", stderr: "Traceback: boom\n" } });
  const r = await runJailed(input(w), w.deps);
  assert.equal(r.status, "failed");
  assert.equal(r.exitCode, 1);
  assert.match(r.logTail, /Traceback: boom/);
});

test("a file that reached the per-file size cap fails the run and names the cap", { timeout: 60000 }, async () => {
  // RLIMIT_FSIZE cuts a file off AT the cap, and a complete file may also land
  // exactly there, so a file whose size equals the cap is never called complete:
  // the run fails with a named cap instead of reporting truncated output as ok.
  assert.equal(OUTPUT_CAPS.maxBytes, FILE_SIZE_CAP_BYTES, "the per-file cap is the out/ byte cap");
  const w = world();
  const r = await runJailed(input(w), {
    ...w.deps,
    spawn: async (argv, opts) => {
      const big = join(opts.cwd, "out", "still.png");
      writeFileSync(big, "");
      truncateSync(big, FILE_SIZE_CAP_BYTES);
      return { exitCode: 0, signal: null, timedOut: false, stdout: "", stderr: "" };
    },
  });
  assert.equal(r.status, "failed", `a file at the per-file cap must fail the run, got ${r.status}: ${r.message || ""}`);
  assert.equal(r.cap, "perFile", "the cap names the per-file size cap");
  assert.match(r.message, /a file reached the per-file size cap/, `the message names the cap: ${r.message}`);
  assert.deepEqual(r.files.map((f) => f.size), [FILE_SIZE_CAP_BYTES]);
});

test("more files than the cap fails the run and names the cap", async () => {
  const w = world();
  const r = await runJailed(input(w), {
    ...w.deps,
    spawn: async (argv, opts) => {
      for (let i = 0; i <= OUTPUT_CAPS.maxFiles; i++) writeFileSync(join(opts.cwd, "out", `f${i}.txt`), "x");
      return { exitCode: 0, signal: null, timedOut: false, stdout: "", stderr: "" };
    },
  });
  assert.equal(r.status, "failed");
  assert.equal(r.cap, "files");
  assert.equal(r.message, say("outCapFiles", { cap: OUTPUT_CAPS.maxFiles }));
});

test("more bytes than the cap fails the run and names the cap", async () => {
  const w = world();
  const r = await runJailed(input(w), {
    ...w.deps,
    spawn: async (argv, opts) => {
      // A sparse file: the cap is about the size out/ reports, not disk blocks.
      const big = join(opts.cwd, "out", "big.bin");
      writeFileSync(big, "");
      truncateSync(big, OUTPUT_CAPS.maxBytes + 1);
      return { exitCode: 0, signal: null, timedOut: false, stdout: "", stderr: "" };
    },
  });
  assert.equal(r.status, "failed", `the run was ${r.status}: ${r.message || ""}`);
  assert.equal(r.cap, "bytes");
  assert.equal(r.message, say("outCapBytes", { cap: OUTPUT_CAPS.maxBytes }));
});

test("a symlink in out/ refuses the run's output", async () => {
  const w = world({
    onRun: (opts) => {
      writeFileSync(join(opts.cwd, "out", "real.txt"), "x");
      symlinkSync("real.txt", join(opts.cwd, "out", "link.txt"));
    },
  });
  const r = await runJailed(input(w), w.deps);
  assert.equal(r.status, "failed");
  assert.equal(r.message, say("outSymlink", { path: "link.txt" }));
  assert.equal(r.cap, "symlink");
});

test("check: the core validates out/check.json and reports its verdict", async () => {
  const w1 = world({ writeOut: { "check.json": '{"pass": true, "findings": [{"code": "ok"}]}' } });
  const ok = await runJailed(input(w1, { op: "check" }), w1.deps);
  assert.equal(ok.status, "ok", ok.message);
  assert.deepEqual(ok.check, { pass: true, findings: [{ code: "ok" }] });

  const w2 = world({ writeOut: { "check.json": '{"pass": false, "findings": [{"code": "gate-3"}]}' } });
  const failed = await runJailed(input(w2, { op: "check" }), w2.deps);
  assert.equal(failed.status, "failed");
  assert.equal(failed.message, FAILURES.checkFailed);
  assert.deepEqual(failed.check, { pass: false, findings: [{ code: "gate-3" }] });

  const w3 = world();
  const missing = await runJailed(input(w3, { op: "check" }), w3.deps);
  assert.equal(missing.status, "failed");
  assert.equal(missing.message, FAILURES.checkMissing);

  const w4 = world({ writeOut: { "check.json": '{"pass": "yes"}' } });
  const invalid = await runJailed(input(w4, { op: "check" }), w4.deps);
  assert.equal(invalid.status, "failed");
  assert.equal(invalid.message, FAILURES.checkInvalid);

  const w5 = world({ writeOut: { "check.json": "not json" } });
  const notJson = await runJailed(input(w5, { op: "check" }), w5.deps);
  assert.equal(notJson.status, "failed");
  assert.equal(notJson.message, FAILURES.checkInvalid);
});

test("still: the run must have written out/still.png", async () => {
  const w = world();
  const r = await runJailed(input(w, { op: "still" }), w.deps);
  assert.equal(r.status, "failed");
  assert.equal(r.message, FAILURES.stillMissing);
  const ok = world({ writeOut: { "still.png": Buffer.from([0x89, 0x50, 0x4e, 0x47]) } });
  const rendered = await runJailed(input(ok, { op: "still" }), ok.deps);
  assert.equal(rendered.status, "ok", rendered.message);
  assert.deepEqual(rendered.files.map((f) => f.path), ["still.png"]);
});

test("scene_info: the fixed script's JSON comes back in the result", async () => {
  const scene = { objects: [{ name: "Cube", type: "MESH" }], cameras: ["Camera"], frameStart: 1, frameEnd: 250, engine: "BLENDER_WORKBENCH" };
  const w = world({ writeOut: { "scene_info.json": JSON.stringify(scene) } });
  const r = await runJailed(input(w, { op: "scene_info", scriptText: undefined }), w.deps);
  assert.equal(r.status, "ok", r.message);
  assert.deepEqual(r.scene, scene);
  const missing = world();
  const m = await runJailed(input(missing, { op: "scene_info", scriptText: undefined }), missing.deps);
  assert.equal(m.status, "failed");
  assert.equal(m.message, FAILURES.sceneInfoMissing);
});

test("cad-python: schema comes back as JSON, and a build that wrote nothing fails", async () => {
  const schema = { name: "bracket", params: [] };
  const w = world({ config: "cad", writeOut: { "schema.json": JSON.stringify(schema) } });
  const r = await runJailed({ profile: "cad-python", op: "schema", scriptText: "PARAMS = None\n", limits: { memoryMaxMb: 4096, wallMs: 120000, cpuset: [0] } }, w.deps);
  assert.equal(r.status, "ok", r.message);
  assert.deepEqual(r.schema, schema);

  const empty = world({ config: "cad" });
  const b = await runJailed({ profile: "cad-python", op: "build", scriptText: "PARAMS = None\n", limits: { memoryMaxMb: 4096, wallMs: 120000, cpuset: [0] } }, empty.deps);
  assert.equal(b.status, "failed");
  assert.equal(b.message, FAILURES.buildEmpty);

  const missing = world({ config: "cad" });
  const s = await runJailed({ profile: "cad-python", op: "schema", scriptText: "PARAMS = None\n", limits: { memoryMaxMb: 4096, wallMs: 120000, cpuset: [0] } }, missing.deps);
  assert.equal(s.status, "failed");
  assert.equal(s.message, FAILURES.schemaMissing);
});

test("the caller's text is the only caller-supplied code in script.py, and cad gets a fixed driver", async () => {
  const w = world({ config: "cad", writeOut: { "out.step": "STEP" } });
  const text = "PARAMS = None\n\ndef export_part(module, out_dir):\n    pass\n";
  const r = await runJailed({ profile: "cad-python", op: "build", scriptText: text, limits: { memoryMaxMb: 4096, wallMs: 120000, cpuset: [0] } }, w.deps);
  assert.equal(r.status, "ok", r.message);
  const script = readFileSync(join(r.runDir, "script.py"), "utf8");
  assert.equal(script, text, "the caller's module is written verbatim");
  const driver = readFileSync(join(r.runDir, "driver.py"), "utf8");
  assert.ok(driver.includes("export_part"), "the driver calls the project's export_part");
  assert.ok(driver.includes("script"), "the driver imports the caller's module");
});