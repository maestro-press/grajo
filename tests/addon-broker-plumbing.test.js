/**
 * D3b task 1: the add-on broker's plumbing (flag module, thread encoding, `addon` actor kind,
 * path-scoped token path, door prefix). Scratch CROW_HOME so importing local-token.js never
 * touches a real home.
 */
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "addon-broker-plumbing-"));
process.env.CROW_HOME = join(root, "crow");
process.env.CROW_DATA_DIR = join(root, "data");
mkdirSync(process.env.CROW_HOME, { recursive: true });
mkdirSync(process.env.CROW_DATA_DIR, { recursive: true });

const flag = await import("../servers/shared/addon-broker-flag.js");
const sig = await import("../scripts/pi-bots/actor-sig.mjs");

before(() => { sig._resetActorKeyForTest(); sig.initGatewayActorKey(); });

test("flag parsing", () => {
  assert.equal(flag.addonBrokerFlagOn({}), false);
  assert.equal(flag.addonBrokerFlagOn({ CROW_BOT_ADDON_BROKER: "1" }), true);
  assert.equal(flag.addonBrokerFlagOn({ CROW_BOT_ADDON_BROKER: "true" }), true);
  assert.equal(flag.addonBrokerFlagOn({ CROW_BOT_ADDON_BROKER: "0" }), false);
  assert.equal(flag.defGrantsAddon({ addon_grants: ["home-assistant"] }, "home-assistant"), true);
  assert.equal(flag.defGrantsAddon({ addon_grants: ["home-assistant"] }, "gitea"), false);
  assert.equal(flag.defGrantsAddon({ addon_grants: "home-assistant" }, "home-assistant"), false);
  assert.equal(flag.defGrantsAddon(null, "x"), false);
  assert.equal(flag.defOptsIntoAddonBroker({ addon_broker: true }), true);
  assert.equal(flag.defOptsIntoAddonBroker({ addon_broker: "true" }), false);
  assert.equal(flag.addonBrokerRequested({ addon_broker: true }, { CROW_BOT_ADDON_BROKER: "1" }), true);
  assert.equal(flag.addonBrokerRequested({ addon_broker: true }, {}), false);
  assert.equal(flag.addonBrokerRequested({}, { CROW_BOT_ADDON_BROKER: "1" }), false);
});

test("thread encoding round-trips", () => {
  assert.deepEqual(flag.decodeAddonThread(flag.encodeAddonThread("gitea", "t|1:x")), { addonId: "gitea", threadId: "t|1:x" });
  assert.equal(flag.decodeAddonThread("Bad|x"), null);
  assert.equal(flag.decodeAddonThread("|x"), null);
  assert.equal(flag.decodeAddonThread("gitea|"), null);
  assert.equal(flag.decodeAddonThread("gitea"), null);
  assert.equal(flag.decodeAddonThread(undefined), null);
});

test("sig binds the add-on and the kind", () => {
  const base = { botId: "bot-1", threadId: "t1", gatewayType: "job" };
  const s = sig.signAddonActor({ ...base, addonId: "a" });
  assert.match(s, /^[0-9a-f]{64}$/);
  assert.equal(sig.verifyAddonActorSig({ ...base, addonId: "a", sig: s }), true);
  assert.equal(sig.verifyAddonActorSig({ ...base, addonId: "b", sig: s }), false);
  assert.equal(sig.verifyAddonActorSig({ ...base, addonId: "a", threadId: "t2", sig: s }), false);
  const mem = sig.signMemoryActor(base);
  assert.equal(sig.verifyAddonActorSig({ ...base, addonId: "a", sig: mem }), false);
  // an addon sig never verifies as another door's kind
  assert.equal(sig.verifyMemoryActorSig({ ...base, threadId: flag.encodeAddonThread("a", "t1"), sig: s }), false);
});

test("token path", async () => {
  const { ADDON_BOT_TOKEN, ADDON_BOT_PATH_RE } = await import("../servers/gateway/local-token.js");
  assert.ok(ADDON_BOT_TOKEN && typeof ADDON_BOT_TOKEN.validate === "function");
  assert.equal(ADDON_BOT_PATH_RE.test("/addon-bot/gitea/mcp"), true);
  assert.equal(ADDON_BOT_PATH_RE.test("/addon-bot/gitea/sse"), true);
  assert.equal(ADDON_BOT_PATH_RE.test("/addon-bot/gitea/messages"), true);
  assert.equal(ADDON_BOT_PATH_RE.test("/addon-bot/Gitea/mcp"), false);
  assert.equal(ADDON_BOT_PATH_RE.test("/addon-bot/gitea/mcp/x"), false);
  assert.equal(ADDON_BOT_PATH_RE.test("/addon-bot//mcp"), false);
});

