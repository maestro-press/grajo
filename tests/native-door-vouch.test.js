/**
 * THE NATIVE DOOR VOUCH: a native model THIS gateway has just started must be
 * forwardable through the model door, and nothing else may borrow that.
 *
 * The bug this file pins: a native model's state-file reservation
 * (`<data dir>/models/state.json`) records the pid of the gateway that
 * REGISTERED the model (manager.js, `allocatePort(..., { pid: process.pid })`),
 * and `reconcileOnBoot` keeps the reservation across every restart while the
 * provider row exists. After the first gateway restart the recorded pid is dead,
 * so the reservation vouched nothing, and `POST /llm/v1/chat/completions` to a
 * model `POST /llm/models/<id>/start` had just made resident was refused as
 * `not-vouched` (NOT_FORWARDABLE). The fix: the live native handle the
 * orchestrator holds for EXACTLY that provider id, on exactly that port, vouches
 * the port (`ownNativeHandleVouches`); the listener rule still decides who may
 * hold it (in-process: the handle's pid; unit: the unit's exact uid).
 *
 * Through the real door code path: the real router, the real vouch predicate
 * (`isKnownLocalModelTarget`) fed by the router's own `vouchDepsFor`, a fake
 * /proc, an injected native-handle lookup and an injected transport. Placeholder
 * values only.
 */
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import * as nodeFs from "node:fs";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import express from "express";

import llmRouterRouter, { vouchDepsFor } from "../servers/gateway/routes/llm-router.js";
import { isKnownLocalModelTarget, resetLocalModelVouchCache, nativeHandleVouchDeps } from "../servers/gateway/models/local-model-servers.js";
import { completeText } from "../servers/gateway/routes/llm-router.js";
import { judgeAdapterTarget } from "../servers/gateway/ai/adapter-guard.js";
import createOpenAIAdapter from "../servers/gateway/ai/adapters/openai.js";
import { analyzeImage } from "../servers/gateway/ai/vision.js";
import { startModel } from "../servers/gateway/models/runtime.js";
import { planNativeUnit } from "../servers/gateway/models/native-unit.js";
import { EventEmitter } from "node:events";

const GW_UID = 1000;
const NATIVE_UID = 61234; // systemd's dynamic range: a DynamicUser unit's uid
const PORT = 18100;
const CHILD_PID = 400;     // the in-process llama-server child / the unit's MainPID
const DEAD_GATEWAY_PID = 2_000_001; // the gateway that registered the model, long gone
const PROVIDER = "qwen3.5-4b";
const UNIT_CGROUP = `0::/system.slice/system-crow\\x2dnative.slice/crow-native@${PORT}.service\n`;
const TCP_HEADER = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode";
const v4Hex = (dotted) => dotted.split(".").reverse().map((n) => Number(n).toString(16).padStart(2, "0")).join("").toUpperCase();
function procRow({ port = PORT, uid, inode, address = "127.0.0.1", sl = 0 }) {
  const p = Number(port).toString(16).toUpperCase().padStart(4, "0");
  // ::1 as /proc/net/tcp6 prints it (four little-endian 32-bit words).
  const hex = address === "::1" ? "00000000000000000000000001000000" : v4Hex(address);
  const rem = address === "::1" ? "00000000000000000000000000000000:0000" : "00000000:0000";
  return `   ${sl}: ${hex}:${p} ${rem} 0A 00000000:00000000 00:00000000 00000000 ${String(uid).padStart(5)}        0 ${inode} 1 0000000000000000 100 0 0 10 0`;
}

const ROOT = mkdtempSync(join(tmpdir(), "crow-native-door-vouch-"));
after(() => rmSync(ROOT, { recursive: true, force: true }));
let seq = 0;
beforeEach(() => resetLocalModelVouchCache());

