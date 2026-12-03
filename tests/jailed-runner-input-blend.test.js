/**
 * Blocking 2 (lane B, round 3): the input .blend was a TOCTOU and an arbitrary
 * read.
 *
 * The old rule was `statSync(path).isFile()`, which follows a link, and bwrap then
 * re-resolved the spelled path at bind time. So `out/scene.blend -> ~/crow/.env`
 * passed the check, was bound read-only into the jail, and the run could read it.
 *
 * The rule pinned here:
 *   - an input must be a path UNDER the run base (`<earlier-run-id>/out/<name>`, or
 *     an absolute path under the base), and every component from the base down is
 *     lstat'ed: a symlink anywhere is refused;
 *   - it is reached by DESCENDING from the run base by directory fds (never a
 *     final open by path), opened at the end `O_RDONLY|O_NOFOLLOW|O_NONBLOCK`,
 *     `fstat`ed as a regular file and held to `INPUT_BLEND_MAX_BYTES`;
 *   - an input whose earlier run is still LIVE (its run dir carries a `.live`
 *     marker holding a living pid) is refused;
 *   - the BYTES are COPIED into the new run dir as `input.blend` (created
 *     `wx`/`O_NOFOLLOW`), and only that copy is bound and opened. A caller-spelled
 *     path is never bound.
 *
 * Scratch tree only, injected run seam: nothing is started.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { runnerWorld, blenderRun } from "./helpers/jailed-runner-scratch.mjs";
import * as core from "../scripts/jailed-runner/core.mjs";

const made = [];
const world = (opts = {}) => {
  const w = runnerWorld({ prefix: "crow-jr-blend-", ...opts });
  made.push(w.root);
  return w;
};
after(() => { for (const root of made) rmSync(root, { recursive: true, force: true }); });

const BLEND = Buffer.from("BLENDER-v300-scene-bytes\n");

/** An earlier run in this world, with `name` left in its out/ as if the run wrote it. */
async function earlierRun(w, id, name, content) {
  const r = await core.runJailed(blenderRun({ runId: id }), w.deps);
  assert.equal(r.status, "ok", r.message);
  const p = join(w.base, id, "out", name);
  writeFileSync(p, content);
  return p;
}

/** The `--ro-bind SOURCE DEST` pairs of one spawn call. */
function roBinds(argv) {
  const out = [];
  for (let i = 0; i < argv.length - 2; i++) if (argv[i] === "--ro-bind") out.push({ source: argv[i + 1], dest: argv[i + 2] });
  return out;
}

test("a normal earlier output is copied into the new run dir, and only the copy is bound", async () => {
  const w = world();
  const original = await earlierRun(w, "run-1", "scene.blend", BLEND);
  const r = await core.runJailed(blenderRun({ runId: "run-2", inputBlend: "run-1/out/scene.blend" }), w.deps);
  assert.equal(r.status, "ok", r.message);
  const copy = join(w.base, "run-2", "input.blend");
  assert.deepEqual(readFileSync(copy), BLEND, "the input's bytes are copied into the run dir");
  assert.equal(statSync(copy).mode & 0o077, 0, "the copy is 0600");
  const argv = w.calls[w.calls.length - 1].argv;
  assert.ok(roBinds(argv).some((b) => b.source === copy && b.dest === copy), `the copy is bound read-only: ${JSON.stringify(roBinds(argv))}`);
  assert.ok(!roBinds(argv).some((b) => b.source === original), "the caller-spelled path is never bound");
  // Blender opens the copy, at the path inside the jail.
  const command = argv.slice(argv.lastIndexOf("--") + 1);
  assert.ok(command.includes(copy), `the interpreter opens the copy: ${JSON.stringify(command)}`);
  assert.ok(!command.includes(original), "the interpreter is never handed the caller's spelling");
  // The absolute spelling of the same file is accepted too.
  const w2 = world();
  const abs = await earlierRun(w2, "run-1", "scene.blend", BLEND);
  const second = await core.runJailed(blenderRun({ runId: "run-2", inputBlend: abs }), w2.deps);
  assert.equal(second.status, "ok", second.message);
  assert.deepEqual(readFileSync(join(w2.base, "run-2", "input.blend")), BLEND);
  const absArgv = w2.calls[w2.calls.length - 1].argv;
  assert.ok(roBinds(absArgv).some((b) => b.source === join(w2.base, "run-2", "input.blend")), "the absolute spelling is copied too, and the copy is what is bound");
});

