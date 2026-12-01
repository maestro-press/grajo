/**
 * B2: the spawn's vouch refresh and Bot Builder's hint must agree.
 *
 * A contained spawn decides its provider doors INSIDE `new PiRpc`, and that
 * decision reads the local-model vouch cache synchronously. For a bash `auto`
 * classifier that is a RAW endpoint (the selection has no `providerId`), the
 * spawn's endpoint map (pi_contain_agent.mjs classifierEndpointRow) can adopt
 * the endpoint onto one of THIS instance's own rows — but only a row `doorRow`
 * vouches for. The vouch refresh targets (`bridge.mjs vouchTargetsFor`) used to
 * carry only named provider ids, so on a COLD cache the bridge judged that row
 * unvouched, dropped the classifier and rang the owner's bell, while the
 * gateway's already-warm cache showed the hint as ready: one selection, two
 * answers.
 *
 * The rule added here: for a raw-endpoint selection the targets also carry the
 * base URLs of the rows that COULD match — own, enabled, openai-compat, serving
 * the model, at the same normalized base URL — mapped by the endpoint map's own
 * helper so the two cannot drift. They are the only addresses added, and nothing
 * is dialled: this only fills the vouch snapshot those addresses are judged on.
 *
 * Env before the bridge is imported (its CROW_DB is resolved at module load):
 * a scratch CROW_HOME/CROW_DATA_DIR, no CROW_PI_SANDBOX, and this bot selected
 * for the contain tier.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import Database from "better-sqlite3";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const dir = mkdtempSync(join(tmpdir(), "crow-cls-vouch-targets-"));
process.env.CROW_HOME = join(dir, "home");
process.env.CROW_DATA_DIR = join(dir, "data");
mkdirSync(process.env.CROW_HOME, { recursive: true });
mkdirSync(process.env.CROW_DATA_DIR, { recursive: true });
// pi's own models.json: an absent file, so piProviderIdHere adds no provider id of its own.
process.env.PI_MODELS_JSON = join(dir, "pi-models.json");
const BOT = "cls-vouch-bot";
process.env.CROW_PI_CONTAIN_BOTS = BOT;
delete process.env.CROW_PI_SANDBOX;

const OWN_ID = "a".repeat(32);
const PEER_ID = "b".repeat(32);
const BUNDLE = "voice-bundle";
const MODEL = "qwen3.5-4b";
const SEL_URL = "http://127.0.0.1:18310/v1";
/** The same URL written with a trailing slash: the map compares it normalized. */
const SEL_URL_SLASH = SEL_URL + "/";

let conn, bridge, resetLocalModelVouchCache, classifierEndpointRow, classifierEndpointVouchTargets;
/** This instance's own id, as getOrCreateLocalInstanceId (the bridge's localInstanceId) mints it. */
let SELF_ID;

before(async () => {
  mkdirSync(join(process.env.CROW_HOME, "bundles", BUNDLE), { recursive: true });
  writeFileSync(join(process.env.CROW_HOME, "bundles", BUNDLE, "manifest.json"),
    JSON.stringify({ id: BUNDLE, category: "ai" }));
  // The endpoint map's own-host vouch check: this instance vouches the classifier port the
  // way a native runtime reservation does (a reservation in models/state.json), which is what
  // makes `raw-own` a row the map really adopts SEL_URL onto — the case B2 is about.
  mkdirSync(join(process.env.CROW_HOME, "models"), { recursive: true });
  writeFileSync(join(process.env.CROW_HOME, "models", "state.json"), JSON.stringify({
    reservations: { cls: { port: 18310, owner: { crowHome: process.env.CROW_HOME, pid: process.pid } } },
  }));
  execFileSync(process.execPath, ["scripts/init-db.js"], { env: { ...process.env }, stdio: "pipe", cwd: REPO });
  conn = new Database(join(process.env.CROW_DATA_DIR, "crow.db"));
  const { getOrCreateLocalInstanceId } = await import("../servers/gateway/instance-registry.js");
  SELF_ID = getOrCreateLocalInstanceId();
  const rows = [
    // The row a raw classifier endpoint at SEL_URL can be adopted onto.
    ["raw-own", SEL_URL, SELF_ID, 0, "openai-compat", [{ id: MODEL }], BUNDLE],
    // Everything below must NOT contribute a target.
    ["raw-peer", "http://127.0.0.1:18311/v1", PEER_ID, 0, "openai-compat", [{ id: MODEL }], BUNDLE],
    ["raw-disabled", "http://127.0.0.1:18312/v1", SELF_ID, 1, "openai-compat", [{ id: MODEL }], BUNDLE],
    ["raw-elsewhere", "http://127.0.0.1:18313/v1", SELF_ID, 0, "openai-compat", [{ id: MODEL }], BUNDLE],
    ["raw-other-model", "http://127.0.0.1:18314/v1", SELF_ID, 0, "openai-compat", [{ id: "other-model" }], BUNDLE],
    ["raw-anthropic", "http://127.0.0.1:18315/v1", SELF_ID, 0, "anthropic", [{ id: MODEL }], BUNDLE],
    // The turn's own provider row, for the providerId selection case.
    ["turn-row", "http://127.0.0.1:18316/v1", SELF_ID, 0, "openai-compat", [{ id: MODEL }], BUNDLE],
  ];
  const ins = conn.prepare("INSERT OR REPLACE INTO providers (id, base_url, host, bundle_id, provider_type, models, disabled, instance_id) VALUES (?,?,'local',?,?,?,?,?)");
  for (const [id, baseUrl, instanceId, disabled, type, models, bundleId] of rows) {
    ins.run(id, baseUrl, bundleId, type, JSON.stringify(models), disabled, instanceId);
  }
  bridge = await import("../scripts/pi-bots/bridge.mjs");
  ({ resetLocalModelVouchCache } = await import("../servers/gateway/models/local-model-servers.js"));
  ({ classifierEndpointRow, classifierEndpointVouchTargets } = await import("../scripts/pi-bots/pi_contain_agent.mjs"));
  resetLocalModelVouchCache();
});
after(() => { try { conn && conn.close(); } catch {} rmSync(dir, { recursive: true, force: true }); });

