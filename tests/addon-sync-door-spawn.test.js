/**
 * The add-on sync door's two host-side pieces: the walled spawn that mints the token and the relay
 * that injects it (scripts/addon-sandbox/spawn.mjs, scripts/pi-bots/pi_egress.mjs).
 *
 * Pinned here:
 *  - a LISTED add-on's OWNER walled spawn gets a sync token, the exact predicate and the plain flag;
 *  - the token never appears in the child's env (the relay injects it, the flag is the only signal);
 *  - an unlisted add-on, a prepare (warmup) run, a broker child, a listed add-on with no network
 *    block and an unwalled spawn get none of it (the no-network case gets one operator line);
 *  - the relay strips a client copy of the token header from EVERY add-on request and injects the
 *    spawn's token on the one exact op only;
 *  - close clears the token.
 *
 * No real network beyond a loopback stub; no real bwrap (the probe is a seam).
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { wrapAddonSpawn } from "../scripts/addon-sandbox/spawn.mjs";
import { startEgressRelay } from "../scripts/pi-bots/pi_egress.mjs";
import { ADDON_RELAY_SOURCE_V4 } from "../servers/shared/bot-doors.js";
import {
  ADDON_SYNC_DOOR_FLAG, ADDON_SYNC_DOOR_HEADER, ADDON_SYNC_DOOR_PATH,
  addonIdForSyncToken, addonSyncDoorAllows, clearAddonSyncToken, mintAddonSyncToken,
} from "../servers/shared/addon-sync-door.js";

const T = realpathSync(mkdtempSync(join(tmpdir(), "addon-sync-door-spawn-")));
const closers = [];
after(async () => { for (const c of closers.reverse()) await c(); rmSync(T, { recursive: true, force: true }); });
let seq = 0;
const freshDir = (name) => { const d = join(T, `${name}-${++seq}`); mkdirSync(d, { recursive: true }); return d; };

const OK_PROBE = { ok: true, pidns: true, bwrap: "/usr/bin/bwrap", setpriv: null, reason: null };
const NO_BWRAP_PROBE = { ok: false, pidns: false, bwrap: null, setpriv: "/usr/bin/setpriv", reason: "bubblewrap (bwrap) is not installed" };
const NET_PROFILE = (over = {}) => ({ network: { internet: false, hosts: [{ host: "127.0.0.1", port: 3001, source: "owner" }] }, doors: [], ...over });
const NO_NET_PROFILE = { network: { internet: false, hosts: [] }, doors: [] };

async function spawnWith({ id = "ramble", profile = NET_PROFILE(), purpose, dataSubdir, probe = OK_PROBE, extraDeps = {} } = {}) {
  const seen = { relay: null, plan: null, cleared: [], logs: [], minted: [] };
  const wall = await wrapAddonSpawn({
    id, command: "/usr/bin/node", args: [], profile,
    crowHome: freshDir("spawn-home"), dataDir: freshDir("spawn-data"),
    appRoot: "/app", home: "/home/alex", nodeBin: "/usr/bin/node", gatewayPort: 3001,
    selfTargets: { names: [], addrs: [] },
    purpose,
    dataSubdir,
    deps: {
      log: (line) => seen.logs.push(line),
      probe: () => probe,
      tmpdir: () => freshDir("spawn-tmp"),
      buildPlan: (p) => { seen.plan = p; return { args: [], env: {}, unsetEnv: [], refused: [], fds: [], net: { sock: "/run/crow-net/relay.sock", ports: [3001], proxyPort: 39080 } }; },
      seccompSupported: () => false,
      createRelay: (cfg) => { seen.relay = cfg; return { close: () => Promise.resolve() }; },
      mintSyncToken: (x) => { const t = mintAddonSyncToken(x); seen.minted.push(t); return t; },
      clearSyncToken: (t) => { seen.cleared.push(t); clearAddonSyncToken(t); },
      ...extraDeps,
    },
  });
  return { wall, seen };
}

/* ------------------------------------------------------------------ the spawn */

test("spawn: a listed add-on's owner walled spawn gets the token, the predicate and the plain flag", async () => {
  const { wall, seen } = await spawnWith();
  assert.equal(seen.plan.syncDoor, true, "the plan opens the gateway port for the door");
  const door = seen.relay.addon.syncDoor;
  assert.ok(door, "the relay got its own sync predicate");
  assert.match(door.token, /^[0-9a-f]{64}$/);
  assert.equal(addonIdForSyncToken(door.token), "ramble");
  assert.equal(door.allows(ADDON_SYNC_DOOR_PATH, "POST"), true);
  for (const [method, target] of [["GET", ADDON_SYNC_DOOR_PATH], ["POST", ADDON_SYNC_DOOR_PATH + "?x=1"], ["POST", ADDON_SYNC_DOOR_PATH + "/"], ["POST", "/sync-bot/enqueue"]]) {
    assert.equal(door.allows(target, method), false, `${method} ${target}`);
  }
  assert.equal(wall.env[ADDON_SYNC_DOOR_FLAG], "1", "the add-on learns the door exists from the plain flag");
  const envText = JSON.stringify(wall.env);
  assert.equal(envText.includes(door.token), false, "the token itself is NEVER in the child's env");
  assert.equal(Object.keys(wall.env).some((k) => k.toLowerCase() === ADDON_SYNC_DOOR_HEADER), false);
  wall.cleanup();
  assert.deepEqual(seen.cleared, [door.token]);
  assert.equal(addonIdForSyncToken(door.token), null, "closed: the token is dead");
});

