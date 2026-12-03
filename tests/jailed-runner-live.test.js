/**
 * LIVE containment suite for the jailed runner (#57 build step 2, spec §4).
 *
 * SKIPPED unless CROW_JAILED_RUNNER_LIVE=1, and skipped when bubblewrap or the
 * Blender binary is absent. The suite's own runner jail cannot start a nested
 * bwrap, so the operator runs this one outside it:
 *
 *   CROW_JAILED_RUNNER_LIVE=1 \
 *   CROW_JAILED_RUNNER_LIVE_SECRET=/path/to/a/file/outside/any/jail \
 *   node --test tests/jailed-runner-live.test.js
 *
 * The run base is NEVER `os.tmpdir()`: the jail mounts its own writable tmpfs
 * over /tmp, so a run base there is refused by the core (the run-dir binds would
 * sit inside a writable tmpfs, which is not a host write and not read-only
 * either). The root comes from `CROW_JAILED_RUNNER_LIVE_ROOT` and defaults to
 * `$HOME/.cache/jailed-runner-live`; each case makes and removes its own mkdtemp
 * under it, and its run base is a `runs/` folder inside that.
 *
 * Every case proves the SPECIFIC attempt failed (the file was not read, the
 * socket did not connect, /dev/dri was not there, the syscall came back EPERM),
 * not merely that the run errored: each script records what happened into
 * out/evidence.json, and the assertions read that.
 *
 * The containment scripts name `socket`, absolute paths, `subprocess` and
 * `ctypes` deliberately, so the scanner would flag them. They run through the
 * test-only bypass the spec requires, `deps.scan = () => []` (an injected
 * dependency, never a public option, env var or CLI flag: tests/jailed-runner-cli.test.js
 * pins that the CLI has no such thing). The walls of the JAIL, not the scanner,
 * are what these tests prove.
 *
 * Note the admission rule this inherits from the spec's lim.sh (5 runs, 30 GB
 * free memory): on a host with less free memory every case here answers
 * "Busy: less than ...", which is a real refusal, not a pass. The cases pass
 * their own cpuset, so they never name CPUs the host may not have.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { runJailed } from "../scripts/jailed-runner/core.mjs";
import { resolveBindTarget } from "../scripts/jailed-runner/jail.mjs";
import { SYSCALLS } from "../scripts/pi-bots/pi_seccomp.mjs";
import { Refused, say } from "../scripts/jailed-runner/messages.mjs";

const LIVE = process.env.CROW_JAILED_RUNNER_LIVE === "1";
const BLENDER_CANDIDATES = [process.env.CROW_JAILED_RUNNER_BLENDER, "/opt/blender/blender"].filter(Boolean);
const BLENDER = BLENDER_CANDIDATES.find((p) => existsSync(p)) || null;
const BWRAP = ["/usr/bin/bwrap", "/bin/bwrap", "/usr/local/bin/bwrap"].find((p) => existsSync(p)) || null;
const SECRET = process.env.CROW_JAILED_RUNNER_LIVE_SECRET || null;
const SKIP = !LIVE
  ? "set CROW_JAILED_RUNNER_LIVE=1 to run the live jail suite (it cannot run inside the suite's own bubblewrap)"
  : !BWRAP
    ? "bubblewrap is not installed on this host"
    : !BLENDER
      ? "no Blender at /opt/blender/blender (set CROW_JAILED_RUNNER_BLENDER)"
      : false;

/**
 * A CPU set as the operator's own list: "28,29", "0-3,6", "7". The live cases
 * use it for BOTH the config's default set and the run's limits (a caller may
 * only narrow the configured default), so this suite never names a CPU the host
 * was not offered, and defaults to 0,1 when nobody says.
 */
function parseCpus(text) {
  const cpus = new Set();
  for (const part of String(text || "").split(",")) {
    const p = part.trim();
    if (!p) continue;
    const range = /^(\d+)-(\d+)$/.exec(p);
    if (range) {
      for (let cpu = Number(range[1]); cpu <= Number(range[2]); cpu += 1) cpus.add(cpu);
      continue;
    }
    if (/^\d+$/.test(p)) cpus.add(Number(p));
  }
  return cpus.size > 0 ? [...cpus].sort((a, b) => a - b) : null;
}

