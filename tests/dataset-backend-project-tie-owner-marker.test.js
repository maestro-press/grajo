/**
 * The OWNER marker can never reach a non-owner.
 *
 * The two add-on servers that read a dataset backend (`bundles/data-dashboard/server/`,
 * `bundles/nominatim/server/`) decide "this is the operator" from ONE env name:
 * `CROW_ACTOR_KIND=owner`. Only the gateway's own spawn of an add-on writes it
 * (`servers/gateway/proxy.js` `addonStdioEnv`/`addonOwnEnv` with `ownerActor`, i.e.
 * `connectAddonServer` → `spawnWalledAddonChild({ownerMode: true})`).
 *
 * Every other way one of these servers reaches a process is pinned here:
 *   1. `scripts/pi-bots/mcp_writer.mjs`: a canonical block (the owner's own generated `.mcp.json`
 *      marks `crow-projects`, and a hand-marked add-on block is just as reachable) is copied for a bot
 *      with the owner marker STRIPPED and then OVERWRITTEN with the bot's actor — for a block that
 *      came from the canonical file and for one that came from the bot's own `mcp-addons.json` entry.
 *   2. the add-on broker (`servers/gateway/addon-broker/` → `spawnWalledAddonChild` broker mode): a
 *      brokered child is built with no storage and `stripActor`, so no `CROW_ACTOR_*` name survives
 *      from the gateway env, the add-on's stored entry, or the wall's own layers.
 *   3. a stored entry value cannot claim the marker either: both spawn-env builders drop every actor
 *      name the add-on's own `env` carries and write the marker only for the owner's spawn.
 *   4. session grants: no grant path spawns these servers at all (the three `/session/*` doors serve
 *      the memory, projects and artifacts servers in-process), so there is no grant env to test — this
 *      file pins the absence by code reference.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildBotMcp, writeBotMcp } from "../scripts/pi-bots/mcp_writer.mjs";
import { wallChildEnv } from "../scripts/addon-sandbox/wall-env.mjs";
import { botSessionEnv } from "../scripts/pi-bots/actor-env.mjs";
import { actorFromEnv, isOwner } from "../servers/research/actor.js";
import { addonOwnEnv, addonStdioEnv } from "../servers/gateway/proxy.js";
import { SESSION_MEMORY_DOOR_PATH, SESSION_PROJECTS_DOOR_PATH, SESSION_ARTIFACTS_DOOR_PATH } from "../servers/gateway/session-grant-doors.js";

const ROOT = join(import.meta.dirname, "..");
const ADDONS = ["data-dashboard", "nominatim"];

const ACTOR_NAMES = (env) => Object.keys(env || {}).filter((k) => k.startsWith("CROW_ACTOR_") || k === "CROW_BOT_SESSION");

/** A canonical file the way the owner's own client would carry the marker. */
function canonicalWithOwnerMarker() {
  return {
    mcpServers: {
      "data-dashboard": { command: "node", args: ["server/index.js"], env: { CROW_APP_ROOT: "/app", CROW_ACTOR_KIND: "owner" } },
      nominatim: { command: "node", args: ["server/index.js"], env: { CROW_ACTOR_KIND: "owner", NOMINATIM_URL: "http://127.0.0.1:8042" } },
    },
  };
}

/** A bot's own `mcp-addons.json` entry, marked the same way (a bot-writable-ish source). */
function botOwnedBlocksWithOwnerMarker() {
  return {
    "data-dashboard": { command: "node", args: ["server/index.js"], env: { CROW_ACTOR_KIND: "owner" } },
    nominatim: { command: "node", args: ["server/index.js"], env: { CROW_ACTOR_KIND: "owner" } },
  };
}

const DEF = { tools: { crow_mcp: ADDONS.map((id) => `${id}/some_tool`) } };

const BOT_ACTOR = { botId: "hank", displayName: "Hank", threadId: "t-1" };

test("a bot's block for these add-ons ends with the BOT's actor, never the owner's (canonical file)", () => {
  const built = buildBotMcp(DEF, canonicalWithOwnerMarker(), { actor: BOT_ACTOR, crowHome: "/nonexistent" });
  for (const id of ADDONS) {
    const env = built.json.mcpServers[id].env;
    assert.equal(env.CROW_ACTOR_KIND, "bot", id);
    assert.equal(env.CROW_ACTOR_BOT_ID, "hank", id);
    assert.equal(env.CROW_ACTOR_BOT_NAME, "Hank", id);
    assert.notEqual(env.CROW_ACTOR_KIND, "owner", id);
  }
  // The canonical source is untouched (the marker is not removed from the owner's own file).
  assert.equal(canonicalWithOwnerMarker().mcpServers["data-dashboard"].env.CROW_ACTOR_KIND, "owner");
});

