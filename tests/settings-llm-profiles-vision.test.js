// Settings → Vision Profiles (sections/llm/vision-profiles.js): save/delete/default actions, the scope it writes
// with, and the render, for behaviour S20 (endpoint-bound keys) does not move: blank key keeps the stored key, a new
// key replaces it, validation per mode, exactly one default, the first write is this-instance-only and a later save
// keeps whichever scope the setting has, and no render ever contains a full key. Not pinned: stored key format,
// keys after a base-URL or mode change, unopenable keys.
import { test } from "node:test";
import assert from "node:assert/strict";
import { scratchDb, act, globalJson, setGlobal, assertNoKey } from "./helpers/llm-profiles-harness.mjs";

const { default: section } = await import("../servers/gateway/dashboard/settings/sections/llm/vision-profiles.js");
const { readSetting, getSettingScope } = await import("../servers/gateway/dashboard/settings/registry.js");
const KEY_A = "fake-vision-test-key-AAAAAAAAAAAA1111";
const KEY_B = "fake-vision-test-key-BBBBBBBBBBBB2222";
const direct = (extra = {}) => ({ profile_name: "Local VLM", profile_mode: "direct", profile_base_url: " http://127.0.0.1:9999/v1 ", profile_model: " vlm-1 ", ...extra });
const read = async (db) => JSON.parse((await readSetting(db, "vision_profiles")) || "[]");

test("first save is this-instance-only (local scope); the profile is the default and values are trimmed", async (t) => {
  const db = await scratchDb(t);
  const r = await act(section, db, "save_vision_profile", direct({ profile_api_key: KEY_A }));
  assert.deepEqual(r.body, { ok: true, scope: "local" });
  assert.equal(await getSettingScope(db, "vision_profiles"), "local");
  assert.equal(await globalJson(db, "vision_profiles"), null, "nothing in the shared (synced) row");
  const [p] = await read(db);
  assert.equal(p.isDefault, true);
  assert.equal(p.baseUrl, "http://127.0.0.1:9999/v1");
  assert.equal(p.model, "vlm-1");
  assert.equal(p.apiKey, KEY_A);
});

test("a setting already shared (global) stays global on save", async (t) => {
  const db = await scratchDb(t);
  await setGlobal(db, "vision_profiles", [{ id: "aaaa0001", name: "Shared", baseUrl: "http://127.0.0.1:9999/v1", model: "vlm-1", isDefault: true }]);
  const r = await act(section, db, "save_vision_profile", direct({ profile_name: "Second" }));
  assert.deepEqual(r.body, { ok: true, scope: "global" });
  assert.equal(await getSettingScope(db, "vision_profiles"), "global");
  assert.deepEqual((await globalJson(db, "vision_profiles")).map((p) => p.name), ["Shared", "Second"]);
});

test("edit with a BLANK key keeps the stored key (same base URL); a new key replaces it", async (t) => {
  const db = await scratchDb(t);
  await act(section, db, "save_vision_profile", direct({ profile_api_key: KEY_A }));
  const [{ id }] = await read(db);
  await act(section, db, "save_vision_profile", direct({ profile_id: id, profile_name: "Renamed", profile_api_key: "" }));
  let [p] = await read(db);
  assert.equal(p.name, "Renamed");
  assert.equal(p.apiKey, KEY_A);
  assert.equal(p.id, id);
  await act(section, db, "save_vision_profile", direct({ profile_id: id, profile_api_key: KEY_B }));
  [p] = await read(db);
  assert.equal(p.apiKey, KEY_B);
});

test("validation: name required; direct needs base URL and model; pointer needs provider_id; unknown id — nothing written", async (t) => {
  const db = await scratchDb(t);
  assert.deepEqual((await act(section, db, "save_vision_profile", direct({ profile_name: "" }))).body, { ok: false, error: "Name is required" });
  assert.deepEqual((await act(section, db, "save_vision_profile", direct({ profile_model: "" }))).body, { ok: false, error: "baseUrl and model required in direct mode" });
  assert.deepEqual((await act(section, db, "save_vision_profile", { profile_name: "P", profile_mode: "pointer" })).body, { ok: false, error: "provider_id required in pointer mode" });
  assert.deepEqual((await act(section, db, "save_vision_profile", direct({ profile_id: "nope" }))).body, { ok: false, error: "Profile not found" });
  assert.equal(await readSetting(db, "vision_profiles"), null);
});

test("default: exactly one; set-default switches it; deleting the default promotes the first left", async (t) => {
  const db = await scratchDb(t);
  await act(section, db, "save_vision_profile", direct({ profile_name: "One" }));
  await act(section, db, "save_vision_profile", direct({ profile_name: "Two", profile_is_default: "true" }));
  let ps = await read(db);
  assert.deepEqual(ps.filter((p) => p.isDefault).map((p) => p.name), ["Two"]);
  const one = ps.find((p) => p.name === "One");
  assert.deepEqual((await act(section, db, "set_default_vision_profile", { profile_id: one.id })).body, { ok: true });
  ps = await read(db);
  assert.deepEqual(ps.filter((p) => p.isDefault).map((p) => p.name), ["One"]);
  assert.deepEqual((await act(section, db, "delete_vision_profile", { profile_id: one.id })).body, { ok: true });
  ps = await read(db);
  assert.deepEqual(ps.map((p) => [p.name, p.isDefault]), [["Two", true]]);
});

test("set default / delete / test: missing and unknown ids are refused", async (t) => {
  const db = await scratchDb(t);
  for (const a of ["set_default_vision_profile", "delete_vision_profile", "test_vision_profile"]) {
    assert.deepEqual((await act(section, db, a, {})).body, { ok: false, error: "profile_id required" }, a);
  }
  assert.deepEqual((await act(section, db, "set_default_vision_profile", { profile_id: "nope" })).body, { ok: false, error: "Profile not found" });
  assert.deepEqual((await act(section, db, "test_vision_profile", { profile_id: "nope" })).body, { ok: false, error: "Profile not found" });
  // The in-flight guard is released after a refused test, so a second attempt is not "already running".
  assert.deepEqual((await act(section, db, "test_vision_profile", { profile_id: "nope" })).body, { ok: false, error: "Profile not found" });
  assert.equal((await act(section, db, "no_such_action", {})).handled, false);
});

test("render: a key never appears in full", async (t) => {
  const db = await scratchDb(t);
  await act(section, db, "save_vision_profile", direct({ profile_api_key: KEY_A }));
  const html = await section.render({ db, lang: "en" });
  assertNoKey(assert, html, KEY_A, "vision profile");
  assert.ok(html.includes("Local VLM"), "the profile is rendered");
});
