/**
 * Device-local profile keys, INBOUND: after the LWW decision says an incoming
 * profile blob applies, every incoming profile loses whatever key field the sender
 * put in it (an old peer's plaintext, an sk1 sealed under another keychain, junk)
 * and gets THIS instance's own key for the same profile id. A new profile from a
 * peer arrives keyless; an omitted profile is deleted (ordinary LWW); an
 * unparseable blob leaves the local row alone; apply never emits and a bad entry
 * never wedges the ones behind it. Keys are `sentinel-<uuid>` fixtures.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { restoreLocalProfileKeys } from "../servers/shared/profile-key-settings.js";
import {
  sentinel, makeIdentity, makeKeyring, scratchRoot, freshInstance, link, newEntries,
  putSetting, storedValue, storedProfiles, oldPeerEntry, scanCrowDb,
} from "./helpers/profile-key-local-harness.mjs";

const { root, cleanup } = scratchRoot("inbound");
after(cleanup);

const ID_A = "aaaaaaaa-0000-4000-8000-0000000000a1";
const ID_P = "eeeeeeee-0000-4000-8000-0000000000e5";
const SK = "stt_profiles";
const identity = await makeIdentity();
const prof = (id, extra = {}) => ({ id, name: `p-${id}`, provider: "groq", baseUrl: "", defaultModel: "m", ...extra });

let n = 0;
/** A with its own key for p1 (plaintext, the form today's writers store) at lamport 5. */
async function receiver({ ours = sentinel(), sealed = false } = {}) {
  n += 1;
  const a = freshInstance(root, `a${n}`, ID_A, { identity });
  const kr = makeKeyring();
  const p1 = sealed ? prof("p1", { apiKey: "", apiKeySealed: kr.seal("stt/p1", ours) }) : prof("p1", { apiKey: ours });
  await putSetting(a, SK, [p1, prof("p9", { apiKey: sentinel() })], 5);
  return { a, ours, p1 };
}
const byId = (list) => Object.fromEntries(list.map((p) => [p.id, p]));

test("a peer's blob carrying a DIFFERENT key (plaintext, sk1, junk) never changes our key", async () => {
  for (const theirs of [
    { apiKey: sentinel() },
    { apiKey: "", apiKeySealed: `sk1:0123456789abcdef:0123456789abcdef:${sentinel()}` },
    { apiKeySealed: 5 }, { apiKey: { x: 1 } }, { apiKeySealed: "keep" }, { apiKeySealed: "clear" }, { apiKey: "" },
  ]) {
    const { a, p1 } = await receiver();
    await a.m._applyEntry(ID_P, oldPeerEntry(identity, ID_P, SK, JSON.stringify([{ ...prof("p1", theirs), name: "renamed" }, prof("p9")]), 10));
    const got = byId(await storedProfiles(a, SK));
    assert.equal(got.p1.name, "renamed", "the rest of the profile applied");
    assert.equal(got.p1.apiKey, p1.apiKey, JSON.stringify(Object.keys(theirs)));
    assert.equal(Object.hasOwn(got.p1, "apiKeySealed"), false);
    assert.equal((await storedValue(a, SK)).lamport_ts, 10);
  }
});

test("our sealed (sk1) key survives a peer's plaintext key for the same profile, byte for byte", async () => {
  const { a, p1 } = await receiver({ sealed: true });
  const theirs = sentinel();
  await a.m._applyEntry(ID_P, oldPeerEntry(identity, ID_P, SK, JSON.stringify([prof("p1", { apiKey: theirs, name: "x" })]), 10));
  const [got] = await storedProfiles(a, SK);
  assert.equal(got.apiKeySealed, p1.apiKeySealed);
  assert.equal(got.apiKey, "");
  assert.deepEqual(scanCrowDb(a.dbPath, theirs), [], "the peer's plaintext is nowhere in our crow.db");
});

test("a blob without keys keeps ours; a new profile arrives keyless; an omitted profile is deleted", async () => {
  const { a, ours } = await receiver();
  const theirNew = sentinel();
  await a.m._applyEntry(ID_P, oldPeerEntry(identity, ID_P, SK, JSON.stringify([prof("p1"), prof("p2", { apiKey: theirNew })]), 10));
  const got = await storedProfiles(a, SK);
  assert.deepEqual(got.map((p) => p.id), ["p1", "p2"], "p9 (omitted by the peer) is gone");
  assert.equal(got[0].apiKey, ours, "kept ours");
  assert.equal(Object.hasOwn(got[1], "apiKey") || Object.hasOwn(got[1], "apiKeySealed"), false, "a new profile is keyless");
  assert.deepEqual(scanCrowDb(a.dbPath, theirNew), []);
});

