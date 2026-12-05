/**
 * ws-attach-r1, bundle side: the manifest / ops-script invariants of attach mode.
 * (The file slug was the drafting name; it is a normal part of the workspace suite.)
 *
 * Part 2 of the attach work adds the manifest fields and the panel surface; THIS step must not: the new .env keys
 * are read by server/config.js and written by ops/attach.sh, and the manifest only carries the version bump.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { validateManifest } from "../scripts/lib/bundle-contract.mjs";

const ROOT = join(import.meta.dirname, "..");
const DIR = join(ROOT, "bundles", "workspace");
const manifest = JSON.parse(readFileSync(join(DIR, "manifest.json"), "utf8"));

test("attach mode bumped the bundle to 0.5.0 (a new bundle copy reaches installed instances only with a bump)", () => {
  const atLeast = (v, min) => {
    const a = v.split(".").map(Number), b = min.split(".").map(Number);
    for (let i = 0; i < 3; i += 1) if (a[i] !== b[i]) return a[i] > b[i];
    return true;
  };
  assert.ok(atLeast(manifest.version, "0.5.0"), `manifest version ${manifest.version}`);
  const r = validateManifest(manifest, DIR, { bundleExists: (id) => existsSync(join(ROOT, "bundles", id, "manifest.json")) });
  assert.equal(r.ok, true, r.errors.join("; "));
});

test("this step declares no new manifest field (part 2 owns the env_vars entry)", () => {
  const names = manifest.env_vars.map((v) => v.name);
  for (const k of ["WORKSPACE_ATTACHED", "WORKSPACE_BOT_USER", "WORKSPACE_KNOWN_BOT_USERS"]) assert.ok(!names.includes(k), `${k} is part 2's`);
  assert.equal(manifest.postInstall.script, "ops/bootstrap.sh", "attach mode never becomes the install hook");
});

test("the .env keys ops/attach.sh writes are the ones server/config.js reads", () => {
  const cfg = readFileSync(join(DIR, "server", "config.js"), "utf8");
  for (const k of ["WORKSPACE_BOT_USER", "WORKSPACE_ATTACHED", "WORKSPACE_KNOWN_BOT_USERS"]) assert.ok(cfg.includes(k), `config.js reads ${k}`);
  const attach = readFileSync(join(DIR, "ops", "attach.sh"), "utf8");
  for (const k of ["WORKSPACE_ATTACHED=1", "WORKSPACE_BOT_USER=%s", "WORKSPACE_BOT_APP_PASSWORD=%s", "WORKSPACE_PUBLIC_HOST=%s", "WORKSPACE_NC_SERVE_PORT=%s", "WORKSPACE_NC_INSTANCE_ID=%s", "WORKSPACE_BOOTSTRAP_DONE=1"]) {
    assert.ok(attach.includes(k), `attach.sh writes ${k}`);
  }
  // ... and the first instance is told about the new bot account through the key config.js reads
  assert.match(attach, /WORKSPACE_KNOWN_BOT_USERS=%s/);
});