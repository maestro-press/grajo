/**
 * The native runtime's launch wrapper (scripts/ops/native-runtime/native-launch.sh).
 *
 * crow-native@<port>.service runs this fixed, root-owned script as its ExecStart.
 * The unit has NO EnvironmentFile (one could set LD_PRELOAD/LD_AUDIT, which run
 * inside /bin/sh before any check, or llama.cpp's LLAMA_ARG_* / LLAMA_API_KEY,
 * which set flags the command line never names). The gateway's request reaches the
 * wrapper as DATA instead: a credential file, `$CREDENTIALS_DIRECTORY/args`
 * (LoadCredential=args:<CROW_HOME>/native-units/%i.args). The wrapper parses it
 * line by line, takes only the five keys, refuses (exit 2, one stderr line,
 * nothing executed) anything else, and execs llama-server under `env -i` so no
 * inherited variable survives.
 *
 * The REAL script runs under `sh`. The only change made to the copy under test is
 * its one `NATIVE_ROOT=` line, pointed at a temp tree whose "llama-server" is a stub
 * that prints its argv and the variables it was given.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { NATIVE_NUMERIC_FLAGS, NATIVE_TEXT_FLAGS, NATIVE_BOOL_FLAGS } from "../servers/gateway/models/native-unit.js";

const REPO = resolve(import.meta.dirname, "..");
const SCRIPT = join(REPO, "scripts", "ops", "native-runtime", "native-launch.sh");
const ROOT = mkdtempSync(join(tmpdir(), "crow-native-launch-"));
after(() => rmSync(ROOT, { recursive: true, force: true }));

const STUB = [
  "#!/bin/sh",
  "for a in \"$0\" \"$@\"; do printf '[%s]\\n' \"$a\"; done",
  "printf 'ENV:%s\\n' \"LD_LIBRARY_PATH=${LD_LIBRARY_PATH-unset}\" \"LLAMA_API_KEY=${LLAMA_API_KEY-unset}\" \"LLAMA_ARG_HOST=${LLAMA_ARG_HOST-unset}\" \"CREDENTIALS_DIRECTORY=${CREDENTIALS_DIRECTORY-unset}\" \"HOME=${HOME-unset}\" \"PATH=${PATH-unset}\" \"MESA_SHADER_CACHE_DIR=${MESA_SHADER_CACHE_DIR-unset}\"",
  "",
].join("\n");

let seq = 0;
/** A fake /run/crow-native tree, a credentials dir, and a copy of the wrapper pointed at the tree. */
function fixture({ release = "b10068", shape = "llama-server", shapes = [shape] } = {}) {
  const dir = join(ROOT, `case-${++seq}`);
  const nativeRoot = join(dir, "run");
  const bins = {};
  for (const sh of shapes) {
    const b = join(nativeRoot, "runtimes", release, sh);
    mkdirSync(join(b, ".."), { recursive: true });
    writeFileSync(b, STUB);
    chmodSync(b, 0o755);
    bins[sh] = b;
  }
  const bin = bins[shape];
  mkdirSync(join(nativeRoot, "blobs"), { recursive: true });
  const creds = join(dir, "creds");
  mkdirSync(creds);
  const text = readFileSync(SCRIPT, "utf8");
  const lines = text.split("\n").filter((l) => /^NATIVE_ROOT=/.test(l));
  assert.deepEqual(lines, ["NATIVE_ROOT=/run/crow-native"], "the shipped wrapper has exactly one fixed root");
  const copy = join(dir, "native-launch.sh");
  writeFileSync(copy, text.replace(/^NATIVE_ROOT=\/run\/crow-native$/m, `NATIVE_ROOT=${nativeRoot}`));
  return { copy, nativeRoot, bin, bins, creds };
}

const GOOD = {
  CROW_NATIVE_RELEASE: "b10068",
  CROW_NATIVE_BIN_SHAPE: "top",
  CROW_NATIVE_MODEL: "qwen3.5-4b-Q4_K_M.gguf",
  CROW_NATIVE_PORT: "18100",
  CROW_NATIVE_ARGS: "--alias=qwen3.5-4b --ctx-size=32768 --n-gpu-layers=999 --flash-attn=on --jinja --presence-penalty=-0.5 --reasoning-budget=-1",
};

/** Write the args credential (`null` value omits a key; `raw` replaces the file). */
function writeArgs(creds, vars, raw = null) {
  const text = raw != null ? raw : Object.entries(vars).filter(([, v]) => v !== null && v !== undefined).map(([k, v]) => `${k}=${v}`).join("\n") + "\n";
  writeFileSync(join(creds, "args"), text);
}

