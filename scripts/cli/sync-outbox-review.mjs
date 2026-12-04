#!/usr/bin/env node
/**
 * `sync-outbox-review` — the owner reviews the sync changes Crow is HOLDING (F1 §2.5).
 *
 * Since F1 a queued `sync_outbox` row is SEALED under `K_sync`, and the drain only ever sends a
 * sealed row. A row with no MAC — a raw INSERT, one queued by a process still running old code
 * across the deploy, one whose MAC is under a key that has since been reset — is HELD: never sent,
 * never purged unseen. The dashboard's Fix-it card is the everyday way to review them; this command
 * is the same review on the Crow host, and the only place `--close-window` and `--raise-hw` live.
 *
 *   node scripts/cli/sync-outbox-review.mjs --list [--class deploy-window|post-window]
 *       Every held change, grouped by (table, op) and class, oldest first, with its id, its key, its
 *       author (ALWAYS "unknown (unsealed)" — the row's own author column is bot-written) and its
 *       digest D. Nothing is sent, changed or deleted.
 *
 *   node scripts/cli/sync-outbox-review.mjs --show <id>
 *       That one change IN FULL: its escaped payload (control and invisible characters shown as
 *       \uXXXX), its age, its class and its digest.
 *
 *   node scripts/cli/sync-outbox-review.mjs --send <id> --digest <D>
 *       Seal exactly the change `--list`/`--show` digested — its table, its op and its payload bytes —
 *       with a FRESH lamport, a new entry_uuid and author "owner-approved", then drop the held row. A
 *       digest that no longer matches (the row changed after you looked, in its payload OR its table
 *       or op) is refused. Refused, too, for memories update/delete and for every erase (until
 *       portable sync ids ship), and for an id outside the high-water window of the five integer-id
 *       tables.
 *
 *   node scripts/cli/sync-outbox-review.mjs --discard <id>
 *   node scripts/cli/sync-outbox-review.mjs --discard-group <table>:<op>:<class>
 *       Delete the held row(s). Nothing was ever sent, and the ledger is not touched: a held row's
 *       entry_uuid is bot-chosen, so refusing the entry it names could refuse an owner's own queued
 *       change. The ledger's sweep prunes such an orphan on its own.
 *
 *   node scripts/cli/sync-outbox-review.mjs --close-window
 *       THE DEPLOY STEP. Run once, with the stale writers AND the bots stopped, right after an
 *       update: it records the exact set of held ids and digests in the host ledger
 *       (`secrets/sync-outbox-generations.json`, key `window_set`). Those are the deploy-window
 *       class ("probably your own, from apps still on old code"); anything held later, or changed
 *       afterwards, is post-window. Past 5000 held rows it refuses and says so.
 *
 *   node scripts/cli/sync-outbox-review.mjs --raise-hw <table> <n>
 *       Raise one integer-id table's high-water mark (§2.4) so its blocked rows send on the next
 *       drain pass. Shows `MAX(id)`, the table's `sqlite_sequence` and the ids blocked today; `n` may
 *       not exceed 2^40, and the mark never lowers.
 *
 * Run it as the user the gateway runs as, with that instance's CROW_HOME (and CROW_DB_PATH /
 * CROW_DATA_DIR when they are set for it). crow.db must belong to that Crow home — a review run
 * against another instance's database would seal rows into the wrong ledger. Every value read from
 * crow.db is printed escaped and after a `| ` prefix: these are bot-written strings, and a terminal
 * must not be talked into repainting itself.
 *
 * The rules themselves live in `servers/shared/sync-outbox-review.js` (shared with the Fix-it card),
 * and the write goes through the one sealed writer behind `sync-outbox-seam.js`. Never prints a key.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";

import { createDbClient } from "../../servers/db.js";
import { resolveCrowHome, resolveInstanceDataDir } from "../../servers/shared/crow-home.js";
import { maybeInstallHostOutboxSeal } from "../../servers/shared/sync-outbox-seam.js";
import * as review from "../../servers/shared/sync-outbox-review.js";
import { dbBelongsToHome } from "./bot-schedules.mjs";

const A = "node scripts/cli/sync-outbox-review.mjs";

function usage() {
  process.stderr.write(
    "usage:\n"
    + `  ${A} --list [--class deploy-window|post-window]\n`
    + `  ${A} --show <id>\n`
    + `  ${A} --send <id> --digest <D>\n`
    + `  ${A} --discard <id>\n`
    + `  ${A} --discard-group <table>:<op>:<class>\n`
    + `  ${A} --close-window\n`
    + `  ${A} --raise-hw <table> <n>\n`,
  );
  return 2;
}

/** This instance's crow.db (CROW_DB_PATH, else the instance data dir's). */
function dbPathOf() {
  if (process.env.CROW_DB_PATH) return process.env.CROW_DB_PATH;
  return join(resolveInstanceDataDir(process.env), "crow.db");
}