test("a bot's block for these add-ons ends with the BOT's actor (the bot's own add-on entry)", () => {
  const built = buildBotMcp(DEF, { mcpServers: {} }, {
    actor: BOT_ACTOR, crowHome: "/nonexistent", extraServers: botOwnedBlocksWithOwnerMarker(),
  });
  for (const id of ADDONS) {
    const block = built.json.mcpServers[id];
    assert.ok(block, `${id} is not in the bot's config at all`);
    assert.equal(block.env.CROW_ACTOR_KIND, "bot", id);
    assert.equal(block.env.CROW_ACTOR_BOT_ID, "hank", id);
  }
});

test("with no actor at all the marker is still STRIPPED, never inherited", () => {
  // A caller that names no bot (a validation run, an owner-side build) gets no actor env — and, above
  // all, not the owner's marker from the block it copied.
  const built = buildBotMcp(DEF, canonicalWithOwnerMarker(), { crowHome: "/nonexistent" });
  for (const id of ADDONS) {
    const env = built.json.mcpServers[id].env;
    assert.deepEqual(ACTOR_NAMES(env), [], `${id} kept an actor name: ${ACTOR_NAMES(env).join(", ")}`);
  }
  // The block's other env is untouched, so this is not "the block was dropped".
  assert.equal(built.json.mcpServers["data-dashboard"].env.CROW_APP_ROOT, "/app");
  assert.equal(built.json.mcpServers.nominatim.env.NOMINATIM_URL, "http://127.0.0.1:8042");
});

test("the full writer (writeBotMcp) marks these blocks with the bot, not the owner", () => {
  const r = writeBotMcp(DEF, {
    sessionDir: join("/tmp", "crow-tie-owner-marker-session"), crowHome: "/nonexistent",
    canonical: canonicalWithOwnerMarker(), binding: null, extraServers: {}, botId: "hank", displayName: "Hank", write: false,
  });
  for (const id of ADDONS) {
    assert.equal(r.json.mcpServers[id].env.CROW_ACTOR_KIND, "bot", id);
  }
});

// ------------------------------------------------------------- 2. the broker

test("a brokered child of these add-ons never gets the owner marker", () => {
  for (const id of ADDONS) {
    // The broker builds `ownEnv` from the add-on's STORED entry through `addonOwnEnv`, and that builder
    // drops every actor name the entry carries. So a stored `CROW_ACTOR_KIND=owner` (an entry anyone
    // who can write `mcp-addons.json` could add) never reaches the child's own layer at all.
    const storedEntry = { command: "node", args: ["server/index.js"], env: { CROW_ACTOR_KIND: "owner" } };
    const brokerOwn = addonOwnEnv(storedEntry, { PATH: "/usr/bin", CROW_ACTOR_KIND: "owner" }, id);
    assert.deepEqual(ACTOR_NAMES(brokerOwn), [], `${id} kept an actor name from the stored entry`);

    // (a) The gateway's env claims the owner: the wall strips every actor name from the base layer.
    const fromBase = wallChildEnv({
      id,
      kind: "addon",
      baseEnv: { PATH: "/usr/bin", CROW_ACTOR_KIND: "owner", CROW_BOT_SESSION: "x" },
      ownEnv: brokerOwn,
      noStorage: true,
      stripActor: true,
      credentialKeys: [],
    });
    assert.deepEqual(ACTOR_NAMES(fromBase), [], `${id} kept an actor name: ${ACTOR_NAMES(fromBase).join(", ")}`);
    assert.equal(fromBase.CROW_STORAGE_FROM_HOST, "0", id);

    // (b) The broker's own layer is the ONLY one that may name an actor, and it is the bot the child
    // runs for (proxy.js `brokerOwnEnv` strips the add-on entry first, then applies these).
    const brokerLayer = wallChildEnv({
      id,
      kind: "addon",
      baseEnv: { PATH: "/usr/bin", CROW_ACTOR_KIND: "owner" },
      ownEnv: { CROW_ACTOR_KIND: "bot", CROW_ACTOR_BOT_ID: "hank", CROW_ACTOR_THREAD: "t-1" },
      noStorage: true,
      stripActor: true,
      credentialKeys: [],
    });
    assert.equal(brokerLayer.CROW_ACTOR_KIND, "bot", id);
    assert.equal(brokerLayer.CROW_ACTOR_BOT_ID, "hank", id);
    assert.notEqual(brokerLayer.CROW_ACTOR_KIND, "owner", id);
    assert.equal(brokerLayer.CROW_STORAGE_FROM_HOST, "0", id);
  }

  // The broker call site keeps both halves: the bot's actor names are the only ones a caller may add,
  // and the spawn is asked to strip every other name it can see.
  const proxySrc = readFileSync(join(ROOT, "servers/gateway/proxy.js"), "utf8");
  assert.match(proxySrc, /function brokerOwnEnv\(own, extraEnv, ownerMode\)/);
  assert.match(proxySrc, /k\.startsWith\("CROW_ACTOR_"\) \|\| k === "CROW_BOT_SESSION"\) delete out\[k\]/);
  assert.match(proxySrc, /ownerMode \? \{\} : \{ noStorage: true, stripActor: true/);
});