function run(fx, port, { vars = GOOD, raw = null, env = {}, creds = true } = {}) {
  writeArgs(fx.creds, vars, raw);
  const e = { PATH: "/usr/bin:/bin", HOME: join(ROOT, "home"), ...(creds ? { CREDENTIALS_DIRECTORY: fx.creds } : {}), ...env };
  return spawnSync("sh", [fx.copy, ...(port == null ? [] : [port])], { env: e, encoding: "utf8" });
}

const argvOf = (stdout) => stdout.split("\n").filter((l) => l.startsWith("[")).map((l) => l.replace(/^\[|\]$/g, ""));
const envOf = (stdout) => Object.fromEntries(stdout.split("\n").filter((l) => l.startsWith("ENV:")).map((l) => { const kv = l.slice(4); const at = kv.indexOf("="); return [kv.slice(0, at), kv.slice(at + 1)]; }));

test("good input: the fixed binary, the exact argv, and a scrubbed environment (env -i)", () => {
  const fx = fixture();
  const r = run(fx, "18100", { env: { LD_LIBRARY_PATH: "/nonexistent-lib", LLAMA_API_KEY: "planted", LLAMA_ARG_HOST: "0.0.0.0" } });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(argvOf(r.stdout), [
    fx.bin,
    "--host", "127.0.0.1", "--port", "18100", "--model", `${fx.nativeRoot}/blobs/qwen3.5-4b-Q4_K_M.gguf`,
    "--alias", "qwen3.5-4b", "--ctx-size", "32768", "--n-gpu-layers", "999", "--flash-attn", "on", "--jinja",
    "--presence-penalty", "-0.5", "--reasoning-budget", "-1",
  ]);
  assert.deepEqual(envOf(r.stdout), {
    LD_LIBRARY_PATH: "unset", LLAMA_API_KEY: "unset", LLAMA_ARG_HOST: "unset", CREDENTIALS_DIRECTORY: "unset",
    HOME: "/nonexistent", PATH: "/usr/bin:/bin", MESA_SHADER_CACHE_DIR: "/var/cache/crow-native/18100",
  });
});

test("good input with an mmproj and empty ARGS; extra spaces are only separators; no trailing newline", () => {
  const fx = fixture();
  const r = run(fx, "18101", { vars: { ...GOOD, CROW_NATIVE_PORT: "18101", CROW_NATIVE_MMPROJ: "mmproj-F16.gguf", CROW_NATIVE_ARGS: "  --embedding   --pooling=last " } });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(argvOf(r.stdout), [
    fx.bin, "--host", "127.0.0.1", "--port", "18101", "--model", `${fx.nativeRoot}/blobs/qwen3.5-4b-Q4_K_M.gguf`,
    "--mmproj", `${fx.nativeRoot}/blobs/mmproj-F16.gguf`, "--embedding", "--pooling", "last",
  ]);
  const r2 = run(fx, "18100", { raw: "CROW_NATIVE_RELEASE=b10068\nCROW_NATIVE_BIN_SHAPE=top\nCROW_NATIVE_MODEL=m.gguf\nCROW_NATIVE_PORT=18100\nCROW_NATIVE_ARGS=" });
  assert.equal(r2.status, 0, r2.stderr);
  assert.deepEqual(argvOf(r2.stdout), [fx.bin, "--host", "127.0.0.1", "--port", "18100", "--model", `${fx.nativeRoot}/blobs/m.gguf`]);
});

test("CROW_NATIVE_BIN_SHAPE=nested runs <release>/llama-<release>/llama-server (the real b10068 tarball layout)", () => {
  const fx = fixture({ shapes: ["llama-server", "llama-b10068/llama-server", "llama-b9999/llama-server"], shape: "llama-b10068/llama-server" });
  const r = run(fx, "18100", { vars: { ...GOOD, CROW_NATIVE_BIN_SHAPE: "nested" } });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(argvOf(r.stdout)[0], fx.bins["llama-b10068/llama-server"]);
});

