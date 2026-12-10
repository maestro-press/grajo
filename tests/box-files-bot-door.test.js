/**
 * Box phase 3, part 2: the door at `/box-files-bot/mcp` and everything that has to know about it.
 *
 * Three credentials, all required (like the core doors): a bearer of the door's OWN path-scoped
 * family (`BOX_FILES_BOT_TOKEN`, rotated at boot only while the flag is on), a signed actor of its
 * own kind (`box-files`), and the bot's VERIFIED definition carrying the owner's grant. The door
 * serves the SAME server factory the owner's mount does, with the bot as a frozen base actor and the
 * folder scope re-read from the verified definition on every call.
 *
 * This file also pins the registries the door has to be added to — and the ones it must stay out of.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmScratch } from "./helpers/safe-rm.js";

const REPO = join(import.meta.dirname, "..");
const roots = [];
const openServers = [];
function scratch() {
  const dir = mkdtempSync(join(tmpdir(), "box-bot-door-"));
  roots.push(dir);
  return dir;
}
after(() => { for (const dir of roots) rmScratch(dir); });
after(async () => {
  for (const server of openServers) {
    await new Promise((resolve) => {
      try { server.closeAllConnections?.(); } catch { /* never listened */ }
      try { server.close(resolve); } catch { resolve(); }
    });
  }
});

/* --------------------------------------------------------------- credentials */

test("the door has its own path-scoped token family, reserved as a MAC domain", async () => {
  const tokens = await import("../servers/gateway/local-token.js");
  const { TOKEN_MAC_FAMILIES } = await import("../servers/shared/token-mac.js");
  const T = tokens.BOX_FILES_BOT_TOKEN;
  assert.ok(T, "BOX_FILES_BOT_TOKEN exists");
  assert.equal(T.name, "box-files-bot");
  const home = scratch();
  const previous = process.env.CROW_HOME;
  process.env.CROW_HOME = home;
  try {
    assert.equal(T.path(), join(home, "secrets", "box-files-bot-token"));
  } finally {
    if (previous === undefined) delete process.env.CROW_HOME; else process.env.CROW_HOME = previous;
  }
  assert.ok(TOKEN_MAC_FAMILIES.includes("mcp_box_files_bot_token_hash"), "its stored verifier has a reserved domain");
  assert.equal(tokens.BOX_FILES_BOT_PATH_RE.test("/box-files-bot/mcp"), true);
  assert.equal(tokens.BOX_FILES_BOT_PATH_RE.test("/box-files-bot/sse"), true);
  assert.equal(tokens.BOX_FILES_BOT_PATH_RE.test("/box-files-bot/messages"), true);
  for (const p of ["/box-files-bot", "/box-files-bot/mcpx", "/box-files-bot/mcp/x", "/box-files/mcp", "/box-files-bot/x/mcp"]) {
    assert.equal(tokens.BOX_FILES_BOT_PATH_RE.test(p), false, p);
  }
});

test("the token is rotated at boot only while the flag is on", async () => {
  const { familyTokensAtBoot } = await import("../servers/gateway/boot/mcp-mounts.js");
  const { BOX_FILES_BOT_TOKEN } = await import("../servers/gateway/local-token.js");
  const on = familyTokensAtBoot({ CROW_BOT_BOX_FILES: "1" });
  const off = familyTokensAtBoot({});
  assert.equal(off.some(([tok]) => tok === BOX_FILES_BOT_TOKEN), false, "flag off: no family, so no token file is minted");
  assert.equal(on.some(([tok]) => tok === BOX_FILES_BOT_TOKEN), true, "flag on: the door's token is rotated");
});

