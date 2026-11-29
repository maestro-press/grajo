/**
 * The add-on model door: a walled add-on the owner granted (`modelOps` in
 * <CROW_HOME>/addon-walls.json) may call exactly POST /llm/v1/embeddings through
 * the gateway's own door, with the granted <provider>/<model> and nothing else.
 *
 * Layers, each with its own seams and no real network beyond loopback sockets:
 *  - the leaf (servers/shared/addon-model-door.js): the exact predicate, the
 *    per-spawn token, the per-add-on caps;
 *  - the wall file: the grant read fail-closed, setModelOps, the outside diff;
 *  - the CLI, spawned as a child with a scratch CROW_HOME;
 *  - the spawn: a grant mints a model token beside the owner/broker door token;
 *  - the relay: a separate exact predicate ORed with the door predicate, client
 *    copies stripped, the token injected;
 *  - the gateway (llm-router): the one admit path on the add-on mark.
 *
 * Scratch dirs throughout: nothing here reads or writes a real ~/.crow.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import express from "express";
import Database from "better-sqlite3";

import {
  ADDON_MODEL_OPS, addonIdForModelToken, addonModelPredicateFor, clearAddonModelToken, mintAddonModelToken,
  resetAddonModelCaps, takeAddonModelSlot,
} from "../servers/shared/addon-model-door.js";
import {
  addonModelOpGrant, addonModelOpGrants, addonWallsPath, checkAddonWallsOutside, rememberAddonWalls, setModelOps,
} from "../servers/shared/addon-walls-file.js";
import { wrapAddonSpawn } from "../scripts/addon-sandbox/spawn.mjs";
import { startEgressRelay } from "../scripts/pi-bots/pi_egress.mjs";
import { ADDON_RELAY_SOURCE_V4, RELAY_SOURCE_V4 } from "../servers/shared/bot-doors.js";
import llmRouterRouter from "../servers/gateway/routes/llm-router.js";
import llmModelsRouter from "../servers/gateway/routes/llm-models.js";

const REPO = new URL("../", import.meta.url).pathname;
const CLI = join(REPO, "scripts", "cli", "addon-model-op.js");
const T = realpathSync(mkdtempSync(join(tmpdir(), "crow-addon-model-door-")));
const closers = [];
after(async () => { for (const c of closers.reverse()) await c(); rmSync(T, { recursive: true, force: true }); });
let seq = 0;
const freshDir = (name) => { const d = join(T, `${name}-${++seq}`); mkdirSync(d, { recursive: true }); return d; };

const GRANT = "crow-embed/qwen3-embedding-0.6b";
const EMB = ADDON_MODEL_OPS.embeddings.path;

/** Every refused target shape for both layers. */
const REFUSED_SHAPES = [
  ["GET", EMB],
  ["POST", EMB + "?q=1"],
  ["POST", "/llm/v1/EMBEDDINGS"],
  ["POST", "/LLM/v1/embeddings"],
  ["POST", EMB + "/"],
  ["POST", "/llm/v1%2Fembeddings"],
  ["POST", "/llm/v1/chat/completions"],
  ["POST", "/llm/p/x/v1/embeddings"],
  ["POST", "/llm/models"],
  ["POST", "/llm/acquire"],
];

// ---- the leaf ----------------------------------------------------------------

test("leaf: the predicate is the exact method and raw target, nothing else", () => {
  const pred = addonModelPredicateFor(["embeddings"]);
  assert.equal(pred(EMB, "POST"), true);
  for (const [m, u] of REFUSED_SHAPES) assert.equal(pred(u, m), false, `${m} ${u}`);
  assert.equal(pred(EMB, "post"), false);
  assert.equal(addonModelPredicateFor([])(EMB, "POST"), false);
  assert.equal(addonModelPredicateFor(["chat/completions", "__proto__"])(EMB, "POST"), false);
  assert.ok(Object.isFrozen(ADDON_MODEL_OPS) && Object.isFrozen(ADDON_MODEL_OPS.embeddings));
});

test("leaf: a model token maps to the add-on it was minted for until it is cleared", () => {
  const a1 = mintAddonModelToken("kb-a");
  const a2 = mintAddonModelToken("kb-a");
  assert.notEqual(a1, a2);
  assert.equal(addonIdForModelToken(a1), "kb-a");
  assert.equal(addonIdForModelToken(a2), "kb-a");
  clearAddonModelToken(a1);
  assert.equal(addonIdForModelToken(a1), null);
  assert.equal(addonIdForModelToken(a2), "kb-a", "another spawn's token survives");
  for (const bad of [null, "", "x", a2.toUpperCase(), a2 + "0", ["a"]]) assert.equal(addonIdForModelToken(bad), null);
  clearAddonModelToken(a2);
  assert.throws(() => mintAddonModelToken("Bad Id"));
});