test("CROW_NATIVE_BIN_SHAPE decides the binary: build -> build/bin/llama-server, top -> llama-server, even when both exist", () => {
  const fx = fixture({ shapes: ["llama-server", "build/bin/llama-server"] });
  const build = run(fx, "18100", { vars: { ...GOOD, CROW_NATIVE_BIN_SHAPE: "build" } });
  assert.equal(build.status, 0, build.stderr);
  assert.equal(argvOf(build.stdout)[0], fx.bins["build/bin/llama-server"]);
  const top = run(fx, "18100", { vars: { ...GOOD, CROW_NATIVE_BIN_SHAPE: "top" } });
  assert.equal(top.status, 0, top.stderr);
  assert.equal(argvOf(top.stdout)[0], fx.bins["llama-server"]);
  // A build-only release with shape=build.
  const fx2 = fixture({ shape: "build/bin/llama-server" });
  const r = run(fx2, "18100", { vars: { ...GOOD, CROW_NATIVE_BIN_SHAPE: "build" } });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(argvOf(r.stdout)[0], fx2.bin);
});

const REFUSALS = [
  ["a / in the model", { CROW_NATIVE_MODEL: "../../etc/passwd" }],
  ["a / in the model (absolute)", { CROW_NATIVE_MODEL: "/etc/passwd" }],
  ["a .. in the model", { CROW_NATIVE_MODEL: "..gguf" }],
  ["a / in the release", { CROW_NATIVE_RELEASE: "b1/../../x" }],
  ["a .. release", { CROW_NATIVE_RELEASE: ".." }],
  ["an empty release", { CROW_NATIVE_RELEASE: "" }],
  ["a missing model", { CROW_NATIVE_MODEL: null }],
  ["a missing port key", { CROW_NATIVE_PORT: null }],
  ["a / in the mmproj", { CROW_NATIVE_MMPROJ: "x/y.gguf" }],
  ["an unknown flag", { CROW_NATIVE_ARGS: "--ctx-size=4096 --rpc=10.0.0.9:50052" }],
  ["--host", { CROW_NATIVE_ARGS: "--host=0.0.0.0" }],
  ["--port", { CROW_NATIVE_ARGS: "--port=9999" }],
  ["--model", { CROW_NATIVE_ARGS: "--model=x.gguf" }],
  ["--api-key", { CROW_NATIVE_ARGS: "--api-key=k" }],
  ["--path", { CROW_NATIVE_ARGS: "--path=/" }],
  ["--log-file", { CROW_NATIVE_ARGS: "--log-file=/tmp/x" }],
  ["a bare positional", { CROW_NATIVE_ARGS: "4096" }],
  ["a short flag", { CROW_NATIVE_ARGS: "-c=4096" }],
  ["a ; in a value", { CROW_NATIVE_ARGS: "--ctx-size=4096;touch" }],
  ["a $() in a value", { CROW_NATIVE_ARGS: "--alias=$(id)" }],
  ["a backtick in a value", { CROW_NATIVE_ARGS: "--alias=`id`" }],
  ["a / in a value", { CROW_NATIVE_ARGS: "--alias=a/b" }],
  ["a glob in a value", { CROW_NATIVE_ARGS: "--alias=*" }],
  ["a value flag with no value", { CROW_NATIVE_ARGS: "--ctx-size" }],
  ["a value flag with an empty value", { CROW_NATIVE_ARGS: "--ctx-size=" }],
  ["a boolean flag given a value", { CROW_NATIVE_ARGS: "--jinja=1" }],
  ["M1: a text value starting with -", { CROW_NATIVE_ARGS: "--alias=--host" }],
  ["M1: a text value of a lone -", { CROW_NATIVE_ARGS: "--pooling=-" }],
  ["M1: a numeric flag with a - value that is not a number", { CROW_NATIVE_ARGS: "--ctx-size=-x" }],
  ["M1: a numeric flag with a - value that is a double dash", { CROW_NATIVE_ARGS: "--ctx-size=--1" }],
  ["M1: a numeric flag with a malformed negative", { CROW_NATIVE_ARGS: "--temp=-1.2.3" }],
  ["a port mismatch", { CROW_NATIVE_PORT: "18101" }],
  ["a missing binary shape", { CROW_NATIVE_BIN_SHAPE: null }],
  ["an unknown binary shape", { CROW_NATIVE_BIN_SHAPE: "other" }],
  ["a path as the binary shape", { CROW_NATIVE_BIN_SHAPE: "build/bin" }],
  ["a nested dir name as the binary shape", { CROW_NATIVE_BIN_SHAPE: "llama-b9999" }],
  ["nested with a suffix", { CROW_NATIVE_BIN_SHAPE: "nested/sub" }],
  ["a non-digit port in the args", { CROW_NATIVE_PORT: "18100x" }],
];

