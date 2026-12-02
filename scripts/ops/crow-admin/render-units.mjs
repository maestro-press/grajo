#!/usr/bin/env node
/**
 * Render crow-admin's two systemd units from their tracked templates.
 *
 *   node scripts/ops/crow-admin/render-units.mjs \
 *     --gateway-uid <n> --gateway-group <name> [--out <dir>]
 *
 * The gateway's uid is the ONLY peer `--accept` admits (`SO_PEERCRED`), and the
 * gateway's group is what the socket's mode 0660 admits. Both are rendered in, so
 * the installed units name this host's gateway exactly once and a later change of
 * uid means a re-render, never a wider door.
 *
 * Without --out the framed units go to stdout (a frame line is not unit syntax, so
 * the framed stream can never be installed by mistake). With --out the two unit
 * files are written into that directory and nothing else. It installs nothing:
 * copying them to /etc/systemd/system is the operator's step (install.sh, root, in
 * a window). The tracked templates hold placeholders only, so no real uid or group
 * name lives in this repo.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const SOCKET_TEMPLATE = join(HERE, "units", "crow-admin.socket");
const SERVICE_TEMPLATE = join(HERE, "units", "crow-admin@.service");

export const SOCKET_UNIT = "crow-admin.socket";
export const SERVICE_UNIT = "crow-admin@.service";

/** A decimal uid with no sign and no leading zero: what `--peer-uid` parses. */
const UID_RE = /^[0-9]{1,10}$/;
const MAX_UID = 4294967294;
/** A plain group name. Anything a group name cannot be is refused, not escaped. */
const GROUP_RE = /^[a-z_][a-z0-9_.-]{0,31}$/;

export function checkGatewayUid(value) {
  const text = typeof value === "number" && Number.isInteger(value) ? String(value) : value;
  if (typeof text !== "string" || !UID_RE.test(text)) throw new Error("gateway uid: a decimal uid is required");
  const number = Number(text);
  if (String(number) !== text) throw new Error("gateway uid: a decimal uid is required (no leading zeros)");
  if (number === 0) throw new Error("gateway uid: the gateway must not run as root");
  if (number > MAX_UID) throw new Error("gateway uid: that is not a uid");
  return text;
}

export function checkGatewayGroup(value) {
  if (typeof value !== "string" || !GROUP_RE.test(value)) throw new Error("gateway group: a plain group name is required");
  return value;
}

export function renderSocket({ gatewayGroup } = {}) {
  const group = checkGatewayGroup(gatewayGroup);
  return readTemplate(SOCKET_TEMPLATE).replaceAll("@GATEWAY_GROUP@", group);
}

export function renderService({ gatewayUid } = {}) {
  const uid = checkGatewayUid(gatewayUid);
  return readTemplate(SERVICE_TEMPLATE).replaceAll("@GATEWAY_UID@", uid);
}

/** A template's text, ending in exactly one newline (whatever the file ends with). */
function readTemplate(path) {
  return readFileSync(path, "utf8").replace(/\n*$/, "\n");
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (!key.startsWith("--") || i + 1 >= argv.length) throw new Error(`bad argument ${key}`);
    out[key.slice(2)] = argv[++i];
  }
  return out;
}

export function main(argv = process.argv.slice(2)) {
  const a = parseArgs(argv);
  for (const key of ["gateway-uid", "gateway-group"]) if (!a[key]) throw new Error(`--${key} is required`);
  const socket = renderSocket({ gatewayGroup: a["gateway-group"] });
  const service = renderService({ gatewayUid: a["gateway-uid"] });
  if (a.out) {
    mkdirSync(a.out, { recursive: true });
    writeFileSync(join(a.out, SOCKET_UNIT), socket, { mode: 0o644 });
    writeFileSync(join(a.out, SERVICE_UNIT), service, { mode: 0o644 });
    process.stdout.write(`rendered ${SOCKET_UNIT} and ${SERVICE_UNIT} into ${a.out}\n`);
    return;
  }
  process.stdout.write(`=== ${SOCKET_UNIT} ===\n${socket}=== ${SERVICE_UNIT} ===\n${service}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  try {
    main();
  } catch (err) {
    console.error(`render-units: ${err.message}`);
    process.exit(1);
  }
}