test("door prefix and relay kind", async () => {
  const { BOT_DOOR_PREFIXES, isDoorPath } = await import("../servers/shared/bot-doors.js");
  assert.ok(BOT_DOOR_PREFIXES.includes("/addon-bot/"));
  assert.equal(isDoorPath("/addon-bot/gitea/mcp"), true);
  const { ACTOR_SIGN_KINDS } = await import("../servers/gateway/routes/actor-sign.js");
  assert.equal(ACTOR_SIGN_KINDS.includes("addon"), false, "the relay signs nothing for the addon kind (in-process only)");
});

test("ambiguous or malformed add-on ids are refused at sign, verify and encode", () => {
  const base = { botId: "bot-1", gatewayType: "job" };
  const good = sig.signAddonActor({ ...base, addonId: "a", threadId: "b|c" });
  assert.match(good, /^[0-9a-f]{64}$/);
  assert.equal(sig.signAddonActor({ ...base, addonId: "a|b", threadId: "c" }), null);
  assert.equal(sig.verifyAddonActorSig({ ...base, addonId: "a|b", threadId: "c", sig: good }), false);
  for (const bad of ["Bad", "", "a b", undefined, 5]) {
    assert.equal(sig.signAddonActor({ ...base, addonId: bad, threadId: "t" }), null);
    assert.equal(sig.verifyAddonActorSig({ ...base, addonId: bad, threadId: "t", sig: good }), false);
    assert.throws(() => flag.encodeAddonThread(bad, "t"), TypeError);
  }
  assert.equal(sig.signAddonActor({ ...base, addonId: "a", threadId: "" }), null);
  assert.throws(() => flag.encodeAddonThread("a", ""), TypeError);
});

test("the relay never presigns the addon kind", () => {
  assert.equal(sig.signKindForTuple("addon", { botId: "bot-1", threadId: "t", gatewayType: "job" }), null);
});

test("M6b: the boot rotation writes the addon-bot token only when the broker flag is on", async () => {
  const { mkdtempSync, existsSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { createDbClient } = await import("../servers/db.js");
  const { ADDON_BOT_TOKEN } = await import("../servers/gateway/local-token.js");
  const { rotateFamilyTokensAtBoot } = await import("../servers/gateway/boot/mcp-mounts.js");
  const home = mkdtempSync(join(tmpdir(), "addon-bot-rotate-"));
  const saved = process.env.CROW_HOME;
  process.env.CROW_HOME = home;
  const db = createDbClient(join(home, "crow.db"));
  try {
    await db.executeMultiple(`
      CREATE TABLE dashboard_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT DEFAULT (datetime('now')));
      CREATE TABLE dashboard_settings_overrides (key TEXT NOT NULL, instance_id TEXT NOT NULL, value TEXT NOT NULL,
        updated_at TEXT DEFAULT (datetime('now')), lamport_ts INTEGER DEFAULT 0, PRIMARY KEY (key, instance_id));`);
    const lines = [];
    const log = { log: (m) => lines.push(m), warn: (m) => lines.push(m) };
    const createDb = () => new Proxy(db, { get: (t, k) => (k === "close" ? () => {} : (typeof t[k] === "function" ? t[k].bind(t) : t[k])) });
    const file = join(home, "secrets", "addon-bot-token");
    await rotateFamilyTokensAtBoot({ createDb, log, env: {}, tokens: [[ADDON_BOT_TOKEN, "addon-bot"]] });
    assert.equal(existsSync(file), false, "flag off: no addon-bot token written");
    assert.deepEqual(lines, []);
    await rotateFamilyTokensAtBoot({ createDb, log, env: { CROW_BOT_ADDON_BROKER: "1" }, tokens: [[ADDON_BOT_TOKEN, "addon-bot"]] });
    assert.equal(existsSync(file), true, "flag on: written");
  } finally {
    try { db.close(); } catch {}
    if (saved === undefined) delete process.env.CROW_HOME; else process.env.CROW_HOME = saved;
    rmSync(home, { recursive: true, force: true });
  }
});