test("the actor kind is its own MAC domain and cannot be replayed from (or into) another door", async () => {
  const sig = await import("../scripts/pi-bots/actor-sig.mjs");
  sig.initGatewayActorKey();
  const signed = sig.signBoxFilesActor({ botId: "keeper", threadId: "t1", gatewayType: "gmail" });
  assert.match(String(signed), /^[0-9a-f]{64}$/);
  assert.equal(sig.verifyBoxFilesActorSig({ botId: "keeper", threadId: "t1", gatewayType: "gmail", sig: signed }), true);
  assert.equal(sig.verifyBoxFilesActorSig({ botId: "other", threadId: "t1", gatewayType: "gmail", sig: signed }), false);
  assert.equal(sig.verifyBoxFilesActorSig({ botId: "keeper", threadId: "t2", gatewayType: "gmail", sig: signed }), false);
  // The same tuple signed for another door never verifies here, and this one never verifies there.
  const memory = sig.signMemoryActor({ botId: "keeper", threadId: "t1", gatewayType: "gmail" });
  assert.equal(sig.verifyBoxFilesActorSig({ botId: "keeper", threadId: "t1", gatewayType: "gmail", sig: memory }), false);
  assert.equal(sig.verifyMemoryActorSig({ botId: "keeper", threadId: "t1", gatewayType: "gmail", sig: signed }), false);
  // A key-less host gets its signature from the signing relay, for exactly this tuple.
  assert.equal(sig.signKindForTuple("box-files", { botId: "keeper", threadId: "t1", gatewayType: "gmail" }), signed);
});

test("the signing relay knows the kind, and signs it only for a granted bot while the flag is on", async () => {
  const relay = await import("../servers/gateway/routes/actor-sign.js");
  assert.ok(relay.ACTOR_SIGN_KINDS.includes("box-files"));
  assert.equal(relay.RELAY_REFUSED_KINDS.includes("box-files"), false);
  const granted = { box_files: { grant: true, folders: ["4242"] } };
  assert.equal(relay.relayKindAllowed("box-files", granted, { CROW_BOT_BOX_FILES: "1" }), true);
  assert.equal(relay.relayKindAllowed("box-files", granted, {}), false, "flag off: the relay signs nothing");
  assert.equal(relay.relayKindAllowed("box-files", { box_files: { grant: false } }, { CROW_BOT_BOX_FILES: "1" }), false, "no grant: nothing to sign");
  assert.equal(relay.relayKindAllowed("box-files", undefined, { CROW_BOT_BOX_FILES: "1" }), false, "an unreadable definition signs nothing");
  // Every other kind is untouched by the rule.
  assert.equal(relay.relayKindAllowed("sharing", undefined, {}), true);
});

/* ------------------------------------------------------------- the mount guard */

function fakeReq({ bearer = null, kind = "box-files", botId = "keeper", threadId = "t1", gatewayType = "gmail", sig = "x" } = {}) {
  const headers = {};
  if (bearer) headers.authorization = `Bearer ${bearer}`;
  if (kind) headers["x-crow-actor-kind"] = kind;
  if (botId) headers["x-crow-actor-id"] = botId;
  if (threadId) headers["x-crow-actor-thread"] = threadId;
  if (gatewayType) headers["x-crow-actor-gateway"] = gatewayType;
  if (sig) headers["x-crow-actor-sig"] = sig;
  return { headers, socket: {}, query: {} };
}

function fakeRes() {
  const res = { statusCode: 0, body: null };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (body) => { res.body = body; return res; };
  return res;
}

async function runGuard(M, opts = {}) {
  const {
    env = { CROW_BOT_BOX_FILES: "1" },
    validToken = true, signed = true,
    read = { ok: true, def: { box_files: { grant: true, folders: ["4242"] } }, row: { enabled: 1, project_id: 7 }, reason: null },
    ...reqOpts
  } = opts;
  const guard = M.boxFilesBotMountAuth({
    env,
    validateToken: async (_req, token) => validToken && token === "door-token",
    verifyActor: () => signed,
    readDef: async () => read,
  });
  const req = { ...fakeReq({ bearer: "door-token", ...reqOpts }), ...(opts.instanceAuth ? { instanceAuth: opts.instanceAuth } : {}) };
  const res = fakeRes();
  let next = false;
  await guard(req, res, () => { next = true; });
  return { req, res, next };
}

test("the guard admits a live token + a signed box-files actor + a verified, granted, enabled bot", async () => {
  const M = await import("../servers/gateway/box-files/bot-door.js");
  const { req, next, res } = await runGuard(M);
  assert.equal(next, true, JSON.stringify(res.body));
  assert.equal(req.localTokenAuth.scope, "box-files-bot");
  assert.equal(req.auth.extra.botId, "keeper");
  assert.equal(req.auth.extra.tokenScope, "box-files-bot");
  assert.equal(M.boxFilesBotCaller(req).botId, "keeper");
  assert.equal(M.boxFilesBotCaller(req).doorScope, "box-files-bot");
  assert.equal(M.boxFilesBotCaller(req).projectId, 7);
});

