/**
 * crow-admin — the root-side helper for Crow's admin commands (spec #41, Tasks 1–2).
 *
 * Nothing here is installed and nothing runs as root. Every case drives the pinned
 * self-test mode, `--selftest-root <dir> --stdio`: it re-bases the helper's four root
 * paths (policy, kill flag, admin TOTP key, ledger) under a throw-away tree and runs
 * the program directly instead of through systemd-run. It refuses to exist for a root
 * euid, so the mode can never be a live escape hatch — that refusal is pinned below.
 *
 * The security properties this file pins, in the order the helper checks them:
 *   kill switch → request shape → card limits → deny list → program chain (every
 *   component root-owned, no group/other write, no symlink — Review Focus 1) →
 *   policy → admin TOTP (previous/current/next step, once each — Review Focus 5) →
 *   single use and expiry → run.
 *
 * The TOTP is computed here from the RFC 6238 vector-checked algorithm, so the helper
 * is never trusted to agree with itself.
 *
 * Output masking (the host secret-values set and redactSecrets) happens in the
 * gateway before a bot or a card sees a run's stdout/stderr: the helper returns the
 * exit code and both streams capped at 8 KiB, and nothing else.
 */
import { test as nodeTest, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHmac } from "node:crypto";
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO = resolve(import.meta.dirname, "..");
const HELPER = join(REPO, "scripts", "ops", "crow-admin", "crow-admin.py");
const PY = spawnSync("python3", ["--version"], { encoding: "utf8" }).status === 0 ? "python3" : null;
const SKIP = PY ? false : "no python3 on this host";
/** node:test's test(), skipping the whole file on a host without python3. */
const test = (name, fn) => nodeTest(name, { skip: SKIP }, fn);

const ROOT = mkdtempSync(join(tmpdir(), "crow-admin-helper-"));
after(() => rmSync(ROOT, { recursive: true, force: true }));

// The helper refuses a root-owned file that group or other can write, so every
// fixture below is created under the everyday 022 umask rather than whatever the
// surrounding shell happens to carry (a 002 umask would make each one 0664).
process.umask(0o022);

const BOT = "bot-alpha";
const OTHER_BOT = "bot-beta";
/** base32 fixture for the admin TOTP key: a test value, not a secret. */
const SECRET = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";
/** RFC 6238's SHA-1 seed ("12345678901234567890") in base32, for the vector below. */
const RFC_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const STEP_MS = 30_000;

