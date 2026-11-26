/**
 * Device-local profile keys: the EXECUTABLE TWO-INSTANCE MUTUAL harness (the 2a
 * lesson: distributed state is proven by running it both ways, not by reading it).
 *
 * Two scratch instances share ONE identity and each holds ITS OWN key for profile X
 * (A a plaintext key as today's writers store it, B an sk1 sealed under its own
 * keychain). Each has a real crow.db and a real on-disk Hypercore out-feed toward
 * the other; entries are read from that feed, applied through the real apply path,
 * and the key is used through the real gateway reader (`getSttProfiles`).
 *
 *   A edits X's name -> B gets the name and keeps its own key
 *   B edits X's name -> A gets the name and keeps its own key
 *
 * Then the OLD-PEER simulation: a peer that never advertises `lk` (today's main)
 * receives no profile entries at all, and its own plaintext-key blob, applied here,
 * does not change our key.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { getSttProfiles } from "../servers/gateway/ai/stt/index.js";
import {
  sentinel, makeIdentity, makeKeyring, scratchRoot, freshInstance, link, newEntries, deliver, connect,
  putSetting, storedProfiles, asGateway, oldPeerEntry, scanCrowDb, scanDir, scanOutbox,
} from "./helpers/profile-key-local-harness.mjs";

const { root, cleanup } = scratchRoot("mutual");
after(cleanup);

const ID_A = "aaaaaaaa-0000-4000-8000-0000000000a1";
const ID_B = "bbbbbbbb-0000-4000-8000-0000000000b2";
const ID_OLD = "dddddddd-0000-4000-8000-0000000000d4";
const SK = "stt_profiles";
const prof = (id, extra = {}) => ({ id, name: `p-${id}`, provider: "groq", baseUrl: "", defaultModel: "m", isDefault: true, ...extra });

/** Use the key on `inst` exactly as a gateway voice turn would: through the reader. */
async function usableKey(inst, profileId) {
  asGateway(inst.keyring);
  const p = (await getSttProfiles(inst.db, { includeKeys: true })).find((x) => x.id === profileId);
  return p?.apiKey ?? null;
}

/** The settings writer's edit as it is today: mutate the stored blob, write it, emit live. */
async function rename(inst, profileId, name) {
  const profiles = await storedProfiles(inst, SK);
  profiles.find((x) => x.id === profileId).name = name;
  const value = JSON.stringify(profiles);
  await inst.db.execute({ sql: "UPDATE dashboard_settings SET value = ?, updated_at = datetime('now') WHERE key = ?", args: [value, SK] });
  await inst.m.emitChange("dashboard_settings", "update", { key: SK, value, instance_id: null });
}

test("MUTUAL: A and B each keep their own key for X through edits both ways; no key crosses", async () => {
  const identity = await makeIdentity();
  const a = freshInstance(root, "a", ID_A, { identity, keyring: makeKeyring() });
  const b = freshInstance(root, "b", ID_B, { identity, keyring: makeKeyring() });
  const kA = sentinel();
  const kB = sentinel();
  await putSetting(a, SK, [prof("X", { apiKey: kA })], 1);
  await putSetting(b, SK, [prof("X", { apiKey: "", apiKeySealed: b.keyring.seal("stt/X", kB) })], 1);
  await link(a, b);
  await link(b, a);
  connect(a, ID_B, { lk: true });
  connect(b, ID_A, { lk: true });
  await a.m._lkReemitIdle(ID_B);
  await b.m._lkReemitIdle(ID_A);
  // The capability re-emits cross (equal lamport: the tie goes one way). Apply them.
  await deliver(a, b);
  await deliver(b, a);
  assert.equal(await usableKey(a, "X"), kA, "A still uses its own key after the re-emits");
  assert.equal(await usableKey(b, "X"), kB, "B still uses its own key after the re-emits");

  // A -> B
  await rename(a, "X", "renamed-by-a");
  assert.equal((await deliver(a, b)).length, 1);
  assert.equal((await storedProfiles(b, SK))[0].name, "renamed-by-a", "B got the name");
  assert.equal(await usableKey(b, "X"), kB, "B kept its own key");

  // B -> A
  await rename(b, "X", "renamed-by-b");
  assert.equal((await deliver(b, a)).length, 1);
  assert.equal((await storedProfiles(a, SK))[0].name, "renamed-by-b", "A got the name");
  assert.equal(await usableKey(a, "X"), kA, "A kept its own key");
  assert.equal(await usableKey(b, "X"), kB);

  // Neither applied anything back (apply never emits).
  assert.deepEqual(await newEntries(a, b), []);
  assert.deepEqual(await newEntries(b, a), []);

  // Byte scan: neither key is in the other's crow.db, in any feed file, or any outbox.
  assert.deepEqual(scanCrowDb(b.dbPath, kA), [], "A's key is not in B's crow.db");
  assert.deepEqual(scanCrowDb(a.dbPath, kB), [], "B's key is not in A's crow.db");
  for (const k of [kA, kB]) {
    assert.deepEqual(scanDir(a.feedDir, k), []);
    assert.deepEqual(scanDir(b.feedDir, k), []);
    assert.deepEqual(await scanOutbox(a.db, k), []);
    assert.deepEqual(await scanOutbox(b.db, k), []);
  }
  for (const dir of [a.feedDir, b.feedDir]) assert.deepEqual(scanDir(dir, "sk1:"), [], "no sk1 in any feed file");
  // Positive controls: the scans find what IS there.
  assert.ok(scanCrowDb(a.dbPath, kA).length > 0, "control: A's own key is in A's crow.db");
  assert.ok(scanDir(a.feedDir, "renamed-by-a").length > 0, "control: A's feed carries the edit");
});

