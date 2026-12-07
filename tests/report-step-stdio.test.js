// Backlog 114, lane A: a report custom step's stdio.
//
// 1. A PYTHON STEP'S STDOUT MUST BE BLOCKING. The step is started through the in-namespace Node entry
//    (`scripts/pi-bots/pi_netns_entry.mjs`), which hands it fds 0, 1 and 2 BY NUMBER (`--fds 0,1,2`). The
//    entry is a Node process, and Node (libuv) put `O_NONBLOCK` on its own stdio; the flag belongs to the
//    open file description, so the step inherits it through the very same fds. Python treats `EAGAIN`
//    from a raw write as an error, not as "write less and retry", so a step whose answer was large
//    (~150 KB of JSON) died with `BlockingIOError: [Errno 11]` on ONE `sys.stdout.write`.
//
//    The plan now starts a Python step as `python -c <PYTHON_STDIO_BOOTSTRAP> <entry>`. The bootstrap is
//    a fixed string in `plan.mjs`: it puts fds 0, 1 and 2 back in blocking mode (an fd that cannot be
//    asked is ignored), then runs the entry exactly as `python <entry>` would (`sys.argv`, `sys.path`).
//    Every other plan rule is untouched: no shell, the fixed interpreter, `PYTHONDONTWRITEBYTECODE`, the
//    same mounts and the same `prlimit` prefix. A NODE step is left on the bare entry: libuv retries a
//    short write on `EAGAIN` itself, so the inherited flag costs a node step nothing.
//
//    The real cases below need bubblewrap and an unprivileged user namespace, so they skip with the wall
//    probe's reason on a host without one (`CROW_REQUIRE_WALL=1` turns that skip into a failure). The
//    plan-level cases never skip: the argv shape is exactly what a host with no wall cannot check.
//
// 2. A FAILED STEP'S STDERR TAIL must reach the run's block log. Those cases live with the fixtures that
//    own a database and the gateway modules: `tests/reports-custom-step.test.js` (the answer's `detail`)
//    and `tests/reports-custom-marks.test.js` (the custom block's failure entry).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  PYTHON_STDIO_BOOTSTRAP, STEP_MOUNTS, buildStepPlan,
} from "../scripts/report-steps/plan.mjs";
import { addressSpacePrefix, probeWall, runCustomStep } from "../scripts/report-steps/runner.mjs";

const WALL = probeWall();
const SYSTEM_PYTHON = "/usr/bin/python3";
const REPORT_ID = "rpt-0123456789abcdef";

const root = realpathSync(mkdtempSync(join(tmpdir(), "crow-report-step-stdio-")));
after(() => rmSync(root, { recursive: true, force: true }));

/** A node binary this file owns: the plan only needs an absolute path to a file that exists. */
const NODE_BIN = join(root, "node-" + Math.random().toString(16).slice(2), "bin", "node");
mkdirSync(dirname(NODE_BIN), { recursive: true });
writeFileSync(NODE_BIN, "");

/* ------------------------------------------------------------------ the plan's own argv */