// ------------------------------------------- 3. the spawn-env builders themselves

test("the owner marker is written ONLY by the owner's spawn, and a stored value cannot claim it", () => {
  const entry = { command: "node", args: [], env: { CROW_ACTOR_KIND: "owner", KEEP: "1" } };
  const base = { PATH: "/usr/bin" };
  // The gateway's own spawn: both spawn-env builders add the marker when the caller says so.
  assert.equal(addonStdioEnv(entry, base, "data-dashboard", { ownerActor: true }).CROW_ACTOR_KIND, "owner");
  assert.equal(addonOwnEnv(entry, base, "data-dashboard", { ownerActor: true }).CROW_ACTOR_KIND, "owner");
  // Any spawn that does not say so has NO actor name at all, whatever the stored entry says.
  for (const env of [
    addonStdioEnv(entry, base, "data-dashboard"),
    addonStdioEnv(entry, base, "data-dashboard", { ownerActor: false }),
    addonOwnEnv(entry, base, "data-dashboard"),
    addonOwnEnv(entry, base, "data-dashboard", { ownerActor: false }),
    // A gateway env that happens to carry one is not the decision either.
    addonStdioEnv({ command: "node", args: [] }, { ...base, CROW_ACTOR_KIND: "owner" }, "nominatim"),
    addonOwnEnv({ command: "node", args: [] }, { ...base, CROW_ACTOR_KIND: "owner" }, "nominatim"),
  ]) {
    assert.deepEqual(ACTOR_NAMES(env), []);
  }
  // The ordinary entry env still arrives (the drop is actor names only).
  assert.equal(addonOwnEnv(entry, base, null, { ownerActor: true }).KEEP, "1");
});

// ------------------------------------------------------------- 4. session grants

test("a contained bot's own engine env is the bot session, never the owner", () => {
  // The engine puts this on the contained pi process; every MCP server the bot spawns inherits it (and
  // every block the writer emitted was overwritten with the same bot actor). Resolved through the same
  // `actorFromEnv` the add-on servers use.
  const resolved = actorFromEnv(botSessionEnv("hank", "Hank"));
  assert.equal(resolved.kind, "bot");
  assert.equal(resolved.id, "hank");
  assert.equal(isOwner(resolved), false);
  // A conflicting marker with no matching bot id is the UNVERIFIED bot: still not the owner.
  assert.equal(isOwner(actorFromEnv({ ...botSessionEnv("hank", "Hank"), CROW_ACTOR_BOT_ID: "vega" })), false);
  assert.equal(actorFromEnv({ ...botSessionEnv("hank", "Hank"), CROW_ACTOR_BOT_ID: "vega" }).kind, "bot");
});

test("no grant path spawns these add-ons at all (so no grant env can carry the marker)", () => {
  // The three `/session/*` doors serve the memory, projects and artifacts MCP servers IN PROCESS,
  // built from the bundle's own factory with the verified grant as their base actor — never an add-on
  // child spawned from an env. Pinned as code references, because "no spawn" has no env to inspect.
  assert.deepEqual([SESSION_MEMORY_DOOR_PATH, SESSION_PROJECTS_DOOR_PATH, SESSION_ARTIFACTS_DOOR_PATH], [
    "/session/memory/mcp", "/session/projects/mcp", "/session/artifacts/mcp",
  ]);
  const doors = readFileSync(join(ROOT, "servers/gateway/session-grant-doors.js"), "utf8");
  for (const spawnOfAddon of ["addonStdioEnv", "addonOwnEnv", "connectAddonServer", "spawnWalledAddonChild", "AddonStdioTransport"]) {
    assert.equal(doors.includes(spawnOfAddon), false, `the grant doors must not spawn an add-on (${spawnOfAddon})`);
  }
  const mounts = readFileSync(join(ROOT, "servers/gateway/boot/mcp-mounts.js"), "utf8");
  for (const id of ADDONS) {
    assert.equal(doors.includes(`bundles/${id}`), false, `a grant door names bundles/${id}`);
    assert.equal(mounts.includes(`bundles/${id}`), false, `a boot mount names bundles/${id}`);
  }
});