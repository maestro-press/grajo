/**
 * The public-link installer's FRONT wording and its two new aliases (Reports Task 6d, run 2; rev 4
 * item 4, rev 4.1 minor).
 *
 * The listener is only half of "public report links": something has to answer the public address in
 * front of it, and that something is not always the Tailscale artifacts sidecar. So the installer's
 * help text and messages say "front", the two variables keep their old names and gain an alias with
 * FRONT in it, and a pair that is set twice with values that disagree is REFUSED rather than resolved
 * (an interface or an address is not a detail to guess at: the wrong one quietly scopes the firewall
 * rule to the wrong packets).
 *
 * install.sh is pure shell around systemd and root, so the only seam that can be tested on a scratch
 * box is the one it grew for this: `--check-env` validates the three inputs and exits — 0 when they
 * are well formed, 2 with the refusal line when they are not — before the root check, before the wall
 * clock and before anything is read off the machine. Every case below runs that, with a sanitized
 * environment and no sudo.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const INSTALL = join(ROOT, "scripts", "artifact-public", "install.sh");
const SOURCE = readFileSync(INSTALL, "utf8");

const BIND = "192.0.2.10";
const IFACE = "br-front0";
const FRONT_IP = "192.0.2.11";

/** Run `--check-env` with ONLY the variables it validates (never the harness's own environment). */
function checkEnv(vars) {
  const env = { PATH: process.env.PATH || "/usr/bin:/bin", HOME: process.env.HOME || "/tmp", ...vars };
  const run = spawnSync("bash", [INSTALL, "--check-env"], { encoding: "utf8", timeout: 30_000, env });
  return { status: run.status, out: run.stdout || "", err: run.stderr || "" };
}

const base = { CROW_ARTIFACT_PUBLIC_BIND: BIND };

// ─── 1. the original names still work ─────────────────────────────────

test("--check-env accepts the original CROW_ARTIFACT_BRIDGE_IF / CROW_ARTIFACT_SIDECAR_IP names", () => {
  const r = checkEnv({
    ...base,
    CROW_ARTIFACT_BRIDGE_IF: IFACE,
    CROW_ARTIFACT_SIDECAR_IP: FRONT_IP,
  });
  assert.equal(r.status, 0, r.err);
  assert.match(r.out, new RegExp(`front address ${FRONT_IP.replace(/\./g, "\\.")} on ${IFACE}`),
    "the resolved values are reported, and the line says front");
});

// ─── 2. the new aliases work on their own ─────────────────────────────

test("--check-env accepts the new CROW_ARTIFACT_FRONT_IF / CROW_ARTIFACT_FRONT_IP aliases alone", () => {
  const r = checkEnv({
    ...base,
    CROW_ARTIFACT_FRONT_IF: "tailscale0",
    CROW_ARTIFACT_FRONT_IP: "192.0.2.12",
  });
  assert.equal(r.status, 0, r.err);
  assert.match(r.out, /front address 192\.0\.2\.12 on tailscale0/, "the alias is the value the rule would use");
});

test("--check-env accepts both names of a pair when they agree", () => {
  const r = checkEnv({
    ...base,
    CROW_ARTIFACT_BRIDGE_IF: IFACE,
    CROW_ARTIFACT_FRONT_IF: IFACE,
    CROW_ARTIFACT_SIDECAR_IP: FRONT_IP,
    CROW_ARTIFACT_FRONT_IP: FRONT_IP,
  });
  assert.equal(r.status, 0, r.err);
});

// ─── 3. a pair that disagrees is refused, not resolved ────────────────

