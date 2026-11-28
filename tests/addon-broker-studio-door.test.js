/**
 * The reviewed bot door for a brokered Studio child (D3b follow-up, "studio bot door").
 *
 * A broker child of a door add-on gets NO owner door token (review I1). Studio's broker child
 * instead gets a token of its own from `servers/shared/addon-broker-doors.js`: minted at the
 * broker spawn, held in a store separate from the owner's door slot, admitting only Studio's
 * seven agent routes, carrying the bot's fixed actor, cleared with the child. The Studio web
 * layer takes the author and the project from that credential, never from the request.
 *
 * Real HTTP from the add-on relay's source address (127.0.78.x routes to lo on Linux) for the
 * route layer; the wall is exercised through `createWallContext` + the real `wrapAddonSpawn`
 * with a fake probe/plan (no bwrap). Scratch homes only.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
import { WebSocketServer } from "ws";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  BROKER_DOOR_ADDONS, brokerDoorPredicateFor, clearBrokerDoorToken, isBrokerDoorAddon,
  mintBrokerDoorToken, validateBrokerDoorToken,
} from "../servers/shared/addon-broker-doors.js";
import { clearAddonDoorToken, mintAddonDoorToken, validateAddonDoorToken } from "../servers/shared/addon-doors.js";
import { ADDON_RELAY_SOURCE_V4, isAddonRelayAddr } from "../servers/shared/bot-doors.js";
import { createWallContext } from "../scripts/addon-sandbox/gateway-wall.mjs";
import { wrapAddonSpawn } from "../scripts/addon-sandbox/spawn.mjs";
import { buildAddonPlan } from "../scripts/addon-sandbox/plan.mjs";
import { createAddonBroker } from "../servers/gateway/addon-broker/broker.js";

const T = realpathSync(mkdtempSync(join(tmpdir(), "addon-broker-studio-door-")));
after(() => rmSync(T, { recursive: true, force: true }));

const MARK = ADDON_RELAY_SOURCE_V4;
const LOOPBACK = "127.0.0.1";
const OWN_PROJECT = 21;
const OTHER_PROJECT = 22;
const SONG_OWN = "0b1e0000-0000-4000-8000-000000000001";
const SONG_OTHER = "0b1e0000-0000-4000-8000-000000000002";
// In hank's own project but not hank's: one the owner made (or one made before creators were
// recorded: both read as no creator), and one another bot made.
const SONG_OWNER = "0b1e0000-0000-4000-8000-000000000003";
const SONG_PEER = "0b1e0000-0000-4000-8000-000000000004";
const SONG_MISSING = "0b1e0000-0000-4000-8000-0000000000ff";
const HANK = { botId: "hank", botName: "Hank", threadId: "thread-1", projectId: OWN_PROJECT };
const OTHER_BOT = { botId: "other", botName: "Other", threadId: "thread-9", projectId: OTHER_PROJECT };
const VOICE = { botId: "crow.voice", botName: "Crow", threadId: "v-1", projectId: OWN_PROJECT };

const ALLOWED = [
  ["GET", "/api/studio/agent/songs"],
  ["POST", "/api/studio/agent/songs"],
  ["GET", `/api/studio/agent/songs/${SONG_OWN}/snapshot`],
  ["GET", `/api/studio/agent/songs/${SONG_OWN}/history`],
  ["POST", `/api/studio/agent/songs/${SONG_OWN}/command`],
  ["POST", `/api/studio/agent/songs/${SONG_OWN}/undo`],
  ["POST", `/api/studio/agent/songs/${SONG_OWN}/redo`],
];
const EXCLUDED = [
  ["GET", "/api/studio/songs"],
  ["POST", "/api/studio/songs"],
  ["GET", `/api/studio/songs/${SONG_OWN}/project-bot`],
  ["POST", `/api/studio/songs/${SONG_OWN}/project-bot/studio-tools`],
  ["PUT", "/api/studio/layout-template"],
  ["DELETE", "/api/studio/layout-template"],
  ["PUT", "/api/studio/takes/t1"],
  ["GET", `/api/studio/songs/${SONG_OWN}/renders/mix.wav`],
  ["GET", "/api/studio/ws"],
  ["GET", "/dashboard/studio/assets/engine-module.js"],
  // wrong method, extra segment, prefix games, encoded/rewrite shapes on agent paths
  ["POST", `/api/studio/agent/songs/${SONG_OWN}/snapshot`],
  ["GET", `/api/studio/agent/songs/${SONG_OWN}/command`],
  ["DELETE", `/api/studio/agent/songs/${SONG_OWN}`],
  ["GET", `/api/studio/agent/songs/${SONG_OWN}/snapshot/extra`],
  ["GET", "/api/studio/agent/songs/a/b/snapshot"],
  ["GET", "/api/studio/agent/songs/%2e%2e/snapshot"],
  ["GET", "/api/studio/agent/songs/../songs"],
  ["GET", "/api/studio/agent"],
  // not studio at all
  ["POST", "/api/kiosk/internal/announce"],
  ["POST", "/api/addon-doors/browser/container"],
  ["POST", "/memory-bot/mcp"],
  ["POST", "/addon-bot/studio/mcp"],
  ["GET", "/dashboard"],
];

// ---- the store -----------------------------------------------------------

test("only studio has a broker door set, and it is exactly the seven agent routes", () => {
  assert.deepEqual(Object.keys(BROKER_DOOR_ADDONS), ["studio"]);
  assert.equal(isBrokerDoorAddon("studio"), true);
  for (const id of ["kiosk", "browser", "toString", "__proto__", ""]) assert.equal(isBrokerDoorAddon(id), false, id);
  assert.throws(() => mintBrokerDoorToken("kiosk", HANK));
  assert.equal(Object.isFrozen(BROKER_DOOR_ADDONS.studio), true);
});

test("a broker token admits each allowed route with the bot's actor, and nothing else", () => {
  const token = mintBrokerDoorToken("studio", HANK);
  try {
    assert.match(token, /^[0-9a-f]{64}$/);
    for (const [m, p] of ALLOWED) {
      const c = validateBrokerDoorToken(token, "studio", m, p);
      assert.ok(c, `${m} ${p}`);
      assert.equal(c.botId, "hank");
      assert.equal(c.projectId, OWN_PROJECT);
      assert.equal(c.threadId, "thread-1");
      assert.equal(Object.isFrozen(c), true);
    }
    for (const [m, p] of EXCLUDED) assert.equal(validateBrokerDoorToken(token, "studio", m, p), null, `${m} ${p}`);
    assert.equal(validateBrokerDoorToken(token, "kiosk", "POST", "/api/kiosk/internal/announce"), null);
    const pred = brokerDoorPredicateFor("studio");
    for (const [m, p] of ALLOWED) assert.equal(pred(`${p}?limit=5`, m), true, `${m} ${p}`);
    for (const [m, p] of EXCLUDED) assert.equal(pred(p, m), false, `${m} ${p}`);
    assert.equal(brokerDoorPredicateFor("kiosk")("/api/kiosk/internal/announce", "POST"), false);
  } finally { clearBrokerDoorToken(token); }
});

test("the broker token is not an owner door token and never touches the owner's slot", () => {
  const owner = mintAddonDoorToken("studio");
  try {
    const bot = mintBrokerDoorToken("studio", HANK);
    assert.equal(validateAddonDoorToken(bot, "studio", "GET", "/api/studio/agent/songs"), false, "a bot token is not an owner token");
    assert.equal(validateBrokerDoorToken(owner, "studio", "GET", "/api/studio/agent/songs"), null, "an owner token is not a bot token");
    assert.equal(validateAddonDoorToken(owner, "studio", "GET", "/api/studio/agent/songs"), true, "owner token still live after the mint");
    clearBrokerDoorToken(bot);
    clearAddonDoorToken("studio", bot);
    assert.equal(validateAddonDoorToken(owner, "studio", "GET", "/api/studio/agent/songs"), true, "owner token still live after the clear");
    assert.equal(validateBrokerDoorToken(bot, "studio", "GET", "/api/studio/agent/songs"), null, "the bot token is dead after its clear");
  } finally { clearAddonDoorToken("studio", owner); }
});

test("one live token per broker child key; another child's token stays its own", () => {
  const a = mintBrokerDoorToken("studio", HANK);
  const b = mintBrokerDoorToken("studio", OTHER_BOT);
  const a2 = mintBrokerDoorToken("studio", HANK);
  try {
    assert.equal(validateBrokerDoorToken(a, "studio", "GET", "/api/studio/agent/songs"), null, "re-mint for the same key replaced it");
    assert.equal(validateBrokerDoorToken(a2, "studio", "GET", "/api/studio/agent/songs").botId, "hank");
    assert.equal(validateBrokerDoorToken(b, "studio", "GET", "/api/studio/agent/songs").botId, "other");
    clearBrokerDoorToken(a); // a stale token clears nothing
    assert.ok(validateBrokerDoorToken(a2, "studio", "GET", "/api/studio/agent/songs"));
  } finally { clearBrokerDoorToken(a2); clearBrokerDoorToken(b); }
});

test("an unusable actor is refused at mint", () => {
  for (const bad of [{}, { ...HANK, botId: "a b" }, { ...HANK, threadId: "" }, { ...HANK, threadId: "x\ny" }, { ...HANK, projectId: -1 }, { ...HANK, projectId: "7x" }]) {
    assert.throws(() => mintBrokerDoorToken("studio", bad));
  }
});

// ---- the Studio web layer --------------------------------------------------

function request(port, { method = "GET", path = "/", localAddress = MARK, body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = http.request({
      host: "127.0.0.1", port, method, path, localAddress,
      headers: { ...(payload ? { "content-type": "application/json", "content-length": payload.length } : {}), ...headers },
    }, (res) => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (c) => { data += c; });
      res.on("end", () => { let parsed = null; try { parsed = JSON.parse(data); } catch { parsed = null; } resolve({ status: res.statusCode, body: parsed }); });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function studioApp(t, { projects = { hank: OWN_PROJECT, other: OTHER_PROJECT, "crow.voice": OWN_PROJECT }, withBrokerValidate = true } = {}) {
  const mod = await import("../bundles/studio/server/web.js").catch(() => null);
  if (!mod?.createStudioWeb) return null;
  const { newSongDoc } = await import("../bundles/studio/server/doc.js");
  const crowHome = mkdtempSync(join(T, "studio-home-"));
  const bootToken = mod.ensureAgentToken(crowHome);
  const songs = [
    { id: SONG_OWN, project_id: OWN_PROJECT, created_by_bot: "hank" },
    { id: SONG_OTHER, project_id: OTHER_PROJECT, created_by_bot: "other" },
    { id: SONG_OWNER, project_id: OWN_PROJECT, created_by_bot: null },
    { id: SONG_PEER, project_id: OWN_PROJECT, created_by_bot: "peer" },
  ];
  const calls = [];
  const hub = {
    listSongs: async (filter = {}) => { calls.push({ op: "list", filter }); return songs.filter((s) => !filter.project_ids || filter.project_ids.includes(s.project_id)); },
    openSong: async (id) => { calls.push({ op: "open", id }); return { snapshot: {}, doc: newSongDoc() }; },
    runCommand: async (r) => { calls.push({ op: "command", ...r }); return { ok: true }; },
    history: async (id) => { calls.push({ op: "history", id }); return []; },
    undo: async (r) => { calls.push({ op: "undo", ...r }); return { ok: true }; },
    redo: async (r) => { calls.push({ op: "redo", ...r }); return { ok: true }; },
    createSong: async (r) => {
      calls.push({ op: "create", ...r });
      songs.push({ id: "new-song", project_id: Number(r.project_id), created_by_bot: r.created_by_bot ?? null });
      return { ok: true, song_id: "new-song" };
    },
  };
  const web = mod.createStudioWeb({
    hub, Router: express.Router, WebSocketServer,
    auth: {
      isAllowedNetwork: () => true, sessionFromRequest: () => null, verifySession: async () => null, csrfTokenAccepted: () => false,
      classifyPeer: (req) => ({ via: String(req.socket?.remoteAddress) === LOOPBACK ? "local" : "remote" }),
      isAddonRelayed: (req) => isAddonRelayAddr(req.socket?.remoteAddress),
      validateAddonDoor: validateAddonDoorToken,
      ...(withBrokerValidate ? { validateBrokerDoor: validateBrokerDoorToken } : {}),
    },
    botScope: { projectOf: async (id) => projects[id] ?? null, isVoiceBot: (id) => id === "crow.voice" },
    crowHome, bundleDir: null,
  });
  const app = express();
  app.use(express.json({ limit: "1mb" }));
  app.use(web.router((req, res) => res.status(401).json({ error: "login" })));
  const server = http.createServer(app);
  const conns = new Set();
  server.on("connection", (c) => { conns.add(c); c.on("close", () => conns.delete(c)); });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => { for (const c of conns) c.destroy(); server.close(() => r()); }));
  return { port: server.address().port, calls, bootToken };
}

const st = (token, extra = {}) => ({ "x-studio-token": token, ...extra });
const cmdBody = (author) => ({ cmd_id: "c1", command: "transport.play", args: {}, ...(author ? { author } : {}) });

test("web: the bot credential admits every agent route and the hub sees the bot, not the owner", async (t) => {
  const app = await studioApp(t);
  if (!app) return t.skip("the studio bundle's dependencies are not installed in this checkout");
  const token = mintBrokerDoorToken("studio", HANK);
  t.after(() => clearBrokerDoorToken(token));
  // The request names the operator's own unscoped MCP id: it must be ignored.
  const lie = { "x-studio-author": "mcp" };
  const liar = { id: "mcp", label: "You" };

  const list = await request(app.port, { path: "/api/studio/agent/songs", headers: st(token, lie) });
  assert.equal(list.status, 200);
  assert.deepEqual(list.body.map((s) => s.id), [SONG_OWN], "only the bot's own project");
  const listOther = await request(app.port, { path: `/api/studio/agent/songs?project_id=${OTHER_PROJECT}`, headers: st(token, lie) });
  assert.deepEqual(listOther.body, []);

  const snap = await request(app.port, { path: `/api/studio/agent/songs/${SONG_OWN}/snapshot`, headers: st(token, lie) });
  assert.equal(snap.status, 200);
  assert.equal(snap.body.project_id, OWN_PROJECT);
  assert.equal(snap.body.read_only, false);
  assert.equal((await request(app.port, { path: `/api/studio/agent/songs/${SONG_OWN}/history`, headers: st(token, lie) })).status, 200);

  for (const op of ["command", "undo", "redo"]) {
    const r = await request(app.port, { method: "POST", path: `/api/studio/agent/songs/${SONG_OWN}/${op}`, headers: st(token), body: { ...cmdBody(liar), entry_id: "e1" } });
    assert.equal(r.status, 200, op);
  }
  const created = await request(app.port, { method: "POST", path: "/api/studio/agent/songs", headers: st(token), body: { project_id: OWN_PROJECT, title: "x", author: liar } });
  assert.equal(created.status, 200);
  const createdElsewhere = await request(app.port, { method: "POST", path: "/api/studio/agent/songs", headers: st(token), body: { project_id: OTHER_PROJECT, title: "x", author: liar } });
  assert.equal(createdElsewhere.status, 404);

  const writes = app.calls.filter((c) => ["command", "undo", "redo", "create"].includes(c.op));
  assert.equal(writes.length, 4);
  for (const w of writes) {
    assert.deepEqual(w.author, { kind: "agent", id: "agent:bot:hank", label: "Hank" }, `${w.op} author comes from the credential`);
  }
  assert.ok(app.calls.filter((c) => c.op === "list").every((c) => JSON.stringify(c.filter) === JSON.stringify({ project_ids: [OWN_PROJECT] })), "every listing is pinned");
});

test("web: another bot's credential cannot reach this bot's project", async (t) => {
  const app = await studioApp(t);
  if (!app) return t.skip("the studio bundle's dependencies are not installed in this checkout");
  const token = mintBrokerDoorToken("studio", OTHER_BOT);
  t.after(() => clearBrokerDoorToken(token));
  const asHank = { "x-studio-author": "bot:hank" };
  assert.equal((await request(app.port, { path: `/api/studio/agent/songs/${SONG_OWN}/snapshot`, headers: st(token, asHank) })).status, 404);
  const cmd = await request(app.port, { method: "POST", path: `/api/studio/agent/songs/${SONG_OWN}/command`, headers: st(token), body: cmdBody({ id: "bot:hank" }) });
  assert.equal(cmd.status, 404);
  assert.equal(app.calls.some((c) => c.op === "command"), false);
  const list = await request(app.port, { path: `/api/studio/agent/songs?project_id=${OWN_PROJECT}`, headers: st(token, asHank) });
  assert.deepEqual(list.body, []);
});

test("web: refused after the child's clear, off the relay mark, and without the gateway's validator", async (t) => {
  const app = await studioApp(t);
  if (!app) return t.skip("the studio bundle's dependencies are not installed in this checkout");
  const token = mintBrokerDoorToken("studio", HANK);
  // Off the mark: a plain loopback caller presenting a bot token is judged against the boot token.
  const plain = await request(app.port, { path: "/api/studio/agent/songs", localAddress: LOOPBACK, headers: st(token) });
  assert.equal(plain.status, 401);
  assert.deepEqual(plain.body, { ok: false, error: "unauthorized" });
  // The boot token is still not accepted from the mark.
  assert.equal((await request(app.port, { path: "/api/studio/agent/songs", headers: st(app.bootToken) })).status, 401);
  clearBrokerDoorToken(token);
  const dead = await request(app.port, { path: "/api/studio/agent/songs", headers: st(token) });
  assert.equal(dead.status, 401);
  assert.deepEqual(dead.body, { ok: false, error: "unauthorized" });

  const old = await studioApp(t, { withBrokerValidate: false });
  const live = mintBrokerDoorToken("studio", HANK);
  t.after(() => clearBrokerDoorToken(live));
  assert.equal((await request(old.port, { path: "/api/studio/agent/songs", headers: st(live) })).status, 401, "a layer without the validator fails closed");
});

test("web: a project move ends the bot's view; the voice bot is pinned and read-only", async (t) => {
  const moved = await studioApp(t, { projects: { hank: OTHER_PROJECT } });
  if (!moved) return t.skip("the studio bundle's dependencies are not installed in this checkout");
  const token = mintBrokerDoorToken("studio", HANK);
  t.after(() => clearBrokerDoorToken(token));
  assert.deepEqual((await request(moved.port, { path: "/api/studio/agent/songs", headers: st(token) })).body, []);
  assert.equal((await request(moved.port, { path: `/api/studio/agent/songs/${SONG_OTHER}/snapshot`, headers: st(token) })).status, 404);

  const app = await studioApp(t);
  const voice = mintBrokerDoorToken("studio", VOICE);
  t.after(() => clearBrokerDoorToken(voice));
  const list = await request(app.port, { path: "/api/studio/agent/songs", headers: st(voice) });
  assert.deepEqual(list.body.map((s) => s.id), [SONG_OWN, SONG_OWNER, SONG_PEER], "the voice bot (read-only, exempt from creator-only) sees only its own project through the bot door");
  assert.equal((await request(app.port, { path: `/api/studio/agent/songs/${SONG_OTHER}/snapshot`, headers: st(voice) })).status, 404);
  const snap = await request(app.port, { path: `/api/studio/agent/songs/${SONG_OWN}/snapshot`, headers: st(voice) });
  assert.equal(snap.body.read_only, true);
  const w = await request(app.port, { method: "POST", path: `/api/studio/agent/songs/${SONG_OWN}/command`, headers: st(voice), body: cmdBody() });
  assert.equal(w.body?.code, "read_only");
  assert.equal(app.calls.some((c) => c.op === "command"), false);
});

test("web: the owner's door token keeps its behaviour (the author it names is still taken)", async (t) => {
  const app = await studioApp(t);
  if (!app) return t.skip("the studio bundle's dependencies are not installed in this checkout");
  const owner = mintAddonDoorToken("studio");
  t.after(() => clearAddonDoorToken("studio", owner));
  const list = await request(app.port, { path: "/api/studio/agent/songs", headers: st(owner) });
  assert.deepEqual(list.body.map((s) => s.id), [SONG_OWN, SONG_OTHER, SONG_OWNER, SONG_PEER], "the owner's own MCP session is unscoped, as before");
});

// ---- the wall ---------------------------------------------------------------

function layout(id) {
  const home = mkdtempSync(join(T, "home-"));
  const crowHome = join(home, ".crow");
  const dataDir = join(crowHome, "data");
  const appRoot = mkdtempSync(join(T, "app-"));
  mkdirSync(join(dataDir, id), { recursive: true, mode: 0o700 });
  mkdirSync(join(appRoot, "registry"), { recursive: true });
  writeFileSync(join(appRoot, "registry", "addon-past-defaults.json"), JSON.stringify({ version: 1, defaults: {} }));
  mkdirSync(join(appRoot, "bundles", id), { recursive: true });
  writeFileSync(join(appRoot, "bundles", id, "manifest.json"), JSON.stringify({
    id, name: id, description: "a fixture add-on", type: "mcp-server", category: "testing", version: "1.0.0",
    server: { command: "node", args: [] },
  }));
  return { home, crowHome, dataDir, appRoot };
}

function wallWith(id) {
  const { home, crowHome, dataDir, appRoot } = layout(id);
  const seen = { wraps: [], mints: [], relays: [] };
  const ctx = createWallContext({
    crowHome, appRoot, dataDir, home, nodeBin: process.execPath, gatewayPort: 3001, gatewayEnv: {},
    deps: {
      dockerView: () => ({ snapshot: async () => ({ publishes: [], containers: [], subnets: [], addonProjects: new Map() }) }),
      tailscaleStatus: async () => null,
      interfaces: () => ({}),
      wrapAddonSpawn: (o) => {
        seen.wraps.push(o);
        return wrapAddonSpawn({
          ...o,
          deps: {
            probe: () => ({ ok: true, pidns: true, bwrap: "/usr/bin/bwrap" }),
            buildPlan: (p) => ({
              args: [], env: {}, unsetEnv: [], refused: [],
              fds: typeof p.doorTokenFd === "number" ? [{ fd: -1, childFd: 7, role: "door-token" }] : [],
              net: { sock: "/run/crow-net/relay.sock", ports: [3001], proxyPort: 3128 },
            }),
            seccompSupported: () => false,
            mintToken: (x) => { seen.mints.push(x); return mintAddonDoorToken(x); },
            createRelay: (cfg) => { seen.relays.push(cfg); return { close() {} }; },
          },
        });
      },
    },
  });
  return { ctx, seen };
}

const BROKER_START = (id, extra = {}) => ({
  id, entry: { command: "node", args: [] }, command: "node", args: [], kind: "addon",
  dataSubdir: "bots/0123456789abcdef", noDb: true, noStorage: true, stripActor: true,
  baseEnv: { CROW_ADDON_DOOR_TOKEN_FILE: "/x" },
  ...extra,
});

test("wall: a brokered studio child gets its bot credential, the owner's token is untouched, and close clears it", async () => {
  const owner = mintAddonDoorToken("studio");
  try {
    const { ctx, seen } = wallWith("studio");
    const wall = await ctx.startAddonWall(BROKER_START("studio", { brokerDoor: HANK }));
    let botToken = null;
    try {
      assert.deepEqual(seen.wraps[0].profile.doors, [], "still no owner doors (I1)");
      assert.equal(seen.wraps[0].profile.brokerDoor, "studio");
      assert.deepEqual(seen.mints, [], "the owner's door slot is never minted");
      assert.deepEqual(Object.keys(wall.env).filter((k) => k.startsWith("CROW_ADDON_DOOR")), ["CROW_ADDON_DOOR_TOKEN_FILE"]);
      assert.equal(wall.env.CROW_ADDON_DOOR_TOKEN_FILE, "/run/crow-addon/door-token");
      const pipe = wall.stdioExtra.find((e) => e.role === "door-token");
      botToken = pipe?.data;
      assert.match(botToken, /^[0-9a-f]{64}$/);
      const claims = validateBrokerDoorToken(botToken, "studio", "GET", "/api/studio/agent/songs");
      assert.equal(claims.botId, "hank");
      assert.equal(claims.projectId, OWN_PROJECT);
      assert.equal(validateAddonDoorToken(owner, "studio", "GET", "/api/studio/agent/songs"), true);
      const isDoor = seen.relays[0].addon.isDoor;
      assert.equal(isDoor("/api/studio/agent/songs", "GET"), true);
      assert.equal(isDoor("/api/studio/layout-template", "PUT"), false);
      assert.equal(isDoor("/api/kiosk/internal/announce", "POST"), false);
    } finally { wall.cleanup(); }
    assert.equal(validateBrokerDoorToken(botToken, "studio", "GET", "/api/studio/agent/songs"), null, "dead after the child's cleanup");
    assert.equal(validateAddonDoorToken(owner, "studio", "GET", "/api/studio/agent/songs"), true, "owner's token survives the close");
  } finally { clearAddonDoorToken("studio", owner); }
});

test("wall: a non-studio broker child gets no door even when asked; an owner start is unchanged", async () => {
  const { ctx, seen } = wallWith("kiosk");
  const wall = await ctx.startAddonWall(BROKER_START("kiosk", { brokerDoor: HANK }));
  try {
    assert.deepEqual(seen.wraps[0].profile.doors, []);
    assert.equal(seen.wraps[0].profile.brokerDoor, undefined);
    assert.deepEqual(seen.mints, []);
    assert.equal(wall.stdioExtra.some((e) => e.role === "door-token"), false);
    assert.deepEqual(Object.keys(wall.env).filter((k) => k.startsWith("CROW_ADDON_DOOR")), []);
  } finally { wall.cleanup(); }

  // A brokerDoor on an OWNER start (no bot data folder) is ignored: the owner's door as before.
  const o = wallWith("studio");
  const ownerWall = await o.ctx.startAddonWall({ id: "studio", entry: { command: "node", args: [] }, command: "node", args: [], kind: "addon", brokerDoor: HANK });
  try {
    assert.deepEqual(o.seen.wraps[0].profile.doors, ["studio"]);
    assert.equal(o.seen.wraps[0].profile.brokerDoor, undefined);
    assert.deepEqual(o.seen.mints, ["studio"]);
    const tok = ownerWall.stdioExtra.find((e) => e.role === "door-token").data;
    assert.equal(validateBrokerDoorToken(tok, "studio", "GET", "/api/studio/agent/songs"), null);
  } finally { ownerWall.cleanup(); }

  // A studio broker child WITHOUT a brokerDoor actor gets nothing (I1 exactly as before).
  const n = wallWith("studio");
  const plainWall = await n.ctx.startAddonWall(BROKER_START("studio"));
  try {
    assert.equal(plainWall.stdioExtra.some((e) => e.role === "door-token"), false);
    assert.deepEqual(n.seen.mints, []);
  } finally { plainWall.cleanup(); }
});

test("plan: a broker door opens the gateway port in the relay, like an owner door", () => {
  const { home, crowHome, dataDir, appRoot } = layout("acme");
  mkdirSync(join(crowHome, "bundles", "acme"), { recursive: true });
  const relayDir = mkdtempSync(join(T, "relay-"));
  const profile = (over) => ({
    id: "acme", source: "repo", network: { internet: true, hosts: [] }, doors: [],
    files: { read: [], write: [], oauthDir: null, state: [] }, crowDb: false, ownEnvFile: false, refused: [],
    label: { en: [], es: [] }, ...over,
  });
  const plan = (p) => buildAddonPlan({
    id: "acme", profile: p, entry: { command: "node", args: [] }, home, crowHome, appRoot, nodeBin: process.execPath,
    dataDir, gatewayPort: 3001, otherHomes: [], selfTargets: [], relayDir,
  });
  assert.deepEqual(plan(profile({})).net.ports, []);
  assert.deepEqual(plan(profile({ brokerDoor: "acme" })).net.ports, [3001]);
  assert.deepEqual(plan(profile({ brokerDoor: "other" })).net.ports, [], "only its own id counts");
});

// ---- the broker ---------------------------------------------------------------

test("broker: only a studio child is spawned with the bot's door actor", async () => {
  const spawns = [];
  const broker = createAddonBroker({
    spawnChild: async (id, cfg, opts) => { spawns.push({ id, opts }); return { client: { close: async () => {} }, transport: {}, tools: [] }; },
    readEntry: () => ({ command: "x" }), crowHome: "/nonexistent-crow-home", readWorkspacePin: () => null,
  });
  (await broker.acquire({ botId: "hank", botName: "Hank", threadId: "t1", addonId: "studio", projectId: OWN_PROJECT })).release();
  (await broker.acquire({ botId: "hank", botName: "Hank", threadId: "t1", addonId: "kiosk", projectId: OWN_PROJECT })).release();
  assert.deepEqual(spawns[0].opts.brokerDoor, { botId: "hank", botName: "Hank", threadId: "t1", projectId: OWN_PROJECT });
  assert.equal("brokerDoor" in spawns[1].opts, false);
  await broker.closeAll();
});

// ---- fix round: the label, and Express's own path/method leniency ----------------

test("the bot label drops control and bidi characters and never reads as the person", () => {
  const label = (botName) => {
    const token = mintBrokerDoorToken("studio", { ...HANK, botName });
    try { return validateBrokerDoorToken(token, "studio", "GET", "/api/studio/agent/songs").botName; } finally { clearBrokerDoorToken(token); }
  };
  assert.equal(label("Ha‮nk⁦⁩‎‏‪‫‬‭⁧⁨"), "Hank");
  assert.equal(label("\u0007Hank\u0085"), "Hank");
  for (const person of ["you", "You", " YOU ", "‮you", "owner", "Owner", "OPERATOR", "operator‏"]) {
    assert.equal(label(person), "hank", JSON.stringify(person));
  }
  for (const empty of ["", "   ", "‪‬", undefined, 7]) assert.equal(label(empty), "hank", JSON.stringify(empty));
  assert.equal(label("Your helper"), "Your helper", "only the whole word is the person");
  assert.equal(label("x".repeat(200)).length, 80);
});

test("web: Express's case-insensitive paths, a trailing slash and HEAD never pass the bot door", async (t) => {
  const app = await studioApp(t);
  if (!app) return t.skip("the studio bundle's dependencies are not installed in this checkout");
  const token = mintBrokerDoorToken("studio", HANK);
  t.after(() => clearBrokerDoorToken(token));
  const refused = { ok: false, error: "unauthorized" };
  // Control: the exact route is admitted.
  assert.equal((await request(app.port, { path: "/api/studio/agent/songs", headers: st(token) })).status, 200);

  for (const path of ["/API/studio/agent/songs", "/api/Studio/agent/songs", "/api/studio/agent/songs/",
    `/api/studio/agent/songs/${SONG_OWN}/snapshot/`, `/API/studio/agent/songs/${SONG_OWN}/history`]) {
    const r = await request(app.port, { path, headers: st(token) });
    assert.equal(r.status, 401, path);
    assert.deepEqual(r.body, refused, path);
  }
  const post = await request(app.port, { method: "POST", path: `/api/studio/agent/songs/${SONG_OWN}/command/`, headers: st(token), body: cmdBody() });
  assert.equal(post.status, 401);
  assert.deepEqual(post.body, refused);

  for (const path of ["/api/studio/agent/songs", `/api/studio/agent/songs/${SONG_OWN}/snapshot`, `/api/studio/agent/songs/${SONG_OWN}/history`]) {
    const head = await request(app.port, { method: "HEAD", path, headers: st(token) });
    assert.equal(head.status, 401, `HEAD ${path}`);
  }
  assert.equal(app.calls.length, 1, "only the control call reached the hub");
});

// ---- creator-only ----------------------------------------------------------

const doorOps = (id) => [
  ["GET", `/api/studio/agent/songs/${id}/snapshot`],
  ["GET", `/api/studio/agent/songs/${id}/history`],
  ["POST", `/api/studio/agent/songs/${id}/command`],
  ["POST", `/api/studio/agent/songs/${id}/undo`],
  ["POST", `/api/studio/agent/songs/${id}/redo`],
];
const doorBody = (method) => (method === "POST" ? { ...cmdBody(), entry_id: "e1" } : undefined);

test("creator-only: a bot creates a song, then lists, snapshots and commands it", async (t) => {
  const app = await studioApp(t);
  if (!app) return t.skip("the studio bundle's dependencies are not installed in this checkout");
  const token = mintBrokerDoorToken("studio", HANK);
  t.after(() => clearBrokerDoorToken(token));
  const created = await request(app.port, { method: "POST", path: "/api/studio/agent/songs", headers: st(token), body: { project_id: OWN_PROJECT, title: "mine", created_by_bot: "peer" } });
  assert.equal(created.status, 200);
  assert.equal(app.calls.find((c) => c.op === "create").created_by_bot, "hank", "the creator comes from the credential, never the request");
  const list = await request(app.port, { path: "/api/studio/agent/songs", headers: st(token) });
  assert.deepEqual(list.body.map((s) => s.id).sort(), ["new-song", SONG_OWN].sort());
  assert.equal((await request(app.port, { path: "/api/studio/agent/songs/new-song/snapshot", headers: st(token) })).status, 200);
  assert.equal((await request(app.port, { method: "POST", path: "/api/studio/agent/songs/new-song/command", headers: st(token), body: cmdBody() })).status, 200);
});

test("creator-only: a bot cannot list, snapshot, read history of, command, undo or redo a song it did not create", async (t) => {
  const app = await studioApp(t);
  if (!app) return t.skip("the studio bundle's dependencies are not installed in this checkout");
  const token = mintBrokerDoorToken("studio", HANK);
  t.after(() => clearBrokerDoorToken(token));
  for (const id of [SONG_OWNER, SONG_PEER]) {
    for (const [method, path] of doorOps(id)) {
      const r = await request(app.port, { method, path, headers: st(token), body: doorBody(method) });
      assert.equal(r.status, 404, `${method} ${path}`);
    }
  }
  const list = await request(app.port, { path: "/api/studio/agent/songs", headers: st(token) });
  assert.deepEqual(list.body.map((s) => s.id), [SONG_OWN], "neither the owner's nor another bot's song is listed");
  assert.equal(app.calls.some((c) => ["command", "undo", "redo", "open", "history"].includes(c.op)), false, "the hub was never reached");
});

test("creator-only: undo and redo on the bot's own song still work", async (t) => {
  const app = await studioApp(t);
  if (!app) return t.skip("the studio bundle's dependencies are not installed in this checkout");
  const token = mintBrokerDoorToken("studio", HANK);
  t.after(() => clearBrokerDoorToken(token));
  for (const [method, path] of doorOps(SONG_OWN)) {
    const r = await request(app.port, { method, path, headers: st(token), body: doorBody(method) });
    assert.equal(r.status, 200, `${method} ${path}`);
  }
});

test("creator-only: another bot's song in the same project is refused", async (t) => {
  const app = await studioApp(t, { projects: { hank: OWN_PROJECT, peer: OWN_PROJECT } });
  if (!app) return t.skip("the studio bundle's dependencies are not installed in this checkout");
  const peer = mintBrokerDoorToken("studio", { ...HANK, botId: "peer", botName: "Peer" });
  t.after(() => clearBrokerDoorToken(peer));
  assert.deepEqual((await request(app.port, { path: "/api/studio/agent/songs", headers: st(peer) })).body.map((s) => s.id), [SONG_PEER]);
  assert.equal((await request(app.port, { path: `/api/studio/agent/songs/${SONG_OWN}/snapshot`, headers: st(peer) })).status, 404);
  assert.equal((await request(app.port, { path: `/api/studio/agent/songs/${SONG_PEER}/snapshot`, headers: st(peer) })).status, 200);
});

test("creator-only: the refusal is exactly the one a missing song gets", async (t) => {
  const app = await studioApp(t);
  if (!app) return t.skip("the studio bundle's dependencies are not installed in this checkout");
  const token = mintBrokerDoorToken("studio", HANK);
  t.after(() => clearBrokerDoorToken(token));
  const theirs = await request(app.port, { path: `/api/studio/agent/songs/${SONG_OWNER}/snapshot`, headers: st(token) });
  const missing = await request(app.port, { path: `/api/studio/agent/songs/${SONG_MISSING}/snapshot`, headers: st(token) });
  assert.equal(theirs.status, 404);
  assert.equal(missing.status, 404);
  const norm = (r, id) => JSON.parse(JSON.stringify(r.body).split(id).join("<id>"));
  assert.deepEqual(norm(theirs, SONG_OWNER), norm(missing, SONG_MISSING));
});

test("creator-only: the owner's credential still sees every song", async (t) => {
  const app = await studioApp(t);
  if (!app) return t.skip("the studio bundle's dependencies are not installed in this checkout");
  const owner = { localAddress: LOOPBACK, headers: st(app.bootToken) };
  const list = await request(app.port, { path: "/api/studio/agent/songs", ...owner });
  assert.equal(list.status, 200);
  assert.deepEqual(list.body.map((s) => s.id).sort(), [SONG_OWN, SONG_OTHER, SONG_OWNER, SONG_PEER].sort());
  assert.equal((await request(app.port, { path: `/api/studio/agent/songs/${SONG_OWNER}/snapshot`, ...owner })).status, 200);
});

test("creator-only: the store records the creator, a pre-change song has none, and it survives a reload", async (t) => {
  const { createClient } = await import("@libsql/client");
  const { initStudioTables } = await import("../bundles/studio/server/init-tables.js");
  const { createSongWithState, listSongs, getSongRow } = await import("../bundles/studio/server/store.js");
  const db = createClient({ url: "file:" + join(mkdtempSync(join(T, "store-")), "crow.db") });
  t.after(() => db.close());
  // A table from before the column existed, with a song already in it.
  await db.execute("CREATE TABLE studio_songs (id TEXT PRIMARY KEY, project_id INTEGER NOT NULL, title TEXT NOT NULL, created_at TEXT, updated_at TEXT, snapshot BLOB, snapshot_seq INTEGER NOT NULL DEFAULT 0)");
  await db.execute("INSERT INTO studio_songs (id, project_id, title) VALUES ('legacy', 21, 'old')");
  await initStudioTables(db);
  await initStudioTables(db); // idempotent
  const bytes = new Uint8Array([1, 2, 3]);
  const mine = await createSongWithState(db, { project_id: 21, title: "bot song", update: bytes, created_by_bot: "hank" });
  const plain = await createSongWithState(db, { project_id: 21, title: "owner song", update: bytes });
  const creators = async () => Object.fromEntries((await listSongs(db, {})).map((s) => [s.id, s.created_by_bot ?? null]));
  const first = await creators();
  assert.equal(first.legacy, null);
  assert.equal(first[mine.id], "hank");
  assert.equal(first[plain.id], null);
  assert.equal((await getSongRow(db, mine.id)).created_by_bot, "hank");
  await initStudioTables(db); // a reload
  assert.deepEqual(await creators(), first);
});
