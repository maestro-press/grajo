/**
 * crow-admin's host files, its install script and its --accept mode (spec #41,
 * Task 3).
 *
 * Nothing here is installed and nothing runs as root:
 *
 *   - the two unit templates are rendered by render-units.mjs. A template carries
 *     placeholders only (@GATEWAY_GROUP@, @GATEWAY_UID@), so no real user, uid,
 *     host or address lives in this repo;
 *   - install.sh --dry-run runs with a PATH of stubs that log their argv and fail
 *     loudly, so "writes nothing outside stdout" is a fact of the test rather than
 *     a promise in a comment;
 *   - the --accept peer check is driven over a REAL unix socketpair, the way
 *     systemd hands the connection over under Accept=yes + StandardInput=socket, so
 *     SO_PEERCRED is answered by the kernel and never mocked. The helper reads the
 *     connection on fd 0 and writes its one answer back on stdout.
 *
 * The property under test is the door: a process that is not the gateway's uid gets
 * exactly one fixed journal line and no answer at all, and a connection that is not
 * a socket (a pipe someone handed in by hand) has no peer credential and is refused
 * the same way — fail closed, never fail open.
 */
import { test as nodeTest, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { renderSocket, renderService } from "../scripts/ops/crow-admin/render-units.mjs";

const REPO = resolve(import.meta.dirname, "..");
const DIR = join(REPO, "scripts", "ops", "crow-admin");
const RENDER = join(DIR, "render-units.mjs");
const INSTALL = join(DIR, "install.sh");
const UNINSTALL = join(DIR, "uninstall.sh");
const HELPER = join(DIR, "crow-admin.py");

const PY = spawnSync("python3", ["--version"], { encoding: "utf8" }).status === 0 ? "python3" : null;
const SKIP = PY ? false : "no python3 on this host";
/** node:test's test(), skipping the whole file on a host without python3. */
const test = (name, fn) => nodeTest(name, { skip: SKIP }, fn);

const OUT = mkdtempSync(join(tmpdir(), "crow-admin-units-"));
after(() => rmSync(OUT, { recursive: true, force: true }));

/** A group name and a uid that are test values, never this host's. */
const GROUP = "gateway";
const UID = "1000";

/** The unit's directive lines (comments and section headers dropped). */
const directives = (unit) =>
  unit.split("\n").map((line) => line.trim()).filter((line) => line && !line.startsWith("#") && !line.startsWith("["));

const run = (args, opts = {}) => spawnSync(process.execPath, [RENDER, ...args], { encoding: "utf8", ...opts });

/* ============================================================ the rendered units */

test("the rendered socket listens on the fixed path, mode 0660, for the gateway's group", () => {
  const unit = renderSocket({ gatewayGroup: GROUP });
  const lines = directives(unit);
  for (const want of [
    "ListenStream=/run/crow-admin/crow-admin.sock",
    "SocketMode=0660",
    "SocketUser=root",
    `SocketGroup=${GROUP}`,
    "Accept=yes",
  ]) {
    assert.ok(lines.includes(want), `missing: ${want}`);
  }
  // The directory the socket lives in is systemd's, never the helper's.
  assert.ok(lines.includes("DirectoryMode=0755"), "the socket directory's mode is pinned");
  assert.ok(lines.some((l) => l === "WantedBy=sockets.target"), "the socket is what gets enabled");
  assert.match(unit, /\[Socket\]/);
});

test("the rendered service is root, runs the pinned helper with --accept and --peer-uid <n>", () => {
  const unit = renderService({ gatewayUid: UID });
  const lines = directives(unit);
  assert.ok(lines.includes("User=root"), "User=root");
  // Exactly the ExecStart the design names: the interpreter, -I -S, the installed
  // helper, the mode, the peer's uid.
  assert.ok(
    lines.includes(`ExecStart=/usr/bin/python3 -I -S /usr/local/libexec/crow-admin --accept --peer-uid ${UID}`),
    `ExecStart:\n${lines.filter((l) => l.startsWith("ExecStart=")).join("\n")}`,
  );
  // The connection is fd 0, and the one answer goes back on that same connection.
  assert.ok(lines.includes("StandardInput=socket"), "StandardInput=socket");
  assert.ok(lines.includes("StandardOutput=socket"), "StandardOutput=socket");
  // The refusal journal line stays the operator's journal, never the socket.
  assert.ok(lines.includes("StandardError=journal"), "StandardError=journal");
});

test("the rendered service carries the hardening set the design names", () => {
  const lines = directives(renderService({ gatewayUid: UID }));
  for (const want of [
    "ProtectHome=read-only",
    "PrivateTmp=yes",
    "ProtectKernelModules=yes",
    "ProtectKernelLogs=yes",
    "ProtectClock=yes",
    "LockPersonality=yes",
    "RestrictRealtime=yes",
    "SystemCallArchitectures=native",
  ]) {
    assert.ok(lines.includes(want), `missing: ${want}`);
  }
  // One request per instance: nothing here is restarted or kept alive.
  assert.ok(lines.includes("Restart=no"), "Restart=no");
});

test("render refuses a uid that is not a uid and a group that is not a group name", () => {
  for (const gatewayUid of ["", undefined, "-1", "abc", "1e3", " 1000", "1000 ", "0100", "1000\n", 1.5, null]) {
    assert.throws(() => renderService({ gatewayUid }), /gateway uid/i, JSON.stringify(gatewayUid));
  }
  // The gateway must never be root: uid 0 is the one uid the peer check cannot mean.
  assert.throws(() => renderService({ gatewayUid: "0" }), /gateway uid/i);
  assert.throws(() => renderService({ gatewayUid: 0 }), /gateway uid/i);
  for (const gatewayGroup of ["", undefined, "a b", "a;b", "root\n", "-x", "grp:x", "a/b", null]) {
    assert.throws(() => renderSocket({ gatewayGroup }), /gateway group/i, JSON.stringify(gatewayGroup));
  }
  // Both a number and its decimal text are the same uid.
  assert.equal(renderService({ gatewayUid: 1000 }), renderService({ gatewayUid: "1000" }));
});

test("the tracked templates carry placeholders only: no real uid, group, host or address", () => {
  const socketTemplate = readFileSync(join(DIR, "units", "crow-admin.socket"), "utf8");
  const serviceTemplate = readFileSync(join(DIR, "units", "crow-admin@.service"), "utf8");
  assert.ok(socketTemplate.includes("@GATEWAY_GROUP@"), "the socket template uses @GATEWAY_GROUP@");
  assert.ok(serviceTemplate.includes("@GATEWAY_UID@"), "the service template uses @GATEWAY_UID@");
  for (const [name, text] of [["crow-admin.socket", socketTemplate], ["crow-admin@.service", serviceTemplate]]) {
    assert.doesNotMatch(text, /\/home\/[A-Za-z0-9_.-]+/, `${name}: a /home/<user> path`);
    assert.doesNotMatch(text, /\.ts\.net/, `${name}: a tailnet host`);
    assert.doesNotMatch(text, /\b(?:10|100|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}(?:\.\d{1,3})?\b/, `${name}: a private address`);
    // A rendered value never hides behind a default: if a number or a group name
    // were baked in, the placeholder above would not be the only source of it.
    assert.doesNotMatch(text, /--peer-uid\s+\d+/, `${name}: a hardcoded peer uid`);
  }
  // The render output leaves no placeholder behind.
  for (const text of [renderSocket({ gatewayGroup: GROUP }), renderService({ gatewayUid: UID })]) {
    assert.doesNotMatch(text, /@[A-Z_]+@/, "no placeholder left in the rendered unit");
  }
});

/* ======================================================================= the CLI */

test("the CLI prints both units to stdout, framed, when no --out is given", () => {
  const res = run(["--gateway-uid", UID, "--gateway-group", GROUP]);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stderr, "");
  const socket = renderSocket({ gatewayGroup: GROUP });
  const service = renderService({ gatewayUid: UID });
  assert.equal(res.stdout, `=== crow-admin.socket ===\n${socket}=== crow-admin@.service ===\n${service}`);
  // A frame line is not unit syntax, so the framed stream can never be installed.
  const first = res.stdout.split("\n")[0];
  assert.equal(first, "=== crow-admin.socket ===");
  assert.equal(res.stdout.split("\n").filter((l) => l.startsWith("=== ")).length, 2);
});