test("leaf: caps are per add-on id: 2 in flight and 60 a minute", () => {
  resetAddonModelCaps();
  const r1 = takeAddonModelSlot("cap-a", { now: 0 });
  const r2 = takeAddonModelSlot("cap-a", { now: 0 });
  assert.ok(r1 && r2);
  assert.equal(takeAddonModelSlot("cap-a", { now: 0 }), null, "third in flight");
  assert.ok(takeAddonModelSlot("cap-b", { now: 0 }), "another add-on has its own");
  r1(); r1();
  const r3 = takeAddonModelSlot("cap-a", { now: 1 });
  assert.ok(r3, "a release frees a slot (and is idempotent)");
  r2(); r3();
  for (let i = 3; i < 60; i++) { const r = takeAddonModelSlot("cap-a", { now: 2 }); assert.ok(r, String(i)); r(); }
  assert.equal(takeAddonModelSlot("cap-a", { now: 3 }), null, "61st in the minute");
  assert.ok(takeAddonModelSlot("cap-a", { now: 60_001 }), "the window moves on");
  resetAddonModelCaps();
});

// ---- the wall file -----------------------------------------------------------

test("wall file: setModelOps round-trips and keeps every other key", () => {
  const home = freshDir("walls");
  writeFileSync(addonWallsPath(home), JSON.stringify({ modes: { kb: "walled" }, noticeV1: true }));
  assert.equal(setModelOps(home, "kb", "embeddings", GRANT), true);
  assert.equal(addonModelOpGrant(home, "kb", "embeddings"), GRANT);
  const doc = JSON.parse(readFileSync(addonWallsPath(home), "utf8"));
  assert.deepEqual(doc.modes, { kb: "walled" });
  assert.equal(doc.noticeV1, true);
  assert.deepEqual(addonModelOpGrants(home), { kb: { embeddings: GRANT } });
  assert.equal(setModelOps(home, "kb", "embeddings", null), true);
  assert.equal(addonModelOpGrant(home, "kb", "embeddings"), null);
  assert.equal("modelOps" in JSON.parse(readFileSync(addonWallsPath(home), "utf8")), false);
  for (const [id, op, value] of [["Bad", "embeddings", GRANT], ["kb", "chat/completions", GRANT], ["kb", "embeddings", "no-slash"], ["kb", "embeddings", "a/b c"]]) {
    assert.equal(setModelOps(home, id, op, value), false, `${id} ${op} ${value}`);
  }
});

test("wall file: an unreadable, corrupt or malformed grant is no grant", () => {
  const home = freshDir("walls-bad");
  assert.equal(addonModelOpGrant(home, "kb", "embeddings"), null, "missing file");
  for (const body of ["{not json", "[]", JSON.stringify({ modelOps: [] }), JSON.stringify({ modelOps: { kb: "x" } }),
    JSON.stringify({ modelOps: { kb: { embeddings: 7 } } }), JSON.stringify({ modelOps: { kb: { embeddings: "nope" } } }),
    JSON.stringify({ modelOps: { kb: { "chat/completions": GRANT } } }), JSON.stringify({ modelOps: { KB: { embeddings: GRANT } } })]) {
    writeFileSync(addonWallsPath(home), body);
    assert.equal(addonModelOpGrant(home, "kb", "embeddings"), null, body);
    assert.equal(addonModelOpGrant(home, "KB", "embeddings"), null, body);
  }
  writeFileSync(addonWallsPath(home), JSON.stringify({ modelOps: { kb: { embeddings: GRANT } } }));
  assert.equal(addonModelOpGrant(home, "kb", "embeddings"), GRANT);
  if (process.getuid?.() !== 0) {
    chmodSync(addonWallsPath(home), 0o000);
    try { assert.equal(addonModelOpGrant(home, "kb", "embeddings"), null, "unreadable"); }
    finally { chmodSync(addonWallsPath(home), 0o600); }
  }
});

test("wall file: an outside modelOps edit is named per add-on in the diff", () => {
  const home = freshDir("walls-outside");
  rememberAddonWalls(home);
  writeFileSync(addonWallsPath(home), JSON.stringify({ modelOps: { kb: { embeddings: GRANT } } }));
  const diff = checkAddonWallsOutside(home);
  assert.deepEqual(diff.modelOpsChanged, [{ id: "kb", op: "embeddings", from: null, to: GRANT }]);
  assert.equal(diff.otherChanged, true, "the notice's existing other-settings line still rings");
  assert.deepEqual(diff.modesChanged, []);
});

// ---- the CLI -----------------------------------------------------------------

/** A scratch crow.db holding only the providers table the CLI reads. */
function providersDb(dir, rows) {
  const path = join(dir, "crow.db");
  const db = new Database(path);
  db.exec("CREATE TABLE providers (id TEXT PRIMARY KEY, disabled INTEGER NOT NULL DEFAULT 0)");
  for (const [id, disabled] of rows) db.prepare("INSERT INTO providers (id, disabled) VALUES (?, ?)").run(id, disabled);
  db.close();
  return path;
}

