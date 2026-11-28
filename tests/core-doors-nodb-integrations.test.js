// A reviewed allow-list of stdio integrations that never open crow.db or tasks.db
// (NO_DB_INTEGRATIONS in scripts/pi-bots/crow-server-catalog.mjs). A block of the exact reviewed
// shape does not stop a core-doors bot from going database-free; anything else still does.
// Why a PLANTED matching block is harmless: a bot (or anyone with write access to the canonical
// config) that plants a brave-search block of exactly the reviewed shape only moves an opted-in bot
// to the SAFER noDb state; the block is a stdio child inside a sandbox that binds no database.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmScratch } from "./helpers/safe-rm.js";

const root = mkdtempSync(join(tmpdir(), "nodb-integrations-"));
const CROW_HOME = join(root, "crow");
const DATA = join(root, "data");
mkdirSync(CROW_HOME, { recursive: true });
mkdirSync(DATA, { recursive: true });
process.env.HOME = join(root, "home");
process.env.CROW_HOME = CROW_HOME;
process.env.CROW_DATA_DIR = DATA;
delete process.env.CROW_DB_PATH;
delete process.env.CROW_BOT_CORE_DOORS;
process.env.CROW_TASKS_DB_PATH = join(DATA, "tasks.db");
process.env.CROW_DISABLE_INSTANCE_SYNC = "1";
after(() => rmScratch(root));

const cat = await import("../scripts/pi-bots/crow-server-catalog.mjs");
const { decideCoreDoors, finalizeCoreDoors, isNoDbIntegrationBlock, NO_DB_INTEGRATIONS } = cat;
const PORT = process.env.CROW_GATEWAY_PORT || 3001;
const door = (p) => ({ url: `http://127.0.0.1:${PORT}${p}`, headers: {} });
const doors = () => ({ "crow-memory": door("/memory-bot/mcp"), "crow-projects": door("/projects-bot/mcp") });
const PKG = "@modelcontextprotocol/server-brave-search";
const brave = (over = {}) => ({ command: "npx", args: ["-y", PKG], env: { BRAVE_API_KEY: "k-test" }, ...over });
const decide = (servers) => decideCoreDoors({ requested: true, botLabel: "b", mcpServers: { ...doors(), ...servers } });

test("the list is frozen and has exactly one entry: brave-search", () => {
  assert.ok(Object.isFrozen(NO_DB_INTEGRATIONS));
  assert.deepEqual(Object.keys(NO_DB_INTEGRATIONS), ["brave-search"]);
});

test("decideCoreDoors: doors + a reviewed brave-search block -> noDb, no blockers", () => {
  const d = decide({ "brave-search": brave() });
  assert.equal(d.noDb, true);
  assert.deepEqual(d.blockers, []);
  assert.deepEqual(d.doorUnavailable, []);
  // the env the writer adds to every stdio block in a contained spawn is part of the reviewed shape
  const withWriterEnv = brave({ env: { BRAVE_API_KEY: "k", CROW_ACTOR_KIND: "bot", CROW_ACTOR_BOT_ID: "b", CROW_ACTOR_BOT_NAME: "B",
    CROW_ACTOR_THREAD: "t", CROW_STORAGE_FROM_HOST: "0" } });
  assert.equal(decide({ "brave-search": withWriterEnv }).noDb, true);
  assert.equal(decide({ "brave-search": { command: "npx", args: ["-y", PKG] } }).noDb, true, "no env at all is fine");
});

