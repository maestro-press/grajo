/**
 * T14 (F1 §3.6): THE SYNC DOOR'S ENV NAMES IN A BOT'S MCP CONFIG.
 *
 * A contained bot's stdio `crow-memory` / `ramble` child has no `secrets/`, so it cannot seal an
 * outbox row. The bot engine therefore hands it the door's three names:
 *
 *   CROW_SYNC_DOOR_URL     http://127.0.0.1:<gateway port>/sync-bot/enqueue
 *   CROW_SYNC_DOOR_TOKEN   this boot's `secrets/sync-bot-token` (read here, outside the sandbox)
 *   CROW_SYNC_DOOR_ACTOR   the signed `sync` actor over (bot, thread, gateway), as JSON
 *
 * ONLY to a bot's stdio block for a POLICY server (`SYNC_DOOR_SERVERS`: crow-memory — the door serves
 * no Ramble table, so a Ramble block gets none of the names and a bot's Ramble writes stay local), and
 * only when a COMPLETE block can be minted — the `sharingBotBlock` rule: the token file exists, the
 * caller named a bot, and this process holds the per-boot actor key (or a presigned tuple). Every
 * other block, and every owner spawn, has the names stripped, whatever its source (a canonical
 * file, an add-on entry). And only while `CROW_BOT_CORE_DOORS` is on (gate (e)): the gateway mounts
 * `/sync-bot/enqueue` and rotates `secrets/sync-bot-token` under that same flag, so with it off there
 * is no door to point a block at and the names are stripped instead.
 *
 * That is the same precedent the existing door blocks follow: the token is read from
 * `<CROW_HOME>/secrets` here (the 0700 dir the pi sandbox masks) and only ever lives inside the
 * per-turn config the engine builds — exactly where the board, sharing and reports door tokens
 * already travel, and never anywhere else.
 *
 * Scratch $HOME / CROW_HOME only.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { rmScratch } from "./helpers/safe-rm.js";

const root = mkdtempSync(join(tmpdir(), "mcp-writer-sync-door-"));
const HOMEDIR = join(root, "home");
const CROW_HOME = join(root, "crow");
const SESSION = join(root, "session");
mkdirSync(join(HOMEDIR, ".pi", "agent"), { recursive: true });
mkdirSync(CROW_HOME, { recursive: true });
mkdirSync(SESSION, { recursive: true });
const SAVED = {};
for (const key of ["HOME", "CROW_HOME", "CROW_DATA_DIR", "CROW_DB_PATH", "CROW_GATEWAY_PORT", "CROW_BOT_CORE_DOORS"]) SAVED[key] = process.env[key];
process.env.HOME = HOMEDIR;
process.env.CROW_HOME = CROW_HOME;
process.env.CROW_DATA_DIR = join(CROW_HOME, "data");
process.env.CROW_DB_PATH = join(CROW_HOME, "data", "crow.db");
// The door is mounted under this flag; a block is minted under it too (gate (e)).
process.env.CROW_BOT_CORE_DOORS = "1";
delete process.env.CROW_GATEWAY_PORT;
const CANONICAL = join(root, "canonical.json");
writeFileSync(CANONICAL, JSON.stringify({ mcpServers: {} }));

const TOKEN = "sb_" + "3".repeat(43);
const BOT = "door-env-bot";
const TOKEN_PATH = join(CROW_HOME, "secrets", "sync-bot-token");

const DEF = (ids = ["crow-memory/t", "ramble/t", "plain-addon/t"]) => ({ tools: { crow_mcp: ids } });

let W = null;
let S = null;
let sig = null;

/** The minted names on one block, or undefined for each when absent. */
const doorEnv = (block) => {
  const out = {};
  for (const name of S.SYNC_DOOR_ENV_NAMES) out[name] = block && block.env ? block.env[name] : undefined;
  return out;
};
const hasAny = (block) => Object.values(doorEnv(block)).some((v) => v !== undefined);

function build(def = DEF(), opts = {}) {
  return W.writeBotMcp(def, {
    write: false, sessionDir: SESSION, canonicalPath: CANONICAL, crowHome: CROW_HOME, botId: BOT,
    threadId: "t-1", gatewayType: "gmail", ...opts,
  });
}