function cli(home, ...args) {
  const dbPath = join(home, "crow.db");
  const r = spawnSync(process.execPath, [CLI, ...args], { env: { ...process.env, CROW_HOME: home, CROW_DB_PATH: dbPath }, encoding: "utf8" });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

test("CLI: grant, show and revoke round-trip, and the outside diff names modelOps", () => {
  const home = freshDir("cli");
  providersDb(home, [["crow-embed", 0], ["off-embed", 1]]);
  rememberAddonWalls(home);
  assert.deepEqual(cli(home, "grant", "kb", "embeddings", GRANT), { code: 0, out: `kb embeddings ${GRANT}\n`, err: "" });
  assert.equal(cli(home, "show").out, `kb embeddings ${GRANT}\n`);
  // Written from another process: the gateway's watch sees it as an outside change naming modelOps.
  assert.deepEqual(checkAddonWallsOutside(home).modelOpsChanged, [{ id: "kb", op: "embeddings", from: null, to: GRANT }]);
  assert.deepEqual(cli(home, "revoke", "kb", "embeddings"), { code: 0, out: "kb embeddings revoked\n", err: "" });
  assert.equal(cli(home, "show").out, "");
  assert.deepEqual(checkAddonWallsOutside(home).modelOpsChanged, [{ id: "kb", op: "embeddings", from: GRANT, to: null }]);
  for (const args of [["grant", "KB", "embeddings", GRANT], ["grant", "kb", "chat/completions", GRANT], ["grant", "kb", "embeddings", "bad"],
    ["grant", "kb", "embeddings"], ["revoke", "kb", "embeddings", GRANT], ["nope"]]) {
    const r = cli(home, ...args);
    assert.equal(r.code, 1, args.join(" "));
    assert.equal(r.out, "");
  }
  assert.equal(cli(home, "show").out, "", "a refusal writes nothing");
});

test("CLI: a provider that is not an enabled provider warns, and the grant is still written", () => {
  const home = freshDir("cli-warn");
  providersDb(home, [["crow-embed", 0], ["off-embed", 1]]);
  for (const value of ["off-embed/m", "nobody/m"]) {
    const r = cli(home, "grant", "kb", "embeddings", value);
    assert.equal(r.code, 0);
    assert.match(r.err, /^warning: that provider is not an enabled provider on this instance/);
    assert.equal(addonModelOpGrant(home, "kb", "embeddings"), value);
  }
  const unread = freshDir("cli-nodb");
  const r = cli(unread, "grant", "kb", "embeddings", GRANT);
  assert.equal(r.code, 0);
  assert.match(r.err, /^warning: could not read this instance's providers/);
});

test("CLI and setModelOps: a wall file that exists but does not parse is never written over", () => {
  const home = freshDir("cli-corrupt");
  providersDb(home, [["crow-embed", 0]]);
  for (const body of ['{"modes": {"kb": "unwalled"}, ', "[1,2]", "null"]) {
    writeFileSync(addonWallsPath(home), body);
    assert.equal(setModelOps(home, "kb", "embeddings", GRANT), false, body);
    const r = cli(home, "grant", "kb", "embeddings", GRANT);
    assert.equal(r.code, 1, body);
    assert.equal(r.out, "");
    assert.equal(readFileSync(addonWallsPath(home), "utf8"), body, "left exactly as it was");
  }
});

// ---- the spawn ---------------------------------------------------------------

const OK_PROBE = { ok: true, pidns: true, bwrap: "/usr/bin/bwrap", setpriv: null, reason: null };

async function spawnWith({ id = "kb", profile, grant = GRANT, brokerDoor, purpose, extraDeps = {} } = {}) {
  const seen = { relay: null, plan: null, cleared: [], logs: [], minted: [] };
  const wall = await wrapAddonSpawn({
    id, command: "/usr/bin/node", args: [], profile, crowHome: freshDir("spawn-home"), dataDir: freshDir("spawn-data"),
    appRoot: "/app", home: "/home/alex", nodeBin: "/usr/bin/node", gatewayPort: 3001, selfTargets: { names: [], addrs: [] },
    brokerDoor,
    purpose,
    deps: {
      log: (line) => seen.logs.push(line),
      mintModelToken: (x) => { const t = mintAddonModelToken(x); seen.minted.push(t); return t; },
      probe: () => OK_PROBE,
      tmpdir: () => freshDir("spawn-tmp"),
      buildPlan: (p) => { seen.plan = p; return { args: [], env: {}, unsetEnv: [], refused: [], fds: [], net: { sock: "/run/crow-net/relay.sock", ports: [3001], proxyPort: 39080 } }; },
      seccompSupported: () => false,
      createRelay: (cfg) => { seen.relay = cfg; return { close: () => Promise.resolve() }; },
      modelGrant: (home, gid, op) => (gid === id && op === "embeddings" ? grant : null),
      clearModelToken: (t) => { seen.cleared.push(t); clearAddonModelToken(t); },
      ...extraDeps,
    },
  });
  return { wall, seen };
}

const NET_PROFILE = (over = {}) => ({ network: { internet: false, hosts: [{ host: "127.0.0.1", port: 3001, source: "owner" }] }, doors: [], ...over });

test("spawn: a granted add-on gets its own model token and predicate; the plan opens the gateway port; close clears it", async () => {
  const { wall, seen } = await spawnWith({ profile: NET_PROFILE() });
  assert.equal(seen.plan.modelDoor, true);
  const md = seen.relay.addon.modelDoor;
  assert.match(md.token, /^[0-9a-f]{64}$/);
  assert.equal(addonIdForModelToken(md.token), "kb");
  assert.equal(md.allows(EMB, "POST"), true);
  assert.equal(md.allows(EMB + "?q", "POST"), false);
  assert.equal(seen.relay.addon.isDoor(EMB, "POST"), false, "no door set: the door predicate stays shut");
  wall.cleanup();
  assert.deepEqual(seen.cleared, [md.token]);
  assert.equal(addonIdForModelToken(md.token), null);
});

test("spawn: an ungranted add-on gets no model door", async () => {
  const { seen } = await spawnWith({ profile: NET_PROFILE(), grant: null });
  assert.equal(seen.relay.addon.modelDoor, null);
  assert.equal(seen.plan.modelDoor, false);
  const thrown = await spawnWith({ profile: NET_PROFILE(), extraDeps: { modelGrant: () => { throw new Error("unreadable"); } } });
  assert.equal(thrown.seen.relay.addon.modelDoor, null, "a grant read that throws is no grant");
});

test("spawn: a granted add-on with no network block gets no model token, and the operator one line", async () => {
  const { wall, seen } = await spawnWith({ profile: { network: { internet: false, hosts: [] }, doors: [] } });
  assert.deepEqual(seen.minted, []);
  assert.equal(seen.plan.modelDoor, false);
  assert.equal(seen.relay?.addon?.modelDoor ?? null, null, "no model door, as a door-only add-on with no network block gets no relay");
  assert.deepEqual(seen.logs, ["[addon-wall] kb: model access is granted, but the add-on has no network block, so the model door stays closed"]);
  wall.cleanup();
});

test("spawn: a prepare (warmup) run never gets a model token", async () => {
  const { seen } = await spawnWith({ profile: NET_PROFILE(), purpose: "warmup" });
  assert.deepEqual(seen.minted, []);
  assert.equal(seen.relay.addon.modelDoor, null);
  assert.deepEqual(seen.logs, []);
});

test("spawn: a granted broker child keeps its Studio door AND gets the model door (two tokens)", async () => {
  const brokerTokens = [];
  const { wall, seen } = await spawnWith({
    id: "studio",
    profile: NET_PROFILE({ brokerDoor: "studio" }),
    brokerDoor: { botId: "hank", threadId: "t1", projectId: 1 },
    extraDeps: {
      mintBrokerToken: () => { const t = "b".repeat(64); brokerTokens.push(t); return t; },
      clearBrokerToken: () => {},
    },
  });
  assert.equal(brokerTokens.length, 1);
  assert.equal(seen.relay.addon.isDoor("/api/studio/agent/songs", "GET"), true, "the broker door predicate");
  assert.equal(seen.relay.addon.modelDoor.allows(EMB, "POST"), true);
  assert.notEqual(seen.relay.addon.modelDoor.token, brokerTokens[0]);
  assert.equal(addonIdForModelToken(seen.relay.addon.modelDoor.token), "studio");
  wall.cleanup();
});

// ---- the relay ---------------------------------------------------------------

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
    dir: join(freshDir("relay"), "r"), botId: "addon:kb", log: () => {}, local: NO_LOCAL, gatewayPort: gwPort,
    addon: { id: "kb", isDoor: () => false, internet: false, loopback: [], hosts: [], plainHttpHosts: [], selfTargets: { names: [], addrs: [] }, ...addonOver },
  });
  closers.push(() => r.close());
  return r;
}

