/**
 * The repo-shipped host files for the native runtime's own user
 * (scripts/ops/native-runtime/): the template unit renders with every directive the
 * design (Revision 1) names, and the TRACKED templates carry placeholders only
 * (public hygiene).
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { renderUnit, renderPolkitRule } from "../scripts/ops/native-runtime/render-unit.mjs";

const REPO = resolve(import.meta.dirname, "..");
const DIR = join(REPO, "scripts", "ops", "native-runtime");
const OUT = mkdtempSync(join(tmpdir(), "crow-native-render-"));
after(() => rmSync(OUT, { recursive: true, force: true }));

const HOME = "/srv/alex/.crow";
const WRAPPER = "/usr/local/lib/crow/native-launch.sh";
const GW = "crow-gateway.service";
const opts = { crowHome: HOME, wrapper: WRAPPER, gatewayUnit: GW };

const directives = (unit) => unit.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#") && !l.startsWith("["));

test("the rendered unit carries every directive the design names", () => {
  const unit = renderUnit(opts);
  const lines = directives(unit);
  const want = [
    // I1: a transient uid per unit, GPU through render only.
    "DynamicUser=yes",
    "SupplementaryGroups=render",
    // C1: the request arrives as a credential, never as environment.
    `LoadCredential=args:${HOME}/native-units/%i.args`,
    "UnsetEnvironment=LD_PRELOAD LD_AUDIT LD_LIBRARY_PATH",
    `ExecStart=${WRAPPER} %i`,
    "Restart=no",
    // I4: a gateway crash stops the unit.
    `BindsTo=${GW}`,
    `After=${GW}`,
    // The two read-only trees, and nothing else of the home.
    `BindReadOnlyPaths=${HOME}/data/models/blobs:/run/crow-native/blobs`,
    `BindReadOnlyPaths=${HOME}/data/runtimes/llamacpp:/run/crow-native/runtimes`,
    // I5.
    "ProtectHome=tmpfs",
    "TemporaryFileSystem=/mnt /media /srv",
    "NoNewPrivileges=yes",
    "PrivateTmp=yes",
    "ProtectSystem=strict",
    "CapabilityBoundingSet=",
    "AmbientCapabilities=",
    "RestrictNamespaces=yes",
    "RestrictSUIDSGID=yes",
    "LockPersonality=yes",
    "ProtectKernelTunables=yes",
    "ProtectKernelModules=yes",
    "ProtectKernelLogs=yes",
    "ProtectControlGroups=yes",
    "ProtectProc=invisible",
    "ProcSubset=pid",
    "SystemCallFilter=@system-service",
    "SystemCallArchitectures=native",
    "UMask=0077",
    "RestrictAddressFamilies=AF_INET AF_INET6",
    "IPAddressDeny=any",
    "IPAddressAllow=localhost",
    "DevicePolicy=closed",
    "DeviceAllow=/dev/kfd rw",
    // M3: a per-instance shader cache (the wrapper points Mesa at it).
    "CacheDirectory=crow-native/%i",
    // Extras (final round).
    "ProtectClock=yes",
    "ProtectHostname=yes",
    "RestrictRealtime=yes",
    "PrivateIPC=yes",
    "LimitCORE=0",
  ];
  for (const w of want) assert.ok(lines.includes(w), `missing: ${w}`);
  // Render nodes only — never the primary card nodes (no char-drm, no /dev/dri/card*).
  const devs = lines.filter((l) => l.startsWith("DeviceAllow="));
  assert.ok(devs.some((l) => /^DeviceAllow=\/dev\/dri\/renderD\d+ rw$/.test(l)), "a render node");
  for (const l of devs) assert.match(l, /^DeviceAllow=(\/dev\/kfd|\/dev\/dri\/renderD\d+) rw$/, l);
  // Gone with Revision 1.
  for (const gone of [/^EnvironmentFile=/, /^User=/, /^Group=/, /video/, /AF_UNIX/, /char-drm/, /^TemporaryFileSystem=\/home$/]) {
    assert.ok(!lines.some((l) => gone.test(l)), `must not carry ${gone}`);
  }
  assert.doesNotMatch(unit, /@[A-Z_]+@/, "no placeholder left");
  assert.ok(unit.includes("[Service]") && unit.includes("[Unit]"));
});

test("render refuses unsafe paths and names", () => {
  for (const crowHome of ["relative/.crow", "/a b/.crow", "/a%i/.crow", "/a\n/.crow", "/a\"/.crow", "", undefined, "/a/../b"]) {
    assert.throws(() => renderUnit({ ...opts, crowHome }), /crowHome|path/i, JSON.stringify(crowHome));
  }
  for (const wrapper of ["native-launch.sh", "/x y.sh", "/x;y"]) {
    assert.throws(() => renderUnit({ ...opts, wrapper }), /wrapper|path/i, wrapper);
  }
  for (const gatewayUnit of ["", undefined, "crow-gateway", "a b.service", "x.service\nExecStartPre=/bin/x", "../x.service", "%i.service", "crow-gateway.socket"]) {
    assert.throws(() => renderUnit({ ...opts, gatewayUnit }), /gateway unit/i, JSON.stringify(gatewayUnit));
  }
  assert.doesNotThrow(() => renderUnit({ ...opts, gatewayUnit: "crow-gateway@alex.service" }));
});

test("the CLI writes both rendered files into --out, and nothing else", () => {
  const r = spawnSync(process.execPath, [join(DIR, "render-unit.mjs"), "--crow-home", HOME, "--wrapper", WRAPPER, "--gateway-unit", GW, "--gateway-user", "alex", "--out", OUT], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(readdirSync(OUT).sort(), ["50-crow-native.rules", "crow-native@.service"]);
  assert.equal(readFileSync(join(OUT, "crow-native@.service"), "utf8"), renderUnit(opts));
  assert.equal(readFileSync(join(OUT, "50-crow-native.rules"), "utf8"), renderPolkitRule({ gatewayUser: "alex" }));
  const bad = spawnSync(process.execPath, [join(DIR, "render-unit.mjs"), "--crow-home", HOME, "--wrapper", WRAPPER, "--gateway-user", "alex", "--out", OUT], { encoding: "utf8" });
  assert.notEqual(bad.status, 0, "a missing --gateway-unit is refused");
});

test("the tracked templates carry placeholders only: no real path, host, address or user", () => {
  for (const name of ["crow-native@.service", "50-crow-native.rules", "native-launch.sh"]) {
    const text = readFileSync(join(DIR, name), "utf8");
    assert.doesNotMatch(text, /\/home\/[A-Za-z0-9_.-]+/, `${name}: a /home/<user> path`);
    assert.doesNotMatch(text, /\.ts\.net/, `${name}: a tailnet host`);
    assert.doesNotMatch(text, /\b(?:10|100|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}(?:\.\d{1,3})?\b/, `${name}: a private address`);
  }
  const unit = readFileSync(join(DIR, "crow-native@.service"), "utf8");
  for (const ph of ["@CROW_HOME@", "@WRAPPER@", "@GATEWAY_UNIT@"]) assert.ok(unit.includes(ph), `unit template uses ${ph}`);
  assert.ok(readFileSync(join(DIR, "50-crow-native.rules"), "utf8").includes("@GATEWAY_USER@"));
});
