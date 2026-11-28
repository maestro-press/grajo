/**
 * The native runtime under its own transient user (flag CROW_NATIVE_RUNTIME_UNIT=1).
 *
 * With the flag set, `startModel` no longer spawns llama-server itself: it writes
 * `<CROW_HOME>/native-units/<port>.args` (the unit's LoadCredential), asks systemd
 * (through polkit) to RESTART `crow-native@<port>.service` (an orphan is never
 * adopted), reads the unit's MainPID, and then VERIFIES what runs there before it
 * hands out a handle:
 *   - /proc/<MainPID>/status: one uid (real = effective = saved = fs) inside
 *     systemd's dynamic-user range — DynamicUser=yes gives each unit its own;
 *   - /proc/<MainPID>/cgroup: the unit's own cgroup;
 *   - /proc/<MainPID>/cmdline: exactly the argv it planned (any LLAMA_ARG_* or
 *     other surprise would show here) — otherwise the unit is stopped.
 * Every host call goes through the injected `execFile` and `procRoot` seams.
 */
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { startModel, getStatusSnapshot } from "../servers/gateway/models/runtime.js";
import {
  DYNAMIC_UID_MAX,
  DYNAMIC_UID_MIN,
  NATIVE_RUNTIME_UNIT_ENV,
  isDynamicUid,
  nativeRuntimeUnit,
  nativeUnitArgsPath,
  nativeUnitName,
  parseMainPid,
  parseProcStatusUid,
  planNativeUnit,
  stopAllNativeUnits,
  systemctlRestartArgs,
  systemctlShowMainPidArgs,
  systemctlStopArgs,
  translateLaunchArgs,
} from "../servers/gateway/models/native-unit.js";

const ROOT = mkdtempSync(join(tmpdir(), "crow-native-unit-"));
after(() => rmSync(ROOT, { recursive: true, force: true }));
let seq = 0;
const freshHome = () => { const h = join(ROOT, `home-${++seq}`, ".crow"); mkdirSync(h, { recursive: true }); return h; };
const freshProc = () => { const p = join(ROOT, `proc-${++seq}`); mkdirSync(p, { recursive: true }); return p; };

const GW_UID = typeof process.getuid === "function" ? process.getuid() : 1000;
const UNIT_UID = 61234;

beforeEach(() => { delete process.env[NATIVE_RUNTIME_UNIT_ENV]; });

/** Write /proc/<pid>/{status,cgroup,cmdline} the way the kernel shows them. */
function writeProc(procRoot, pid, { uid = UNIT_UID, uids = null, port = 18100, cgroup = null, argv = [] } = {}) {
  const dir = join(procRoot, String(pid));
  mkdirSync(dir, { recursive: true });
  const u = uids || [uid, uid, uid, uid];
  writeFileSync(join(dir, "status"), `Name:\tllama-server\nUmask:\t0077\nState:\tS (sleeping)\nPid:\t${pid}\nUid:\t${u.join("\t")}\nGid:\t${u.join("\t")}\n`);
  writeFileSync(join(dir, "cgroup"), cgroup ?? `0::/system.slice/system-crow\\x2dnative.slice/crow-native@${port}.service\n`);
  writeFileSync(join(dir, "cmdline"), argv.length ? argv.join("\0") + "\0" : "");
}