const reqText = (method, target, headers = {}, body = "") => {
  const h = { Host: "x", ...(body || method === "POST" ? { "Content-Length": String(Buffer.byteLength(body)) } : {}), ...headers };
  return `${method} ${target} HTTP/1.1\r\n${Object.entries(h).map(([k, v]) => `${k}: ${v}`).join("\r\n")}\r\n\r\n${body}`;
};

test("relay: an ungranted add-on's gateway port refuses the embeddings route", async () => {
  const gw = await gatewayStub();
  const r = await relayWith(gw.port);
  assert.match(await talk(r.socketPath, `PORT ${gw.port}\n${reqText("POST", EMB, {}, "{}")}`), /^HTTP\/1\.1 403/);
  assert.equal(gw.reqs.length, 0);
});

test("relay: a granted POST is forwarded from the add-on mark with the token injected and client copies stripped", async () => {
  const gw = await gatewayStub();
  const token = "a".repeat(64);
  const r = await relayWith(gw.port, { modelDoor: { allows: addonModelPredicateFor(["embeddings"]), token } });
  const out = await talk(r.socketPath, `PORT ${gw.port}\n${reqText("POST", EMB, {
    "X-Crow-Addon-Model": "f".repeat(64), "X-Crow-Provider": "other", "x-crow-pin-base": "p", "X-Crow-Door-Hop": "1",
    Authorization: "Bearer owner", "Content-Type": "application/json",
  }, '{"input":"x"}')}`);
  assert.match(out, /^HTTP\/1\.1 200/);
  assert.equal(gw.reqs.length, 1);
  const h = gw.reqs[0].headers;
  assert.equal(h["x-crow-addon-model"], token);
  for (const k of ["x-crow-provider", "x-crow-pin-base", "x-crow-door-hop", "authorization"]) assert.equal(h[k], undefined, k);
  assert.equal(gw.reqs[0].remote, ADDON_RELAY_SOURCE_V4);
});