test("the CLI writes exactly the two files into --out", () => {
  const out = join(OUT, `render-${Date.now()}`);
  const res = run(["--gateway-uid", UID, "--gateway-group", GROUP, "--out", out]);
  assert.equal(res.status, 0, res.stderr);
  assert.deepEqual(readdirSync(out).sort(), ["crow-admin.socket", "crow-admin@.service"]);
  assert.equal(readFileSync(join(out, "crow-admin.socket"), "utf8"), renderSocket({ gatewayGroup: GROUP }));
  assert.equal(readFileSync(join(out, "crow-admin@.service"), "utf8"), renderService({ gatewayUid: UID }));
  // …and it says only what it did.
  assert.match(res.stdout, /crow-admin\.socket/);
  assert.match(res.stdout, /crow-admin@\.service/);
  // A missing or bad argument exits non-zero with nothing on stdout.
  for (const args of [[], ["--gateway-uid", UID], ["--gateway-group", GROUP], ["--gateway-uid", "x", "--gateway-group", GROUP], ["--gateway-uid", UID, "--gateway-group", "a b"]]) {
    const bad = run(args);
    assert.notEqual(bad.status, 0, `accepted: ${args.join(" ")}`);
    assert.equal(bad.stdout, "", `stdout on a bad argument: ${args.join(" ")}`);
  }
});

