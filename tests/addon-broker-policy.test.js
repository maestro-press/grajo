import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ADDON_BROKER_POLICY, brokerClassFor, brokerSpawnOptions, carriesCredentials,
} from "../servers/gateway/addon-broker/policy.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const reg = JSON.parse(readFileSync(join(ROOT, "registry/add-ons.json"), "utf8"));
const ids = reg["add-ons"].map((e) => e.id);

test("every registry add-on is unreviewed", () => {
  assert.ok(ids.length > 0);
  for (const id of ids) assert.equal(brokerClassFor(id), "unreviewed", id);
});

test("spawn options are noDb, no storage", () => {
  assert.deepEqual(brokerSpawnOptions("knowledge-base"), { noDb: true, storage: false });
});

test("invalid ids fail closed", () => {
  for (const bad of ["Bad", "a|b", "../x", "", null, undefined, 5, "a".repeat(65)]) {
    assert.equal(brokerClassFor(bad), "unreviewed");
    assert.deepEqual(brokerSpawnOptions(bad), { noDb: true, storage: false });
    assert.equal(carriesCredentials(bad, { registryFor: () => ({ server: { envKeys: [] } }) }), true);
  }
});

test("carriesCredentials", () => {
  const c = (e) => carriesCredentials("x-addon", { registryFor: () => e });
  assert.equal(c({ server: { envKeys: [] } }), false);
  assert.equal(c({ server: { envKeys: ["HA_TOKEN"] } }), true);
  assert.equal(c(null), true);
  assert.equal(c({ origin: "community", server: { envKeys: [] } }), true);
});

test("env_vars of any kind mean credentials", () => {
  const c = (e) => carriesCredentials("x-addon", { registryFor: () => e });
  assert.equal(c({ server: { envKeys: [] }, env_vars: [{ name: "X", propagate: false, secret: true }] }), true);
  assert.equal(c({ env_vars: [{ name: "Y", generate: "secret" }] }), true);
  assert.equal(c({ env_vars: [{ name: "Z" }] }), true);
  assert.equal(c({ server: { envKeys: [] }, env_vars: [] }), false);
});

test("real registry secret-bearing add-ons carry credentials", () => {
  for (const id of ["workspace", "phone", "unsloth"]) {
    if (!ids.includes(id)) continue;
    assert.equal(carriesCredentials(id), true, id);
  }
});

test("policy is frozen", () => {
  assert.ok(Object.isFrozen(ADDON_BROKER_POLICY));
  assert.ok(Object.isFrozen(ADDON_BROKER_POLICY.reviewedDb));
  assert.ok(Object.isFrozen(ADDON_BROKER_POLICY.reviewedNoDb));
});
