/**
 * A CONTAINED bot's bash "auto" safety classifier.
 *
 * The classifier is a model URL pi-lab fetches on its own, and a contained
 * bot reaches exactly one host port (its own gateway's) and there only the
 * door paths. So the block the bridge hands pi-lab must ride the same
 * /llm/p door the generated models.json uses — a provider row's door, or a
 * /llm/p door the operator named — and anything else is dropped, leaving
 * pi-lab to ask every command in a live chat and refuse it unattended.
 * An UNCONTAINED spawn keeps the raw endpoint (asserted end to end below).
 *
 * `pi-scratch-home` first: that uncontained PiRpc still builds its hideFiles
 * from every Crow home on the host (the operator's real ~/.crow included), so
 * HOME must be scratch before bridge.mjs is imported.
 */
import "./helpers/pi-scratch-home.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { containedClassifierBlock, CONTAINED_CLASSIFIER_NO_DOOR, classifierEndpointForeignRows, classifierEndpointRow } from "../scripts/pi-bots/pi_contain_agent.mjs";
import { resetLocalModelVouchCache } from "../servers/gateway/models/local-model-servers.js";
import { isDoorPath } from "../servers/shared/bot-doors.js";

// `doorRow` also asks the cached own-host vouch: a row whose address is this
// machine needs a model server Crow knows about (models/local-model-servers.js).
// The fixture rows below are loopback stubs, so this instance's home vouches 18299
// the way a native runtime does: a reservation in models/state.json.
const HOME = mkdtempSync(join(tmpdir(), "crow-classifier-home-"));
process.env.CROW_HOME = HOME;
mkdirSync(join(HOME, "models"), { recursive: true });
writeFileSync(join(HOME, "models", "state.json"), JSON.stringify({ reservations: { voice: { port: 18299, owner: { crowHome: HOME, pid: process.pid } } } }));
resetLocalModelVouchCache();

// An uncontained spawn, for the unchanged-block case. Set before the bridge is
// imported (lazily, below), like the other spawn tests do.
process.env.CROW_PI_SANDBOX = "off";

const GW = 3001;
const doorOf = (rowId) => `http://127.0.0.1:${GW}/llm/p/${encodeURIComponent(rowId)}/v1`;
const BLOCK = { url: "http://127.0.0.1:18299/v1", model: "qwen3.5-4b", timeout_ms: 6000 };
// A row the provider door forwards for (a bundle row), and one it does not
// (a plain LAN endpoint: doorKindOf calls it "unmanaged", so /llm/p refuses it).
const bundleRow = (o = {}) => ({ id: "crow-voice", baseUrl: "http://127.0.0.1:18299/v1", bundleId: "crow-voice-bundle",
  provider_type: "openai-compat", models: [{ id: "qwen3.5-4b" }], disabled: false, ...o });
const lanRow = (o = {}) => ({ id: "plain-lan", baseUrl: "http://192.168.13.7:8099/v1", bundleId: null, gpuPolicy: null,
  provider_type: "openai-compat", models: [{ id: "qwen3.5-4b" }], disabled: false, ...o });
const sel = (o = {}) => ({ ok: true, providerId: null, model: "qwen3.5-4b", url: BLOCK.url, source: "auto", ...o });
const quiet = { log: () => {} };

test("a contained bot's provider classifier goes through its provider door", () => {
  const out = containedClassifierBlock(BLOCK, sel({ providerId: "crow-voice" }), { gatewayPort: GW, rows: [bundleRow(), lanRow()], ...quiet });
  assert.deepEqual(out, { url: doorOf("crow-voice"), model: "qwen3.5-4b", timeout_ms: 6000 }, "the model stays; only the URL moves");
  // The selection names an exact row id: a case-folded look-alike is never stood in.
  const folded = containedClassifierBlock(BLOCK, sel({ providerId: "CROW-VOICE" }), { gatewayPort: GW, rows: [bundleRow()], ...quiet });
  assert.equal(folded, null, "no exact row: the classifier is dropped");
});

test("an operator endpoint on another host is moved to this gateway's door, and that is logged", () => {
  const lines = [];
  const out = containedClassifierBlock({ ...BLOCK, url: "http://192.0.2.20:3001/llm/p/crow-voice/v1" }, sel({ providerId: null, source: "setting-endpoint" }), { gatewayPort: GW, rows: [bundleRow()], log: (l) => lines.push(l) });
  assert.equal(out.url, doorOf("crow-voice"));
  assert.ok(lines.some((l) => l.includes("host was moved")), JSON.stringify(lines));
});