/* ============================================================ the --accept mode */

/**
 * The driver: a real unix socketpair, one end as the helper's fd 0 AND fd 1 (which
 * is what systemd does with the accepted connection), and a JSON summary on its own
 * stdout. `mode` picks the expected uid the helper is told about; `root` (when
 * given) puts the helper in its pinned test mode over that throw-away tree.
 */
const DRIVER = `
import json, os, socket, subprocess, sys

helper, mode, root = sys.argv[1], sys.argv[2], sys.argv[3]
uid = os.getuid()
peer_uid = str(uid if mode == "match" else uid + 1)
command = [sys.executable, "-I", "-S", helper, "--accept", "--peer-uid", peer_uid]
request = b'{"v":1,"verb":"nope","req":{}}\\n'
if root != "-":
    command += ["--selftest-root", root]
    request = b'{"v":1,"verb":"status","req":{}}\\n'
a, b = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM)
b.settimeout(60)
proc = subprocess.Popen(command, stdin=a.fileno(), stdout=a.fileno(), stderr=subprocess.PIPE, close_fds=True)
a.close()
if mode == "match":
    b.sendall(request)
data = b""
try:
    while b"\\n" not in data:
        chunk = b.recv(65536)
        if not chunk:
            break
        data += chunk
except OSError:
    pass
err = proc.communicate(timeout=120)[1]
sys.stdout.write(json.dumps({
    "status": proc.returncode,
    "answer": data.decode("utf-8", "replace"),
    "stderr": err.decode("utf-8", "replace"),
}))
`;

function peerCheck(mode, root = "-") {
  const res = spawnSync(PY, ["-I", "-S", "-c", DRIVER, HELPER, mode, root], { encoding: "utf8", timeout: 120_000 });
  assert.equal(res.status, 0, `the driver failed: ${res.stderr}${res.stdout}`);
  return JSON.parse(res.stdout);
}