const bad = {
  "another arg": brave({ args: ["-y", PKG, "--extra"] }),
  "args in another order": brave({ args: [PKG, "-y"] }),
  "a version suffix": brave({ args: ["-y", PKG + "@1.2.3"] }),
  "another package": brave({ args: ["-y", "@modelcontextprotocol/server-github"] }),
  "command node": brave({ command: "node" }),
  "command bash": brave({ command: "bash" }),
  "an extra env name CROW_DB_PATH": brave({ env: { BRAVE_API_KEY: "k", CROW_DB_PATH: "/x/y" } }),
  "an extra env name FOO": brave({ env: { BRAVE_API_KEY: "k", FOO: "1" } }),
  "an env value naming crow.db": brave({ env: { BRAVE_API_KEY: "/x/crow.db" } }),
  "an env value naming a .db file": brave({ env: { BRAVE_API_KEY: "k", CROW_ACTOR_BOT_NAME: "/tmp/anything.db" } }),
  "an env value inside the data dir": brave({ env: { BRAVE_API_KEY: join(DATA, "x") } }),
  "a non-string env value": brave({ env: { BRAVE_API_KEY: 1 } }),
  "the storage marker on": brave({ env: { BRAVE_API_KEY: "k", CROW_STORAGE_FROM_HOST: "1" } }),
  "a url key added": brave({ url: "http://127.0.0.1:1/x" }),
  "a cwd": brave({ cwd: "/anywhere" }),
  "an unknown key": brave({ extra: true }),
  "an http block": { url: "http://127.0.0.1:1/x", headers: {} },
  "an add-on style block (cwd plus an absolute command)": { command: "/usr/bin/npx", args: ["-y", PKG], cwd: "/x/bundles/brave-search", env: { BRAVE_API_KEY: "k" } },
  "CROW_JOURNAL_MODE in the env": brave({ env: { BRAVE_API_KEY: "k", CROW_JOURNAL_MODE: "DELETE" } }),
  "a type key": brave({ type: "stdio" }),
  "a disabled key": brave({ disabled: false }),
  "a .db in the bot display name": brave({ env: { BRAVE_API_KEY: "k", CROW_ACTOR_BOT_NAME: "my.db bot" } }),
  "args not an array": brave({ args: "-y " + PKG }),
};
for (const [label, block] of Object.entries(bad)) {
  test(`brave-search stays a blocker with ${label}`, () => {
    assert.equal(isNoDbIntegrationBlock("brave-search", block), false);
    const d = decide({ "brave-search": block });
    assert.equal(d.noDb, false);
    assert.deepEqual(d.blockers, ["brave-search"]);
  });
}

test("a server not on the list stays a blocker, even in the reviewed shape", () => {
  const github = { command: "npx", args: ["-y", "@modelcontextprotocol/server-github"], env: { GITHUB_PERSONAL_ACCESS_TOKEN: "t" } };
  assert.equal(isNoDbIntegrationBlock("github", github), false);
  assert.equal(isNoDbIntegrationBlock("other", brave()), false, "the NAME must be listed too");
  const d = decide({ github });
  assert.equal(d.noDb, false);
  assert.deepEqual(d.blockers, ["github"]);
  for (const k of ["toString", "__proto__", "constructor"]) assert.equal(isNoDbIntegrationBlock(k, brave()), false);
});

test("finalizeCoreDoors reaches the same verdict; the brave-search block is untouched either way", () => {
  const cfg = { mcpServers: { ...doors(), "brave-search": brave() } };
  const inert = { "crow-memory": { command: "node", args: ["m.js"] }, "crow-projects": { command: "node", args: ["p.js"] } };
  const ok = finalizeCoreDoors({ mcpConfig: cfg, inertBlocks: inert, containedSpawn: true, dbPaths: [join(DATA, "crow.db")] });
  // the db files do not exist in this scratch dir: the link check fails closed -> inert fallback
  assert.equal(ok.noDb, false);
  mkdirSync(DATA, { recursive: true });
  writeFileSync(join(DATA, "crow.db"), ""); writeFileSync(join(DATA, "tasks.db"), "");
  const DBP = [join(DATA, "crow.db"), join(DATA, "tasks.db")];
  const good = finalizeCoreDoors({ mcpConfig: cfg, inertBlocks: inert, containedSpawn: true, dbPaths: DBP });
  assert.deepEqual([good.noDb, good.warning, good.flipped], [true, null, false]);
  assert.deepEqual(good.mcpConfig.mcpServers["brave-search"], brave());
  // not contained: today's inert fallback; brave-search untouched
  const unc = finalizeCoreDoors({ mcpConfig: cfg, botLabel: "b", inertBlocks: inert, containedSpawn: false, dbPaths: DBP });
  assert.equal(unc.noDb, false);
  assert.equal(unc.flipped, true);
  assert.match(unc.warning, /not contained/);
  assert.deepEqual(unc.mcpConfig.mcpServers["brave-search"], brave());
  assert.deepEqual(unc.mcpConfig.mcpServers["crow-memory"], inert["crow-memory"]);
  // a tampered brave-search block: finalize calls it a blocker
  const tampered = finalizeCoreDoors({ mcpConfig: { mcpServers: { ...doors(), "brave-search": brave({ args: ["-y", PKG + "@9"] }) } },
    botLabel: "b", inertBlocks: inert, containedSpawn: true, dbPaths: DBP });
  assert.equal(tampered.noDb, false);
  assert.match(tampered.warning, /still needs the database: brave-search/);
});

