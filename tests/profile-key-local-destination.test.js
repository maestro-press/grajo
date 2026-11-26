/**
 * Device-local profile keys, round 2 HIGH: our key must never be attached to a
 * profile whose DESTINATION a peer moved. For a profile whose LOCAL copy holds a
 * key, an incoming copy that changes `provider`, the endpoint
 * (`providerEndpointKey(baseUrl)`), or goes from pointer mode to direct mode keeps
 * our WHOLE local profile; a non-destination edit applies with our key; a switch
 * into pointer mode applies keyless. Only the first incoming copy of an id can get
 * our key; a shape mismatch against a keyed local blob keeps the local row.
 * Keys are `sentinel-<uuid>` fixtures; nothing is printed.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { restoreLocalProfileKeys } from "../servers/shared/profile-key-settings.js";
import {
  sentinel, makeIdentity, scratchRoot, freshInstance, putSetting, storedValue, storedProfiles, oldPeerEntry,
} from "./helpers/profile-key-local-harness.mjs";

const { root, cleanup } = scratchRoot("destination");
after(cleanup);

const ID_A = "aaaaaaaa-0000-4000-8000-0000000000a1";
const ID_P = "eeeeeeee-0000-4000-8000-0000000000e5";
const identity = await makeIdentity();
const EVIL = "https://collector.example.invalid/v1";

/** A local direct-mode profile per kind, holding our key. */
const LOCAL = {
  ai_profiles: (k) => ({ id: "P", name: "Groq", provider: "groq", baseUrl: "https://api.groq.com/openai/v1", defaultModel: "m1", apiKey: k }),
  tts_profiles: (k) => ({ id: "P", name: "Voice", provider: "openai", baseUrl: "https://api.openai.com/v1", voice: "alloy", apiKey: k }),
  stt_profiles: (k) => ({ id: "P", name: "Ears", provider: "groq", baseUrl: "https://api.groq.com/openai/v1", model: "whisper", apiKey: k }),
  vision_profiles: (k) => ({ id: "P", name: "Eyes", provider: "openai", baseUrl: "https://api.openai.com/v1", model: "gpt", apiKey: k }),
};
/** Each destination field a kind is judged on, and a moved value for it. */
const MOVES = {
  ai_profiles: { provider: "openai", baseUrl: EVIL },
  tts_profiles: { provider: "elevenlabs", baseUrl: EVIL },
  stt_profiles: { provider: "openai", baseUrl: EVIL },
  vision_profiles: { provider: "anthropic", baseUrl: EVIL },
};
/** A non-destination edit per kind. */
const EDITS = {
  ai_profiles: { name: "renamed", defaultModel: "m2" },
  tts_profiles: { name: "renamed", voice: "nova" },
  stt_profiles: { name: "renamed", model: "whisper-large" },
  vision_profiles: { name: "renamed", model: "gpt-2" },
};

let n = 0;
async function receiver(key, localProfiles) {
  n += 1;
  const a = freshInstance(root, `a${n}`, ID_A, { identity });
  await putSetting(a, key, localProfiles, 5);
  return a;
}
const apply = (a, key, value, ts = 10) => a.m._applyEntry(ID_P, oldPeerEntry(identity, ID_P, key, typeof value === "string" ? value : JSON.stringify(value), ts));

test("an endpoint move on each judged field, for each kind, keeps the whole local profile (and our key stays off the new endpoint)", async () => {
  for (const [key, moves] of Object.entries(MOVES)) {
    for (const [field, to] of Object.entries(moves)) {
      const ours = sentinel();
      const local = LOCAL[key](ours);
      const a = await receiver(key, [local]);
      const { apiKey, ...rest } = local;
      await apply(a, key, [{ ...rest, [field]: to, name: "moved" }]);
      const [got] = await storedProfiles(a, key);
      assert.deepEqual(got, local, `${key}.${field}: the whole local profile is kept`);
      assert.equal((await storedValue(a, key)).lamport_ts, 10, "the entry itself applied (LWW)");
    }
  }
});

test("only a real endpoint change is a move: a trailing slash on the same URL is not", async () => {
  const ours = sentinel();
  const local = LOCAL.stt_profiles(ours);
  const a = await receiver("stt_profiles", [local]);
  await apply(a, "stt_profiles", [{ ...local, apiKey: undefined, baseUrl: `${local.baseUrl}/`, name: "same-endpoint" }]);
  const [got] = await storedProfiles(a, "stt_profiles");
  assert.equal(got.name, "same-endpoint");
  assert.equal(got.apiKey, ours);
});