test("the guard refuses every missing half, before any handler runs", async () => {
  const M = await import("../servers/gateway/box-files/bot-door.js");
  const cases = [
    ["no bearer", { bearer: null }],
    ["wrong token", { validToken: false }],
    ["no signature", { signed: false }],
    ["another kind", { kind: "memory", signed: true }],
    ["no bot id", { botId: null }],
    ["flag off", { env: {} }],
    ["unverified definition", { read: { ok: false, def: null, row: null, reason: "mac" } }],
    ["no grant", { read: { ok: true, def: {}, row: { enabled: 1 }, reason: null } }],
    ["grant not true", { read: { ok: true, def: { box_files: { grant: "yes" } }, row: { enabled: 1 }, reason: null } }],
    ["disabled bot", { read: { ok: true, def: { box_files: { grant: true } }, row: { enabled: 0 }, reason: null } }],
    ["a paired peer's instance auth", { instanceAuth: { instance: { id: "peer" } }, validToken: true }],
  ];
  for (const [label, opts] of cases) {
    const { next, res } = await runGuard(M, opts);
    assert.equal(next, false, label);
    assert.ok([401, 403].includes(res.statusCode), `${label}: ${res.statusCode}`);
  }
  // A missing bearer is a 401; a verified bot that never got the grant is a 403.
  assert.equal((await runGuard(M, { bearer: null })).res.statusCode, 401);
  assert.equal((await runGuard(M, { read: { ok: true, def: {}, row: { enabled: 1 }, reason: null } })).res.statusCode, 403);
});

test("the door's server factory refuses to build for a request its guard never admitted", async () => {
  const M = await import("../servers/gateway/box-files/bot-door.js");
  assert.throws(() => M.createBoxFilesBotServer({ caller: null }), /guard admitted/);
});

test("the door serves the owner's own Box tools with the bot as its frozen base actor", async () => {
  const M = await import("../servers/gateway/box-files/bot-door.js");
  const seen = [];
  const server = M.createBoxFilesBotServer({
    caller: M.boxFilesBotCaller(fakeReq0()),
    createServer: (options) => {
      seen.push(options);
      return { ok: true };
    },
    readDef: async () => ({ ok: true, def: { box_files: { grant: true, folders: ["4242"] } }, row: { enabled: 1 }, reason: null }),
    createDb: () => ({ close() {} }),
  });
  assert.deepEqual(server, { ok: true });
  assert.equal(seen.length, 1);
  const options = seen[0];
  assert.equal(options.writeTools, true, "a bot may propose writes (they are staged)");
  assert.equal(options.taskTools, true);
  assert.deepEqual(options.bot.actor, { kind: "box-files", id: "keeper", botSession: true });
  const scope = await options.bot.readScope();
  assert.deepEqual(scope, { ok: true, folders: ["4242"] }, "the scope is re-read from the verified definition");
});

function fakeReq0() {
  return {
    auth: { extra: { tokenScope: "box-files-bot", botId: "keeper", threadId: "t1", gatewayType: "gmail", projectId: 7, relayed: true, folders: ["4242"] } },
  };
}

/* ------------------------------------------------------------------ the registries */

test("the door path is a bot door, in the operator's order, and a whole mount", async () => {
  const { BOT_DOOR_PREFIXES, isDoorPath } = await import("../servers/shared/bot-doors.js");
  assert.ok(BOT_DOOR_PREFIXES.includes("/box-files-bot/mcp"));
  assert.equal(isDoorPath("/box-files-bot/mcp"), true);
  assert.equal(isDoorPath("/box-files-bot/mcp?x=1"), true);
  assert.equal(isDoorPath("/box-files-bot/mcpx"), false);
  assert.equal(isDoorPath("/box-files/mcp"), false, "the owner's mount is NOT a door");
});

