/**
 * Ramble anatomy — the licence boundary around `pose/`.
 *
 * Every file in `scripts/ramble-anatomy/pose/` is GPL-3.0-or-later, because the
 * folder's main script runs inside Blender (`bpy`) and the helper modules are
 * GPL so that script may import them. The boundary is one rule: no code outside
 * `pose/` imports or copies anything from it. Code runs a pose script only as a
 * SEPARATE PROCESS, passing data by files or argv — so a spawn argument that
 * names a `.py` file is fine, and only an import, a `require`, or a `sys.path`
 * entry into `pose/` is a crossing.
 *
 * The checker is a pure function over source text, so the last test can plant a
 * crossing and watch it be flagged. Nothing here reads outside the repository.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..");
const ANATOMY_DIR = join(REPO, "scripts", "ramble-anatomy");
const POSE_DIR = join(ANATOMY_DIR, "pose");

/** The line every file under `pose/` starts with. */
export const SPDX_GPL = "# SPDX-License-Identifier: GPL-3.0-or-later";

/** The python modules that live in `pose/`: only `pose/` may import these. */
export const POSE_MODULES = ["bpy_pose", "bp3d", "landmarks", "attach", "spine"];

/** The source kinds the boundary covers, on both sides of it. */
const SOURCE_EXTENSIONS = [".js", ".mjs", ".cjs", ".py"];

/** A scan never descends into a dependency or a dot directory. */
const isSkippedDir = (name) => name.startsWith(".") || name === "node_modules";

/** A comment line cannot import anything, so the checker reads past it. */
const COMMENT_PREFIXES = ["#", "//", "/*", "*", "<!--"];

const toPosix = (path) => path.split(sep).join("/");

/**
 * Every source file under `dir`, recursively, as `{ path, rel }` where `rel` is
 * relative to the repository and always uses forward slashes.
 */
function sourceFiles(dir) {
  const out = [];
  const walk = (current) => {
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) {
        if (!isSkippedDir(entry.name)) walk(path);
        continue;
      }
      if (!entry.isFile()) continue;
      if (!SOURCE_EXTENSIONS.some((extension) => entry.name.endsWith(extension))) continue;
      out.push({ path, rel: toPosix(relative(REPO, path)) });
    }
  };
  walk(dir);
  return out.sort((left, right) => (left.rel < right.rel ? -1 : left.rel > right.rel ? 1 : 0));
}

const isPosePath = (specifier) => {
  const text = toPosix(String(specifier));
  return text.includes("ramble-anatomy/pose/") || text.endsWith("ramble-anatomy/pose");
};

/** A `sys.path` line that points at `pose/`: the module directory, not a script file. */
const mentionsPoseOnSysPath = (line) => {
  if (!/\bsys\.path\b/.test(line)) return false;
  return /(^|[^A-Za-z0-9_])pose([^A-Za-z0-9_]|$)/.test(line);
};

/**
 * Why one source text crosses the boundary, one line each; an empty list means
 * the text stays on its own side. `file` only labels the findings. A comment
 * line is never a crossing: it cannot import anything.
 */