/** The display rule, re-exported so a test can pin it: control/invisible → `\uXXXX`. */
export const safeText = review.safeText;

/** `1 change` / `3 changes` (English-only CLI text). */
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** A held row's one-line description (every value escaped, after a `| ` prefix). */
function rowLine(row) {
  return `  #${row.id}  ${review.shown(row.table)} ${review.shown(row.op)}`
    + `  |  written ${review.shown(row.created_at, 30)}  |  ${row.author}\n`
    + `      |  key: ${row.key}  |  class: ${row.klass}\n`
    + `      |  digest ${row.digest}`;
}

/**
 * `--list`: every held change, grouped by class and (table, op).
 * @returns {Promise<{ok: boolean, lines?: string[], message?: string}>}
 */
export async function listHeld({ dbFile, klass = null } = {}) {
  const db = createDbClient(dbFile);
  try {
    const listing = await review.listHeldChanges(db, {});
    if (!listing.ok) return { ok: false, message: `not listed: the sync queue could not be read (${listing.reason})` };
    let rows = listing.rows;
    if (klass) {
      if (!review.HELD_CLASSES.includes(klass)) return { ok: false, message: `not listed: no such class "${review.safeText(klass)}" (use deploy-window or post-window)` };
      rows = rows.filter((r) => r.klass === klass);
    }
    if (listing.total === 0) return { ok: true, lines: ["no sync changes are waiting for review"] };
    const lines = [
      `${plural(listing.total, "held sync change")} waiting for review`,
      "author: always \"unknown (unsealed)\": a held row carries nothing trustworthy about who wrote it",
      "",
    ];
    for (const klassName of review.HELD_CLASSES) {
      const inClass = rows.filter((r) => r.klass === klassName);
      if (inClass.length === 0) continue;
      lines.push(klassName === review.CLASS_DEPLOY
        ? `== ${klassName} (from before you closed the update window) ==`
        : `== ${klassName} (arrived after it, or changed since) ==`);
      for (const group of review.groupHeldChanges(inClass)) {
        lines.push(`-- ${review.shown(group.table)}:${review.shown(group.op)}  (${plural(group.count, "change")})`);
        for (const row of inClass.filter((r) => r.table === group.table && r.op === group.op)) lines.push(rowLine(row));
      }
      lines.push("");
    }
    if (listing.capped) lines.push(`(only the first ${review.HELD_ROW_CAP} are listed; the rest stay held)`);
    lines.push(`Read one in full:  ${A} --show <id>`);
    lines.push(`Send one:          ${A} --send <id> --digest <D>`);
    lines.push(`Discard one:       ${A} --discard <id>`);
    lines.push(`Discard a group:   ${A} --discard-group <table>:<op>:<class>`);
    return { ok: true, lines };
  } catch (err) {
    return { ok: false, message: `not listed: ${review.safeText(err?.message ?? err)}` };
  } finally {
    try { db.close(); } catch { /* closed */ }
  }
}