test("a symlinked .blend is refused, and the link target is never copied or bound", async () => {
  const w = world();
  const secret = join(w.root, "secret.env");
  writeFileSync(secret, "TOKEN=not-for-a-run\n");
  await earlierRun(w, "run-1", "still.png", "x");
  symlinkSync(secret, join(w.base, "run-1", "out", "scene.blend"));
  const r = await core.runJailed(blenderRun({ runId: "run-2", inputBlend: "run-1/out/scene.blend" }), w.deps);
  assert.equal(r.status, "refused", `a symlinked input must be refused, got ${r.status}`);
  assert.match(r.message, /link/, `the refusal names the link: ${r.message}`);
  assert.equal(w.calls.length, 1, "only the earlier run was started");
  for (const call of w.calls) assert.ok(!call.argv.some((a) => String(a).includes(secret)), "the link target never reached an argv");
});

test("a .blend outside the run base is refused", async () => {
  const w = world();
  const outside = join(w.root, "outside.blend");
  writeFileSync(outside, BLEND);
  const inputs = [outside, "../outside.blend", "../../etc/passwd.blend"];
  for (let i = 0; i < inputs.length; i++) {
    const inputBlend = inputs[i];
    const r = await core.runJailed(blenderRun({ runId: `outside-${i}`, inputBlend }), w.deps);
    assert.equal(r.status, "refused", `${inputBlend} must be refused, got ${r.status}`);
    assert.match(r.message, /run base/, `${inputBlend}: ${r.message}`);
  }
  assert.equal(w.calls.length, 0);
});

test("a symlink in a middle component of the input's path is refused", async () => {
  const w = world();
  const earlier = await earlierRun(w, "run-1", "scene.blend", BLEND);
  // out/out -> the real out folder: the file is a real file, reached through a link.
  const realOut = join(w.base, "run-1", "out");
  symlinkSync(realOut, join(realOut, "elsewhere"));
  const viaLink = await core.runJailed(blenderRun({ runId: "run-2", inputBlend: "run-1/out/elsewhere/scene.blend" }), w.deps);
  assert.equal(viaLink.status, "refused", `a path through a link must be refused, got ${viaLink.status}`);
  assert.match(viaLink.message, /link/);
  // A linked run id is refused the same way.
  symlinkSync(join(w.base, "run-1"), join(w.base, "run-9"));
  const viaRunLink = await core.runJailed(blenderRun({ runId: "run-3", inputBlend: "run-9/out/scene.blend" }), w.deps);
  assert.equal(viaRunLink.status, "refused");
  assert.match(viaRunLink.message, /link/);
  // The descent is by directory fd with O_NOFOLLOW: the base itself cannot be
  // swapped for a link under it either.
  const baseLink = join(w.root, "base-link");
  symlinkSync(w.base, baseLink);
  const viaBase = await core.runJailed(blenderRun({ runId: "run-4", inputBlend: join(baseLink, "run-1", "out", "scene.blend") }), w.deps);
  assert.equal(viaBase.status, "refused", "a path that is not under the resolved run base is refused");
  assert.ok(statSync(earlier).isFile(), "the real file is untouched");
});

test("a FIFO at the input path does not hang the runner, and it is refused", { timeout: 20000 }, async () => {
  const w = world();
  await earlierRun(w, "run-1", "still.png", "x");
  const fifo = join(w.base, "run-1", "out", "scene.blend");
  const made = spawnSync("mkfifo", [fifo], { encoding: "utf8" });
  assert.equal(made.status, 0, `mkfifo failed: ${made.stderr}`);
  const r = await core.runJailed(blenderRun({ runId: "run-2", inputBlend: "run-1/out/scene.blend" }), w.deps);
  assert.equal(r.status, "refused", `a FIFO input must be refused, got ${r.status}: ${r.message}`);
  assert.match(r.message, /regular file/, `the refusal names what an input must be: ${r.message}`);
  assert.equal(w.calls.length, 1, "only the earlier run was started");
  assert.equal(existsSync(join(w.base, "run-2", "input.blend")), false, "nothing was copied");
});