test("--accept: a peer uid that is not --peer-uid is one fixed line and exit, with no answer", () => {
  const result = peerCheck("mismatch");
  assert.notEqual(result.status, 0, "a refused peer never reports success");
  assert.equal(result.status, 3, `exit code: ${result.status}`);
  // Never a word on the connection.
  assert.equal(result.answer, "", "the refused peer got no answer");
  // Exactly one fixed operator line, and it never echoes the uid it saw.
  const lines = result.stderr.split("\n").filter((l) => l.trim() !== "");
  assert.equal(lines.length, 1, `one journal line per refusal, got: ${result.stderr}`);
  assert.match(lines[0], /^crow-admin: peer_refused: /);
  assert.doesNotMatch(lines[0], /\d{2,}/, "the refusal never echoes a uid");
});

test("--accept: a matching peer uid reads the request on fd 0 and answers on the connection", () => {
  // An unknown verb is answered bad_request without touching any file.
  const result = peerCheck("match");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.answer.trim()), { ok: false, code: "bad_request" });
  assert.match(result.stderr, /^crow-admin: bad_request: [^\n]*\n$/);
});

test("--accept: a matching peer uid runs a real request through the socket (status)", () => {
  const root = mkdtempSync(join(OUT, "accept-"));
  mkdirSync(join(root, "etc/crow/admin"), { recursive: true, mode: 0o755 });
  mkdirSync(join(root, "var/lib/crow-admin"), { recursive: true, mode: 0o700 });
  const result = peerCheck("match", root);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.answer.trim()), { ok: true, killed: false });
  assert.equal(result.stderr, "");
});

test("--accept: a connection that is not a socket has no peer credential and is refused", () => {
  // fd 0 is a regular file here: SO_PEERCRED cannot answer for it, so the door stays
  // shut. (A node child's stdin is itself a unix socket, so an ordinary pipe would
  // answer with a real uid — which is the check doing its job, not a hole.)
  const file = join(OUT, "not-a-socket.txt");
  writeFileSync(file, '{"v":1,"verb":"status","req":{}}\n');
  const fd = openSync(file, "r");
  let res;
  try {
    res = spawnSync(PY, ["-I", "-S", HELPER, "--accept", "--peer-uid", UID], {
      stdio: [fd, "pipe", "pipe"],
      encoding: "utf8",
      timeout: 60_000,
    });
  } finally {
    closeSync(fd);
  }
  assert.equal(res.status, 3, res.stderr);
  assert.equal(res.stdout, "");
  assert.equal(res.stderr.trim(), "crow-admin: peer_refused: the connection did not come from the gateway's user");
});

test("--accept: a missing or malformed --peer-uid, or both modes at once, exits 2 silently", () => {
  const cases = [
    ["--accept"],
    ["--accept", "--peer-uid"],
    ["--accept", "--peer-uid", "abc"],
    ["--accept", "--peer-uid", "-1"],
    ["--accept", "--peer-uid", "1000", "--stdio"],
    ["--peer-uid", "1000"],
    ["--peer-uid", "1000", "--stdio"],
  ];
  for (const args of cases) {
    const res = spawnSync(PY, ["-I", "-S", HELPER, ...args], { input: "", encoding: "utf8", timeout: 60_000 });
    assert.equal(res.status, 2, `${args.join(" ")}: ${res.stderr}`);
    assert.equal(res.stdout, "", `${args.join(" ")}: stdout`);
    assert.equal(res.stderr, "", `${args.join(" ")}: stderr`);
  }
});

/* ============================================================== the install script */

/** A PATH where every command logs its argv and fails: a dry run may not need one. */
function stubPath(dir) {
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  const log = join(dir, "calls.log");
  writeFileSync(log, "");
  const names = [
    "install", "mkdir", "cp", "chmod", "chown", "rm", "mv", "mktemp", "rmdir", "touch", "tee",
    "systemctl", "journalctl", "node", "base32", "head", "cat", "sed", "awk", "id", "stat",
    "python3", "systemd-run", "sleep", "env", "dirname", "readlink", "seq", "systemd-escape",
  ];
  for (const name of names) {
    const path = join(bin, name);
    writeFileSync(path, `#!/bin/bash\necho "${name} $*" >> "${log}"\nexit 99\n`);
    chmodSync(path, 0o755);
  }
  return { bin, log };
}