/** `--show <id>`: one held change in full (escaped payload + digest). */
export async function showHeld({ dbFile, id } = {}) {
  const db = createDbClient(dbFile);
  try {
    const row = await review.readHeldRow(db, id);
    if (!row) return { ok: false, message: `no held sync change has id ${review.safeText(id)} (see --list)` };
    const windowRes = await review.listHeldChanges(db, { cap: review.HELD_ROW_CAP });
    const klass = windowRes.ok ? (windowRes.rows.find((r) => r.id === row.id)?.klass ?? review.CLASS_POST) : review.CLASS_POST;
    const refusal = review.sendRefusalFor(row);
    const lines = [
      `sync change #${row.id}  ${review.shown(row.table_name)} ${review.shown(row.op)}  (${klass})`,
      `| written:  ${review.shown(row.created_at, 30)}`,
      `| author:   ${review.authorLabel("en")}`,
      `| key:      ${review.rowKeyOf(row)}`,
      `| lamport:  ${Number(row.lamport_ts)} (never trusted: a send mints a fresh one)`,
      `| digest    ${row.digest}`,
      `| payload (escaped):`,
      ...review.payloadForDisplay(row.row_json).split("\n").map((l) => `|   ${l}`),
      refusal
        ? `\nCrow will not send this one: ${refusal === "never-sends"
          ? "this kind of change (a memories update or delete, or any erase) stays on this Crow until portable sync ids ship"
          : refusal === "id-range"
            ? `its item number is outside this table's window (run ${A} --raise-hw)`
            : "its payload is not a usable row"}`
        : `\nIf this is yours: ${A} --send ${row.id} --digest ${row.digest}`,
    ];
    return { ok: true, lines, digest: row.digest, refusal };
  } catch (err) {
    return { ok: false, message: `not shown: ${review.safeText(err?.message ?? err)}` };
  } finally {
    try { db.close(); } catch { /* closed */ }
  }
}

/**
 * The seal must exist in THIS process before any verb that judges an id, reads the deploy-window
 * snapshot or writes the ledger: it is written by the gateway's boot, and `main()` installs it once
 * from the derived key. `--send` and the verbs below keep their own call, because they are also
 * reachable in-process (a test, an embedding) where `main()` never ran.
 */
async function ensureSeal() {
  const installed = await maybeInstallHostOutboxSeal();
  return installed
    ? null
    : "Crow cannot seal a sync change here: no usable sync-outbox.key in this Crow home's secrets/. Start the gateway once (it derives the key at boot), then run this again.";
}

/** `--send <id> --digest <D>`. */
export async function sendHeld({ dbFile, id, digest } = {}) {
  const missing = await ensureSeal();
  if (missing) return { ok: false, message: `not sent: ${missing}` };
  const db = createDbClient(dbFile);
  try {
    // Read the row BEFORE the send, for its table name only: the send deletes it.
    const before = await review.readHeldRow(db, id);
    const table = before ? before.table_name : "";
    const r = await review.sendHeldRow(db, { id, digest });
    if (r.ok) {
      const warning = review.notABotChange(table)
        ? "\nnote: this kind of change is not one a bot can normally queue."
        : "";
      return {
        ok: true,
        message: `sent: sealed change #${Number(id)} with a fresh lamport (${Number(r.lamport)}) and entry ${r.entryUuid}; `
          + "it goes to your other Crows on the next drain pass" + warning,
        entryUuid: r.entryUuid,
        lamport: r.lamport,
      };
    }
    switch (r.reason) {
      case "digest-stale":
        return { ok: false, message: "not sent: the digest does not match the change as it stands now (run --list again)" };
      case "never-sends":
        return { ok: false, message: "not sent: Crow does not send this kind of change (a memories update or delete, or any erase) until portable sync ids ship" };
      case "id-range":
        return { ok: false, message: `not sent: its item number is outside this table's window (run ${A} --raise-hw <table> <n>)` };
      case "not-held":
        return { ok: false, message: "not sent: no held sync change has that id (run --list)" };
      case "row-json":
        return { ok: false, message: "not sent: its payload is not a usable row, so nothing could be sealed" };
      default:
        return { ok: false, message: `not sent: ${review.safeText(r.reason)}` };
    }
  } catch (err) {
    return { ok: false, message: `not sent: ${review.safeText(err?.message ?? err)}` };
  } finally {
    try { db.close(); } catch { /* closed */ }
  }
}

