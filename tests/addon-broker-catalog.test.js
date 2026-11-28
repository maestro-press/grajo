/**
 * The pi-bots catalog emits add-on door blocks (D3b Task 6): a bot that opts in gets an HTTP MCP block
 * at the gateway's /addon-bot/<id>/mcp for each local add-on instead of a stdio child, so its sandbox
 * needs no database or credentials for it.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmScratch } from "./helpers/safe-rm.js";
import { initGatewayActorKey, verifyAddonActorSig } from "../scripts/pi-bots/actor-sig.mjs";
import { decodeAddonThread } from "../servers/shared/addon-broker-flag.js";
import {
  crowServerCatalog, addonBrokerWanted, addonDoorBlock, decideCoreDoors, finalizeCoreDoors, isDoorServedBlock,
} from "../scripts/pi-bots/crow-server-catalog.mjs";
import { isOwnerProjectUrl, writeBotMcp } from "../scripts/pi-bots/mcp_writer.mjs";
import { addonBotDoorAuth } from "../servers/gateway/addon-broker/door.js";

initGatewayActorKey();
const root = mkdtempSync(join(tmpdir(), "addon-broker-catalog-"));
const HOME = join(root, "crow");
const PORT = 3999;
const FLAG_ON = { CROW_BOT_ADDON_BROKER: "1" };
const OPTS = { botId: "bot-a", threadId: "thread-1", gatewayType: "perch", gatewayPort: PORT };
const SECRET_NAME = "ARXIV_FIXTURE_SECRET_NAME";

before(() => {
  mkdirSync(join(HOME, "secrets"), { recursive: true });
  writeFileSync(join(HOME, "secrets", "addon-bot-token"), "tok-fixture\n");
  const addons = {};
  for (const id of ["arxiv", "home-assistant"]) {
    mkdirSync(join(HOME, "bundles", id), { recursive: true });
    addons[id] = { command: "/usr/bin/true", args: [], cwd: join(HOME, "bundles", id), env: { [SECRET_NAME]: "x", CROW_DB_PATH: "/nowhere", S3_SECRET_KEY: "x", MINIO_ROOT_PASSWORD: "x", ...(id === "home-assistant" ? { HA_URL: "http://ha.example", HA_TOKEN: "fixture-ha-token" } : {}) } };
  }
  writeFileSync(join(HOME, "mcp-addons.json"), JSON.stringify(addons));
});
after(() => rmScratch(root));

const cat = (extra = {}) => crowServerCatalog(HOME, { ...OPTS, ...extra });
const DEF = (extra = {}) => ({ addon_broker: true, tools: { crow_mcp: ["arxiv/search"] }, ...extra });

test("flag off identical: the stdio shape main produces, byte for byte", () => {
  // The stdio block the unchanged rebind path produces for these entries (stored from main's output):
  // command, args, cwd and the entry's env plus CROW_HOME. Any broker code touching flag-off output fails this.
  let BOUND_DB;
  const expected = (id, extraEnv) => ({
    command: "/usr/bin/true", args: [], cwd: join(HOME, "bundles", id),
    env: { [SECRET_NAME]: "x", CROW_DB_PATH: BOUND_DB, CROW_JOURNAL_MODE: "DELETE", S3_SECRET_KEY: "x", MINIO_ROOT_PASSWORD: "x", ...extraEnv, CROW_HOME: HOME },
  });
  // rebindBlock points CROW_DB_PATH at the instance binding (and adds the journal guard): take it from the binding.
  BOUND_DB = cat().servers.arxiv.env.CROW_DB_PATH;
  const want = {
    arxiv: expected("arxiv", {}),
    "home-assistant": expected("home-assistant", { HA_URL: "http://ha.example", HA_TOKEN: "fixture-ha-token" }),
  };
  for (const opts of [{}, { addonBroker: false, def: DEF() }]) {
    const a = cat(opts);
    for (const id of Object.keys(want)) assert.deepEqual(a.servers[id], want[id], id);
    assert.equal(a.brokerLog, undefined);
    assert.equal(a.addonBroker, undefined);
    assert.equal(a.unconfigured.arxiv, undefined);
  }
  assert.equal(addonBrokerWanted(DEF(), {}), false);
  assert.equal(addonBrokerWanted(DEF(), FLAG_ON), true);
  assert.equal(addonBrokerWanted({}, FLAG_ON), false);
});

test("brokered block: url, no command, headers carry kind addon and the encoded thread", () => {
  const r = cat({ addonBroker: true, def: DEF() });
  const b = r.servers.arxiv;
  assert.equal(b.url, `http://127.0.0.1:${PORT}/addon-bot/arxiv/mcp`);
  assert.equal(b.command, undefined);
  assert.equal(b.headers["x-crow-actor-kind"], "addon");
  assert.equal(b.headers["x-crow-actor-id"], "bot-a");
  assert.deepEqual(decodeAddonThread(b.headers["x-crow-actor-thread"]), { addonId: "arxiv", threadId: "thread-1" });
  assert.equal(b.headers.Authorization, "Bearer tok-fixture");
  assert.ok(r.brokerLog.includes("[addon-broker] bot-a: arxiv brokered (no database)"));
  assert.equal(r.needsKeys.arxiv, undefined);
  assert.ok(!r.needsSharedStorage.includes("arxiv"));
});

test("the emitted block passes the door's signature check", () => {
  const h = cat({ addonBroker: true, def: DEF() }).servers.arxiv.headers;
  const d = decodeAddonThread(h["x-crow-actor-thread"]);
  const ok = verifyAddonActorSig({ botId: h["x-crow-actor-id"], addonId: d.addonId, threadId: d.threadId, gatewayType: h["x-crow-actor-gateway"], sig: h["x-crow-actor-sig"] });
  assert.equal(ok, true);
  const other = verifyAddonActorSig({ botId: "bot-b", addonId: d.addonId, threadId: d.threadId, gatewayType: "perch", sig: h["x-crow-actor-sig"] });
  assert.equal(other, false);
});

test("grant: a credentialed add-on needs addon_grants", () => {
  const no = cat({ addonBroker: true, def: DEF() });
  assert.equal(no.servers["home-assistant"], undefined);
  assert.match(no.unconfigured["home-assistant"], /left out of the add-on broker/);
  assert.deepEqual(no.addonBroker.leftOut, ["home-assistant"]);
  assert.ok(no.brokerLog.includes("[addon-broker] bot-a: home-assistant left out (no account grant)"));
  const yes = cat({ addonBroker: true, def: DEF({ addon_grants: ["home-assistant"] }) });
  assert.equal(yes.servers["home-assistant"].url, `http://127.0.0.1:${PORT}/addon-bot/home-assistant/mcp`);
});

test("a missing token or thread leaves the add-on out with the reason", () => {
  const r = cat({ addonBroker: true, def: DEF(), threadId: undefined });
  assert.equal(r.servers.arxiv, undefined);
  assert.ok(r.brokerLog.some((l) => l.startsWith("[addon-broker] bot-a: arxiv left out (") && !l.includes("brokered")));
  assert.equal(addonDoorBlock(join(root, "nohome"), "arxiv", OPTS).block, null);
  assert.ok(addonDoorBlock(join(root, "nohome"), "arxiv", OPTS).reason);
  assert.ok(addonDoorBlock(HOME, "Bad|Id", OPTS).reason);
});

test("served: with every other server a door, one brokered add-on leaves noDb true", () => {
  const r = cat({ addonBroker: true, def: DEF() });
  const doorOnly = Object.fromEntries(Object.entries(r.servers).filter(([n]) => n === "arxiv"));
  assert.equal(isDoorServedBlock("arxiv", r.servers.arxiv, PORT), true);
  assert.equal(decideCoreDoors({ requested: true, mcpServers: doorOnly, gatewayPort: PORT }).noDb, true);
  // a name-collision aimed elsewhere is not served
  assert.equal(isDoorServedBlock("arxiv", { url: `http://127.0.0.1:${PORT}/addon-bot/other/mcp` }, PORT), false);
  assert.equal(isDoorServedBlock("arxiv", { url: `http://127.0.0.1:${PORT}/addon-bot/arxiv/mcp?x=1` }, PORT), false);
  assert.equal(isDoorServedBlock("arxiv", { url: `http://127.0.0.1:1/addon-bot/arxiv/mcp` }, PORT), false);
});

test("no fallback: finalizeCoreDoors never swaps an add-on door back to stdio", () => {
  const r = cat({ addonBroker: true, def: DEF() });
  const mcpConfig = { mcpServers: { arxiv: r.servers.arxiv, "crow-memory": { url: `http://127.0.0.1:${PORT}/memory-bot/mcp`, headers: {} }, other: { command: "x" } } };
  const out = finalizeCoreDoors({ mcpConfig, botLabel: "bot-a", inertBlocks: { "crow-memory": { command: "m" } }, containedSpawn: true, dbPaths: [], gatewayPort: PORT });
  assert.equal(out.noDb, false);
  assert.equal(out.mcpConfig.mcpServers.arxiv.url, r.servers.arxiv.url);
  assert.equal(out.mcpConfig.mcpServers.arxiv.command, undefined);
});

test("no credentials in the block", () => {
  const r = cat({ addonBroker: true, def: DEF({ addon_grants: ["home-assistant"] }) });
  for (const id of ["arxiv", "home-assistant"]) {
    const j = JSON.stringify(r.servers[id]);
    for (const bad of ["S3_", "MINIO_", "CROW_DB_PATH", SECRET_NAME, "HA_TOKEN", "fixture-ha-token"]) assert.ok(!j.includes(bad), `${id} carries ${bad}`);
  }
});

test("writer URL check: the add-on door is not an owner mount", () => {
  assert.equal(isOwnerProjectUrl(`http://127.0.0.1:${PORT}/addon-bot/arxiv/mcp`), false);
});

test("thread rule: an over-long or control-character thread is left out, not a block that 401s", () => {
  assert.ok(addonDoorBlock(HOME, "arxiv", { ...OPTS, threadId: "x".repeat(257) }).reason);
  assert.ok(addonDoorBlock(HOME, "arxiv", { ...OPTS, threadId: "a\nb" }).reason);
  assert.equal(addonDoorBlock(HOME, "arxiv", { ...OPTS, threadId: "x".repeat(256) }).reason, null);
});

test("transport rule: an http or satellite-transport entry with a command is not brokered", () => {
  const id = "transport-fixture";
  mkdirSync(join(HOME, "bundles", id), { recursive: true });
  const all = JSON.parse(readFileSync(join(HOME, "mcp-addons.json"), "utf8"));
  const prev = JSON.stringify(all);
  try {
    writeFileSync(join(HOME, "mcp-addons.json"), JSON.stringify({ ...all, [id]: { ...all.arxiv, transport: "http" } }));
    const r = cat({ addonBroker: true, def: DEF() });
    assert.equal(r.servers[id]?.url, undefined);
    assert.equal(r.addonBroker.brokered.includes(id), false);
  } finally { writeFileSync(join(HOME, "mcp-addons.json"), prev); }
});

test("end to end: addonBotDoorAuth admits the emitted headers, with and without a gatewayType", async () => {
  for (const gatewayType of ["perch", undefined]) {
    const h = cat({ addonBroker: true, def: DEF(), gatewayType }).servers.arxiv.headers;
    assert.equal("x-crow-actor-gateway" in h, gatewayType !== undefined);
    const auth = addonBotDoorAuth({
      createDb: () => ({ close() {} }),
      validateToken: async () => true,
      readDef: async () => ({ ok: true, def: { ...DEF(), addon_grants: [] }, row: { enabled: 1, display_name: "A", project_id: null } }),
      readEntry: async () => ({ transport: "stdio", command: "x", cwd: HOME }),
      isConfigured: () => true,
      dirExists: () => true,
      env: FLAG_ON,
      crowHome: HOME,
    });
    const lower = Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), v]));
    const req = { params: { id: "arxiv" }, headers: lower, baseUrl: "/addon-bot/arxiv", path: "/mcp", query: {} };
    let status = null; let nexted = false;
    const res = { status(c) { status = c; return this; }, json() { return this; }, end() { return this; } };
    await auth(req, res, () => { nexted = true; });
    assert.equal(nexted, true, `admitted (status ${status}) for gateway ${gatewayType}`);
    assert.equal(req.auth.clientId.includes("thread-1"), true);
  }
});

// ---- writer level (writeBotMcp) ----------------------------------------------------------------
const wdef = (extra = {}) => ({ bot_id: "bot-a", addon_broker: true, tools: { crow_mcp: ["arxiv/search", "home-assistant/x", "studio/y"] }, ...extra });
function writer(def, { fd = false, env = FLAG_ON, addonKeys, extra } = {}) {
  const sessionDir = mkdtempSync(join(root, "sess-"));
  return writeBotMcp(def, {
    sessionDir, crowHome: HOME, canonical: { mcpServers: {} }, botId: "bot-a", threadId: "thread-1", gatewayType: "perch",
    env, write: !fd, addonKeys: addonKeys ?? (fd ? "hydrate" : "omit"), ...(extra || {}),
  });
}
function addAddon(id, over = {}) {
  mkdirSync(join(HOME, "bundles", id), { recursive: true });
  const all = JSON.parse(readFileSync(join(HOME, "mcp-addons.json"), "utf8"));
  all[id] = { command: "/usr/bin/true", args: [], cwd: join(HOME, "bundles", id), env: { [SECRET_NAME]: "x" }, ...over };
  writeFileSync(join(HOME, "mcp-addons.json"), JSON.stringify(all));
}

test("writer (i): fd hydrate turn, granted credentialed + storage consumer are door blocks with no env and no secrets", () => {
  addAddon("studio", { keychainEnv: ["STUDIO_SECRET"], env: { S3_ACCESS_KEY: "leak-s3", STUDIO_SECRET: "leak-plain" } });
  writeFileSync(join(HOME, "bundles", "studio", "manifest.json"), JSON.stringify({ needs: ["shared-storage"] }));
  const all = JSON.parse(readFileSync(join(HOME, "mcp-addons.json"), "utf8"));
  all["home-assistant"].keychainEnv = ["HA_TOKEN"];
  writeFileSync(join(HOME, "mcp-addons.json"), JSON.stringify(all));
  const r = writer(wdef({ addon_grants: ["home-assistant", "studio"] }), { fd: true });
  for (const id of ["arxiv", "home-assistant", "studio"]) {
    const b = r.json.mcpServers[id];
    assert.equal(b.url, `http://127.0.0.1:3001/addon-bot/${id}/mcp`, id);
    assert.equal("env" in b, false, `${id} has no env key`);
    assert.equal(b.command, undefined);
  }
  const all2 = JSON.stringify(r.json);
  for (const bad of ["S3_", "MINIO_", "leak-s3", "leak-plain", "fixture-ha-token", SECRET_NAME]) assert.ok(!all2.includes(bad), bad);
  assert.ok(!r.warnings.some((w) => /keychain|shared storage|could not be read/i.test(w)), r.warnings.join("|"));
  assert.equal(r.sharedStorage ?? null, null);
});

test("writer (ii): selected credentialed add-on without a grant is disabled, never a stdio block, no hydration", () => {
  const r = writer(wdef({ addon_grants: [] }), { fd: true });
  const b = r.json.mcpServers["home-assistant"];
  assert.deepEqual(b, { disabled: true });
  assert.equal(r.json.mcpServers.studio.disabled, true);
  assert.ok(!r.warnings.some((w) => /keychain/i.test(w)));
  assert.ok(r.warnings.includes("[addon-broker] bot-a: home-assistant left out (no account grant)"));
  assert.equal(r.json.mcpServers.arxiv.url, "http://127.0.0.1:3001/addon-bot/arxiv/mcp");
});

test("writer (iii): file-mode turn keeps the door blocks and warns nothing about keychains", () => {
  const r = writer(wdef({ addon_grants: ["home-assistant", "studio"] }));
  for (const id of ["arxiv", "home-assistant", "studio"]) assert.ok(r.json.mcpServers[id].url, id);
  assert.ok(!r.warnings.some((w) => /keychain|shared storage/i.test(w)), r.warnings.join("|"));
});

test("writer: only SELECTED add-ons are named in [addon-broker] lines", () => {
  const r = writer({ ...wdef({ addon_grants: [] }), tools: { crow_mcp: ["arxiv/search"] } });
  const lines = r.warnings.filter((w) => w.startsWith("[addon-broker]"));
  assert.deepEqual(lines, ["[addon-broker] bot-a: arxiv brokered (no database)"]);
});

test("T6: an add-on served as a url block (no command) owes no keys, whatever its entry lists", () => {
  const dir = mkdtempSync(join(tmpdir(), "t6-needskeys-"));
  try {
    const home = join(dir, ".crow");
    mkdirSync(join(home, "data"), { recursive: true });
    mkdirSync(join(home, "bundles", "sealedhttp"), { recursive: true });
    writeFileSync(join(home, "mcp-addons.json"), JSON.stringify({
      sealedhttp: { transport: "http", url: "https://mcp.example.com/mcp", keychainEnv: ["FIXTURE_TOKEN"] },
    }));
    const canonicalPath = join(dir, "canonical.json");
    writeFileSync(canonicalPath, JSON.stringify({ mcpServers: {} }));
    const binding = { CROW_HOME: home, CROW_DATA_DIR: join(home, "data"), CROW_DB_PATH: join(home, "data", "crow.db"), CROW_TASKS_DB_PATH: join(home, "data", "tasks.db") };
    const res = writeBotMcp({ tools: { crow_mcp: ["sealedhttp/t"] } }, { sessionDir: join(dir, "s"), canonicalPath, crowHome: home, binding, write: false, env: {} });
    const block = res.json.mcpServers.sealedhttp;
    assert.ok(block && block.disabled !== true, "control: the block is active");
    assert.equal(block.command, undefined, "control: a url block");
    assert.equal(res.needsKeys.sealedhttp, undefined, "no child of ours: nothing to hydrate");
  } finally { rmScratch(dir); }
});