/* --------------------------------------------------------------- the owner proof */

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
function b32decode(text) {
  const clean = String(text).toUpperCase().replace(/=+$/, "").replace(/\s+/g, "");
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of clean) {
    const index = B32.indexOf(ch);
    assert.notEqual(index, -1, `not base32: ${ch}`);
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

function totpForCounter(secret, counter) {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const mac = createHmac("sha1", b32decode(secret)).update(msg).digest();
  const off = mac[mac.length - 1] & 0x0f;
  const bin = ((mac[off] & 0x7f) << 24) | (mac[off + 1] << 16) | (mac[off + 2] << 8) | mac[off + 3];
  return String(bin % 1e6).padStart(6, "0");
}

const stepNow = () => Math.floor(Date.now() / STEP_MS);
/** The code for `stepNow() + offset` (offset −1 / 0 / +1 is the helper's window). */
const totpAt = (offset = 0, secret = SECRET) => totpForCounter(secret, stepNow() + offset);

/** Wait until the current 30 s step has room left, so a pair of codes cannot collide by luck. */
async function freshStep() {
  while (Date.now() % STEP_MS > 20_000) await new Promise((r) => setTimeout(r, 250));
}

/* ------------------------------------------------------------------- the fixture */

const FIXTURE_DIRS = [
  "etc/crow/admin", "var/lib/crow-admin", "usr/bin", "usr/local/bin", "home/alex",
  "tmp", "var/tmp", "run/user", "dev/shm",
];

let caseSeq = 0;
/** A fresh re-based root: policy, admin key, kill flag and ledger as asked. */
function newRoot({ secret = SECRET, policy = null, kill = false } = {}) {
  const dir = mkdtempSync(join(ROOT, `case-${++caseSeq}-`));
  for (const sub of FIXTURE_DIRS) mkdirSync(join(dir, sub), { recursive: true, mode: 0o755 });
  if (secret !== null) writeFileSync(join(dir, "etc/crow/admin/totp.key"), `${secret}\n`, { mode: 0o600 });
  if (policy !== null) writeFileSync(join(dir, "etc/crow/admin/policy.json"), `${JSON.stringify(policy)}\n`, { mode: 0o644 });
  if (kill) writeFileSync(join(dir, "etc/crow/admin/disabled"), "");
  return dir;
}

const realPath = (dir, logical) => join(dir, logical.replace(/^\//, ""));

/** An executable ("/usr/bin/x" → <dir>/usr/bin/x), mode 0755, owned by this user. */
function putScript(dir, logical, body) {
  const path = realPath(dir, logical);
  mkdirSync(join(path, ".."), { recursive: true, mode: 0o755 });
  writeFileSync(path, body);
  chmodSync(path, 0o755);
  return path;
}

const SHELL_TRUE = "#!/bin/sh\nexit 0\n";

let shapeSeq = 0;
/** A command entry whose program exists in the fixture; returns the entry. */
function command(dir, shapes, { timeout = 60, program = null, body = SHELL_TRUE } = {}) {
  const logical = program ?? `/usr/bin/t${++shapeSeq}`;
  putScript(dir, logical, body);
  return { id: `cmd-${shapeSeq}`, program: logical, args: shapes, timeout_s: timeout };
}

const policyFor = (commands, { packages = false, bot = BOT } = {}) => ({ bots: { [bot]: { commands, packages } } });

/** A root holding one command entry whose policy allows it (and nothing else). */
function rootWithCommand(shapes = [], opts = {}) {
  const dir = newRoot({ secret: opts.secret ?? SECRET, kill: opts.kill ?? false });
  const entry = command(dir, shapes, opts);
  writeFileSync(join(dir, "etc/crow/admin/policy.json"), JSON.stringify(policyFor([entry], { packages: opts.packages ?? false })));
  return { dir, entry };
}
const lit = (v) => ({ k: "lit", v });
const oneOf = (...v) => ({ k: "enum", v });
const pattern = (v) => ({ k: "pattern", v });

let idSeq = 0;
const requestId = () => (++idSeq).toString(16).padStart(32, "0");
const nowS = () => Math.floor(Date.now() / 1000);

/** The same request with no `totp` field at all (an omitted code, not a defaulted one). */
function withoutTotp(request) {
  const copy = JSON.parse(JSON.stringify(request));
  delete copy.req.totp;
  return copy;
}

function runApproved({ argv, bot = BOT, code = totpAt(0), request = requestId(), expires = nowS() + 60 }) {
  return { v: 1, verb: "run-approved", req: { request_id: request, bot_id: bot, argv, totp: code, expires_at: expires } };
}

/* ------------------------------------------------------------------ the protocol */

function call(dir, request, { env = {} } = {}) {
  const line = typeof request === "string" ? request : JSON.stringify(request);
  const res = spawnSync(PY, ["-I", "-S", HELPER, "--selftest-root", dir, "--stdio"], {
    input: `${line}\n`,
    encoding: "utf8",
    timeout: 60_000,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...env },
  });
  const lines = (res.stdout ?? "").split("\n").filter((l) => l.trim() !== "");
  let json = null;
  if (lines.length) {
    try {
      json = JSON.parse(lines[lines.length - 1]);
    } catch {
      json = null;
    }
  }
  return { status: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "", lines, json };
}

const codeOf = (res) => {
  assert.ok(res.json, `no JSON response\nstdout=${res.stdout}\nstderr=${res.stderr}`);
  return res.json.ok === true ? "ok" : res.json.code;
};

/** The one line a lockout writes when it starts: additive, never per refused request. */
const LOCKOUT_STARTED_LINE = "crow-admin: lockout started: 5 wrong admin codes in 15 minutes";

/** A refusal is one fixed machine code plus exactly one fixed journal line (no request content). */
function refused(res, expected) {
  assert.equal(codeOf(res), expected, `expected ${expected}\nstdout=${res.stdout}\nstderr=${res.stderr}`);
  // One journal line per refusal. The single exception is the `lockout started` line,
  // which the request that trips the lockout writes once, beside its own bad_code
  // line; it is never repeated by the requests the lockout then refuses.
  const lines = res.stderr.trim().split("\n").filter((line) => line !== LOCKOUT_STARTED_LINE);
  assert.equal(lines.length, 1, `one journal line per refusal, got: ${res.stderr}`);
  assert.match(lines[0], new RegExp(`^crow-admin: ${expected}: `));
}

/** argv rendered by the helper as `[a][b]…` in one recorded line. */
const recordedArgv = (line) => [...line.matchAll(/\[([^\]]*)\]/g)].map((m) => m[1]);

/* ============================================================ Task 1: the core */

test("fixture check: the test's TOTP agrees with RFC 6238's SHA-1 vector", () => {
  assert.equal(totpForCounter(RFC_SECRET, 1), "287082");
  assert.equal(totpForCounter(RFC_SECRET, 37037036), "081804");
});

test("status: a fresh helper reports the kill switch off", () => {
  const dir = newRoot({ secret: null });
  const res = call(dir, { v: 1, verb: "status", req: {} });
  assert.deepEqual(res.json, { ok: true, killed: false });
  assert.equal(res.lines.length, 1, "one response line per request");
  assert.equal(res.stderr, "");
});

test("status: with the kill flag present reports killed:true", () => {
  const dir = newRoot({ kill: true });
  assert.deepEqual(call(dir, { v: 1, verb: "status", req: {} }).json, { ok: true, killed: true });
});

test("--selftest-root: refused (exit 2, no output) when the helper would run as root", () => {
  const dir = newRoot();
  const res = call(dir, { v: 1, verb: "status", req: {} }, { env: { CROW_ADMIN_FAKE_EUID: "0" } });
  assert.equal(res.status, 2);
  assert.equal(res.stdout, "");
  assert.equal(res.stderr, "");
});

test("protocol: an unparseable line, a wrong version, an unknown verb and a non-object req are bad_request", () => {
  const dir = newRoot();
  refused(call(dir, "{not json"), "bad_request");
  refused(call(dir, { v: 2, verb: "status", req: {} }), "bad_request");
  refused(call(dir, { v: 1, verb: "make-me-admin", req: {} }), "bad_request");
  refused(call(dir, { v: 1, verb: "run-approved", req: [] }), "bad_request");
});

test("limits: 25 argv elements are too_long", () => {
  const { dir } = rootWithCommand([]);
  const argv = ["/usr/bin/true", ...Array.from({ length: 24 }, () => "x")];
  refused(call(dir, runApproved({ argv })), "too_long");
});

test("limits: a 257-byte element is too_long", () => {
  const { dir, entry } = rootWithCommand([]);
  refused(call(dir, runApproved({ argv: [entry.program, "x".repeat(257)] })), "too_long");
  refused(call(dir, runApproved({ argv: [entry.program, "x".repeat(256)] })), "not_allowed");
});

test("limits: a newline inside an element is too_long", () => {
  const { dir } = rootWithCommand([]);
  refused(call(dir, runApproved({ argv: ["/usr/bin/true", "a\nb"] })), "too_long");
  refused(call(dir, runApproved({ argv: ["/usr/bin/true", "a\u0000b"] })), "too_long");
});

test("limits: a non-ASCII element is too_long", () => {
  const { dir } = rootWithCommand([]);
  refused(call(dir, runApproved({ argv: ["/usr/bin/true", "é"] })), "too_long");
});

/** argv whose space-joined rendering is exactly `size` characters. */
function argvRendering(size, program = "/usr/bin/true") {
  const argv = [program];
  let left = size - program.length;
  while (left > 0) {
    const take = Math.min(256, left - 1);
    assert.ok(take > 0, "cannot build that rendering inside the other limits");
    argv.push("x".repeat(take));
    left -= take + 1;
  }
  assert.equal(argv.join(" ").length, size);
  return argv;
}

test("limits: 1,025 rendered characters is too_long and 1,024 is not", () => {
  const { dir, entry } = rootWithCommand([]);
  refused(call(dir, runApproved({ argv: argvRendering(1025, entry.program) })), "too_long");
  // 1,024 is inside every limit, so the answer is the policy's, not the limit's.
  refused(call(dir, runApproved({ argv: argvRendering(1024, entry.program) })), "not_allowed");
});

const DENY_PROGRAMS = [
  "useradd usermod userdel groupadd groupmod gpasswd passwd chpasswd chage vipw vigr visudo sudo su "
    + "pkexec run0 systemd-run sh bash dash zsh python3 perl ruby node lua env xargs find nohup timeout "
    + "nice chroot nsenter unshare setpriv crontab at docker podman apt-key add-apt-repository dpkg",
].join("").split(" ");

test("deny list: every denied program name is refused even when the policy allows it", () => {
  const dir = newRoot({ secret: null });
  const commands = DENY_PROGRAMS.map((name) => {
    const logical = `/usr/bin/${name}`;
    putScript(dir, logical, SHELL_TRUE);
    return { id: `deny-${name}`, program: logical, args: [], timeout_s: 60 };
  });
  writeFileSync(join(dir, "etc/crow/admin/policy.json"), JSON.stringify(policyFor(commands)));
  for (const name of DENY_PROGRAMS) {
    const res = call(dir, runApproved({ argv: [`/usr/bin/${name}`] }));
    refused(res, "denied");
    assert.ok(!res.stderr.includes(`/usr/bin/${name}`), "a refusal never echoes the request");
  }
});

test("deny list: a denied path in an argument is refused before the policy", () => {
  const dir = newRoot({ secret: null });
  const denied = [
    "/etc/sudoers", "/etc/sudoers.d/crow", "/etc/polkit-1/rules.d/50-crow.rules", "/etc/shadow",
    "/etc/passwd", "/etc/group", "/etc/gshadow", "/etc/ssh/sshd_config", "/root/.ssh/id_ed25519",
    "/home/alex/.ssh/authorized_keys", "/etc/apt/sources.list", "/etc/apt/sources.list.d/x.list",
    "/etc/sudoers/../shadow", "--config=/etc/shadow",
  ];
  // The root-owned policy names each value, so only the deny list can refuse it.
  const entry = command(dir, denied.map((v) => oneOf(v)));
  writeFileSync(join(dir, "etc/crow/admin/policy.json"), JSON.stringify(policyFor([entry])));
  for (const value of denied) {
    const res = call(dir, runApproved({ argv: [entry.program, value] }));
    refused(res, "denied");
    assert.ok(!res.stderr.includes("etc/"), "a refusal never echoes the request");
  }
});

test("program chain: a program under a user-writable area is not_root_owned", () => {
  const dir = newRoot({ secret: null });
  for (const area of ["/home/alex", "/tmp", "/var/tmp", "/run/user", "/dev/shm"]) {
    const logical = `${area}/prog`;
    putScript(dir, logical, SHELL_TRUE);
    writeFileSync(join(dir, "etc/crow/admin/policy.json"), JSON.stringify(policyFor([
      { id: "x", program: logical, args: [], timeout_s: 60 },
    ])));
    refused(call(dir, runApproved({ argv: [logical] })), "not_root_owned");
  }
});

test("program chain: a symlink component is not_root_owned (Review Focus 1)", () => {
  const dir = newRoot();
  putScript(dir, "/srv/real/bin/tool", SHELL_TRUE);
  symlinkSync(join(dir, "srv/real"), join(dir, "srv/link"));
  writeFileSync(join(dir, "etc/crow/admin/policy.json"), JSON.stringify(policyFor([
    { id: "linked", program: "/srv/link/bin/tool", args: [], timeout_s: 60 },
  ])));
  // The target itself is root-owned and unwritable; only the symlink is wrong.
  const res = call(dir, runApproved({ argv: ["/srv/link/bin/tool"] }));
  refused(res, "not_root_owned");
  // …and the very same binary through its real path is fine.
  writeFileSync(join(dir, "etc/crow/admin/policy.json"), JSON.stringify(policyFor([
    { id: "real", program: "/srv/real/bin/tool", args: [], timeout_s: 60 },
  ])));
  assert.equal(codeOf(call(dir, runApproved({ argv: ["/srv/real/bin/tool"] }))), "ok");
});

test("program chain: a group- or world-writable directory on the path is not_root_owned", () => {
  const dir = newRoot();
  const logical = "/usr/local/bin/tool";
  putScript(dir, logical, SHELL_TRUE);
  writeFileSync(join(dir, "etc/crow/admin/policy.json"), JSON.stringify(policyFor([
    { id: "w", program: logical, args: [], timeout_s: 60 },
  ])));
  chmodSync(join(dir, "usr/local/bin"), 0o777);
  refused(call(dir, runApproved({ argv: [logical] })), "not_root_owned");
  chmodSync(join(dir, "usr/local/bin"), 0o775);
  refused(call(dir, runApproved({ argv: [logical] })), "not_root_owned");
  chmodSync(join(dir, "usr/local/bin"), 0o755);
  assert.equal(codeOf(call(dir, runApproved({ argv: [logical] }))), "ok");
});

test("program chain: a program that does not exist is not_root_owned", () => {
  const dir = newRoot({ secret: null });
  writeFileSync(join(dir, "etc/crow/admin/policy.json"), JSON.stringify(policyFor([
    { id: "gone", program: "/usr/bin/not-here", args: [], timeout_s: 60 },
  ])));
  refused(call(dir, runApproved({ argv: ["/usr/bin/not-here"] })), "not_root_owned");
});

test("policy: an unknown bot, an unknown program and a relative program are not_allowed", () => {
  const dir = newRoot();
  const entry = command(dir, [lit("restart")]);
  putScript(dir, "/usr/bin/other", SHELL_TRUE);  // exists and verifies: only the policy refuses it
  writeFileSync(join(dir, "etc/crow/admin/policy.json"), JSON.stringify(policyFor([entry])));
  refused(call(dir, runApproved({ argv: ["/usr/bin/other"], bot: BOT })), "not_allowed");
  refused(call(dir, runApproved({ argv: ["true"], bot: BOT })), "not_allowed");
  assert.equal(codeOf(call(dir, runApproved({ argv: [entry.program, "restart"], bot: OTHER_BOT }))), "not_allowed");
  assert.equal(codeOf(call(dir, runApproved({ argv: [entry.program, "restart"] }))), "ok");
});

test("policy: the four fixed patterns accept their own values and the command runs", () => {
  const dir = newRoot();
  const entry = command(dir, [lit("restart"), pattern("unit"), pattern("port"), pattern("integer"), pattern("ipv4")]);
  writeFileSync(join(dir, "etc/crow/admin/policy.json"), JSON.stringify(policyFor([entry])));
  const argv = [entry.program, "restart", "crow-gateway.service", "8080", "3", "192.0.2.10"];
  const res = call(dir, runApproved({ argv }));
  assert.equal(codeOf(res), "ok", res.stderr);
  assert.equal(res.json.exit, 0);
});

test("policy: an argument that fails its shape, an extra argument or a leading dash a pattern cannot name are not_allowed", () => {
  const dir = newRoot();
  const cases = [
    [lit("restart"), pattern("unit")],
    [pattern("integer")],
    [pattern("ipv4")],
    [pattern("port")],
    [lit("restart")],
    [lit("restart"), pattern("port")],
  ];
  const entries = cases.map((shapes) => command(dir, shapes));
  writeFileSync(join(dir, "etc/crow/admin/policy.json"), JSON.stringify(policyFor(entries)));
  const [unit, integer, ipv4, port, count, dash] = entries;
  const bad = [
    [unit, "crow gateway.service"],   // a space is not a unit name
    [unit, "-x.service"],             // a leading dash a pattern may not name
    [integer, "12a"],
    [integer, "-1"],
    [ipv4, "999.1.1.1"],
    [ipv4, "192.0.2"],
    [port, "70000"],
    [port, "0"],
    [port, "8080x"],
    [count, "restart", "extra"],
    [count, "restarted"],
    [dash, "--force"],
  ];
  for (const [entry, ...args] of bad) {
    const res = call(dir, runApproved({ argv: [entry.program, ...args] }));
    refused(res, "not_allowed");
  }
});

test("policy: a leading dash named by lit or enum is allowed", async () => {
  await freshStep();
  const dir = newRoot();
  const byLit = command(dir, [lit("-v"), lit("status")]);
  const byEnum = command(dir, [oneOf("--now", "--no-block"), lit("status")]);
  writeFileSync(join(dir, "etc/crow/admin/policy.json"), JSON.stringify(policyFor([byLit, byEnum])));
  assert.equal(codeOf(call(dir, runApproved({ argv: [byLit.program, "-v", "status"], code: totpAt(0) }))), "ok");
  assert.equal(codeOf(call(dir, runApproved({ argv: [byEnum.program, "--now", "status"], code: totpAt(1) }))), "ok");
  refused(call(dir, runApproved({ argv: [byEnum.program, "--later", "status"] })), "not_allowed");
});

test("totp: the previous, current and next step are each accepted once, then the step is code_reused", async () => {
  await freshStep();
  const dir = newRoot();
  const entry = command(dir, []);
  writeFileSync(join(dir, "etc/crow/admin/policy.json"), JSON.stringify(policyFor([entry])));
  for (const offset of [-1, 0, 1]) {
    const res = call(dir, runApproved({ argv: [entry.program], code: totpAt(offset) }));
    assert.equal(codeOf(res), "ok", `offset ${offset}: ${res.stderr}`);
  }
  refused(call(dir, runApproved({ argv: [entry.program], code: totpAt(-1) })), "code_reused");
});

test("totp: a wrong code and a missing code are bad_code", () => {
  const dir = newRoot();
  const entry = command(dir, []);
  writeFileSync(join(dir, "etc/crow/admin/policy.json"), JSON.stringify(policyFor([entry])));
  const right = totpAt(0);
  const wrong = String((Number(right) + 1) % 1e6).padStart(6, "0");
  refused(call(dir, runApproved({ argv: [entry.program], code: wrong })), "bad_code");
  refused(call(dir, runApproved({ argv: [entry.program], code: "00000" })), "bad_code");
  refused(call(dir, withoutTotp(runApproved({ argv: [entry.program] }))), "bad_code");
  // …and the helper still accepts the real code afterwards.
  assert.equal(codeOf(call(dir, runApproved({ argv: [entry.program], code: right }))), "ok");
});

test("kill: the kill flag refuses a run before every other check", () => {
  const dir = newRoot({ kill: true });
  // No policy, no key, an over-long argv: the answer is still the kill switch.
  refused(call(dir, runApproved({ argv: ["/usr/bin/true", "x".repeat(300)] })), "killed");
  refused(call(dir, runApproved({ argv: [] })), "killed");
  assert.deepEqual(call(dir, { v: 1, verb: "status", req: {} }).json, { ok: true, killed: true });
});

test("kill: turning the switch off needs a valid code; turning it on needs none", async () => {
  await freshStep();
  const dir = newRoot();
  const entry = command(dir, []);
  writeFileSync(join(dir, "etc/crow/admin/policy.json"), JSON.stringify(policyFor([entry])));
  assert.deepEqual(call(dir, { v: 1, verb: "kill", req: { on: true } }).json, { ok: true, killed: true });
  refused(call(dir, runApproved({ argv: [entry.program] })), "killed");
  refused(call(dir, { v: 1, verb: "kill", req: { on: false } }), "bad_code");
  assert.deepEqual(call(dir, { v: 1, verb: "status", req: {} }).json, { ok: true, killed: true });
  assert.deepEqual(call(dir, { v: 1, verb: "kill", req: { on: false, totp: totpAt(0) } }).json, { ok: true, killed: false });
  assert.equal(codeOf(call(dir, runApproved({ argv: [entry.program], code: totpAt(1) }))), "ok");
});

test("single use: the same request_id twice is used", async () => {
  await freshStep();
  const dir = newRoot();
  const entry = command(dir, []);
  writeFileSync(join(dir, "etc/crow/admin/policy.json"), JSON.stringify(policyFor([entry])));
  const request = requestId();
  assert.equal(codeOf(call(dir, runApproved({ argv: [entry.program], request, code: totpAt(0) }))), "ok");
  refused(call(dir, runApproved({ argv: [entry.program], request, code: totpAt(1) })), "used");
});

test("expiry: an expires_at in the past is expired", () => {
  const dir = newRoot();
  const entry = command(dir, []);
  writeFileSync(join(dir, "etc/crow/admin/policy.json"), JSON.stringify(policyFor([entry])));
  refused(call(dir, runApproved({ argv: [entry.program], expires: nowS() - 10 })), "expired");
});

test("run: a clean command returns exit 0, both streams and ms", () => {
  const dir = newRoot();
  const entry = command(dir, []);
  writeFileSync(join(dir, "etc/crow/admin/policy.json"), JSON.stringify(policyFor([entry])));
  const res = call(dir, runApproved({ argv: [entry.program] }));
  assert.equal(codeOf(res), "ok", res.stderr);
  assert.equal(res.json.exit, 0);
  assert.equal(res.json.stdout, "");
  assert.equal(res.json.stderr, "");
  assert.equal(res.json.truncated, false);
  assert.equal(typeof res.json.ms, "number");
  assert.deepEqual(Object.keys(res.json).sort(), ["exit", "ms", "ok", "stderr", "stdout", "truncated"]);
});

test("run: output over 8 KiB is capped at 8,192 bytes per stream and truncated:true", () => {
  const dir = newRoot();
  const entry = command(dir, [], {
    body: [
      "#!/bin/sh",
      "n=0",
      "while [ \"$n\" -lt 8193 ]; do printf y; printf z >&2; n=$((n + 1)); done",
      "exit 0",
      "",
    ].join("\n"),
  });
  writeFileSync(join(dir, "etc/crow/admin/policy.json"), JSON.stringify(policyFor([entry])));
  const res = call(dir, runApproved({ argv: [entry.program] }));
  assert.equal(codeOf(res), "ok", res.stderr);
  assert.equal(res.json.truncated, true);
  assert.equal(Buffer.byteLength(res.json.stdout, "utf8"), 8192);
  assert.equal(Buffer.byteLength(res.json.stderr, "utf8"), 8192);
});

test("run: a non-zero exit is reported, not refused", () => {
  const dir = newRoot();
  const entry = command(dir, [], { body: "#!/bin/sh\nexit 3\n" });
  writeFileSync(join(dir, "etc/crow/admin/policy.json"), JSON.stringify(policyFor([entry])));
  const res = call(dir, runApproved({ argv: [entry.program] }));
  assert.equal(codeOf(res), "ok", res.stderr);
  assert.equal(res.json.exit, 3);
});

test("run: a command over its timeout_s is timeout", () => {
  const dir = newRoot();
  const entry = command(dir, [], { timeout: 1, body: "#!/bin/sh\nsleep 30\nexit 0\n" });
  writeFileSync(join(dir, "etc/crow/admin/policy.json"), JSON.stringify(policyFor([entry])));
  const started = Date.now();
  refused(call(dir, runApproved({ argv: [entry.program] })), "timeout");
  assert.ok(Date.now() - started < 20_000, "the helper must not wait for the command");
});

test("policy-get: returns the root-owned policy", () => {
  const dir = newRoot();
  const entry = command(dir, [lit("restart")]);
  const policy = policyFor([entry], { packages: true });
  writeFileSync(join(dir, "etc/crow/admin/policy.json"), JSON.stringify(policy));
  const res = call(dir, { v: 1, verb: "policy-get", req: {} });
  assert.equal(codeOf(res), "ok", res.stderr);
  assert.deepEqual(res.json.policy.bots[BOT].commands, [entry]);
  assert.equal(res.json.policy.bots[BOT].packages, true);
});

/* ======================================================== Task 2: the package verbs */

const APT_SIM = {
  plain: [
    "Inst alpha (1.0 archive [amd64])",
    "Inst beta [0.9] (1.0 archive [amd64])",
    "Conf alpha (1.0 archive [amd64])",
    "Conf beta (1.0 archive [amd64])",
    "",
  ].join("\n"),
  changed: "Inst alpha (1.1 archive [amd64])\n",
  removal: "Inst alpha (1.0 archive [amd64])\nRemv gamma [1.0]\n",
  downgrade: "Inst beta [2.0] (1.0 archive [amd64])\n",
};

const shellQuote = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;

/**
 * /usr/bin/apt-get as a fixture. It records every call (argv + DEBIAN_FRONTEND) in
 * <dir>/apt-calls.log and echoes the same line on stdout, so a test can see both what
 * the helper returned and what it actually ran.
 */
function putAptFixture(dir, simulate) {
  const log = join(dir, "apt-calls.log");
  const body = [
    "#!/bin/sh",
    `LOG=${shellQuote(log)}`,
    "emit() {",
    '  line="ARGV"',
    '  for a in "$@"; do line="$line [$a]"; done',
    '  line="$line DEBIAN_FRONTEND=${DEBIAN_FRONTEND-unset}"',
    '  printf \'%s\\n\' "$line" >> "$LOG"',
    '  printf \'%s\\n\' "$line"',
    "}",
    'emit "$@"',
    'if [ "$1" = "-s" ]; then',
    "cat <<'CROW_APT_SIM'",
    simulate.replace(/\n$/, ""),
    "CROW_APT_SIM",
    "fi",
    "exit 0",
    "",
  ].join("\n");
  putScript(dir, "/usr/bin/apt-get", body);
  return log;
}

const aptCalls = (log) => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : []);