function script(args, env = {}) {
  return spawnSync("/bin/bash", args, { encoding: "utf8", timeout: 120_000, stdio: ["ignore", "pipe", "pipe"], env });
}

const DRY_RUN_LINES = [
  "crow-admin: dry run; nothing is written",
  "0755 root:root /usr/local/libexec/crow-admin",
  "0755 root:root /etc/crow/admin",
  "0644 root:root /etc/crow/admin/policy.json",
  "0600 root:root /etc/crow/admin/totp.key",
  "0700 root:root /var/lib/crow-admin",
  "0644 root:root /etc/systemd/system/crow-admin.socket",
  "0644 root:root /etc/systemd/system/crow-admin@.service",
];

test("install.sh --dry-run prints exactly the file list and the modes, and touches nothing", () => {
  const dir = mkdtempSync(join(OUT, "dry-"));
  const { bin, log } = stubPath(dir);
  const res = script([INSTALL, "--dry-run"], { PATH: bin, HOME: dir, LANG: "C" });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stderr, "", "a dry run says nothing on stderr");
  assert.equal(res.stdout, `${DRY_RUN_LINES.join("\n")}\n`);
  // Not one command ran: no install, no mkdir, no systemctl, no node, no base32.
  assert.equal(readFileSync(log, "utf8"), "", "the dry run ran a command");
  assert.deepEqual(readdirSync(dir).sort(), ["bin", "calls.log"], "the dry run created something");
});

test("install.sh --dry-run refuses an unknown argument and still touches nothing", () => {
  const dir = mkdtempSync(join(OUT, "dry-bad-"));
  const { bin, log } = stubPath(dir);
  const res = script([INSTALL, "--dry-run", "--bogus"], { PATH: bin, HOME: dir, LANG: "C" });
  assert.equal(res.status, 2, res.stderr);
  assert.equal(res.stdout, "");
  assert.equal(readFileSync(log, "utf8"), "");
});

test("install.sh and uninstall.sh parse", () => {
  for (const path of [INSTALL, UNINSTALL]) {
    const res = spawnSync("bash", ["-n", path], { encoding: "utf8" });
    assert.equal(res.status, 0, `${path}: ${res.stderr}`);
  }
});

test("install.sh prints the admin TOTP secret to the operator's terminal only, once, on a first install", () => {
  const src = readFileSync(INSTALL, "utf8");
  // The enrolment URI, built from the generated secret.
  assert.match(src, /otpauth:\/\/totp\/Crow%20admin\?secret=\$\{secret\}&issuer=Crow/, "the enrolment URI");
  // One key file, mode 0600, and it is only written when there is none.
  assert.match(src, /-m 0600/, "the key is installed 0600");
  assert.match(src, /\[\[ -e "\$totp_file" \]\]/, "an existing key is kept, never re-enrolled");
  // Nothing prints the secret except the line that goes to /dev/tty.
  const secretLines = src.split("\n").filter((line) => line.includes("$secret"));
  assert.ok(secretLines.length >= 2, "the secret is generated and used");
  for (const line of secretLines) {
    if (line.trim().startsWith("#")) continue;
    if (!line.includes("printf")) continue;
    assert.match(line, />/, `a bare printf of the secret: ${line.trim()}`);
  }
  // The URI itself only ever goes to the operator's terminal: one write, to a fd
  // opened on /dev/tty (opening it fails, rather than hanging, without a terminal).
  assert.match(src, /exec 9>\/dev\/tty/, "the terminal is opened explicitly");
  const uriLines = src.split("\n").filter((line) => line.includes("$uri"));
  assert.equal(uriLines.length, 1, `the URI is printed in exactly one place: ${uriLines.join(" | ")}`);
  assert.match(uriLines[0], />&9$/, "the URI goes to the terminal fd");
  const ttyLines = src.split("\n").filter((line) => line.includes("/dev/tty") && !line.trim().startsWith("#"));
  assert.equal(ttyLines.length, 1, `the terminal is opened in exactly one place: ${ttyLines.join(" | ")}`);
  assert.doesNotMatch(src, /echo\s+"\$(secret|uri)"/, "never echoed to stdout");
});