test("spawn: an add-on that is not on the list gets no token, no flag and no line", async () => {
  for (const id of ["studio", "data-dashboard"]) {
    const { wall, seen } = await spawnWith({ id });
    assert.equal(seen.plan.syncDoor, false, id);
    assert.equal(seen.relay?.addon?.syncDoor ?? null, null, id);
    assert.deepEqual(seen.minted, [], id);
    assert.equal(ADDON_SYNC_DOOR_FLAG in wall.env, false, id);
    assert.deepEqual(seen.logs, [], id);
    wall.cleanup();
  }
});

test("spawn: a listed add-on with NO network block gets no token and one operator line", async () => {
  const { wall, seen } = await spawnWith({ profile: NO_NET_PROFILE });
  assert.deepEqual(seen.minted, []);
  assert.equal(seen.relay?.addon?.syncDoor ?? null, null, "no sync door without a relay to carry it");
  assert.equal(seen.plan.syncDoor, false);
  assert.equal(ADDON_SYNC_DOOR_FLAG in wall.env, false);
  assert.deepEqual(seen.logs, [
    "[addon-wall] ramble: sync is open to this add-on, but it has no network block, so the sync door stays closed",
  ]);
  wall.cleanup();
});

test("spawn: a prepare (warmup) run never gets the sync door", async () => {
  const { wall, seen } = await spawnWith({ purpose: "warmup" });
  assert.deepEqual(seen.minted, []);
  assert.equal(seen.relay?.addon?.syncDoor ?? null, null);
  assert.equal(ADDON_SYNC_DOOR_FLAG in wall.env, false);
  assert.deepEqual(seen.logs, []);
  wall.cleanup();
});

test("spawn: a broker child of a listed add-on never gets the sync door (a bot's Ramble stays local)", async () => {
  const { wall, seen } = await spawnWith({ dataSubdir: "bots/0123456789abcdef" });
  assert.deepEqual(seen.minted, []);
  assert.equal(seen.relay?.addon?.syncDoor ?? null, null);
  assert.equal(ADDON_SYNC_DOOR_FLAG in wall.env, false);
  wall.cleanup();
});

test("spawn: a spawn with no usable wall (setpriv tier) gets no token and no flag", async () => {
  const { wall, seen } = await spawnWith({ probe: NO_BWRAP_PROBE });
  assert.equal(wall.walled, false);
  assert.deepEqual(seen.minted, []);
  assert.equal(seen.plan, null, "no plan is built");
  assert.equal(ADDON_SYNC_DOOR_FLAG in wall.env, false);
  wall.cleanup?.();
});

test("spawn: two spawns of one add-on hold two separate tokens, each cleared on its own close", async () => {
  const a = await spawnWith();
  const b = await spawnWith();
  const ta = a.seen.relay.addon.syncDoor.token;
  const tb = b.seen.relay.addon.syncDoor.token;
  assert.notEqual(ta, tb);
  assert.equal(addonIdForSyncToken(ta), "ramble");
  assert.equal(addonIdForSyncToken(tb), "ramble");
  a.wall.cleanup();
  assert.equal(addonIdForSyncToken(ta), null);
  assert.equal(addonIdForSyncToken(tb), "ramble", "the other spawn's token survives");
  b.wall.cleanup();
  assert.equal(addonIdForSyncToken(tb), null);
});

/* ------------------------------------------------------------------ the relay */

const NO_LOCAL = { v4: [], v6: [], onLink4: [], onLink6: [], v4Failed: false, v6Failed: false, onLinkFailed: false };

function gatewayStub() {
  return new Promise((resolve) => {
    const reqs = [];
    const srv = http.createServer((req, res) => {
      reqs.push({ url: req.url, method: req.method, headers: req.headers, remote: req.socket.remoteAddress });
      req.resume();
      req.on("end", () => { res.writeHead(200, { "content-type": "text/plain", "content-length": 2 }); res.end("OK"); });
    });
    srv.listen(0, "127.0.0.1", () => {
      closers.push(() => { try { srv.closeAllConnections?.(); } catch {} return new Promise((r) => srv.close(() => r())); });
      resolve({ port: srv.address().port, reqs });
    });
  });
}

function talk(sockPath, first, { timeout = 3000, settle = 80 } = {}) {
  return new Promise((resolve) => {
    const c = connect(sockPath);
    let buf = "";
    let done = false;
    let quiet = null;
    const finish = () => { if (done) return; done = true; if (quiet) clearTimeout(quiet); try { c.destroy(); } catch {} resolve(buf); };
    c.on("connect", () => c.write(first));
    c.on("data", (d) => { buf += d.toString(); if (quiet) clearTimeout(quiet); quiet = setTimeout(finish, settle); });
    c.on("error", finish);
    c.on("close", finish);
    setTimeout(finish, timeout);
  });
}

