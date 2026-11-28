#!/usr/bin/env node
/**
 * Render the native runtime's host files from their tracked templates.
 *
 *   node scripts/ops/native-runtime/render-unit.mjs \
 *     --crow-home <abs CROW_HOME> --wrapper <abs installed wrapper path> \
 *     --gateway-unit <the gateway's systemd unit, e.g. crow-gateway.service> \
 *     --gateway-user <the gateway's user> --out <dir>
 *
 * Writes `crow-native@.service` and `50-crow-native.rules` into --out and
 * nothing else. It installs nothing: copying them to /etc/systemd/system and
 * /etc/polkit-1/rules.d (root, in a registered window) is the operator's step.
 * The tracked templates hold placeholders only, so no real path or user name
 * lives in the repo.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, normalize } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const UNIT_TEMPLATE = join(HERE, "crow-native@.service");
const RULE_TEMPLATE = join(HERE, "50-crow-native.rules");

const USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/;
/** A systemd service unit name (an instance name included): no path, no specifier. */
const UNIT_RE = /^[A-Za-z0-9][A-Za-z0-9@._:-]{0,200}\.service$/;
/** A path systemd and the unit can carry verbatim: absolute, normalized, and no
 * whitespace, quote, backslash, `%` (a systemd specifier) or `$`. */
const PATH_RE = /^\/[A-Za-z0-9._@+\/-]*$/;

function checkPath(value, what) {
  if (typeof value !== "string" || !isAbsolute(value) || !PATH_RE.test(value) || normalize(value) !== value || value.split("/").includes("..")) {
    throw new Error(`${what}: an absolute, normalized path without spaces, quotes, % or $ is required`);
  }
  return value.replace(/\/+$/, "") || "/";
}

function checkUser(value, what) {
  if (typeof value !== "string" || !USER_RE.test(value)) throw new Error(`${what}: not a plain user name`);
  return value;
}

export function renderUnit({ crowHome, wrapper, gatewayUnit } = {}) {
  const home = checkPath(crowHome, "crowHome");
  const wrap = checkPath(wrapper, "wrapper");
  if (typeof gatewayUnit !== "string" || !UNIT_RE.test(gatewayUnit) || gatewayUnit.includes("..")) {
    throw new Error("gateway unit: a plain systemd .service unit name is required");
  }
  return readFileSync(UNIT_TEMPLATE, "utf8")
    .replaceAll("@CROW_HOME@", home)
    .replaceAll("@WRAPPER@", wrap)
    .replaceAll("@GATEWAY_UNIT@", gatewayUnit);
}

export function renderPolkitRule({ gatewayUser } = {}) {
  const user = checkUser(gatewayUser, "gateway user");
  return readFileSync(RULE_TEMPLATE, "utf8").replaceAll("@GATEWAY_USER@", user);
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (!k.startsWith("--") || i + 1 >= argv.length) throw new Error(`bad argument ${k}`);
    out[k.slice(2)] = argv[++i];
  }
  return out;
}

export function main(argv = process.argv.slice(2)) {
  const a = parseArgs(argv);
  for (const k of ["crow-home", "wrapper", "gateway-unit", "gateway-user", "out"]) if (!a[k]) throw new Error(`--${k} is required`);
  const unit = renderUnit({ crowHome: a["crow-home"], wrapper: a.wrapper, gatewayUnit: a["gateway-unit"] });
  const rule = renderPolkitRule({ gatewayUser: a["gateway-user"] });
  mkdirSync(a.out, { recursive: true });
  writeFileSync(join(a.out, "crow-native@.service"), unit, { mode: 0o644 });
  writeFileSync(join(a.out, "50-crow-native.rules"), rule, { mode: 0o644 });
  console.log(`rendered crow-native@.service and 50-crow-native.rules into ${a.out}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  try {
    main();
  } catch (err) {
    console.error(`render-unit: ${err.message}`);
    process.exit(1);
  }
}
