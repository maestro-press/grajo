/**
 * The jailed runner's script scanner (#57 build step 2, spec §9.2, Kevin's Q4:
 * a flagged script does not run, and the owner sees it).
 *
 * The scanner is NOT the boundary (the jail is); it exists so the owner sees
 * intent. Every rule in the frozen table fires on a script that uses it, a
 * clean script raises nothing, and an excerpt is capped with control characters
 * stripped (a flagged script is shown back to the operator).
 *
 * Pure text in, findings out: nothing here starts a process or touches the host.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { scanScript, SCANNER_RULES, EXCERPT_MAX } from "../scripts/jailed-runner/scanner.mjs";

/** One script per rule id: the rule must fire on it. */
const CASES = {
  "process-subprocess": "import subprocess\nsubprocess.run(['ls'])\n",
  "process-os-system": "import os\nos.system('ls -la')\n",
  "process-os-exec": "import os\nos.execv('/bin/sh', ['sh'])\n",
  "process-os-spawn": "import os\nos.spawnl(os.P_WAIT, '/bin/sh')\n",
  "process-os-fork": "import os\npid = os.fork()\n",
  "process-pty": "import pty\n",
  "process-ctypes": "import ctypes\n",
  "process-cffi": "from cffi import FFI\n",
  "net-socket": "import socket\n",
  "net-urllib": "import urllib.request\n",
  "net-http-client": "import http.client\n",
  "net-requests": "import requests\n",
  "net-asyncio-streams": "import asyncio\nasyncio.open_connection('127.0.0.1', 9876)\n",
  "code-exec": "text = 'x'\nexec(text)\n",
  "code-importlib": "import importlib\nname = 'bpy'\nimportlib.import_module(name)\n",
  "code-dunder-import": "m = __import__('os')\n",
  "blender-read-userpref": "import bpy\nbpy.ops.wm.read_userpref()\n",
  "blender-register-addon": "import bpy\nbpy.utils.register_class(Thing)\n",
  "blender-addon-utils": "import addon_utils\n",
  "blender-app-handlers": "import bpy\nbpy.app.handlers.render_post.append(fn)\n",
  "path-absolute": "path = '/etc/shadow'\n",
  "path-traversal": "path = '../outside.txt'\n",
};

const ids = (text) => scanScript(text, "blender").map((f) => f.rule);

test("the frozen rule table is data: every rule has an id, a kind and a why", () => {
  assert.ok(SCANNER_RULES.length >= 22, `expected the spec's full rule list, got ${SCANNER_RULES.length}`);
  const seen = new Set();
  for (const r of SCANNER_RULES) {
    assert.equal(typeof r.id, "string");
    assert.ok(r.id.length > 0);
    assert.ok(!seen.has(r.id), `duplicate rule id ${r.id}`);
    seen.add(r.id);
    assert.ok(["regex", "call-arg", "literal"].includes(r.kind), `${r.id} has kind ${r.kind}`);
    assert.equal(typeof r.why, "string");
    assert.ok(r.why.length > 10, `${r.id} needs a plain-English reason`);
    if (r.kind !== "literal") assert.equal(typeof r.pattern, "string", `${r.id} needs a pattern`);
  }
  assert.ok(Object.isFrozen(SCANNER_RULES), "the rule list is frozen");
  for (const r of SCANNER_RULES) assert.ok(Object.isFrozen(r), `${r.id} is frozen`);
});

test("every rule fires on a script that uses it, and every rule is covered by a case", () => {
  for (const r of SCANNER_RULES) {
    assert.ok(Object.hasOwn(CASES, r.id), `no test case for rule ${r.id}`);
  }
  for (const [rule, text] of Object.entries(CASES)) {
    const fired = ids(text);
    assert.ok(fired.includes(rule), `rule ${rule} must fire on ${JSON.stringify(text)}; fired: ${JSON.stringify(fired)}`);
  }
});

test("a finding names the rule, the line number and a stripped, capped excerpt", () => {
  const text = ["# a comment", "import os", "os.system('boom')"].join("\n");
  const findings = scanScript(text, "blender");
  const hit = findings.find((f) => f.rule === "process-os-system");
  assert.ok(hit, `expected process-os-system in ${JSON.stringify(findings)}`);
  assert.equal(hit.line, 3);
  assert.equal(hit.excerpt, "os.system('boom')");
  assert.deepEqual(Object.keys(hit).sort(), ["excerpt", "line", "rule"]);
});

test("an excerpt is capped and carries no control characters", () => {
  const long = "x".repeat(4000);
  const findings = scanScript(`socket.${long}\n`, "blender");
  assert.equal(findings.length, 1);
  assert.ok(findings[0].excerpt.length <= EXCERPT_MAX, `excerpt was ${findings[0].excerpt.length} chars`);
  const escaped = scanScript("socket = 1  # \u001b[31mred\u0007\n", "blender");
  assert.equal(escaped.length, 1);
  assert.ok(!/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/.test(escaped[0].excerpt), `control chars survived: ${JSON.stringify(escaped[0].excerpt)}`);
});

test("a clean Blender scene script has no findings", () => {
  const clean = [
    "import bpy",
    "import math",
    "",
    "scene = bpy.context.scene",
    "bpy.ops.mesh.primitive_cube_add(size=2.0)",
    "cube = bpy.context.active_object",
    "cube.name = 'JailedCube'",
    "cube.rotation_euler = (0.0, 0.0, math.radians(25))",
    "print('built', cube.name)",
    "",
  ].join("\n");
  assert.deepEqual(scanScript(clean, "blender"), []);
});

test("exec/eval/compile of a LITERAL is not a finding, of computed text it is", () => {
  assert.deepEqual(scanScript("eval('1 + 1')\n", "blender"), []);
  assert.deepEqual(scanScript('exec("import bpy")\n', "blender"), []);
  assert.deepEqual(scanScript("compile('x = 1', '<s>', 'exec')\n", "blender"), []);
  assert.deepEqual(scanScript("exec(code)\n", "blender").map((f) => f.rule), ["code-exec"]);
  assert.deepEqual(scanScript("eval(text + 'x')\n", "blender").map((f) => f.rule), ["code-exec"]);
  assert.deepEqual(scanScript("importlib.import_module('bpy')\n", "blender"), []);
  assert.deepEqual(scanScript("importlib.import_module(name)\n", "blender").map((f) => f.rule), ["code-importlib"]);
});

test("the same rule twice on different lines is one finding per line", () => {
  const findings = scanScript("import socket\nx = 1\ny = socket\n", "blender");
  assert.deepEqual(findings.map((f) => [f.rule, f.line]), [["net-socket", 1], ["net-socket", 3]]);
});

test("the scan is the same for every profile, and a non-string is an empty script", () => {
  const text = "import socket\n";
  assert.deepEqual(scanScript(text, "cad-python"), scanScript(text, "blender"));
  assert.deepEqual(scanScript(undefined, "blender"), []);
  assert.deepEqual(scanScript(null, "cad-python"), []);
});