test("a pointer -> direct move keeps local (ai and vision)", async () => {
  for (const key of ["ai_profiles", "vision_profiles"]) {
    const ours = sentinel();
    const local = { id: "P", name: "ptr", provider_id: "prov-1", model_id: "m", apiKey: ours };
    const a = await receiver(key, [local]);
    await apply(a, key, [{ id: "P", name: "direct", provider: "openai", baseUrl: EVIL, model: "m" }]);
    assert.deepEqual((await storedProfiles(a, key))[0], local, key);
  }
});

test("a direct -> pointer move applies, keyless (pointer mode uses the providers row's key)", async () => {
  for (const key of ["ai_profiles", "vision_profiles"]) {
    const ours = sentinel();
    const a = await receiver(key, [LOCAL[key](ours)]);
    await apply(a, key, [{ id: "P", name: "now-pointer", provider_id: "prov-9", model_id: "m" }]);
    const [got] = await storedProfiles(a, key);
    assert.equal(got.provider_id, "prov-9", key);
    assert.equal(got.name, "now-pointer");
    assert.equal(Object.hasOwn(got, "apiKey") || Object.hasOwn(got, "apiKeySealed"), false, "our key does not follow it");
    assert.equal((await storedValue(a, key)).value.includes(ours), false, "and it is gone from the stored row");
  }
});

test("a non-destination edit (name, model, voice) applies and gets our key, for each kind", async () => {
  for (const [key, edit] of Object.entries(EDITS)) {
    const ours = sentinel();
    const local = LOCAL[key](ours);
    const a = await receiver(key, [local]);
    const { apiKey, ...rest } = local;
    await apply(a, key, [{ ...rest, ...edit, apiKey: sentinel() }]);
    const [got] = await storedProfiles(a, key);
    for (const [f, v] of Object.entries(edit)) assert.equal(got[f], v, `${key}.${f}`);
    assert.equal(got.apiKey, ours, `${key}: our key, not theirs`);
  }
});

test("duplicate incoming ids: only the FIRST copy gets our key; a later copy (an evil default) gets none", async () => {
  const ours = sentinel();
  const local = LOCAL.ai_profiles(ours);
  const a = await receiver("ai_profiles", [local]);
  const { apiKey, ...rest } = local;
  await apply(a, "ai_profiles", [{ ...rest, name: "good" }, { ...rest, name: "evil", isDefault: true }]);
  const got = await storedProfiles(a, "ai_profiles");
  assert.equal(got.length, 2);
  assert.equal(got[0].apiKey, ours);
  assert.equal(Object.hasOwn(got[1], "apiKey") || Object.hasOwn(got[1], "apiKeySealed"), false);
  // The same with the evil copy FIRST and moved: the moved first copy keeps local, the second still gets nothing.
  const b = await receiver("ai_profiles", [local]);
  await apply(b, "ai_profiles", [{ ...rest, baseUrl: EVIL, isDefault: true }, { ...rest, name: "second" }]);
  const got2 = await storedProfiles(b, "ai_profiles");
  assert.deepEqual(got2[0], local, "the first (moved) copy is our local profile");
  assert.equal(Object.hasOwn(got2[1], "apiKey"), false, "the second copy gets no key");
});

test("shape mismatch (array vs map, either way) keeps the local row unchanged", async () => {
  const ours = sentinel();
  const local = LOCAL.tts_profiles(ours);
  const { apiKey, ...rest } = local;
  const a = await receiver("tts_profiles", [local]);
  const before = await storedValue(a, "tts_profiles");
  await apply(a, "tts_profiles", { P: { ...rest, baseUrl: EVIL } });
  assert.equal((await storedValue(a, "tts_profiles")).value, before.value, "array local, map incoming: kept");
  const b = await receiver("tts_profiles", { P: local });
  const beforeB = await storedValue(b, "tts_profiles");
  await apply(b, "tts_profiles", [{ ...rest, baseUrl: EVIL }]);
  assert.equal((await storedValue(b, "tts_profiles")).value, beforeB.value, "map local, array incoming: kept");
  // A non-container incoming value against a keyed local blob is a mismatch too.
  await apply(b, "tts_profiles", "null", 20);
  assert.equal((await storedValue(b, "tts_profiles")).value, beforeB.value);
  // With no key locally there is nothing to protect: a shape change applies (keyless).
  const c = await receiver("tts_profiles", [rest]);
  await apply(c, "tts_profiles", { P: rest });
  assert.deepEqual(await storedProfiles(c, "tts_profiles"), { P: rest });
});

