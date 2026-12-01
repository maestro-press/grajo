/**
 * The ORDER section 9 of install.sh starts the door in, and the two checks that prove it worked.
 *
 * WHY THIS IS A FILE OF ITS OWN: the failure it pins was live on a real host, and it was an
 * ordering failure, not a missing file. `systemctl start crow-report-readers.socket` beside a
 * running gateway fails with systemd's own words — "Socket service crow-gateway.service already
 * active, refusing." — because the drop-in in `gateway-door.conf.tmpl` gives the gateway
 * `Sockets=crow-report-readers.socket`, so systemd will not start a socket whose service is
 * already active. The installer then failed and its restore put everything back, which is exactly
 * how a correct-install-but-wrong-order bug looks from the outside.
 *
 * So the socket is never started by hand here: `systemctl enable` is what makes it survive a
 * boot, and the gateway's OWN restart is what starts it — the drop-in's `Wants=`/`After=` make
 * systemd pull the socket up before the new gateway process exists, and `Sockets=` is what hands
 * that process the fd. What is left to prove after the wait for the new InvocationID is that the
 * socket really is active; a socket that quietly
 * stayed down would leave the listener answering its 503 page while the installer said it worked.
 * The fd itself is NOT read back out of systemd: `systemctl show -p Sockets` names no property
 * this systemd has (it prints an empty string and exits 0), so section 10's round trip through the
 * listener is what proves the gateway really holds it.
 *
 * The "never starts the socket" rule is scanned over the WHOLE file, the generated undo script in
 * its quoted heredoc included: that script used to reach the socket through a generic `$unit`
 * variable, so a scan of section 9 alone would never have seen it.
 *
 * Everything here is a static read of install.sh as text: nothing starts a unit, and this suite
 * can run on a machine that has no Crow gateway at all.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const INSTALL = join(ROOT, "scripts", "artifact-public", "install.sh");

/** install.sh, line by line, exactly as it is on disk. */
const rawLines = () => readFileSync(INSTALL, "utf8").split("\n");