/** One report's tree on this instance, plus the tmp dirs one run owns. */
function fixture() {
  const home = join(root, "home-" + Math.random().toString(16).slice(2));
  const reportRoot = join(home, "reports", REPORT_ID);
  const envDir = join(reportRoot, "env", "python");
  const assetsDir = join(reportRoot, "assets");
  const uvCacheDir = join(reportRoot, "env", ".cache", "uv");
  const bundleDir = join(root, "bundle-" + Math.random().toString(16).slice(2));
  const workDir = join(root, "work-" + Math.random().toString(16).slice(2));
  const relayDir = join(root, "net-" + Math.random().toString(16).slice(2));
  for (const dir of [join(envDir, "bin"), assetsDir, uvCacheDir, bundleDir, workDir, relayDir]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(join(assetsDir, "a".repeat(64)), '[{"id":1}]');
  writeFileSync(join(bundleDir, "run.py"), "print('{}')\n");
  return {
    home, envDir, assetsDir, uvCacheDir, bundleDir, workDir,
    relaySock: join(relayDir, "relay.sock"),
    assetBinds: [{ name: "ways.json", path: join(assetsDir, "a".repeat(64)) }],
  };
}

const planOf = (f, over = {}) => buildStepPlan({
  reportId: REPORT_ID,
  stepKey: "fetch",
  language: "python",
  entry: "run.py",
  envDir: f.envDir,
  bundleDir: f.bundleDir,
  assetsDir: f.assetsDir,
  assetBinds: f.assetBinds,
  relaySock: f.relaySock,
  workDir: f.workDir,
  uvCacheDir: f.uvCacheDir,
  nodeBin: NODE_BIN,
  home: f.home,
  seccompFd: 3,
  ...over,
});

/** The step's own command: everything after the `--` the entry program puts before it. */
function stepArgv(args) {
  const sep = args.indexOf("--fds") + 2;
  assert.equal(args[sep], "--", "the entry program names the step's command after its own `--`");
  return args.slice(sep + 1);
}

test("a python step is started as python -c <bootstrap> <entry>, so its stdio can be made blocking", () => {
  const f = fixture();
  const prefix = addressSpacePrefix({ language: "python", memoryMb: 1024, prlimit: "/usr/bin/prlimit" });
  const argv = stepArgv(planOf(f, { commandPrefix: prefix }).args);
  // The cap is still on the step's own command, and the interpreter is still the fixed one.
  assert.deepEqual(argv, [
    "/usr/bin/prlimit", "--as=" + 1024 * 1048576, "--",
    STEP_MOUNTS.env + "/bin/python",
    "-c", PYTHON_STDIO_BOOTSTRAP,
    STEP_MOUNTS.bundle + "/run.py",
  ]);
  // A shell would be a second command on that line, and the bootstrap is not one.
  assert.equal(argv.includes("sh"), false);
  assert.equal(argv.includes("-c"), true);
  assert.equal(argv[argv.indexOf("-c") + 1], PYTHON_STDIO_BOOTSTRAP, "the fixed program is the `-c` argument");
  assert.equal(argv[argv.indexOf("-c") + 2], STEP_MOUNTS.bundle + "/run.py", "the entry path follows the program");
  // …and the plan is otherwise the one it always was: the same fixed env and the same prlimit prefix.
  const plan = planOf(f, { commandPrefix: prefix });
  assert.equal(plan.env.PYTHONDONTWRITEBYTECODE, "1");
  assert.equal(plan.env.NODE_PATH, undefined, "a python step is not told about node_modules");
  assert.equal(stepArgv(plan.args)[0], "/usr/bin/prlimit");
});

test("the bootstrap restores blocking stdio on fds 0, 1 and 2 and then runs the entry exactly", () => {
  // What it must do, in order, and nothing else: the three fds, argv, sys.path, and the entry itself.
  const blocking = PYTHON_STDIO_BOOTSTRAP.match(/os\.set_blocking\(_fd, True\)/g) || [];
  assert.equal(blocking.length, 1, "one call, inside the loop over the three fds");
  assert.match(PYTHON_STDIO_BOOTSTRAP, /for _fd in \(0, 1, 2\):/);
  assert.match(PYTHON_STDIO_BOOTSTRAP, /except OSError:\s*\n\s*pass/, "an fd that cannot be asked is ignored");
  assert.match(PYTHON_STDIO_BOOTSTRAP, /_path = sys\.argv\[1\]/, "the entry is the first argument");
  assert.match(PYTHON_STDIO_BOOTSTRAP, /sys\.argv = \[_path\]/, "the step sees `python <entry>`, not `python -c`");
  assert.match(PYTHON_STDIO_BOOTSTRAP, /sys\.path\.insert\(0, os\.path\.dirname\(_path\)\)/,
    "the entry's own directory is importable, as it is for a script");
  assert.match(PYTHON_STDIO_BOOTSTRAP, /import os, sys, runpy/);
  assert.match(PYTHON_STDIO_BOOTSTRAP, /runpy\.run_path\(_path, run_name="__main__"\)/,
    "the entry runs as `__main__`");
  assert.equal(/[^\x09\x0a\x20-\x7e]/.test(PYTHON_STDIO_BOOTSTRAP), false,
    "the program is plain ASCII and one fixed string: no caller input, no quotes to escape");
});

test("the bootstrap is a python program this host's interpreter compiles", (t) => {
  if (!existsSync(SYSTEM_PYTHON)) return t.skip("no " + SYSTEM_PYTHON + " on this host");
  const checked = spawnSync(
    SYSTEM_PYTHON,
    ["-c", "import sys; compile(sys.stdin.read(), 'bootstrap', 'exec')"],
    { input: PYTHON_STDIO_BOOTSTRAP, encoding: "utf8", timeout: 20_000 },
  );
  assert.equal(checked.status, 0, "the bootstrap does not compile: " + String(checked.stderr || ""));
});

test("a node step is left on the bare entry: libuv retries a short write on EAGAIN itself", () => {
  const f = fixture();
  const argv = stepArgv(planOf(f, { language: "node", runtimeArgs: ["--max-old-space-size=1024"] }).args);
  assert.deepEqual(argv, [
    realpathSync(NODE_BIN), "--max-old-space-size=1024", STEP_MOUNTS.bundle + "/run.py",
  ]);
  assert.equal(argv.includes("-c"), false, "no bootstrap is put in front of a node step");
});

/* ------------------------------------------------------ a STEP, run for real, behind the wall */

const skip = wallSkipReason(WALL);

/** The skip a wall-gated case gets, or false; `CROW_REQUIRE_WALL=1` makes a missing wall a failure. */
function wallSkipReason(wall, requireWall = process.env.CROW_REQUIRE_WALL === "1") {
  if (wall.ok === true) return false;
  if (requireWall) return false;
  return "no usable sandbox on this host: " + wall.reason;
}

function walled(name, fn) {
  return test(name, { skip, timeout: 120_000 }, async (t) => {
    if (WALL.ok !== true && process.env.CROW_REQUIRE_WALL === "1") {
      assert.fail("CROW_REQUIRE_WALL=1 and this host has no usable sandbox: " + WALL.reason);
    }
    return fn(t);
  });
}

/**
 * Every step this file runs, as source: module-level so the compile check covers them even on a host
 * where every wall-gated case skips (a skip must mean "no sandbox", never "a typo").
 */
const STEPS = Object.freeze({
  /** Reports the blocking flag of each of the three stdio fds the entry handed it. */
  blocking: [
    "import json, os",
    "print(json.dumps({'data': {'blocking': [os.get_blocking(0), os.get_blocking(1), os.get_blocking(2)]}}))",
    "",
  ].join("\n"),
  /** Answers with ~300 KB of JSON in ONE `sys.stdout.write`, well past any pipe buffer. */
  bigJson: [
    "import json, sys",
    "blob = 'x' * 300000",
    "sys.stdout.write(json.dumps({'items': [{'blob': blob}]}))",
    "",
  ].join("\n"),
  /** Fails after saying why on stderr: the tail that must reach the block log (bug 2's own source). */
  fails: [
    "import sys",
    "sys.stderr.write('why-this-failed\\n')",
    "raise SystemExit(3)",
    "",
  ].join("\n"),
});

test("every step source this file runs compiles, so a skip here is the sandbox and not a typo", (t) => {
  if (!existsSync(SYSTEM_PYTHON)) return t.skip("no " + SYSTEM_PYTHON + " on this host");
  for (const [name, source] of Object.entries(STEPS)) {
    const checked = spawnSync(SYSTEM_PYTHON, ["-c", "import sys; compile(sys.stdin.read(), 'step', 'exec')"], {
      input: source, encoding: "utf8", timeout: 20_000,
    });
    assert.equal(checked.status, 0, name + " does not compile: " + String(checked.stderr || ""));
  }
});

/** A report tree with a python env the plan accepts, and one fresh bundle dir per step. */
function wallFixture() {
  const home = join(root, "wall-home-" + Math.random().toString(16).slice(2));
  const reportRoot = join(home, "reports", REPORT_ID);
  const envDir = join(reportRoot, "env", "python");
  const assetsDir = join(reportRoot, "assets");
  mkdirSync(join(envDir, "bin"), { recursive: true });
  mkdirSync(assetsDir, { recursive: true });
  symlinkSync(SYSTEM_PYTHON, join(envDir, "bin", "python"));
  chmodSync(envDir, 0o700);
  return { home, envDir, assetsDir };
}

/** Run one python step bundle, for real, inside the wall. */
async function runStep(files, opts = {}) {
  const f = wallFixture();
  const bundleDir = join(root, "wall-bundle-" + Math.random().toString(16).slice(2));
  mkdirSync(bundleDir, { recursive: true, mode: 0o700 });
  for (const [path, text] of Object.entries(files)) {
    writeFileSync(join(bundleDir, path), text);
  }
  return runCustomStep({
    reportId: REPORT_ID,
    stepKey: "fetch",
    input: {},
    state: null,
    params: {},
    ...opts,
    deps: {
      language: "python",
      entry: "run.py",
      envDir: f.envDir,
      assetsDir: f.assetsDir,
      bundleDir,
      assetBinds: [],
      egressAllow: [],
      injectRules: [],
      home: f.home,
      nodeBin: process.execPath,
    },
  });
}

walled("a python step's three stdio fds are BLOCKING once it runs", async () => {
  const result = await runStep({ "run.py": STEPS.blocking });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.output.data.blocking, [true, true, true],
    "the entry's own non-blocking stdio is put back before the step runs: " + JSON.stringify(result.output));
});