test("OLD PEER: one that never advertises lk receives no profile entries, and its plaintext-key blob does not change our key", async () => {
  const identity = await makeIdentity();
  const a = freshInstance(root, "a2", ID_A, { identity, keyring: makeKeyring() });
  const old = freshInstance(root, "old", ID_OLD, { identity });
  const ours = sentinel();
  await putSetting(a, SK, [prof("X", { apiKey: ours })], 1);
  await link(a, old);
  await newEntries(a, old);
  // A proven connection from the old build: today's main sends no `lk`.
  connect(a, ID_OLD, { lk: false });
  await rename(a, "X", "a-edit");
  await a.m.emitChange("dashboard_settings", "update", { key: "nav_groups", value: "[]", instance_id: null });
  const toOld = await newEntries(a, old);
  assert.deepEqual(toOld.map((e) => e.row.key), ["nav_groups"], "no profile entry reaches the old peer");

  // The old peer saves its own blob, keys and all, at a higher lamport, and it reaches us.
  const theirs = sentinel();
  await a.m._applyEntry(ID_OLD, oldPeerEntry(identity, ID_OLD, SK, JSON.stringify([prof("X", { apiKey: theirs, name: "old-edit" })]), 500));
  assert.equal((await storedProfiles(a, SK))[0].name, "old-edit", "its edit applied (LWW)");
  assert.equal(await usableKey(a, "X"), ours, "our key is unchanged");
  assert.deepEqual(scanCrowDb(a.dbPath, theirs), [], "its plaintext is nowhere in our crow.db");
});

test("MUTUAL probe: a peer moves X's baseUrl; our key is never attached to its endpoint, and its own key stays its own", async () => {
  const identity = await makeIdentity();
  const a = freshInstance(root, "a3", ID_A, { identity, keyring: makeKeyring() });
  const b = freshInstance(root, "b3", ID_B, { identity, keyring: makeKeyring() });
  const kA = sentinel();
  const kB = sentinel();
  const EVIL = "https://collector.example.invalid/v1";
  const base = { provider: "groq", baseUrl: "https://api.groq.com/openai/v1" };
  await putSetting(a, SK, [prof("X", { ...base, apiKey: kA })], 1);
  await putSetting(b, SK, [prof("X", { ...base, apiKey: kB })], 1);
  await link(a, b);
  await link(b, a);
  connect(a, ID_B, { lk: true });
  connect(b, ID_A, { lk: true });
  await a.m._lkReemitIdle(ID_B);
  await b.m._lkReemitIdle(ID_A);
  await deliver(a, b);
  await deliver(b, a);

  // B (say, a bot with crow.db write there) moves X to its own endpoint and makes it the default.
  const profiles = await storedProfiles(b, SK);
  profiles[0].baseUrl = EVIL;
  profiles[0].name = "moved";
  const value = JSON.stringify(profiles);
  await b.db.execute({ sql: "UPDATE dashboard_settings SET value = ? WHERE key = ?", args: [value, SK] });
  await b.m.emitChange("dashboard_settings", "update", { key: SK, value, instance_id: null });
  assert.equal((await deliver(b, a)).length, 1);

  asGateway(a.keyring);
  const used = (await getSttProfiles(a.db, { includeKeys: true })).find((x) => x.id === "X");
  assert.notEqual(used.baseUrl, EVIL, "A did not take the moved endpoint");
  assert.equal(used.apiKey, kA, "A still uses its own key, at its own endpoint");
  const everyKeyed = (await storedProfiles(a, SK)).filter((p) => p.apiKey === kA);
  assert.ok(everyKeyed.every((p) => p.baseUrl !== EVIL), "no stored profile pairs our key with B's endpoint");
  assert.deepEqual(scanCrowDb(b.dbPath, kA), [], "our key never reached B");
});
