// Settings → Speech-to-Text Profiles (sections/llm/stt-profiles.js): save/delete/default actions and the render,
// for behaviour S20 (endpoint-bound keys) does not move: blank key keeps the stored key, a new key replaces it,
// validation, exactly one default (the first profile, a chosen one, and after deleting the default), and no render
// ever contains a full key. Not pinned: stored key format, keys after a provider/base-URL change, unopenable keys.
import { test } from "node:test";
import assert from "node:assert/strict";
import { scratchDb, act, globalJson, assertNoKey } from "./helpers/llm-profiles-harness.mjs";

const { default: section, setDefaultSttProfile } = await import("../servers/gateway/dashboard/settings/sections/llm/stt-profiles.js");
const KEY_A = "dg-stt-test-key-AAAAAAAAAAAAAAAA1111";
const KEY_B = "dg-stt-test-key-BBBBBBBBBBBBBBBB2222";
const prof = (extra = {}) => ({ profile_name: "Deepgram", profile_provider: "deepgram", profile_base_url: " https://stt.example.test ", profile_default_model: " nova-3 ", ...extra });
const defaults = (ps) => ps.filter((p) => p.isDefault).map((p) => p.name);

test("save: the first profile becomes the default; values are trimmed; the key is stored", async (t) => {
  const db = await scratchDb(t);
  assert.deepEqual((await act(section, db, "save_stt_profile", prof({ profile_api_key: KEY_A }))).body, { ok: true });
  const [p] = await globalJson(db, "stt_profiles");
  assert.equal(p.isDefault, true);
  assert.equal(p.baseUrl, "https://stt.example.test");
  assert.equal(p.defaultModel, "nova-3");
  assert.equal(p.apiKey, KEY_A);
});

test("edit with a BLANK key keeps the stored key (same provider and base URL); a new key replaces it", async (t) => {
  const db = await scratchDb(t);
  await act(section, db, "save_stt_profile", prof({ profile_api_key: KEY_A }));
  const [{ id }] = await globalJson(db, "stt_profiles");
  await act(section, db, "save_stt_profile", prof({ profile_id: id, profile_name: "Renamed", profile_api_key: "" }));
  let [p] = await globalJson(db, "stt_profiles");
  assert.equal(p.name, "Renamed");
  assert.equal(p.apiKey, KEY_A);
  await act(section, db, "save_stt_profile", prof({ profile_id: id, profile_api_key: KEY_B }));
  [p] = await globalJson(db, "stt_profiles");
  assert.equal(p.apiKey, KEY_B);
});

test("validation: name and provider required, an unknown provider and an unknown id are refused — nothing written", async (t) => {
  const db = await scratchDb(t);
  assert.deepEqual((await act(section, db, "save_stt_profile", prof({ profile_name: "" }))).body, { ok: false, error: "Name and provider are required" });
  assert.deepEqual((await act(section, db, "save_stt_profile", prof({ profile_provider: "nosuch" }))).body, { ok: false, error: "Unknown provider: nosuch" });
  assert.deepEqual((await act(section, db, "save_stt_profile", prof({ profile_id: "nope" }))).body, { ok: false, error: "Profile not found" });
  assert.equal(await globalJson(db, "stt_profiles"), null);
});

test("default: making another profile default leaves exactly one; deleting the default promotes the first left", async (t) => {
  const db = await scratchDb(t);
  await act(section, db, "save_stt_profile", prof({ profile_name: "One" }));
  await act(section, db, "save_stt_profile", prof({ profile_name: "Two", profile_is_default: "1" }));
  await act(section, db, "save_stt_profile", prof({ profile_name: "Three" }));
  let ps = await globalJson(db, "stt_profiles");
  assert.deepEqual(defaults(ps), ["Two"]);
  const three = ps.find((p) => p.name === "Three");
  assert.deepEqual((await act(section, db, "set_default_stt_profile", { profile_id: three.id })).body, { ok: true });
  assert.deepEqual(defaults(await globalJson(db, "stt_profiles")), ["Three"]);
  const r = await act(section, db, "delete_stt_profile", { profile_id: three.id });
  assert.deepEqual(r.body, { ok: true, removed: 1 });
  ps = await globalJson(db, "stt_profiles");
  assert.deepEqual(ps.map((p) => p.name), ["One", "Two"]);
  assert.deepEqual(defaults(ps), ["One"]);
});

test("set default / delete: missing and unknown ids are refused", async (t) => {
  const db = await scratchDb(t);
  assert.deepEqual((await act(section, db, "set_default_stt_profile", {})).body, { ok: false, error: "profile_id required" });
  assert.deepEqual((await act(section, db, "set_default_stt_profile", { profile_id: "nope" })).body, { ok: false, error: "Profile not found" });
  assert.deepEqual((await act(section, db, "delete_stt_profile", {})).body, { ok: false, error: "profile_id required" });
  assert.equal(await setDefaultSttProfile(db, ""), false);
  assert.equal((await act(section, db, "no_such_action", {})).handled, false);
});

test("render: a key shows only its last 4 characters, never in full", async (t) => {
  const db = await scratchDb(t);
  await act(section, db, "save_stt_profile", prof({ profile_api_key: KEY_A }));
  const html = await section.render({ db, lang: "en" });
  assertNoKey(assert, html, KEY_A, "stt profile");
  assert.ok(html.includes("••••" + KEY_A.slice(-4)));
});
