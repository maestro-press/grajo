/**
 * Device-local profile keys, the OLD-PEER GATE. An old build replaces its whole
 * stored blob with what it receives, so a stripped blob would wipe that peer's own
 * keys. So a profile blob goes only to a peer that is `lk`-capable on a live,
 * PROVEN connection right now; otherwise it is `skipped` (never appended, never
 * parked; the strict drain counts it as delivered), and the not-capable -> capable
 * transition re-emits the CURRENT values (stripped, preserve mode) once per
 * connection. Other settings are unaffected.
 *
 * The `lk` flag is a compatibility claim recorded only after the connection's own
 * proof: the real-transport tests below show a claim on a FAILED proof is never
 * recorded, on tailnet and on hyperswarm.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { WebSocket } from "ws";
import NoiseSecretStream from "@hyperswarm/secret-stream";
import { makeFleet, until, socketPair } from "./fixtures/sync-fleet.mjs";
import { startGateway } from "./fixtures/sync-gateway.mjs";
import { _setAllowLoopbackAddressesForTest } from "../servers/sharing/tailnet-sync.js";
import { PeerManager } from "../servers/sharing/peer-manager.js";
import * as IC from "../servers/sharing/instance-connect.js";
import { wireContactBinding } from "../servers/sharing/contact-binding.js";
import { sign } from "../servers/sharing/identity.js";
import { ensureSyncTables } from "../servers/shared/sync-stamp.js";
import { drainOnce } from "../servers/sharing/sync-outbox-drain.js";
import {
  sentinel, makeIdentity, scratchRoot, freshInstance, link, pair, newEntries, deliver, connect,
  saveSetting, putSetting, storedValue, anyKeyField,
} from "./helpers/profile-key-local-harness.mjs";
import { installSealedOutbox } from "./helpers/sealed-outbox.mjs";

const T = { timeout: 120_000 };
const { root, cleanup } = scratchRoot("gate");
after(cleanup);
// The drain only ever claims SEALED rows (F1 T5), so the queue below goes through the real seal over a
// scratch Crow home (derived key, host ledger, era record) rather than a raw INSERT.
const sealedOutbox = await installSealedOutbox({ label: "profile-key-local-gate" });
after(() => sealedOutbox.cleanup());
before(() => _setAllowLoopbackAddressesForTest(true));
after(() => _setAllowLoopbackAddressesForTest(false));

const ID_A = "aaaaaaaa-0000-4000-8000-0000000000a1";
const ID_B = "bbbbbbbb-0000-4000-8000-0000000000b2";
const identity = await makeIdentity();
const prof = (id, extra = {}) => ({ id, name: `p-${id}`, provider: "groq", baseUrl: "", defaultModel: "m", ...extra });

let n = 0;
async function setup({ armed = true } = {}) {
  n += 1;
  const a = freshInstance(root, `a${n}`, ID_A, { identity });
  const b = freshInstance(root, `b${n}`, ID_B, { identity });
  if (armed) await link(a, b); else await pair(a, b);
  if (armed) await link(b, a);
  return { a, b };
}

test("unit: lk lives on proven connections, clears on close, and a reconnect without lk is a downgrade", async () => {
  const { a } = await setup({ armed: false });
  const m = a.m;
  const c1 = new EventEmitter();
  assert.equal(m.isPeerLkCapable("p"), false);
  m.notePeerProof("p", c1, { lk: true });
  assert.equal(m.isPeerLkCapable("p"), true);
  c1.emit("close");
  assert.equal(m.isPeerLkCapable("p"), false, "cleared on disconnect");
  m.notePeerProof("p", new EventEmitter(), { lk: false });
  assert.equal(m.isPeerLkCapable("p"), false, "a connection without lk (an old build) is not capable");
  m.notePeerProof("p", new EventEmitter(), { lk: true });
  assert.equal(m.isPeerLkCapable("p"), true);
  m.notePeerProof("p", new EventEmitter(), { lk: false });
  assert.equal(m.isPeerLkCapable("p"), false, "the most recent proven connection speaks for the running build");
  // A connection that already closed is never recorded.
  const dead = new EventEmitter();
  dead.destroyed = true;
  m.notePeerProof("q", dead, { lk: true });
  assert.equal(m._peerProofs.has("q"), false);
  const ws = new EventEmitter();
  ws.readyState = 3; // CLOSED
  m.notePeerProof("q", ws, { lk: true });
  assert.equal(m._peerProofs.has("q"), false);
});

test("a peer without lk gets NOTHING for the four profile settings; other settings still go", async () => {
  const { a, b } = await setup();
  await newEntries(a, b);
  connect(a, ID_B, { lk: false }); // a proven old build
  for (const key of ["ai_profiles", "tts_profiles", "stt_profiles", "vision_profiles"]) {
    await saveSetting(a, key, [prof("p1", { apiKey: sentinel() })]);
  }
  await saveSetting(a, "nav_groups", "[1]");
  assert.deepEqual((await newEntries(a, b)).map((e) => e.row.key), ["nav_groups"]);
  assert.deepEqual(a.m.skippedProfileKeyStats(), { [ID_B]: ["ai_profiles", "stt_profiles", "tts_profiles", "vision_profiles"] });
});

test("skipped is never parked: an unarmed, not-capable peer parks the other setting only", async () => {
  const { a } = await setup({ armed: false });
  const dispositions = {};
  await a.db.execute({ sql: "INSERT INTO dashboard_settings (key, value, updated_at) VALUES ('ai_profiles', '[]', datetime('now'))", args: [] });
  await a.m.emitChange("dashboard_settings", "update", { key: "ai_profiles", value: "[]", instance_id: null }, { dispositions });
  assert.deepEqual(dispositions, { [ID_B]: "skipped" });
  assert.deepEqual(a.m.pendingEmitStats(), {});
  await saveSetting(a, "nav_groups", "[2]");
  assert.deepEqual(a.m.pendingEmitStats(), { [ID_B]: 1 });
  // Strict: skipped is success, never a throw.
  const r = await a.m.emitChange("dashboard_settings", "update", { key: "stt_profiles", value: "[]", instance_id: null }, { strict: true, lamportTs: 40 });
  assert.deepEqual(r.appended, []);
  assert.deepEqual(r.skipped, [ID_B]);
});

test("the strict drain does not stall: a skipped profile row is deleted, later rows still go, nothing left claimed", async () => {
  const { a, b } = await setup();
  await newEntries(a, b);
  await ensureSyncTables(a.db);
  const { insertSealed } = await import("../servers/shared/sync-outbox-seal.js");
  const q = (table, row, ts) => insertSealed(a.db, { table, op: "update", row, author: "owner", lamportTs: ts });
  await q("dashboard_settings", { key: "tts_profiles", value: JSON.stringify([prof("t1", { apiKey: sentinel() })]), instance_id: null }, 30);
  await q("dashboard_settings", { key: "nav_groups", value: "[3]", instance_id: null }, 31);
  const r = await drainOnce(a.m, a.db);
  assert.equal(r.deleted, 2);
  assert.deepEqual(r.parkedPeers, []);
  assert.deepEqual((await newEntries(a, b)).map((e) => e.row.key), ["nav_groups"]);
  assert.deepEqual((await a.db.execute({ sql: "SELECT id FROM sync_outbox", args: [] })).rows, []);
});

test("on the transition to capable, the re-emit delivers the CURRENT stripped values in preserve mode, once per connection", async () => {
  const { a, b } = await setup();
  await newEntries(a, b);
  connect(a, ID_B, { lk: false });
  const k = sentinel();
  await saveSetting(a, "stt_profiles", [prof("p1", { apiKey: k, name: "first" })]);
  await saveSetting(a, "stt_profiles", [prof("p1", { apiKey: k, name: "current" })]);
  await saveSetting(a, "vision_profiles", ""); // a deliberate "" clear is re-emitted too
  assert.deepEqual(await newEntries(a, b), [], "skipped while not capable");
  const row = await storedValue(a, "stt_profiles");

  const conn = connect(a, ID_B, { lk: true });
  await a.m._lkReemitIdle(ID_B);
  const es = await newEntries(a, b);
  assert.deepEqual(es.map((e) => e.row.key).sort(), ["stt_profiles", "vision_profiles"]);
  assert.equal(es.find((e) => e.row.key === "vision_profiles").row.value, "", "the empty value went too");
  es.sort((x, y) => (x.row.key < y.row.key ? -1 : 1));
  assert.equal(JSON.parse(es[0].row.value)[0].name, "current", "the current value, not the skipped history");
  assert.equal(anyKeyField(JSON.parse(es[0].row.value)), false, "stripped");
  assert.equal(es[0].lamport_ts, Number(row.lamport_ts), "preserve mode: the row's own lamport");
  assert.equal(es[0].row.lamport_origin, row.lamport_origin, "and its own origin");
  assert.equal(Number((await storedValue(a, "stt_profiles")).lamport_ts), Number(row.lamport_ts), "the local row is not re-stamped");
  assert.deepEqual(a.m.skippedProfileKeyStats(), {});

  // The same connection proven again: no second re-emit.
  a.m.notePeerProof(ID_B, conn, { lk: true });
  await a.m._lkReemitIdle(ID_B);
  assert.deepEqual(await newEntries(a, b), []);
  // A drop and a new capable connection: a real transition, re-emitted again.
  conn.emit("close");
  connect(a, ID_B, { lk: true });
  await a.m._lkReemitIdle(ID_B);
  assert.equal((await newEntries(a, b)).length, 2);
});

test("LOW 2: a deliberate '' clear made while the peer was not capable reaches it on the transition (LWW applies it)", async () => {
  const { a, b } = await setup();
  await newEntries(a, b);
  const ours = sentinel();
  await putSetting(b, "tts_profiles", [prof("t1", { apiKey: ours })], 1);
  connect(a, ID_B, { lk: false });
  await saveSetting(a, "tts_profiles", "");
  assert.deepEqual(await newEntries(a, b), [], "skipped while not capable");
  connect(a, ID_B, { lk: true });
  await a.m._lkReemitIdle(ID_B);
  const es = await deliver(a, b);
  assert.deepEqual(es.map((e) => e.row.key), ["tts_profiles"]);
  assert.equal((await storedValue(b, "tts_profiles")).value, "", "the clear applied on the peer");
});

test("the re-emit does not clobber a NEWER peer edit (LWW, preserve mode)", async () => {
  const { a, b } = await setup();
  await newEntries(a, b);
  await newEntries(b, a);
  connect(a, ID_B, { lk: false });
  await saveSetting(a, "ai_profiles", [prof("x", { name: "from-a" })]);
  // B edits later (a higher lamport) and A never saw it.
  await putSetting(b, "ai_profiles", [prof("x", { name: "from-b" })]);
  b.m._advanceCounter && await b.m._advanceCounter(1000);
  await b.m.emitChange("dashboard_settings", "update", { key: "ai_profiles", value: JSON.stringify([prof("x", { name: "from-b" })]), instance_id: null });
  const bTs = Number((await storedValue(b, "ai_profiles")).lamport_ts);
  connect(a, ID_B, { lk: true });
  await a.m._lkReemitIdle(ID_B);
  const es = await deliver(a, b);
  assert.equal(es.length, 1, "the re-emit was delivered");
  assert.ok(es[0].lamport_ts < bTs);
  assert.equal(JSON.parse((await storedValue(b, "ai_profiles")).value)[0].name, "from-b", "B's newer edit stands");
});

/* ------------------------------------------- real transports (from round 2) */