test("the catalog knows the door, so a bot with core doors AND Box keeps its core doors", async () => {
  const catalog = await import("../scripts/pi-bots/crow-server-catalog.mjs");
  assert.ok(catalog.DOOR_SERVED_SERVERS.includes(catalog.BOX_FILES_SERVER));
  assert.equal(catalog.BOX_FILES_BOT_DOOR_PATH, "/box-files-bot/mcp");
  const port = 3001;
  const block = { url: `http://127.0.0.1:${port}/box-files-bot/mcp`, headers: { Authorization: "Bearer t" } };
  assert.equal(catalog.isDoorServedBlock(catalog.BOX_FILES_SERVER, block, port), true);
  assert.equal(catalog.isDoorServedBlock(catalog.BOX_FILES_SERVER, { ...block, url: `http://127.0.0.1:${port}/box-files/mcp` }, port), false);
  // The one reviewed table both the writer and the contain plan read.
  const decision = catalog.decideCoreDoors({
    requested: true,
    gatewayPort: port,
    mcpServers: {
      [catalog.BOX_FILES_SERVER]: block,
      "crow-memory": { url: `http://127.0.0.1:${port}/memory-bot/mcp`, headers: {} },
    },
  });
  assert.equal(decision.noDb, true, "a Box block is a door, so it never costs the bot its database-free tier");
  assert.deepEqual(decision.blockers, []);
});

test("the owner's mount and the router never list or route the bot door", async () => {
  const { isOwnerProjectUrl } = await import("../scripts/pi-bots/mcp_writer.mjs");
  for (const suffix of ["mcp", "sse", "messages"]) {
    assert.equal(isOwnerProjectUrl(`http://127.0.0.1:3001/box-files-bot/${suffix}`), false, `not an owner mount (${suffix})`);
  }
  const routerSrc = readFileSync(join(REPO, "servers/gateway/router.js"), "utf8");
  assert.equal(routerSrc.includes("box-files-bot"), false, "the router never routes the bot door");
  const ownerSrc = readFileSync(join(REPO, "servers/gateway/boot/mcp-mounts.js"), "utf8");
  assert.equal(/mountMcpServer\(\s*app\s*,\s*"\/box-files-bot"/.test(ownerSrc), true, "boot mounts it");
  assert.equal(/"\/box-files"\s*,\s*[^)]*box-files-bot/.test(ownerSrc), false, "the owner's mount is untouched");
});

test("the door is never a public Funnel path", async () => {
  const { PUBLIC_FUNNEL_PREFIXES, isFunnelPublicPath } = await import("../servers/gateway/funnel.js");
  for (const prefix of PUBLIC_FUNNEL_PREFIXES) {
    assert.equal(String(prefix).startsWith("/box-files-bot"), false, `funnel prefix ${prefix}`);
  }
  for (const path of ["/box-files-bot/mcp", "/box-files-bot/sse", "/box-files-bot/messages"]) {
    assert.equal(isFunnelPublicPath(path), false, path);
  }
});