const pkgSimulate = (packages, bot = BOT) => ({ v: 1, verb: "pkg-simulate", req: { bot_id: bot, packages } });
const pkgInstall = (packages, hash, { bot = BOT, code = totpAt(0), request = requestId(), expires = nowS() + 60 } = {}) => ({
  v: 1, verb: "pkg-install", req: { request_id: request, bot_id: bot, packages, plan_hash: hash, totp: code, expires_at: expires },
});
const pkgRefresh = ({ bot = BOT, code = totpAt(0), request = requestId(), expires = nowS() + 60 } = {}) => ({
  v: 1, verb: "pkg-refresh", req: { request_id: request, bot_id: bot, totp: code, expires_at: expires },
});

test("pkg: a name that fails the regex is bad_request and 17 names are too_long", () => {
  const dir = newRoot({ policy: policyFor([], { packages: true }) });
  putAptFixture(dir, APT_SIM.plain);
  for (const name of ["Foo", "-x", "a b", "", "a".repeat(64), "pkg:armhf", "pkg:", "pkg:amd64:amd64", "é"]) {
    refused(call(dir, pkgSimulate([name])), "bad_request");
  }
  refused(call(dir, { v: 1, verb: "pkg-simulate", req: { bot_id: BOT, packages: "alpha" } }), "bad_request");
  refused(call(dir, pkgSimulate(Array.from({ length: 17 }, (_, i) => `pkg${i}`))), "too_long");
  // 16 is the ceiling, and the 16-name request is the simulate's, not the limit's.
  assert.equal(codeOf(call(dir, pkgSimulate(Array.from({ length: 16 }, (_, i) => `pkg${i}`)))), "ok");
});

test("pkg-simulate: an install and an upgrade are planned and the hash is stable", () => {
  const dir = newRoot({ policy: policyFor([], { packages: true }) });
  putAptFixture(dir, APT_SIM.plain);
  const first = call(dir, pkgSimulate(["alpha", "beta"]));
  assert.equal(codeOf(first), "ok", first.stderr);
  assert.deepEqual(first.json.plan.install, [{ name: "alpha", version: "1.0", arch: "amd64" }]);
  assert.deepEqual(first.json.plan.upgrade, [{ name: "beta", version: "1.0", arch: "amd64" }]);
  assert.deepEqual(first.json.plan.remove, []);
  assert.deepEqual(first.json.plan.downgrade, []);
  assert.match(first.json.plan_hash, /^[0-9a-f]{64}$/);
  const second = call(dir, pkgSimulate(["alpha", "beta"]));
  assert.equal(second.json.plan_hash, first.json.plan_hash, "the same plan hashes the same");
});

test("pkg-simulate: a removal is denied", () => {
  const dir = newRoot({ policy: policyFor([], { packages: true }) });
  putAptFixture(dir, APT_SIM.removal);
  refused(call(dir, pkgSimulate(["alpha", "gamma"])), "denied");
});

test("pkg-simulate: a downgrade is denied", () => {
  const dir = newRoot({ policy: policyFor([], { packages: true }) });
  putAptFixture(dir, APT_SIM.downgrade);
  refused(call(dir, pkgSimulate(["beta"])), "denied");
});

test("pkg-install: runs exactly the fixed install command line with DEBIAN_FRONTEND", async () => {
  await freshStep();
  const dir = newRoot({ policy: policyFor([], { packages: true }) });
  const log = putAptFixture(dir, APT_SIM.plain);
  const hash = call(dir, pkgSimulate(["alpha", "beta"])).json.plan_hash;
  const res = call(dir, pkgInstall(["alpha", "beta"], hash, { code: totpAt(0) }));
  assert.equal(codeOf(res), "ok", res.stderr);
  assert.equal(res.json.exit, 0);

  const calls = aptCalls(log).map((line) => ({ argv: recordedArgv(line), line }));
  assert.equal(calls.length, 3, "the card's simulate, then the run's re-simulate and install");
  assert.deepEqual(calls[0].argv, ["-s", "install", "--no-remove", "alpha", "beta"]);
  assert.deepEqual(calls[1].argv, ["-s", "install", "--no-remove", "alpha", "beta"]);
  assert.deepEqual(calls[2].argv, ["install", "-y", "--no-remove", "-o", "Dpkg::Options::=--force-confold", "alpha=1.0", "beta=1.0"]);
  for (const c of calls) assert.match(c.line, /DEBIAN_FRONTEND=noninteractive$/);
});

test("pkg-install: a plan that changed between the card and the run is plan_changed (Review Focus 2)", async () => {
  await freshStep();
  const dir = newRoot({ policy: policyFor([], { packages: true }) });
  const log = putAptFixture(dir, APT_SIM.plain);
  const hash = call(dir, pkgSimulate(["alpha"])).json.plan_hash;
  // A mirror sync (or the bot's own earlier pkg-refresh) moves the candidate version.
  putAptFixture(dir, APT_SIM.changed);
  refused(call(dir, pkgInstall(["alpha"], hash, { code: totpAt(0) })), "plan_changed");
  const calls = aptCalls(log).map((line) => recordedArgv(line));
  assert.ok(calls.length >= 1, "the helper re-simulated");
  for (const argv of calls) assert.equal(argv[0], "-s", "nothing was installed");
});

