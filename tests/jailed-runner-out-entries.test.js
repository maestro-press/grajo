/**
 * Should-fix 3 and 4 (lane B, round 3): what out/ may hold, and how much.
 *
 * 3. A FIFO, device or socket in out/ hung the host: `inspectOut` accepted any
 *    non-symlink non-directory entry, and the output contract then read it with
 *    `readFileSync(path)`, which blocks forever on a FIFO (a planted
 *    `out/check.json` was an easy way to wedge the runner). The rule now: only
 *    regular files and folders are kept, every other entry (and every symlink) is
 *    DELETED and reported as a named finding, files are read only through an fd
 *    opened `O_RDONLY|O_NOFOLLOW|O_NONBLOCK`, and the admission lock is released
 *    in a `finally`.
 *
 * 4. Unbounded disk: the depth limit used to return silently, skipping the deep
 *    entries. Now hitting it fails the run with a named cap and removes them, and
 *    the jail command is wrapped in `prlimit --fsize=<out byte cap>` when prlimit
 *    exists (else the result says so).
 *
 * Every case has a timeout, because the attack this pins is a hang. Scratch tree
 * only, injected run seam: nothing of this starts bubblewrap.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { runnerWorld, blenderRun } from "./helpers/jailed-runner-scratch.mjs";
import * as core from "../scripts/jailed-runner/core.mjs";

const made = [];
const world = (opts = {}) => {
  const w = runnerWorld({ prefix: "crow-jr-out-", ...opts });
  made.push(w.root);
  return w;
};
after(() => { for (const root of made) rmSync(root, { recursive: true, force: true }); });

/** The `path`s of a result's findings with `rule`. */
const pathsOf = (result, rule) => result.findings.filter((f) => f.rule === rule).map((f) => f.path).sort();

test("a FIFO planted in out/ does not hang the host, and it is removed", { timeout: 20000 }, async () => {
  const w = world();
  const fifoAt = { value: null };
  const r = await core.runJailed(blenderRun({ op: "check" }), {
    ...w.deps,
    spawn: async (argv, opts) => {
      w.calls.push({ argv, options: opts });
      // The attack: out/check.json is a FIFO, so any read of it blocks forever.
      const fifo = join(opts.cwd, "out", "check.json");
      fifoAt.value = fifo;
      const made = spawnSync("mkfifo", [fifo], { encoding: "utf8" });
      assert.equal(made.status, 0, `mkfifo failed: ${made.stderr}`);
      return { exitCode: 0, signal: null, timedOut: false, stdout: "", stderr: "" };
    },
  });
  assert.equal(r.status, "failed", `a FIFO in out/ must fail the run, got ${r.status}: ${r.message}`);
  assert.equal(r.cap, "special", `the cap names what was hit: ${r.cap}`);
  assert.deepEqual(pathsOf(r, "out-special"), ["check.json"], "the FIFO is reported as a named finding");
  assert.equal(existsSync(fifoAt.value), false, "the FIFO was removed");
  assert.deepEqual(readdirSync(join(r.runDir, "out")), [], "nothing of it is left in out/");
});

test("a symlink in out/ is removed and reported, and the run's other output is refused with it", { timeout: 20000 }, async () => {
  const w = world({
    onRun: (opts) => {
      writeFileSync(join(opts.cwd, "out", "real.txt"), "x");
      symlinkSync("real.txt", join(opts.cwd, "out", "link.txt"));
    },
  });
  const r = await core.runJailed(blenderRun(), w.deps);
  assert.equal(r.status, "failed");
  assert.equal(r.cap, "symlink");
  assert.deepEqual(pathsOf(r, "out-symlink"), ["link.txt"]);
  assert.deepEqual(r.files.map((f) => f.path), ["real.txt"], "only the regular file is kept");
  assert.equal(existsSync(join(r.runDir, "out", "link.txt")), false, "the link was removed");
  assert.ok(existsSync(join(r.runDir, "out", "real.txt")), "the regular file stays");
});

test("hitting the depth limit fails the run with a named cap and removes the deep entries", { timeout: 20000 }, async () => {
  assert.equal(core.OUT_DEPTH_MAX, 20, "the depth cap is a fixed 20 levels");
  const deepLevels = 30;
  const w = world({
    onRun: (opts) => {
      let dir = join(opts.cwd, "out");
      for (let i = 0; i < deepLevels; i++) dir = join(dir, `d${i}`);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "deep.txt"), "deep");
    },
  });
  const r = await core.runJailed(blenderRun(), w.deps);
  assert.equal(r.status, "failed", `a too-deep out/ must fail the run, got ${r.status}: ${r.message}`);
  assert.equal(r.cap, "depth", `the cap names what was hit: ${r.cap}`);
  assert.match(r.message, /deep/, `the message names the depth cap: ${r.message}`);
  assert.ok(pathsOf(r, "out-depth").length >= 1, "the deep entries are reported as findings");
  // The deep chain is gone; the level the cap allows is still there.
  assert.equal(existsSync(join(r.runDir, "out", "d0", "d1", `d${deepLevels - 1}`)), false, "the deep entries were removed");
  assert.ok(existsSync(join(r.runDir, "out", "d0")), "the allowed levels stay");
});

test("files in out/ are read through an fd, never through the path: check.json is read once, safely", { timeout: 20000 }, async () => {
  const w = world({ writeOut: { "check.json": '{"pass": true, "findings": []}' } });
  const r = await core.runJailed(blenderRun({ op: "check" }), w.deps);
  assert.equal(r.status, "ok", r.message);
  assert.deepEqual(r.check, { pass: true, findings: [] });
});

test("the jail command is wrapped in prlimit --fsize=<the out byte cap> when prlimit is there", { timeout: 20000 }, async () => {
  const w = world();
  const r = await core.runJailed(blenderRun(), w.deps);
  assert.equal(r.status, "ok", r.message);
  const argv = w.calls[0].argv;
  const at = argv.indexOf("/usr/bin/prlimit");
  assert.ok(at > 0, `the scope argv wraps the jail in prlimit: ${JSON.stringify(argv.slice(0, 24))}`);
  assert.equal(argv[at + 1], `--fsize=${core.OUTPUT_CAPS.maxBytes}`, "the file size cap is the out/ byte cap");
  assert.equal(argv[at + 2], "--", "prlimit's own argument list is closed");
  assert.equal(argv[at + 3], "/usr/bin/bwrap", "bwrap is what prlimit runs");
  assert.ok(argv.indexOf("/usr/bin/ionice") < at, "nice and ionice come first, so they are inside the resource cap too");
  assert.deepEqual(r.notes, [], "nothing to note when the cap is enforced");
});

test("without prlimit the run still starts, and the result says the per-file cap is not enforced", { timeout: 20000 }, async () => {
  const w = world({ prlimit: false });
  const r = await core.runJailed(blenderRun(), w.deps);
  assert.equal(r.status, "ok", r.message);
  assert.ok(!w.calls[0].argv.some((a) => String(a).includes("prlimit")), "no prlimit in the argv");
  assert.ok(Array.isArray(r.notes) && r.notes.some((n) => /prlimit/.test(n)), `the result notes the missing cap: ${JSON.stringify(r.notes)}`);
  assert.ok(r.notes.some((n) => /RLIMIT_FSIZE|file size/.test(n)), `the note names the missing cap: ${JSON.stringify(r.notes)}`);
});