before(async () => {
  W = await import("../scripts/pi-bots/mcp_writer.mjs");
  S = await import("../servers/shared/sync-door-policy.js");
  sig = await import("../scripts/pi-bots/actor-sig.mjs");
  sig.initGatewayActorKey();
  // The ramble bundle (an add-on with its own stdio block) and a plain one that is NOT a policy server.
  for (const id of ["ramble", "plain-addon"]) {
    mkdirSync(join(CROW_HOME, "bundles", id, "server"), { recursive: true });
    writeFileSync(join(CROW_HOME, "bundles", id, "manifest.json"), JSON.stringify({
      id, name: id, version: "1.0.0", type: "mcp-server", category: "misc", description: "fixture",
      server: { command: "node", args: ["server/index.js"] },
    }));
    writeFileSync(join(CROW_HOME, "bundles", id, "server", "index.js"), "// fixture\n");
  }
  writeFileSync(join(CROW_HOME, "mcp-addons.json"), JSON.stringify({
    ramble: { command: "node", args: ["server/index.js"] },
    "plain-addon": {
      command: "node", args: ["server/index.js"],
      // A hand-written entry that already carries the names: the writer must strip them.
      env: { PLAIN_SETTING: "on", [S.SYNC_DOOR_ENV.TOKEN]: "leaked-in-the-entry" },
    },
  }));
  mkdirSync(join(CROW_HOME, "secrets"), { recursive: true, mode: 0o700 });
  chmodSync(join(CROW_HOME, "secrets"), 0o700);
  writeFileSync(TOKEN_PATH, `${TOKEN}\n`, { mode: 0o600 });
  chmodSync(TOKEN_PATH, 0o600);
}, { timeout: 60_000 });

