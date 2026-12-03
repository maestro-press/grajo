/**
 * Blocking 7 (lane B, round 3): the operator config was read by path, and every
 * bind root was free.
 *
 * Two holes:
 *   - `statSync(file)` then `readFile(file)` is a TOCTOU, and it follows a link,
 *     so the file whose mode and owner were checked was not the file that was
 *     read. It is now opened `O_RDONLY|O_NOFOLLOW`, fstat'ed, and read from THAT
 *     fd: a link is refused outright;
 *   - `blender.installDir` and the CAD venv/read-only inputs could be any folder
 *     on the box, so a config could bind `~/.ssh` read-only into every jail. The
 *     Blender install must resolve under `/opt` or `/usr/local`, and the CAD venv
 *     and its read-only inputs must resolve under a configured `cad.root` that is
 *     not the home dir and carries no hidden path component.
 *
 * Scratch tree only (the install-root seam is the only test hook: a scratch tree
 * is not under /opt), injected run seam: nothing is started.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { runnerWorld, blenderRun, cadRun, fakeBlender } from "./helpers/jailed-runner-scratch.mjs";
import * as core from "../scripts/jailed-runner/core.mjs";

const made = [];
const world = (opts = {}) => {
  const w = runnerWorld({ prefix: "crow-jr-config-", ...opts });
  made.push(w.root);
  return w;
};
after(() => { for (const root of made) rmSync(root, { recursive: true, force: true }); });

/** A CAD install under this case's root: a venv with a python and a helper folder. */
function cadInstall(root) {
  const cadRoot = join(root, "cad");
  const venv = join(cadRoot, "venv");
  mkdirSync(join(venv, "bin"), { recursive: true });
  const python = join(venv, "bin", "python");
  writeFileSync(python, "#!/bin/sh\n");
  chmodSync(python, 0o755);
  const helpers = join(cadRoot, "helpers");
  mkdirSync(helpers, { recursive: true });
  writeFileSync(join(helpers, "crow_cad.py"), "def export_part(module, out_dir):\n    pass\n");
  return { cadRoot, venv, python, helpers };
}

/** A cad world whose runner writes out/schema.json so a schema op can be ok. */
function cadWorld(opts = {}) {
  const w = world({ blender: false, writeOut: { "schema.json": '{"name": "probe"}' }, ...opts });
  return w;
}

test("a FIFO where the operator config should be is refused, without hanging", { timeout: 30000 }, async () => {
  const w = cadWorld();
  rmSync(w.configFile, { force: true });
  const made = spawnSync("mkfifo", [w.configFile], { encoding: "utf8" });
  assert.equal(made.status, 0, `mkfifo failed: ${made.stderr}`);
  // The load runs in a CHILD process: an open() that blocks on the FIFO would
  // block this suite's event loop, so the probe is killed instead of hanging on.
  const probe = join(w.root, "config-probe.mjs");
  writeFileSync(probe, [
    `import { loadConfig } from ${JSON.stringify(new URL("../scripts/jailed-runner/config.mjs", import.meta.url).href)};`,
    `const loaded = loadConfig({ env: { CROW_JAILED_RUNNER_CONFIG: ${JSON.stringify(w.configFile)} } });`,
    "process.stdout.write(JSON.stringify(loaded));",
    "",
  ].join("\n"));
  const probeRun = spawnSync(process.execPath, [probe], { encoding: "utf8", timeout: 10000, killSignal: "SIGKILL" });
  assert.equal(probeRun.signal, null, "reading the config blocked on the FIFO until it was killed");
  const loaded = JSON.parse(probeRun.stdout);
  assert.equal(loaded.ok, false);
  assert.match(loaded.reason, /not a regular file/, `the load says what is wrong: ${loaded.reason}`);
  // And the run itself is refused rather than hung.
  const r = await core.runJailed(cadRun({ runId: "fifo-config" }), w.deps);
  assert.equal(r.status, "refused", `a FIFO config must be refused, got ${r.status}: ${r.message}`);
  assert.match(r.message, /could not be used/);
  assert.match(r.message, /not a regular file/);
  assert.equal(w.calls.length, 0);
});

test("a symlinked operator config is refused, and the file it points at is never read", async () => {
  const w = cadWorld();
  const real = join(w.root, "real-config.json");
  renameSync(w.configFile, real);
  symlinkSync(real, w.configFile);
  const r = await core.runJailed(cadRun({ runId: "cad-1" }), w.deps);
  assert.equal(r.status, "refused", `a symlinked config must be refused, got ${r.status} ${r.message}`);
  assert.match(r.message, /operator config file/);
  assert.match(r.message, /symbolic link|link/);
  assert.equal(w.calls.length, 0, "nothing was started");
});