test("uninstall.sh removes only ${VAR:?} paths and keeps the audit state", () => {
  const src = readFileSync(UNINSTALL, "utf8");
  const rmLines = src.split("\n").map((l) => l.trim()).filter((l) => l.startsWith("rm "));
  assert.ok(rmLines.length >= 2, "the uninstall removes files");
  for (const line of rmLines) {
    // Every path an rm touches is expanded with the :? guard, and every expansion in
    // that line carries it.
    assert.match(line, /\$\{[A-Za-z_]+:\?/, `rm without a \${VAR:?} path: ${line}`);
    for (const expansion of line.matchAll(/\$\{([^}]*)\}/g)) {
      assert.match(expansion[1], /^[A-Za-z_]+:\?/, `an unguarded rm path: ${line}`);
    }
    assert.doesNotMatch(line, /state_dir/, "the audit state is never removed");
  }
  // The state survives, and the operator is told so.
  assert.match(src, /state_dir=\/var\/lib\/crow-admin/);
  assert.match(src, /kept .*audit state/i);
  // The units and the helper are what goes.
  assert.match(src, /crow-admin\.socket/);
  assert.match(src, /crow-admin@\.service/);
  assert.match(src, /\/usr\/local\/libexec\/crow-admin/);
  assert.match(src, /\/etc\/crow\/admin/);
});

/* ================================ round 1 review fixes (appended, PR #276) ===== */

test("the rendered socket bounds concurrency and connection rate", () => {
  const lines = directives(renderSocket({ gatewayGroup: GROUP }));
  for (const want of ["MaxConnections=8", "TriggerLimitIntervalSec=0"]) {
    assert.ok(lines.includes(want), `missing: ${want}`);
  }
  // MaxConnections and TriggerLimitIntervalSec both belong to the socket section;
  // systemd IGNORES the latter in [Unit] ("Unknown key name", keeping the default
  // limit), so each is pinned in the section it is valid in and [Unit] carries no
  // TriggerLimit key at all. There is no TriggerLimitBurst: a systemd trigger limit
  // FAILS the socket once it is hit, which would also refuse the owner's no-code
  // kill-on, so the helper's own lockout is the rate guard.
  const unitSection = renderSocket({ gatewayGroup: GROUP }).split("[Socket]")[0];
  const socketSection = renderSocket({ gatewayGroup: GROUP }).split("[Socket]")[1];
  assert.ok(!lines.some((line) => line.startsWith("TriggerLimitBurst")), "no TriggerLimitBurst line");
  assert.match(socketSection, /^TriggerLimitIntervalSec=0$/m);
  assert.match(socketSection, /^MaxConnections=8$/m);
  assert.ok(
    !directives(unitSection).some((line) => line.startsWith("TriggerLimit")),
    "no TriggerLimit key in [Unit]",
  );
});

test("install.sh tells the operator, after a successful install, to keep policy.json empty until the approval seal", () => {
  const src = readFileSync(INSTALL, "utf8");
  const sentence = "crow-admin: keep policy.json empty until the gateway approval seal (PR 2) is installed";
  const printed = `printf '${sentence}\\n'`;
  assert.ok(src.includes(printed), `the exact line is printed: ${printed}`);
  // It comes after the socket answered status, i.e. only after a successful install.
  const answeredAt = src.indexOf("answered status");
  const warningAt = src.indexOf(printed);
  assert.ok(answeredAt > 0, "the status answer line is still there");
  assert.ok(warningAt > answeredAt, "the note comes after the install succeeded");
});