/** `--discard <id>`. */
export async function discardHeld({ dbFile, id } = {}) {
  const db = createDbClient(dbFile);
  try {
    const r = await review.discardHeldRow(db, id);
    return r.ok
      ? { ok: true, message: `discarded: held sync change #${Number(id)} is gone; nothing was sent` }
      : { ok: false, message: `not discarded: no held sync change has that id (run --list)` };
  } catch (err) {
    return { ok: false, message: `not discarded: ${review.safeText(err?.message ?? err)}` };
  } finally {
    try { db.close(); } catch { /* closed */ }
  }
}

/** `--discard-group <table>:<op>:<class>` (the group key `--list` prints). */
export async function discardGroupHeld({ dbFile, group } = {}) {
  const parts = String(group ?? "").split(":");
  if (parts.length !== 3) return { ok: false, message: "not discarded: give <table>:<op>:<class> (see --list)" };
  const [table, op, klass] = parts;
  const db = createDbClient(dbFile);
  try {
    const r = await review.discardHeldGroup(db, { klass, table, op });
    if (!r.ok) return { ok: false, message: `not discarded: ${review.safeText(r.reason)}` };
    return { ok: true, message: `discarded: ${plural(r.count, "held sync change")} from ${review.shown(table)}:${review.shown(op)} (${review.shown(klass)}); nothing was sent` };
  } catch (err) {
    return { ok: false, message: `not discarded: ${review.safeText(err?.message ?? err)}` };
  } finally {
    try { db.close(); } catch { /* closed */ }
  }
}

/** `--close-window`: the deploy step (§2.5). */
export async function closeHeldWindow({ dbFile } = {}) {
  const missing = await ensureSeal();
  if (missing) return { ok: false, message: `not closed: ${missing}` };
  const db = createDbClient(dbFile);
  try {
    const r = await review.closeWindow(db);
    if (r.ok) {
      return {
        ok: true,
        message: r.count === 0
          ? "window closed: no sync changes were waiting, so the deploy-window class is empty"
          : `window closed: ${plural(r.count, "held sync change")} recorded as the deploy-window class`,
        count: r.count,
      };
    }
    if (r.reason === "too-many") return { ok: false, message: review.closeWindowMessage("en"), count: r.count };
    return { ok: false, message: `not closed: ${review.safeText(r.reason)}` };
  } catch (err) {
    return { ok: false, message: `not closed: ${review.safeText(err?.message ?? err)}` };
  } finally {
    try { db.close(); } catch { /* closed */ }
  }
}

/** `--raise-hw <table> <n>`. */
export async function raiseHighWater({ dbFile, table, value } = {}) {
  const missing = await ensureSeal();
  if (missing) return { ok: false, message: `not raised: ${missing}` };
  const db = createDbClient(dbFile);
  try {
    const r = await review.raiseHighWater(db, { table, value });
    if (!r.ok) {
      const why = r.reason === "table"
        ? `no such integer-id table "${review.shown(table)}" (one of: ${review.SYNC_ID_TABLES.join(", ")})`
        : r.reason === "range"
          ? "n must be a whole number from 0 to 2^40"
          : `the mark could not be written (${review.safeText(r.reason)})`;
      return { ok: false, message: `not raised: ${why}` };
    }
    const lines = [
      `${review.shown(table)}`,
      `| max id:      ${r.maxId === null ? "(unreadable)" : Number(r.maxId)}`,
      `| sequence:    ${r.seq === null ? "(unreadable)" : Number(r.seq)}`,
      `| blocked ids: ${r.blocked.length ? r.blocked.map((id) => `#${id}`).join(", ") : "(none)"}`,
      `| high-water:  ${Number(r.value)}${r.before !== null && r.before !== undefined ? ` (was ${Number(r.before)})` : ""}`,
      r.lowered ? "" : `| note: the mark never lowers, so ${Number(value)} changed nothing`,
    ].filter((l) => l !== "");
    return { ok: true, value: Number(r.value), lines, message: lines.join("\n") };
  } catch (err) {
    return { ok: false, message: `not raised: ${review.safeText(err?.message ?? err)}` };
  } finally {
    try { db.close(); } catch { /* closed */ }
  }
}