const row = (id, baseUrl, o = {}) => ({
  id, baseUrl, host: "local", bundleId: BUNDLE, provider_type: "openai-compat",
  models: [{ id: MODEL }], disabled: false, instance_id: OWN_ID, ...o,
});
const rawSel = (url = SEL_URL_SLASH) => ({ ok: true, providerId: null, url, model: MODEL, source: "setting-endpoint" });

// ─── the pure helper: exactly the rows the endpoint map would consider ───────
test("a raw endpoint's vouch targets are its candidate rows' base URLs, and nothing else", () => {
  const rows = [
    row("own", SEL_URL),                                              // included
    row("peer", "http://127.0.0.1:18311/v1", { instance_id: PEER_ID }), // another instance's row
    row("disabled", "http://127.0.0.1:18312/v1", { disabled: true }),
    row("elsewhere", "http://127.0.0.1:18313/v1"),
    row("other-model", "http://127.0.0.1:18314/v1", { models: [{ id: "other-model" }] }),
    row("anthropic", "http://127.0.0.1:18315/v1", { provider_type: "anthropic" }),
  ];
  assert.deepEqual(
    classifierEndpointVouchTargets({ url: SEL_URL_SLASH, model: MODEL, rows, ownInstanceId: OWN_ID }),
    [SEL_URL],
    "only the own, enabled, openai-compat row serving the model at this normalized URL",
  );
  // A row object that never carries the origin key is not a candidate: `ownRow`
  // trusts a NULL origin on a loopback row, and an absent key is not a stored NULL.
  const noKey = row("no-origin", SEL_URL);
  delete noKey.instance_id;
  assert.deepEqual(classifierEndpointVouchTargets({ url: SEL_URL, model: MODEL, rows: [noKey], ownInstanceId: OWN_ID }), []);
  // Two candidate rows at one address contribute one target, never a duplicate.
  assert.deepEqual(
    classifierEndpointVouchTargets({ url: SEL_URL, model: MODEL, rows: [row("own", SEL_URL), row("own2", SEL_URL)], ownInstanceId: OWN_ID }),
    [SEL_URL],
  );
  // Not a URL at all: nothing to warm.
  assert.deepEqual(classifierEndpointVouchTargets({ url: "not a url", model: MODEL, rows: [row("own", SEL_URL)], ownInstanceId: OWN_ID }), []);
});

test("the warmed addresses are exactly the row the endpoint map adopts the endpoint onto", () => {
  // The map's pick and the warmed address come from one rule, so a target can never
  // name a row the map would refuse (or miss the row it would take).
  const skipping = [row("peer", "http://127.0.0.1:18311/v1", { instance_id: PEER_ID }), row("own", SEL_URL)];
  const picked = classifierEndpointRow({ url: SEL_URL, model: MODEL, rows: skipping, ownInstanceId: OWN_ID });
  assert.equal(picked && picked.id, "own");
  assert.deepEqual(classifierEndpointVouchTargets({ url: SEL_URL, model: MODEL, rows: skipping, ownInstanceId: OWN_ID }), [picked.baseUrl]);
  // No candidate: no pick, no target.
  assert.equal(classifierEndpointRow({ url: SEL_URL, model: MODEL, rows: [row("peer", SEL_URL, { instance_id: PEER_ID })], ownInstanceId: OWN_ID }), null);
  assert.deepEqual(classifierEndpointVouchTargets({ url: SEL_URL, model: MODEL, rows: [row("peer", SEL_URL, { instance_id: PEER_ID })], ownInstanceId: OWN_ID }), []);
});

// ─── the spawn's own target list (the real helper the bridge primes with) ────
test("a contained spawn with a RAW endpoint classifier primes that row's address", () => {
  const opts = {
    def: { permission_policy: { bash: "auto" } },
    botId: BOT,
    resolved: { provider: "no-such-row", model: MODEL, key: "no-such-row/" + MODEL },
    botClassifier: rawSel(),
  };
  assert.deepEqual(bridge.vouchTargetsFor(opts), [SEL_URL],
    "the map's candidate row is primed, even though the selection names no provider id");
});

test("a contained spawn with a NAMED provider classifier keeps exactly its previous targets", () => {
  const opts = {
    def: { permission_policy: { bash: "auto" } },
    botId: BOT,
    resolved: { provider: "turn-row", model: MODEL, key: "turn-row/" + MODEL },
    // The selection names a row and points at an address the map would otherwise match.
    botClassifier: { ok: true, providerId: "turn-row", url: SEL_URL, model: MODEL, source: "setting-endpoint" },
  };
  assert.deepEqual(bridge.vouchTargetsFor(opts), ["http://127.0.0.1:18316/v1"],
    "a named row is judged by its own id: no endpoint-map target is added");
});

test("an uncontained spawn primes nothing, as before", () => {
  process.env.CROW_PI_SANDBOX = "off";
  try {
    const opts = { botId: BOT, resolved: { provider: "no-such-row", model: MODEL, key: "no-such-row/" + MODEL }, botClassifier: rawSel() };
    assert.deepEqual(bridge.vouchTargetsFor(opts), []);
  } finally { delete process.env.CROW_PI_SANDBOX; }
});