test("an operator door endpoint is rewritten to this gateway's door", () => {
  const block = { ...BLOCK, url: "http://100.64.20.9:3001/llm/p/crow-voice/v1" };
  const out = containedClassifierBlock(block, sel(), { gatewayPort: GW, rows: [], ...quiet });
  assert.deepEqual(out, { url: doorOf("crow-voice"), model: "qwen3.5-4b", timeout_ms: 6000 });
});

test("a non-door endpoint drops the classifier in a contained bot, with the fixed log line", () => {
  const fixed = "[pi-bots] bash=auto: the safety classifier is not reachable from a contained bot (not a provider door), so commands will be asked (live chat) or refused (unattended)";
  assert.equal(CONTAINED_CLASSIFIER_NO_DOOR, fixed);
  const logs = [];
  assert.equal(containedClassifierBlock(BLOCK, sel(), { gatewayPort: GW, rows: [bundleRow()], log: (l) => logs.push(l) }), null);
  assert.deepEqual(logs, [fixed]);
  // Neither is a bare /llm/v1 or a cloud door a provider door: the rewrite
  // never builds a /llm/c URL (the selection already refuses cloud). A door
  // path that would need a percent-escape after the rewrite is refused by the
  // relay itself, so it is dropped here too.
  for (const url of ["http://100.64.20.9:3001/llm/v1", "http://100.64.20.9:3001/llm/c/qwen-cloud/v1", "http://100.64.20.9:3001/llm/p/a%20b/v1"]) {
    const seen = [];
    assert.equal(containedClassifierBlock({ ...BLOCK, url }, sel(), { gatewayPort: GW, rows: [], log: (l) => seen.push(l) }), null, url);
    assert.deepEqual(seen, [fixed], url);
  }
});

test("a row with no provider door drops the classifier", () => {
  const logs = [];
  const log = (l) => logs.push(l);
  assert.equal(containedClassifierBlock(BLOCK, sel({ providerId: "plain-lan" }), { gatewayPort: GW, rows: [lanRow()], log }), null);
  // a provider the rows do not carry (the DB read failed, or the row is gone)
  assert.equal(containedClassifierBlock(BLOCK, sel({ providerId: "gone" }), { gatewayPort: GW, rows: [bundleRow()], log }), null);
  // a door exists but speaks another API than the classifier's chat-completions
  assert.equal(containedClassifierBlock(BLOCK, sel({ providerId: "crow-voice" }), { gatewayPort: GW, rows: [bundleRow({ provider_type: "anthropic" })], log }), null);
  assert.deepEqual(logs, [CONTAINED_CLASSIFIER_NO_DOOR, CONTAINED_CLASSIFIER_NO_DOOR, CONTAINED_CLASSIFIER_NO_DOOR]);
});

test("isDoorPath accepts the classifier URL path", () => {
  const viaRow = containedClassifierBlock(BLOCK, sel({ providerId: "crow-voice" }), { gatewayPort: GW, rows: [bundleRow()], ...quiet });
  assert.equal(isDoorPath(new URL(viaRow.url).pathname), true);
  const viaEndpoint = containedClassifierBlock({ ...BLOCK, url: "http://100.64.20.9:3001/llm/p/crow-voice/v1" }, sel(), { gatewayPort: GW, rows: [], ...quiet });
  assert.equal(isDoorPath(new URL(viaEndpoint.url).pathname), true);
  // the raw provider endpoint is NOT a door: that is why the rewrite exists
  assert.equal(isDoorPath(new URL(BLOCK.url).pathname), false);
});

async function spawnedClassifier(botClassifier) {
  const { PiRpc } = await import("../scripts/pi-bots/bridge.mjs");
  const dir = mkdtempSync(join(tmpdir(), "crow-contain-cls-"));
  mkdirSync(join(dir, "sessions"), { recursive: true });
  const out = join(dir, "policy.json");
  const stub = join(dir, "stub-pi.mjs");
  writeFileSync(stub, [
    'import { writeFileSync } from "node:fs";',
    `writeFileSync(${JSON.stringify(out)}, process.env.PI_BOT_PERMISSION_POLICY || "");`,
    "setTimeout(() => process.exit(0), 20);",
  ].join("\n"));
  const pi = new PiRpc({
    def: { permission_policy: { bash: "auto", write_paths: [] } },
    sessionDir: dir, resolved: { provider: "p", model: "m", key: "p/m" },
    nodeBin: process.execPath, cliPath: stub, botClassifier,
    extraEnv: { PI_BOT_INTERACTIVE: "1" },
  });
  await new Promise((r) => pi.proc.on("exit", r));
  await new Promise((r) => setTimeout(r, 20));
  return JSON.parse(readFileSync(out, "utf8"));
}