test("with the flag off the door is not mounted, so its path is a plain 404", async () => {
  const { boxFilesBotFlagOn } = await import("../servers/shared/box-files-bot-flag.js");
  const boot = readFileSync(join(REPO, "servers/gateway/boot/mcp-mounts.js"), "utf8");
  // The boot's own rule, read from the source: the guard and the mount live inside the flag check.
  assert.match(boot, /if \(!boxFilesBotFlagOn\(\)\) throw new Error\("the Box-for-bots flag is off"\)/);
  assert.match(boot, /app\.use\("\/box-files-bot", boxFilesBotMountAuth\(/);
  assert.match(boot, /mountMcpServer\(app, "\/box-files-bot",/);
  // And the behaviour: a prefix nothing mounted answers 404, which is what an unmounted door is. The
  // same wiring with the flag on answers (401 without a credential), so the difference IS the flag.
  const express = (await import("express")).default;
  const M = await import("../servers/gateway/box-files/bot-door.js");
  const mount = async (flagOn) => {
    const app = express();
    if (flagOn) {
      app.use("/box-files-bot", M.boxFilesBotMountAuth({
        env: { CROW_BOT_BOX_FILES: "1" },
        validateToken: async () => true,
        verifyActor: () => true,
        readDef: async () => ({ ok: true, def: { box_files: { grant: true, folders: ["4242"] } }, row: { enabled: 1 }, reason: null }),
      }));
      app.post("/box-files-bot/mcp", (_req, res) => res.status(200).json({ ok: true }));
    }
    const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
    openServers.push(server);
    return server.address().port;
  };
  const post = (port) => new Promise((resolve, reject) => {
    const data = "{}";
    const req = http.request({
      host: "127.0.0.1", port, path: "/box-files-bot/mcp", method: "POST", agent: false,
      headers: { "content-type": "application/json", "content-length": Buffer.byteLength(data) },
    }, (res) => { res.resume(); res.on("end", () => resolve(res.statusCode)); });
    req.on("error", reject);
    req.end(data);
  });
  assert.equal(boxFilesBotFlagOn({}), false);
  assert.equal(await post(await mount(false)), 404, "flag off: the path is not a route at all");
  assert.equal(await post(await mount(true)), 401, "flag on: the mount is there and refuses an unsigned caller");
});

test("no Box tool name is ever on the engine's clean-tool lists", async () => {
  const mod = await import("../scripts/pi-bots/outside-text-tools.mjs");
  const names = new Set([...(mod.CLEAN_TOOLS || []), ...(mod.CLEAN_MCP_TOOLS || [])]);
  const { createBoxFilesServer } = await import("../servers/gateway/box-files/mcp.js");
  // The server's whole published surface (read + write + task tools), by the module's own lists.
  const mcp = await import("../servers/gateway/box-files/mcp.js");
  const all = [
    ...mcp.BOX_FILES_TOOL_NAMES, ...mcp.BOX_FILES_WRITE_TOOL_NAMES,
    ...mcp.BOX_FILES_TASK_READ_TOOL_NAMES, ...mcp.BOX_FILES_TASK_WRITE_TOOL_NAMES,
  ];
  assert.ok(all.length >= 12);
  assert.equal(typeof createBoxFilesServer, "function");
  for (const name of all) {
    assert.equal(names.has(name), false, `${name} must never be a clean tool`);
    assert.equal([...names].some((entry) => entry.endsWith(`/${name}`)), false, `${name} must never be a clean MCP tool`);
  }
});

/* ------------------------------------ the two relay marks: a bot's is expected, an add-on's is not */

test("a socket carrying the ADD-ON relay mark is refused; a bot's own relay socket is admitted", async () => {
  const M = await import("../servers/gateway/box-files/bot-door.js");
  const marks = await import("../servers/shared/bot-doors.js");
  const { ADDON_RELAY_SOURCE_V4, RELAY_SOURCE_V4, isRelayedSocket } = marks;
  // Both marks are RELAYED sockets, and the door's decision is taken from the shared classifier, never
  // from a hand-copied address list.
  assert.equal(ADDON_RELAY_SOURCE_V4, "127.0.78.1");
  assert.equal(RELAY_SOURCE_V4, "127.0.77.1");
  for (const spelling of ["127.0.78.1", "::ffff:127.0.78.1"]) {
    assert.equal(isRelayedSocket({ remoteAddress: spelling }), true, spelling);
  }

  const run = async (remoteAddress) => {
    const guard = M.boxFilesBotMountAuth({
      env: { CROW_BOT_BOX_FILES: "1" },
      validateToken: async (_req, token) => token === "door-token",
      verifyActor: () => true,
      readDef: async () => ({
        ok: true, def: { box_files: { grant: true, folders: ["4242"] } }, row: { enabled: 1, project_id: 7 }, reason: null,
      }),
    });
    const req = { ...fakeReq({ bearer: "door-token" }), socket: { remoteAddress } };
    const res = fakeRes();
    let next = false;
    await guard(req, res, () => { next = true; });
    return { req, res, next };
  };

  // A walled ADD-ON's relay: 403, the same fixed text as every other refusal of this door.
  for (const spelling of [ADDON_RELAY_SOURCE_V4, `::ffff:${ADDON_RELAY_SOURCE_V4}`]) {
    const { res, next } = await run(spelling);
    assert.equal(next, false, `${spelling} must not be admitted`);
    assert.equal(res.statusCode, 403, spelling);
    assert.deepEqual(res.body, { jsonrpc: "2.0", id: null, error: { code: -32003, message: "forbidden" } }, spelling);
  }

  // A BOT's own relay is the socket the door exists for: admitted, and recorded as relayed.
  for (const spelling of [RELAY_SOURCE_V4, `::ffff:${RELAY_SOURCE_V4}`]) {
    const { req, res, next } = await run(spelling);
    assert.equal(next, true, `${spelling}: ${JSON.stringify(res.body)}`);
    assert.equal(M.boxFilesBotCaller(req).relayed, true, spelling);
  }

  // A plain loopback socket (no relay at all) is admitted too, and never recorded as relayed.
  const plain = await run("127.0.0.1");
  assert.equal(plain.next, true);
  assert.equal(M.boxFilesBotCaller(plain.req).relayed, false);
});