/**
 * The jailed runner's CLI (#57 build step 2, spec §9.6): it prints result.json
 * and exits 0 for ok, 2 for refused and 1 otherwise.
 *
 * The important pins here are the ABSENCE of a bypass (the live containment suite
 * reaches past the scanner with `deps.scan`, an injected dependency the CLI must
 * not have in any form a caller or an environment variable could reach) and the
 * ABSENCE of a free run-directory path: the command names a RUN ID and the core
 * makes the folder under the operator's run base.
 *
 * `blender render` and a flagged script are refused before any tool is looked
 * for, so this test never needs bubblewrap or Blender. Scratch lives outside
 * /tmp, because the core refuses a run base on the jail's own tmpfs.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { scratchRoot } from "./helpers/jailed-runner-scratch.mjs";
import { REFUSALS } from "../scripts/jailed-runner/core.mjs";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const CLI = join(REPO, "scripts", "jailed-runner", "cli.mjs");
const T = scratchRoot("crow-jailed-cli-");
after(() => rmSync(T, { recursive: true, force: true }));

let seq = 0;
function caseDir() {
  const root = join(T, `c-${++seq}`);
  const home = join(root, "home");
  const xdg = join(root, "xdg");
  const base = join(root, "runs");
  for (const d of [home, xdg, base]) {
    mkdirSync(d, { recursive: true, mode: 0o700 });
    chmodSync(d, 0o700);
  }
  const scriptFile = join(root, "scene.py");
  writeFileSync(scriptFile, "print('hello')\n");
  // The CLI has no dependency seam, so its operator config names the run base
  // EXPLICITLY: the runner's default base is under the real home, and a test
  // never writes there.
  const configFile = join(root, "jailed-runner.json");
  writeFileSync(configFile, JSON.stringify({ runBase: base }), { mode: 0o600 });
  chmodSync(configFile, 0o600);
  const env = {
    ...process.env,
    HOME: home,
    XDG_RUNTIME_DIR: xdg,
    XDG_STATE_HOME: join(root, "state"),
    CROW_JAILED_RUNNER_CONFIG: configFile,
  };
  delete env.CROW_JAILED_RUNNER_LIVE;
  return { root, scriptFile, env, state: join(root, "state"), base, configFile };
}

const cli = (args, env) => spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", env });

test("the CLI has no scanner bypass, no dependency injection and no live switch", () => {
  const source = readFileSync(CLI, "utf8");
  assert.ok(!/scan/i.test(source), "the CLI must not name or wrap the scanner (the bypass is an injected dep only)");
  assert.ok(!/deps/i.test(source), "the CLI must not accept or pass a deps object");
  assert.ok(!/CROW_JAILED_RUNNER_LIVE/.test(source), "the live switch is the live test's, never the CLI's");
  assert.ok(!/--no-scan|--skip-scan|--force/.test(source), "no flag can skip the scanner");
});

test("a flagged script exits 2 with result.json on stdout, and the run dir is the core's", () => {
  const c = caseDir();
  writeFileSync(c.scriptFile, "import socket\n");
  const r = cli(["blender", "build", "--run-id", "flagged", "--script-file", c.scriptFile, "--caller", "cli-test"], c.env);
  assert.equal(r.status, 2, `stderr: ${r.stderr}`);
  const result = JSON.parse(r.stdout);
  assert.equal(result.status, "refused");
  assert.equal(result.message, REFUSALS.scanFlagged);
  assert.ok(result.findings.some((f) => f.rule === "net-socket"));
  // The run dir is a new folder under the base the operator config names.
  const base = c.base;
  assert.equal(result.runBase, base);
  assert.equal(result.runId, "flagged");
  assert.equal(result.runDir, join(base, "flagged"));
  assert.equal(statSync(result.runDir).mode & 0o777, 0o700);
  const onDisk = JSON.parse(readFileSync(join(result.runDir, "result.json"), "utf8"));
  assert.deepEqual(onDisk.findings, result.findings);
});

test("an unknown op exits 2, and the message names the ops the profile runs", () => {
  const c = caseDir();
  const r = cli(["blender", "render", "--script-file", c.scriptFile], c.env);
  assert.equal(r.status, 2, `stderr: ${r.stderr}`);
  const result = JSON.parse(r.stdout);
  assert.equal(result.status, "refused");
  assert.match(result.message, /"render" is not an operation of the blender profile/);
  // With no --run-id the core generates one, and it is a valid run id.
  assert.match(result.runId, /^[a-z0-9][a-z0-9-]{0,63}$/);
});

test("a bad run id exits 2 with the run-id refusal", () => {
  const c = caseDir();
  const r = cli(["blender", "build", "--run-id", "Not A Name", "--script-file", c.scriptFile], c.env);
  assert.equal(r.status, 2, `stderr: ${r.stderr}`);
  const result = JSON.parse(r.stdout);
  assert.equal(result.status, "refused");
  assert.equal(result.message, REFUSALS.runIdBad.replace("{id}", "Not A Name"));
});

test("a usage error exits 1, and a run-directory path is a usage error", () => {
  const c = caseDir();
  const noProfile = cli([], c.env);
  assert.equal(noProfile.status, 1);
  assert.match(noProfile.stderr, /profile/);
  const freePath = cli(["blender", "build", "--run-dir", join(c.root, "run"), "--script-file", c.scriptFile], c.env);
  assert.equal(freePath.status, 1, "--run-dir is gone: the core makes the run dir");
  assert.match(freePath.stderr, /--run-id/, "the usage text names the option that replaced it");
  const missingScript = cli(["blender", "build", "--script-file", join(c.root, "nope.py")], c.env);
  assert.equal(missingScript.status, 1);
});

test("--args and --limits take JSON, and a JSON error is a usage error", () => {
  const c = caseDir();
  const bad = cli(["blender", "still", "--script-file", c.scriptFile, "--args", "{nope"], c.env);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /--args/);
  const badLimits = cli(["blender", "still", "--script-file", c.scriptFile, "--limits", "[1,2"], c.env);
  assert.equal(badLimits.status, 1);
  assert.match(badLimits.stderr, /--limits/);
});

test("the CLI is a runnable ES module on the same core as an in-process caller", () => {
  const source = readFileSync(CLI, "utf8");
  assert.ok(source.startsWith("#!/usr/bin/env node"), "a shebang so it can be run directly");
  assert.ok(source.includes("./core.mjs"), "it uses the same core the API callers use");
  assert.ok(/process\.exitCode\s*=/.test(source), "it exits with the status the result asks for");
  assert.match(source, /sweepStaleUnits/, "it clears the runner's own leftover units before a run");
});