function fakeProc(procs) {
  const root = join(ROOT, `proc-${++seq}`);
  mkdirSync(join(root, "net"), { recursive: true });
  const owners = new Map();
  for (const p of procs) {
    const dir = join(root, String(p.pid));
    mkdirSync(join(dir, "fd"), { recursive: true });
    for (const inode of p.inodes || []) symlinkSync(`socket:[${inode}]`, join(dir, "fd", `${inode}.sock`));
    if (p.cgroup) writeFileSync(join(dir, "cgroup"), p.cgroup);
    owners.set(dir, p.uid);
  }
  mkdirSync(join(root, "self", "ns"), { recursive: true });
  symlinkSync("user:[4026531837]", join(root, "self", "ns", "user"));
  const fs = {
    ...nodeFs,
    statSync(path, ...rest) {
      const st = nodeFs.statSync(path, ...rest);
      if (owners.has(path)) return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { uid: owners.get(path) });
      return st;
    },
  };
  return { root, fs };
}

/** A home whose reservation names the DEAD registering gateway (the prod state). */
function staleHome() {
  const h = join(ROOT, `home-${++seq}`);
  mkdirSync(join(h, "models"), { recursive: true });
  writeFileSync(join(h, "models", "state.json"), JSON.stringify({ reservations: { [PROVIDER]: { port: PORT, owner: { crowHome: h, pid: DEAD_GATEWAY_PID } } } }));
  return h;
}

const inProcessHandle = { alias: PROVIDER, port: PORT, pid: CHILD_PID, live: true, argv: ["--alias", PROVIDER, "--port", String(PORT), "--host", "127.0.0.1"] };
const unitHandle = { key: PROVIDER, alias: PROVIDER, port: PORT, pid: CHILD_PID, uid: NATIVE_UID, unit: `crow-native@${PORT}.service`, live: true, tombstone: false, argv: ["--host", "127.0.0.1"] };

/** The environment of one case: the fake /proc, the runtime's handle list, and the
 * orchestrator's handle-by-provider lookup. */
function env({ unit = false, listener, handles, byProvider, procs: procsOver = null, tcp = null, tcp6 = null }) {
  const procs = procsOver || (unit
    ? [{ pid: CHILD_PID, uid: listener.uid, inodes: [21], cgroup: UNIT_CGROUP }]
    : [{ pid: listener.pid, uid: GW_UID, inodes: [21] }]);
  const proc = fakeProc(procs);
  const base = {
    crowHome: staleHome(), procRoot: proc.root, fs: proc.fs,
    procNetTcp: `${TCP_HEADER}\n${tcp ?? `${procRow({ uid: listener.uid, inode: 21 })}\n`}`, procNetTcp6: `${TCP_HEADER}\n${tcp6 ?? ""}`,
    uid: GW_UID, selfPid: -1, nativeHandles: handles, nativeRuntimeUnit: unit,
    isProcessAlive: (pid) => pid === CHILD_PID, dockerEntries: [],
  };
  const nativeHandleFn = (id) => {
    const h = byProvider[id];
    return h ? { live: h.live, status: () => ({ ...h }) } : null;
  };
  return {
    base,
    nativeHandleFn,
    knownLocalTargetFn: (url, dialAddresses, ctx) => isKnownLocalModelTarget(url, { ...base, ...(vouchDepsFor(dialAddresses, ctx, { nativeHandleFn }) || {}) }),
  };
}

/** One door call: `POST /llm/v1/chat/completions` with `model` as prod sent it. */
async function doorCall({ knownLocalTargetFn, providers, model = `${PROVIDER}/${PROVIDER}`, extra = {} }) {
  const lines = [];
  const acquired = [];
  const sent = [];
  const app = express();
  app.use(express.json());
  app.use(llmRouterRouter({
    acquireFn: async (id) => { acquired.push(id); return true; },
    resolveKeyFn: async () => null,
    probeReadyFn: async () => true,
    loadProvidersFn: () => ({ providers }),
    remoteAddressFn: (req) => req.socket?.remoteAddress || "",
    classifyDoorCallerFn: async () => ({ cls: "loopback" }),
    recordUsageFn: async () => {},
    logFn: (l) => lines.push(l),
    listenPortsFn: () => new Set([9]),
    knownLocalTargetFn,
    requestFn: async (url) => {
      sent.push(url);
      return { status: 200, headers: { "content-type": "application/json" }, stream: Readable.from([JSON.stringify({ choices: [{ message: { content: "ok" } }] })]) };
    },
    nowFn: Date.now,
    enforceFn: () => false,
    ...extra,
  }));
  const server = http.createServer(app);
  const gwPort = await new Promise((r) => server.listen(0, "127.0.0.1", () => r(server.address().port)));
  try {
    const res = await fetch(`http://127.0.0.1:${gwPort}/llm/v1/chat/completions`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model, messages: [{ role: "user", content: "hi" }] }),
    });
    return { status: res.status, body: await res.json(), lines, acquired, sent };
  } finally {
    await new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); });
  }
}