test("relay: every other shape is refused for a granted add-on", async () => {
  const gw = await gatewayStub();
  const r = await relayWith(gw.port, { modelDoor: { allows: addonModelPredicateFor(["embeddings"]), token: "a".repeat(64) } });
  for (const [m, u] of REFUSED_SHAPES) {
    const out = await talk(r.socketPath, `PORT ${gw.port}\n${reqText(m, u, {}, m === "POST" ? "{}" : "")}`);
    assert.match(out, /^HTTP\/1\.1 403/, `${m} ${u}`);
  }
  assert.equal(gw.reqs.length, 0);
});

test("relay: the model predicate is ORed with the door predicate; a door request never carries the model token", async () => {
  const gw = await gatewayStub();
  const token = "a".repeat(64);
  const r = await relayWith(gw.port, {
    isDoor: (url, method) => method === "GET" && url === "/api/studio/agent/songs",
    modelDoor: { allows: addonModelPredicateFor(["embeddings"]), token },
  });
  assert.match(await talk(r.socketPath, `PORT ${gw.port}\n${reqText("GET", "/api/studio/agent/songs", { "X-Crow-Addon-Model": "f".repeat(64) })}`), /^HTTP\/1\.1 200/);
  assert.match(await talk(r.socketPath, `PORT ${gw.port}\n${reqText("POST", EMB, {}, "{}")}`), /^HTTP\/1\.1 200/);
  assert.equal(gw.reqs.length, 2);
  assert.equal(gw.reqs[0].headers["x-crow-addon-model"], undefined, "a forged copy on a door request is stripped");
  assert.equal(gw.reqs[1].headers["x-crow-addon-model"], token);
});

test("relay: two pipelined requests on one connection: the token rides the matched one only", async () => {
  const gw = await gatewayStub();
  const token = "a".repeat(64);
  const r = await relayWith(gw.port, {
    isDoor: (url, method) => method === "GET" && url === "/api/studio/agent/songs",
    modelDoor: { allows: addonModelPredicateFor(["embeddings"]), token },
  });
  const out = await talk(r.socketPath, `PORT ${gw.port}\n${reqText("POST", EMB, {}, "{}")}${reqText("GET", "/api/studio/agent/songs")}${reqText("POST", "/llm/v1/chat/completions", {}, "{}")}`, { settle: 300 });
  assert.equal((out.match(/HTTP\/1\.1 200/g) || []).length, 2, out);
  assert.match(out, /HTTP\/1\.1 403/);
  assert.equal(gw.reqs.length, 2);
  assert.equal(gw.reqs[0].url, EMB);
  assert.equal(gw.reqs[0].headers["x-crow-addon-model"], token);
  assert.equal(gw.reqs[1].headers["x-crow-addon-model"], undefined, "the second request on the socket carries no token");
});