test("an uncontained bot's classifier is unchanged", async () => {
  assert.equal(process.env.CROW_PI_SANDBOX, "off");
  // A provider-row classifier (the shape the contain rewrite acts on) stays the
  // raw endpoint when the spawn is not contained — no door, no DB read.
  const policy = await spawnedClassifier(sel({ providerId: "crow-voice" }));
  assert.equal(policy.bash, "auto");
  assert.deepEqual(policy.classifier, { url: BLOCK.url, model: "qwen3.5-4b", timeout_ms: 6000 });
});

test("the bridge applies the rewrite only to a contained spawn", () => {
  // The contained decision is made before the policy env is built, and the
  // helper is reached only inside it (a contained spawn cannot fetch a raw
  // endpoint; an uncontained one must keep it).
  const src = readFileSync(new URL("../scripts/pi-bots/bridge.mjs", import.meta.url), "utf8");
  assert.match(src, /if \(block && containedSpawn\) \{\s*block = containedClassifierBlock\(block, opts\.botClassifier/);
});

// ─── a RAW endpoint classifier: map it to this instance's own door row ────────
//
// The diagnosed live-install case: `bot_safety_classifier` holds a raw endpoint
// ({"url":"http://<addr>:8011/v1","model":"qwen3.5-4b"}), so the selection has
// providerId null. The bridge's rows (providerRowToObject) carry `instance_id`
// always, so a raw endpoint that IS one of this instance's own door-eligible,
// vouched rows can ride that row's /llm/p door instead of being dropped.

const OWN_ID = "a".repeat(32);
const PEER_ID = "b".repeat(32);
/** A row as the bridge reads it: camelCase, plus the origin every row carries. */
const ownDoorRow = (o = {}) => ({ ...bundleRow(), instance_id: OWN_ID, ...o });
const endpointSel = (o = {}) => sel({ source: "setting-endpoint", ...o });
/** A recorder for the owner-notice seam. */
const bellSeam = () => { const hits = []; return { hits, onUnreachable: () => { hits.push(1); } }; };

test("a raw classifier endpoint maps to this instance's own vouched row's door", () => {
  const out = containedClassifierBlock(BLOCK, endpointSel(), {
    gatewayPort: GW, rows: [ownDoorRow()], ownInstanceId: OWN_ID, ...quiet,
  });
  assert.deepEqual(out, { url: doorOf("crow-voice"), model: "qwen3.5-4b", timeout_ms: 6000 },
    "the model stays; the URL becomes this gateway's door for the matching row");
  assert.equal(isDoorPath(new URL(out.url).pathname), true);
  // The row need not be the first one, and an unrelated row changes nothing.
  const later = containedClassifierBlock(BLOCK, endpointSel(), {
    gatewayPort: GW, rows: [lanRow({ instance_id: OWN_ID }), ownDoorRow()], ownInstanceId: OWN_ID, ...quiet,
  });
  assert.equal(later.url, doorOf("crow-voice"));
});

test("the endpoint map keeps every rule: own, enabled, door-eligible, vouched, OpenAI-shaped, serving the model", () => {
  const cases = {
    "another instance's row": { rows: [ownDoorRow({ instance_id: PEER_ID })], block: BLOCK },
    "a synced row with no origin at all": { rows: [bundleRow()], block: BLOCK },
    "a disabled row": { rows: [ownDoorRow({ disabled: true })], block: BLOCK },
    "a row no provider door serves": { rows: [{ ...lanRow(), instance_id: OWN_ID }], block: BLOCK },
    "an own-host row nothing vouches for": {
      rows: [ownDoorRow({ id: "unvouched", baseUrl: "http://127.0.0.1:18298/v1" })],
      block: { ...BLOCK, url: "http://127.0.0.1:18298/v1" },
    },
    "a row that does not serve the model": { rows: [ownDoorRow({ models: [{ id: "other-model" }] })], block: BLOCK },
    "a row that speaks another API than chat-completions": { rows: [ownDoorRow({ provider_type: "anthropic" })], block: BLOCK },
  };
  for (const [name, { rows, block }] of Object.entries(cases)) {
    const logs = [];
    const bell = bellSeam();
    const out = containedClassifierBlock(block, endpointSel(), {
      gatewayPort: GW, rows, ownInstanceId: OWN_ID, log: (l) => logs.push(l), onUnreachable: bell.onUnreachable,
    });
    assert.equal(out, null, name);
    assert.deepEqual(logs, [CONTAINED_CLASSIFIER_NO_DOOR], name);
    assert.equal(bell.hits.length, 1, name + ": the owner notice is requested");
  }
});

test("two own matching rows are ambiguous: no door, and the owner notice is requested", () => {
  const bell = bellSeam();
  const out = containedClassifierBlock(BLOCK, endpointSel(), {
    gatewayPort: GW, rows: [ownDoorRow(), ownDoorRow({ id: "second-voice" })], ownInstanceId: OWN_ID, ...quiet,
    onUnreachable: bell.onUnreachable,
  });
  assert.equal(out, null, "two rows serve that address: never pick one arbitrarily");
  assert.equal(bell.hits.length, 1);
  // One of the two is not door-eligible: exactly one match, so the door is built.
  const one = containedClassifierBlock(BLOCK, endpointSel(), {
    gatewayPort: GW, rows: [ownDoorRow({ id: "second-voice", bundleId: null, gpuPolicy: null }), ownDoorRow()],
    ownInstanceId: OWN_ID, ...quiet,
  });
  assert.equal(one.url, doorOf("crow-voice"));
});

test("the endpoint map compares scheme, host, port and path — only a trailing slash is ignored", () => {
  const rows = [ownDoorRow()];
  const match = (url) => containedClassifierBlock({ ...BLOCK, url }, endpointSel(), {
    gatewayPort: GW, rows, ownInstanceId: OWN_ID, ...quiet,
  });
  assert.equal(match("http://127.0.0.1:18299/v1/").url, doorOf("crow-voice"), "a trailing slash still matches");
  assert.equal(match("http://127.0.0.1:18299/v1").url, doorOf("crow-voice"));
  for (const url of [
    "http://127.0.0.1:18298/v1",        // another port
    "http://localhost:18299/v1",        // another host spelling
    "http://127.0.0.1:18299/v2",        // another path
    "https://127.0.0.1:18299/v1",       // another scheme
  ]) assert.equal(match(url), null, url);
});

test("a named provider and an existing door URL are decided exactly as before (the map is not consulted)", () => {
  // Two rows would make the endpoint map ambiguous, the named-provider branch does not care.
  const rows = [ownDoorRow(), ownDoorRow({ id: "second-voice" })];
  const bell = bellSeam();
  const named = containedClassifierBlock(BLOCK, sel({ providerId: "crow-voice" }), {
    gatewayPort: GW, rows, ownInstanceId: OWN_ID, ...quiet, onUnreachable: bell.onUnreachable,
  });
  assert.equal(named.url, doorOf("crow-voice"));
  const door = containedClassifierBlock({ ...BLOCK, url: "http://100.64.20.9:3001/llm/p/crow-voice/v1" }, sel(), {
    gatewayPort: GW, rows, ownInstanceId: OWN_ID, ...quiet, onUnreachable: bell.onUnreachable,
  });
  assert.equal(door.url, doorOf("crow-voice"));
  assert.deepEqual(bell.hits, [], "neither path was unreachable");
});

test("a row object that carries no instance_id key never maps (an absent origin is not a stored NULL)", () => {
  // providerRowToObject always sets the key, so this is the hand-built / partially
  // selected row object. `ownRow` trusts a NULL/empty origin on a LOOPBACK row (a local
  // seed), so a row that never selected the column must not read as one — the map
  // refuses it instead of adopting the endpoint onto a row it cannot vouch for.
  const noKey = ownDoorRow();
  delete noKey.instance_id;
  assert.equal(Object.prototype.hasOwnProperty.call(noKey, "instance_id"), false);
  const logs = [];
  const bell = bellSeam();
  assert.equal(containedClassifierBlock(BLOCK, endpointSel(), {
    gatewayPort: GW, rows: [noKey], ownInstanceId: OWN_ID, log: (l) => logs.push(l), onUnreachable: bell.onUnreachable,
  }), null);
  assert.deepEqual(logs, [CONTAINED_CLASSIFIER_NO_DOOR]);
  assert.equal(bell.hits.length, 1, "the drop is still an owner notice");
  // The stored-NULL origin is the case that IS trusted: a loopback local seed still maps.
  const seeded = containedClassifierBlock(BLOCK, endpointSel(), {
    gatewayPort: GW, rows: [ownDoorRow({ instance_id: null })], ownInstanceId: OWN_ID, ...quiet,
  });
  assert.equal(seeded.url, doorOf("crow-voice"));
});

test("a failing owner notice never fails the drop, and a rejected one is not left unhandled", async () => {
  const thrown = containedClassifierBlock(BLOCK, endpointSel(), {
    gatewayPort: GW, rows: [], ownInstanceId: OWN_ID, ...quiet,
    onUnreachable: () => { throw new Error("no db"); },
  });
  assert.equal(thrown, null, "a throwing notice swallows: the classifier is still dropped, the spawn goes on");
  const rejected = containedClassifierBlock(BLOCK, endpointSel(), {
    gatewayPort: GW, rows: [], ownInstanceId: OWN_ID, ...quiet,
    onUnreachable: () => Promise.reject(new Error("no db")),
  });
  assert.equal(rejected, null);
  await new Promise((r) => setTimeout(r, 10));
});

// ─── the endpoint map's FOREIGN rows: which hint Bot Builder shows ─────────────
//
// Bot Builder says "no model on the Models page is served there" — wrong when the
// address IS stood for by a row that matches in every way except that it is not
// this instance's own (another instance's instance_id). classifierEndpointForeignRows
// answers that question with the endpoint map's own filters MINUS the own-row check,
// so the answer cannot drift from the map. It only chooses the hint's wording: the
// mapping (classifierEndpointRow / containedClassifierDoorId) is unchanged.

test("classifierEndpointForeignRows: the endpoint map's filters minus the own-row check", () => {
  const ask = (row, extra = {}) => classifierEndpointForeignRows({ url: BLOCK.url, model: "qwen3.5-4b", rows: [row], ownInstanceId: OWN_ID, ...extra });
  const peer = ownDoorRow({ instance_id: PEER_ID });
  assert.deepEqual(ask(peer).map((r) => r.id), ["crow-voice"], "another instance's matching row is foreign");
  assert.equal(classifierEndpointRow({ url: BLOCK.url, model: "qwen3.5-4b", rows: [peer], ownInstanceId: OWN_ID }), null,
    "the mapping is unchanged: a foreign-only endpoint still maps no door");
  // This instance's own row is never "foreign" — the map already answers that case.
  assert.deepEqual(ask(ownDoorRow()), []);
  // A stored-NULL origin on a loopback row IS this instance's own local seed.
  assert.deepEqual(ask(ownDoorRow({ instance_id: null })), []);
  // A row object that never selected the origin column cannot be called another
  // instance's either (fail closed, exactly as the map does).
  const noKey = ownDoorRow();
  delete noKey.instance_id;
  assert.deepEqual(ask(noKey), []);
  // Door eligibility / the own-host vouch do NOT decide the TEXT: a row with no
  // provider door, and a row at an unvouched own-host port, both still "serve" it.
  assert.equal(ask(ownDoorRow({ id: "plain", instance_id: PEER_ID, bundleId: null, gpuPolicy: null })).length, 1);
  assert.equal(ask(
    ownDoorRow({ id: "unvouched", instance_id: PEER_ID, baseUrl: "http://127.0.0.1:18298/v1" }),
    { url: "http://127.0.0.1:18298/v1" },
  ).length, 1);
  // Every other rule of the map still holds.
  assert.deepEqual(ask(ownDoorRow({ instance_id: PEER_ID, disabled: true })), [], "a disabled row serves nothing");
  assert.deepEqual(ask(ownDoorRow({ instance_id: PEER_ID, provider_type: "anthropic" })), [], "not a chat-completions shape");
  assert.deepEqual(ask(ownDoorRow({ instance_id: PEER_ID, models: [{ id: "other-model" }] })), [], "does not serve the model");
  assert.deepEqual(ask(ownDoorRow({ instance_id: PEER_ID, baseUrl: "http://127.0.0.1:18298/v1" })), [], "another port");
  assert.deepEqual(ask(peer, { model: "other-model" }), [], "the classifier's model is required");
  assert.deepEqual(classifierEndpointForeignRows({ url: "not a url", model: "qwen3.5-4b", rows: [peer] }), [], "an unusable endpoint has none");
  // A trailing slash still matches (the map's URL key), and several foreign rows are all answers.
  assert.equal(ask({ ...peer, baseUrl: "http://127.0.0.1:18299/v1/" }).length, 1);
  assert.equal(classifierEndpointForeignRows({
    url: BLOCK.url, model: "qwen3.5-4b", ownInstanceId: OWN_ID,
    rows: [peer, ownDoorRow({ id: "second-peer", instance_id: "c".repeat(32) }), ownDoorRow()],
  }).length, 2, "own rows are filtered out, every foreign match is returned");
});