walled("a python step answers 300 KB of JSON in ONE write, instead of dying on BlockingIOError", async () => {
  const result = await runStep({ "run.py": STEPS.bigJson }, { timeoutMs: 60_000 });
  assert.equal(result.ok, true,
    "one large sys.stdout.write must succeed (it raised [Errno 11] while the fd was non-blocking): "
    + JSON.stringify(result));
  assert.equal(result.output.items[0].blob.length, 300000, "the whole answer arrived");
  assert.equal(result.stderr, undefined, "a success carries no stderr and no detail");
});

walled("a step that fails on stderr still fails with its code, and the kept stderr is there for the tail", async () => {
  const result = await runStep({ "run.py": STEPS.fails });
  assert.equal(result.ok, false);
  assert.equal(result.code, "exit_nonzero");
  assert.match(String(result.stderr || ""), /why-this-failed/,
    "the runner keeps the redacted stderr the gateway's `detail` is cut from");
  assert.equal(typeof result.detail, "undefined", "the runner itself answers `stderr`, not `detail`");
});

/* ---------------------------------- the current directory `python -c` puts on sys.path (backlog 114) */

// `python -c` prepends `''` (the current directory) to `sys.path`; `python <entry>` does not. A step that
// writes a module into its working directory must not be able to shadow a real import with it (a `json.py`
// beside the step answering `import json`), so the bootstrap filters that entry out before it inserts the
// entry's own directory. Both cases below never skip on a wall-less host: one reads the fixed string, the
// other needs only the system interpreter.

