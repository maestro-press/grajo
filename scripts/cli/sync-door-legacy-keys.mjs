#!/usr/bin/env node
/**
 * `sync-door-legacy-keys` — the owner's ONLY way to remove a key from the sync door's legacy list
 * (F1 §3.5, I2).
 *
 * WHAT THE LIST IS. A `crow_context` section whose key already starts with the reserved `bot.`
 * prefix, found at boot, predates the prefix convention: no bot may claim it, so the door refuses
 * every key on the list (`<CROW_HOME>/secrets/sync-door-legacy-bot-keys.json`, written once by
 * `servers/gateway/boot/sync-door-legacy-keys.js`).
 *
 * WHY A CLI AND NOT A PRUNE. The converter used to drop a key once its section no longer existed.
 * That handed the protection away: a bot could delete the owner's section, wait for the hourly
 * pass, re-create its own row under that key and push it through the door, overwriting the owner's
 * copy on every peer. A listed key is therefore a TOMBSTONE — the converter never removes one, and
 * this CLI removes one only for the owner, and only once the section is really gone:
 *
 *   node scripts/cli/sync-door-legacy-keys.mjs --list
 *       Every listed key, escaped (a section key is a string a bot can write), and whether that
 *       section still exists on this instance. crow.db is opened READ-ONLY.
 *
 *   node scripts/cli/sync-door-legacy-keys.mjs --forget <sectionKey>
 *       Removes ONE listed key. Refused while the section still exists (rename or delete it first,
 *       in the dashboard or with crow_delete_context_section, and let that change reach your other
 *       Crows), refused for a key that is not listed, and refused when the list cannot be read.
 *
 * The one writer of the list file is the converter's own `writeSyncDoorLegacyKeys`, so the format
 * stays single-sourced. If the converter is running on its hourly pass at the same moment it may
 * re-read a list that no longer holds the forgotten key; it only ever writes a snapshot when the
 * file is MISSING, so a successful `--forget` is not undone. Run it as the user the gateway runs as,
 * with that instance's CROW_HOME.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";

import { resolveCrowHome, resolveInstanceDataDir } from "../../servers/shared/crow-home.js";
import {
  readSyncDoorLegacyKeyState, syncDoorLegacyKeysPath,
} from "../../servers/shared/sync-door-ledger.js";
import { writeSyncDoorLegacyKeys } from "../../servers/gateway/boot/sync-door-legacy-keys.js";

/** Bot-written text, printable: everything outside printable ASCII escaped. */
export function safeText(v) {
  return String(v).replace(/[^\x20-\x7e]/gu, (c) => {
    const cp = c.codePointAt(0);
    return cp > 0xffff ? `\\u{${cp.toString(16)}}` : `\\u${cp.toString(16).padStart(4, "0")}`;
  });
}

function usage() {
  process.stderr.write(
    "usage:\n"
    + "  node scripts/cli/sync-door-legacy-keys.mjs --list\n"
    + "  node scripts/cli/sync-door-legacy-keys.mjs --forget <sectionKey>\n",
  );
  return 2;
}

function dbPath() {
  if (process.env.CROW_DB_PATH) return process.env.CROW_DB_PATH;
  return join(resolveInstanceDataDir(process.env), "crow.db");
}

/** Which of `keys` still exist as `crow_context` sections on this instance (read-only). */
function sectionsPresent(dbFile, keys) {
  const present = new Set();
  if (!existsSync(dbFile) || keys.length === 0) return present;
  let db = null;
  try {
    db = new Database(dbFile, { readonly: true, fileMustExist: true });
    const stmt = db.prepare("SELECT 1 AS present FROM crow_context WHERE section_key = ?");
    for (const key of keys) if (stmt.get(key)) present.add(key);
  } catch {
    // A store with no crow_context table (or an unreadable one): nothing is reported as present, and
    // `--forget` then still refuses (it needs a POSITIVE absence it cannot have).
    return null;
  } finally {
    try { db?.close(); } catch { /* closed */ }
  }
  return present;
}

/**
 * The list, with each key's section presence, for `--list`.
 * @returns {{ready: boolean, keys: Array<{key: string, present: boolean|null}>}}
 */
export function listLegacyKeys({ dbFile = dbPath(), env = process.env } = {}) {
  const state = readSyncDoorLegacyKeyState(env);
  const present = sectionsPresent(dbFile, state.keys);
  return {
    ready: state.ready,
    keys: state.keys.map((key) => ({ key, present: present === null ? null : present.has(key) })),
  };
}

/**
 * Remove ONE listed key, for the owner.
 * @returns {{ok: true, key: string, remaining: number} | {ok: false, message: string}}
 */
export function forgetLegacyKey({ dbFile = dbPath(), key, env = process.env } = {}) {
  if (typeof key !== "string" || key === "") return { ok: false, message: "not forgotten: give the exact section key (see --list)" };
  const state = readSyncDoorLegacyKeyState(env);
  if (!state.ready) return { ok: false, message: "not forgotten: the list is missing or unreadable, so there is nothing to remove" };
  if (!state.keys.includes(key)) return { ok: false, message: "not forgotten: no listed key has that name (see --list)" };
  const present = sectionsPresent(dbFile, [key]);
  if (present === null || present.has(key)) {
    // A section that is still there would be claimable by the bot whose prefix it carries.
    return { ok: false, message: "not forgotten: that section still exists here. Rename or delete it first, let that reach your other Crows, then run this again." };
  }
  const remaining = state.keys.filter((k) => k !== key);
  try {
    writeSyncDoorLegacyKeys(remaining, env);
  } catch (err) {
    return { ok: false, message: `not forgotten: the list could not be written (${(err && err.code) || "error"})` };
  }
  return { ok: true, key, remaining: remaining.length };
}

function main(argv) {
  const args = argv.slice(2);
  const list = args[0] === "--list" && args.length === 1;
  const forget = args[0] === "--forget" && args.length === 2;
  if (!list && !forget) return usage();
  let crowHome;
  try { crowHome = resolveCrowHome(); } catch (err) { process.stderr.write(`${err.message}\n`); return 2; }

  const env = process.env;
  process.stdout.write(`CROW_HOME:  ${crowHome}\nlist file:  ${syncDoorLegacyKeysPath(env)}\n\n`);

  if (forget) {
    const r = forgetLegacyKey({ dbFile: dbPath(), key: args[1], env });
    if (!r.ok) { process.stderr.write(`${r.message}\n`); return 1; }
    process.stdout.write(`forgotten: ${safeText(r.key)} (${r.remaining} key(s) still listed)\n`);
    return 0;
  }

  const { ready, keys } = listLegacyKeys({ dbFile: dbPath(), env });
  if (!ready) {
    process.stdout.write("the list is missing or unreadable: the door refuses every bot. context key until the next boot writes the list\n");
    return 0;
  }
  if (keys.length === 0) {
    process.stdout.write("no legacy bot-prefixed context section is listed\n");
    return 0;
  }
  for (const entry of keys) {
    const where = entry.present === true ? "the section still exists here"
      : entry.present === false ? "the section is gone from this instance"
        : "this instance's crow.db could not be read";
    process.stdout.write(`| ${safeText(entry.key)}\n|   ${where}\n`);
  }
  process.stdout.write("\nRemove one (only once its section is gone): node scripts/cli/sync-door-legacy-keys.mjs --forget '<sectionKey>'\n");
  return 0;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  process.exitCode = main(process.argv);
}