test("pkg-refresh: runs exactly apt-get update and needs a valid code", async () => {
  await freshStep();
  const dir = newRoot({ policy: policyFor([], { packages: true }) });
  const log = putAptFixture(dir, APT_SIM.plain);
  refused(call(dir, withoutTotp(pkgRefresh())), "bad_code");
  assert.deepEqual(aptCalls(log), [], "no totp, no apt");
  const res = call(dir, pkgRefresh({ code: totpAt(0) }));
  assert.equal(codeOf(res), "ok", res.stderr);
  const calls = aptCalls(log).map((line) => ({ argv: recordedArgv(line), line }));
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].argv, ["update"]);
  assert.match(calls[0].line, /DEBIAN_FRONTEND=noninteractive$/);
});

test("pkg: a bot whose policy has packages:false is pkg_not_granted for all three verbs", async () => {
  await freshStep();
  const dir = newRoot({ policy: policyFor([], { packages: false }) });
  const log = putAptFixture(dir, APT_SIM.plain);
  refused(call(dir, pkgSimulate(["alpha"])), "pkg_not_granted");
  refused(call(dir, pkgInstall(["alpha"], "a".repeat(64), { code: totpAt(0) })), "pkg_not_granted");
  refused(call(dir, pkgRefresh({ code: totpAt(1) })), "pkg_not_granted");
  assert.deepEqual(aptCalls(log), [], "no apt call for a bot without the grant");
});

/**
 * /usr/bin/apt-get as a fixture that FAILS: it records every call like putAptFixture,
 * then prints each of `messages` on `stream` and exits `status`. Used for the shapes
 * apt prints when a name cannot be found, and for a failure that is not one of them.
 */
function putFailingApt(dir, messages, { status = 100, stream = "stderr" } = {}) {
  const log = join(dir, "apt-calls.log");
  const fd = stream === "stdout" ? 1 : 2;
  const body = [
    "#!/bin/sh",
    `LOG=${shellQuote(log)}`,
    'line="ARGV"',
    'for a in "$@"; do line="$line [$a]"; done',
    'printf \'%s\\n\' "$line" >> "$LOG"',
    ...messages.map((message) => `printf '%s\\n' ${shellQuote(message)} >&${fd}`),
    `exit ${status}`,
    "",
  ].join("\n");
  putScript(dir, "/usr/bin/apt-get", body);
  return log;
}

test("pkg: packages:false and a bot the policy does not name are pkg_not_granted for every verb", async () => {
  await freshStep();
  // This root has no /usr/bin/apt-get at all: the grant is decided before the
  // program chain, so a bot without it learns nothing about this machine.
  const denied = newRoot({ policy: policyFor([], { packages: false }) });
  refused(call(denied, pkgSimulate(["alpha"])), "pkg_not_granted");
  const installDenied = call(denied, pkgInstall(["alpha"], "a".repeat(64), { code: totpAt(0) }));
  refused(installDenied, "pkg_not_granted");
  assert.equal(installDenied.stderr.trim(), "crow-admin: pkg_not_granted: this bot may not install software");
  refused(call(denied, pkgRefresh({ code: totpAt(1) })), "pkg_not_granted");

  // A bot with no policy entry at all has no grant either, whatever another bot has.
  const absent = newRoot({ policy: policyFor([], { packages: true }) });
  putAptFixture(absent, APT_SIM.plain);
  refused(call(absent, pkgSimulate(["alpha"], OTHER_BOT)), "pkg_not_granted");
  refused(call(absent, pkgInstall(["alpha"], "a".repeat(64), { bot: OTHER_BOT, code: totpAt(0) })), "pkg_not_granted");
  refused(call(absent, pkgRefresh({ bot: OTHER_BOT, code: totpAt(1) })), "pkg_not_granted");
  // …and the bot the policy does grant is unaffected on the same root.
  assert.equal(codeOf(call(absent, pkgSimulate(["alpha"]))), "ok");
});

test("run-approved: a bot without the package grant is still not_allowed for a command", () => {
  const dir = newRoot({ secret: null });
  const entry = command(dir, []);
  // The program exists and verifies; only the bot's command list is missing it.
  writeFileSync(join(dir, "etc/crow/admin/policy.json"), JSON.stringify(policyFor([], { packages: false })));
  const res = call(dir, runApproved({ argv: [entry.program] }));
  refused(res, "not_allowed");
  assert.equal(res.stderr.trim(), "crow-admin: not_allowed: the request is outside this bot's policy");
});

test("pkg: apt's 'Unable to locate package' is pkg_unavailable from pkg-simulate and pkg-install", async () => {
  await freshStep();
  const dir = newRoot({ policy: policyFor([], { packages: true }) });
  putFailingApt(dir, ["E: Unable to locate package nosuch"], { status: 100 });
  const simulate = call(dir, pkgSimulate(["nosuch"]));
  refused(simulate, "pkg_unavailable");
  assert.equal(
    simulate.stderr.trim(),
    "crow-admin: pkg_unavailable: that software is not available from this machine's sources",
  );
  // pkg-install re-simulates, so a name that is gone answers the same way.
  refused(call(dir, pkgInstall(["nosuch"], "a".repeat(64), { code: totpAt(0) })), "pkg_unavailable");
});

test("pkg: apt's 'has no installation candidate' (on stdout) is pkg_unavailable", () => {
  const dir = newRoot({ policy: policyFor([], { packages: true }) });
  putFailingApt(dir, ["E: Package 'x' has no installation candidate"], { stream: "stdout" });
  refused(call(dir, pkgSimulate(["x"])), "pkg_unavailable");
});

test("pkg: a simulate failure that is not a missing package stays failed", () => {
  const dir = newRoot({ policy: policyFor([], { packages: true }) });
  putFailingApt(dir, [
    "E: Could not get lock /var/lib/dpkg/lock-frontend. It is held by process 1234 (apt-get)",
    "E: Unable to acquire the dpkg frontend lock (/var/lib/dpkg/lock-frontend), is another process using it?",
  ], { status: 100 });
  refused(call(dir, pkgSimulate(["alpha"])), "failed");
});

/* ============================================ concurrent helpers (the state lock) */

// Imported here, beside the only tests that need it: eight helpers in flight at once
// need the async spawner, not the blocking one every test above uses.
const { spawn } = await import("node:child_process");
const { readdirSync } = await import("node:fs");

/**
 * One helper, started but not yet asked anything: the request line only goes down its
 * stdin when send() is called, so the caller decides exactly when it decides.
 */
function helperAtOnce(dir) {
  const child = spawn(PY, ["-I", "-S", HELPER, "--selftest-root", dir, "--stdio"], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  // A helper that died early gives EPIPE here; that is reported by done, not thrown.
  child.stdin.on("error", () => {});
  const started = new Promise((resolve) => child.on("spawn", resolve));
  const done = new Promise((resolve) => {
    child.on("error", () => resolve({ status: null, stdout, stderr, lines: [], json: null }));
    child.on("close", (status) => {
      const lines = stdout.split("\n").filter((l) => l.trim() !== "");
      let json = null;
      if (lines.length) {
        try {
          json = JSON.parse(lines[lines.length - 1]);
        } catch {
          json = null;
        }
      }
      resolve({ status, stdout, stderr, lines, json });
    });
  });
  return {
    started,
    done,
    send(request) {
      child.stdin.end(`${JSON.stringify(request)}\n`);
    },
  };
}

/**
 * `count` helpers, all already running and waiting for their one line, so the whole
 * batch decides together: exactly the overlap systemd's Accept=yes produces. Asking
 * them one after another would let each finish before the next started, and the race
 * under test would never happen.
 */
async function helpersAtOnce(dir, count) {
  const helpers = Array.from({ length: count }, () => helperAtOnce(dir));
  await Promise.all(helpers.map((helper) => helper.started));
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  return helpers;
}

/** A command entry whose program appends exactly one line to `log` every time it runs. */
function countingEntry(dir, log) {
  return command(dir, [], {
    body: ["#!/bin/sh", `printf 'ran\\n' >> ${shellQuote(log)}`, "exit 0", ""].join("\n"),
  });
}

/**
 * A long (valid) step ledger, so the code check's read-modify-write window is tens of
 * milliseconds wide instead of the microseconds it takes to notice an absent file.
 * Eight helpers released together are then really inside that window at once — the
 * overlap the lock exists for — rather than eight calls that quietly queue up.
 */
function seedStepLedger(dir) {
  const steps = Array.from({ length: 90_000 }, (_, index) => 40_000 + index);
  writeFileSync(
    join(dir, "var/lib/crow-admin/totp-last-step"),
    JSON.stringify({ last_step: steps[steps.length - 1], steps }),
    { mode: 0o600 },
  );
}

const linesIn = (log) => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).length : 0);

test("concurrency: 8 helpers with one code and one request_id run the command exactly once", async () => {
  await freshStep();
  const dir = newRoot();
  seedStepLedger(dir);
  const log = join(dir, "runs.log");
  const entry = countingEntry(dir, log);
  writeFileSync(join(dir, "etc/crow/admin/policy.json"), JSON.stringify(policyFor([entry])));
  const code = totpAt(0);
  const request = requestId();

  const helpers = await helpersAtOnce(dir, 8);
  for (const helper of helpers) helper.send(runApproved({ argv: [entry.program], code, request }));
  const answers = (await Promise.all(helpers.map((helper) => helper.done))).map(codeOf);

  assert.equal(answers.filter((a) => a === "ok").length, 1, `exactly one answers ok: ${answers.join(",")}`);
  for (const answer of answers) {
    assert.ok(answer === "ok" || answer === "code_reused" || answer === "used", `unexpected answer: ${answer}`);
  }
  // The step and the id are each accepted once, so the command runs once.
  assert.equal(linesIn(log), 1, `the command ran ${linesIn(log)} times`);
  // …and the claim itself is one atomic create, so there is exactly one claim file.
  assert.deepEqual(readdirSync(join(dir, "var/lib/crow-admin/req")), [request]);
});

test("concurrency: 8 helpers with one code and eight request_ids give exactly one ok", async () => {
  await freshStep();
  const dir = newRoot();
  seedStepLedger(dir);
  const log = join(dir, "runs.log");
  const entry = countingEntry(dir, log);
  writeFileSync(join(dir, "etc/crow/admin/policy.json"), JSON.stringify(policyFor([entry])));
  const code = totpAt(0);
  const requests = Array.from({ length: 8 }, () => requestId());
  assert.equal(new Set(requests).size, 8, "eight different request ids");

  const helpers = await helpersAtOnce(dir, 8);
  helpers.forEach((helper, index) => helper.send(runApproved({ argv: [entry.program], code, request: requests[index] })));
  const answers = (await Promise.all(helpers.map((helper) => helper.done))).map(codeOf);

  assert.equal(answers.filter((a) => a === "ok").length, 1, `exactly one answers ok: ${answers.join(",")}`);
  for (const answer of answers) {
    // The id is fresh every time, so only the code can be the loser.
    assert.ok(answer === "ok" || answer === "code_reused", `unexpected answer: ${answer}`);
  }
  assert.equal(linesIn(log), 1, `the command ran ${linesIn(log)} times`);
});