export function boundaryViolations(text, file = "") {
  const problems = [];
  const lines = String(text === undefined || text === null ? "" : text).split("\n");
  for (const [index, line] of lines.entries()) {
    const at = (file === "" ? "line " : file + ":") + (index + 1);
    const trimmed = line.trim();
    if (trimmed === "" || COMMENT_PREFIXES.some((prefix) => trimmed.startsWith(prefix))) continue;

    /* Python: `import spine`, `from attach import anchor_weights`. */
    const pythonImport = /^(?:import|from)\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(trimmed);
    if (pythonImport && POSE_MODULES.includes(pythonImport[1])) {
      problems.push(at + ": imports the pose module " + pythonImport[1]);
      continue;
    }

    /* Python: putting the pose directory on the module path. */
    if (mentionsPoseOnSysPath(trimmed)) {
      problems.push(at + ": puts pose/ on the module path");
      continue;
    }

    /* JavaScript: a require/import whose specifier is a path into pose/. A path
     * that is only handed to a process as argv is not an import. */
    const imports = /^\s*(?:import\b|export\b)|\brequire\s*\(|\bimport\s*\(|\bfrom\s*["'`]/.test(line);
    if (!imports) continue;
    for (const match of line.matchAll(/["'`]([^"'`]+)["'`]/g)) {
      if (isPosePath(match[1])) problems.push(at + ": imports from " + match[1]);
    }
  }
  return problems;
}

/**
 * Every crossing in the repository's own sources outside `pose/`. This file is
 * left out of the scan: it holds the verbatim samples the checker must flag, so
 * it cannot be part of a clean sweep.
 */
const SELF = toPosix(relative(REPO, fileURLToPath(import.meta.url)));

function repositoryViolations() {
  const files = [...sourceFiles(ANATOMY_DIR), ...sourceFiles(join(REPO, "tests"))]
    .filter((entry) => entry.rel !== SELF)
    .filter((entry) => !toPosix(entry.rel).startsWith("scripts/ramble-anatomy/pose/"));
  const problems = [];
  for (const entry of files) problems.push(...boundaryViolations(readFileSync(entry.path, "utf8"), entry.rel));
  return { files: files.map((entry) => entry.rel), problems };
}

/** Every `.py` file under `pose/`, recursively, as `{ path, rel }`. */
function posePythonFiles() {
  return sourceFiles(POSE_DIR)
    .filter((entry) => entry.rel.endsWith(".py"))
    .map((entry) => ({ path: entry.path, rel: toPosix(relative(POSE_DIR, entry.path)) }));
}

const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** True when `text` names `name` as a whole word (so `attach.py` is not `drive_attach.py`). */
const namesWord = (text, name) =>
  new RegExp("(^|[^A-Za-z0-9_.-])" + escapeRegex(name) + "($|[^A-Za-z0-9_-])").test(text);

/* ── the checker itself ───────────────────────────────────────────────────── */

/**
 * The verbatim crossings the checker must flag. The sweep over the repository
 * leaves this file out (it would flag its own samples); the test after the next
 * one proves those samples are the only thing in it that is flagged.
 */
const PLANTED = [
  ["import spine", "a python import"],
  ["from attach import anchor_weights", "a python from-import"],
  ["import bpy_pose as pose", "an aliased python import"],
  ['sys.path.insert(0, os.path.join(HERE, "pose"))', "a sys.path entry"],
  ['sys.path.insert(0, "scripts/ramble-anatomy/pose")', "a sys.path entry"],
  ['import { attach } from "../scripts/ramble-anatomy/pose/attach.mjs";', "an ES import"],
  ['const spine = require("../scripts/ramble-anatomy/pose/spine.js");', "a CommonJS require"],
  ['const spine = await import("../scripts/ramble-anatomy/pose/spine.mjs");', "a dynamic import"],
];

test("the checker flags a planted crossing and allows a spawned script path", () => {
  for (const [text, what] of PLANTED) {
    assert.ok(boundaryViolations(text).length > 0, "the checker flags " + what + ": " + text);
  }

  const allowed = [
    'const DRIVER_PATH = join(POSE_DIR, "tests", "drive_attach.py");',
    'execFileSync("python3", ["-I", DRIVER_PATH, scenario], { encoding: "utf8" });',
    'assert.ok(steps[0].argv[2].endsWith(join("scripts", "ramble-anatomy", "pose", "landmarks.py")));',
    'import { buildPoseInput } from "../scripts/ramble-anatomy/lib/pose-input.mjs";',
    'import { buildLayeredSvg } from "../scripts/ramble-anatomy/lib/svg-writer.mjs";',
  ];
  for (const text of allowed) {
    assert.deepEqual(boundaryViolations(text), [], "a spawned or unrelated path is fine: " + text);
  }
});

test("this file's own text crosses the boundary only in its planted samples", () => {
  const text = readFileSync(join(REPO, SELF), "utf8");
  const sampleLines = new Set();
  for (const [index, line] of text.split("\n").entries()) {
    if (PLANTED.some(([sample]) => line.includes(sample))) sampleLines.add(index + 1);
  }
  const findings = boundaryViolations(text, SELF);
  assert.ok(findings.length > 0, "the samples really are in this file's text");
  const elsewhere = findings.filter((finding) =>
    !sampleLines.has(Number(finding.slice(SELF.length + 1).split(":")[0])));
  assert.deepEqual(elsewhere, [], "nothing but the samples is flagged in here");
});

/* ── the repository ───────────────────────────────────────────────────────── */

test("no source outside pose/ imports from it, or puts it on the module path", () => {
  const { files, problems } = repositoryViolations();
  assert.ok(files.length > 100, "the scan really covers the repository's sources, saw " + files.length + " files");
  assert.ok(files.includes("scripts/ramble-anatomy/render-sample.mjs"), "the Node half is scanned");
  assert.ok(files.includes("tests/ramble-anatomy-attach.test.js"), "the tests are scanned");
  assert.ok(!files.includes(SELF), "only the checker's own planted samples are left out");
  assert.ok(!files.some((rel) => rel.startsWith("scripts/ramble-anatomy/pose/")), "pose/ is the boundary, not its subject");
  assert.deepEqual(problems, [], problems.join("\n  "));
});

test("every .py file under pose/ starts with the SPDX GPL header", () => {
  const files = posePythonFiles();
  assert.ok(files.length >= 11, "the pose folder carries its modules and the drivers, saw " + files.length);
  for (const name of ["attach.py", "bp3d.py", "bpy_pose.py", "landmarks.py", "spine.py"]) {
    assert.ok(files.some((entry) => entry.rel === name), name + " is one of them");
  }
  for (const entry of files) {
    const first = readFileSync(entry.path, "utf8").split("\n")[0].trim();
    assert.equal(first, SPDX_GPL, entry.rel + " starts with " + SPDX_GPL);
  }
});

test("pose/NOTICE.md names every .py file in pose/, recursively", () => {
  const notice = readFileSync(join(POSE_DIR, "NOTICE.md"), "utf8");
  assert.match(notice, /GPL-3\.0-or-later/, "the notice states the licence");
  assert.match(notice, /separate process/i, "and the boundary: pose scripts run as a separate process");
  const missing = posePythonFiles().filter((entry) => !namesWord(notice, entry.rel));
  assert.deepEqual(missing.map((entry) => entry.rel), [],
    "every GPL file is listed: missing " + missing.map((entry) => entry.rel).join(", "));
});