async function relayWith(gwPort, addonOver = {}) {
  const r = await startEgressRelay({
    dir: join(freshDir("relay"), "r"), botId: "addon:ramble", log: () => {}, local: NO_LOCAL, gatewayPort: gwPort,
    addon: { id: "ramble", isDoor: () => false, internet: false, loopback: [], hosts: [], plainHttpHosts: [], selfTargets: { names: [], addrs: [] }, ...addonOver },
  });
  closers.push(() => r.close());
  return r;
}

const reqText = (method, target, headers = {}, body = "") => {
  const h = { Host: "x", ...(body || method === "POST" ? { "Content-Length": String(Buffer.byteLength(body)) } : {}), ...headers };
  return `${method} ${target} HTTP/1.1\r\n${Object.entries(h).map(([k, v]) => `${k}: ${v}`).join("\r\n")}\r\n\r\n${body}`;
};

test("relay: the one exact op is forwarded from the add-on mark with THIS spawn's token", async () => {
  const gw = await gatewayStub();
  const token = "c".repeat(64);
  const r = await relayWith(gw.port, { syncDoor: { allows: addonSyncDoorAllows, token } });
  const out = await talk(r.socketPath, `PORT ${gw.port}\n${reqText("POST", ADDON_SYNC_DOOR_PATH, {
    [ADDON_SYNC_DOOR_HEADER]: "f".repeat(64), Authorization: "Bearer owner", "Content-Type": "application/json",
  }, '{"table":"ramble_settings","op":"update","row":{"key":"master","value":"1"}}')}`);
  assert.match(out, /^HTTP\/1\.1 200/);
  assert.equal(gw.reqs.length, 1);
  const h = gw.reqs[0].headers;
  assert.equal(h[ADDON_SYNC_DOOR_HEADER], token, "the spawn's token, never the client's copy");
  assert.equal(h.authorization, undefined, "no bearer rides the door request");
  assert.equal(gw.reqs[0].remote, ADDON_RELAY_SOURCE_V4);
});

test("relay: every other shape on the gateway port stays shut, and the token rides none of them", async () => {
  const gw = await gatewayStub();
  const token = "c".repeat(64);
  const r = await relayWith(gw.port, {
    isDoor: (url, method) => method === "GET" && url === "/api/studio/agent/songs",
    syncDoor: { allows: addonSyncDoorAllows, token },
  });
  for (const [method, target] of [
    ["GET", ADDON_SYNC_DOOR_PATH],
    ["POST", ADDON_SYNC_DOOR_PATH + "?x=1"],
    ["POST", ADDON_SYNC_DOOR_PATH + "/"],
    ["POST", "/SYNC-ADDON/ENQUEUE"],
    ["POST", "/sync-bot/enqueue"],
    ["POST", "/llm/v1/chat/completions"],
    ["POST", "/tools/mcp"],
  ]) {
    const out = await talk(r.socketPath, `PORT ${gw.port}\n${reqText(method, target, { [ADDON_SYNC_DOOR_HEADER]: "f".repeat(64) }, method === "POST" ? "{}" : "")}`);
    assert.match(out, /^HTTP\/1\.1 403/, `${method} ${target}`);
  }
  assert.equal(gw.reqs.length, 0, "none of them reached the gateway");
  // The add-on's own door still works, and a door request carries NO sync token (a forged copy is stripped).
  assert.match(await talk(r.socketPath, `PORT ${gw.port}\n${reqText("GET", "/api/studio/agent/songs", { [ADDON_SYNC_DOOR_HEADER]: "f".repeat(64) })}`), /^HTTP\/1\.1 200/);
  assert.equal(gw.reqs.length, 1);
  assert.equal(gw.reqs[0].headers[ADDON_SYNC_DOOR_HEADER], undefined);
});

test("relay: a listed add-on without the flag has no sync door at all", async () => {
  const gw = await gatewayStub();
  const r = await relayWith(gw.port); // no syncDoor in the add-on config
  const out = await talk(r.socketPath, `PORT ${gw.port}\n${reqText("POST", ADDON_SYNC_DOOR_PATH, {}, "{}")}`);
  assert.match(out, /^HTTP\/1\.1 403/);
  assert.equal(gw.reqs.length, 0);
});

test("relay: the token rides exactly one of a pipelined batch, and only on the door's op", async () => {
  const gw = await gatewayStub();
  const token = "c".repeat(64);
  const r = await relayWith(gw.port, { syncDoor: { allows: addonSyncDoorAllows, token } });
  const out = await talk(r.socketPath, `PORT ${gw.port}\n${reqText("POST", ADDON_SYNC_DOOR_PATH, {}, "{}")}${reqText("POST", ADDON_SYNC_DOOR_PATH, {}, "{}")}`, { settle: 300 });
  assert.equal((out.match(/HTTP\/1\.1 200/g) || []).length, 2, out);
  assert.equal(gw.reqs.length, 2);
  for (const req of gw.reqs) assert.equal(req.headers[ADDON_SYNC_DOOR_HEADER], token);
});