test("concurrency: a symlinked STATE/lock is failed, never a lock", async () => {
  await freshStep();
  const dir = newRoot();
  const entry = command(dir, []);
  writeFileSync(join(dir, "etc/crow/admin/policy.json"), JSON.stringify(policyFor([entry])));
  // A file someone else aimed the lock at: O_NOFOLLOW refuses it, and no verb that
  // verifies a code proceeds without the lock.
  const target = join(dir, "elsewhere");
  writeFileSync(target, "", { mode: 0o600 });
  symlinkSync(target, join(dir, "var/lib/crow-admin/lock"));

  refused(call(dir, runApproved({ argv: [entry.program], code: totpAt(0) })), "failed");
  refused(call(dir, { v: 1, verb: "kill", req: { on: false, totp: totpAt(0) } }), "failed");
});

/* ================================ round 1 review fixes (appended, PR #276) ===== */

/**
 * The pinned clock: the helper reads `CROW_ADMIN_TEST_NOW` only in its selftest mode
 * and refuses it for a root euid, exactly like the fake-euid hook. It exists so a
 * lockout window and a backwards clock jump can be tested without waiting an hour.
 */
const CLOCK = (epoch) => ({ CROW_ADMIN_TEST_NOW: String(epoch) });

/** The code for the step that contains `epoch` (the helper's window is ±1 step). */
const totpForEpoch = (epoch, secret = SECRET) => totpForCounter(secret, Math.floor(epoch / (STEP_MS / 1000)));

/** A six-digit code that is not any of the three steps around `epoch`. */
function wrongFor(epoch, secret = SECRET) {
  const step = Math.floor(epoch / (STEP_MS / 1000));
  const good = new Set([-1, 0, 1].map((offset) => totpForCounter(secret, step + offset)));
  for (let n = 0; n < 1e6; n++) {
    const candidate = String(n).padStart(6, "0");
    if (!good.has(candidate)) return candidate;
  }
  throw new Error("no code is wrong?");
}

const killFlag = (dir) => join(dir, "etc/crow/admin/disabled");
const badCodeLedger = (dir) => join(dir, "var/lib/crow-admin/bad-codes");

/** One helper, started and waiting for its line, with its own environment. */
function helperInEnv(dir, env) {
  const child = spawn(PY, ["-I", "-S", HELPER, "--selftest-root", dir, "--stdio"], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...env },
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  child.stdin.on("error", () => {});
  const started = new Promise((resolve) => child.on("spawn", resolve));
  const done = new Promise((resolve) => {
    child.on("close", (status) => {
      const lines = stdout.split("\n").filter((l) => l.trim() !== "");
      let json = null;
      if (lines.length) {
        try {
          json = JSON.parse(lines[lines.length - 1]);
        } catch {
          json = null;
        }
      }
      resolve({ status, stdout, stderr, lines, json });
    });
  });
  return { started, done, send: (request) => child.stdin.end(`${JSON.stringify(request)}\n`) };
}

/* ------------------------------------------- 1: the bad-code ledger and lockout */

test("lockout: five wrong codes turn the kill switch on, and the correct code then answers locked", () => {
  const epoch = nowS();
  const dir = newRoot();
  const entry = command(dir, []);
  writeFileSync(join(dir, "etc/crow/admin/policy.json"), JSON.stringify(policyFor([entry])));
  const wrong = wrongFor(epoch);

  for (let index = 0; index < 5; index++) {
    refused(call(dir, runApproved({ argv: [entry.program], code: wrong, expires: epoch + 60 }), { env: CLOCK(epoch) }), "bad_code");
  }
  // The fifth failure turned the kill switch on…
  assert.ok(existsSync(killFlag(dir)), "the lockout writes the kill flag");
  assert.deepEqual(call(dir, { v: 1, verb: "status", req: {} }, { env: CLOCK(epoch) }).json, { ok: true, killed: true });

  // …and the correct code is not even compared: the answer is `locked`.
  const locked = call(dir, runApproved({ argv: [entry.program], code: totpForEpoch(epoch), expires: epoch + 60 }), { env: CLOCK(epoch) });
  refused(locked, "locked");
  assert.equal(
    locked.stderr.trim(),
    "crow-admin: locked: too many wrong admin codes; admin commands are stopped for an hour",
  );
});

test("lockout: after the hour the correct code is accepted again (the ledger is in STATE, not in memory)", () => {
  const epoch = nowS();
  const dir = newRoot();
  const entry = command(dir, []);
  writeFileSync(join(dir, "etc/crow/admin/policy.json"), JSON.stringify(policyFor([entry])));
  const wrong = wrongFor(epoch);
  for (let index = 0; index < 5; index++) {
    refused(call(dir, runApproved({ argv: [entry.program], code: wrong, expires: epoch + 60 }), { env: CLOCK(epoch) }), "bad_code");
  }
  // Inside the hour even the right code is locked (a fresh helper process every call).
  const inside = epoch + 3599;
  refused(call(dir, runApproved({ argv: [entry.program], code: totpForEpoch(inside), expires: inside + 50 }), { env: CLOCK(inside) }), "locked");
  // One second past the hour the lockout is over: `kill off` needs the code and takes it.
  const later = epoch + 3601;
  const res = call(dir, { v: 1, verb: "kill", req: { on: false, totp: totpForEpoch(later) } }, { env: CLOCK(later) });
  assert.deepEqual(res.json, { ok: true, killed: false }, res.stderr);
  assert.ok(!existsSync(killFlag(dir)), "the accepted code turned the switch off again");
});

test("lockout: failures older than fifteen minutes do not count toward the five", () => {
  const epoch = nowS();
  const dir = newRoot();
  const entry = command(dir, []);
  writeFileSync(join(dir, "etc/crow/admin/policy.json"), JSON.stringify(policyFor([entry])));
  const wrong = wrongFor(epoch);
  for (let index = 0; index < 4; index++) {
    refused(call(dir, runApproved({ argv: [entry.program], code: wrong, expires: epoch + 60 }), { env: CLOCK(epoch) }), "bad_code");
  }
  // Four more, 901 seconds later: the first four have fallen out of the window, so
  // the ledger holds four and no lockout trips.
  const later = epoch + 901;
  for (let index = 0; index < 4; index++) {
    refused(call(dir, runApproved({ argv: [entry.program], code: wrong, expires: later + 60 }), { env: CLOCK(later) }), "bad_code");
  }
  assert.ok(!existsSync(killFlag(dir)), "eight failures spread over the window's edge are not five");
  assert.equal(codeOf(call(dir, runApproved({ argv: [entry.program], code: totpForEpoch(later), expires: later + 60 }), { env: CLOCK(later) })), "ok");
});

test("lockout: 16 helpers failing at once record at most five failures and the lockout holds", async () => {
  const epoch = nowS();
  const dir = newRoot();
  const entry = command(dir, []);
  writeFileSync(join(dir, "etc/crow/admin/policy.json"), JSON.stringify(policyFor([entry])));
  const wrong = wrongFor(epoch);

  const helpers = Array.from({ length: 16 }, () => helperInEnv(dir, CLOCK(epoch)));
  await Promise.all(helpers.map((helper) => helper.started));
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  for (const helper of helpers) {
    helper.send(runApproved({ argv: [entry.program], code: wrong, expires: epoch + 60 }));
  }
  const answers = (await Promise.all(helpers.map((helper) => helper.done))).map(codeOf);
  for (const answer of answers) {
    assert.ok(answer === "bad_code" || answer === "locked", `unexpected answer: ${answer} (${answers.join(",")})`);
  }

  // The ledger is written under the one STATE lock, so overlapping helpers can
  // neither lose a failure nor count one twice, and it never grows past the limit.
  const ledger = JSON.parse(readFileSync(badCodeLedger(dir), "utf8"));
  assert.ok(ledger.failures.length <= 5, `failures recorded: ${ledger.failures.length} ${JSON.stringify(ledger)}`);
  assert.ok(ledger.failures.length >= 1, "the failures were recorded at all");
  assert.ok(ledger.locked_until > epoch, `locked_until: ${ledger.locked_until}`);
  assert.ok(existsSync(killFlag(dir)), "the lockout writes the kill flag");

  // …and the lockout holds afterwards, whatever the racing helpers did.
  refused(call(dir, runApproved({ argv: [entry.program], code: totpForEpoch(epoch), expires: epoch + 60 }), { env: CLOCK(epoch) }), "locked");
});

test("the pinned test clock is refused outside the selftest mode and for a root euid", () => {
  // A live helper (no --selftest-root) always reads the real clock.
  const live = spawnSync(PY, ["-I", "-S", HELPER, "--stdio"], {
    input: '{"v":1,"verb":"status","req":{}}\n',
    encoding: "utf8",
    timeout: 60_000,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", CROW_ADMIN_TEST_NOW: "1700000000" },
  });
  assert.equal(live.status, 2, live.stderr);
  assert.equal(live.stdout, "");
  // …and the selftest mode cannot be combined with a root euid.
  const dir = newRoot();
  const asRoot = call(dir, { v: 1, verb: "status", req: {} }, { env: { ...CLOCK(1700000000), CROW_ADMIN_FAKE_EUID: "0" } });
  assert.equal(asRoot.status, 2, asRoot.stderr);
  assert.equal(asRoot.stdout, "");
});

/* ------------------------------------ 2: the program path must be in normal form */

test("deny list: a program path that is not already in its normal form is bad_request", () => {
  const dir = newRoot();
  const bashEntry = { id: "deny-bash", program: "/usr/bin/bash", args: [], timeout_s: 60 };
  putScript(dir, "/usr/bin/bash", SHELL_TRUE);
  const tool = command(dir, []);
  writeFileSync(join(dir, "etc/crow/admin/policy.json"), JSON.stringify(policyFor([bashEntry, tool])));

  // The four shapes named in the review, with the policy naming /usr/bin/bash.
  for (const raw of ["/usr/bin/bash/", "/usr/bin/bash/.", "/usr//bin/bash", "/usr/bin/../bin/bash"]) {
    const res = call(dir, runApproved({ argv: [raw] }));
    refused(res, "bad_request");
    assert.ok(!res.stderr.includes("bash"), "a refusal never echoes the request");
  }

  // …and the same shapes of a program the policy legitimately allows: without the
  // shape check each of these normalises onto the allowed path and runs.
  const parts = tool.program.split("/");            // ["", "usr", "bin", "tN"]
  const tail = parts.slice(2).join("/");
  for (const raw of [`${tool.program}/`, `${tool.program}/.`, `/${parts[1]}//${tail}`, `/${parts[1]}/${parts[2]}/../${tail}`]) {
    assert.notEqual(raw, tool.program);
    refused(call(dir, runApproved({ argv: [raw] })), "bad_request");
  }
  // The normal form of the very same program is untouched.
  assert.equal(codeOf(call(dir, runApproved({ argv: [tool.program] }))), "ok");
});

/* --------------------------------------------------- 3: the deny-list extensions */

const NEW_DENY_PROGRAMS = [
  "rbash", "ksh", "mksh", "tcsh", "csh", "fish", "busybox", "toybox",
  "python", "python3.12", "perl5.36", "ruby3", "node18", "php8.2", "lua5.4",
  "awk", "gawk", "mawk", "nawk", "sed", "vi", "vim", "nvim", "nano", "ed", "less", "more",
  "tee", "cp", "mv", "dd", "install", "ln", "chmod", "chown", "chgrp", "mount", "umount",
  "systemctl", "journalctl", "ssh", "scp", "rsync", "curl", "wget", "nc", "ncat", "socat",
  "tar", "unzip", "gdb", "strace", "ltrace", "script", "expect", "screen", "tmux",
];