/** The one line that does the filtering, as it appears in the fixed program. */
const SYSPATH_FILTER = 'sys.path[:] = [_p for _p in sys.path if _p not in ("", _cwd)]';

test("the bootstrap drops the current directory from sys.path, before it adds the entry's own directory", () => {
  assert.equal(PYTHON_STDIO_BOOTSTRAP.includes(SYSPATH_FILTER), true,
    "the fixed program filters `''` (and an explicit cwd entry) out of sys.path: " + PYTHON_STDIO_BOOTSTRAP);
  // The step's working directory is only reachable through `''`, so the filter has to land BEFORE the one
  // insert this bootstrap means to make; otherwise the entry's own directory re-opens what it just closed.
  const filterAt = PYTHON_STDIO_BOOTSTRAP.indexOf(SYSPATH_FILTER);
  const insertAt = PYTHON_STDIO_BOOTSTRAP.indexOf("sys.path.insert(0, os.path.dirname(_path))");
  assert.equal(insertAt > 0, true, "the entry's own directory is still made importable");
  assert.equal(filterAt < insertAt, true,
    "the cwd filter comes before the entry-dir insert: " + PYTHON_STDIO_BOOTSTRAP);
  // …and reading the cwd cannot cost the step: an OSError (a removed working directory) leaves `_cwd` as
  // the `''` it is filtering anyway, so only the empty-string entry is dropped.
  assert.match(PYTHON_STDIO_BOOTSTRAP, /try:\s*\n\s*_cwd = os\.getcwd\(\)\s*\n\s*except OSError:\s*\n\s*_cwd = ""/,
    "os.getcwd() is guarded, so a missing working directory still only filters `''`");
});