test("a config that is a link is refused for the blender profile too, instead of silently falling back", async () => {
  const w = world();
  const real = join(w.root, "real-config.json");
  renameSync(w.configFile, real);
  symlinkSync(real, w.configFile);
  const r = await core.runJailed(blenderRun({ runId: "b-1" }), w.deps);
  assert.equal(r.status, "refused", `got ${r.status} ${r.message}`);
  assert.match(r.message, /link/);
});

test("blender.installDir must resolve under /opt or /usr/local", async () => {
  const w = world({ installRoots: null });
  const r = await core.runJailed(blenderRun({ runId: "b-2" }), w.deps);
  assert.equal(r.status, "refused", `an install outside /opt and /usr/local must be refused, got ${r.status}`);
  assert.match(r.message, /\/opt/, `the refusal names the allowed roots: ${r.message}`);
  assert.match(r.message, /\/usr\/local/);
  assert.equal(w.calls.length, 0);

  // A link that RESOLVES out of /opt is refused on its resolved path.
  const w2 = world({ installRoots: ["/opt", "/usr/local"] });
  const outside = fakeBlender(join(w2.root, "outside-blender"));
  const link = join(w2.root, "opt-blender");
  symlinkSync(outside.installDir, link);
  const cfg = { ...w2.config, blender: { binary: join(link, "blender"), installDir: link } };
  writeFileSync(w2.configFile, JSON.stringify(cfg), { mode: 0o600 });
  chmodSync(w2.configFile, 0o600);
  const linked = await core.runJailed(blenderRun({ runId: "b-3" }), w2.deps);
  assert.equal(linked.status, "refused", "a link that resolves outside /opt is refused");
  assert.match(linked.message, /\/opt/);
});

test("cad.root is required, and it may not be the home dir or carry a hidden component", async () => {
  const w = cadWorld();
  const install = cadInstall(w.root);
  const withoutRoot = { ...w.config, cad: { venvDir: install.venv, python: install.python, readOnlyPaths: [install.helpers] } };
  writeFileSync(w.configFile, JSON.stringify(withoutRoot), { mode: 0o600 });
  chmodSync(w.configFile, 0o600);
  const noRoot = await core.runJailed(cadRun({ runId: "c-1" }), w.deps);
  assert.equal(noRoot.status, "refused", `a cad config without a root must be refused, got ${noRoot.status}`);
  assert.match(noRoot.message, /cad\.root/);
  assert.equal(w.calls.length, 0);

  for (const [id, root, re] of [
    ["c-2", w.home, /home directory/],
    ["c-3", join(w.root, ".hidden-cad"), /hidden/],
  ]) {
    mkdirSync(root, { recursive: true });
    const cfg = { ...w.config, cad: { root, venvDir: install.venv, python: install.python, readOnlyPaths: [] } };
    writeFileSync(w.configFile, JSON.stringify(cfg), { mode: 0o600 });
    chmodSync(w.configFile, 0o600);
    const r = await core.runJailed(cadRun({ runId: id }), w.deps);
    assert.equal(r.status, "refused", `${root} must be refused, got ${r.status}`);
    assert.match(r.message, re, `${root}: ${r.message}`);
  }
});

test("the CAD venv and its read-only inputs must resolve under cad.root", async () => {
  const w = cadWorld();
  const install = cadInstall(w.root);
  const elsewhere = join(w.root, "elsewhere");
  mkdirSync(elsewhere, { recursive: true });
  writeFileSync(join(elsewhere, "measurements.json"), "{}");
  const cfg = { ...w.config, cad: { root: install.cadRoot, venvDir: install.venv, python: install.python, readOnlyPaths: [install.helpers, elsewhere] } };
  writeFileSync(w.configFile, JSON.stringify(cfg), { mode: 0o600 });
  chmodSync(w.configFile, 0o600);
  const r = await core.runJailed(cadRun({ runId: "c-4" }), w.deps);
  assert.equal(r.status, "refused", `an input outside the CAD root must be refused, got ${r.status}`);
  assert.match(r.message, /CAD root/, `the refusal names the root: ${r.message}`);
  assert.equal(w.calls.length, 0);

  // The same config with everything under the root runs.
  const ok = { ...w.config, cad: { root: install.cadRoot, venvDir: install.venv, python: install.python, readOnlyPaths: [install.helpers] } };
  writeFileSync(w.configFile, JSON.stringify(ok), { mode: 0o600 });
  chmodSync(w.configFile, 0o600);
  const ran = await core.runJailed(cadRun({ runId: "c-5" }), w.deps);
  assert.equal(ran.status, "ok", ran.message);
  assert.equal(w.calls.length, 1);
});