// ---- the writer path -------------------------------------------------------
const BOT = "nodb-bot";
const DEF = (extra = {}) => ({ system_prompt: "x", models: { default: "p/m" }, core_doors: true,
  tools: { crow_mcp: ["crow-memory", "crow-projects", "brave-search"] }, ...extra });
const isStdio = (b) => !!(b && typeof b.command === "string" && !b.url);

async function setupDoors() {
  // door tokens + the actor key, so the catalog can mint complete door blocks
  const tokens = await import("../servers/gateway/local-token.js");
  const sig = await import("../scripts/pi-bots/actor-sig.mjs");
  mkdirSync(join(CROW_HOME, "secrets"), { recursive: true, mode: 0o700 });
  sig.initGatewayActorKey();
  for (const t of [tokens.MEMORY_BOT_TOKEN, tokens.PROJECTS_BOT_TOKEN]) {
    mkdirSync(join(t.path(), ".."), { recursive: true });
    writeFileSync(t.path(), "tok-" + Math.random().toString(36).slice(2), { mode: 0o600 });
  }
}

test("writer end to end: doors + brave-search -> noDb, brave stdio with no database name or value, plan binds no db", async () => {
  await setupDoors();
  const { writeBotMcp } = await import("../scripts/pi-bots/mcp_writer.mjs");
  const { buildContainPlan } = await import("../scripts/pi-bots/pi_contain.mjs");
  const data = mkdtempSync(join(root, "plan-data-"));
  const home = join(root, "homes", "me"); mkdirSync(home, { recursive: true });
  const cache = mkdtempSync(join(root, "plan-cache-"));
  const ses = mkdtempSync(join(root, "plan-ses-"));
  for (const f of ["crow.db", "tasks.db", "crow.db-wal", "crow.db-shm"]) writeFileSync(join(data, f), "");
  const canonical = { mcpServers: { "brave-search": { command: "npx", args: ["-y", PKG], env: { BRAVE_API_KEY: "k-test" } } } };
  const opts = (env) => ({ write: false, sessionDir: ses, crowHome: CROW_HOME, canonical, botId: BOT, threadId: "t", gatewayType: "perch", env });
  const w = writeBotMcp(DEF(), opts({ CROW_BOT_CORE_DOORS: "1" }));
  assert.equal(w.noDb, true, JSON.stringify(w.warnings));
  assert.equal(w.coreDoorsDecision.noDb, true);
  const s = w.json.mcpServers;
  assert.match(s["crow-memory"].url, /\/memory-bot\/mcp$/);
  assert.match(s["crow-projects"].url, /\/projects-bot\/mcp$/);
  assert.ok(isStdio(s["brave-search"]), "brave-search stays a stdio child");
  assert.equal(s["brave-search"].cwd, undefined);
  for (const [k, v] of Object.entries(s["brave-search"].env)) {
    assert.ok(!/DB|TASKS/i.test(k), k);
    assert.ok(!/\.db|crow\.db|tasks\.db/.test(String(v)) && !String(v).includes(DATA), k);
  }
  assert.ok(isNoDbIntegrationBlock("brave-search", s["brave-search"]), "the writer's own output matches the reviewed shape");
  const { args, refused } = buildContainPlan({ home, uid: process.getuid(), crowHome: CROW_HOME, dataDir: data, botCacheDir: cache,
    sessionDir: ses, cwd: ses, nodeBin: process.execPath, noDb: w.noDb });
  assert.deepEqual(refused, []);
  for (const f of ["crow.db", "tasks.db", "crow.db-wal", "crow.db-shm"]) {
    assert.ok(!args.includes(join(data, f)), f + " is not bound");
  }
  assert.ok(!args.includes(data), "the data dir is not bound");
});

test("writer: a tampered brave-search block makes the whole opt-in inert (stdio everywhere)", async () => {
  const { writeBotMcp } = await import("../scripts/pi-bots/mcp_writer.mjs");
  const ses = mkdtempSync(join(root, "tamper-ses-"));
  const canonical = { mcpServers: { "brave-search": { command: "npx", args: ["-y", PKG + "@1.2.3"], env: { BRAVE_API_KEY: "k" } } } };
  const w = writeBotMcp(DEF(), { write: false, sessionDir: ses, crowHome: CROW_HOME, canonical, botId: BOT, threadId: "t", gatewayType: "perch",
    env: { CROW_BOT_CORE_DOORS: "1" } });
  assert.equal(w.noDb, false);
  assert.ok(isStdio(w.json.mcpServers["crow-memory"]) && isStdio(w.json.mcpServers["crow-projects"]));
  assert.ok(w.warnings.some((x) => /still needs the database: brave-search/.test(x)));
});