test("deny list: the extended ceiling refuses shells, interpreters, editors, file tools and network tools", () => {
  const dir = newRoot({ secret: null });
  const commands = NEW_DENY_PROGRAMS.map((name) => {
    const logical = `/usr/bin/${name}`;
    putScript(dir, logical, SHELL_TRUE);
    return { id: `deny-${name}`, program: logical, args: [], timeout_s: 60 };
  });
  writeFileSync(join(dir, "etc/crow/admin/policy.json"), JSON.stringify(policyFor(commands)));
  for (const name of NEW_DENY_PROGRAMS) {
    refused(call(dir, runApproved({ argv: [`/usr/bin/${name}`] })), "denied");
  }
});

test("deny list: the helper's own paths and the system machinery are denied wherever they appear", () => {
  const dir = newRoot({ secret: null });
  const denied = [
    "/etc/crow/admin/policy.json", "/etc/crow/admin/totp.key", "/etc/crow/admin/disabled",
    "/var/lib/crow-admin/totp-last-step", "/var/lib/crow-admin/bad-codes",
    "/usr/local/libexec/crow-admin", "/run/crow-admin/crow-admin.sock",
    "/etc/crow/admin/../admin/policy.json",
    "/etc/systemd/system/crow-admin.socket", "/lib/systemd/system/crow-admin@.service",
    "/usr/lib/systemd/systemd", "/etc/cron.d/crow", "/etc/cron.daily/crow",
    "/etc/ld.so.preload", "/etc/ld.so.conf.d/crow.conf", "/etc/pam.d/sshd",
    "/etc/security/limits.conf", "/root", "/root/.bashrc",
  ];
  // The policy names every value, so only the deny list can refuse it.
  const entry = command(dir, denied.map((value) => oneOf(value)));
  writeFileSync(join(dir, "etc/crow/admin/policy.json"), JSON.stringify(policyFor([entry])));
  for (const value of denied) {
    refused(call(dir, runApproved({ argv: [entry.program, value] })), "denied");
  }
});

test("deny list: every argv element is read as itself, after a '=', as each path suffix and as a relative path", () => {
  const dir = newRoot({ secret: null });
  const values = [
    "-o/etc/shadow",              // a suffix that starts at a '/'
    "-I/etc/ld.so.preload",       // …and another
    "--config=/etc/shadow",       // after the first '='
    "--dir=var/lib/crow-admin",   // …a relative value after the '='
    "etc/shadow",                 // a relative element, resolved against '/'
    "root",                       // …which is /root
    "usr/lib/systemd/systemd",    // …and the system machinery
    "-o//etc//shadow",            // '//' collapsed
    "-o/etc/../etc/shadow",       // '..' collapsed
    "-o/home/alex/../../etc/group",
  ];
  const entry = command(dir, values.map((value) => oneOf(value)));
  writeFileSync(join(dir, "etc/crow/admin/policy.json"), JSON.stringify(policyFor([entry])));
  for (const value of values) {
    const res = call(dir, runApproved({ argv: [entry.program, value] }));
    refused(res, "denied");
    assert.ok(!res.stderr.includes("etc/"), "a refusal never echoes the request");
  }
});

/* ---------------------------------------------------- 4: bot_id and the argv gap */

test("bot_id: longer than 64 characters, or with a character outside the fixed set, is bad_request", () => {
  const dir = newRoot();
  const entry = command(dir, []);
  writeFileSync(join(dir, "etc/crow/admin/policy.json"), JSON.stringify(policyFor([entry])));
  refused(call(dir, runApproved({ argv: [entry.program], bot: "a".repeat(65) })), "bad_request");
  for (const bot of ["bot alpha", "bot/alpha", "bot\\alpha", "bot\nalpha", "bot\u00e9", ""]) {
    refused(call(dir, runApproved({ argv: [entry.program], bot })), "bad_request");
  }
  // 64 characters is inside the ceiling: the answer is then the policy's.
  refused(call(dir, runApproved({ argv: [entry.program], bot: "a".repeat(64) })), "not_allowed");
});

/* ------------------------------------------------------ 6: Debian version order */

test("version compare: dpkg's ordering decides an upgrade (epoch, tilde, letter, revision)", () => {
  const dir = newRoot({ policy: policyFor([], { packages: true }) });
  const upgrades = [
    ["tilde", "1.0~rc1", "1.0"],     // 1.0~rc1 < 1.0
    ["epoch", "0.9", "1:0.9"],       // 1:0.9 > 2.0 and > 0.9
    ["letter", "1.0", "1.0a"],        // 1.0a > 1.0
    ["twotilde", "1.0~~", "1.0~"],     // 1.0~~ < 1.0~
    ["revision", "1.0-1", "1.0-2"],   // 1.0-1 < 1.0-2
  ];
  putAptFixture(dir, upgrades.map(([name, previous, next]) => `Inst ${name} [${previous}] (${next} archive [amd64])`).join("\n"));
  const res = call(dir, pkgSimulate(upgrades.map(([name]) => name)));
  assert.equal(codeOf(res), "ok", res.stderr);
  assert.deepEqual(res.json.plan.upgrade.map((item) => item.name), upgrades.map(([name]) => name).sort());
  assert.deepEqual(res.json.plan.downgrade, []);
});

test("version compare: a real lowering is a downgrade and is denied, a tilde downgrade included", () => {
  const dir = newRoot({ policy: policyFor([], { packages: true }) });
  const downgrades = [
    ["1.0", "1.0~rc1"],       // the tilde downgrade: 1.0~rc1 sorts below 1.0
    ["1.0", "1.0~"],          // 1.0~ < 1.0
    ["1.0+b1", "1.0"],        // 1.0 < 1.0+b1
    ["1.0-2", "1.0-1"],
    ["2.0", "1.9"],
    ["1:1.0", "2.0"],         // a dropped epoch is the biggest lowering there is
  ];
  for (const [previous, next] of downgrades) {
    putAptFixture(dir, `Inst pkg [${previous}] (${next} archive [amd64])`);
    const res = call(dir, pkgSimulate(["pkg"]));
    refused(res, "denied");
    assert.ok(!res.stderr.includes(next), "a refusal never echoes the request");
  }
});

/* ------------------------------------------- 7: the built systemd-run argv */

/** Evaluate one expression inside the helper module and return its JSON value. */
function helperExpression(expression) {
  const script = [
    "import importlib.util, json, sys",
    "spec = importlib.util.spec_from_file_location('crow_admin', sys.argv[1])",
    "module = importlib.util.module_from_spec(spec)",
    "spec.loader.exec_module(module)",
    "print(json.dumps(eval(sys.argv[2], {'mod': module})))",
  ].join("\n");
  const res = spawnSync(PY, ["-I", "-S", "-c", script, HELPER, expression], {
    encoding: "utf8",
    timeout: 60_000,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
  });
  assert.equal(res.status, 0, `python said: ${res.stderr}`);
  return JSON.parse(res.stdout);
}

test("systemd-run: the built command line pins the unit, the child interpreter and apt's fixed environment", () => {
  const request = "f".repeat(32);
  const apt = helperExpression(
    `mod.build_systemd_run_argv(["/usr/bin/apt-get", "update"], 600, "${request}", {"DEBIAN_FRONTEND": "noninteractive"})`,
  );
  assert.deepEqual(apt, [
    "/usr/bin/systemd-run",
    `--unit=crow-admin-run-${request}`,
    "--wait",
    "--collect",
    "--pipe",
    "-p", "RuntimeMaxSec=600",
    "-p", "StandardInput=null",
    "-p", "KillMode=control-group",
    "-E", "DEBIAN_FRONTEND=noninteractive",
    "--",
    "/usr/bin/python3", "-I", "-S", "/usr/local/libexec/crow-admin", "--exec-fd-child",
    "/usr/bin/apt-get", "update",
  ]);

  // A command that is not an apt run carries no environment at all.
  const plain = helperExpression(`mod.build_systemd_run_argv(["/usr/bin/tool", "status"], 60, "${request}", None)`);
  assert.ok(!plain.includes("-E"), `no -E for a non-apt run: ${plain.join(" ")}`);
  assert.ok(!plain.some((element) => element.startsWith("DEBIAN_FRONTEND=")), "no apt environment for a non-apt run");
  assert.deepEqual(plain.slice(plain.indexOf("--") + 1), [
    "/usr/bin/python3", "-I", "-S", "/usr/local/libexec/crow-admin", "--exec-fd-child",
    "/usr/bin/tool", "status",
  ]);
});

/* ----------------------------------------------- 9: the parse limit and deep nesting */

test("protocol: a request over 64 KiB is too_long, and a deeply nested one is bad_request", () => {
  const dir = newRoot();
  const deep = `{"v":1,"verb":"status","req":${"[".repeat(20_000)}${"]".repeat(20_000)}}`;
  assert.ok(deep.length > 10_000 && deep.length < 65_536, "the nested document is deep, not long");
  refused(call(dir, deep), "bad_request");

  const big = JSON.stringify({ v: 1, verb: "status", req: {}, pad: "x".repeat(70_000) });
  assert.ok(big.length > 65_536, "the request is over the cap");
  refused(call(dir, big), "too_long");
  // The same request just under the cap is answered normally.
  const inside = JSON.stringify({ v: 1, verb: "status", req: {}, pad: "x".repeat(60_000) });
  assert.ok(inside.length < 65_536);
  assert.deepEqual(call(dir, inside).json, { ok: true, killed: false });
});

/* ----------------------------------------- 10a: the pkg-simulate rate limit */

test("pkg-simulate: an eleventh run inside a minute is busy, and the window frees up again", () => {
  const epoch = nowS();
  const dir = newRoot({ policy: policyFor([], { packages: true }) });
  putAptFixture(dir, APT_SIM.plain);
  for (let index = 0; index < 10; index++) {
    const res = call(dir, pkgSimulate(["alpha"]), { env: CLOCK(epoch) });
    assert.equal(codeOf(res), "ok", `run ${index + 1}: ${res.stderr}`);
  }
  const busy = call(dir, pkgSimulate(["alpha"]), { env: CLOCK(epoch) });
  refused(busy, "busy");
  assert.equal(busy.stderr.trim(), "crow-admin: busy: too many requests; try again shortly");
  // …and the very next minute starts a fresh window.
  assert.equal(codeOf(call(dir, pkgSimulate(["alpha"]), { env: CLOCK(epoch + 61) })), "ok");
});

/* --------------------------------------- 10d: the step-ledger high-water mark */

test("totp: after a backwards clock jump a step below the highest accepted one is code_reused", () => {
  const epoch = nowS();
  const dir = newRoot();
  const entry = command(dir, []);
  writeFileSync(join(dir, "etc/crow/admin/policy.json"), JSON.stringify(policyFor([entry])));
  assert.equal(codeOf(call(dir, runApproved({ argv: [entry.program], code: totpForEpoch(epoch), expires: epoch + 60 }), { env: CLOCK(epoch) })), "ok");

  // The clock jumps five steps back. That old step is inside the helper's ±1 window
  // and was never spent, so only the high-water mark can refuse it.
  const back = epoch - 150;
  refused(
    call(dir, runApproved({ argv: [entry.program], code: totpForEpoch(back), expires: back + 60 }), { env: CLOCK(back) }),
    "code_reused",
  );
  // One step below the high-water mark is still usable inside its own window.
  const oneBack = epoch - 30;
  assert.equal(
    codeOf(call(dir, runApproved({ argv: [entry.program], code: totpForEpoch(oneBack), expires: oneBack + 60 }), { env: CLOCK(oneBack) })),
    "ok",
  );
});

/* ============================ round 2 review fixes (appended, PR #276) ======= */