/**
 * The arguments alone: an array that starts with a flag is already it; anything else is
 * process.argv-shaped, so the node binary (and this script's own path) come off first.
 */
export function argsOf(argv) {
  const list = Array.isArray(argv) ? [...argv].map(String) : [];
  if (list.length === 0) return [];
  if (list[0].startsWith("-")) return list;
  return list.slice(list[1] && list[1].endsWith(".mjs") ? 2 : 1);
}

/**
 * The command line. `io` seeds every dependency a test needs to run it in-process.
 * `argv` is process.argv-shaped: a leading node binary (and the script) is dropped when present.
 * @param {string[]} argv
 * @returns {Promise<number>} the exit code
 */
export async function main(argv, io = {}) {
  const args = argsOf(argv);
  const out = typeof io.out === "function" ? io.out : (s) => process.stdout.write(`${s}\n`);
  const err = typeof io.err === "function" ? io.err : (s) => process.stderr.write(`${s}\n`);
  const fail = (message) => { err(message); return 1; };
  // A precondition (the wrong database, no database) is a usage error: exit 2, as the sibling
  // operator CLIs do. A verb that refused exits 1.
  const refuse = (message) => { err(message); return 2; };

  const emit = (r) => {
    if (!r.ok) return fail(r.message);
    if (Array.isArray(r.lines)) out(r.lines.join("\n"));
    else if (r.message) out(r.message);
    return 0;
  };

  if (!args.length) return usage();
  const verb = args[0];

  let crowHome;
  try { crowHome = resolveCrowHome(); } catch (e) { return refuse(e.message); }
  const dbFile = io.dbPath || dbPathOf();
  if (!existsSync(dbFile)) return refuse("crow.db not found for this instance (set CROW_HOME / CROW_DB_PATH)");
  const mismatch = dbBelongsToHome(dbFile, crowHome);
  if (mismatch) return refuse(mismatch);

  // EVERY verb judges or writes through the seal when this Crow home holds the derived key: the
  // deploy step `--close-window` (which answered `not closed: no-seal` on a real box, because
  // nothing here installed it), `--show`/`--list` (with no seal an id inside its window reads as
  // OUT of range and the deploy-window class as unreadable), `--raise-hw` and `--send`. One install,
  // before the switch; a home with no usable key keeps failing closed, verb by verb.
  await maybeInstallHostOutboxSeal();

  switch (verb) {
    case "--list": {
      const cls = args[1] === "--class" && args[2] ? args[2] : null;
      if (args.length > (cls ? 3 : 1)) return usage();
      return emit(await listHeld({ dbFile, klass: cls }));
    }
    case "--show":
      if (args.length !== 2) return usage();
      return emit(await showHeld({ dbFile, id: args[1] }));
    case "--send":
      if (args.length !== 4 || args[2] !== "--digest") return usage();
      return emit(await sendHeld({ dbFile, id: args[1], digest: args[3] }));
    case "--discard":
      if (args.length !== 2) return usage();
      return emit(await discardHeld({ dbFile, id: args[1] }));
    case "--discard-group":
      if (args.length !== 2) return usage();
      return emit(await discardGroupHeld({ dbFile, group: args[1] }));
    case "--close-window":
      if (args.length !== 1) return usage();
      return emit(await closeHeldWindow({ dbFile }));
    case "--raise-hw":
      if (args.length !== 3) return usage();
      return emit(await raiseHighWater({ dbFile, table: args[1], value: Number(args[2]) }));
    default:
      return usage();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main(process.argv).then((code) => { process.exitCode = code; }).catch((e) => {
    process.stderr.write(`${e?.message ?? e}\n`);
    process.exitCode = 1;
  });
}