// Settings → AI Profiles (servers/gateway/dashboard/settings/sections/llm/ai-profiles.js): the save/delete
// actions and the render, for the behaviour that does not move with S20 (endpoint-bound keys): a blank key on an
// edit keeps the stored key, a new key replaces it, delete, validation, auto-kind profiles carry no key, a pointer
// profile never gets a key written back, and no render ever contains a full key.
// Deliberately NOT pinned (S20 changes it): the stored key format, what a key does after an edit that changes the
// provider or base URL, and what is rendered for a key that will not open.
import { test } from "node:test";
import assert from "node:assert/strict";
import { scratchDb, act, globalJson, setGlobal, assertNoKey } from "./helpers/llm-profiles-harness.mjs";

const { default: section } = await import("../servers/gateway/dashboard/settings/sections/llm/ai-profiles.js");
const KEY_A = "fake-ai-test-key-AAAAAAAAAAAAAAAA1111";
const KEY_B = "fake-ai-test-key-BBBBBBBBBBBBBBBB2222";

const chat = (extra = {}) => ({
  profile_name: "Main chat", profile_provider: "openai", profile_base_url: "https://api.example.test/v1",
  profile_models: "m-small, m-large", ...extra,
});

test("save: a new chat profile stores its key, models and the first model as default", async (t) => {
  const db = await scratchDb(t);
  const r = await act(section, db, "save_ai_profile", chat({ profile_api_key: KEY_A }));
  assert.equal(r.handled, true);
  assert.deepEqual(r.body, { ok: true });
  const [p] = await globalJson(db, "ai_profiles");
  assert.equal(p.kind, "chat");
  assert.equal(p.apiKey, KEY_A);
  assert.deepEqual(p.models, ["m-small", "m-large"]);
  assert.equal(p.defaultModel, "m-small");
  assert.match(p.id, /^[0-9a-f]{8}$/);
});

test("edit with a BLANK key keeps the stored key (same provider and base URL); a new key replaces it", async (t) => {
  const db = await scratchDb(t);
  await act(section, db, "save_ai_profile", chat({ profile_api_key: KEY_A }));
  const [{ id }] = await globalJson(db, "ai_profiles");
  await act(section, db, "save_ai_profile", chat({ profile_id: id, profile_name: "Renamed", profile_api_key: "" }));
  let [p] = await globalJson(db, "ai_profiles");
  assert.equal(p.name, "Renamed");
  assert.equal(p.apiKey, KEY_A, "blank key on edit keeps the old key");
  await act(section, db, "save_ai_profile", chat({ profile_id: id, profile_api_key: KEY_B }));
  [p] = await globalJson(db, "ai_profiles");
  assert.equal(p.apiKey, KEY_B, "a new key replaces the old one");
});

test("validation: name required, provider required for chat, unknown id, bad auto_rules JSON — nothing written", async (t) => {
  const db = await scratchDb(t);
  assert.deepEqual((await act(section, db, "save_ai_profile", chat({ profile_name: "" }))).body, { ok: false, error: "Name is required" });
  assert.deepEqual((await act(section, db, "save_ai_profile", chat({ profile_provider: "" }))).body, { ok: false, error: "Provider is required for Chat-kind profiles" });
  assert.deepEqual((await act(section, db, "save_ai_profile", chat({ profile_id: "nope" }))).body, { ok: false, error: "Profile not found" });
  assert.deepEqual((await act(section, db, "save_ai_profile", { profile_name: "A", profile_kind: "auto", profile_auto_rules: "{" })).body, { ok: false, error: "Invalid auto_rules payload" });
  assert.equal(await globalJson(db, "ai_profiles"), null);
});

test("auto profiles: unknown routes and toggles are dropped; turning a chat profile into auto removes its key", async (t) => {
  const db = await scratchDb(t);
  await act(section, db, "save_ai_profile", chat({ profile_api_key: KEY_A }));
  const [{ id }] = await globalJson(db, "ai_profiles");
  const rules = { overrides: { code: "p1", nosuchroute: "p2", fast: 7 }, disabled: ["slash", "bogus", 3] };
  const r = await act(section, db, "save_ai_profile", { profile_id: id, profile_name: "Router", profile_kind: "auto", profile_auto_rules: JSON.stringify(rules) });
  assert.deepEqual(r.body, { ok: true });
  const [p] = await globalJson(db, "ai_profiles");
  assert.deepEqual(p.auto_rules, { overrides: { code: "p1" }, disabled: ["slash"] });
  for (const k of ["apiKey", "apiKeySealed", "provider", "baseUrl", "models", "defaultModel"]) assert.equal(k in p, false, `${k} removed`);
});

test("a pointer-mode profile (provider_id) never has a key or base URL written back into it", async (t) => {
  const db = await scratchDb(t);
  await setGlobal(db, "ai_profiles", [{ id: "ptr00001", kind: "chat", name: "Pointer", provider_id: "prov-x", model_id: "m1" }]);
  await act(section, db, "save_ai_profile", chat({ profile_id: "ptr00001", profile_api_key: KEY_A, profile_default_model: "m2" }));
  const [p] = await globalJson(db, "ai_profiles");
  assert.equal(p.model_id, "m2");
  assert.equal("apiKey" in p, false);
  assert.equal("baseUrl" in p, false);
  assert.equal(p.provider_id, "prov-x");
});

test("delete removes only that profile; a missing id is refused", async (t) => {
  const db = await scratchDb(t);
  await act(section, db, "save_ai_profile", chat({ profile_name: "One", profile_api_key: KEY_A }));
  await act(section, db, "save_ai_profile", chat({ profile_name: "Two", profile_api_key: KEY_B }));
  const [one] = await globalJson(db, "ai_profiles");
  assert.deepEqual((await act(section, db, "delete_ai_profile", {})).body, { ok: false, error: "profile_id required" });
  assert.deepEqual((await act(section, db, "delete_ai_profile", { profile_id: one.id })).body, { ok: true });
  const left = await globalJson(db, "ai_profiles");
  assert.deepEqual(left.map((p) => p.name), ["Two"]);
});

test("an unknown action is not handled", async (t) => {
  const db = await scratchDb(t);
  assert.equal((await act(section, db, "no_such_action", {})).handled, false);
});

test("render: a direct key shows only its last 4 characters, never in full (page or edit-form data)", async (t) => {
  const db = await scratchDb(t);
  await act(section, db, "save_ai_profile", chat({ profile_api_key: KEY_A }));
  const html = await section.render({ db, lang: "en" });
  assertNoKey(assert, html, KEY_A, "direct profile");
  assert.ok(html.includes("••••" + KEY_A.slice(-4)), "masked last-4 shown");
});

test("render: a pointer profile's provider-row key is never in the page", async (t) => {
  const db = await scratchDb(t);
  const providerKey = "fake-provider-row-key-CCCCCCCCCCCC3333";
  await db.execute({
    sql: "INSERT INTO providers (id, provider_type, base_url, api_key, models) VALUES (?, ?, ?, ?, ?)",
    args: ["prov-x", "openai", "https://api.example.test/v1", providerKey, JSON.stringify([{ id: "m1" }])],
  });
  await setGlobal(db, "ai_profiles", [{ id: "ptr00001", kind: "chat", name: "Pointer", provider_id: "prov-x", model_id: "m1" }]);
  const html = await section.render({ db, lang: "en" });
  assertNoKey(assert, html, providerKey, "pointer profile");
  assert.ok(html.includes("Pointer"), "the pointer profile is rendered");
});
