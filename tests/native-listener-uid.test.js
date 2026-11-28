/**
 * The listener rule for a native model that runs in its own DynamicUser unit
 * (CROW_NATIVE_RUNTIME_UNIT=1). The kernel admits a socket into a SO_REUSEPORT
 * group only with the same effective uid as the group's first socket, and each
 * unit has a transient uid of its own, so no gateway-uid process (a bot) and no
 * other unit can join the model's port. The rule: on a port a live native UNIT
 * handle serves, every listening/accepted socket must be owned by THAT handle's
 * exact uid and be the unit's (MainPID's uid + cgroup), and a gateway-uid socket
 * there is refused; a tombstone refuses everything. With the flag unset nothing
 * changes — except C2, always on: a dynamic-range uid nobody accounts for is
 * refused.
 *
 * Fake /proc only (the H1 seams: procRoot, procNetTcp, uid, selfPid, nativeHandles).
 */
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import * as nodeFs from "node:fs";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { isKnownLocalModelTarget, resetLocalModelVouchCache, verifyAcceptedConnection } from "../servers/gateway/models/local-model-servers.js";

const GW_UID = 1000;
/** A DynamicUser uid (systemd's dynamic range, 61184-65519): each unit gets its own. */
const NATIVE_UID = 61234;
const OTHER_UNIT_UID = 61300;
/** A static, non-dynamic uid of another service. */
const STATIC_OTHER_UID = 997;
const PORT = 18100;
const MAIN_PID = 400;
const UNIT_CGROUP = `0::/system.slice/system-crow\\x2dnative.slice/crow-native@${PORT}.service\n`;
const TCP_HEADER = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode";
const v4Hex = (dotted) => dotted.split(".").reverse().map((n) => Number(n).toString(16).padStart(2, "0")).join("").toUpperCase();
function procRow({ port = PORT, state = "0A", uid, inode, remotePort = 0 }) {
  const p = Number(port).toString(16).toUpperCase().padStart(4, "0");
  const rp = Number(remotePort).toString(16).toUpperCase().padStart(4, "0");
  const remote = remotePort ? v4Hex("127.0.0.1") : "00000000";
  return `   0: ${v4Hex("127.0.0.1")}:${p} ${remote}:${rp} ${state} 00000000:00000000 00:00000000 00000000 ${String(uid).padStart(5)}        0 ${inode} 1 0000000000000000 100 0 0 10 0`;
}

const ROOT = mkdtempSync(join(tmpdir(), "crow-native-listener-"));
const unreadable = [];
after(() => {
  for (const dir of unreadable) { try { chmodSync(dir, 0o700); } catch { /* already gone */ } }
  rmSync(ROOT, { recursive: true, force: true });
});
let seq = 0;

beforeEach(() => resetLocalModelVouchCache());

