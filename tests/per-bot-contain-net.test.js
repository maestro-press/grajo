// Bot network closure, step 1: a per-bot `contain_net: true` (MAC'd definition key) keeps the
// CLOSED network (the egress relay, no host network) for that bot even while the operator env
// keeps CROW_PI_CONTAIN_NET=off. Every other bot is unchanged; with the env unset the key changes
// nothing. The value is read only from the definition loadBot verified.
import "./helpers/pi-scratch-home.mjs";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createServer as createHttpServer } from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync, readlinkSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { probePiSandbox, _resetPiSandboxForTest } from "../scripts/pi-bots/pi_sandbox.mjs";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const INST = mkdtempSync(join(tmpdir(), "crow-pbcn-inst-"));
process.env.CROW_HOME = join(INST, "home");
process.env.CROW_DATA_DIR = join(INST, "data");
process.env.CROW_TASKS_DB_PATH = join(INST, "data", "tasks.db");
delete process.env.CROW_DB_PATH;
mkdirSync(process.env.CROW_HOME, { recursive: true });
mkdirSync(process.env.CROW_DATA_DIR, { recursive: true });
writeFileSync(join(process.env.CROW_DATA_DIR, "instance-id"), "0123456789abcdef0123456789abcdef", { mode: 0o600 });

// The contain tier's agent dir is door-only, so the spawn needs a vouched provider row (the same
// fixture tests/pi-contain-net.test.js uses: a native-runtime reservation naming our own pid).
const DOOR_ROW = "pbcn-test-local";
const DOOR_PORT = 18298;
mkdirSync(join(process.env.CROW_HOME, "models"), { recursive: true });
writeFileSync(join(process.env.CROW_HOME, "models", "state.json"),
  JSON.stringify({ reservations: { "pbcn-test-door": { port: DOOR_PORT, owner: { pid: process.pid } } } }));

const SAVED = Object.fromEntries(["CROW_PI_CONTAIN_NET", "CROW_PI_CONTAIN_BOTS", "CROW_PI_CONTAIN_EXCLUDE", "PI_CODING_AGENT_DIR", "CROW_GATEWAY_PORT", "CROW_PI_SANDBOX"]
  .map((k) => [k, process.env[k]]));