/* ---------------------------------------------- 1: --reset-lockout, root only */

/** The repair mode in the pinned test mode: refused with --stdio/--accept, run directly. */
function resetLockout(dir, env = {}) {
  const res = spawnSync(PY, ["-I", "-S", HELPER, "--reset-lockout", "--selftest-root", dir], {
    input: "",
    encoding: "utf8",
    timeout: 60_000,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...env },
  });
  return { status: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

/** Five wrong codes at `epoch`: the lockout, the kill flag and the start line. */
function tripLockout(dir, entry, epoch) {
  const wrong = wrongFor(epoch);
  for (let index = 0; index < 5; index++) {
    refused(call(dir, runApproved({ argv: [entry.program], code: wrong, expires: epoch + 60 }), { env: CLOCK(epoch) }), "bad_code");
  }
  assert.ok(existsSync(killFlag(dir)), "the lockout turned the kill switch on");
}

test("reset-lockout: it clears the lockout, leaves the kill flag, and a correct code then works", () => {
  const epoch = nowS();
  const dir = newRoot();
  const entry = command(dir, []);
  writeFileSync(join(dir, "etc/crow/admin/policy.json"), JSON.stringify(policyFor([entry])));
  tripLockout(dir, entry, epoch);
  // Locked: the correct code is not even compared.
  refused(call(dir, runApproved({ argv: [entry.program], code: totpForEpoch(epoch), expires: epoch + 60 }), { env: CLOCK(epoch) }), "locked");

  const reset = resetLockout(dir, CLOCK(epoch));
  assert.equal(reset.status, 0, reset.stderr);
  assert.equal(reset.stdout, "", "the repair mode answers on stderr only, never on stdout");
  assert.equal(reset.stderr, "crow-admin: lockout reset by root\n", "exactly one journal line");

  // The bad-code ledger and the lockout are cleared…
  assert.deepEqual(JSON.parse(readFileSync(badCodeLedger(dir), "utf8")), { failures: [], locked_until: 0 });
  // …and the kill switch is NOT: the owner turns that off with a code.
  assert.ok(existsSync(killFlag(dir)), "a reset never touches the kill flag");

  // A run verb is still killed; `kill off` is the verb that compares a code here.
  refused(call(dir, runApproved({ argv: [entry.program], code: totpForEpoch(epoch), expires: epoch + 60 }), { env: CLOCK(epoch) }), "killed");
  const off = call(dir, { v: 1, verb: "kill", req: { on: false, totp: totpForEpoch(epoch) } }, { env: CLOCK(epoch) });
  assert.deepEqual(off.json, { ok: true, killed: false }, off.stderr);
  assert.ok(!existsSync(killFlag(dir)), "the accepted code turned the switch off");
});

test("reset-lockout: a code accepted just before the lockout is code_reused after the reset", () => {
  const epoch = nowS();
  const dir = newRoot();
  const entry = command(dir, []);
  writeFileSync(join(dir, "etc/crow/admin/policy.json"), JSON.stringify(policyFor([entry])));
  const code = totpForEpoch(epoch);
  // One code is spent a moment before the lockout, through the verb that asks for no run.
  assert.deepEqual(
    call(dir, { v: 1, verb: "kill", req: { on: false, totp: code } }, { env: CLOCK(epoch) }).json,
    { ok: true, killed: false },
  );
  const wrong = wrongFor(epoch);
  for (let index = 0; index < 5; index++) {
    refused(call(dir, { v: 1, verb: "kill", req: { on: false, totp: wrong } }, { env: CLOCK(epoch) }), "bad_code");
  }
  assert.ok(existsSync(killFlag(dir)), "the fifth failure turned the kill switch on");

  assert.equal(resetLockout(dir, CLOCK(epoch)).status, 0);

  // The used-step ledger and its high-water mark survive the reset: that step is spent.
  refused(call(dir, { v: 1, verb: "kill", req: { on: false, totp: code } }, { env: CLOCK(epoch) }), "code_reused");
  // …and only that step is: the next one is accepted, so the repair did not weld the door shut.
  const next = epoch + 30;
  assert.deepEqual(
    call(dir, { v: 1, verb: "kill", req: { on: false, totp: totpForEpoch(next) } }, { env: CLOCK(next) }).json,
    { ok: true, killed: false },
  );
});

test("reset-lockout: the socket protocol has no such verb — `reset-lockout` is bad_request, even while locked", () => {
  const dir = newRoot();
  const entry = command(dir, []);
  writeFileSync(join(dir, "etc/crow/admin/policy.json"), JSON.stringify(policyFor([entry])));
  refused(call(dir, { v: 1, verb: "reset-lockout", req: {} }), "bad_request");

  const epoch = nowS();
  tripLockout(dir, entry, epoch);
  // A request cannot clear a lockout, and it does not change one either.
  refused(call(dir, { v: 1, verb: "reset-lockout", req: {} }, { env: CLOCK(epoch) }), "bad_request");
  refused(call(dir, runApproved({ argv: [entry.program], code: totpForEpoch(epoch), expires: epoch + 60 }), { env: CLOCK(epoch) }), "locked");
});

test("reset-lockout: refused with --stdio or --accept (exit 2, silent), and for a non-root euid outside the selftest", () => {
  const dir = newRoot();
  const combinations = [
    ["--reset-lockout", "--stdio"],
    ["--reset-lockout", "--accept", "--peer-uid", "1000"],
  ];
  for (const args of combinations) {
    const res = spawnSync(PY, ["-I", "-S", HELPER, ...args, "--selftest-root", dir], {
      input: "",
      encoding: "utf8",
      timeout: 60_000,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    });
    assert.equal(res.status, 2, `${args.join(" ")}: ${res.stderr}`);
    assert.equal(res.stdout, "", `${args.join(" ")}: stdout`);
    assert.equal(res.stderr, "", `${args.join(" ")}: stderr`);
  }
  // Without --selftest-root a reset is a root repair: a normal user's run is refused
  // before it opens a single ledger. (As root the whole selftest mode is refused, so
  // this case only ever runs for a non-root euid.)
  if (process.geteuid() !== 0) {
    const live = spawnSync(PY, ["-I", "-S", HELPER, "--reset-lockout"], {
      input: "",
      encoding: "utf8",
      timeout: 60_000,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    });
    assert.equal(live.status, 2, live.stderr);
    assert.equal(live.stdout, "");
    assert.equal(live.stderr, "");
  }
});

/* ---------------------------------- 3: one `lockout started` line per lockout */

test("lockout: the lockout's start is journalled once, however many requests follow it", () => {
  const epoch = nowS();
  const dir = newRoot();
  const entry = command(dir, []);
  writeFileSync(join(dir, "etc/crow/admin/policy.json"), JSON.stringify(policyFor([entry])));
  const wrong = wrongFor(epoch);
  const answers = [];
  let stderr = "";
  for (let index = 0; index < 7; index++) {
    const res = call(dir, runApproved({ argv: [entry.program], code: wrong, expires: epoch + 60 }), { env: CLOCK(epoch) });
    answers.push(codeOf(res));
    stderr += res.stderr;
  }
  // The fifth failure is the one that trips it; the two after it are `locked`.
  assert.deepEqual(answers, ["bad_code", "bad_code", "bad_code", "bad_code", "bad_code", "locked", "locked"]);
  const lines = stderr.split("\n").filter((line) => line !== "");
  assert.equal(
    lines.filter((line) => line === LOCKOUT_STARTED_LINE).length,
    1,
    `exactly one start line: ${JSON.stringify(lines)}`,
  );
  // The per-request line is unchanged: one for each request refused BY the lockout.
  assert.equal(lines.filter((line) => line.startsWith("crow-admin: locked: ")).length, 2);
  assert.equal(lines.length, 8, `5 bad_code + 1 start + 2 locked: ${JSON.stringify(lines)}`);
});

/* ---------------------- 10b: the shebang interpreter, on its REAL path ------- */

/** A fixture program inside the selftest root whose shebang names `interpreter` verbatim. */
function shebangEntry(dir, interpreter) {
  const logical = `/usr/bin/t${++shapeSeq}`;
  putScript(dir, logical, `#!${interpreter}\nexit 0\n`);
  return { id: `shebang-${shapeSeq}`, program: logical, args: [], timeout_s: 60 };
}

test("shebang: a `#!/bin/sh` fixture still runs, so the interpreter is judged on the real filesystem", () => {
  // /bin/sh exists on the real root and NOT under the selftest root: a check that
  // were re-based under the fixture tree would refuse every one of these fixtures.
  const dir = newRoot();
  assert.ok(existsSync("/bin/sh"), "this host has /bin/sh");
  assert.ok(!existsSync(realPath(dir, "/bin/sh")), "the fixture root has no /bin/sh of its own");
  const entry = command(dir, []);
  writeFileSync(join(dir, "etc/crow/admin/policy.json"), JSON.stringify(policyFor([entry])));
  const res = call(dir, runApproved({ argv: [entry.program] }));
  assert.equal(codeOf(res), "ok", res.stderr);
  assert.deepEqual([res.json.exit, res.json.stdout, res.json.stderr], [0, "", ""]);
});

test("shebang: an interpreter inside a group-writable temp directory is not_root_owned", () => {
  const dir = newRoot();
  // A real path outside the fixture tree, the way the kernel would see it.
  const outside = mkdtempSync(join(ROOT, "interp-"));
  const interpreter = join(outside, "interp");
  writeFileSync(interpreter, "#!/bin/sh\nexit 0\n");
  chmodSync(interpreter, 0o755);
  chmodSync(outside, 0o775);   // group-writable: anyone in the group could replace it
  const entry = shebangEntry(dir, interpreter);
  writeFileSync(join(dir, "etc/crow/admin/policy.json"), JSON.stringify(policyFor([entry])));
  const res = call(dir, runApproved({ argv: [entry.program] }));
  refused(res, "not_root_owned");
  assert.ok(!res.stderr.includes(interpreter), "a refusal never echoes the request");
});

test("shebang: an interpreter that does not exist is not_root_owned", () => {
  const dir = newRoot();
  const entry = shebangEntry(dir, join(ROOT, "no-such-interpreter"));
  writeFileSync(join(dir, "etc/crow/admin/policy.json"), JSON.stringify(policyFor([entry])));
  refused(call(dir, runApproved({ argv: [entry.program] })), "not_root_owned");
});

test("shebang: a relative interpreter is bad_request", () => {
  const dir = newRoot();
  for (const interpreter of ["bin/sh", "sh", ""]) {
    const entry = shebangEntry(dir, interpreter);
    writeFileSync(join(dir, "etc/crow/admin/policy.json"), JSON.stringify(policyFor([entry])));
    refused(call(dir, runApproved({ argv: [entry.program] })), "bad_request");
  }
});

/* --------------------------------- 5: every planned action is version-pinned --- */

const APT_SIM_DEPENDENCY = [
  "Inst alpha (1.0 archive [amd64])",
  "Inst libalpha0 (1.0 archive [amd64])",
  "Inst beta [0.9] (1.0 archive [amd64])",
  "Conf alpha (1.0 archive [amd64])",
  "",
].join("\n");

test("pkg-install: every planned install and upgrade is pinned, a dependency the owner never named included", async () => {
  await freshStep();
  const dir = newRoot({ policy: policyFor([], { packages: true }) });
  const log = putAptFixture(dir, APT_SIM_DEPENDENCY);
  const hash = call(dir, pkgSimulate(["alpha", "beta"])).json.plan_hash;
  assert.ok(hash, "the card's plan hashed");
  const res = call(dir, pkgInstall(["alpha", "beta"], hash, { code: totpAt(0) }));
  assert.equal(codeOf(res), "ok", res.stderr);

  const calls = aptCalls(log).map(recordedArgv);
  assert.equal(calls.length, 3, "the card's simulate, then the run's re-simulate and install");
  // The two simulates name only what the owner asked for (that is what the hash covers).
  assert.deepEqual(calls[0], ["-s", "install", "--no-remove", "alpha", "beta"]);
  assert.deepEqual(calls[1], ["-s", "install", "--no-remove", "alpha", "beta"]);
  // The install pins the whole plan: installs first (in name order), then upgrades.
  assert.deepEqual(calls[2], [
    "install", "-y", "--no-remove", "-o", "Dpkg::Options::=--force-confold",
    "alpha=1.0", "libalpha0=1.0", "beta=1.0",
  ]);
});

/* --------------- 10c: the interpreter's LITERAL path, one link at a time ----- */

test("shebang: a link in a group-writable directory is not_root_owned, even when its target is a good interpreter", () => {
  const dir = newRoot();
  // The link's TARGET is a real, root-owned interpreter, so a check that followed the
  // path with realpath would land on it and accept. The link's own DIRECTORY is
  // group-writable, so the link can be re-pointed between this check and the kernel's
  // exec: the walk has to refuse it before it ever gets to the target.
  const outside = mkdtempSync(join(ROOT, "repoint-"));
  chmodSync(outside, 0o775);
  const link = join(outside, "interp");
  symlinkSync("/usr/bin/dash", link);
  assert.ok(existsSync(link), "the fixture link resolves to /usr/bin/dash");
  const entry = shebangEntry(dir, link);
  writeFileSync(join(dir, "etc/crow/admin/policy.json"), JSON.stringify(policyFor([entry])));
  const res = call(dir, runApproved({ argv: [entry.program] }));
  refused(res, "not_root_owned");
  assert.ok(!res.stderr.includes(link), "a refusal never echoes the request");
});

test("shebang: an interpreter that is itself a `#!` script is not_root_owned (no nested interpreters)", () => {
  const dir = newRoot();
  // The selftest's root-like uids include this process's own, so a temp directory of
  // ours stands in for a root-owned chain here. The final file is a script: the kernel
  // would hand it to ITS interpreter, one this check never sees.
  const outside = mkdtempSync(join(ROOT, "nested-"));
  chmodSync(outside, 0o700);
  const interpreter = join(outside, "interp");
  writeFileSync(interpreter, "#!/bin/sh\nexit 0\n");
  chmodSync(interpreter, 0o755);
  const entry = shebangEntry(dir, interpreter);
  writeFileSync(join(dir, "etc/crow/admin/policy.json"), JSON.stringify(policyFor([entry])));
  refused(call(dir, runApproved({ argv: [entry.program] })), "not_root_owned");
});

test("shebang: an interpreter that is a `#!` script on the real root is refused too", async (t) => {
  const { lstatSync } = await import("node:fs");
  // Same rule against the REAL filesystem: a root-owned shell script whose whole chain
  // from / is root's and unwritable (realpath accepted these before the walk did).
  const candidates = ["/usr/bin/ldd", "/usr/bin/zgrep", "/usr/bin/zless", "/usr/bin/zmore"];
  const script = candidates.find((path) => {
    try {
      const info = lstatSync(path);
      return info.isFile() && info.mode & 0o111 && readFileSync(path, { encoding: "utf8" }).slice(0, 2) === "#!";
    } catch {
      return false;
    }
  });
  if (!script) return t.skip("this host has no root-owned `#!` script to point at");
  const dir = newRoot();
  const entry = shebangEntry(dir, script);
  writeFileSync(join(dir, "etc/crow/admin/policy.json"), JSON.stringify(policyFor([entry])));
  refused(call(dir, runApproved({ argv: [entry.program] })), "not_root_owned");
});

test("shebang: 41 chained symlinks are not_root_owned, however good the target is", () => {
  const dir = newRoot();
  // h0 → h1 → … → h40 → /usr/bin/dash: 41 links. A realpath check collapses the chain
  // and accepts the target; the walk stops at the 41st hop.
  const outside = mkdtempSync(join(ROOT, "hops-"));
  chmodSync(outside, 0o700);
  for (let index = 0; index < 41; index++) {
    const target = index === 40 ? "/usr/bin/dash" : join(outside, `h${index + 1}`);
    symlinkSync(target, join(outside, `h${index}`));
  }
  assert.ok(existsSync(join(outside, "h1")), "the 40-link chain h1 → … → h40 → /usr/bin/dash resolves");
  assert.ok(!existsSync(join(outside, "h0")), "41 links is past the kernel's own limit (ELOOP)");
  const entry = shebangEntry(dir, join(outside, "h0"));
  writeFileSync(join(dir, "etc/crow/admin/policy.json"), JSON.stringify(policyFor([entry])));
  refused(call(dir, runApproved({ argv: [entry.program] })), "not_root_owned");
});

test("shebang: the real `/bin` → `usr/bin` and `sh` → `dash` links are still followed", async () => {
  const { lstatSync, readlinkSync } = await import("node:fs");
  // On a merged-usr host the real chain is two root-owned links in root-owned
  // directories: the walk must follow both and still run the fixture.
  assert.ok(existsSync("/bin/sh"), "this host has /bin/sh");
  if (lstatSync("/bin").isSymbolicLink()) assert.match(readlinkSync("/bin"), /^\/?usr\/bin$/);
  if (lstatSync("/bin/sh").isSymbolicLink()) assert.match(readlinkSync("/bin/sh"), /^(?:\/usr\/bin\/)?dash$/);
  const dir = newRoot();
  const entry = command(dir, []);
  writeFileSync(join(dir, "etc/crow/admin/policy.json"), JSON.stringify(policyFor([entry])));
  const res = call(dir, runApproved({ argv: [entry.program] }));
  assert.equal(codeOf(res), "ok", res.stderr);
  assert.deepEqual([res.json.exit, res.json.stdout, res.json.stderr], [0, "", ""]);
});

/* ============ a pinned install apt refuses is never `ok` (appended, PR #276) ==== */

/**
 * /usr/bin/apt-get as a fixture whose SIMULATE succeeds and whose REAL install
 * answers: the simulate prints `plan` and exits 0, the install prints each of
 * `messages` on `stream` and exits `status`. That is the shape apt has when a pinned
 * `name=version` has left the package lists —
 * `E: Version '1.0' for 'alpha' was not found`, exit 100.
 */
function putRefusingInstallApt(dir, plan, messages, { status = 100, stream = "stderr" } = {}) {
  const log = join(dir, "apt-calls.log");
  const fd = stream === "stdout" ? 1 : 2;
  const body = [
    "#!/bin/sh",
    `LOG=${shellQuote(log)}`,
    'line="ARGV"',
    'for a in "$@"; do line="$line [$a]"; done',
    'printf \'%s\\n\' "$line" >> "$LOG"',
    'if [ "$1" = "-s" ]; then',
    "cat <<'CROW_APT_SIM'",
    plan.replace(/\n$/, ""),
    "CROW_APT_SIM",
    "exit 0",
    "fi",
    ...messages.map((message) => `printf '%s\\n' ${shellQuote(message)} >&${fd}`),
    `exit ${status}`,
    "",
  ].join("\n");
  putScript(dir, "/usr/bin/apt-get", body);
  return log;
}

test("pkg-install: a pinned version the sources no longer have is plan_changed, never ok with exit 100", async () => {
  await freshStep();
  const dir = newRoot({ policy: policyFor([], { packages: true }) });
  const log = putRefusingInstallApt(dir, APT_SIM.plain, ["E: Version '1.0' for 'alpha' was not found"]);
  const hash = call(dir, pkgSimulate(["alpha", "beta"])).json.plan_hash;
  const res = call(dir, pkgInstall(["alpha", "beta"], hash, { code: totpAt(0) }));
  refused(res, "plan_changed");
  assert.equal(res.stderr.trim(), "crow-admin: plan_changed: the install plan changed; ask again");
  // The real install DID run: the answer is apt's, not the card's.
  const calls = aptCalls(log).map(recordedArgv);
  assert.equal(calls.length, 3, "the card's simulate, then the run's re-simulate and install");
  assert.deepEqual(calls[2], [
    "install", "-y", "--no-remove", "-o", "Dpkg::Options::=--force-confold", "alpha=1.0", "beta=1.0",
  ]);
});

test("pkg-install: any other non-zero install exit is failed, carrying the exit and the capped output", async () => {
  await freshStep();
  const dir = newRoot({ policy: policyFor([], { packages: true }) });
  putRefusingInstallApt(dir, APT_SIM.plain, ["E: Sub-process /usr/bin/dpkg returned an error code (1)"]);
  const hash = call(dir, pkgSimulate(["alpha"])).json.plan_hash;
  const res = call(dir, pkgInstall(["alpha"], hash, { code: totpAt(0) }));
  refused(res, "failed");
  assert.equal(res.stderr.trim(), "crow-admin: failed: the command could not be run");
  // The refusal plus what apt said, so the owner can see why.
  assert.equal(res.json.exit, 100);
  assert.match(res.json.stderr, /dpkg returned an error code \(1\)/);
  assert.equal(res.json.stdout, "");
  assert.equal(res.json.truncated, false);
});

test("pkg-install: a real install that exits 0 is ok, with its output", async () => {
  await freshStep();
  const dir = newRoot({ policy: policyFor([], { packages: true }) });
  putRefusingInstallApt(dir, APT_SIM.plain, ["Unpacking alpha (1.0) ..."], { status: 0, stream: "stdout" });
  const hash = call(dir, pkgSimulate(["alpha"])).json.plan_hash;
  const res = call(dir, pkgInstall(["alpha"], hash, { code: totpAt(0) }));
  assert.equal(codeOf(res), "ok", res.stderr);
  assert.equal(res.json.exit, 0);
  assert.match(res.json.stdout, /Unpacking alpha \(1\.0\)/);
  assert.equal(res.json.truncated, false);
});

/* ============ the interpreter hop cap (round 3, appended, PR #276) =========== */

test("shebang: an interpreter symlink that points at itself is not_root_owned, and the walk finishes", () => {
  const dir = newRoot();
  // A directory of ours, so the link's own owner passes the check (the selftest's
  // root-like uids include this process's own): only the hop cap can stop the walk.
  const outside = mkdtempSync(join(ROOT, "loop-"));
  chmodSync(outside, 0o700);
  const loop = join(outside, "loop");
  symlinkSync("loop", loop);   // loop → loop, forever
  const entry = shebangEntry(dir, loop);
  writeFileSync(join(dir, "etc/crow/admin/policy.json"), JSON.stringify(policyFor([entry])));
  const started = Date.now();
  const res = spawnSync(PY, ["-I", "-S", HELPER, "--selftest-root", dir, "--stdio"], {
    input: `${JSON.stringify(runApproved({ argv: [entry.program] }))}\n`,
    encoding: "utf8",
    timeout: 5_000,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
  });
  // A capped walk answers; an uncapped one would never return and be killed here.
  assert.equal(res.signal, null, `the helper did not finish inside 5 s (signal ${res.signal})`);
  const lines = (res.stdout ?? "").split("\n").filter((l) => l.trim() !== "");
  let json = null;
  if (lines.length) {
    try {
      json = JSON.parse(lines[lines.length - 1]);
    } catch {
      json = null;
    }
  }
  refused({ status: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "", lines, json }, "not_root_owned");
  assert.ok(Date.now() - started < 5_000, "the refusal is immediate, not a timeout");
});