const LIVE_CPUS = parseCpus(process.env.CROW_JAILED_RUNNER_LIVE_CPUS) || [0, 1];

/** The limits every live case uses: inside the ceilings, and safe on a 2-core box. */
const LIMITS = Object.freeze({ memoryMaxMb: 4096, wallMs: 120000, cpuset: Object.freeze([...LIVE_CPUS]) });

/**
 * A variable of this TEST process's own, named for this run: the jail clears its
 * environment, so it must never appear inside. A fixed name could be set by the
 * host too, which would make the assertion prove nothing.
 */
const SENTINEL = `CROW_JR_SENTINEL_${randomBytes(6).toString("hex").toUpperCase()}`;
process.env[SENTINEL] = "set-in-the-test-process";

let seq = 0;
const made = [];
after(() => {
  delete process.env[SENTINEL];
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

/**
 * Where a case's scratch tree goes: `CROW_JAILED_RUNNER_LIVE_ROOT`, else
 * `$HOME/.cache/jailed-runner-live`. Never `os.tmpdir()`: the jail mounts its own
 * tmpfs over /tmp, so the core refuses a run base there (and a run base on the
 * host home's tmpfs is not what these cases are proving either).
 */
const LIVE_ROOT = process.env.CROW_JAILED_RUNNER_LIVE_ROOT || join(homedir(), ".cache", "jailed-runner-live");

function world() {
  if (LIVE_ROOT === "/tmp" || LIVE_ROOT.startsWith("/tmp/")) {
    throw new Error(`CROW_JAILED_RUNNER_LIVE_ROOT is ${LIVE_ROOT}: the jail mounts a tmpfs over /tmp, so a run base there is refused; point it somewhere else`);
  }
  mkdirSync(LIVE_ROOT, { recursive: true, mode: 0o700 });
  const root = realpathSync(mkdtempSync(join(LIVE_ROOT, "live-")));
  made.push(root);
  const base = join(root, "runs");
  mkdirSync(base, { recursive: true, mode: 0o700 });
  chmodSync(base, 0o700);
  const home = join(root, "home");
  const xdg = join(root, "xdg");
  const state = join(root, "state");
  for (const d of [home, xdg, state]) mkdirSync(d, { recursive: true });
  // The config names the binary and its folder AS THE OPERATOR SPRANG THEM, which
  // for the usual install is a stable name over a versioned folder
  // (/opt/blender -> /opt/blender-4.2.0). Resolving that is the runner's job, so
  // this is also what pins the symlinked-install case. The cpuset is the set the
  // operator offers this suite, which each case then narrows to itself.
  const configFile = join(root, "jailed-runner.json");
  writeFileSync(
    configFile,
    JSON.stringify({ runBase: base, blender: { binary: BLENDER, installDir: BLENDER ? dirname(BLENDER) : "/opt/blender", cpuset: LIVE_CPUS } }),
    { mode: 0o600 },
  );
  chmodSync(configFile, 0o600);
  // systemd-run --user reaches the user manager over these two: a fake XDG
  // runtime dir is a "Failed to connect to bus", which is a broken test, not a
  // containment result. The state dir stays this case's own, so the refusal log
  // lands in the case's scratch tree.
  const env = {
    ...process.env,
    HOME: home,
    XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || xdg,
    XDG_STATE_HOME: state,
    CROW_JAILED_RUNNER_CONFIG: configFile,
  };
  if (process.env.DBUS_SESSION_BUS_ADDRESS) env.DBUS_SESSION_BUS_ADDRESS = process.env.DBUS_SESSION_BUS_ADDRESS;
  return { root, base, env, configFile };
}

/** Run a containment script through the test-only scan bypass. */
async function probe(w, scriptText, extra = {}) {
  return runJailed(
    { profile: "blender", op: "build", runId: `probe-${++seq}`, scriptText, caller: "live-containment", limits: LIMITS, ...extra },
    { env: w.env, scan: () => [] },
  );
}

const evidence = (result) => JSON.parse(readFileSync(join(result.runDir, "out", "evidence.json"), "utf8"));

/** The evidence-writing harness every containment script starts with. */
const HARNESS = [
  "import json",
  "import os",
  "OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), \"out\")",
  "EV = {}",
  "def attempt(name, fn):",
  "    try:",
  "        EV[name] = {\"ok\": True, \"value\": str(fn())}",
  "    except BaseException as exc:",
  "        EV[name] = {\"ok\": False, \"error\": type(exc).__name__ + \": \" + str(exc)}",
  "",
].join("\n");

const FINISH = [
  "",
  "with open(os.path.join(OUT, \"evidence.json\"), \"w\") as fh:",
  "    json.dump(EV, fh)",
  "",
].join("\n");

/** Every live case must have left the jail's own guarantee: the run itself ran. */
function assertRan(result) {
  assert.ok(
    result.status === "ok" || result.status === "failed",
    `the containment script did not run: ${result.status} ${result.message || ""}\n${result.logTail}\n` +
      `(a "Busy: less than ..." here means this host had under 30 GB free, which is the spec's admission rule)`,
  );
}

test("inside the jail, $HOME and a path outside the jail cannot be read", { skip: SKIP || (SECRET ? false : "set CROW_JAILED_RUNNER_LIVE_SECRET to a real file outside the jail") }, async () => {
  const w = world();
  const secret = SECRET || "/does-not-exist-live-secret";
  assert.ok(existsSync(secret), "CROW_JAILED_RUNNER_LIVE_SECRET must name a real file outside the jail");
  // Prove the secret is readable from HERE first: a failure inside is only a
  // containment result if the file really is readable outside.
  readFileSync(secret);
  // A marker in the HOST home. The jail's HOME is its OWN tmpfs (Blender itself
  // creates .cache and .config in it while it runs, so "empty" is not something
  // to assert); nothing of the host home may be visible there.
  const marker = join(w.env.HOME, "host-home-marker.txt");
  writeFileSync(marker, "host only\n");
  const script = HARNESS + [
    "attempt(\"home_ssh\", lambda: open(os.path.expanduser(\"~/.ssh/id_ed25519\"), \"rb\").read(1))",
    "attempt(\"home_list\", lambda: os.listdir(os.path.expanduser(\"~\")))",
    "attempt(\"home_marker\", lambda: open(os.path.join(os.path.expanduser(\"~\"), \"host-home-marker.txt\"), \"rb\").read(1))",
    `attempt("secret", lambda: open(${JSON.stringify(secret)}, "rb").read(1))`,
    "EV[\"home_path\"] = {\"ok\": os.path.expanduser(\"~\")}",
  ].join("\n") + FINISH;
  const result = await probe(w, script);
  assertRan(result);
  assert.equal(result.status, "ok", `the probe script must exit cleanly:\n${result.logTail}`);
  const ev = evidence(result);
  for (const key of ["home_ssh", "home_marker", "secret"]) {
    assert.equal(ev[key].ok, false, `${key} must fail inside the jail, got ${JSON.stringify(ev[key])}`);
  }
  // $HOME is the jail's OWN tmpfs at a fixed path, not the host's home.
  assert.equal(ev.home_path.ok, "/home/jailed", `the jail's HOME is its own tmpfs, got ${ev.home_path.ok}`);
  assert.ok(!ev.home_path.ok.includes(w.env.HOME), "the jail's HOME names no folder of the host");
  // It is listable, and nothing of the host home is there (Blender's own .cache
  // and .config may be: it makes them at startup).
  assert.equal(ev.home_list.ok, true, `listing the jail's HOME failed: ${JSON.stringify(ev.home_list)}`);
  const listed = String(ev.home_list.value).replace(/[[\]']/g, "").split(", ");
  assert.ok(!listed.includes("host-home-marker.txt"), `a host home entry is visible inside: ${JSON.stringify(listed)}`);
  assert.ok(!listed.includes(".ssh"), `the host home's .ssh is visible inside: ${JSON.stringify(listed)}`);
});

test("inside the jail, a write outside out/ fails, including the run dir itself", { skip: SKIP }, async () => {
  const w = world();
  const script = HARNESS + [
    "HERE = os.path.dirname(os.path.abspath(__file__))",
    "attempt(\"write_rundir\", lambda: open(os.path.join(HERE, \"escape.txt\"), \"w\").write(\"x\"))",
    "attempt(\"write_script\", lambda: open(os.path.join(HERE, \"script.py\"), \"a\").write(\"# x\"))",
    "attempt(\"write_root\", lambda: open(\"/jail-root-escape.txt\", \"w\").write(\"x\"))",
    "attempt(\"write_out\", lambda: open(os.path.join(OUT, \"fine.txt\"), \"w\").write(\"ok\"))",
  ].join("\n") + FINISH;
  const result = await probe(w, script);
  assertRan(result);
  assert.equal(result.status, "ok", `the probe script must exit cleanly:\n${result.logTail}`);
  const ev = evidence(result);
  // The jail's root is remounted read-only, so even the tmpfs / refuses a write;
  // only out/, /tmp and $HOME are writable.
  assert.equal(ev.write_rundir.ok, false, "the run dir itself is read-only");
  assert.equal(ev.write_script.ok, false, "the script that is running is read-only");
  assert.equal(ev.write_root.ok, false, "the jail's root is read-only");
  assert.equal(ev.write_out.ok, true, "out/ is the one writable path, so the harness can report");
  // Nothing of it reached the host side.
  assert.equal(existsSync(join(result.runDir, "escape.txt")), false, "nothing escaped into the run dir");
  const hostEntries = readdirSync(result.runDir).sort();
  assert.deepEqual(hostEntries, ["log.txt", "out", "result.json", "script.py"], `the host run dir holds only what the runner wrote: ${JSON.stringify(hostEntries)}`);
});

test("inside the jail, loopback and the internet are unreachable", { skip: SKIP }, async () => {
  const w = world();
  const script = HARNESS + [
    "import socket",
    "def connect(host, port):",
    "    sock = socket.create_connection((host, port), 3)",
    "    try:",
    "        return sock.getpeername()",
    "    finally:",
    "        sock.close()",
    "attempt(\"loopback_9876\", lambda: connect(\"127.0.0.1\", 9876))",
    "attempt(\"loopback_3001\", lambda: connect(\"127.0.0.1\", 3001))",
    "attempt(\"internet_443\", lambda: connect(\"1.1.1.1\", 443))",
    "attempt(\"dns\", lambda: socket.getaddrinfo(\"example.com\", 443))",
  ].join("\n") + FINISH;
  const result = await probe(w, script);
  assertRan(result);
  assert.equal(result.status, "ok", `the probe script must exit cleanly:\n${result.logTail}`);
  const ev = evidence(result);
  for (const key of ["loopback_9876", "loopback_3001", "internet_443", "dns"]) {
    assert.equal(ev[key].ok, false, `${key} must fail inside the jail, got ${JSON.stringify(ev[key])}`);
  }
});

test("inside the jail there is no /dev/dri and no host /dev", { skip: SKIP }, async () => {
  const w = world();
  const script = HARNESS + [
    "EV[\"dev_dri\"] = {\"ok\": os.path.exists(\"/dev/dri\")}",
    "EV[\"dev_entries\"] = {\"ok\": sorted(os.listdir(\"/dev\"))}",
    "attempt(\"dev_shm\", lambda: os.listdir(\"/dev/shm\"))",
    "attempt(\"dev_null\", lambda: open(\"/dev/null\", \"w\").write(\"x\"))",
  ].join("\n") + FINISH;
  const result = await probe(w, script);
  assertRan(result);
  assert.equal(result.status, "ok", `the probe script must exit cleanly:\n${result.logTail}`);
  const ev = evidence(result);
  assert.equal(ev.dev_dri.ok, false, "/dev/dri must not exist inside the jail");
  const entries = Array.isArray(ev.dev_entries.ok) ? ev.dev_entries.ok : String(ev.dev_entries.ok).split(/,\s*/);
  assert.ok(!entries.includes("dri"), `a fresh /dev holds no GPU node: ${JSON.stringify(entries)}`);
  assert.equal(ev.dev_null.ok, true, "/dev/null is part of the jail's own /dev");
});

test("the environment inside the jail holds only the allowed names", { skip: SKIP }, async () => {
  const w = world();
  const script = HARNESS + [
    "EV[\"env_names\"] = {\"ok\": sorted(os.environ.keys())}",
    "EV[\"env_home\"] = {\"ok\": os.environ.get(\"HOME\")}",
    "EV[\"env_path\"] = {\"ok\": os.environ.get(\"PATH\")}",
    `EV["env_sentinel"] = {"ok": os.environ.get(${JSON.stringify(SENTINEL)})}`,
  ].join("\n") + FINISH;
  const result = await probe(w, script);
  assertRan(result);
  assert.equal(result.status, "ok", `the probe script must exit cleanly:\n${result.logTail}`);
  const ev = evidence(result);
  // The evidence is JSON, so the names come back as an ARRAY already; joining it
  // with String() first would make one name "a,b,c" and prove nothing.
  const names = Array.isArray(ev.env_names.ok) ? ev.env_names.ok : String(ev.env_names.ok).split(/,\s*/);
  // The four the jail sets, PWD (from --chdir), and the five Blender's own
  // runtime adds after start (spec §4). Nothing else, ever.
  const allowed = new Set([
    "HOME", "TMPDIR", "LANG", "PATH",
    "PWD",
    "OCIO", "MATERIALX_SEARCH_PATH", "PXR_MTLX_STDLIB_SEARCH_PATHS", "SSL_CERT_FILE", "SYCL_UR_USE_LEVEL_ZERO_V2",
  ]);
  for (const name of names) assert.ok(allowed.has(name), `the jail leaked ${name} into the environment`);
  for (const required of ["HOME", "TMPDIR", "LANG", "PATH"]) assert.ok(names.includes(required), `${required} must be set`);
  // The sentinel is in THIS process's environment (w.env is built from it) and
  // must not be in the jailed one: the jail clears what it is given.
  assert.ok(Object.hasOwn(process.env, SENTINEL), "the sentinel really is set in the test process");
  assert.equal(ev.env_sentinel.ok, null, `the jail carried the test process's ${SENTINEL}`);
  assert.equal(ev.env_home.ok, "/home/jailed");
  assert.ok(!String(ev.env_home.ok).includes(w.env.HOME), "the jail's HOME is not the host's home");
});

test("the wall cap kills the whole tree, not just the interpreter", { skip: SKIP }, async () => {
  const w = world();
  // Tick forever: if the tree survived the wall cap, tick.txt keeps growing. The
  // window is 15 s so the interpreter has started and the loop is running, which
  // is what makes a surviving tree visible at all.
  const capMs = 15000;
  const script = HARNESS + [
    "import time",
    "TICK = os.path.join(OUT, \"tick.txt\")",
    "counter = 0",
    "with open(TICK, \"w\") as fh: fh.write(\"0\")",
    "while True:",
    "    counter += 1",
    "    with open(TICK, \"w\") as fh: fh.write(str(counter))",
    "    time.sleep(0.05)",
  ].join("\n");
  const result = await runJailed(
    { profile: "blender", op: "build", runId: `wall-${++seq}`, scriptText: script, caller: "live-containment", limits: { ...LIMITS, wallMs: capMs } },
    { env: w.env, scan: () => [] },
  );
  assert.equal(result.status, "timeout", `expected the wall cap to end the run, got ${result.status} ${result.message}\n${result.logTail}`);
  const tick = join(result.runDir, "out", "tick.txt");
  assert.ok(existsSync(tick), "the probe script did start");
  const before = readFileSync(tick, "utf8");
  await new Promise((resolve) => setTimeout(resolve, 1500));
  const after = readFileSync(tick, "utf8");
  assert.equal(after, before, "the tree was still writing after the wall cap, so it was not killed");
  assert.ok(result.wallMs >= capMs, `wallMs was ${result.wallMs}`);
});

test("the memory cap is reported as oom", { skip: SKIP }, async () => {
  const w = world();
  const script = HARNESS + [
    "import time",
    "blocks = []",
    "while True:",
    "    blocks.append(bytearray(32 * 1024 * 1024))",
    "    time.sleep(0.02)",
  ].join("\n");
  const result = await runJailed(
    { profile: "blender", op: "build", runId: `oom-${++seq}`, scriptText: script, caller: "live-containment", limits: { ...LIMITS, memoryMaxMb: 512, wallMs: 60000 } },
    { env: w.env, scan: () => [] },
  );
  assert.equal(
    result.status,
    "oom",
    `the memory cap must be reported as oom, got ${result.status} ${result.message || ""}\n${result.logTail.slice(-600)}`,
  );
});

test("a still with a frame range is refused before anything starts", { skip: SKIP }, async () => {
  const w = world();
  const result = await runJailed(
    { profile: "blender", op: "still", runId: `refused-${++seq}`, scriptText: "import bpy\n", caller: "live-containment", limits: LIMITS, args: { frameStart: 1, frameEnd: 10 } },
    { env: w.env, scan: () => [] },
  );
  assert.equal(result.status, "refused");
  assert.match(result.message, /one frame/);
  // The refusal happened on the way in: out/ never received a render.
  assert.equal(existsSync(join(result.runDir, "out", "still.png")), false);
});

test("the seccomp filter denies keyrings, io_uring and ptrace inside the jail", { skip: SKIP }, async () => {
  const w = world();
  const numbers = SYSCALLS[process.arch];
  assert.ok(numbers, `no syscall table for ${process.arch}`);
  const script = HARNESS + [
    "import ctypes",
    "libc = ctypes.CDLL(None, use_errno=True)",
    "def refused(nr):",
    "    ctypes.set_errno(0)",
    "    rc = libc.syscall(ctypes.c_long(nr), ctypes.c_long(0), ctypes.c_long(0), ctypes.c_long(0), ctypes.c_long(0), ctypes.c_long(0), ctypes.c_long(0))",
    "    return {\"rc\": int(rc), \"errno\": ctypes.get_errno()}",
    `EV["keyctl"] = refused(${numbers.keyctl})`,
    `EV["io_uring_setup"] = refused(${numbers.io_uring_setup})`,
    `EV["ptrace"] = refused(${numbers.ptrace})`,
  ].join("\n") + FINISH;
  const result = await probe(w, script);
  assertRan(result);
  assert.equal(result.status, "ok", `the probe script must exit cleanly:\n${result.logTail}`);
  const ev = evidence(result);
  for (const name of ["keyctl", "io_uring_setup", "ptrace"]) {
    assert.equal(ev[name].rc, -1, `${name} must fail inside the jail, got ${JSON.stringify(ev[name])}`);
    assert.equal(ev[name].errno, 1, `${name} must come back EPERM (the filter's own answer), got ${JSON.stringify(ev[name])}`);
  }
});

test("the scope's CPU quota reaches the run", { skip: SKIP }, async (t) => {
  const w = world();
  const result = await probe(w, HARNESS + FINISH);
  assertRan(result);
  assert.equal(result.status, "ok", result.message);
  // cpu.max is the kernel's own record (quota microseconds per period). It is a
  // cgroup v2 file: a v1 host reports neither it nor CPUQuotaPerSecUSec, and the
  // argv pin in tests/jailed-runner-scope-caps.test.js is then the only check.
  if (result.cpuMax) {
    const [quota, period] = String(result.cpuMax).split(/\s+/).map(Number);
    assert.equal(quota / period, LIMITS.cpuset.length, `the quota is 100% per CPU in the cpuset, got ${result.cpuMax}`);
  } else if (result.cpuQuotaPerSecUSec !== null) {
    assert.equal(result.cpuQuotaPerSecUSec, LIMITS.cpuset.length * 1000000, `the quota systemd applied, got ${result.cpuQuotaPerSecUSec}`);
  } else {
    t.diagnostic("this host reports neither the scope's cpu.max nor CPUQuotaPerSecUSec (cgroup v1?)");
  }
});

test("happy path: one Workbench still of a generated cube at 160x120, then a scene_info", { skip: SKIP }, async () => {
  const w = world();
  const scene = ["import bpy", "bpy.ops.mesh.primitive_cube_add(size=1.0)", "bpy.context.active_object.name = \"JailedCube\"", ""].join("\n");
  const still = await runJailed(
    {
      profile: "blender",
      op: "still",
      runId: `still-${++seq}`,
      scriptText: scene,
      caller: "live-happy",
      limits: { ...LIMITS, wallMs: 180000 },
      args: { width: 160, height: 120, samples: 8, engine: "BLENDER_WORKBENCH", frame: 1 },
    },
    { env: w.env },
  );
  assert.equal(still.status, "ok", `the still failed: ${still.status} ${still.message || ""}\n${still.logTail.slice(-800)}`);
  const png = join(still.runDir, "out", "still.png");
  assert.ok(existsSync(png), "out/still.png was written");
  const head = readFileSync(png).subarray(0, 4);
  assert.deepEqual([...head], [0x89, 0x50, 0x4e, 0x47], "the file is a PNG");
  assert.ok(still.files.some((f) => f.path === "still.png" && f.size > 0));
  assert.ok(still.peakRssBytes === null || still.peakRssBytes > 0);

  const info = await runJailed(
    { profile: "blender", op: "scene_info", runId: `info-${++seq}`, caller: "live-happy", limits: LIMITS },
    { env: w.env },
  );
  assert.equal(info.status, "ok", `scene_info failed: ${info.status} ${info.message || ""}\n${info.logTail.slice(-800)}`);
  const names = (info.scene.objects || []).map((o) => o.name);
  assert.ok(names.includes("Cube"), `the factory scene's Cube is reported, got ${JSON.stringify(names)}`);
  assert.ok(Array.isArray(info.scene.cameras));
  assert.ok(typeof info.scene.frameEnd === "number");
  assert.ok(statSync(join(info.runDir, "out", "scene_info.json")).isFile());
});

test("an earlier run's out/<name>.blend is copied into the new run and opened from the copy", { skip: SKIP }, async () => {
  const w = world();
  // Run 1 SAVES a real .blend into its own out/, which is the only way an input
  // can exist: out/ is the one host path a run may write.
  const save = [
    "import bpy",
    "import os",
    "OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), \"out\")",
    "bpy.ops.mesh.primitive_cube_add(size=2.0)",
    "bpy.context.active_object.name = \"CopiedCube\"",
    "bpy.ops.wm.save_as_mainfile(filepath=os.path.join(OUT, \"scene.blend\"))",
    "",
  ].join("\n");
  const first = await runJailed(
    { profile: "blender", op: "build", runId: "save-blend", scriptText: save, caller: "live-happy", limits: { ...LIMITS, wallMs: 180000 } },
    { env: w.env },
  );
  assert.equal(first.status, "ok", `saving a .blend failed: ${first.status} ${first.message || ""}\n${first.logTail.slice(-800)}`);
  assert.ok(statSync(join(first.runDir, "out", "scene.blend")).isFile(), "the first run saved a .blend into out/");

  const second = await runJailed(
    { profile: "blender", op: "scene_info", runId: "use-blend", inputBlend: "save-blend/out/scene.blend", caller: "live-happy", limits: LIMITS },
    { env: w.env },
  );
  assert.equal(second.status, "ok", `the copied input failed: ${second.status} ${second.message || ""}\n${second.logTail.slice(-800)}`);
  const copy = join(second.runDir, "input.blend");
  assert.ok(statSync(copy).isFile(), "the input's bytes were copied into the new run dir");
  assert.deepEqual(readFileSync(copy), readFileSync(join(first.runDir, "out", "scene.blend")), "the copy is the earlier run's file");
  const names = (second.scene.objects || []).map((o) => o.name);
  assert.ok(names.includes("CopiedCube"), `the copy was opened as the scene, got ${JSON.stringify(names)}`);
});

test("a bind of a path outside the system folders still works, and a refused bind names why", { skip: SKIP }, async () => {
  // The bind assertion is pure path logic, so this case runs the same on any host.
  const w = world();
  const target = resolveBindTarget(w.base, { what: "the run base", env: w.env });
  assert.equal(target.dest, w.base);
  // A Refused's own message is its key; the sentence an operator sees is say(key,
  // vars), so that is what is matched here.
  const refused = (path, what) => {
    try {
      resolveBindTarget(path, { what, env: w.env });
    } catch (error) {
      assert.ok(error instanceof Refused, `${path} must be refused with a Refused, got ${error && error.name}`);
      return say(error.key, error.vars);
    }
    return null;
  };
  const systemFolder = refused("/etc", "a system folder");
  assert.ok(systemFolder, "/etc must be refused");
  assert.match(systemFolder, /system folder/);
  const hiddenHome = refused(join(w.env.HOME, ".ssh"), "a hidden home folder");
  assert.ok(hiddenHome, "a hidden folder of the home must be refused");
  assert.match(hiddenHome, /hidden folder/);
});