async function fleetPair() {
  const fleet = await makeFleet();
  fleet.identity.seed = randomBytes(32);
  return fleet;
}

test("tailnet: both sides record lk only after the proof; closing the link clears it", T, async () => {
  const fleet = await fleetPair();
  const { a, b } = fleet;
  const A = await startGateway(fleet, a, { pairBindingMode: "auto" });
  const B = await startGateway(fleet, b, { pairBindingMode: "auto" });
  try {
    await a.db.execute({ sql: "UPDATE crow_instances SET gateway_url = ? WHERE id = ?", args: [`http://127.0.0.1:${B.port}`, b.id] });
    await b.db.execute({ sql: "UPDATE crow_instances SET gateway_url = ? WHERE id = ?", args: [`http://127.0.0.1:${A.port}`, a.id] });
    await A.startClients();
    await B.startClients();
    assert.ok(await until(() => a.mgr.isPeerLkCapable(b.id) && b.mgr.isPeerLkCapable(a.id), 15_000), "capable both ways once linked");
    A.stopClients(); B.stopClients();
    await A.close(); await B.close();
    assert.ok(await until(() => !a.mgr.isPeerLkCapable(b.id) && !b.mgr.isPeerLkCapable(a.id), 10_000), "cleared when the link closes");
  } finally {
    try { await A.close(); } catch {}
    try { await B.close(); } catch {}
    await fleet.cleanup?.();
  }
});

