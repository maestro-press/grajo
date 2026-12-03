/**
 * Blocking 1 (lane B, round 3): the host followed symlinks planted by an earlier
 * run.
 *
 * The attack: run 1's own code plants `out/out -> ~/.ssh` and
 * `out/log.txt -> ~/.ssh/authorized_keys`, and a caller then passes
 * `runDir = <run1>/out`. The old core made that path (recursively, so the link
 * was "already there"), bound `out/out` read-write, and wrote the jail's stdout
 * into `log.txt`: the host wrote a run's log into an SSH authorized_keys file.
 *
 * The rule pinned here:
 *   - ONE fixed run base, from the operator config (`runBase`), default
 *     `<home>/.local/state/crow-jailed-runner/runs` with `<home>` from
 *     `os.userInfo().homedir` (never `$HOME`, never `$XDG_STATE_HOME`), which
 *     must be a real folder, ours, mode 0700 that resolves to the path it spells;
 *   - the default base is made one level at a time, and an existing folder is
 *     never chmodded;
 *   - the CORE makes the run dir: a caller names a run id and the core does a
 *     non-recursive `mkdir` of a new direct child, then resolves and lstats it;
 *   - a free run-directory path is not an option any more (`runDir` is refused,
 *     `runId` replaces it), so an existing path is never reused;
 *   - every host-written file is created `wx` + `O_NOFOLLOW`.
 *
 * A scratch tree, no real host folder, and the run seam is injected: nothing of
 * this starts bubblewrap.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { runnerWorld, blenderRun } from "./helpers/jailed-runner-scratch.mjs";
import * as core from "../scripts/jailed-runner/core.mjs";

const made = [];
const world = (opts = {}) => {
  const w = runnerWorld({ prefix: "crow-jr-base-", ...opts });
  made.push(w.root);
  return w;
};
after(() => { for (const root of made) rmSync(root, { recursive: true, force: true }); });

/** Rewrite the operator config: `runBase: undefined` drops the key, so the default applies. */
function setConfig(w, patch) {
  const next = { ...w.config, ...patch };
  for (const key of Object.keys(next)) if (next[key] === undefined) delete next[key];
  writeFileSync(w.configFile, JSON.stringify(next, null, 2), { mode: 0o600 });
  chmodSync(w.configFile, 0o600);
}

/** A folder OUTSIDE the run base that an earlier run's code points a link at. */
function victimDir(w) {
  const dir = join(w.root, "victim-ssh");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "authorized_keys"), "");
  return dir;
}

test("a caller-named run id makes one new folder under the run base, and the result carries the resolved paths", async () => {
  const w = world({ writeOut: { "a.txt": "x" } });
  const r = await core.runJailed(blenderRun({ runId: "first-run" }), w.deps);
  assert.equal(r.status, "ok", r.message);
  assert.equal(r.runId, "first-run");
  assert.equal(r.runBase, w.base, "the result names the base the run was made under");
  assert.equal(r.runDir, join(w.base, "first-run"), "the result names the resolved run dir");
  assert.deepEqual(readdirSync(w.base).filter((n) => !n.startsWith(".")).sort(), ["first-run"]);
  assert.ok(statSync(join(w.base, "first-run")).isDirectory());
  assert.ok(statSync(join(w.base, "first-run", "out")).isDirectory());
  // Every host-written file is a fresh regular file at 0600.
  for (const name of ["script.py", "log.txt", "result.json"]) {
    const st = lstatSync(join(w.base, "first-run", name));
    assert.ok(st.isFile(), `${name} is a regular file`);
    assert.equal(st.mode & 0o077, 0, `${name} is not readable by other users`);
  }
});

test("a generated run id is a new direct child of the base, and two runs never share one", async () => {
  const w = world();
  const one = await core.runJailed(blenderRun(), w.deps);
  const two = await core.runJailed(blenderRun(), w.deps);
  assert.equal(one.status, "ok", one.message);
  assert.equal(two.status, "ok", two.message);
  for (const r of [one, two]) {
    assert.match(r.runId, /^[a-z0-9][a-z0-9-]{0,63}$/, `run id ${r.runId}`);
    assert.equal(r.runDir, join(w.base, r.runId));
    assert.equal(r.runBase, w.base);
  }
  assert.notEqual(one.runId, two.runId);
});