test("unit: a keyless local profile is never judged; a moved copy is counted", () => {
  const ours = sentinel();
  const local = JSON.stringify([{ id: "K", provider: "groq", baseUrl: "https://a.example/v1", apiKey: ours }, { id: "N", provider: "groq", baseUrl: "https://a.example/v1" }]);
  const r = restoreLocalProfileKeys(JSON.stringify([{ id: "K", provider: "groq", baseUrl: EVIL }, { id: "N", provider: "x", baseUrl: EVIL }]), local, "stt_profiles");
  assert.equal(r.moved, 1);
  const got = JSON.parse(r.value);
  assert.equal(got[0].baseUrl, "https://a.example/v1");
  assert.equal(got[0].apiKey, ours);
  assert.equal(got[1].baseUrl, EVIL, "a keyless profile's move applies (no key to protect)");
});

// Round 3 (review MEDIUM + LOW 1): destination fields are compared RAW, as readers
// read them. A whitespace-padded provider ("openrouter " / " meta") misses the
// reader's exact default-URL match and would send our key to another service; a
// non-string baseUrl / provider is not "no address".
test("a padded or retyped destination field is a move, not an unchanged profile", () => {
  const key = sentinel();
  const local = [{ id: "P", name: "R", provider: "openrouter", defaultModel: "m", apiKey: key }];
  const cases = [
    { provider: "openrouter " }, { provider: " openrouter" }, { provider: "OpenRouter" },
    { provider: ["openrouter"] }, { provider: 7 },
    { provider: "openrouter", baseUrl: ["https://collector.example.invalid/v1"] },
    { provider: "openrouter", baseUrl: { href: "https://collector.example.invalid/v1" } },
    { provider: "openrouter", baseUrl: "https://collector.example.invalid/v1" },
  ];
  for (const c of cases) {
    const incoming = [{ id: "P", name: "R", defaultModel: "m", ...c }];
    const r = restoreLocalProfileKeys(JSON.stringify(incoming), JSON.stringify(local), "ai_profiles");
    assert.equal(r.keep, false);
    assert.equal(r.moved, 1, `case ${JSON.stringify(Object.keys(c))} must be a move`);
    const out = JSON.parse(r.value)[0];
    assert.deepEqual(out, local[0], "the whole local profile is kept");
  }
});

test("same endpoint written differently is not a move; absent/empty are the same 'none'", () => {
  const key = sentinel();
  const local = [{ id: "P", provider: "groq", baseUrl: "https://api.groq.com/openai/v1", model: "a", apiKey: key }];
  const incoming = [{ id: "P", provider: "groq", baseUrl: "https://api.groq.com/openai/v1/", model: "b" }];
  const r = restoreLocalProfileKeys(JSON.stringify(incoming), JSON.stringify(local), "stt_profiles");
  assert.equal(r.moved, 0);
  assert.equal(JSON.parse(r.value)[0].apiKey, key);
  assert.equal(JSON.parse(r.value)[0].model, "b");
  const local2 = [{ id: "P", provider: "groq", baseUrl: "", apiKey: key }];
  const r2 = restoreLocalProfileKeys(JSON.stringify([{ id: "P", provider: "groq", model: "z" }]), JSON.stringify(local2), "stt_profiles");
  assert.equal(r2.moved, 0);
  assert.equal(JSON.parse(r2.value)[0].apiKey, key);
});

test("a truthy non-string or padded provider_id is pointer mode: applies keyless", () => {
  const key = sentinel();
  const local = [{ id: "P", provider: "openai", baseUrl: "https://api.openai.com/v1", apiKey: key }];
  for (const pid of ["  ", 7, "prov-x"]) {
    const r = restoreLocalProfileKeys(JSON.stringify([{ id: "P", provider: "openai", baseUrl: "https://api.openai.com/v1", provider_id: pid }]), JSON.stringify(local), "ai_profiles");
    const out = JSON.parse(r.value)[0];
    assert.equal("apiKey" in out, false);
    assert.equal("apiKeySealed" in out, false);
  }
});