test("flag off or no opt-in: the output is the same as it is with no allow-list entry in play", async () => {
  const { writeBotMcp } = await import("../scripts/pi-bots/mcp_writer.mjs");
  const ses = mkdtempSync(join(root, "off-ses-"));
  const canonical = { mcpServers: { "brave-search": { command: "npx", args: ["-y", PKG], env: { BRAVE_API_KEY: "k-test" } } } };
  for (const [def, env] of [[DEF(), {}], [DEF({ core_doors: undefined }), { CROW_BOT_CORE_DOORS: "1" }]]) {
    const w = writeBotMcp(def, { write: false, sessionDir: ses, crowHome: CROW_HOME, canonical, botId: BOT, threadId: "t", gatewayType: "perch", env });
    assert.equal(w.noDb, false);
    assert.equal(w.coreDoors, null);
    assert.deepEqual(w.warnings.filter((x) => /\[core-doors\]/.test(x)), []);
    const s = w.json.mcpServers;
    for (const n of ["crow-memory", "crow-projects", "brave-search"]) assert.ok(isStdio(s[n]), n);
    assert.deepEqual(s["brave-search"].args, ["-y", PKG]);
    assert.deepEqual(Object.keys(s["brave-search"].env).sort(),
      ["BRAVE_API_KEY", "CROW_ACTOR_BOT_ID", "CROW_ACTOR_BOT_NAME", "CROW_ACTOR_KIND", "CROW_ACTOR_THREAD", "CROW_STORAGE_FROM_HOST"]);
  }
});

test("writer fd path (hydrate + jobId): brave-search env keys unchanged, noDb still true", async () => {
  await setupDoors();
  const { writeBotMcp } = await import("../scripts/pi-bots/mcp_writer.mjs");
  const ses = mkdtempSync(join(root, "hyd-ses-"));
  const canonical = { mcpServers: { "brave-search": { command: "npx", args: ["-y", PKG], env: { BRAVE_API_KEY: "k-test" } } } };
  const w = writeBotMcp(DEF(), { write: false, addonKeys: "hydrate", sessionDir: ses, crowHome: CROW_HOME, canonical, botId: BOT, jobId: "job-1",
    threadId: "t", gatewayType: "perch", env: { CROW_BOT_CORE_DOORS: "1" } });
  assert.equal(w.noDb, true, JSON.stringify(w.warnings));
  assert.deepEqual(Object.keys(w.json.mcpServers["brave-search"].env).sort(),
    ["BRAVE_API_KEY", "CROW_ACTOR_BOT_ID", "CROW_ACTOR_BOT_NAME", "CROW_ACTOR_KIND", "CROW_ACTOR_THREAD", "CROW_STORAGE_FROM_HOST"]);
  assert.ok(isNoDbIntegrationBlock("brave-search", w.json.mcpServers["brave-search"]));
});

test("crow-tasks: a selection no source defines is absent from the final mcpServers, so not a blocker", async () => {
  await setupDoors();
  const { writeBotMcp } = await import("../scripts/pi-bots/mcp_writer.mjs");
  const ses = mkdtempSync(join(root, "tasks-ses-"));
  const def = DEF({ tools: { crow_mcp: ["crow-memory", "crow-projects", "crow-tasks/x"] } });
  const w = writeBotMcp(def, { write: false, sessionDir: ses, crowHome: CROW_HOME, canonical: { mcpServers: {} }, botId: BOT, threadId: "t",
    gatewayType: "perch", env: { CROW_BOT_CORE_DOORS: "1" } });
  assert.ok(!("crow-tasks" in w.json.mcpServers), "no block is created for it");
  assert.ok(!w.servers.includes("crow-tasks"));
  assert.ok(w.warnings.some((x) => /server 'crow-tasks' is selected but absent/.test(x)), "one soft warning says so");
  assert.equal(w.noDb, true, JSON.stringify(w.warnings));
  assert.deepEqual(w.coreDoorsDecision.blockers, []);
});
