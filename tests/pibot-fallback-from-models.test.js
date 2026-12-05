/**
 * The bot resolver's last-resort model follows the INSTANCE, not a constant.
 *
 * A bot with no default model, an unset/unresolvable role or an unknown key
 * used to fall to the hardcoded LOCAL_FALLBACK. When this instance swaps its
 * served local model id, that constant names a model nobody serves. The
 * fallback now takes the first id listed under `crow-local` in the loaded
 * models list (DB providers rows first, then models.json), with
 * LOCAL_FALLBACK kept as the last resort when that entry is absent or unusable.
 *
 * Every DB here is a fresh scratch init-db; no pi is spawned and no model
 * server is reached.
 *
 * `source` keeps its pre-existing meaning (unchanged by this work): a def that
 * names no default is still served-and-reported as `source: "default"` — the
 * Bot Builder's Advanced tab shows "configured model unavailable, using the
 * fallback" for `source: "fallback"`, and a bot that simply has no model set
 * is not in that state. `"fallback"` stays reserved for a key that did not
 * validate (unknown key, bad role, read failure).
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

const ROOT = join(import.meta.dirname, "..");
const scratch = mkdtempSync(join(tmpdir(), "crow-resolver-fb-"));
process.env.CROW_DATA_DIR = join(scratch, "data");
process.env.CROW_HOME = join(scratch, "home");
delete process.env.CROW_DB_PATH;
// No models.json: every loaded list below comes from the providers rows.
process.env.PI_MODELS_JSON = join(scratch, "no-such-models.json");
execFileSync(process.execPath, ["scripts/init-db.js"], { env: { ...process.env }, stdio: "pipe", cwd: ROOT });

const { test } = await import("node:test");
const { default: assert } = await import("node:assert/strict");
const { default: Database } = await import("better-sqlite3");
const { resolveModel, localFallbackKey, LOCAL_FALLBACK, splitKey } =
  await import("../scripts/pi-bots/model_resolver.mjs");

const DB_PATH = join(process.env.CROW_DATA_DIR, "crow.db");
const fb = splitKey(LOCAL_FALLBACK);

function withDb(fn) {
  const d = new Database(DB_PATH);
  d.pragma("busy_timeout = 10000");
  try { return fn(d); } finally { d.close(); }
}

/** Replace the providers rows: `[[id, [modelEntry, ...]], ...]`. */
function setProviders(providers) {
  withDb((d) => {
    d.prepare("DELETE FROM providers").run();
    for (const [id, models] of providers) {
      d.prepare("INSERT INTO providers (id, base_url, models, host, disabled) VALUES (?, ?, ?, 'local', 0)")
        .run(id, "http://127.0.0.1:9/v1", JSON.stringify(models));
    }
  });
}

// ---- localFallbackKey: pure ------------------------------------------------

test("localFallbackKey: the instance's own crow-local id wins", () => {
  assert.equal(localFallbackKey({ providers: { "crow-local": { models: [{ id: "new-id" }] } } }), "crow-local/new-id");
  // Only the FIRST entry is consulted: that is the one the instance leads with.
  assert.equal(localFallbackKey({ providers: { "crow-local": { models: [{ id: "first" }, { id: "second" }] } } }), "crow-local/first");
  // A model id may not carry a secondary slash: it stays a plain model id.
  assert.equal(localFallbackKey({ providers: { "crow-local": { models: [{ id: "new-id", name: "Qwen" }] } } }), "crow-local/new-id");
});

test("localFallbackKey: no usable crow-local model -> LOCAL_FALLBACK", () => {
  const cases = [
    ["no crow-local", { providers: { "crow-chat": { models: [{ id: "other" }] } } }],
    ["empty models array", { providers: { "crow-local": { models: [] } } }],
    ["models not an array", { providers: { "crow-local": { models: { id: "new-id" } } } }],
    ["first entry without id", { providers: { "crow-local": { models: [{ name: "Qwen" }] } } }],
    ["first entry with an empty id", { providers: { "crow-local": { models: [{ id: "" }] } } }],
    ["first entry with a non-string id", { providers: { "crow-local": { models: [{ id: 7 }] } } }],
    ["first entry null", { providers: { "crow-local": { models: [null] } } }],
    ["id with a slash", { providers: { "crow-local": { models: [{ id: "vendor/new-id" }] } } }],
    ["no providers at all", {}],
    ["null input", null],
    ["undefined input", undefined],
    ["not an object", "crow-local"],
  ];
  for (const [name, models] of cases) {
    assert.equal(localFallbackKey(models), LOCAL_FALLBACK, name);
  }
});

