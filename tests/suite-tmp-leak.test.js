/**
 * A suite run must leave nothing behind in the temp dir: run-suite gives the
 * test processes one per-run TMPDIR under its scratch dir (removed at the
 * end), and tests/fixtures/old-tree.mjs removes its git worktree even when the
 * test file never calls cleanup() (exit, throw).
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, existsSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { rmScratch } from "./helpers/safe-rm.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const RUNNER = join(ROOT, "scripts", "run-suite.mjs");
const PROBE = join(ROOT, "tests", "fixtures", "leak-probe.test.js");
const BASE = mkdtempSync(join(tmpdir(), "crow-suite-leak-"));
after(() => rmScratch(BASE));

const gitOk = spawnSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8" });

test("a run removes the dirs its tests leak under os.tmpdir()", () => {
  // The run's own temp parent is private to this case, so any leftover is ours.
  const parent = join(BASE, "p1");
  mkdirSync(parent);
  const out = join(BASE, "probe.json");
  const env = { PATH: process.env.PATH, HOME: join(BASE, "home1"), TMPDIR: parent, LEAK_PROBE_OUT: out };
  mkdirSync(env.HOME);
  const before = new Set(readdirSync(parent));
  const r = spawnSync(process.execPath, [RUNNER, PROBE], { cwd: ROOT, env, encoding: "utf8", timeout: 90_000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const seen = JSON.parse(readFileSync(out, "utf8"));
  const real = realpathSync(parent);
  // Layout: <parent>/crow-run-*/ is the run's tmpdir(); the scratch (CROW_HOME etc.) is a child of it,
  // so scratch paths sit under tmpdir() while tmpdir() itself is outside CROW_HOME.
  assert.ok(seen.tmp.startsWith(real + "/") || seen.tmp.startsWith(parent + "/"), `tmpdir ${seen.tmp} not under ${parent}`);
  assert.ok(seen.scratch.startsWith(seen.tmp + "/"), `scratch ${seen.scratch} is not under the run's tmpdir ${seen.tmp}`);
  assert.ok(seen.leaked.startsWith(seen.tmp + "/"), "the leaked dir is under the run's tmpdir");
  assert.equal(existsSync(seen.leaked), false, "the leaked dir is gone after the run");
  const left = readdirSync(parent).filter((n) => !before.has(n));
  assert.deepEqual(left, [], `the run left entries behind: ${left.join(", ")}`);
});

for (const variant of ["exit", "throw"]) {
  test(`old-tree removes its worktree when the process ${variant}s without cleanup()`, { skip: gitOk.status !== 0 && "no git checkout" }, () => {
    const sha = gitOk.stdout.trim();
    const tmp = join(BASE, `wt-${variant}`);
    mkdirSync(tmp);
    const script = `
      import { oldTree } from ${JSON.stringify(join(ROOT, "tests", "fixtures", "old-tree.mjs"))};
      const t = await oldTree(${JSON.stringify(sha)});
      console.log("DIR=" + t.dir);
      ${variant === "exit" ? "process.exit(0);" : 'throw new Error("boom");'}
    `;
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: ROOT, env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: tmp }, encoding: "utf8", timeout: 120_000,
    });
    assert.equal(r.status === 0, variant === "exit", r.stderr);
    const dir = /^DIR=(.+)$/m.exec(r.stdout)?.[1];
    assert.ok(dir, r.stdout + r.stderr);
    assert.equal(existsSync(dir), false, "the worktree dir is gone");
    const listed = spawnSync("git", ["worktree", "list", "--porcelain"], { cwd: ROOT, encoding: "utf8" }).stdout;
    assert.ok(!listed.includes(dir), "the worktree is no longer registered");
    assert.deepEqual(readdirSync(tmp), [], "nothing left in the temp dir");
  });
}