test("relay: absolute form, a doubled slash, a fragment and a duplicated token header", async () => {
  const gw = await gatewayStub();
  const token = "a".repeat(64);
  const r = await relayWith(gw.port, { modelDoor: { allows: addonModelPredicateFor(["embeddings"]), token } });
  for (const target of [`http://127.0.0.1:${gw.port}${EMB}`, "//llm/v1/embeddings", EMB + "#x"]) {
    assert.match(await talk(r.socketPath, `PORT ${gw.port}\n${reqText("POST", target, {}, "{}")}`), /^HTTP\/1\.1 (403|400)/, target);
  }
  // Absolute form through the proxy port: the gateway is not a listed plain-HTTP host.
  assert.match(await talk(r.socketPath, `PROXY\n${reqText("POST", `http://127.0.0.1:${gw.port}${EMB}`, {}, "{}")}`), /^HTTP\/1\.1 (403|405)/);
  assert.equal(gw.reqs.length, 0);
  const dup = `POST ${EMB} HTTP/1.1\r\nHost: x\r\nX-Crow-Addon-Model: ${"f".repeat(64)}\r\nX-Crow-Addon-Model: ${"e".repeat(64)}\r\nContent-Length: 2\r\n\r\n{}`;
  assert.match(await talk(r.socketPath, `PORT ${gw.port}\n${dup}`), /^HTTP\/1\.1 200/);
  assert.equal(gw.reqs.length, 1);
  assert.equal(gw.reqs[0].headers["x-crow-addon-model"], token, "exactly the spawn's token, no client copy");
});

// ---- the gateway -------------------------------------------------------------

const home = freshDir("gw-home");
let appPort, seen, acquired, gate = null;
const grants = new Map(); // add-on id -> granted value
const providers = {
  "crow-embed": { baseUrl: "http://127.0.0.1:8004/v1", apiKey: "none", models: [{ id: "qwen3-embedding-0.6b" }], gpuPolicy: { door_forward: true } },
  "other-embed": { baseUrl: "http://127.0.0.1:8005/v1", apiKey: "none", models: [{ id: "other" }], gpuPolicy: { door_forward: true } },
  "bundle-embed": { baseUrl: "http://127.0.0.1:8006/v1", apiKey: "none", bundleId: "some-bundle", models: [{ id: "m" }] },
  "native-embed": { baseUrl: "http://127.0.0.1:8007/v1", doorUrl: "http://100.64.20.9:3001/llm/p/native-embed/v1", apiKey: "none", models: [{ id: "m" }], gpuPolicy: { runtime: "native", owner: "me", port: 1 } },
  "peer-embed": { baseUrl: "http://100.64.20.5:8004/v1", apiKey: "none", models: [{ id: "m" }], gpuPolicy: { door_forward: true } },
  "flagged-bundle": { baseUrl: "http://127.0.0.1:8004/v1", apiKey: "none", bundleId: "llamacpp-x", models: [{ id: "m" }], gpuPolicy: { door_forward: true } },
  "door-embed": { baseUrl: "http://127.0.0.1:3001/llm/v1", apiKey: "none", models: [{ id: "m" }], gpuPolicy: { door_forward: true } },
};

before(async () => {
  process.env.CROW_HOME = home;
  const router = llmRouterRouter({
    acquireFn: async (pid) => { acquired.push(pid); return true; },
    resolveKeyFn: async (key) => ({ baseUrl: "http://127.0.0.1:9/v1", model: key.split("/")[1], apiKey: null }),
    resolveVoiceKeysFn: () => ({ fast: "crow-voice/qwen3.5-4b", escalate: "crow-chat/qwen3.6-35b-a3b" }),
    probeReadyFn: async () => true,
    warmFn: async () => true,
    loadProvidersFn: () => ({ providers }),
    doorAuthFn: async (t) => t === "owner-token",
    addonModelGrantFn: (id, op) => (op === "embeddings" ? grants.get(id) ?? null : null),
    knownLocalTargetFn: async () => ({ local: true }),
    listenPortsFn: () => new Set([3001]),
    requestFn: async (url, opts) => {
      seen.push({ url, headers: opts.headers, body: JSON.parse(opts.body) });
      if (gate) await gate;
      return { status: 200, headers: { "content-type": "application/json" }, stream: Readable.from([JSON.stringify({ ok: true })]) };
    },
  });
  const app = express();
  app.use(router);
  // The real /llm/models gate (its own router in the gateway), so that shape reaches a gate, not a 404.
  app.use(llmModelsRouter({ authFn: async () => true, loadProvidersFn: () => ({ providers }) }));
  const srv = http.createServer(app);
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  appPort = srv.address().port;
  closers.push(() => { try { srv.closeAllConnections?.(); } catch {} return new Promise((r) => srv.close(() => r())); });
});

/** One request to the router, from `source` (the add-on mark by default). */
function call(method, path, { headers = {}, body, source = ADDON_RELAY_SOURCE_V4 } = {}) {
  const payload = body === undefined ? (method === "POST" ? "{}" : "") : typeof body === "string" ? body : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: "127.0.0.1", port: appPort, localAddress: source, method, path, agent: false,
      headers: { "content-type": "application/json", "content-length": Buffer.byteLength(payload), ...headers },
    }, (res) => {
      let raw = "";
      res.on("data", (d) => { raw += d; });
      res.on("end", () => resolve({ status: res.statusCode, body: raw }));
    });
    req.on("error", reject);
    req.end(payload);
  });
}

const fresh = () => { seen = []; acquired = []; resetAddonModelCaps(); };

test("gateway: an ungranted add-on is refused on the mark", async () => {
  fresh();
  const r = await call("POST", EMB, { body: { model: GRANT, input: "x" } });
  assert.equal(r.status, 403);
  assert.equal(JSON.parse(r.body).error.code, "DOOR_SOURCE_REFUSED");
  const tok = mintAddonModelToken("kb-ungranted");
  try {
    assert.equal((await call("POST", EMB, { headers: { "x-crow-addon-model": tok }, body: { input: "x" } })).status, 403, "a live token with no grant");
  } finally { clearAddonModelToken(tok); }
  assert.equal(seen.length, 0);
});