// ---- resolveModel: the fallback follows the loaded list ---------------------

test("no default model -> the instance's crow-local model, source=default", async () => {
  setProviders([["crow-local", [{ id: "new-local-id" }]]]);
  const r = await resolveModel({});
  assert.deepEqual(r, {
    provider: "crow-local",
    model: "new-local-id",
    key: "crow-local/new-local-id",
    escalated: false,
    source: "default",
    escalationRequestedButUnavailable: false,
  });
});

test("a def with no default served the historic id is still source=default", async () => {
  // Main's behaviour: defaultKey was the literal LOCAL_FALLBACK, so this case
  // reported "default" whenever the instance served that id. The key now comes
  // from the list, but the reported source is the same.
  setProviders([["crow-local", [{ id: "qwen3.6-35b-a3b" }]]]);
  const r = await resolveModel({});
  assert.equal(r.key, LOCAL_FALLBACK);
  assert.equal(r.source, "default");
});

test("an unknown default key -> the instance's crow-local model", async () => {
  setProviders([["crow-local", [{ id: "new-local-id" }]]]);
  const r = await resolveModel({ models: { default: "no-such-provider/no-such-model" } });
  assert.equal(r.key, "crow-local/new-local-id");
  assert.equal(r.source, "fallback");
  assert.equal(r.escalated, false);
});

test("a raw key that names the instance's crow-local model still resolves as the default", async () => {
  // The point of the change: the new id is served, so it validates.
  setProviders([["crow-local", [{ id: "new-local-id" }]]]);
  const r = await resolveModel({ models: { default: "crow-local/new-local-id" } });
  assert.equal(r.key, "crow-local/new-local-id");
  assert.equal(r.source, "default");
});

test("escalate requested with nothing usable -> the instance's crow-local model, flag set", async () => {
  setProviders([["crow-local", [{ id: "new-local-id" }]]]);
  const r = await resolveModel({ models: { default: "no-such-provider/no-such-model" } }, { escalate: true });
  assert.equal(r.key, "crow-local/new-local-id");
  assert.equal(r.source, "fallback");
  assert.equal(r.escalated, false);
  assert.equal(r.escalationRequestedButUnavailable, true);
});

test("with no crow-local entry the fallback is LOCAL_FALLBACK; an unknown default is source=fallback", async () => {
  setProviders([["crow-chat", [{ id: "qwen3.6-35b-a3b" }]]]);
  const r = await resolveModel({ models: { default: "no-such-provider/no-such-model" } });
  assert.deepEqual(r, {
    provider: fb.provider,
    model: fb.model,
    key: LOCAL_FALLBACK,
    escalated: false,
    source: "fallback",
    escalationRequestedButUnavailable: false,
  });
});

test("with no crow-local entry a def naming no default keeps main's source=fallback", async () => {
  // Main: defaultKey was the literal LOCAL_FALLBACK. With no `crow-local`
  // provider in the loaded list that key does not validate, so main fell to the
  // last-resort line and reported source: "fallback" (same key as before).
  // Nothing here changes it.
  setProviders([["crow-chat", [{ id: "qwen3.6-35b-a3b" }]]]);
  const r = await resolveModel({});
  assert.deepEqual(r, {
    provider: fb.provider,
    model: fb.model,
    key: LOCAL_FALLBACK,
    escalated: false,
    source: "fallback",
    escalationRequestedButUnavailable: false,
  });
});

test("crow-local with an unusable first model id leaves the fallback at LOCAL_FALLBACK", async () => {
  setProviders([["crow-local", [{ id: "vendor/new-local-id" }]]]);
  const r = await resolveModel({ models: { default: "no-such-provider/no-such-model" } });
  assert.equal(r.key, LOCAL_FALLBACK);
  assert.equal(r.source, "fallback");
});

test("a fresh install (nothing listed) still falls to LOCAL_FALLBACK without throwing", async () => {
  setProviders([]);
  const r = await resolveModel({});
  assert.equal(r.key, LOCAL_FALLBACK);
  assert.equal(r.source, "fallback");
});