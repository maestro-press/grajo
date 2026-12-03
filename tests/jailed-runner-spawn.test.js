/**
 * The jail's REAL spawn seam (#57 build step 2, round 1 fix).
 *
 * Every other unit test injects `deps.spawn`, and that is exactly how a
 * ReferenceError inside the real `spawnCommand` survived a green suite: its
 * default argument (`graceMs = JAIL.runtimeGraceMs`) was never evaluated, so
 * every real run was refused as `startFailed`. These cases call the real seam on
 * a command that exists inside any jail (this Node binary, and /bin/sh when the
 * host has one), and they would have been red on the broken code.
 *
 * A run is a promise here, never a background job: each case awaits its own
 * command, so nothing outlives the test.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";

import { spawnCommand } from "../scripts/jailed-runner/core.mjs";

const NODE = process.execPath;

test("the real spawn seam starts a command, captures stdout and stderr, and reports its exit", async () => {
  const r = await spawnCommand(
    [NODE, "-e", "process.stdout.write('hi there\\n'); process.stderr.write('warn\\n')"],
    { timeoutMs: 30000 },
  );
  assert.equal(r.startError, undefined, `the seam could not start a command: ${r.startError && r.startError.message}`);
  assert.equal(r.timedOut, false);
  assert.equal(r.signal, null);
  assert.equal(r.exitCode, 0);
  assert.equal(r.stdout, "hi there\n");
  assert.equal(r.stderr, "warn\n");
});

test("the real spawn seam reports a non-zero exit instead of throwing", async () => {
  const r = await spawnCommand([NODE, "-e", "process.exit(3)"], { timeoutMs: 30000 });
  assert.equal(r.exitCode, 3);
  assert.equal(r.timedOut, false);
  assert.equal(r.startError, undefined);
});

test("the real spawn seam enforces its wall cap and kills the tree", async () => {
  const started = Date.now();
  const r = await spawnCommand([NODE, "-e", "setTimeout(() => {}, 60000)"], { timeoutMs: 250, graceMs: 250 });
  const elapsed = Date.now() - started;
  assert.equal(r.timedOut, true, "a run past the cap is reported as timed out");
  assert.equal(r.exitCode, null);
  assert.ok(r.signal === "SIGTERM" || r.signal === "SIGKILL", `the tree was killed with ${r.signal}`);
  assert.ok(elapsed < 30000, `the cap fired only after ${elapsed}ms`);
});

test("the real spawn seam caps what it keeps", async () => {
  const r = await spawnCommand([NODE, "-e", "process.stdout.write('x'.repeat(5000))"], { timeoutMs: 30000, cap: 100 });
  assert.equal(r.stdout.length, 100, "the capture stops at the cap");
});

test("/bin/sh runs through the same seam, so it is not tied to this Node binary", { skip: existsSync("/bin/sh") ? false : "no /bin/sh on this host" }, async () => {
  const r = await spawnCommand(["/bin/sh", "-c", "echo hi"], { timeoutMs: 30000 });
  assert.equal(r.stdout.trim(), "hi");
  assert.equal(r.exitCode, 0);
  assert.equal(r.timedOut, false);
});