for (const [label, change] of REFUSALS) {
  test(`refused, exit 2, nothing executed: ${label}`, () => {
    const fx = fixture();
    const r = run(fx, "18100", { vars: { ...GOOD, ...change } });
    assert.equal(r.status, 2, `stdout=${r.stdout} stderr=${r.stderr}`);
    assert.equal(r.stdout, "", "the stub never ran");
    assert.equal(r.stderr.trim().split("\n").length, 1, "exactly one stderr line");
    assert.match(r.stderr, /^crow-native-launch: refused: /);
  });
}

const FILE_REFUSALS = [
  ["an unknown key (an LD_PRELOAD line)", `${Object.entries(GOOD).map(([k, v]) => `${k}=${v}`).join("\n")}\nLD_PRELOAD=/tmp/x.so\n`],
  ["an unknown key (LLAMA_ARG_HOST)", `${Object.entries(GOOD).map(([k, v]) => `${k}=${v}`).join("\n")}\nLLAMA_ARG_HOST=0.0.0.0\n`],
  ["a duplicate key", `${Object.entries(GOOD).map(([k, v]) => `${k}=${v}`).join("\n")}\nCROW_NATIVE_MODEL=other.gguf\n`],
  ["a shell-quoted value", `CROW_NATIVE_RELEASE=b10068\nCROW_NATIVE_MODEL="m.gguf"\nCROW_NATIVE_PORT=18100\nCROW_NATIVE_ARGS=\n`],
  ["an export line", `export CROW_NATIVE_RELEASE=b10068\nCROW_NATIVE_MODEL=m.gguf\nCROW_NATIVE_PORT=18100\n`],
];
for (const [label, raw] of FILE_REFUSALS) {
  test(`refused, exit 2, nothing executed: ${label}`, () => {
    const fx = fixture();
    const r = run(fx, "18100", { raw });
    assert.equal(r.status, 2, `stdout=${r.stdout} stderr=${r.stderr}`);
    assert.equal(r.stdout, "");
    assert.equal(r.stderr.trim().split("\n").length, 1);
  });
}

test("refused: no credentials directory, or no args file in it", () => {
  const fx = fixture();
  const r = run(fx, "18100", { creds: false });
  assert.equal(r.status, 2);
  assert.equal(r.stdout, "");
  rmSync(join(fx.creds, "args"));
  const r2 = spawnSync("sh", [fx.copy, "18100"], { env: { PATH: "/usr/bin:/bin", CREDENTIALS_DIRECTORY: fx.creds }, encoding: "utf8" });
  assert.equal(r2.status, 2);
  assert.equal(r2.stdout, "");
});

test("refused: an instance argument that is not a port of the native pool, or none at all", () => {
  const fx = fixture();
  for (const port of ["18100;id", "", "18200", "018100", "8080", null]) {
    const r = run(fx, port, { vars: { ...GOOD, CROW_NATIVE_PORT: port || "" } });
    assert.equal(r.status, 2, `port ${port}`);
    assert.equal(r.stdout, "");
  }
});

test("the wrapper's flag allow-list is exactly the gateway's (native-unit.js)", () => {
  const text = readFileSync(SCRIPT, "utf8");
  const caseLabels = (marker) => {
    const line = text.split("\n").find((l) => l.includes(marker));
    assert.ok(line, `wrapper line with ${marker}`);
    return line.replace(/\).*$/, "").trim().split("|").map((s) => s.trim()).sort();
  };
  assert.deepEqual(caseLabels("# value-flags-num"), [...NATIVE_NUMERIC_FLAGS].sort());
  assert.deepEqual(caseLabels("# value-flags-text"), [...NATIVE_TEXT_FLAGS].sort());
  assert.deepEqual(caseLabels("# bool-flags"), [...NATIVE_BOOL_FLAGS].sort());
});

test("the wrapper never evals, never sources, never reads the environment for its request, and execs under env -i", () => {
  const text = readFileSync(SCRIPT, "utf8").split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");
  assert.doesNotMatch(text, /\beval\b/);
  assert.doesNotMatch(text, /^\s*\.\s/m, "no sourcing");
  assert.doesNotMatch(text, /\bsource\b/);
  assert.doesNotMatch(text, /\$\{?CROW_NATIVE_/, "the five keys come from the args file, never the environment");
  assert.doesNotMatch(text, /for \w+ in \$/, "no word-splitting for-loop over a variable");
  assert.match(text, /^set -eu$/m);
  assert.match(text, /exec \/usr\/bin\/env -i PATH=\/usr\/bin:\/bin HOME=\/nonexistent /);
});