test("tailnet: a hello claiming lk: 1 whose challenge proof FAILS records nothing", T, async () => {
  const fleet = await fleetPair();
  const { a, b, identity: fid } = fleet;
  const B = await startGateway(fleet, b, { pairBindingMode: "auto" });
  try {
    const ws = new WebSocket(`ws://127.0.0.1:${B.port}/api/instance-sync/stream`);
    const frames = [];
    ws.on("message", (d, bin) => { if (!bin) frames.push(JSON.parse(d.toString())); });
    const closed = new Promise((r) => ws.on("close", r));
    await new Promise((r, j) => { ws.once("open", r); ws.once("error", j); });
    const nonce = randomBytes(16).toString("hex");
    ws.send(JSON.stringify({ instance_id: a.id, nonce_hex: nonce, sig_hex: sign(`${a.id}:${nonce}`, fid.ed25519Priv), cr: 1, sa: 1, lk: 1 }));
    assert.ok(await until(() => frames.length >= 1, 5000), "the server answered the hello");
    assert.equal(frames[0].lk, 1, "B advertises lk unconditionally");
    ws.send(JSON.stringify({ cr_proof: "00".repeat(64) })); // not a valid proof
    await Promise.race([closed, new Promise((r) => setTimeout(r, 3000))]);
    assert.equal(b.mgr.isPeerLkCapable(a.id), false);
    assert.equal(b.mgr._peerProofs.has(a.id), false, "an unproven connection is never recorded");
    ws.terminate();
  } finally {
    await B.close();
    await fleet.cleanup?.();
  }
});