const nativeRow = (port = PORT) => ({
  baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: "none", models: [{ id: PROVIDER }],
  gpuPolicy: { runtime: "native", mutexGroup: "local-llm", catalogId: PROVIDER, port, quant: "Q4" },
});

const refusal = (r) => r.lines.filter((l) => l.startsWith("[door] own-host target"));

test("the root cause: a reservation naming the DEAD registering gateway vouches nothing on its own", async () => {
  const e = env({ listener: { pid: CHILD_PID, uid: GW_UID }, handles: [inProcessHandle], byProvider: {} });
  assert.deepEqual(await isKnownLocalModelTarget(`http://127.0.0.1:${PORT}/v1`, e.base), { local: false, reason: "not-vouched", address: "127.0.0.1" });
});

test("IN-PROCESS: the door forwards to the native model this gateway just started (live handle for that provider and port)", async () => {
  const e = env({ listener: { pid: CHILD_PID, uid: GW_UID }, handles: [inProcessHandle], byProvider: { [PROVIDER]: inProcessHandle } });
  const r = await doorCall({ knownLocalTargetFn: e.knownLocalTargetFn, providers: { [PROVIDER]: nativeRow() } });
  assert.equal(r.status, 200, JSON.stringify(r.body) + r.lines.join("\n"));
  assert.deepEqual(r.acquired, [PROVIDER], "the acquire ran before the vouch");
  assert.deepEqual(r.sent, [`http://127.0.0.1:${PORT}/v1/chat/completions`]);
  assert.deepEqual(refusal(r), []);
});

test("UNIT: the door forwards to the native unit this gateway just started (exact unit uid holds the socket)", async () => {
  const e = env({ unit: true, listener: { uid: NATIVE_UID }, handles: [unitHandle], byProvider: { [PROVIDER]: unitHandle } });
  const r = await doorCall({ knownLocalTargetFn: e.knownLocalTargetFn, providers: { [PROVIDER]: nativeRow() } });
  assert.equal(r.status, 200, JSON.stringify(r.body) + r.lines.join("\n"));
  assert.deepEqual(r.sent, [`http://127.0.0.1:${PORT}/v1/chat/completions`]);
});

test("no live handle for the provider: still refused as not-vouched, nothing sent", async () => {
  for (const byProvider of [{}, { [PROVIDER]: { ...inProcessHandle, live: false } }]) {
    const e = env({ listener: { pid: CHILD_PID, uid: GW_UID }, handles: [inProcessHandle], byProvider });
    const r = await doorCall({ knownLocalTargetFn: e.knownLocalTargetFn, providers: { [PROVIDER]: nativeRow() } });
    assert.equal(r.status, 400);
    assert.equal(r.body.error.code, "NOT_FORWARDABLE");
    // The wording names the real reason (the target is on this machine but not vouched), never "not on a loopback address".
    assert.match(r.body.error.message, /is on this machine, but Crow could not confirm the program listening on that port is a model server it started or knows; start the model from Crow, or pin the endpoint, and try again\.$/);
    assert.doesNotMatch(r.body.error.message, /not on a loopback/);
    assert.deepEqual(r.sent, []);
    assert.deepEqual(refusal(r), [`[door] own-host target 127.0.0.1:${PORT} is not a known model server (provider ${PROVIDER}, not-vouched)`]);
  }
});

test("a unit tombstone for the provider vouches nothing", async () => {
  const tomb = { ...unitHandle, live: false, tombstone: true };
  const e = env({ unit: true, listener: { uid: NATIVE_UID }, handles: [tomb], byProvider: { [PROVIDER]: tomb } });
  const r = await doorCall({ knownLocalTargetFn: e.knownLocalTargetFn, providers: { [PROVIDER]: nativeRow() } });
  assert.equal(r.status, 400);
  assert.deepEqual(r.sent, []);
});

