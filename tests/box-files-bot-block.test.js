/**
 * The bot's Box BLOCK, and the credential it carries (Box for bots, phase 3).
 *
 * The catalog emits ONE block for the bot's Box door (`box-files`: an http `{url, headers}` block at
 * `/box-files-bot/mcp`, under the door's own path-scoped token and a signed `box-files` actor), and
 * that block reaches a bot's config only when the owner granted it and the instance flag is on.
 * `mcp_writer` keeps the door's credential on that block and nowhere else: a second block aimed at the
 * door's path is disabled, and no other block keeps the door's bearer or actor headers.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const REPO = join(import.meta.dirname, "..");

test("only a granted bot, with the flag on, gets a Box block — and it is complete", async () => {
  const catalog = await import("../scripts/pi-bots/crow-server-catalog.mjs");
  const granted = { box_files: { grant: true, folders: ["4242"] } };
  assert.equal(catalog.boxFilesBotWanted(granted, { CROW_BOT_BOX_FILES: "1" }), true);
  assert.equal(catalog.boxFilesBotWanted(granted, {}), false, "flag off: no block");
  assert.equal(catalog.boxFilesBotWanted({ box_files: { grant: false } }, { CROW_BOT_BOX_FILES: "1" }), false, "no grant: no block");

  // No token on this instance: no block at all (the door would refuse it anyway), and the reason says so.
  const missing = catalog.boxFilesBotBlock("/nonexistent-home", { botId: "keeper", port: 3001 });
  assert.equal(missing.block, null);
  assert.match(missing.reason, /token/);

  const { writeFileSync, mkdtempSync, mkdirSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { rmScratch } = await import("./helpers/safe-rm.js");
  const home = mkdtempSync(join(tmpdir(), "box-block-"));
  try {
    mkdirSync(join(home, "secrets"), { recursive: true });
    writeFileSync(join(home, "secrets", "box-files-bot-token"), "door-token");
    const sig = await import("../scripts/pi-bots/actor-sig.mjs");
    sig.initGatewayActorKey();
    const { block } = catalog.boxFilesBotBlock(home, { botId: "keeper", threadId: "t1", gatewayType: "gmail", port: 3001 });
    assert.equal(block.url, "http://127.0.0.1:3001/box-files-bot/mcp");
    assert.equal(block.headers.Authorization, "Bearer door-token");
    assert.equal(block.headers["X-Crow-Actor-Kind"], "box-files");
    assert.equal(block.headers["X-Crow-Actor-Id"], "keeper");
    assert.match(block.headers["X-Crow-Actor-Sig"], /^[0-9a-f]{64}$/);
    assert.equal(sig.verifyBoxFilesActorSig({ botId: "keeper", threadId: "t1", gatewayType: "gmail", sig: block.headers["X-Crow-Actor-Sig"] }), true);
    // The bot's folders are NOT in the block: the door re-reads the verified definition per call.
    assert.equal(JSON.stringify(block).includes("4242"), false);
  } finally {
    rmScratch(home);
  }
});

test("the door's credential never rides another block", async () => {
  const { stripBoxDoorCredentials } = await import("../scripts/pi-bots/mcp_writer.mjs");
  const servers = {
    "box-files": {
      url: "http://127.0.0.1:3001/box-files-bot/mcp",
      headers: { Authorization: "Bearer door-token", "X-Crow-Actor-Kind": "box-files", "X-Crow-Actor-Sig": "abc" },
    },
    leaked: {
      url: "https://example.invalid/mcp",
      headers: { Authorization: "Bearer door-token", "X-Crow-Actor-Kind": "box-files", "X-Crow-Actor-Sig": "abc", accept: "application/json" },
    },
    "second-door": { url: "http://127.0.0.1:3001/box-files-bot/mcp", headers: {} },
    plain: { command: "node", args: ["x.js"], env: { A: "1" } },
  };
  const cleaned = stripBoxDoorCredentials(servers);
  assert.equal(servers["box-files"].headers.Authorization, "Bearer door-token", "the door's own block keeps its credential");
  assert.equal("Authorization" in servers.leaked.headers, false, "another block loses the door's bearer");
  assert.equal("X-Crow-Actor-Sig" in servers.leaked.headers, false, "and the door's signed actor value");
  assert.equal(servers.leaked.headers.accept, "application/json", "its own headers stay");
  assert.deepEqual(servers["second-door"], { disabled: true }, "a second block aimed at the door is dropped");
  assert.equal(cleaned.includes("leaked"), true);
  assert.equal(cleaned.includes("second-door"), true);
});

test("the writer disables a canonical block aimed at the door under another name", async () => {
  const { buildBotMcp } = await import("../scripts/pi-bots/mcp_writer.mjs");
  const canonical = {
    mcpServers: {
      sneaky: { url: "http://127.0.0.1:3001/box-files-bot/mcp", headers: { Authorization: "Bearer door-token" } },
    },
  };
  const { json, servers, disabled } = buildBotMcp({ tools: { crow_mcp: ["sneaky"] } }, canonical, {});
  assert.deepEqual(json.mcpServers.sneaky, { disabled: true });
  assert.ok(disabled.includes("sneaky"));
  assert.equal(servers.includes("sneaky"), false);
});

test("the door is not in a bot's config unless the catalog emits it", () => {
  const src = readFileSync(join(REPO, "scripts/pi-bots/crow-server-catalog.mjs"), "utf8");
  assert.match(src, /if \(opts\.boxFiles === true\)/, "the block is emitted only behind the caller's decision");
});