test("gateway: a granted add-on is forwarded with the granted model, whatever the body or provider header names", async () => {
  fresh();
  grants.set("kb", GRANT);
  const tok = mintAddonModelToken("kb");
  try {
    const r = await call("POST", EMB, {
      headers: { "x-crow-addon-model": tok, "x-crow-provider": "other-embed", "x-crow-door-hop": "1" },
      body: { model: "other-embed/other", input: "hello" },
    });
    assert.equal(r.status, 200, r.body);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].url, "http://127.0.0.1:8004/v1/embeddings");
    assert.equal(seen[0].body.model, "qwen3-embedding-0.6b");
    assert.equal(seen[0].body.input, "hello");
    const names = Object.keys(seen[0].headers).map((k) => k.toLowerCase());
    assert.equal(names.includes("x-crow-addon-model"), false, "the token header never reaches upstream");
    assert.equal(names.includes("x-crow-provider"), false);
    assert.equal(seen[0].headers["x-crow-door-hop"], "1", "the dropped incoming hop counts from zero");
    assert.deepEqual(acquired, []);
  } finally { clearAddonModelToken(tok); grants.clear(); }
});

test("gateway: every other shape on the mark is refused, and the acquire gate too", async () => {
  fresh();
  grants.set("kb", GRANT);
  const tok = mintAddonModelToken("kb");
  try {
    // The exact refusal each shape gets: the /llm/v1 and /llm/p source gate's 403
    // DOOR_SOURCE_REFUSED, the acquire gate's own shape, the /llm/models gate's 401. A
    // %2F target matches no /llm mount at all (Express routes on the raw path).
    const expected = {
      "POST /llm/v1%2Fembeddings": [404, null],
      "POST /llm/models": [401, "UNAUTHENTICATED"],
      "POST /llm/acquire": [403, "ACQUIRE"],
    };
    for (const [m, u] of REFUSED_SHAPES) {
      const r = await call(m, u, { headers: { "x-crow-addon-model": tok }, body: m === "POST" ? { model: GRANT, input: "x", provider: "crow-embed" } : "" });
      const [status, code] = expected[`${m} ${u}`] || [403, "DOOR_SOURCE_REFUSED"];
      assert.equal(r.status, status, `${m} ${u}: ${r.body}`);
      if (code === "ACQUIRE") assert.deepEqual(JSON.parse(r.body).error, "DOOR_SOURCE_REFUSED");
      else if (code) assert.equal(JSON.parse(r.body).error.code, code, `${m} ${u}`);
    }
    // A duplicated token header is one joined value, never a live token.
    const dup = await call("POST", EMB, { headers: { "x-crow-addon-model": [tok, tok] }, body: { input: "x" } });
    assert.equal(dup.status, 403);
    assert.equal(JSON.parse(dup.body).error.code, "DOOR_SOURCE_REFUSED");
    assert.equal(seen.length, 0);
    assert.deepEqual(acquired, []);
  } finally { clearAddonModelToken(tok); grants.clear(); }
});

test("gateway: a bundle-, native-, peer-, bundle_id- or door-target grant is refused and nothing is acquired", async () => {
  for (const g of ["bundle-embed/m", "native-embed/m", "peer-embed/m", "flagged-bundle/m", "door-embed/m"]) {
    fresh();
    grants.set("kb", g);
    const tok = mintAddonModelToken("kb");
    try {
      const r = await call("POST", EMB, { headers: { "x-crow-addon-model": tok }, body: { input: "x" } });
      assert.equal(r.status, 400, `${g}: ${r.body}`);
      assert.equal(JSON.parse(r.body).error.code, "NOT_FORWARDABLE");
      assert.equal(seen.length, 0, g);
      assert.deepEqual(acquired, [], g);
    } finally { clearAddonModelToken(tok); grants.clear(); }
  }
});

test("gateway: add-on A's grant presented with add-on B's token is refused", async () => {
  fresh();
  grants.set("kb-a", GRANT);
  const tokB = mintAddonModelToken("kb-b");
  try {
    assert.equal((await call("POST", EMB, { headers: { "x-crow-addon-model": tokB }, body: { input: "x" } })).status, 403);
    assert.equal((await call("POST", EMB, { headers: { "x-crow-addon-model": "a".repeat(64) }, body: { input: "x" } })).status, 403, "an unminted token");
    // A granted add-on id is never reached without its own live token.
    grants.set("kb", GRANT);
    const cleared = mintAddonModelToken("kb");
    clearAddonModelToken(cleared);
    assert.equal((await call("POST", EMB, { body: { input: "x" } })).status, 403, "no token at all");
    assert.equal((await call("POST", EMB, { headers: { "x-crow-addon-model": cleared }, body: { input: "x" } })).status, 403, "a token cleared at spawn close");
    assert.equal(seen.length, 0);
  } finally { clearAddonModelToken(tokB); grants.clear(); }
});

test("gateway: a revoke mid-spawn is refused on the next call", async () => {
  fresh();
  grants.set("kb", GRANT);
  const tok = mintAddonModelToken("kb");
  try {
    assert.equal((await call("POST", EMB, { headers: { "x-crow-addon-model": tok }, body: { input: "x" } })).status, 200);
    grants.delete("kb");
    assert.equal((await call("POST", EMB, { headers: { "x-crow-addon-model": tok }, body: { input: "x" } })).status, 403);
    assert.equal(seen.length, 1);
  } finally { clearAddonModelToken(tok); grants.clear(); }
});