/** What native-launch.sh would exec for the args file the gateway wrote (top-level binary shape). */
function wrapperArgvFor(home, port) {
  const kv = Object.fromEntries(readFileSync(nativeUnitArgsPath(home, port), "utf8").split("\n").filter(Boolean).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
  const bin = kv.CROW_NATIVE_BIN_SHAPE === "build" ? "build/bin/llama-server"
    : kv.CROW_NATIVE_BIN_SHAPE === "nested" ? `llama-${kv.CROW_NATIVE_RELEASE}/llama-server` : "llama-server";
  const argv = [`/run/crow-native/runtimes/${kv.CROW_NATIVE_RELEASE}/${bin}`, "--host", "127.0.0.1", "--port", kv.CROW_NATIVE_PORT, "--model", `/run/crow-native/blobs/${kv.CROW_NATIVE_MODEL}`];
  if (kv.CROW_NATIVE_MMPROJ) argv.push("--mmproj", `/run/crow-native/blobs/${kv.CROW_NATIVE_MMPROJ}`);
  for (const item of (kv.CROW_NATIVE_ARGS || "").split(" ").filter(Boolean)) {
    const at = item.indexOf("=");
    if (at > 0) argv.push(item.slice(0, at), item.slice(at + 1)); else argv.push(item);
  }
  return argv;
}

/**
 * A fake execFile for systemctl. On restart it "starts" the unit: MainPID becomes
 * `mainPid`, and /proc/<pid> is written with what the wrapper would exec for the
 * args file on disk (or `cmdline`).
 */
function fakeSystemd({ procRoot, home = null, mainPid = 4242, restartFails = false, stopFails = false, uid = UNIT_UID, uids = null, cgroup = null, cmdline = null, showPids = null } = {}) {
  const calls = [];
  const state = { pid: 0, nextPid: mainPid, stopFails, shows: 0 };
  const fn = async (cmd, args) => {
    calls.push([cmd, ...args]);
    if (cmd !== "systemctl") throw new Error(`unexpected exec ${cmd}`);
    const unit = args.at(-1);
    const port = Number(/@(\d+)\./.exec(unit)[1]);
    if (args.includes("restart") || args.includes("start")) {
      if (restartFails) throw Object.assign(new Error("Failed to restart: Access denied"), { stderr: "Failed to restart crow-native@18100.service: Access denied\n" });
      state.pid = typeof state.nextPid === "function" ? state.nextPid() : state.nextPid;
      if (state.pid) writeProc(procRoot, state.pid, { uid, uids, port, cgroup, argv: cmdline || (home ? wrapperArgvFor(home, port) : []) });
      return { stdout: "", stderr: "" };
    }
    if (args.includes("show")) {
      // `showPids`: what each successive show answers (a pid that changes between checks).
      const scripted = showPids && state.shows < showPids.length ? showPids[state.shows] : null;
      state.shows++;
      return { stdout: `${scripted ?? state.pid}\n`, stderr: "" };
    }
    if (args.includes("stop")) {
      if (state.stopFails) throw new Error("Failed to stop: Access denied");
      state.pid = 0;
      return { stdout: "", stderr: "" };
    }
    throw new Error(`unexpected systemctl ${args.join(" ")}`);
  };
  return { fn, calls, state };
}

function paths(home) {
  return {
    binPath: join(home, "data", "runtimes", "llamacpp", "b10068", "llama-server"),
    ggufPath: join(home, "data", "models", "blobs", "qwen3.5-4b-Q4_K_M.gguf"),
  };
}

const noTimers = { setTimeoutFn: () => 0, clearTimeoutFn: () => {}, sleepFn: async () => {} };
const spawnMustNotRun = () => { throw new Error("in-process spawn must never run with the flag set"); };

/** startModel with the flag on, a fresh home and /proc, and a systemd that runs the PLANNED argv. */
function setup(over = {}) {
  const home = freshHome();
  const procRoot = freshProc();
  const { binPath, ggufPath } = paths(home);
  const base = { binPath, ggufPath, alias: "qwen3.5-4b", port: 18100, crowHome: home, procRoot, nativeUnit: true, spawn: spawnMustNotRun, gatewayUid: GW_UID, ...noTimers, ...over.start };
  const sd = fakeSystemd({ procRoot, home, ...over.systemd });
  return { home, procRoot, sd, opts: { ...base, execFile: sd.fn } };
}

test("flag read: CROW_NATIVE_RUNTIME_UNIT=1 is on; unset, empty, 0 or anything else is off", () => {
  assert.equal(nativeRuntimeUnit({}), false);
  assert.equal(nativeRuntimeUnit({ CROW_NATIVE_RUNTIME_UNIT: "" }), false);
  assert.equal(nativeRuntimeUnit({ CROW_NATIVE_RUNTIME_UNIT: "0" }), false);
  assert.equal(nativeRuntimeUnit({ CROW_NATIVE_RUNTIME_UNIT: "yes please" }), false);
  assert.equal(nativeRuntimeUnit({ CROW_NATIVE_RUNTIME_UNIT: "1" }), true);
  assert.equal(nativeRuntimeUnit({ CROW_NATIVE_RUNTIME_UNIT: " 1 " }), true);
});

test("the systemd dynamic-user range is systemd's build default, as named constants", () => {
  assert.equal(DYNAMIC_UID_MIN, 61184);
  assert.equal(DYNAMIC_UID_MAX, 65519);
  for (const u of [61184, 61234, 65519]) assert.equal(isDynamicUid(u), true, String(u));
  for (const u of [0, 1000, 61183, 65520, 65534, -1, null, "61234", 61234.5]) assert.equal(isDynamicUid(u), false, String(u));
});

test("I3: the unit name takes the native pool 18100-18199 only", () => {
  assert.equal(nativeUnitName(18100), "crow-native@18100.service");
  assert.equal(nativeUnitName(18199), "crow-native@18199.service");
  for (const bad of [0, 80, 1024, 8080, 18099, 18200, 65535, 18100.5, "18100", "018100", -1]) assert.throws(() => nativeUnitName(bad), /port/i, String(bad));
});

test("the systemctl argv for restart (the launch), stop and show", () => {
  assert.deepEqual(systemctlRestartArgs("crow-native@18100.service"), ["--no-ask-password", "restart", "crow-native@18100.service"]);
  assert.deepEqual(systemctlStopArgs("crow-native@18100.service"), ["--no-ask-password", "stop", "crow-native@18100.service"]);
  assert.deepEqual(systemctlShowMainPidArgs("crow-native@18100.service"), ["show", "-p", "MainPID", "--value", "crow-native@18100.service"]);
});

test("MainPID parsing: a positive pid, else an error (0 and empty included)", () => {
  assert.equal(parseMainPid("4242\n"), 4242);
  assert.equal(parseMainPid("  77 "), 77);
  for (const bad of ["0\n", "", "\n", "abc", "-5", "12 13", "1"]) assert.throws(() => parseMainPid(bad), /MainPID/, JSON.stringify(bad));
});

test("/proc/<pid>/status Uid: one uid for all four fields, else null", () => {
  assert.equal(parseProcStatusUid("Name:\tx\nUid:\t61234\t61234\t61234\t61234\nGid:\t1\t1\t1\t1\n"), 61234);
  assert.equal(parseProcStatusUid("Uid:\t61234\t0\t61234\t61234\n"), null, "a setuid shape is not one uid");
  assert.equal(parseProcStatusUid("Name:\tx\n"), null);
  assert.equal(parseProcStatusUid(""), null);
});

test("M1: a value starting with - is refused, except a number for a numeric flag", () => {
  assert.deepEqual(translateLaunchArgs(["--presence-penalty", "-0.5", "--reasoning-budget", "-1", "-c", "4096"]),
    ["--presence-penalty=-0.5", "--reasoning-budget=-1", "--ctx-size=4096"]);
  for (const argv of [["--alias", "-x"], ["--alias", "--host"], ["--pooling", "-"], ["--ctx-size", "-x"], ["--temp", "-1.2.3"], ["--ctx-size", "--1"], ["--temp", "-.5"]]) {
    assert.throws(() => translateLaunchArgs(argv), (e) => e.code === "NATIVE_UNIT_REFUSED", argv.join(" "));
  }
});

test("start: the args file path, modes and exact contents; restart, show, verification, and the handle", async () => {
  const { home, procRoot, sd, opts } = setup();
  const handle = await startModel({
    ...opts,
    launch: { ctx: 32768, ngl: 999, flash_attn: "on", jinja: true, extra_args: ["--reasoning-budget", "0"] },
    extraArgs: ["--mmproj", join(home, "data", "models", "blobs", "mmproj-F16.gguf"), "--embedding"],
  });
  const argsPath = nativeUnitArgsPath(home, 18100);
  assert.equal(argsPath, join(home, "native-units", "18100.args"));
  assert.equal(statSync(join(home, "native-units")).mode & 0o777, 0o700);
  assert.equal(statSync(argsPath).mode & 0o777, 0o600);
  assert.equal(readFileSync(argsPath, "utf8"), [
    "CROW_NATIVE_RELEASE=b10068",
    "CROW_NATIVE_BIN_SHAPE=top",
    "CROW_NATIVE_MODEL=qwen3.5-4b-Q4_K_M.gguf",
    "CROW_NATIVE_MMPROJ=mmproj-F16.gguf",
    "CROW_NATIVE_PORT=18100",
    "CROW_NATIVE_ARGS=--alias=qwen3.5-4b --ctx-size=32768 --n-gpu-layers=999 --flash-attn=on --jinja --reasoning-budget=0 --embedding",
    "",
  ].join("\n"));
  assert.deepEqual(readdirSync(join(home, "native-units")), ["18100.args"], "no temp file left behind");
  // I4: the launch is a RESTART (an orphan from a crashed gateway is replaced, never adopted); no `id`.
  // ... and MainPID is read again AFTER the cmdline matched (the re-check).
  assert.deepEqual(sd.calls, [
    ["systemctl", "--no-ask-password", "restart", "crow-native@18100.service"],
    ["systemctl", "show", "-p", "MainPID", "--value", "crow-native@18100.service"],
    ["systemctl", "show", "-p", "MainPID", "--value", "crow-native@18100.service"],
  ]);
  assert.equal(handle.live, true);
  assert.equal(handle.pid, 4242);
  assert.equal(handle.port, 18100);
  assert.equal(handle.uid, UNIT_UID, "the uid comes from /proc/<MainPID>/status");
  assert.equal(handle.unit, "crow-native@18100.service");
  assert.deepEqual(readFileSync(join(procRoot, "4242", "cmdline"), "utf8").split("\0").slice(0, -1), handle.argv);
  assert.deepEqual(handle.argv.slice(0, 7), ["/run/crow-native/runtimes/b10068/llama-server", "--host", "127.0.0.1", "--port", "18100", "--model", "/run/crow-native/blobs/qwen3.5-4b-Q4_K_M.gguf"]);
  const s = handle.status();
  assert.equal(s.pid, 4242);
  assert.equal(s.uid, UNIT_UID);
  assert.equal(s.state, "running");
  assert.ok(getStatusSnapshot().some((x) => x.pid === 4242 && x.uid === UNIT_UID && x.port === 18100), "registered for the panel and the listener rule");

  await handle.stop();
  assert.deepEqual(sd.calls.at(-1), ["systemctl", "--no-ask-password", "stop", "crow-native@18100.service"]);
  assert.equal(handle.live, false);
  assert.equal(handle.status().state, "stopped");
  assert.ok(!getStatusSnapshot().some((x) => x.pid === 4242), "deregistered on stop");
  // M2: the args file goes with the unit.
  assert.equal(existsSync(argsPath), false);
});

test("C1: a MainPID whose cmdline is not the planned argv (a LLAMA_ARG_* / extra flag) -> refused, unit stopped, args removed", async () => {
  const { home, sd, opts } = setup({ systemd: { cmdline: ["/run/crow-native/runtimes/b10068/llama-server", "--host", "0.0.0.0"] } });
  await assert.rejects(startModel({ ...opts, cmdlineTimeoutMs: 0 }), (err) => err.code === "NATIVE_UNIT_CMDLINE_MISMATCH");
  assert.deepEqual(sd.calls.at(-1), ["systemctl", "--no-ask-password", "stop", "crow-native@18100.service"]);
  assert.equal(existsSync(nativeUnitArgsPath(home, 18100)), false);
});

test("C1: the cmdline is polled while the wrapper is still exec'ing (sh, then env), then must match", async () => {
  const home = freshHome();
  const procRoot = freshProc();
  const { binPath, ggufPath } = paths(home);
  const base = { binPath, ggufPath, alias: "a", port: 18100, crowHome: home, procRoot, nativeUnit: true, spawn: spawnMustNotRun, gatewayUid: GW_UID, ...noTimers };
  const planned = planNativeUnit(base).argv;
  const sd = fakeSystemd({ procRoot, cmdline: ["/bin/sh", "/usr/local/lib/crow/native-launch.sh", "18100"] });
  let looks = 0;
  const sleepFn = async () => {
    looks++;
    if (looks === 1) writeProc(procRoot, 4242, { argv: ["/usr/bin/env", "-i", "PATH=/usr/bin:/bin", ...planned] });
    if (looks === 2) writeProc(procRoot, 4242, { argv: planned });
  };
  const h = await startModel({ ...base, execFile: sd.fn, sleepFn, cmdlineTimeoutMs: 5_000 });
  assert.equal(h.live, true);
  assert.ok(looks >= 2);
  await h.stop();
});

test("I1: the MainPID's uid must be ONE uid in the dynamic range, and the process in the unit's cgroup", async () => {
  for (const [label, systemd] of [
    ["the gateway's uid", { uid: GW_UID }],
    ["root", { uid: 0 }],
    ["a static system uid", { uid: 997 }],
    ["mixed real/effective uids", { uids: [UNIT_UID, 0, UNIT_UID, UNIT_UID] }],
    ["another unit's cgroup", { cgroup: "0::/system.slice/system-crow\\x2dnative.slice/crow-native@18101.service\n" }],
    ["the gateway's cgroup", { cgroup: "0::/system.slice/crow-gateway.service\n" }],
  ]) {
    const { sd, opts } = setup({ systemd });
    await assert.rejects(startModel(opts), (err) => err.code === "NATIVE_UNIT_UNVERIFIED", label);
    assert.deepEqual(sd.calls.at(-1), ["systemctl", "--no-ask-password", "stop", "crow-native@18100.service"], `${label}: stopped`);
  }
});

test("systemctl restart fails -> refused (fail closed), never an in-process start", async () => {
  const { opts } = setup({ systemd: { restartFails: true } });
  await assert.rejects(startModel(opts), (err) => err.code === "NATIVE_UNIT_START_FAILED");
});

test("started but MainPID 0 -> refused, and the unit is stopped", async () => {
  const { sd, opts } = setup({ systemd: { mainPid: 0 } });
  await assert.rejects(startModel(opts), (err) => err.code === "NATIVE_UNIT_NO_PID");
  assert.deepEqual(sd.calls.at(-1), ["systemctl", "--no-ask-password", "stop", "crow-native@18100.service"]);
});

test("inputs the unit cannot express are refused before anything runs", async () => {
  const home = freshHome();
  const { binPath, ggufPath } = paths(home);
  const base = { binPath, ggufPath, alias: "a", port: 18100, crowHome: home };
  const cases = [
    ["an adopted model outside the blob dir", { ggufPath: "/mnt/models/x.gguf" }],
    ["a runtime override outside the runtimes dir", { binPath: "/opt/llama/llama-server" }],
    ["a binary of another name", { binPath: join(home, "data", "runtimes", "llamacpp", "b1", "other") }],
    ["a nested unknown layout", { binPath: join(home, "data", "runtimes", "llamacpp", "b1", "x", "llama-server") }],
    ["a model name with a space", { ggufPath: join(home, "data", "models", "blobs", "a b.gguf") }],
    ["another host", { host: "0.0.0.0" }],
    ["a port outside the native pool", { port: 8080 }],
    ["an alias with a /", { alias: "crow/x" }],
    ["an alias starting with -", { alias: "-x" }],
    ["an unknown extra arg", { launch: { extra_args: ["--rpc", "x:1"] } }],
    ["an extra arg value with a ;", { launch: { extra_args: ["--threads", "8;id"] } }],
    ["an mmproj outside the blob dir", { extraArgs: ["--mmproj", "/tmp/m.gguf"] }],
    ["a data dir other than <CROW_HOME>/data", { crowHome: "/elsewhere/.crow" }],
  ];
  for (const [label, change] of cases) {
    assert.throws(() => planNativeUnit({ ...base, ...change }), (err) => err.code === "NATIVE_UNIT_REFUSED", label);
    const sd = fakeSystemd({ procRoot: freshProc() });
    await assert.rejects(
      startModel({ ...base, ...change, nativeUnit: true, execFile: sd.fn, spawn: spawnMustNotRun, ...noTimers }),
      (err) => err.code === "NATIVE_UNIT_REFUSED",
      label,
    );
    assert.deepEqual(sd.calls, [], `${label}: no systemctl`);
  }
});

test("build/bin/llama-server (the other known release shape) is accepted, and planned at that shape", () => {
  const home = freshHome();
  const plan = planNativeUnit({
    binPath: join(home, "data", "runtimes", "llamacpp", "b9", "build", "bin", "llama-server"),
    ggufPath: join(home, "data", "models", "blobs", "m.gguf"), alias: "m", port: 18100, crowHome: home,
  });
  assert.equal(plan.release, "b9");
  assert.equal(plan.argv[0], "/run/crow-native/runtimes/b9/build/bin/llama-server");
  assert.match(plan.argsText, /^CROW_NATIVE_BIN_SHAPE=build$/m, "the plan tells the wrapper which shape it chose");
  const top = planNativeUnit({
    binPath: join(home, "data", "runtimes", "llamacpp", "b9", "llama-server"),
    ggufPath: join(home, "data", "models", "blobs", "m.gguf"), alias: "m", port: 18100, crowHome: home,
  });
  assert.match(top.argsText, /^CROW_NATIVE_BIN_SHAPE=top$/m);
  assert.equal(top.argv[0], "/run/crow-native/runtimes/b9/llama-server");
});

test("the real b10068 layout: <release>/llama-<release>/llama-server plans as `nested`; any other nesting is refused", () => {
  const home = freshHome();
  const rt = join(home, "data", "runtimes", "llamacpp");
  const plan = planNativeUnit({ binPath: join(rt, "b10068", "llama-b10068", "llama-server"), ggufPath: join(home, "data", "models", "blobs", "m.gguf"), alias: "m", port: 18100, crowHome: home });
  assert.equal(plan.binShape, "nested");
  assert.match(plan.argsText, /^CROW_NATIVE_BIN_SHAPE=nested$/m);
  assert.equal(plan.argv[0], "/run/crow-native/runtimes/b10068/llama-b10068/llama-server");
  for (const bad of [
    join(rt, "b10068", "llama-b9999", "llama-server"),
    join(rt, "b10068", "llama-b10068", "sub", "llama-server"),
    join(rt, "b10068", "b10068", "llama-server"),
    join(rt, "b10068", "llama-", "llama-server"),
    join(rt, "b10068", "llama-b10068", "build", "bin", "llama-server"),
  ]) {
    assert.throws(() => planNativeUnit({ binPath: bad, ggufPath: join(home, "data", "models", "blobs", "m.gguf"), alias: "m", port: 18100, crowHome: home }), (e) => e.code === "NATIVE_UNIT_REFUSED", bad);
  }
});

test("a nested (real b10068) start runs end to end: the wrapper's exec matches the plan", async () => {
  const { home, opts } = setup();
  const h = await startModel({ ...opts, binPath: join(home, "data", "runtimes", "llamacpp", "b10068", "llama-b10068", "llama-server") });
  assert.equal(h.argv[0], "/run/crow-native/runtimes/b10068/llama-b10068/llama-server");
  assert.equal(h.live, true);
  await h.stop();
});

test("a build/bin start runs end to end: the wrapper's exec matches the plan", async () => {
  const { home, sd, opts } = setup();
  const h = await startModel({ ...opts, binPath: join(home, "data", "runtimes", "llamacpp", "b10068", "build", "bin", "llama-server") });
  assert.equal(h.argv[0], "/run/crow-native/runtimes/b10068/build/bin/llama-server");
  await h.stop();
  assert.ok(sd.calls.length > 0);
});

test("re-check after the cmdline matched: a MainPID that changed between the checks -> refused, unit stopped", async () => {
  const { home, sd, opts } = setup({ systemd: { showPids: [4242, 5353] } });
  await assert.rejects(startModel(opts), (err) => err.code === "NATIVE_UNIT_UNVERIFIED" && /MainPID/.test(err.message));
  assert.deepEqual(sd.calls.at(-1), ["systemctl", "--no-ask-password", "stop", "crow-native@18100.service"]);
  assert.equal(existsSync(nativeUnitArgsPath(home, 18100)), false);
});

test("re-check after the cmdline matched: a uid or cgroup that changed between the checks -> refused", async () => {
  for (const [label, swap] of [
    ["uid", (text) => text.replace(/^Uid:.*$/m, `Uid:\t${UNIT_UID + 1}\t${UNIT_UID + 1}\t${UNIT_UID + 1}\t${UNIT_UID + 1}`)],
    ["uid leaves the range", (text) => text.replace(/^Uid:.*$/m, `Uid:\t${GW_UID}\t${GW_UID}\t${GW_UID}\t${GW_UID}`)],
    ["cgroup", () => "0::/system.slice/crow-gateway.service\n"],
  ]) {
    const { sd, opts } = setup();
    const reads = new Map();
    const name = label === "cgroup" ? "cgroup" : "status";
    const readFile = (p) => {
      const text = readFileSync(p, "utf8");
      if (!p.endsWith(`/${name}`)) return text;
      const n = (reads.get(p) || 0) + 1;
      reads.set(p, n);
      return n >= 2 ? swap(text) : text; // the first look passes, the re-check sees the change
    };
    await assert.rejects(startModel({ ...opts, readFile }), (err) => err.code === "NATIVE_UNIT_UNVERIFIED", label);
    assert.deepEqual(sd.calls.at(-1), ["systemctl", "--no-ask-password", "stop", "crow-native@18100.service"], `${label}: stopped`);
  }
});

test("an args-file directory that is a symlink is refused", async () => {
  const { home, sd, opts } = setup();
  mkdirSync(join(ROOT, `elsewhere-${seq}`), { recursive: true });
  symlinkSync(join(ROOT, `elsewhere-${seq}`), join(home, "native-units"));
  await assert.rejects(startModel(opts), (err) => err.code === "NATIVE_UNIT_REFUSED");
  assert.deepEqual(sd.calls, []);
});

test("the unit dying unexpectedly: relaunched with systemctl restart and re-verified, then unhealthy + onTerminal once", async () => {
  let next = 4242;
  const { sd, procRoot, opts } = setup({ systemd: { mainPid: () => next } });
  const timers = [];
  const terminal = [];
  const handle = await startModel({
    ...opts, alias: "die", maxRestarts: 1, backoffMs: () => 1, keepWarm: true,
    setTimeoutFn: (fn) => { timers.push(fn); return timers.length; }, clearTimeoutFn: () => {},
    onTerminal: (r) => terminal.push(r),
  });
  // The monitor poll finds the unit gone.
  sd.state.pid = 0;
  await timers.shift()();
  assert.equal(handle.live, false);
  assert.equal(handle.status().state, "restarting");
  // The backoff fires: restart, a new MainPID, a NEW transient uid (re-read).
  next = 5151;
  const restartsBefore = sd.calls.filter((c) => c.includes("restart")).length;
  await timers.shift()();
  assert.equal(sd.calls.filter((c) => c.includes("restart")).length, restartsBefore + 1);
  assert.equal(handle.pid, 5151);
  assert.equal(handle.live, true);
  assert.ok(existsSync(join(procRoot, "5151", "status")));
  // Dies again with the budget spent: unhealthy, terminal once.
  sd.state.pid = 0;
  await timers.shift()();
  assert.equal(handle.status().state, "unhealthy");
  assert.deepEqual(terminal, ["unhealthy"]);
});

test("a MainPID that changed under us (someone else restarted the unit) is not adopted", async () => {
  const { sd, opts } = setup();
  const timers = [];
  const handle = await startModel({
    ...opts, alias: "swap", maxRestarts: 0, keepWarm: true,
    setTimeoutFn: (fn) => { timers.push(fn); return timers.length; }, clearTimeoutFn: () => {},
  });
  sd.state.pid = 9999;
  await timers.shift()();
  assert.equal(handle.live, false);
  assert.notEqual(handle.status().pid, 9999);
  assert.equal(handle.status().state, "unhealthy");
});

test("I4: a failed systemctl stop leaves a TOMBSTONE until MainPID reads 0; onTerminal waits for it", async () => {
  const { home, sd, opts } = setup();
  const timers = [];
  const terminal = [];
  const handle = await startModel({
    ...opts, alias: "tomb", keepWarm: true,
    setTimeoutFn: (fn) => { timers.push(fn); return timers.length; }, clearTimeoutFn: () => {},
    onTerminal: (r) => terminal.push(r),
  });
  timers.length = 0; // drop the running monitor
  sd.state.stopFails = true;
  await handle.stop();
  assert.equal(handle.live, false);
  assert.equal(handle.tombstone, true);
  assert.equal(handle.status().state, "stopping");
  assert.equal(existsSync(nativeUnitArgsPath(home, 18100)), false, "M2: args removed even when stop fails");
  const snap = getStatusSnapshot().find((x) => x.port === 18100 && x.alias === "tomb");
  assert.ok(snap && snap.tombstone === true && snap.pid === 4242 && snap.uid === UNIT_UID, "the tombstone stays visible to the listener rule");
  assert.deepEqual(terminal, [], "the lock is not released while the process may still run");
  // Still running at the next look: still a tombstone.
  await timers.shift()();
  assert.equal(handle.tombstone, true);
  // MainPID reads 0: cleared.
  sd.state.pid = 0;
  await timers.shift()();
  assert.equal(handle.tombstone, false);
  assert.equal(handle.status().state, "stopped");
  assert.ok(!getStatusSnapshot().some((x) => x.alias === "tomb"));
  assert.deepEqual(terminal, ["stopped"]);
});

test("stopAllNativeUnits (the gateway's shutdown path) stops every unit it started with systemctl stop", async () => {
  const { sd, opts } = setup();
  let pid = 6000;
  sd.state.nextPid = () => ++pid;
  const h1 = await startModel({ ...opts, alias: "s1", port: 18105 });
  const h2 = await startModel({ ...opts, alias: "s2", port: 18106 });
  await stopAllNativeUnits();
  const stops = sd.calls.filter((c) => c.includes("stop")).map((c) => c.at(-1)).sort();
  assert.deepEqual(stops, ["crow-native@18105.service", "crow-native@18106.service"]);
  assert.equal(h1.live, false);
  assert.equal(h2.live, false);
});

test("flag unset: startModel's seam calls are identical to main (in-process spawn, no execFile, sync handle)", async () => {
  delete process.env[NATIVE_RUNTIME_UNIT_ENV];
  const spawned = [];
  const children = [];
  const fakeChild = (pid) => {
    const listeners = {};
    const c = { pid, on: (ev, fn) => { (listeners[ev] ||= []).push(fn); return c; }, once: (ev, fn) => { (listeners[ev] ||= []).push(fn); return c; }, kill: () => { for (const fn of listeners.exit || []) fn(0, "SIGTERM"); } };
    children.push(c);
    return c;
  };
  let execCalls = 0;
  const handle = startModel({
    binPath: "/bin/llama-server", ggufPath: "/m/x.gguf", alias: "x", port: 18150, launch: { ctx: 4096 },
    spawn: (cmd, args, o) => { spawned.push({ cmd, args, o }); return fakeChild(9601); },
    setprivAvailable: true, execFile: async () => { execCalls++; }, ...noTimers,
  });
  assert.equal(typeof handle.then, "undefined", "a handle, not a promise");
  assert.deepEqual(spawned.map(({ cmd, args }) => ({ cmd, args })), [{
    cmd: "setpriv",
    args: ["--pdeathsig=SIGTERM", "/bin/llama-server", "--model", "/m/x.gguf", "--alias", "x", "--port", "18150", "--host", "127.0.0.1", "-c", "4096"],
  }]);
  assert.equal(spawned[0].o.detached, true);
  assert.deepEqual(spawned[0].o.stdio, ["ignore", "pipe", "pipe"]);
  assert.equal(execCalls, 0);
  assert.equal(handle.uid, undefined);
  assert.equal(handle.unit, undefined);
  const origKill = process.kill;
  process.kill = () => { children[0].kill(); };
  try { await handle.stop(); } finally { process.kill = origKill; }
});

test("the old flag name does nothing on its own (renamed to CROW_NATIVE_RUNTIME_UNIT)", () => {
  process.env.CROW_NATIVE_RUNTIME_USER = "crow-native";
  try {
    const spawned = [];
    const h = startModel({ binPath: "/bin/llama-server", ggufPath: "/m/x.gguf", alias: "old", port: 18151, spawn: (c) => { spawned.push(c); return { pid: 2147483000, on() { return this; }, once() { return this; } }; }, setprivAvailable: false, ...noTimers });
    assert.equal(typeof h.then, "undefined");
    assert.equal(spawned.length, 1);
  } finally {
    delete process.env.CROW_NATIVE_RUNTIME_USER;
  }
});