test("a bot-written row of ANOTHER provider pointing at the live model's port is refused (the handle is looked up by provider)", async () => {
  const e = env({ listener: { pid: CHILD_PID, uid: GW_UID }, handles: [inProcessHandle], byProvider: { [PROVIDER]: inProcessHandle } });
  const providers = { [PROVIDER]: nativeRow(), botrow: { baseUrl: `http://127.0.0.1:${PORT}/v1`, apiKey: "none", models: [{ id: "m" }], gpuPolicy: { door_forward: true } } };
  const r = await doorCall({ knownLocalTargetFn: e.knownLocalTargetFn, providers, model: "botrow/m" });
  assert.equal(r.status, 400, JSON.stringify(r.body));
  assert.deepEqual(r.sent, []);
  assert.match(refusal(r)[0] || "", /provider botrow, not-vouched/);
});

test("the provider's row rewritten to ANOTHER port is refused: the live handle vouches only its own port", async () => {
  const other = PORT + 7;
  const e = env({ listener: { pid: CHILD_PID, uid: GW_UID }, handles: [inProcessHandle], byProvider: { [PROVIDER]: inProcessHandle } });
  // The squatter is on the other port, under the gateway's uid.
  e.base.procNetTcp = `${TCP_HEADER}\n${procRow({ port: other, uid: GW_UID, inode: 21 })}\n`;
  const r = await doorCall({ knownLocalTargetFn: e.knownLocalTargetFn, providers: { [PROVIDER]: nativeRow(other) } });
  assert.equal(r.status, 400);
  assert.deepEqual(r.sent, []);
  assert.match(refusal(r)[0] || "", /not-vouched/);
});

test("a handle the runtime does not supervise (not in this process's handle list) vouches nothing", async () => {
  const e = env({ listener: { pid: CHILD_PID, uid: GW_UID }, handles: [], byProvider: { [PROVIDER]: inProcessHandle } });
  const r = await doorCall({ knownLocalTargetFn: e.knownLocalTargetFn, providers: { [PROVIDER]: nativeRow() } });
  assert.equal(r.status, 400);
  assert.deepEqual(r.sent, []);
});

test("the listener rule still applies: in-process, a socket held by a pid that is not the handle's is refused", async () => {
  const e = env({ listener: { pid: 401, uid: GW_UID }, handles: [inProcessHandle], byProvider: { [PROVIDER]: inProcessHandle } });
  const r = await doorCall({ knownLocalTargetFn: e.knownLocalTargetFn, providers: { [PROVIDER]: nativeRow() } });
  assert.equal(r.status, 400);
  assert.deepEqual(r.sent, []);
  assert.match(refusal(r)[0] || "", /listener-not-trusted/);
});

test("the listener rule still applies: unit, a socket of the gateway's uid on the unit's port is refused", async () => {
  const e = env({ unit: true, listener: { uid: GW_UID }, handles: [unitHandle], byProvider: { [PROVIDER]: unitHandle } });
  const r = await doorCall({ knownLocalTargetFn: e.knownLocalTargetFn, providers: { [PROVIDER]: nativeRow() } });
  assert.equal(r.status, 400);
  assert.deepEqual(r.sent, []);
  assert.match(refusal(r)[0] || "", /listener-not-trusted/);
});

test("vouchDepsFor: no provider, or a lookup that throws, adds no handle", () => {
  assert.equal(vouchDepsFor(undefined, undefined), undefined);
  assert.deepEqual(vouchDepsFor(["127.0.0.1"], {}), { dialAddresses: ["127.0.0.1"] });
  assert.deepEqual(vouchDepsFor(["127.0.0.1"], { providerId: "x" }, { nativeHandleFn: () => { throw new Error("boom"); } }), { dialAddresses: ["127.0.0.1"] });
});