/** A fake /proc: pids with fd tables, cgroups and an owner uid (via the fs seam). */
function fakeProc(procs) {
  const root = join(ROOT, `proc-${++seq}`);
  mkdirSync(join(root, "net"), { recursive: true });
  const owners = new Map();
  for (const p of procs) {
    const dir = join(root, String(p.pid));
    mkdirSync(join(dir, "fd"), { recursive: true });
    for (const inode of p.inodes || []) symlinkSync(`socket:[${inode}]`, join(dir, "fd", `${inode}.sock`));
    if (p.cgroup) writeFileSync(join(dir, "cgroup"), p.cgroup);
    if (p.fdUnreadable) { chmodSync(join(dir, "fd"), 0o000); unreadable.push(join(dir, "fd")); }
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

function home() {
  const h = join(ROOT, `home-${++seq}`);
  mkdirSync(join(h, "models"), { recursive: true });
  // The reservation that vouches the port (the gateway's pid owns it).
  writeFileSync(join(h, "models", "state.json"), JSON.stringify({ reservations: { "qwen3.5-4b": { port: PORT, owner: { crowHome: h, pid: 77 } } } }));
  return h;
}

const unitHandle = { pid: MAIN_PID, port: PORT, uid: NATIVE_UID, unit: `crow-native@${PORT}.service`, host: "127.0.0.1" };

function deps({ rows, procs, flag = true, handles = [unitHandle] }) {
  const proc = fakeProc(procs);
  return {
    crowHome: home(),
    procRoot: proc.root,
    fs: proc.fs,
    procNetTcp: `${TCP_HEADER}\n${rows.join("\n")}\n`,
    procNetTcp6: `${TCP_HEADER}\n`,
    uid: GW_UID,
    selfPid: -1,
    nativeHandles: handles,
    nativeRuntimeUnit: flag,
    isProcessAlive: (pid) => pid === 77 || pid === MAIN_PID,
    dockerEntries: [],
  };
}

const URL = `http://127.0.0.1:${PORT}/v1`;
const OK = { local: true, reason: "vouched", address: "127.0.0.1" };
const REFUSED = { local: false, reason: "listener-not-trusted", address: "127.0.0.1" };

// ---------------------------------------------------------------------------
// the LISTEN half
// ---------------------------------------------------------------------------

test("flag set: the native uid's listener, held by the unit's MainPID, is accepted", async () => {
  const d = deps({ rows: [procRow({ uid: NATIVE_UID, inode: 21 })], procs: [{ pid: MAIN_PID, uid: NATIVE_UID, inodes: [21], cgroup: UNIT_CGROUP }] });
  assert.deepEqual(await isKnownLocalModelTarget(URL, d), OK);
});

test("flag set: the MainPID's fd table is not readable (another uid, the real case) -> uid + unit cgroup decide", async (t) => {
  if (typeof process.getuid === "function" && process.getuid() === 0) return t.skip("root reads any fd table");
  const d = deps({ rows: [procRow({ uid: NATIVE_UID, inode: 21 })], procs: [{ pid: MAIN_PID, uid: NATIVE_UID, inodes: [21], cgroup: UNIT_CGROUP, fdUnreadable: true }] });
  assert.deepEqual(await isKnownLocalModelTarget(URL, d), OK);
  const wrongCgroup = deps({ rows: [procRow({ uid: NATIVE_UID, inode: 21 })], procs: [{ pid: MAIN_PID, uid: NATIVE_UID, inodes: [21], cgroup: "0::/system.slice/crow-native@18101.service\n", fdUnreadable: true }] });
  assert.deepEqual(await isKnownLocalModelTarget(URL, wrongCgroup), REFUSED);
});

test("flag set: a listener owned by the GATEWAY's uid on that port is refused (beside the model's, or alone)", async () => {
  const beside = deps({
    rows: [procRow({ uid: NATIVE_UID, inode: 21 }), procRow({ uid: GW_UID, inode: 22 })],
    procs: [{ pid: MAIN_PID, uid: NATIVE_UID, inodes: [21], cgroup: UNIT_CGROUP }, { pid: 500, uid: GW_UID, inodes: [22] }],
  });
  assert.deepEqual(await isKnownLocalModelTarget(URL, beside), REFUSED);
  // Even a gateway-uid socket held by the handle's own pid, or by this very process.
  const alone = deps({ rows: [procRow({ uid: GW_UID, inode: 23 })], procs: [{ pid: MAIN_PID, uid: GW_UID, inodes: [23], cgroup: UNIT_CGROUP }] });
  assert.deepEqual(await isKnownLocalModelTarget(URL, alone), REFUSED);
  const self = deps({ rows: [procRow({ uid: GW_UID, inode: 24 })], procs: [{ pid: 600, uid: GW_UID, inodes: [24] }] });
  assert.deepEqual(await isKnownLocalModelTarget(URL, { ...self, selfPid: 600 }), REFUSED);
});

test("flag set: a native-uid listener held by a pid that is NOT the MainPID is refused", async () => {
  const d = deps({
    rows: [procRow({ uid: NATIVE_UID, inode: 31 })],
    procs: [{ pid: MAIN_PID, uid: NATIVE_UID, inodes: [], cgroup: UNIT_CGROUP }, { pid: 401, uid: NATIVE_UID, inodes: [31], cgroup: UNIT_CGROUP }],
  });
  assert.deepEqual(await isKnownLocalModelTarget(URL, d), REFUSED);
});

test("flag set: a MainPID that runs as another uid, or a listener of a third uid (root), is refused", async () => {
  const wrongOwner = deps({ rows: [procRow({ uid: NATIVE_UID, inode: 21 })], procs: [{ pid: MAIN_PID, uid: GW_UID, inodes: [21], cgroup: UNIT_CGROUP }] });
  assert.deepEqual(await isKnownLocalModelTarget(URL, wrongOwner), REFUSED);
  const root = deps({ rows: [procRow({ uid: 0, inode: 21 })], procs: [{ pid: MAIN_PID, uid: NATIVE_UID, inodes: [21], cgroup: UNIT_CGROUP }] });
  assert.deepEqual(await isKnownLocalModelTarget(URL, root), REFUSED);
});

test("flag UNSET: unchanged — a static other uid's listener is trusted, and a same-uid listener held by the handle's pid is trusted", async () => {
  const other = deps({ flag: false, rows: [procRow({ uid: STATIC_OTHER_UID, inode: 21 })], procs: [{ pid: 999, uid: STATIC_OTHER_UID, inodes: [21] }] });
  assert.deepEqual(await isKnownLocalModelTarget(URL, other), OK);
  const root = deps({ flag: false, rows: [procRow({ uid: 0, inode: 21 })], procs: [] });
  assert.deepEqual(await isKnownLocalModelTarget(URL, root), OK, "docker-proxy (root) unchanged");
  const sameUid = deps({ flag: false, handles: [{ pid: MAIN_PID, port: PORT }], rows: [procRow({ uid: GW_UID, inode: 22 })], procs: [{ pid: MAIN_PID, uid: GW_UID, inodes: [22] }] });
  assert.deepEqual(await isKnownLocalModelTarget(URL, sameUid), OK);
  const stranger = deps({ flag: false, handles: [{ pid: MAIN_PID, port: PORT }], rows: [procRow({ uid: GW_UID, inode: 22 })], procs: [{ pid: 401, uid: GW_UID, inodes: [22] }] });
  assert.deepEqual(await isKnownLocalModelTarget(URL, stranger), REFUSED);
});

// ---------------------------------------------------------------------------
// the ACCEPTED CONNECTION half (H1)
// ---------------------------------------------------------------------------

const CLIENT_PORT = 51000;
const conn = (uid, inode, state = "01") => procRow({ uid, inode, state, remotePort: CLIENT_PORT });
const verify = (d) => verifyAcceptedConnection({ address: "127.0.0.1", port: PORT, clientAddress: "127.0.0.1", clientPort: CLIENT_PORT, deps: d, timeoutMs: 100, pollMs: 5 });
const TRUSTED = { trusted: true, reason: "vouched" };
const NOT_TRUSTED = { trusted: false, reason: "connection-not-trusted" };

test("H1, flag set: the accepted socket must be the native uid's, held by MainPID", async () => {
  assert.deepEqual(await verify(deps({ rows: [conn(NATIVE_UID, 41)], procs: [{ pid: MAIN_PID, uid: NATIVE_UID, inodes: [41], cgroup: UNIT_CGROUP }] })), TRUSTED);
  // The gateway's uid accepted it (a bot in the reuseport group): refused.
  assert.deepEqual(await verify(deps({ rows: [conn(GW_UID, 42)], procs: [{ pid: 500, uid: GW_UID, inodes: [42] }] })), NOT_TRUSTED);
  // The native uid, but not the MainPID: refused.
  assert.deepEqual(await verify(deps({ rows: [conn(NATIVE_UID, 43)], procs: [{ pid: MAIN_PID, uid: NATIVE_UID, inodes: [], cgroup: UNIT_CGROUP }, { pid: 402, uid: NATIVE_UID, inodes: [43] }] })), NOT_TRUSTED);
  // Root (no longer "another uid, fine" on a unit's port): refused.
  assert.deepEqual(await verify(deps({ rows: [conn(0, 44)], procs: [{ pid: MAIN_PID, uid: NATIVE_UID, inodes: [44], cgroup: UNIT_CGROUP }] })), NOT_TRUSTED);
  // The native uid half-closing: refused, not skipped.
  assert.deepEqual(await verify(deps({ rows: [conn(NATIVE_UID, 41, "05")], procs: [{ pid: MAIN_PID, uid: NATIVE_UID, inodes: [41], cgroup: UNIT_CGROUP }] })), NOT_TRUSTED);
});

test("H1, flag UNSET: unchanged — a static other uid's accepted socket is trusted, a same-uid one needs the handle's pid", async () => {
  assert.deepEqual(await verify(deps({ flag: false, rows: [conn(STATIC_OTHER_UID, 41)], procs: [] })), TRUSTED);
  assert.deepEqual(await verify(deps({ flag: false, rows: [conn(0, 41)], procs: [] })), TRUSTED);
  assert.deepEqual(await verify(deps({ flag: false, handles: [{ pid: MAIN_PID, port: PORT }], rows: [conn(GW_UID, 42)], procs: [{ pid: MAIN_PID, uid: GW_UID, inodes: [42] }] })), TRUSTED);
  assert.deepEqual(await verify(deps({ flag: false, handles: [{ pid: MAIN_PID, port: PORT }], rows: [conn(GW_UID, 42)], procs: [{ pid: 403, uid: GW_UID, inodes: [42] }] })), NOT_TRUSTED);
});

// ---------------------------------------------------------------------------
// C2: a uid in systemd's DYNAMIC range is never "another service, fine"
// ---------------------------------------------------------------------------

test("C2, flag UNSET (the rule installed, the flag off): a dynamic-range listener is refused, in both halves", async () => {
  for (const uid of [61184, NATIVE_UID, 65519]) {
    const listen = deps({ flag: false, handles: [], rows: [procRow({ uid, inode: 21 })], procs: [{ pid: MAIN_PID, uid, inodes: [21], cgroup: UNIT_CGROUP }] });
    assert.deepEqual(await isKnownLocalModelTarget(URL, listen), REFUSED, `listen uid ${uid}`);
    assert.deepEqual(await verify(deps({ flag: false, handles: [], rows: [conn(uid, 41)], procs: [] })), NOT_TRUSTED, `accepted uid ${uid}`);
  }
  // Even a handle that CARRIES that uid does not count while the flag is off.
  assert.deepEqual(await isKnownLocalModelTarget(URL, deps({ flag: false, rows: [procRow({ uid: NATIVE_UID, inode: 21 })], procs: [{ pid: MAIN_PID, uid: NATIVE_UID, inodes: [21], cgroup: UNIT_CGROUP }] })), REFUSED);
  // Just outside the range: the old rule.
  for (const uid of [61183, 65520]) {
    assert.deepEqual(await isKnownLocalModelTarget(URL, deps({ flag: false, handles: [], rows: [procRow({ uid, inode: 21 })], procs: [] })), OK, `uid ${uid}`);
  }
});

test("C2, flag set: a dynamic uid with no live unit handle for THAT port is refused; another unit's uid is refused", async () => {
  const none = deps({ handles: [], rows: [procRow({ uid: NATIVE_UID, inode: 21 })], procs: [{ pid: MAIN_PID, uid: NATIVE_UID, inodes: [21], cgroup: UNIT_CGROUP }] });
  assert.deepEqual(await isKnownLocalModelTarget(URL, none), REFUSED);
  const otherPort = deps({ handles: [{ ...unitHandle, port: PORT + 1 }], rows: [procRow({ uid: NATIVE_UID, inode: 21 })], procs: [{ pid: MAIN_PID, uid: NATIVE_UID, inodes: [21], cgroup: UNIT_CGROUP }] });
  assert.deepEqual(await isKnownLocalModelTarget(URL, otherPort), REFUSED);
  // I1: units no longer share a uid, so another unit's socket on this port is a different uid.
  const otherUnit = deps({ rows: [procRow({ uid: OTHER_UNIT_UID, inode: 21 })], procs: [{ pid: MAIN_PID, uid: NATIVE_UID, inodes: [], cgroup: UNIT_CGROUP }] });
  assert.deepEqual(await isKnownLocalModelTarget(URL, otherUnit), REFUSED);
  assert.deepEqual(await verify(deps({ rows: [conn(OTHER_UNIT_UID, 41)], procs: [{ pid: MAIN_PID, uid: NATIVE_UID, inodes: [], cgroup: UNIT_CGROUP }] })), NOT_TRUSTED);
});

// ---------------------------------------------------------------------------
// I4: a TOMBSTONE (stop failed, MainPID not yet 0) refuses, never trusts
// ---------------------------------------------------------------------------

test("I4: a tombstone handle is never trusted, but still refuses a gateway-uid squatter and its own old uid", async () => {
  const tomb = { ...unitHandle, live: false, tombstone: true };
  const own = deps({ handles: [tomb], rows: [procRow({ uid: NATIVE_UID, inode: 21 })], procs: [{ pid: MAIN_PID, uid: NATIVE_UID, inodes: [21], cgroup: UNIT_CGROUP }] });
  assert.deepEqual(await isKnownLocalModelTarget(URL, own), REFUSED, "the tombstoned unit's own listener is not trusted for new traffic");
  const squat = deps({ handles: [tomb], rows: [procRow({ uid: GW_UID, inode: 22 })], procs: [{ pid: MAIN_PID, uid: GW_UID, inodes: [22] }] });
  assert.deepEqual(await isKnownLocalModelTarget(URL, squat), REFUSED, "a gateway-uid listener on a tombstoned port is refused");
  assert.deepEqual(await verify(deps({ handles: [tomb], rows: [conn(NATIVE_UID, 41)], procs: [{ pid: MAIN_PID, uid: NATIVE_UID, inodes: [41], cgroup: UNIT_CGROUP }] })), NOT_TRUSTED);
  assert.deepEqual(await verify(deps({ handles: [tomb], rows: [conn(GW_UID, 42)], procs: [{ pid: MAIN_PID, uid: GW_UID, inodes: [42] }] })), NOT_TRUSTED);
});
