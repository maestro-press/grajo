/**
 * The run base is refused for the RIGHT reason: where it sits is judged before
 * how its mode looks.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { runnerWorld, blenderRun } from "./helpers/jailed-runner-scratch.mjs";
import * as core from "../scripts/jailed-runner/core.mjs";

const made = [];
const world = (opts = {}) => {
  const w = runnerWorld({ prefix: "crow-jr-base2-", ...opts });
  made.push(w.root);
  return w;
};
after(() => { for (const root of made) rmSync(root, { recursive: true, force: true }); });

function setConfig(w, patch) {
  const next = { ...w.config, ...patch };
  writeFileSync(w.configFile, JSON.stringify(next, null, 2), { mode: 0o600 });
  chmodSync(w.configFile, 0o600);
}

test("a base under /tmp, the jail's home or a system folder is refused as a LOCATION, not as a mode", async () => {
  for (const base of ["/tmp/crow-jr-loc", "/home/jailed/runs", "/etc"]) {
    const w = world();
    setConfig(w, { runBase: base });
    const r = await core.runJailed(blenderRun({ runId: "r-1" }), w.deps);
    assert.equal(r.status, "refused", `${base} must be refused, got ${r.status}`);
    assert.match(r.message, /may not be the home directory, inside a system folder, or under \/tmp/, `${base}: ${r.message}`);
    assert.equal(w.calls.length, 0);
  }
});

test("a base under /tmp is refused as a LOCATION even when the folder is not there", async () => {
  const base = "/tmp/crow-jr-loc";
  rmSync(base, { recursive: true, force: true });
  assert.equal(existsSync(base), false, `this case needs ${base} absent`);
  const w = world();
  setConfig(w, { runBase: base });
  const r = await core.runJailed(blenderRun({ runId: "r-1" }), w.deps);
  assert.equal(r.status, "refused", `an absent /tmp base must be refused, got ${r.status}`);
  assert.match(r.message, /may not be the home directory, inside a system folder, or under \/tmp/, `${base}: ${r.message}`);
  assert.equal(w.calls.length, 0);
});