test("nativeHandleVouchDeps: the one builder — no id, no lookup, a null handle or a throw add nothing", () => {
  const status = { ...inProcessHandle };
  assert.deepEqual(nativeHandleVouchDeps(PROVIDER, { nativeHandleFn: () => ({ status: () => status }) }), { ownNativeHandle: status });
  assert.deepEqual(nativeHandleVouchDeps(null, { nativeHandleFn: () => ({ status: () => status }) }), {});
  assert.deepEqual(nativeHandleVouchDeps(PROVIDER, { nativeHandleFn: () => null }), {});
  assert.deepEqual(nativeHandleVouchDeps(PROVIDER, { nativeHandleFn: () => { throw new Error("boom"); } }), {});
});

// ---------------------------------------------------------------------------
// Parity: completeText and the voice route (handleChat) carry the same vouch.
// ---------------------------------------------------------------------------

const okResponse = () => ({ status: 200, headers: { "content-type": "application/json" }, stream: Readable.from([Buffer.from(JSON.stringify({ choices: [{ message: { content: "ok" } }] }))]), deadline: Date.now() + 5000 });

function completeWith(e, sent) {
  return completeText({ model: `${PROVIDER}/${PROVIDER}`, prompt: "hi" }, {
    resolveKeyFn: async () => ({ baseUrl: `http://127.0.0.1:${PORT}/v1`, model: PROVIDER, apiKey: "none", host: "local" }),
    requestFn: async (url) => { sent.push(url); return okResponse(); },
    reservationFn: () => null,
    recordUsageFn: async () => {},
    ownInstanceIdFn: () => "instance-a",
    knownLocalTargetFn: e.knownLocalTargetFn,
    logFn: () => {},
  });
}

test("PARITY completeText: a live handle for the provider forwards; without one it is refused", async () => {
  const live = env({ listener: { pid: CHILD_PID, uid: GW_UID }, handles: [inProcessHandle], byProvider: { [PROVIDER]: inProcessHandle } });
  const sent = [];
  assert.equal(await completeWith(live, sent), "ok");
  assert.deepEqual(sent, [`http://127.0.0.1:${PORT}/v1/chat/completions`]);

  const none = env({ listener: { pid: CHILD_PID, uid: GW_UID }, handles: [inProcessHandle], byProvider: {} });
  const sent2 = [];
  await assert.rejects(completeWith(none, sent2), (err) => err.code === "SELF_TARGET_REFUSED");
  assert.deepEqual(sent2, []);
});