test("a module in the step's working directory cannot shadow an import: json comes from the stdlib", (t) => {
  if (!existsSync(SYSTEM_PYTHON)) return t.skip("no " + SYSTEM_PYTHON + " on this host");
  // The working directory the step runs in holds a `json.py` that raises if anything imports it.
  const cwdDir = mkdtempSync(join(root, "shadow-cwd-"));
  const shadow = join(cwdDir, "json.py");
  writeFileSync(shadow, 'raise RuntimeError("the working directory module shadowed json")\n');
  // The entry lives elsewhere, so the cwd reaches sys.path only through the `''` `python -c` put there.
  const entryDir = mkdtempSync(join(root, "shadow-entry-"));
  const entry = join(entryDir, "run.py");
  writeFileSync(entry, 'import json\nprint(json.dumps({"ok": True}))\n');
  // Neither a PYTHONPATH nor PYTHONSAFEPATH from the caller's environment may decide this case: with
  // PYTHONSAFEPATH set, `''` would never be in sys.path and the check would pass for the wrong reason.
  const env = { ...process.env };
  delete env.PYTHONPATH;
  delete env.PYTHONSAFEPATH;
  // First: the fixture really shadows — `python -c` puts this cwd on sys.path, so `json` resolves to the
  // step's own file (the bug's premise). `find_spec` names the module without executing it, so the probe
  // itself does not raise.
  const control = spawnSync(
    SYSTEM_PYTHON,
    ["-c", 'import importlib.util; print(importlib.util.find_spec("json").origin)'],
    { cwd: cwdDir, env, encoding: "utf8", timeout: 20_000 },
  );
  assert.equal(control.status, 0, "the fixture's json.py is not importable: " + String(control.stderr || ""));
  assert.equal(realpathSync(String(control.stdout).trim()), realpathSync(shadow),
    "this case needs a cwd that `python -c` really puts on sys.path: " + String(control.stdout || ""));
  // Then: the bootstrap, run from that cwd with an explicit argv array and no shell, drops it first.
  const ran = spawnSync(SYSTEM_PYTHON, ["-c", PYTHON_STDIO_BOOTSTRAP, entry], {
    cwd: cwdDir, env, encoding: "utf8", timeout: 20_000,
  });
  assert.equal(ran.status, 0,
    "the step ran with a json.py shadow in its cwd: " + String(ran.stderr || ""));
  assert.equal(String(ran.stderr || ""), "", "no shadowing module was imported");
  assert.deepEqual(JSON.parse(String(ran.stdout).trim()), { ok: true }, "the entry's answer came from stdlib json");
});