/** The same lines with every comment blanked (line count kept), so a scan reads code, not prose. */
const withoutComments = (lines) => lines.map((line) => (/^\s*#/.test(line) ? "" : line));

/**
 * Section 9 of install.sh — "# ── 9. Start it …" through the line before "# ── 10. Prove it …" —
 * as `{ code, comments, start }`: the section's code with its comments blanked, its comment lines,
 * and the file line the section begins on (`start`), so an index inside the section can be turned
 * into a file line — which is how the checks that live AFTER section 9 are compared against it.
 */
function section9() {
  const raw = rawLines();
  const start = raw.findIndex((line) => /^#\s*──\s*9\./.test(line));
  const end = raw.findIndex((line, i) => i > start && /^#\s*──\s*10\./.test(line));
  assert.ok(start > 0, "install.sh has a section 9");
  assert.ok(end > start, "and a section 10 right after it");
  const lines = raw.slice(start, end);
  return {
    code: withoutComments(lines),
    comments: lines.filter((line) => /^\s*#/.test(line)).join("\n"),
    start,
  };
}

/** The first non-blank line index matching `re`, or -1. */
const at = (lines, re) => lines.findIndex((line) => line.trim() !== "" && re.test(line));

/** The first code line of the WHOLE file matching `re`, or -1 — for what runs after section 9. */
const fileAt = (re) => at(withoutComments(rawLines()), re);

/** The socket start systemd refuses: by variable, or spelled out as the unit name. */
const SOCKET_START = /systemctl\s+start\s+(?:"\$\{?SOCKET_UNIT(?:_NAME)?\}?"|crow-report-readers\.socket)(?:"|\s|$)/;
/** A start through the restore helper's generic variable: the socket's name is not on that line. */
const SOCKET_START_VIA_UNIT = /systemctl\s+start\s+"\$unit"/;

test("install.sh never starts the door socket beside a running gateway", () => {
  // THE WHOLE FILE, not section 9: the undo script install.sh generates (inside its quoted
  // heredoc) is install.sh's own text, and that is where the second socket start lived — inside a
  // helper that took the unit as `$unit`, so a scan for the socket's name could not see it.
  const whole = withoutComments(rawLines());

  // THE LIVE FAILURE, pinned: this line existed, and systemd answered "Socket service
  // crow-gateway.service already active, refusing." The gateway is the socket's own service
  // (the drop-in's Sockets= line), so a socket start can only succeed while the gateway is
  // down — and nothing in this file stops it first.
  const socketStartAt = at(whole, SOCKET_START);
  assert.equal(socketStartAt, -1,
    `install.sh must never run 'systemctl start' of the door socket (found on line ${socketStartAt + 1} of the file): systemd refuses to start a socket whose service is already active`);

  // ... and the same rule for the indirect shape: the restore's helper is called with the socket,
  // so a `systemctl start "$unit"` there IS a start of the socket.
  const viaUnitAt = at(whole, SOCKET_START_VIA_UNIT);
  assert.equal(viaUnitAt, -1,
    `install.sh must never start a unit through the restore's generic \$unit variable (line ${viaUnitAt + 1}): the socket is passed to that helper`);

  // ... and `enable` is fine, so it stays where section 9 has it.
  const { code } = section9();
  assert.ok(at(code, /systemctl enable "\$SOCKET_UNIT_NAME"/) >= 0,
    "the socket is still enable'd: that is what survives a boot");

  // ... and the restart is still there, exactly as it was: asked for non-blocking, under the cap.
  const restartAt = at(code, /systemctl restart --no-block "\$GATEWAY_UNIT_NAME"/);
  assert.ok(restartAt >= 0, "the gateway restart is still in section 9");
  assert.match(code[restartAt], /^timeout "\$STEP_TIMEOUT" systemctl restart --no-block "\$GATEWAY_UNIT_NAME" \|\| fail /,
    "under the step cap and failing the run if systemd refuses it");
});

test("the socket is enabled before the restart, and the restart is what starts it", () => {
  const { code } = section9();

  const enableAt = at(code, /systemctl enable "\$SOCKET_UNIT_NAME"/);
  const restartAt = at(code, /systemctl restart --no-block "\$GATEWAY_UNIT_NAME"/);
  assert.ok(enableAt >= 0, "the door socket is still enable'd (so it survives a boot)");
  assert.ok(restartAt > enableAt,
    "and enable comes BEFORE the gateway restart, which is the step that starts the socket");

  // The enablement stays capped and fatal: a socket that will not be enabled is a door that
  // disappears at the next boot, which is not an install anyone wanted.
  assert.match(code[enableAt], /^timeout "\$STEP_TIMEOUT" systemctl enable "\$SOCKET_UNIT_NAME" >\/dev\/null \|\| fail /,
    "under the step cap, and a failure fails the run");

  // The daemon-reload still precedes both: the drop-in's Wants=/After= are only in force for
  // systemd once it has re-read the unit.
  const reloadAt = at(code, /^timeout "\$STEP_TIMEOUT" systemctl daemon-reload \|\| fail /);
  assert.ok(reloadAt >= 0 && reloadAt < enableAt, "the daemon-reload comes first");
});

test("the is-active socket check comes after the wait for a new gateway InvocationID", () => {
  const { code, start } = section9();

  // The wait is the gate: the socket is only checked once the NEW gateway process is active,
  // because until then "the socket is down" is an expected state, not a failure.
  const waitGateAt = at(code, /^if ! wait_for_new_gateway_invocation; then$/);
  assert.ok(waitGateAt >= 0, "the new-InvocationID wait is still a gating check");

  // The listener proofs live in section 10, so they are found in the whole file, not in section 9.
  const healthGateAt = fileAt(/^if ! wait_for_gateway_health; then$/);
  assert.ok(healthGateAt > start + waitGateAt, "the listener checks still come after the wait");

  const activeAt = at(code, /systemctl is-active --quiet "\$SOCKET_UNIT_NAME"/);
  assert.ok(activeAt >= 0,
    "the socket is proved active with 'systemctl is-active --quiet' (which says nothing on stdout and answers in its exit status)");
  assert.ok(activeAt > waitGateAt,
    "and only AFTER the wait reported a new, active gateway invocation");

  // Under the same per-step cap as its neighbours, and fatal through the existing `fail` (which
  // is what starts the restore).
  const active = code.slice(activeAt, activeAt + 2).join("\n");
  assert.match(active, /timeout "\$STEP_TIMEOUT" systemctl is-active --quiet "\$SOCKET_UNIT_NAME"/,
    "the check is capped by STEP_TIMEOUT like every other step here");
  assert.match(active, /\|\| fail "\$SOCKET_UNIT_NAME is not active after the gateway restart"/,
    "and a socket that is not active fails the run with the fixed message");

  // It is inside section 9, ahead of the listener proofs in section 10.
  assert.ok(start + activeAt < healthGateAt,
    "the socket check comes before the health and round-trip checks");
});

test("install.sh never reads a Sockets= property back out of systemd", () => {
  // THE PROBE THAT COULD NOT PASS: systemd has no `Sockets` property, so `systemctl show -p Sockets
  // --value` prints an EMPTY string and exits 0. A check on that answer therefore fails on every
  // host this installer runs on — the run aborts, the restore puts a correct install back, and
  // production is restarted a second time for nothing.
  const raw = rawLines().join("\n");
  const code = withoutComments(rawLines()).join("\n");
  // The CODE carries no such read; the comments may name the removed probe (the step-budget comment
  // does, so it cannot quietly come back), which is not a read.
  assert.doesNotMatch(code, /-p\s+Sockets\b/,
    "no `-p Sockets` read anywhere in install.sh's commands, the generated undo script included");
  assert.doesNotMatch(code, /systemctl\s+show[^\n]*\bSockets\b/,
    "and nothing reads a Sockets= answer out of `systemctl show`");
  assert.doesNotMatch(code, /GATEWAY_SOCKETS/,
    "the variable and its case block are gone, not merely unreachable");
  assert.doesNotMatch(code, /does not name \$SOCKET_UNIT_NAME in its Sockets=/,
    "and so is the refusal that read it");

  // What proves the fd instead: section 10's round trip through the listener, which answers its
  // 503 page whenever the door cannot be reached — so the approved sandboxed 404 only comes back
  // when the socket is there AND the gateway is serving it.
  const comments = rawLines().filter((line) => /^\s*#/.test(line)).join("\n");
  assert.match(comments, /round trip/i,
    "the comments say the round trip through the listener is what proves the gateway holds the fd");
  assert.match(comments, /no such property/,
    "and say why the property is not read back: systemd does not have it");
  assert.match(comments, /503/, "naming the page a listener answers without the door");
});

test("section 9's comment explains why the socket is not started by hand", () => {
  const { comments } = section9();

  // The reason, the symptom and the mechanism, so the next reader cannot "fix" the order back.
  assert.match(comments, /already active/, "the comment quotes the refusal's own reason");
  assert.match(comments, /refus/i, "and says systemd refuses it");
  assert.match(comments, /systemctl start/i, "naming the command that must not be there");
  assert.match(comments, /Wants=/, "and the drop-in's Wants= that pulls the socket up");
  assert.match(comments, /After=/, "After=, which is what puts it before the new process");
  assert.match(comments, /Sockets=/, "and Sockets=, which is what hands the fd over");
  assert.match(comments, /restart/, "the restart is named as the thing that starts it");
});

test("the step budget names the one socket check and no socket start", () => {
  const comments = rawLines().filter((line) => /^\s*#/.test(line)).join("\n");

  // CAPPED_STEPS is a count, so a step that moves in or out has to move in the comment beside it
  // too: the arithmetic (and the deadman's cap) is derived from that number.
  assert.doesNotMatch(comments, /enable\+start of the socket/,
    "the budget no longer counts a socket start (that step is gone)");
  assert.match(comments, /enable of the socket/, "it counts the enable");
  assert.match(comments, /is-active of the socket/, "and the socket's is-active check");
  assert.doesNotMatch(comments, /Sockets= read/,
    "and no longer counts a Sockets= read: that probe is gone");
  assert.match(comments, /`-p Sockets` read/,
    "the comment names the removed probe, so it cannot quietly come back");
  assert.match(rawLines().join("\n"), /^CAPPED_STEPS=\d+$/m, "CAPPED_STEPS is still a named count");
});

test("install.sh still parses after the section 9 reordering", () => {
  // The checks above read this file as text, so the one thing a text scan cannot notice is a
  // broken continuation or case block in the lines that changed. `bash -n` reads the whole
  // script and runs none of it — no root, no systemctl, no /run on this machine.
  const run = spawnSync("bash", ["-n", INSTALL], { encoding: "utf8", timeout: 30_000 });
  assert.equal(run.status, 0, `bash -n install.sh: ${run.stderr}`);
});