test("an input whose earlier run is still LIVE is refused", { timeout: 20000 }, async () => {
  const w = world();
  await earlierRun(w, "run-1", "scene.blend", BLEND);
  // The earlier run is still going: its run dir carries the `.live` marker, and
  // the pid it names is alive on this host.
  writeFileSync(join(w.base, "run-1", ".live"), JSON.stringify({ pid: 4321, at: 1000 }), { mode: 0o600 });
  const live = await core.runJailed(
    blenderRun({ runId: "run-2", inputBlend: "run-1/out/scene.blend" }),
    { ...w.deps, pidAlive: (pid) => pid === 4321 },
  );
  assert.equal(live.status, "refused", `an input from a live run must be refused, got ${live.status}: ${live.message}`);
  assert.match(live.message, /still running/, `the refusal names the live run: ${live.message}`);
  assert.equal(w.calls.length, 1, "nothing of the refused run was started");
  assert.equal(existsSync(join(w.base, "run-2", "input.blend")), false, "nothing was copied");
  // A marker left behind by a run that is GONE is not a live run.
  const gone = await core.runJailed(
    blenderRun({ runId: "run-3", inputBlend: "run-1/out/scene.blend" }),
    { ...w.deps, pidAlive: () => false },
  );
  assert.equal(gone.status, "ok", gone.message);
  assert.deepEqual(readFileSync(join(w.base, "run-3", "input.blend")), BLEND);
});

test("a run records itself as live while it runs, and the marker is gone when it ends", { timeout: 20000 }, async () => {
  const w = world();
  let seenWhileRunning = null;
  const r = await core.runJailed(blenderRun({ runId: "live-1" }), {
    ...w.deps,
    spawn: async (argv, opts) => {
      w.calls.push({ argv, options: opts });
      seenWhileRunning = existsSync(join(w.base, "live-1", ".live"));
      return { exitCode: 0, signal: null, timedOut: false, stdout: "", stderr: "" };
    },
  });
  assert.equal(r.status, "ok", r.message);
  assert.equal(seenWhileRunning, true, "the run marks itself live before it starts");
  assert.equal(existsSync(join(w.base, "live-1", ".live")), false, "the marker is removed when the run ends");
});

test("an over-cap .blend is refused, and the cap is exported", async () => {
  const w = world();
  assert.equal(typeof core.INPUT_BLEND_MAX_BYTES, "number", "the cap is part of the exported limits table");
  assert.equal(core.INPUT_BLEND_MAX_BYTES, 2 * 1024 ** 3, "the cap is 2 GiB");
  await earlierRun(w, "run-1", "still.png", "x");
  const big = join(w.base, "run-1", "out", "big.blend");
  writeFileSync(big, "");
  truncateSync(big, core.INPUT_BLEND_MAX_BYTES + 1);
  const r = await core.runJailed(blenderRun({ runId: "run-2", inputBlend: "run-1/out/big.blend" }), w.deps);
  assert.equal(r.status, "refused", `an over-cap input must be refused, got ${r.status}`);
  assert.match(r.message, /larger than/, `the refusal names the cap: ${r.message}`);
  assert.equal(w.calls.length, 1, "only the earlier run was started");
});

test("an input .blend is still a blender-only, .blend-only, regular file", async () => {
  const w = world();
  await earlierRun(w, "run-1", "scene.txt", "x");
  const wrongExt = await core.runJailed(blenderRun({ runId: "run-2", inputBlend: "run-1/out/scene.txt" }), w.deps);
  assert.equal(wrongExt.status, "refused");
  assert.match(wrongExt.message, /\.blend/);
  const missing = await core.runJailed(blenderRun({ runId: "run-3", inputBlend: "run-1/out/nope.blend" }), w.deps);
  assert.equal(missing.status, "refused");
  assert.match(missing.message, /\.blend/);
  const cad = await core.runJailed(
    { profile: "cad-python", op: "schema", runId: "run-4", scriptText: "PARAMS = None\n", limits: { memoryMaxMb: 4096, wallMs: 120000, cpuset: [0] }, inputBlend: "run-1/out/scene.txt" },
    w.deps,
  );
  assert.equal(cad.status, "refused");
  assert.match(cad.message, /blender/);
  assert.equal(w.calls.length, 1);
});