test("an old name and its alias that differ REFUSE the run (exit 2) instead of picking one", () => {
  const iface = checkEnv({
    ...base,
    CROW_ARTIFACT_BRIDGE_IF: IFACE,
    CROW_ARTIFACT_FRONT_IF: "br-other0",
    CROW_ARTIFACT_SIDECAR_IP: FRONT_IP,
  });
  assert.equal(iface.status, 2, "a conflicting interface is a refusal");
  assert.match(iface.err, /CROW_ARTIFACT_BRIDGE_IF/);
  assert.match(iface.err, /CROW_ARTIFACT_FRONT_IF/);
  assert.match(iface.err, new RegExp(IFACE), "it names the value the old name holds");
  assert.match(iface.err, /br-other0/, "and the value the alias holds");
  assert.match(iface.err, /Nothing was changed/, "and says nothing was changed");

  const address = checkEnv({
    ...base,
    CROW_ARTIFACT_BRIDGE_IF: IFACE,
    CROW_ARTIFACT_SIDECAR_IP: FRONT_IP,
    CROW_ARTIFACT_FRONT_IP: "192.0.2.99",
  });
  assert.equal(address.status, 2, "a conflicting address is a refusal too");
  assert.match(address.err, /CROW_ARTIFACT_SIDECAR_IP/);
  assert.match(address.err, /CROW_ARTIFACT_FRONT_IP/);
  assert.match(address.err, /192\.0\.2\.99/);
  assert.match(address.err, /Nothing was changed/);
});

// ─── 4. the shape checks still apply, through either name ─────────────

test("--check-env still refuses a missing, wildcard or malformed input, naming both names", () => {
  const missing = checkEnv(base);
  assert.equal(missing.status, 2);
  assert.match(missing.err, /CROW_ARTIFACT_BRIDGE_IF \(alias: CROW_ARTIFACT_FRONT_IF\) is not set/);

  const wildcard = checkEnv({ ...base, CROW_ARTIFACT_BRIDGE_IF: IFACE, CROW_ARTIFACT_SIDECAR_IP: "0.0.0.0" });
  assert.equal(wildcard.status, 2, "the all-interfaces address is still refused");
  assert.match(wildcard.err, /CROW_ARTIFACT_SIDECAR_IP \(alias: CROW_ARTIFACT_FRONT_IP\)/);

  const badName = checkEnv({ ...base, CROW_ARTIFACT_FRONT_IF: "bad iface", CROW_ARTIFACT_FRONT_IP: FRONT_IP });
  assert.equal(badName.status, 2);
  assert.match(badName.err, /must be an interface name/);

  const noBind = checkEnv({ CROW_ARTIFACT_BRIDGE_IF: IFACE, CROW_ARTIFACT_SIDECAR_IP: FRONT_IP });
  assert.equal(noBind.status, 2);
  assert.match(noBind.err, /CROW_ARTIFACT_PUBLIC_BIND is not set/);
});

// ─── 5. the wording, and the notes ───────────────────────────────────

test("the help text and messages say front, and keep the sidecar where it names the Tailscale sidecar", () => {
  assert.match(SOURCE, /CROW_ARTIFACT_FRONT_IF/, "the alias is in the help text");
  assert.match(SOURCE, /CROW_ARTIFACT_FRONT_IP/, "both aliases are");
  assert.match(SOURCE, /--check-env/, "and the validation mode is documented");
  assert.match(SOURCE, /FRONT's own interface, from the FRONT's own address/, "the ufw rule's line says front");
  assert.match(SOURCE, /the interface the front's packets arrive on/, "so does the refusal");
  assert.match(SOURCE, /the front's own IPv4 address/, "and the address refusal");
  assert.doesNotMatch(SOURCE, /sidecar bridge interface/i, "the sidecar-only wording is gone from the rule");
  // The Tailscale sidecar is still named where it IS the sidecar: the sample front and this note.
  assert.match(SOURCE, /TAILSCALE SIDECAR NEEDS A CONTAINER RESTART AFTER ITS serve\.json CHANGES/,
    "the restart note is there");
  assert.match(SOURCE, /docker restart/, "and says what to do");
  assert.match(SOURCE, /restart that container after editing serve\.json/, "and says it once more at the end");
});

test("install.sh still parses after the front-alias changes", () => {
  const run = spawnSync("bash", ["-n", INSTALL], { encoding: "utf8", timeout: 30_000 });
  assert.equal(run.status, 0, `bash -n install.sh: ${run.stderr}`);
});