const VOICE_PROVIDER = "crow-voice";
let voiceSent = [];
const voiceExtra = {
  resolveVoiceKeysFn: async () => ({ fast: `${VOICE_PROVIDER}/${PROVIDER}`, escalate: "crow-chat/big", fastCloud: false, escalateCloud: false }),
  requestFn: async (url) => { voiceSent.push(url); return okResponse(); },
  resolveKeyFn: async () => ({ baseUrl: `http://127.0.0.1:${PORT}/v1`, model: PROVIDER, apiKey: "none", host: "local" }),
  warmFn: async () => true,
  lookupFn: (host, options, cb) => { if (typeof options === "function") cb = options; cb(Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" })); },
};

test("PARITY voice route: a live handle for the voice provider forwards; without one it is refused", async () => {
  const live = env({ listener: { pid: CHILD_PID, uid: GW_UID }, handles: [inProcessHandle], byProvider: { [VOICE_PROVIDER]: inProcessHandle } });
  voiceSent = [];
  const r = await doorCall({ knownLocalTargetFn: live.knownLocalTargetFn, providers: {}, model: "crow-companion", extra: voiceExtra });
  assert.equal(r.status, 200, JSON.stringify(r.body) + r.lines.join("\n"));
  assert.deepEqual(voiceSent, [`http://127.0.0.1:${PORT}/v1/chat/completions`]);

  // The handle is for ANOTHER provider id: the voice provider gets no vouch.
  const other = env({ listener: { pid: CHILD_PID, uid: GW_UID }, handles: [inProcessHandle], byProvider: { [PROVIDER]: inProcessHandle } });
  voiceSent = [];
  const r2 = await doorCall({ knownLocalTargetFn: other.knownLocalTargetFn, providers: {}, model: "crow-companion", extra: voiceExtra });
  assert.equal(r2.status, 400);
  assert.deepEqual(voiceSent, []);
  assert.match(refusal(r2)[0] || "", new RegExp(`provider ${VOICE_PROVIDER}, not-vouched`));
});

// ---------------------------------------------------------------------------
// The REAL handle status shapes: a renamed field breaks these.
// ---------------------------------------------------------------------------

function fakeChild(pid) {
  const ee = new EventEmitter();
  ee.pid = pid;
  ee.kill = () => { setImmediate(() => ee.emit("exit", 0, "SIGTERM")); };
  return ee;
}

test("REAL in-process handle: runtime.js startModel(...).status() vouches through the door (runtime's own handle list)", async () => {
  const handle = startModel({
    binPath: "/opt/llamacpp/llama-server", ggufPath: "/models/m.gguf", alias: PROVIDER, port: PORT,
    spawn: () => fakeChild(CHILD_PID), setprivAvailable: false, keepWarm: true, nativeUnit: false,
  });
  try {
    // handles: undefined -> the vouch reads runtime.js getStatusSnapshot(), the real list.
    const e = env({ listener: { pid: CHILD_PID, uid: GW_UID }, handles: undefined, byProvider: {} });
    const knownLocalTargetFn = (url, dials, ctx) => isKnownLocalModelTarget(url, { ...e.base, ...(vouchDepsFor(dials, ctx, { nativeHandleFn: (id) => (id === PROVIDER ? handle : null) }) || {}) });
    const r = await doorCall({ knownLocalTargetFn, providers: { [PROVIDER]: nativeRow() } });
    assert.equal(r.status, 200, JSON.stringify(r.body) + r.lines.join("\n"));
    assert.deepEqual(r.sent, [`http://127.0.0.1:${PORT}/v1/chat/completions`]);
  } finally {
    await handle.stop();
  }
});

test("REAL unit handle: native-unit.js's handle status() vouches through the door (exact unit uid)", async () => {
  const home = join(ROOT, `unit-home-${++seq}`, ".crow");
  mkdirSync(home, { recursive: true });
  const unitProc = join(ROOT, `unit-proc-${++seq}`);
  mkdirSync(unitProc, { recursive: true });
  const binPath = join(home, "data", "runtimes", "llamacpp", "b10068", "llama-server");
  const ggufPath = join(home, "data", "models", "blobs", "m-Q4_K_M.gguf");
  const plan = planNativeUnit({ binPath, ggufPath, alias: PROVIDER, port: PORT, host: "127.0.0.1", crowHome: home });
  let mainPid = 0;
  const execFile = async (cmd, args) => {
    if (cmd !== "systemctl") throw new Error(`unexpected exec ${cmd}`);
    if (args.includes("restart")) {
      mainPid = CHILD_PID;
      const dir = join(unitProc, String(CHILD_PID));
      mkdirSync(dir, { recursive: true });
      const u = [NATIVE_UID, NATIVE_UID, NATIVE_UID, NATIVE_UID].join("\t");
      writeFileSync(join(dir, "status"), `Name:\tllama-server\nPid:\t${CHILD_PID}\nUid:\t${u}\nGid:\t${u}\n`);
      writeFileSync(join(dir, "cgroup"), UNIT_CGROUP);
      writeFileSync(join(dir, "cmdline"), plan.argv.join("\0") + "\0");
      return { stdout: "", stderr: "" };
    }
    if (args.includes("show")) return { stdout: `${mainPid}\n`, stderr: "" };
    if (args.includes("stop")) { mainPid = 0; return { stdout: "", stderr: "" }; }
    throw new Error(`unexpected systemctl ${args.join(" ")}`);
  };
  const handle = await startModel({
    binPath, ggufPath, alias: PROVIDER, port: PORT, crowHome: home, procRoot: unitProc, nativeUnit: true, gatewayUid: GW_UID,
    spawn: () => { throw new Error("no in-process spawn"); }, execFile,
    setTimeoutFn: () => 0, clearTimeoutFn: () => {}, sleepFn: async () => {},
  });
  try {
    assert.equal(handle.status().uid, NATIVE_UID);
    const e = env({ unit: true, listener: { uid: NATIVE_UID }, handles: undefined, byProvider: {} });
    const knownLocalTargetFn = (url, dials, ctx) => isKnownLocalModelTarget(url, { ...e.base, ...(vouchDepsFor(dials, ctx, { nativeHandleFn: (id) => (id === PROVIDER ? handle : null) }) || {}) });
    const r = await doorCall({ knownLocalTargetFn, providers: { [PROVIDER]: nativeRow() } });
    assert.equal(r.status, 200, JSON.stringify(r.body) + r.lines.join("\n"));
    assert.deepEqual(r.sent, [`http://127.0.0.1:${PORT}/v1/chat/completions`]);
  } finally {
    await handle.stop();
  }
});

// ---------------------------------------------------------------------------
// Host binding: the handle binds 127.0.0.1, and vouches nothing on any other address.
// ---------------------------------------------------------------------------

const TAILNET_OWN = "100.64.20.1"; // placeholder: this box's own tailnet address

test("host binding: a 127.0.0.1 handle does not vouch 0.0.0.0, [::1] or this box's tailnet address on its port", async () => {
  const cases = [
    { url: `http://0.0.0.0:${PORT}/v1`, tcp: `${procRow({ uid: GW_UID, inode: 21, address: "0.0.0.0" })}\n` },
    { url: `http://[::1]:${PORT}/v1`, tcp: "", tcp6: `${procRow({ uid: GW_UID, inode: 21, address: "::1" })}\n` },
    { url: `http://${TAILNET_OWN}:${PORT}/v1`, tcp: `${procRow({ uid: GW_UID, inode: 21, address: TAILNET_OWN })}\n` },
  ];
  for (const c of cases) {
    const e = env({ listener: { pid: CHILD_PID, uid: GW_UID }, handles: [inProcessHandle], byProvider: { [PROVIDER]: inProcessHandle }, tcp: c.tcp, tcp6: c.tcp6 });
    const deps = { ...e.base, ownAddrs: new Set(["127.0.0.1", "::1", TAILNET_OWN]), ...vouchDepsFor(undefined, { providerId: PROVIDER }, { nativeHandleFn: e.nativeHandleFn }) };
    const v = await isKnownLocalModelTarget(c.url, deps);
    assert.equal(v.local, false, `${c.url}: ${JSON.stringify(v)}`);
    // 0.0.0.0 is refused even earlier (not a local-class target at all); the others
    // reach the vouch and the handle's binding does not cover them.
    assert.equal(v.reason, c.url.includes("0.0.0.0") ? "not-local-class" : "not-vouched", `${c.url}: ${JSON.stringify(v)}`);
    // The control: the same deps on the handle's own address pass.
    const ctl = env({ listener: { pid: CHILD_PID, uid: GW_UID }, handles: [inProcessHandle], byProvider: { [PROVIDER]: inProcessHandle } });
    const ok = await isKnownLocalModelTarget(`http://127.0.0.1:${PORT}/v1`, { ...ctl.base, ownAddrs: deps.ownAddrs, ...vouchDepsFor(undefined, { providerId: PROVIDER }, { nativeHandleFn: ctl.nativeHandleFn }) });
    assert.equal(ok.local, true, JSON.stringify(ok));
  }
});

test("a SO_REUSEPORT squatter: two listener rows on the vouched port, one held by another pid, is refused", async () => {
  const SQUATTER = 401;
  const e = env({
    listener: { pid: CHILD_PID, uid: GW_UID }, handles: [inProcessHandle], byProvider: { [PROVIDER]: inProcessHandle },
    procs: [{ pid: CHILD_PID, uid: GW_UID, inodes: [21] }, { pid: SQUATTER, uid: GW_UID, inodes: [22] }],
    tcp: `${procRow({ uid: GW_UID, inode: 21, sl: 0 })}\n${procRow({ uid: GW_UID, inode: 22, sl: 1 })}\n`,
  });
  const r = await doorCall({ knownLocalTargetFn: e.knownLocalTargetFn, providers: { [PROVIDER]: nativeRow() } });
  assert.equal(r.status, 400);
  assert.deepEqual(r.sent, []);
  assert.match(refusal(r)[0] || "", /listener-not-trusted/);
});

// ---------------------------------------------------------------------------
// The adapter guard (openai adapter, vision): the provider id picks the handle.
// ---------------------------------------------------------------------------

function adapterGuard(e, { providerId = PROVIDER, sent, lines }) {
  return {
    providerId,
    nativeHandleFn: e.nativeHandleFn,
    // The guard's own built deps arrive as the third argument; the fixture adds the fake host.
    knownLocalTargetFn: (url, dials, deps) => isKnownLocalModelTarget(url, { ...e.base, ...deps }),
    requestFn: async (url) => { sent.push(url); return okResponse(); },
    logFn: (l) => lines.push(l),
  };
}

test("ADAPTER GUARD: a native provider with a live handle is allowed; without a handle (or no provider id) it is refused", async () => {
  const url = `http://127.0.0.1:${PORT}/v1/chat/completions`;
  const live = env({ listener: { pid: CHILD_PID, uid: GW_UID }, handles: [inProcessHandle], byProvider: { [PROVIDER]: inProcessHandle } });
  const ok = await judgeAdapterTarget(url, adapterGuard(live, { sent: [], lines: [] }));
  assert.equal(ok.mode, "own");

  const none = env({ listener: { pid: CHILD_PID, uid: GW_UID }, handles: [inProcessHandle], byProvider: {} });
  const lines = [];
  assert.equal((await judgeAdapterTarget(url, adapterGuard(none, { sent: [], lines }))).mode, "refused");
  assert.deepEqual(lines, [`[door] own-host target 127.0.0.1:${PORT} is not a known model server (provider ${PROVIDER}, not-vouched)`]);

  const noId = await judgeAdapterTarget(url, { ...adapterGuard(live, { sent: [], lines: [] }), providerId: undefined });
  assert.equal(noId.mode, "refused", "no provider id: no handle vouch (fails closed)");
});

test("ADAPTER GUARD through the real openai adapter and ai/vision.js", async () => {
  const live = env({ listener: { pid: CHILD_PID, uid: GW_UID }, handles: [inProcessHandle], byProvider: { [PROVIDER]: inProcessHandle } });
  const sent = [];
  const adapter = createOpenAIAdapter({ baseUrl: `http://127.0.0.1:${PORT}/v1`, apiKey: "none", model: PROVIDER, guard: adapterGuard(live, { sent, lines: [] }) });
  // The fake transport answers JSON, not SSE; reaching the transport is the point.
  try { for await (const ev of adapter.chatStream([{ role: "user", content: "hi" }], [], {})) { if (ev.type === "done") break; } } catch { /* body shape */ }
  assert.deepEqual(sent, [`http://127.0.0.1:${PORT}/v1/chat/completions`]);

  const none = env({ listener: { pid: CHILD_PID, uid: GW_UID }, handles: [inProcessHandle], byProvider: {} });
  const sent2 = [];
  const refused = createOpenAIAdapter({ baseUrl: `http://127.0.0.1:${PORT}/v1`, apiKey: "none", model: PROVIDER, guard: adapterGuard(none, { sent: sent2, lines: [] }) });
  await assert.rejects((async () => { for await (const _ of refused.chatStream([{ role: "user", content: "hi" }], [], {})) { /* drain */ } })(), (err) => err.code === "SELF_TARGET_REFUSED");
  assert.deepEqual(sent2, []);

  // vision: the provider id rides providerConfig.provider_id (the resolver's field).
  const vsent = [];
  const g = adapterGuard(live, { sent: vsent, lines: [] });
  delete g.providerId;
  const out = await analyzeImage({
    providerConfig: { baseUrl: `http://127.0.0.1:${PORT}/v1`, model: PROVIDER, apiKey: "none", provider_id: PROVIDER, guard: g },
    prompt: "describe", imageBytes: Buffer.from("x"), mime: "image/png",
  });
  assert.equal(out.description, "ok");
  assert.deepEqual(vsent, [`http://127.0.0.1:${PORT}/v1/chat/completions`]);
});