test("the planted attack: a reused run path is refused, and the host never writes through the planted links", async () => {
  const w = world({ writeOut: { "still.png": Buffer.from([0x89, 0x50, 0x4e, 0x47]) } });
  const first = await core.runJailed(blenderRun({ runId: "run-1", op: "still" }), w.deps);
  assert.equal(first.status, "ok", first.message);
  const victim = victimDir(w);
  // What run 1's own code can do to the shared run base: plant links in its out/.
  symlinkSync(victim, join(w.base, "run-1", "out", "out"));
  symlinkSync(join(victim, "authorized_keys"), join(w.base, "run-1", "out", "log.txt"));

  // The attack itself: pass that path back as the next run's directory.
  const attack = await core.runJailed(blenderRun({ runDir: join(w.base, "run-1", "out"), scriptText: "print('hello')\n" }), w.deps);
  assert.equal(attack.status, "refused", `a free run-directory path must be refused, got ${attack.status}`);
  assert.match(attack.message, /run id/, `the refusal names runId: ${attack.message}`);

  // The same id twice is refused too: a finished run is never reused.
  const again = await core.runJailed(blenderRun({ runId: "run-1" }), w.deps);
  assert.equal(again.status, "refused", `a reused run id must be refused, got ${again.status}`);
  assert.match(again.message, /already exists/, `the refusal names the reason: ${again.message}`);

  // And nothing of either attempt reached the link targets.
  assert.equal(readFileSync(join(victim, "authorized_keys"), "utf8"), "", "the host wrote a run log into the planted authorized_keys");
  assert.deepEqual(readdirSync(victim).sort(), ["authorized_keys"], `the link target was written into: ${JSON.stringify(readdirSync(victim))}`);
  for (const call of w.calls) {
    assert.ok(!call.argv.some((a) => String(a).includes(victim)), `a bind or write named the planted link target: ${JSON.stringify(call.argv)}`);
    assert.ok(!String(call.options.cwd).includes(victim), "a run was started in the planted target");
  }
  assert.ok(existsSync(join(w.base, "run-1", "out", "still.png")), "the first run's own output is where it was");
});

test("a link planted at a run's out/ is never followed: the run dir is made fresh, never reused", async () => {
  const w = world();
  const victim = victimDir(w);
  const planted = join(w.base, "planted");
  mkdirSync(planted, { recursive: true });
  symlinkSync(victim, join(planted, "out"));
  const r = await core.runJailed(blenderRun({ runId: "planted" }), w.deps);
  assert.equal(r.status, "refused", `a run id whose folder already exists must be refused, got ${r.status}`);
  assert.match(r.message, /already exists/);
  assert.deepEqual(readdirSync(victim), ["authorized_keys"], "the link target is untouched");
  assert.equal(w.calls.length, 0, "nothing was started");
});

test("the run base must be a real folder this user owns, mode 0700", async () => {
  const missing = world();
  setConfig(missing, { runBase: join(missing.root, "not-there") });
  const noBase = await core.runJailed(blenderRun(), missing.deps);
  assert.equal(noBase.status, "refused");
  assert.match(noBase.message, /run base/, `the refusal names the run base: ${noBase.message}`);
  assert.equal(missing.calls.length, 0);

  const loose = world();
  chmodSync(loose.base, 0o755);
  const looseRun = await core.runJailed(blenderRun(), loose.deps);
  assert.equal(looseRun.status, "refused", "a base other users can write is not a run base");
  assert.match(looseRun.message, /0700/, `the refusal names the mode: ${looseRun.message}`);

  // A link where the base should be is refused: the base is a place, not a path.
  const linked = world();
  const realBase = join(linked.root, "real-base");
  mkdirSync(realBase, { mode: 0o700 });
  chmodSync(realBase, 0o700);
  rmSync(linked.base, { recursive: true, force: true });
  symlinkSync(realBase, linked.base);
  const linkRun = await core.runJailed(blenderRun(), linked.deps);
  assert.equal(linkRun.status, "refused", "a base that is a symlink is refused");
  assert.match(linkRun.message, /run base/);
  assert.equal(linked.calls.length, 0);
});

test("the default base comes from the user's own home, never from HOME or XDG_STATE_HOME", async () => {
  const w = world();
  setConfig(w, { runBase: undefined });
  // A caller (or a service manager) can set either variable: neither one moves
  // the run base, which comes from os.userInfo().homedir (here: deps.home).
  const elsewhere = join(w.root, "elsewhere");
  const env = { ...w.env, HOME: join(elsewhere, "home"), XDG_STATE_HOME: join(elsewhere, "state") };
  const r = await core.runJailed(blenderRun({ runId: "default-base" }), { ...w.deps, env });
  assert.equal(r.status, "ok", r.message);
  const expected = join(w.home, ".local", "state", "crow-jailed-runner", "runs");
  assert.equal(r.runBase, expected, "the default base is under the user's own home");
  assert.equal(r.runDir, join(expected, "default-base"));
  assert.equal(statSync(expected).mode & 0o777, 0o700, "the default base is created 0700");
  assert.equal(statSync(join(w.home, ".local")).mode & 0o777, 0o700, "each folder the runner makes is 0700");
  assert.equal(existsSync(elsewhere), false, "$HOME and $XDG_STATE_HOME are never used");
});