test("install.sh opens the terminal without swallowing the rest of the run's stderr", () => {
  const src = readFileSync(INSTALL, "utf8");
  assert.ok(src.includes("{ exec 9>/dev/tty; } 2>/dev/null"), "only the redirection's own stderr is discarded");
  assert.ok(!src.includes("exec 9>/dev/tty 2>/dev/null"), "the old form discarded every later failure on stderr");
});

test("install.sh overwrites a temporary file that held the admin secret before removing it", () => {
  const src = readFileSync(INSTALL, "utf8");
  assert.match(src, /shred_secret\(\) \{/, "one helper does the zeroing");
  assert.match(src, /dd if=\/dev\/zero/, "the bytes are overwritten with zeros");
  assert.match(src, /conv=notrunc/, "overwritten in place, not by a new inode");
  assert.match(src, /shred_secret "\$random_tmp"/, "the raw key bytes go through it");
  assert.match(src, /shred_secret "\$key_tmp"/, "the base32 secret goes through it");
  // The secret temps are never plainly removed, and the helper zeroes before rm.
  assert.ok(!src.includes('rm -f "${random_tmp:?}"'), "the raw key temp is not plainly removed");
  assert.ok(!src.includes('rm -f "${key_tmp:?}"'), "the secret temp is not plainly removed");
  const shredBody = src.slice(src.indexOf("shred_secret() {"), src.indexOf("\n}\n", src.indexOf("shred_secret() {")));
  assert.ok(shredBody.indexOf("dd if=/dev/zero") < shredBody.indexOf("rm -f"), "zeroes before it unlinks");
});

/* ================================ round 2 review fixes (appended, PR #276) ===== */

test("install.sh prints the exact root-only way out of a lockout, after the post-install note", () => {
  const src = readFileSync(INSTALL, "utf8");
  const sentence = "crow-admin: if admin codes are locked out, run: "
    + "sudo python3 -I -S /usr/local/libexec/crow-admin --reset-lockout";
  const printed = `printf '${sentence}\\n'`;
  assert.ok(src.includes(printed), `the exact line is printed: ${printed}`);
  // It names the helper's own DIRECT mode (never a socket verb) and its installed path.
  assert.ok(src.includes("--reset-lockout"), "the mode is named");
  assert.ok(src.includes("/usr/local/libexec/crow-admin --reset-lockout"), "the command is the installed helper");
  // …and it is printed after the install succeeded, right after the post-install note.
  const answeredAt = src.indexOf("answered status");
  const sealAt = src.indexOf("keep policy.json empty until the gateway approval seal");
  const resetAt = src.indexOf(printed);
  assert.ok(answeredAt > 0 && sealAt > answeredAt, "the install succeeded first");
  assert.ok(resetAt > sealAt, "the lockout line follows the existing post-install line");
});

/* ================================ round 3 review fix (appended, PR #276) ===== */

test("systemd-analyze verify reports no unknown key or section in the rendered socket", (t) => {
  const probe = spawnSync("systemd-analyze", ["--version"], { encoding: "utf8" });
  if (probe.error || probe.status !== 0) return t.skip("no systemd-analyze on this host");
  const out = join(OUT, `verify-${Date.now()}`);
  const rendered = run(["--gateway-uid", UID, "--gateway-group", GROUP, "--out", out]);
  assert.equal(rendered.status, 0, rendered.stderr);
  const socket = join(out, "crow-admin.socket");
  const res = spawnSync("systemd-analyze", ["verify", socket], { encoding: "utf8", timeout: 60_000 });
  const output = `${res.stdout ?? ""}${res.stderr ?? ""}`;
  // A complaint about OUR unit names it, by its rendered path or by unit name (which
  // is what `Unknown key` lines carry). Every other line is about some other unit
  // file on this host — unrelated noise this test must not fail on.
  const ours = (line) => line.includes(socket) || line.includes("crow-admin.socket");
  const unknown = output.split("\n").filter((line) => ours(line) && /Unknown (?:key|section)/.test(line));
  assert.deepEqual(unknown, [], `systemd would ignore or refuse a key in this unit:\n${output}`);
});