function hsNode(fid, side) {
  const pm = new PeerManager(fid, { env: {} });
  pm.p2pDisabled = true;
  pm.localInstanceId = side.id;
  wireContactBinding(pm, { db: side.db, localInstanceId: () => side.id });
  IC.wireInstanceSync(pm, { db: side.db, instanceSyncManager: side.mgr, pairKeyLookup: side.pairKeyLookup, mode: "auto" });
  return pm;
}

test("hyperswarm: lk rides the challenge, is recorded only after the sibling proof (before replicate), and clears on close", T, async () => {
  const fleet = await fleetPair();
  const { a, b, identity: fid } = fleet;
  const seenAtReplicate = [];
  const orig = b.mgr.replicate.bind(b.mgr);
  b.mgr.replicate = (id, conn, ...rest) => { seenAtReplicate.push(b.mgr.isPeerLkCapable(id)); return orig(id, conn, ...rest); };
  const pa = hsNode(fid, a), pb = hsNode(fid, b);
  const [s1, s2] = await socketPair();
  const x = new NoiseSecretStream(true, s1);
  const y = new NoiseSecretStream(false, s2);
  x.on("error", () => {}); y.on("error", () => {});
  const sent = [];
  const write = x.write.bind(x);
  x.write = (data, ...rest) => { try { for (const l of String(data).split("\n")) if (l.startsWith("{")) sent.push(JSON.parse(l)); } catch {} return write(data, ...rest); };
  try {
    pa._handleConnection(x, {});
    pb._handleConnection(y, {});
    assert.ok(await until(() => a.mgr.isPeerLkCapable(b.id) && b.mgr.isPeerLkCapable(a.id), 15_000), "capable both ways after admission");
    assert.equal(sent.find((f) => f.type === "challenge")?.lk, 1, "A's challenge offers lk");
    assert.ok(await until(() => seenAtReplicate.length > 0, 10_000), "B replicated");
    assert.deepEqual(seenAtReplicate.slice(0, 1), [true], "A was already capable when B's replicate began");
    x.destroy(); y.destroy();
    assert.ok(await until(() => !a.mgr.isPeerLkCapable(b.id) && !b.mgr.isPeerLkCapable(a.id), 10_000), "cleared on close");
  } finally {
    for (const s of [x, y, s1, s2]) { try { s.destroy(); } catch {} }
    try { pa.destroy?.(); pb.destroy?.(); } catch {}
    await fleet.cleanup?.();
  }
});

test("hyperswarm: a peer that claims our Crow ID and offers lk: 1 but FAILS the sibling proof is never recorded", T, async () => {
  const fleet = await fleetPair();
  const { a, identity: fid } = fleet;
  const pa = hsNode(fid, a);
  const other = await makeIdentity();
  const impostor = new PeerManager({ ...other, crowId: fid.crowId }, { env: {} });
  impostor.p2pDisabled = true;
  impostor.localInstanceId = fleet.b.id;
  impostor.instanceSyncEnabled = true; // so its challenge carries lk: 1
  const [s1, s2] = await socketPair();
  const x = new NoiseSecretStream(true, s1);
  const y = new NoiseSecretStream(false, s2);
  x.on("error", () => {}); y.on("error", () => {});
  const sentByImpostor = [];
  const write = y.write.bind(y);
  y.write = (data, ...rest) => { try { for (const l of String(data).split("\n")) if (l.startsWith("{")) sentByImpostor.push(JSON.parse(l)); } catch {} return write(data, ...rest); };
  let closed = false;
  x.once("close", () => { closed = true; });
  try {
    pa._handleConnection(x, {});
    impostor._handleConnection(y, {});
    assert.ok(await until(() => closed, 10_000), "A refuses and closes the connection");
    assert.equal(sentByImpostor.find((f) => f.type === "challenge")?.lk, 1, "the impostor DID claim lk");
    assert.equal(a.mgr.isPeerLkCapable(fleet.b.id), false);
    assert.equal(a.mgr._peerProofs.size, 0, "nothing recorded for an unproven connection");
  } finally {
    for (const s of [x, y, s1, s2]) { try { s.destroy(); } catch {} }
    try { pa.destroy?.(); impostor.destroy?.(); } catch {}
    await fleet.cleanup?.();
  }
});