test("the default base is made one level at a time, and a link in that path is refused", async () => {
  const w = world();
  setConfig(w, { runBase: undefined });
  const real = join(w.root, "real-local");
  mkdirSync(real, { mode: 0o700 });
  chmodSync(real, 0o700);
  symlinkSync(real, join(w.home, ".local"));
  const r = await core.runJailed(blenderRun({ runId: "linked" }), w.deps);
  assert.equal(r.status, "refused", `a base with a symlinked parent must be refused, got ${r.status}: ${r.message}`);
  assert.match(r.message, /link in its path/, `the refusal names the link: ${r.message}`);
  assert.equal(existsSync(join(real, "state")), false, "nothing was created through the link");
  assert.equal(w.calls.length, 0);
});

test("an existing base with mode 0755 is refused and never chmodded", async () => {
  // A configured base.
  const configured = world();
  chmodSync(configured.base, 0o755);
  const r = await core.runJailed(blenderRun({ runId: "loose-1" }), configured.deps);
  assert.equal(r.status, "refused", `a base other users can reach is not a run base, got ${r.status}`);
  assert.match(r.message, /0700/, `the refusal names the mode: ${r.message}`);
  assert.equal(statSync(configured.base).mode & 0o777, 0o755, "the runner never chmods an existing folder");
  assert.equal(configured.calls.length, 0);
  // The default base: created by the operator, then loosened.
  const defaulted = world();
  setConfig(defaulted, { runBase: undefined });
  const base = join(defaulted.home, ".local", "state", "crow-jailed-runner", "runs");
  mkdirSync(base, { recursive: true, mode: 0o755 });
  chmodSync(base, 0o755);
  const r2 = await core.runJailed(blenderRun({ runId: "loose-2" }), defaulted.deps);
  assert.equal(r2.status, "refused", `a loose DEFAULT base must be refused, got ${r2.status}: ${r2.message}`);
  assert.match(r2.message, /0700/);
  assert.equal(statSync(base).mode & 0o777, 0o755, "the default base is never chmodded either");
});

test("a base that does not resolve to itself is refused", async () => {
  const w = world();
  const real = join(w.root, "real-parent");
  const realBase = join(real, "runs");
  mkdirSync(realBase, { recursive: true, mode: 0o700 });
  chmodSync(real, 0o700);
  chmodSync(realBase, 0o700);
  const linkedParent = join(w.root, "linked-parent");
  symlinkSync(real, linkedParent);
  setConfig(w, { runBase: join(linkedParent, "runs") });
  const r = await core.runJailed(blenderRun({ runId: "unreal" }), w.deps);
  assert.equal(r.status, "refused", `a base whose realpath differs from its spelled path must be refused, got ${r.status}: ${r.message}`);
  assert.match(r.message, /does not resolve to itself/, `the refusal says why: ${r.message}`);
  assert.ok(r.message.includes(realBase), `the refusal names the folder it resolves to: ${r.message}`);
  assert.equal(w.calls.length, 0);
  assert.equal(existsSync(join(realBase, "unreal")), false, "nothing was made under the resolved folder");
});

test("the run base may not sit on a tmpfs the jail mounts over, or in a system folder", async () => {
  const inTmp = `/tmp/crow-jr-refused-${process.pid}`;
  mkdirSync(inTmp, { recursive: true, mode: 0o700 });
  chmodSync(inTmp, 0o700);
  try {
    for (const base of [inTmp, "/tmp", "/etc"]) {
      const w = world();
      setConfig(w, { runBase: base });
      const r = await core.runJailed(blenderRun(), w.deps);
      assert.equal(r.status, "refused", `${base} must be refused, got ${r.status}`);
      assert.match(r.message, /may not be the home directory, inside a system folder, or under \/tmp/, `${base} is refused as a location: ${r.message}`);
      assert.equal(w.calls.length, 0);
    }
  } finally {
    rmSync(inTmp, { recursive: true, force: true });
  }
  // A base that is not there is its own refusal: a configured base is never made.
  const absent = world();
  setConfig(absent, { runBase: join(absent.root, "not-there") });
  const missing = await core.runJailed(blenderRun(), absent.deps);
  assert.match(missing.message, /is not an existing folder/);
  assert.equal(existsSync(join(absent.root, "not-there")), false, "a configured run base is never created for the operator");
  // And the jail's own home is under the same rule.
  const w = world();
  setConfig(w, { runBase: "/home/jailed/runs" });
  assert.match((await core.runJailed(blenderRun(), w.deps)).message, /^Cannot run: the run base \(/);
});