test("unparseable incoming keeps the local row exactly (value and lamport); the next entry still applies", async () => {
  const { a } = await receiver();
  const before = await storedValue(a, SK);
  await a.m._applyEntry(ID_P, oldPeerEntry(identity, ID_P, SK, "{garbage", 10));
  const after1 = await storedValue(a, SK);
  assert.equal(after1.value, before.value);
  assert.equal(after1.lamport_ts, before.lamport_ts);
  await a.m._applyEntry(ID_P, oldPeerEntry(identity, ID_P, SK, JSON.stringify([prof("p1", { name: "next" })]), 11));
  assert.equal((await storedProfiles(a, SK))[0].name, "next", "a bad entry does not wedge the feed");
});

test("LWW still decides first: an older blob does not apply at all", async () => {
  const { a } = await receiver();
  const before = await storedValue(a, SK);
  await a.m._applyEntry(ID_P, oldPeerEntry(identity, ID_P, SK, JSON.stringify([prof("p1", { name: "old" })]), 3));
  assert.equal((await storedValue(a, SK)).value, before.value);
});

test("object-map blob: our keys restored by map key; '' applies as ''", async () => {
  n += 1;
  const a = freshInstance(root, `map${n}`, ID_A, { identity });
  const ours = sentinel();
  await putSetting(a, "tts_profiles", { t1: prof("t1", { apiKey: ours }) }, 5);
  await a.m._applyEntry(ID_P, oldPeerEntry(identity, ID_P, "tts_profiles", JSON.stringify({ t1: prof("t1", { apiKey: sentinel(), name: "m" }), t2: prof("t2", { apiKey: sentinel() }) }), 10));
  const got = await storedProfiles(a, "tts_profiles");
  assert.equal(got.t1.apiKey, ours);
  assert.equal(got.t1.name, "m");
  assert.equal(Object.hasOwn(got.t2, "apiKey"), false);
  await a.m._applyEntry(ID_P, oldPeerEntry(identity, ID_P, "tts_profiles", "", 11));
  assert.equal((await storedValue(a, "tts_profiles")).value, "");
});

test("apply never emits", async () => {
  const { a } = await receiver();
  const other = freshInstance(root, `o${n}`, "ffffffff-0000-4000-8000-0000000000f6", { identity });
  await link(a, other);
  await newEntries(a, other);
  await a.m._applyEntry(ID_P, oldPeerEntry(identity, ID_P, SK, JSON.stringify([prof("p1", { name: "z" })]), 10));
  assert.deepEqual(await newEntries(a, other), []);
});

test("unit: restoreLocalProfileKeys copies only local fields, by id, and never throws", () => {
  const ours = sentinel(), theirs = sentinel();
  const local = JSON.stringify([prof("p1", { apiKey: ours }), prof("p2", { apiKey: "", apiKeySealed: "sk1:x" })]);
  const r = restoreLocalProfileKeys(JSON.stringify([prof("p2", { apiKey: theirs }), prof("p1", { apiKeySealed: theirs }), prof("p3", { apiKey: theirs })]), local);
  assert.equal(r.keep, false);
  assert.equal(r.value.includes(theirs), false);
  const got = byId(JSON.parse(r.value));
  assert.equal(got.p1.apiKey, ours);
  assert.equal(Object.hasOwn(got.p1, "apiKeySealed"), false);
  assert.equal(got.p2.apiKeySealed, "sk1:x");
  assert.equal(got.p2.apiKey, "");
  assert.equal(Object.hasOwn(got.p3, "apiKey"), false);
  assert.deepEqual(restoreLocalProfileKeys("{bad", local), { keep: true, reason: "unparseable" });
  assert.deepEqual(restoreLocalProfileKeys(undefined, local), { keep: false, value: "", moved: 0 });
  // An unparseable LOCAL value contributes no keys.
  assert.equal(JSON.parse(restoreLocalProfileKeys(JSON.stringify([prof("p1", { apiKey: theirs })]), "{bad").value)[0].apiKey, undefined);
  // A non-object entry or a non-string id is passed through without a key.
  const odd = JSON.parse(restoreLocalProfileKeys(JSON.stringify([5, null, { id: 7, apiKey: theirs }]), local).value);
  assert.deepEqual(odd.slice(0, 2), [5, null]);
  assert.equal(Object.hasOwn(odd[2], "apiKey"), false);
});