const servers = [];
let db;
before(async () => {
  execFileSync(process.execPath, ["scripts/init-db.js"], { env: { ...process.env }, stdio: "pipe", cwd: REPO, timeout: 120_000 });
  const [{ CROW_DB }, { default: Database }] = await Promise.all([import("../scripts/pi-bots/bridge.mjs"), import("better-sqlite3")]);
  const conn = new Database(CROW_DB);
  try {
    conn.prepare("INSERT OR REPLACE INTO providers (id, base_url, models, host, disabled, bundle_id) VALUES (?, ?, ?, 'local', 0, ?)")
      .run(DOOR_ROW, `http://127.0.0.1:${DOOR_PORT}/v1`, JSON.stringify([{ id: "m" }]), "pbcn-test-bundle");
  } finally { conn.close(); }
  const { createDbClient } = await import("../servers/db.js");
  db = createDbClient(CROW_DB);
});
after(() => {
  for (const s of servers) s.close();
  try { db && db.close && db.close(); } catch { /* closed */ }
  for (const [k, v] of Object.entries(SAVED)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  rmSync(INST, { recursive: true, force: true });
});

function withNetEnv(value, fn) {
  const saved = process.env.CROW_PI_CONTAIN_NET;
  if (value === undefined) delete process.env.CROW_PI_CONTAIN_NET; else process.env.CROW_PI_CONTAIN_NET = value;
  try { return fn(); } finally {
    if (saved === undefined) delete process.env.CROW_PI_CONTAIN_NET; else process.env.CROW_PI_CONTAIN_NET = saved;
  }
}

// ---- the decision -----------------------------------------------------------------------------

test("env off + contain_net: true → the closed network (relay inputs, served on the gateway port)", async () => {
  const { containNetInputs } = await import("../scripts/pi-bots/bridge.mjs");
  withNetEnv("off", () => {
    const on = containNetInputs({ def: { contain_net: true, permission_policy: { egress: ["api.example.com"] } } });
    assert.ok(on && on.gatewayPort > 0, "closed network inputs");
    assert.deepEqual(on.loopbackPorts, [on.gatewayPort]);
    assert.deepEqual(on.egressAllow, ["api.example.com"], "the def's egress list still narrows it");
  });
  withNetEnv("OFF", () => assert.ok(containNetInputs({ def: { contain_net: true } }), "case-insensitive env"));
});

test("env off + key absent, false, a string, 1 or nested → the host network, unchanged", async () => {
  const { containNetInputs } = await import("../scripts/pi-bots/bridge.mjs");
  withNetEnv("off", () => {
    for (const def of [{}, null, undefined, { contain_net: false }, { contain_net: "true" }, { contain_net: 1 },
      { contain_net: [true] }, { permission_policy: { contain_net: true } }, [true]]) {
      assert.equal(containNetInputs({ def }), null, "host network for " + JSON.stringify(def));
    }
  });
});

test("env unset → closed for every bot, as today; the key changes nothing", async () => {
  const { containNetInputs } = await import("../scripts/pi-bots/bridge.mjs");
  withNetEnv(undefined, () => {
    const a = containNetInputs({ def: { contain_net: true } });
    const b = containNetInputs({ def: {} });
    assert.ok(a && b);
    assert.deepEqual(a, b, "identical inputs with or without the key");
  });
});

test("containNetDecision names the reason (operator log only)", async () => {
  const { containNetDecision, defOptsIntoContainNet } = await import("../servers/shared/contain-net-flag.js");
  assert.deepEqual(containNetDecision({ contain_net: true }, {}), { closed: true, reason: "default" });
  assert.deepEqual(containNetDecision({ contain_net: true }, { CROW_PI_CONTAIN_NET: "off" }), { closed: true, reason: "contain_net" });
  assert.deepEqual(containNetDecision({}, { CROW_PI_CONTAIN_NET: "off" }), { closed: false, reason: "env-off" });
  assert.equal(defOptsIntoContainNet({ contain_net: "true" }), false);
});

// ---- the value comes only from the verified definition ----------------------------------------

test("loadBot: a sealed def carries the key through; an unverified def with the key is refused (never spawned)", async () => {
  const { writeBotDef } = await import("../servers/shared/bot-def-store.js");
  const { writeBotDefEraState } = await import("../servers/shared/bot-def-mac.js");
  const { loadBot } = await import("../scripts/pi-bots/bridge.mjs");
  await writeBotDef(db, { bot_id: "pbcn-sealed", display_name: "S", definition: { system_prompt: "x", contain_net: true },
    enabled: 1, project_id: null, mode: "insert" });
  await writeBotDef(db, { bot_id: "pbcn-tamper", display_name: "T", definition: { system_prompt: "x" },
    enabled: 1, project_id: null, mode: "insert" });
  writeBotDefEraState("converted");
  assert.equal(loadBot("pbcn-sealed").def.contain_net, true);
  // A contained bot's own write (crow.db is bound read-write) adds the key under the MAC: refused.
  await db.execute({ sql: "UPDATE pi_bot_defs SET definition=? WHERE bot_id='pbcn-tamper'",
    args: [JSON.stringify({ system_prompt: "x", contain_net: true })] });
  assert.throws(() => loadBot("pbcn-tamper"), /could not be verified/);
});

// ---- writers ----------------------------------------------------------------------------------

test("a paired peer cannot set contain_net", async () => {
  const { applyPeerPatch, PATCHABLE_FIELDS } = await import("../servers/gateway/bot-federation.js");
  assert.ok(!PATCHABLE_FIELDS.includes("contain_net"));
  assert.throws(() => applyPeerPatch({ system_prompt: "x" }, { contain_net: true }), /not patchable/);
  assert.throws(() => applyPeerPatch({ system_prompt: "x", contain_net: true }, { contain_net: false }), /not patchable/);
  // A permitted patch leaves the owner's key as it was.
  const merged = applyPeerPatch({ system_prompt: "x", contain_net: true }, { system_prompt: "y" });
  assert.equal(merged.contain_net, true);
});

test("partial writers keep contain_net (a Bot Builder section save, a voice-editor save); the wizard does not create it", async () => {
  const { writeBotDef } = await import("../servers/shared/bot-def-store.js");
  const { handleBotBuilderPost } = await import("../servers/gateway/dashboard/panels/bot-builder/api-handlers.js");
  const { rowRev } = await import("../servers/gateway/dashboard/panels/bot-builder/def-adapter.js");
  const { voiceRev } = await import("../servers/gateway/dashboard/panels/bot-builder/voice-bot-editor.js");
  const { voiceBotDefinition } = await import("../servers/shared/voice-bot.js");
  const { handleWizardCreate } = await import("../servers/gateway/dashboard/panels/bot-builder/wizard.js");
  const rowOf = async (id) => (await db.execute({ sql: "SELECT bot_id, display_name, enabled, definition, project_id FROM pi_bot_defs WHERE bot_id=?", args: [id] })).rows[0];
  const defOf = async (id) => JSON.parse((await rowOf(id)).definition);
  const post = async (body) => {
    const res = { redirected: null, headersSent: false, redirectAfterPost(u) { this.redirected = u; this.headersSent = true; } };
    await handleBotBuilderPost({ body, headers: {} }, res, { db });
    return res.redirected;
  };

  await writeBotDef(db, { bot_id: "pbcn-adv", display_name: "A", definition: { system_prompt: "keep", contain_net: true },
    enabled: 1, project_id: null, ownerFullReplace: true, mode: "insert" });
  const url = await post({ action: "save_advanced", bot_id: "pbcn-adv", def_rev: rowRev(await rowOf("pbcn-adv")),
    adv_section: "helpers", multi_agent: "on", multi_agent__was: "off" });
  assert.ok(!new URL(url, "http://x").searchParams.get("error"), url);
  const adv = await defOf("pbcn-adv");
  assert.equal(adv.permission_policy.multi_agent, true, "the section save landed");
  assert.equal(adv.contain_net, true, "and kept the key");

  const vdef = voiceBotDefinition({ preset: "fast_local", fastKey: "crow-voice/qwen3.5-4b" });
  vdef.contain_net = true;
  await db.execute({ sql: "INSERT OR REPLACE INTO providers (id, base_url, host, models, disabled) VALUES (?,?,?,?,0)",
    args: ["crow-voice", "http://127.0.0.1:9/v1", "local", JSON.stringify([{ id: "qwen3.5-4b", name: "Q" }])] });
  await writeBotDef(db, { bot_id: "crow.voice", definition: vdef, display_name: "Crow", enabled: 1, project_id: null, ownerFullReplace: true, mode: "insert" });
  const vurl = await post({ action: "voice_bot_save", bot_id: "crow.voice", rev: voiceRev(await rowOf("crow.voice")),
    display_name: "Crow", system_prompt: "p", fast_voice_model: "crow-voice/qwen3.5-4b", escalation: "default",
    tts_profile_id: "", stt_profile_id: "", memory_tools: "on", enabled: "on" });
  assert.equal(new URL(vurl, "http://x").searchParams.get("saved"), "1", vurl);
  assert.equal((await defOf("crow.voice")).contain_net, true);

  await db.execute({ sql: "INSERT OR REPLACE INTO providers (id, base_url, host, models, disabled) VALUES (?,?,?,?,0)",
    args: ["prov", "http://127.0.0.1:9/v1", "local", JSON.stringify([{ id: "m1" }])] });
  const res = { redirected: null, redirectAfterPost(u) { this.redirected = u; }, send() { return this; } };
  await handleWizardCreate({ body: { action: "wizard_create", nav: "create", tpl: "blank", display_name: "Fresh", bot_id: "pbcn-wiz", model: "prov/m1", gw_type: "none" } }, res, { db, lang: "en" });
  assert.ok(!("contain_net" in (await defOf("pbcn-wiz"))));
});

// ---- the spawn (needs bubblewrap with a PID namespace) ----------------------------------------

_resetPiSandboxForTest();
const SANDBOX = probePiSandbox({ force: true });
const skip = SANDBOX.ok && SANDBOX.pidns !== false ? false : "bubblewrap with a PID namespace unavailable";

const listenOn = (srv) => new Promise((r) => { servers.push(srv); srv.listen(0, "127.0.0.1", () => r(srv.address().port)); });

function stagePi(botId, scratch) {
  const agent = join(scratch, "agent"); mkdirSync(agent, { recursive: true }); writeFileSync(join(agent, "settings.json"), "{}");
  process.env.PI_CODING_AGENT_DIR = agent;
  const session = join(scratch, "session"); mkdirSync(join(session, "sessions"), { recursive: true });
  return { session };
}

function captureErr(fn) {
  const lines = [];
  const orig = console.error;
  console.error = (...a) => { lines.push(a.join(" ")); };
  try { return { value: fn(), lines }; } catch (e) { return { error: e, lines }; } finally { console.error = orig; }
}

async function spawnTier(botId, def) {
  const scratch = realpathSync(mkdtempSync(join(INST, "spawn-")));
  const gw = await listenOn(createHttpServer((_q, res) => { res.end("GATEWAY"); }));
  // A host listener on a port the relay does NOT allow (only the gateway port is relayed in).
  const other = await listenOn(createNetServer((c) => c.end("OTHER")));
  process.env.CROW_GATEWAY_PORT = String(gw);
  process.env.CROW_PI_CONTAIN_BOTS = botId;
  delete process.env.CROW_PI_SANDBOX;
  delete process.env.CROW_PI_CONTAIN_EXCLUDE;
  const { session } = stagePi(botId, scratch);
  const stub = join(scratch, "stub-pi.mjs");
  writeFileSync(stub, `
import { readlinkSync } from "node:fs";
import { connect } from "node:net";
const port = Number(process.env.CROW_TEST_OTHER);
const other = await new Promise((res) => { const s = connect({ host: "127.0.0.1", port }); let b = "";
  s.on("data", (d) => b += d); s.on("end", () => res(b || "EMPTY")); s.on("error", (e) => res("ERR:" + e.code));
  setTimeout(() => { s.destroy(); res(b || "TIMEOUT"); }, 3000); });
process.stdout.write(JSON.stringify({ type: "report", proxy: !!process.env.HTTPS_PROXY, ns: readlinkSync("/proc/self/ns/net"), other }) + "\\n");
process.stdin.resume();
`);
  const { PiRpc } = await import("../scripts/pi-bots/bridge.mjs");
  const { value: pi, error, lines } = captureErr(() => new PiRpc({
    def: { bot_id: botId, permission_policy: { bash: "deny", write_paths: [] }, spawn_env: { CROW_TEST_OTHER: String(other) }, ...def },
    sessionDir: session, resolved: { provider: DOOR_ROW, model: "m", key: DOOR_ROW + "/m" }, nodeBin: process.execPath, cliPath: stub }));
  if (error) throw error;
  try {
    const r = await pi.waitFor((m) => m.type === "report", 30000, "report");
    return { tier: pi.sandboxTier, proxy: r.proxy, ns: r.ns, other: r.other, log: lines.filter((l) => l.includes(" network: ")) };
  } finally { await pi.close(); }
}

test("spawn: env off + contain_net: true runs closed (own netns, unrelayed host port unreachable); a string 'true' keeps the host network", { skip, timeout: 90000 }, async () => {
  const saved = process.env.CROW_PI_CONTAIN_NET;
  process.env.CROW_PI_CONTAIN_NET = "off";
  const hostNs = readlinkSync("/proc/self/ns/net");
  try {
    const closed = await spawnTier("pbcn-closed", { contain_net: true });
    assert.match(closed.tier, /^contain/);
    assert.doesNotMatch(closed.tier, /hostnet/);
    assert.equal(closed.proxy, true, "the egress relay is the proxy");
    assert.notEqual(closed.ns, hostNs, "a network namespace of its own");
    assert.notEqual(closed.other, "OTHER", "a host port the relay does not allow is unreachable: " + closed.other);
    assert.deepEqual(closed.log, ["[pi-bots] contain: pbcn-closed network: closed (contain_net)"]);

    const host = await spawnTier("pbcn-host", { contain_net: "true" });
    assert.match(host.tier, /^contain.*-hostnet$/);
    assert.equal(host.proxy, false);
    assert.equal(host.ns, hostNs, "control: the host network namespace");
    assert.equal(host.other, "OTHER", "control: the same host port is reachable on the host network");
    assert.deepEqual(host.log, ["[pi-bots] contain: pbcn-host network: host (CROW_PI_CONTAIN_NET=off)"]);
  } finally {
    if (saved === undefined) delete process.env.CROW_PI_CONTAIN_NET; else process.env.CROW_PI_CONTAIN_NET = saved;
  }
});

// ---- fail closed: contain_net never runs uncontained ------------------------------------------

test("contain_net: true on an uncontained spawn (sandbox off, not selected, exempted) is refused before anything runs", async () => {
  const { PiRpc } = await import("../scripts/pi-bots/bridge.mjs");
  const { ContainRefused } = await import("../scripts/pi-bots/pi_contain.mjs");
  const cases = {
    "CROW_PI_SANDBOX=off": { CROW_PI_SANDBOX: "off", CROW_PI_CONTAIN_BOTS: "pbcn-unc", CROW_PI_CONTAIN_EXCLUDE: undefined },
    "not in CROW_PI_CONTAIN_BOTS": { CROW_PI_SANDBOX: undefined, CROW_PI_CONTAIN_BOTS: "someone-else", CROW_PI_CONTAIN_EXCLUDE: undefined },
    "in CROW_PI_CONTAIN_EXCLUDE": { CROW_PI_SANDBOX: undefined, CROW_PI_CONTAIN_BOTS: "pbcn-unc", CROW_PI_CONTAIN_EXCLUDE: "pbcn-unc" },
  };
  for (const net of ["off", undefined]) {
    for (const [name, env] of Object.entries(cases)) {
      const saved = Object.fromEntries(Object.keys(env).concat("CROW_PI_CONTAIN_NET").map((k) => [k, process.env[k]]));
      for (const [k, v] of Object.entries({ ...env, CROW_PI_CONTAIN_NET: net })) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
      try {
        const scratch = realpathSync(mkdtempSync(join(INST, "unc-")));
        const { session } = stagePi("pbcn-unc", scratch);
        const stub = join(scratch, "stub-pi.mjs");
        writeFileSync(stub, "process.stdin.resume();\n");
        const r = captureErr(() => new PiRpc({ def: { bot_id: "pbcn-unc", contain_net: true, permission_policy: { bash: "deny", write_paths: [] } },
          sessionDir: session, resolved: { provider: DOOR_ROW, model: "m", key: DOOR_ROW + "/m" }, nodeBin: process.execPath, cliPath: stub }));
        if (r.value) await r.value.close();
        assert.ok(r.error instanceof ContainRefused, `${name} (net=${net}): refused, got ${r.error ? r.error.message : "a spawn"}`);
        assert.ok(r.lines.includes("[pi-bots] contain: pbcn-unc asked for contain_net but is not contained; spawn refused"), `${name}: ${r.lines.join(" | ")}`);
      } finally {
        for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
      }
    }
  }
});

test("skill review: the review def carries contain_net only when the bot's def has exactly true", async () => {
  const { buildReviewDef } = await import("../scripts/pi-bots/skill_review.mjs");
  assert.equal(buildReviewDef({ contain_net: true }, "/r").contain_net, true);
  for (const v of [undefined, false, "true", 1]) {
    assert.ok(!("contain_net" in buildReviewDef({ contain_net: v }, "/r")), "absent for " + JSON.stringify(v));
  }
  const d = buildReviewDef({ contain_net: true, spawn_env: { A: "1" } }, "/r");
  assert.deepEqual(d.permission_policy, { bash: "deny", write_paths: ["/r"] });
  assert.deepEqual(d.spawn_env, { A: "1" });
});
