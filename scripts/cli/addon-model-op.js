#!/usr/bin/env node
/**
 * `addon-model-op` — grant, revoke or show the owner's model-op grants for walled
 * add-ons (`modelOps` in `<CROW_HOME>/addon-walls.json`).
 *
 * A granted add-on may call exactly one model operation (embeddings) through the
 * gateway's own model door, and the gateway always uses the granted
 * `<provider>/<model>`, whatever the add-on asks for. The grant is read on every
 * call, so a revoke lands on the add-on's next request; a running add-on picks up
 * a NEW grant on its next start (the spawn mints the token the relay injects).
 *
 * Usage (run in the instance's own environment — CROW_HOME decides the file):
 *   node scripts/cli/addon-model-op.js grant <addon-id> embeddings <provider>/<model>
 *   node scripts/cli/addon-model-op.js revoke <addon-id> embeddings
 *   node scripts/cli/addon-model-op.js show
 *
 * `show` prints `<addon-id> <op> <provider>/<model>` per grant. A grant warns (and
 * still writes) when the provider is not an enabled provider in crow.db, which
 * is opened read-only. A wall file that exists but does not parse is never
 * written over. The write goes
 * through the wall file's one writer (servers/shared/addon-walls-file.js
 * `setModelOps`), so the gateway's outside-change watch reports it like any other
 * edit made from outside its own process. There is no UI for this on purpose.
 */
import { pathToFileURL } from "node:url";

import Database from "better-sqlite3";
import { resolveCrowHome } from "../../servers/shared/crow-home.js";
import { resolveDbPath } from "../../servers/db.js";
import { addonModelOpGrants, setModelOps } from "../../servers/shared/addon-walls-file.js";
import { isAddonModelGrantValue, isAddonModelOp } from "../../servers/shared/addon-model-door.js";

const USAGE = `Usage:
  node scripts/cli/addon-model-op.js grant <addon-id> embeddings <provider>/<model>
  node scripts/cli/addon-model-op.js revoke <addon-id> embeddings
  node scripts/cli/addon-model-op.js show`;

const ADDON_ID_RE = /^[a-z0-9][a-z0-9-]*$/;

/**
 * This instance's enabled provider ids, through a READ-ONLY handle (never writes,
 * never creates the database), or null when they cannot be read.
 */
function enabledProviderIds() {
  let db = null;
  try {
    db = new Database(resolveDbPath(), { readonly: true, fileMustExist: true });
    db.pragma("busy_timeout = 5000");
    return new Set(db.prepare("SELECT id FROM providers WHERE disabled = 0").all().map((r) => r.id));
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch { /* gone */ }
  }
}

/** Run the CLI. Returns the exit code: 0 ok, 1 refused or bad input. */
export async function main({ argv = process.argv.slice(2), stdout = process.stdout, stderr = process.stderr } = {}) {
  const out = (s) => stdout.write(s);
  const fail = (s) => { stderr.write(`${s}\n`); return 1; };
  if (argv.includes("--help") || argv.includes("-h")) { out(`${USAGE}\n`); return 0; }

  const crowHome = resolveCrowHome();
  const [cmd, id, op, value, ...rest] = argv;

  if (cmd === "show" && argv.length === 1) {
    const grants = addonModelOpGrants(crowHome);
    for (const gid of Object.keys(grants).sort()) {
      for (const gop of Object.keys(grants[gid]).sort()) out(`${gid} ${gop} ${grants[gid][gop]}\n`);
    }
    return 0;
  }
  if (cmd !== "grant" && cmd !== "revoke") return fail(USAGE);
  if (rest.length || (cmd === "grant" ? value === undefined : value !== undefined)) return fail(USAGE);
  if (typeof id !== "string" || !ADDON_ID_RE.test(id)) return fail("that is not a valid add-on id; nothing was written");
  if (!isAddonModelOp(op)) return fail("that is not a model operation an add-on may be granted; nothing was written");
  if (cmd === "grant" && !isAddonModelGrantValue(value)) return fail("that is not a <provider>/<model> value; nothing was written");

  if (!setModelOps(crowHome, id, op, cmd === "grant" ? value : null)) {
    return fail("addon-walls.json exists but is not a readable document; nothing was written");
  }
  if (cmd === "grant") {
    // A warning, not a refusal: the gateway checks the provider on every call anyway.
    const ids = enabledProviderIds();
    const provider = value.slice(0, value.indexOf("/"));
    if (!ids) stderr.write("warning: could not read this instance's providers; the provider was not checked\n");
    else if (!ids.has(provider)) stderr.write("warning: that provider is not an enabled provider on this instance; calls will fail until it is\n");
  }
  out(cmd === "grant" ? `${id} ${op} ${value}\n` : `${id} ${op} revoked\n`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((code) => process.exit(code), (err) => {
    console.error(`FAIL: ${err?.code || "error"}`);
    process.exit(1);
  });
}