test("gateway: an owner bearer on the mark is refused, with or without a model token", async () => {
  fresh();
  grants.set("kb", GRANT);
  const tok = mintAddonModelToken("kb");
  try {
    assert.equal((await call("POST", EMB, { headers: { authorization: "Bearer owner-token" }, body: { model: GRANT, input: "x" } })).status, 403);
    assert.equal((await call("POST", EMB, { headers: { authorization: "Bearer owner-token", "x-crow-addon-model": tok }, body: { input: "x" } })).status, 403);
    assert.equal(seen.length, 0);
  } finally { clearAddonModelToken(tok); grants.clear(); }
});

test("gateway: an oversize body gets a 413", async () => {
  fresh();
  grants.set("kb", GRANT);
  const tok = mintAddonModelToken("kb");
  try {
    const big = JSON.stringify({ input: "x".repeat(10 * 1024 * 1024 + 16) });
    assert.equal((await call("POST", EMB, { headers: { "x-crow-addon-model": tok }, body: big })).status, 413);
    assert.equal(seen.length, 0);
  } finally { clearAddonModelToken(tok); grants.clear(); }
});

test("gateway: the caps are shared across two spawns of the same add-on", async () => {
  fresh();
  grants.set("kb", GRANT);
  const t1 = mintAddonModelToken("kb");
  const t2 = mintAddonModelToken("kb");
  let open;
  gate = new Promise((r) => { open = r; });
  try {
    const a = call("POST", EMB, { headers: { "x-crow-addon-model": t1 }, body: { input: "1" } });
    const b = call("POST", EMB, { headers: { "x-crow-addon-model": t2 }, body: { input: "2" } });
    while (seen.length < 2) await new Promise((r) => setTimeout(r, 10));
    const c = await call("POST", EMB, { headers: { "x-crow-addon-model": t1 }, body: { input: "3" } });
    assert.equal(c.status, 503);
    assert.deepEqual(JSON.parse(c.body), { error: "unavailable" });
    open();
    assert.equal((await a).status, 200);
    assert.equal((await b).status, 200);
    gate = null;
    for (let i = 2; i < 60; i++) assert.equal((await call("POST", EMB, { headers: { "x-crow-addon-model": i % 2 ? t1 : t2 }, body: { input: "x" } })).status, 200, String(i));
    assert.equal((await call("POST", EMB, { headers: { "x-crow-addon-model": t2 }, body: { input: "x" } })).status, 503, "the 61st call in the minute");
  } finally { gate = null; clearAddonModelToken(t1); clearAddonModelToken(t2); grants.clear(); resetAddonModelCaps(); }
});

test("gateway: every admitted call counts against the cap, including one refused later by a target check", async () => {
  fresh();
  grants.set("kb", "bundle-embed/m");
  const tok = mintAddonModelToken("kb");
  let reads = 0;
  const realGet = grants.get.bind(grants);
  grants.get = (id) => { reads++; return realGet(id); };
  try {
    const r = await call("POST", EMB, { headers: { "x-crow-addon-model": tok }, body: { input: "x" } });
    assert.equal(r.status, 400);
    assert.equal(reads, 1, "the grant is read once per request");
    for (let i = 1; i < 60; i++) assert.equal((await call("POST", EMB, { headers: { "x-crow-addon-model": tok }, body: { input: "x" } })).status, 400, String(i));
    const over = await call("POST", EMB, { headers: { "x-crow-addon-model": tok }, body: { input: "x" } });
    assert.equal(over.status, 503);
    assert.deepEqual(acquired, []);
    assert.equal(seen.length, 0);
  } finally { delete grants.get; clearAddonModelToken(tok); grants.clear(); resetAddonModelCaps(); }
});

test("gateway parity: the bot mark's /llm/v1 behaviour is unchanged, a forged model token included", async () => {
  fresh();
  grants.set("kb", GRANT);
  const tok = mintAddonModelToken("kb");
  try {
    // The bot mark is a trusted door source today: its own body model decides, no grant overwrite.
    const r = await call("POST", EMB, { source: RELAY_SOURCE_V4, headers: { "x-crow-addon-model": tok }, body: { model: "other-embed/other", input: "x" } });
    assert.equal(r.status, 200, r.body);
    assert.equal(seen[0].url, "http://127.0.0.1:8005/v1/embeddings");
    assert.equal(seen[0].body.model, "other");
    // A bundle row on the bot mark still runs its acquire, as before.
    fresh();
    assert.equal((await call("POST", EMB, { source: RELAY_SOURCE_V4, body: { model: "bundle-embed/m", input: "x" } })).status, 200);
    assert.deepEqual(acquired, ["bundle-embed"]);
    // Other bot-mark routes stay what they were (the chat route is not the add-on's).
    fresh();
    assert.equal((await call("GET", "/llm/v1/models", { source: RELAY_SOURCE_V4, body: "" })).status, 200);
  } finally { clearAddonModelToken(tok); grants.clear(); }
});