after(() => {
  for (const [key, value] of Object.entries(SAVED)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmScratch(root);
});

/* ------------------------------------------------------------------ the policy servers */

test("a bot's crow-memory stdio block carries the door's three names, and Ramble's carries none", () => {
  const res = build();
  {
    const block = res.json.mcpServers["crow-memory"];
    assert.ok(block && block.command, "crow-memory is a stdio block here");
    const env = doorEnv(block);
    assert.equal(env[S.SYNC_DOOR_ENV.URL], "http://127.0.0.1:3001/sync-bot/enqueue");
    assert.equal(env[S.SYNC_DOOR_ENV.TOKEN], TOKEN);
    const actor = JSON.parse(env[S.SYNC_DOOR_ENV.ACTOR]);
    assert.deepEqual(Object.keys(actor).sort(), ["gateway", "id", "kind", "sig", "thread"]);
    assert.equal(actor.kind, "sync");
    assert.equal(actor.id, BOT);
    assert.equal(actor.thread, "t-1");
    assert.equal(actor.gateway, "gmail");
    assert.equal(sig.verifySyncActorSig({ botId: BOT, threadId: "t-1", gatewayType: "gmail", sig: actor.sig }), true);
  }
  // Ramble is off the allow-list: the child gets no door credential it could never use, and its
  // writes stay local.
  const ramble = res.json.mcpServers.ramble;
  assert.ok(ramble && ramble.command, "the Ramble stdio block stays");
  assert.equal(hasAny(ramble), false, "a Ramble block never carries the door names");
});

test("the gateway port is the one the engine passes, and the path/loopback are fixed", () => {
  process.env.CROW_GATEWAY_PORT = "3999";
  try {
    const res = build(DEF(["crow-memory/t"]));
    assert.equal(doorEnv(res.json.mcpServers["crow-memory"])[S.SYNC_DOOR_ENV.URL], "http://127.0.0.1:3999/sync-bot/enqueue");
  } finally {
    delete process.env.CROW_GATEWAY_PORT;
  }
  const explicit = build(DEF(["crow-memory/t"]), { gatewayPort: 3123 });
  assert.equal(doorEnv(explicit.json.mcpServers["crow-memory"])[S.SYNC_DOOR_ENV.URL], "http://127.0.0.1:3123/sync-bot/enqueue");
});

/* --------------------------------------------------------------- every other block */

test("no OTHER block carries the names, even when its entry does", () => {
  const res = build();
  const plain = res.json.mcpServers["plain-addon"];
  assert.ok(plain && plain.command);
  assert.equal(hasAny(plain), false, "a non-policy server never carries the door names");
  assert.equal(plain.env.PLAIN_SETTING, "on", "its own env is untouched");
  assert.equal(plain.env[S.SYNC_DOOR_ENV.TOKEN], undefined, "a token written into an entry is stripped");
  for (const [name, block] of Object.entries(res.json.mcpServers)) {
    if (name === "crow-memory") continue;
    assert.equal(hasAny(block), false, `${name} must not carry the names`);
  }
});

test("an OWNER spawn gets none of the names, whatever the config file says", () => {
  writeFileSync(CANONICAL, JSON.stringify({ mcpServers: { "third-party": { command: "node", args: ["x.js"], env: {
    [S.SYNC_DOOR_ENV.URL]: "http://127.0.0.1:3001/sync-bot/enqueue",
    [S.SYNC_DOOR_ENV.TOKEN]: TOKEN,
    [S.SYNC_DOOR_ENV.ACTOR]: JSON.stringify({ kind: "sync", id: BOT, sig: "x" }),
    KEEP: "me",
  } } } }));
  try {
    const res = build(DEF(["third-party/t"]), { botId: undefined, threadId: undefined, gatewayType: undefined });
    const block = res.json.mcpServers["third-party"];
    assert.ok(block && block.command);
    assert.equal(hasAny(block), false, "an owner spawn never carries the door names");
    assert.equal(block.env.KEEP, "me", "its own env survives");
    for (const name of ["crow-memory", "ramble"]) {
      if (!res.json.mcpServers[name]) continue;
      assert.equal(hasAny(res.json.mcpServers[name]), false, `${name}: no names without a bot`);
    }
  } finally {
    writeFileSync(CANONICAL, JSON.stringify({ mcpServers: {} }));
  }
});

/* ------------------------------------------------------------ an incomplete block */

test("an incomplete block is not minted: no token file, no bot id, no actor key", () => {
  writeFileSync(TOKEN_PATH, "", { mode: 0o600 });
  try {
    const res = build(DEF(["crow-memory/t"]));
    assert.equal(hasAny(res.json.mcpServers["crow-memory"]), false, "no token file: no names");
  } finally {
    writeFileSync(TOKEN_PATH, `${TOKEN}\n`, { mode: 0o600 });
  }
  const noBot = build(DEF(["crow-memory/t"]), { botId: undefined, threadId: undefined, gatewayType: undefined });
  assert.equal(hasAny(noBot.json.mcpServers["crow-memory"]), false, "no bot: no names");
});

test("the helper refuses a token file it cannot read and mints nothing", () => {
  const gone = W.applySyncDoorEnv({}, { crowHome: join(root, "no-such-home"), botId: BOT });
  assert.deepEqual(gone, {});
});

/* -------------------------------------------------------------- the door-shaped blocks */

test("gate (e): with CROW_BOT_CORE_DOORS off no block gets the names, and any carried is stripped", () => {
  const res = W.writeBotMcp(DEF(["crow-memory/t"]), {
    write: false, sessionDir: SESSION, canonicalPath: CANONICAL, crowHome: CROW_HOME, botId: BOT,
    threadId: "t-1", gatewayType: "gmail", env: { CROW_BOT_CORE_DOORS: "0", CROW_GATEWAY_PORT: "3001" },
  });
  const block = res.json.mcpServers["crow-memory"];
  assert.ok(block, "the stdio block stays");
  assert.equal(hasAny(block), false, "the flag is off: the door is not mounted, so no names are minted");

  // The flag on: the same def does get them (positive control).
  const on = build(DEF(["crow-memory/t"]), { env: { CROW_BOT_CORE_DOORS: "1", CROW_GATEWAY_PORT: "3001" } });
  assert.equal(hasAny(on.json.mcpServers["crow-memory"]), true, "with the flag on the child gets the names");
});