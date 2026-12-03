#!/usr/bin/env node
/**
 * jailed-runner <profile> <op> --run-id ID --script-file F
 *
 * The command line form of the jailed runner (spec §9.6): a pi session, a broker
 * child or a terminal can start one run without any of the caller's network,
 * home or tokens. It reads the script from a FILE, calls the same core an
 * in-process caller uses, prints result.json on stdout and exits with the
 * status: 0 ok, 2 refused, 1 everything else (failed, timeout, oom, or a usage
 * error).
 *
 * The run directory is the CORE's to make: the command names a run id (or none,
 * and the core generates one) and the folder appears under the operator's run
 * base, whose resolved path comes back in `runDir`. A path is never accepted.
 *
 * Before each run the command clears the runner's own leftovers with
 * `sweepStaleUnits()`: one `systemctl --user reset-failed 'crow-jailed-*'`, which
 * clears a failed or inactive unit's record and leaves every unit in flight alone.
 * The sweep never stops a unit (an active `--scope` reports an empty `MainPID` on
 * systemd 255, so a sweep that stopped the pid-less ones stopped every other run).
 *
 * There is deliberately no flag, environment variable or option that skips the
 * script rules, drops the seccomp filter or adds a bind: the core's test seam is
 * an in-process dependency object, and this file never builds one.
 *
 *   node scripts/jailed-runner/cli.mjs blender still --run-id my-run \
 *     --script-file ./scene.py --args '{"width": 320, "height": 240, "engine": "BLENDER_WORKBENCH"}'
 */
import { constants, closeSync, existsSync, fstatSync, openSync, readSync } from "node:fs";
import { isAbsolute } from "node:path";

import { runJailed, spawnCommand, sweepStaleUnits } from "./core.mjs";
import { SYSTEMCTL_CANDIDATES, firstExisting } from "./jail.mjs";

const USAGE = [
  "usage: node scripts/jailed-runner/cli.mjs <profile> <op> --run-id ID --script-file F [options]",
  "",
  "  profile      blender | cad-python",
  "  op           blender: build, check, still, scene_info    cad-python: schema, build",
  "  --run-id     the new run's name under the runner's run base (omit it for a generated one)",
  "  --script-file  the script as a file (omit it for scene_info)",
  "  --input-blend  an earlier run's out/<name>.blend, as <run-id>/out/<name>.blend",
  "  --args       a JSON object of operation arguments",
  "  --limits     a JSON object: memoryMaxMb, wallMs, cpuset",
  "  --device     cpu (gpu is refused until the GPU job runner exists)",
  "  --caller     a short name for the refusal log",
  "",
  "exit status: 0 ok, 2 refused, 1 failed/timeout/oom/usage",
].join("\n");

const SCRIPT_CAP_BYTES = 512 * 1024;

function fail(text) {
  process.stderr.write(`jailed-runner: ${text}\n\n${USAGE}\n`);
  process.exit(1);
}

function parseArgs(argv) {
  const positional = [];
  const options = {};
  const takesValue = new Set(["--run-id", "--script-file", "--input-blend", "--args", "--limits", "--device", "--caller"]);
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "-h" || token === "--help") return { help: true };
    if (!token.startsWith("--")) { positional.push(token); continue; }
    const name = token.includes("=") ? token.slice(0, token.indexOf("=")) : token;
    if (!takesValue.has(name)) fail(`unknown option ${name}`);
    const value = token.includes("=") ? token.slice(token.indexOf("=") + 1) : argv[++i];
    if (value === undefined) fail(`${name} needs a value`);
    options[name] = value;
  }
  return { positional, options };
}

function parseJsonOption(options, name) {
  if (options[name] === undefined) return undefined;
  try {
    return JSON.parse(options[name]);
  } catch {
    fail(`${name} must be a JSON value`);
  }
  return undefined;
}

/**
 * The script file, read without a TOCTOU: an fd opened `O_NOFOLLOW`, fstat'ed as
 * a regular file under the cap, and read from THAT fd.
 */
function readScriptFile(path) {
  if (typeof path !== "string" || !path) return undefined;
  if (!isAbsolute(path)) fail("--script-file needs an absolute path");
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_CLOEXEC);
  } catch (error) {
    fail(`the script file could not be opened (${(error && error.code) || "error"}): ${path}`);
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) fail(`the script file is not a regular file: ${path}`);
    if (st.size > SCRIPT_CAP_BYTES) fail(`the script file is larger than ${SCRIPT_CAP_BYTES} bytes`);
    const buf = Buffer.alloc(st.size);
    let total = 0;
    while (total < st.size) {
      const n = readSync(fd, buf, total, st.size - total, total);
      if (n <= 0) break;
      total += n;
    }
    return buf.subarray(0, total).toString("utf8");
  } finally {
    try { closeSync(fd); } catch { /* closed */ }
  }
}

const parsed = parseArgs(process.argv.slice(2));
if (parsed.help) {
  process.stdout.write(`${USAGE}\n`);
  process.exit(0);
}
const [profile, op] = parsed.positional;
if (!profile) fail("name a profile (blender or cad-python)");
if (!op) fail("name an operation");

const scriptText = readScriptFile(parsed.options["--script-file"]);

// The runner's own leftovers go first, so a dead scope from an earlier run never
// sits in the way of this one.
await sweepStaleUnits({
  exec: spawnCommand,
  systemctl: firstExisting(existsSync, SYSTEMCTL_CANDIDATES),
  env: process.env,
});

const result = await runJailed({
  profile,
  op,
  runId: parsed.options["--run-id"],
  scriptText,
  inputBlend: parsed.options["--input-blend"],
  args: parseJsonOption(parsed.options, "--args"),
  limits: parseJsonOption(parsed.options, "--limits"),
  device: parsed.options["--device"],
  caller: parsed.options["--caller"] ?? "cli",
});

process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
process.exitCode = result.status === "ok" ? 0 : result.status === "refused" ? 2 : 1;