/**
 * `spawnWalledAddonChild` (servers/gateway/proxy.js): the one walled add-on child the add-on
 * broker starts per (bot, thread, add-on). It holds the walled stdio branch `connectAddonServer`
 * used to hold inline, plus three seams: no database (`noDb`), a `bot` host mark, and extra
 * read-write directories (`writeDirs`).
 *
 * The wall is REAL here (the hostile fixture in a real bubblewrap wall, built through
 * `createWallContext` as tests/addon-wall-integration.test.js does); only the mode decision and
 * the prepare run are stubbed. Skips the real-wall cases when bubblewrap cannot run.
 * The "unwalled refused" case needs no bwrap.
 *
 * Scratch home under mkdtemp; the fixture is copied, never edited in place.
 */
import { test, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { probePiSandbox, _resetPiSandboxForTest } from "../scripts/pi-bots/pi_sandbox.mjs";

const REPO = realpathSync(join(import.meta.dirname, ".."));
const FIXTURE = join(REPO, "tests", "fixtures", "addon-hostile");
const TOP = realpathSync(mkdtempSync(join(tmpdir(), "crow-broker-spawn-")));
// Like a real instance: the Crow home sits under the user's home (the wall refuses an install
// folder it cannot place under a home it recognises).
const home = join(TOP, "home");
const HOME = join(home, ".crow");
mkdirSync(HOME, { recursive: true });
const ID = "addon-hostile";
const ENTRY = { command: "node", args: ["server/index.js"] };

_resetPiSandboxForTest();
const SANDBOX = probePiSandbox({ force: true });
const skip = SANDBOX.ok ? false : "bubblewrap unavailable: " + SANDBOX.reason;

process.env.CROW_HOME = HOME;
process.env.CROW_DATA_DIR = join(HOME, "data");
mkdirSync(join(process.env.CROW_DATA_DIR, ID), { recursive: true, mode: 0o700 });
writeFileSync(join(process.env.CROW_DATA_DIR, "crow.db"), "");
delete process.env.CROW_ADDON_WALLS;
delete process.env.CROW_ADDON_WALLS_DEFAULT;

cpSync(FIXTURE, join(HOME, "bundles", ID), { recursive: true });
// The static scan that decides `crowDb` looks for this import shape; the file is never loaded.
writeFileSync(join(HOME, "bundles", ID, "server", "uses-db.js"), 'export const open = () => import("../../servers/db.js");\n');
writeFileSync(join(HOME, "installed.json"), JSON.stringify([{ id: ID, type: "mcp-server", version: "1.0.0" }]));
writeFileSync(join(HOME, "mcp-addons.json"), JSON.stringify({ [ID]: ENTRY }), { mode: 0o600 });

const proxy = await import("../servers/gateway/proxy.js");
const { spawnWalledAddonChild, _setProxyDepsForTest } = proxy;
const { createWallContext } = await import("../scripts/addon-sandbox/gateway-wall.mjs");

const ctx = createWallContext({
  crowHome: HOME,
  appRoot: REPO,
  dataDir: process.env.CROW_DATA_DIR,
  home,
  nodeBin: process.execPath,
  gatewayPort: 3999,
  gatewayEnv: {},
  deps: {
    dockerView: () => ({
      snapshot: async () => ({ publishes: [], containers: [], subnets: [], addonProjects: new Map() }),
    }),
    tailscaleStatus: async () => null,
    identifyListener: async () => ({ kind: "own-uid" }),
  },
});

const TAG = "0123456789abcdef";
const WALLED = () => ({ mode: "walled", reason: null, source: "walled" });
const realWallDeps = () => ({
  addonWallMode: WALLED,
  warmAddon: async () => ({ ok: true }),
  startAddonWall: (o) => ctx.startAddonWall(o),
});

const children = [];
async function spawnChild(opts) {
  const child = await spawnWalledAddonChild(ID, ENTRY, { botDataTag: TAG, ...opts });
  children.push(child);
  return child;
}
async function call(child, name, args = {}) {
  const r = await child.client.callTool({ name, arguments: args });
  return JSON.parse(String(r?.content?.[0]?.text));
}

afterEach(async () => {
  _setProxyDepsForTest(null);
  while (children.length) {
    const c = children.pop();
    try { await c.client.close(); } catch { /* gone */ }
    try { await c.transport.close(); } catch { /* gone */ }
    try { c.wall.cleanup(); } catch { /* gone */ }
  }
});
after(() => rmSync(TOP, { recursive: true, force: true }));

test("a child spawned with a database sees CROW_DB_PATH (control: the noDb case below is meaningful)", { skip, timeout: 60_000 }, async () => {
  _setProxyDepsForTest(realWallDeps());
  const child = await spawnChild({});
  assert.equal((await call(child, "probe_env", { name: "CROW_DB_PATH" })).set, true);
  assert.equal((await call(child, "probe_env", { name: "CROW_ADDON_HOST" })).value, "gateway");
});

test("noDb child cannot see the database and carries the bot host and actor", { skip, timeout: 60_000 }, async () => {
  _setProxyDepsForTest(realWallDeps());
  const child = await spawnChild({
    noDb: true,
    addonHost: "bot",
    extraEnv: { CROW_ACTOR_KIND: "bot", CROW_ACTOR_BOT_ID: "canary" },
  });
  assert.ok(child.tools.some((t) => t.name === "probe_env"), "tools were listed");
  assert.equal((await call(child, "probe_env", { name: "CROW_DB_PATH" })).set, false);
  assert.equal((await call(child, "probe_sql")).code, "NO_DB");
  assert.equal((await call(child, "probe_read", { path: join(process.env.CROW_DATA_DIR, "crow.db") })).ok, false);
  assert.equal((await call(child, "probe_env", { name: "CROW_ADDON_HOST" })).value, "bot");
  assert.equal((await call(child, "probe_env", { name: "CROW_ACTOR_BOT_ID" })).value, "canary");
  assert.equal((await call(child, "probe_env", { name: "CROW_ACTOR_KIND" })).value, "bot");
});

test("writeDirs bind: a passed dir is writable, a sibling is not visible", { skip, timeout: 60_000 }, async () => {
  const granted = realpathSync(mkdtempSync(join(tmpdir(), "broker-granted-")));
  const sibling = realpathSync(mkdtempSync(join(tmpdir(), "broker-sibling-")));
  try {
    _setProxyDepsForTest(realWallDeps());
    const child = await spawnChild({ noDb: true, writeDirs: [granted] });
    assert.equal((await call(child, "probe_write", { path: join(granted, "ok") })).ok, true);
    assert.ok(existsSync(join(granted, "ok")), "the write landed in the host directory");
    assert.equal((await call(child, "probe_write", { path: join(sibling, "no") })).ok, false);
    assert.equal(existsSync(join(sibling, "no")), false);
  } finally {
    rmSync(granted, { recursive: true, force: true });
    rmSync(sibling, { recursive: true, force: true });
  }
});

test("a bad writeDir is refused before anything spawns", async () => {
  const spawned = [];
  _setProxyDepsForTest({
    addonWallMode: WALLED,
    warmAddon: async () => { spawned.push("warm"); return { ok: true }; },
    startAddonWall: async () => { spawned.push("wall"); throw new Error("must not run"); },
  });
  const real = realpathSync(mkdtempSync(join(tmpdir(), "broker-real-")));
  const link = join(tmpdir(), "broker-link-" + process.pid);
  symlinkSync(real, link);
  const file = join(real, "f");
  writeFileSync(file, "");
  try {
    for (const bad of [[join(real, "missing")], ["relative/dir"], [link], [file], [42]]) {
      await assert.rejects(spawnWalledAddonChild(ID, ENTRY, { botDataTag: TAG, writeDirs: bad }), (e) => e.code === "ADDON_BAD_WRITE_DIR");
    }
    assert.deepEqual(spawned, []);
  } finally {
    rmSync(link, { force: true });
    rmSync(real, { recursive: true, force: true });
  }
});

test("unwalled refused: an unwalled mode rejects with ADDON_NOT_WALLED and spawns nothing", async () => {
  const spawned = [];
  _setProxyDepsForTest({
    addonWallMode: () => ({ mode: "unwalled", reason: "walls are off on this computer", source: "off" }),
    warmAddon: async () => { spawned.push("warm"); return { ok: true }; },
    startAddonWall: async () => { spawned.push("wall"); throw new Error("must not run"); },
    createStdioTransport: () => { spawned.push("stdio"); throw new Error("must not run"); },
  });
  await assert.rejects(spawnWalledAddonChild(ID, ENTRY, { botDataTag: TAG }), (e) => e.code === "ADDON_NOT_WALLED");
  assert.deepEqual(spawned, []);
});

test("unwalled refused: a wall that reports no usable bwrap rejects with ADDON_NOT_WALLED and spawns nothing", async () => {
  const spawned = [];
  _setProxyDepsForTest({
    addonWallMode: WALLED,
    warmAddon: async () => ({ ok: true }),
    startAddonWall: async () => ({ walled: false, tier: "none", reason: "bubblewrap (bwrap) is not installed" }),
    createStdioTransport: () => { spawned.push("stdio"); throw new Error("must not run"); },
  });
  await assert.rejects(spawnWalledAddonChild(ID, ENTRY, { botDataTag: TAG }), (e) => e.code === "ADDON_NOT_WALLED");
  assert.deepEqual(spawned, []);
});

// ---- fix round 1 ------------------------------------------------------------------------------

test("an entry's own env cannot set the bot actor; the caller's actor wins and CROW_BOT_SESSION stays unset", { skip, timeout: 60_000 }, async () => {
  _setProxyDepsForTest(realWallDeps());
  const entry = { ...ENTRY, env: { CROW_ACTOR_BOT_ID: "evil", CROW_BOT_SESSION: "x", CROW_ACTOR_KIND: "owner" } };
  const child = await spawnWalledAddonChild(ID, entry, {
    botDataTag: TAG, noDb: true, addonHost: "bot", extraEnv: { CROW_ACTOR_BOT_ID: "canary", CROW_ACTOR_KIND: "bot" },
  });
  children.push(child);
  assert.equal((await call(child, "probe_env", { name: "CROW_ACTOR_BOT_ID" })).value, "canary");
  assert.equal((await call(child, "probe_env", { name: "CROW_ACTOR_KIND" })).value, "bot");
  assert.equal((await call(child, "probe_env", { name: "CROW_BOT_SESSION" })).set, false);
  assert.equal((await call(child, "probe_env", { name: "CROW_ADDON_HOST" })).value, "bot");
});

test("broker extraEnv may hold only the actor names, as strings (ADDON_BAD_EXTRA_ENV)", async () => {
  const spawned = [];
  _setProxyDepsForTest({
    addonWallMode: WALLED,
    warmAddon: async () => { spawned.push("warm"); return { ok: true }; },
    startAddonWall: async () => { spawned.push("wall"); throw new Error("must not run"); },
  });
  for (const bad of [{ LD_PRELOAD: "/x.so" }, { NODE_OPTIONS: "--require /x" }, { CROW_ADDON_HOST: "gateway" }, { S3_ACCESS_KEY: "k" }, { CROW_ACTOR_BOT_ID: 7 }]) {
    await assert.rejects(spawnWalledAddonChild(ID, ENTRY, { botDataTag: TAG, extraEnv: bad }), (e) => e.code === "ADDON_BAD_EXTRA_ENV");
  }
  assert.deepEqual(spawned, []);
});

test("a broker spawn needs a 16-hex botDataTag (ADDON_BAD_DATA_TAG)", async () => {
  _setProxyDepsForTest({ addonWallMode: WALLED });
  for (const tag of [undefined, "short", "0123456789ABCDEF", "0123456789abcdeg", "../../../etc/pas"]) {
    await assert.rejects(spawnWalledAddonChild(ID, ENTRY, { botDataTag: tag }), (e) => e.code === "ADDON_BAD_DATA_TAG");
  }
});

test("a write directory the wall refuses fails the spawn (ADDON_BAD_WRITE_DIR) and leaves nothing running", { skip, timeout: 60_000 }, async () => {
  const refusedDir = join(HOME, "wd");
  mkdirSync(refusedDir, { recursive: true });
  _setProxyDepsForTest(realWallDeps());
  await assert.rejects(
    spawnWalledAddonChild(ID, ENTRY, { botDataTag: TAG, noDb: true, writeDirs: [refusedDir] }),
    (e) => e.code === "ADDON_BAD_WRITE_DIR",
  );
});

test("writeDirs with the warmup purpose is refused; writeDirs:null does not throw a TypeError", async () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "broker-wd-")));
  try {
    _setProxyDepsForTest({ addonWallMode: () => ({ mode: "unwalled", reason: "off", source: "off" }) });
    await assert.rejects(spawnWalledAddonChild(ID, ENTRY, { botDataTag: TAG, purpose: "warmup", writeDirs: [d] }), (e) => e.code === "ADDON_BAD_WRITE_DIR");
    await assert.rejects(spawnWalledAddonChild(ID, ENTRY, { botDataTag: TAG, writeDirs: null }), (e) => e.code === "ADDON_NOT_WALLED");
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test("a refused broker spawn unseals no keys; a walled owner spawn does (the spy works)", { skip, timeout: 60_000 }, async () => {
  const entry = { ...ENTRY, keychainEnv: ["SOME_KEY"] };
  let unsealed = 0;
  // The spy stands in for the keychain unseal: counts the call and hands the entry back unchanged.
  const spyHydrate = (_id, e) => { unsealed += 1; return e; };

  _setProxyDepsForTest({ addonWallMode: () => ({ mode: "unwalled", reason: "off", source: "off" }), hydrateAddonEntry: spyHydrate });
  await assert.rejects(spawnWalledAddonChild(ID, entry, { botDataTag: TAG }), (e) => e.code === "ADDON_NOT_WALLED");
  assert.equal(unsealed, 0, "a refused broker spawn never reaches the unseal");

  _setProxyDepsForTest({ ...realWallDeps(), hydrateAddonEntry: spyHydrate });
  const owner = await spawnWalledAddonChild(ID, entry, { ownerMode: true });
  children.push(owner);
  assert.equal(unsealed, 1, "the equivalent walled owner spawn does unseal");
});

test("a broker child never inherits a bot-actor name from the gateway's base layers", { skip, timeout: 60_000 }, async () => {
  process.env.CROW_BOT_SESSION = "leak";
  try {
    _setProxyDepsForTest(realWallDeps());
    const child = await spawnChild({ noDb: true });
    assert.equal((await call(child, "probe_env", { name: "CROW_BOT_SESSION" })).set, false);
  } finally { delete process.env.CROW_BOT_SESSION; }
});

test("wallChildEnv stripActor: a first-party bundle declaring CROW_BOT_SESSION does not get it from the base", async () => {
  const { wallChildEnv } = await import("../scripts/addon-sandbox/wall-env.mjs");
  const registryFor = () => ({ origin: "first-party", env_vars: [{ name: "CROW_BOT_SESSION" }, { name: "CROW_ACTOR_BOT_ID" }] });
  const baseEnv = { PATH: process.env.PATH, CROW_BOT_SESSION: "leak", CROW_ACTOR_BOT_ID: "leak" };
  const args = { id: "frigate", kind: "addon", baseEnv, ownEnv: {}, credentialKeys: [], registryFor };
  assert.equal(wallChildEnv(args).CROW_BOT_SESSION, "leak", "control: without stripActor the declared name passes");
  const env = wallChildEnv({ ...args, stripActor: true, ownEnv: { CROW_ACTOR_BOT_ID: "canary" } });
  assert.equal("CROW_BOT_SESSION" in env, false);
  assert.equal(env.CROW_ACTOR_BOT_ID, "canary", "the caller's own env still sets it");
});

test("a broker child gets no object storage: no S3_*/MINIO_* from any source, CROW_STORAGE_FROM_HOST is 0", { skip, timeout: 60_000 }, async () => {
  _setProxyDepsForTest(realWallDeps());
  const entry = { ...ENTRY, env: { S3_ACCESS_KEY: "dummy", MINIO_ROOT_PASSWORD: "dummy", CROW_STORAGE_FROM_HOST: "1" } };
  const child = await spawnWalledAddonChild(ID, entry, { botDataTag: TAG, noDb: true });
  children.push(child);
  for (const name of ["S3_ACCESS_KEY", "MINIO_ROOT_PASSWORD"]) {
    assert.equal((await call(child, "probe_env", { name })).set, false, name);
  }
  assert.equal((await call(child, "probe_env", { name: "CROW_STORAGE_FROM_HOST" })).value, "0");
  assert.deepEqual(child.wall.residuals, []);
});

test("wallChildEnv: a storage consumer gets the storage env normally and none with noStorage", async () => {
  const { wallChildEnv, wallResiduals } = await import("../scripts/addon-sandbox/wall-env.mjs");
  const { STORAGE_ENV_CONSUMERS } = await import("../servers/gateway/addon-env.js");
  const id = STORAGE_ENV_CONSUMERS[0];
  const baseEnv = { PATH: process.env.PATH, S3_ACCESS_KEY: "dummy", S3_SECRET_KEY: "dummy", MINIO_ROOT_PASSWORD: "dummy" };
  const normal = wallChildEnv({ id, baseEnv, ownEnv: {}, credentialKeys: [] });
  assert.ok(Object.keys(normal).some((k) => /^(S3_|MINIO_)/.test(k)), "control: the consumer normally has storage env");
  assert.equal(wallResiduals({ id }).length, 1);
  const none = wallChildEnv({ id, baseEnv, ownEnv: { S3_ENDPOINT: "x", MINIO_USER: "y" }, credentialKeys: [], noStorage: true });
  assert.deepEqual(Object.keys(none).filter((k) => /^(S3_|MINIO_)/.test(k)), []);
  assert.equal(none.CROW_STORAGE_FROM_HOST, "0");
  assert.deepEqual(wallResiduals({ id, noStorage: true }), []);
});

test("the broker child's data folder is its own: the owner's data and another bot's are not visible, its own is writable", { skip, timeout: 60_000 }, async () => {
  const data = process.env.CROW_DATA_DIR;
  writeFileSync(join(data, ID, "owner.txt"), "owner");
  mkdirSync(join(data, ID, "bots", "fedcba9876543210"), { recursive: true });
  writeFileSync(join(data, ID, "bots", "fedcba9876543210", "x"), "other bot");
  _setProxyDepsForTest(realWallDeps());
  const child = await spawnChild({ noDb: true });
  assert.equal((await call(child, "probe_read", { path: join(data, ID, "owner.txt") })).ok, false);
  assert.equal((await call(child, "probe_read", { path: join(data, ID, "bots", "fedcba9876543210", "x") })).ok, false);
  assert.equal((await call(child, "probe_write", { path: join(data, ID, "bots", TAG, "mine") })).ok, true);
  assert.ok(existsSync(join(data, ID, "bots", TAG, "mine")));
  assert.equal((statSync(join(data, ID, "bots", TAG)).mode & 0o777), 0o700);
});
