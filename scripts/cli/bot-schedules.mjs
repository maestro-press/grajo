#!/usr/bin/env node
/**
 * `bot-schedules` — the owner approves a bot routine (a `pipeline:botcron:` schedule) that Crow
 * is holding because it is not sealed (S26 round 5, F11).
 *
 * `schedules` is in crow.db, which a bot can write, so a routine made before schedule sealing (or
 * one a bot wrote) never runs until the owner approves it here:
 *
 *   node scripts/cli/bot-schedules.mjs --show
 *       A compact list of held routines: id, name, target bot, cron, where it delivers, and the
 *       first 80 characters of the goal. It prints NO digest: a preview is not what gets approved.
 *
 *   node scripts/cli/bot-schedules.mjs --show <scheduleId>
 *       EVERY field the approval digest covers: target bot id, cron, escalate, the label, the full
 *       deliver_to JSON and the FULL goal (escaped, wrapped, with its length and sha256), then the
 *       32-hex digest of exactly that content.
 *
 *   node scripts/cli/bot-schedules.mjs --approve <scheduleId> <digest>
 *       Re-reads the row, refuses if its digest is no longer the one given (the row changed after
 *       --show <id>), then seals it with creator "owner-approved". An approved routine runs on its
 *       cron as a plain bot job (never as the owner's own turn).
 *
 * Run it as the user the gateway runs as, with that instance's CROW_HOME (and CROW_DB_PATH /
 * CROW_DATA_DIR when they are set for it). crow.db is opened READ-ONLY: the seal is written to the
 * host file `<CROW_HOME>/secrets/bot-schedule-seals.json` through the one sealing module. Never
 * prints a key. Every string from crow.db (a bot can write it) is printed with control and
 * non-ASCII characters escaped, after a `| ` prefix. The cron scheduler reads the seal at each tick.
 */
import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { join, sep } from "node:path";
import Database from "better-sqlite3";

import { resolveCrowHome, resolveInstanceDataDir } from "../../servers/shared/crow-home.js";
import {
  BOTCRON_PREFIX, botScheduleDigest, botScheduleFields, botScheduleSealsPath, rowEnabled, sealBotSchedule,
  verifyBotSchedule,
} from "../../servers/shared/bot-schedule-seal.js";
import { isVoiceBotId } from "../../servers/shared/voice-bot.js";

const GOAL_PREVIEW = 80;

function usage() {
  process.stderr.write(
    "usage:\n"
    + "  node scripts/cli/bot-schedules.mjs --show\n"
    + "  node scripts/cli/bot-schedules.mjs --show <scheduleId>\n"
    + "  node scripts/cli/bot-schedules.mjs --approve <scheduleId> <digest>\n",
  );
  return 2;
}

/** Bot-written text, printable: everything outside printable ASCII escaped. */
export function safeText(v) {
  return String(v).replace(/[^\x20-\x7e]/gu, (c) => {
    const cp = c.codePointAt(0);
    return cp > 0xffff ? `\\u{${cp.toString(16)}}` : `\\u${cp.toString(16).padStart(4, "0")}`;
  });
}

/** A bot id, bracketed, with whitespace escaped too, so " hank" never reads as "hank" (review M4). */
export function shownBotId(v) {
  return `[${safeText(v).replace(/ /g, "\\u0020")}]`;
}

/**
 * The crow.db this run reads must be THIS instance's (review M3): the instance data dir's own
 * crow.db, or a file under CROW_HOME. Otherwise the seals written to CROW_HOME's secrets would be
 * approvals for another instance's rows.
 * @returns {string|null} why not, or null when it belongs
 */
export function dbBelongsToHome(dbFile, crowHome, env = process.env) {
  let db;
  let home;
  try { db = realpathSync(dbFile); home = realpathSync(crowHome); } catch { return "crow.db or CROW_HOME cannot be resolved"; }
  if (db.startsWith(home + sep)) return null;
  try {
    if (db === realpathSync(join(resolveInstanceDataDir(env), "crow.db"))) return null;
  } catch { /* falls through */ }
  return `crow.db (${db}) is not under CROW_HOME (${home}) nor this instance's data dir; set CROW_HOME and CROW_DB_PATH for the same instance`;
}

function deliverKind(v) {
  if (v === null || v === undefined) return "none";
  if (typeof v === "string") return "text";
  if (typeof v === "object" && !Array.isArray(v) && typeof v.kind === "string") return safeText(v.kind.slice(0, 40));
  return "other";
}

function dbPath() {
  if (process.env.CROW_DB_PATH) return process.env.CROW_DB_PATH;
  return join(resolveInstanceDataDir(process.env), "crow.db");
}

const SELECT = "SELECT id, task, cron_expression, description, enabled FROM schedules";

function describe(db, row, verdict) {
  const f = botScheduleFields(row);
  let botName = null;
  try { botName = db.prepare("SELECT display_name FROM pi_bot_defs WHERE bot_id = ?").get(String(f.bot_id ?? ""))?.display_name ?? null; } catch { botName = null; }
  const goal = f.goal ?? "";
  return {
    id: Number(row.id),
    name: f.label === null ? "" : safeText(f.label.slice(0, 80)),
    bot: f.bot_id === null ? "[]" : shownBotId(f.bot_id),
    botName: botName === null ? "" : safeText(String(botName).slice(0, 60)),
    cron: f.cron === null ? "" : safeText(f.cron),
    enabled: !!row.enabled,
    deliverKind: deliverKind(f.deliver_to),
    goalPreview: safeText(goal.slice(0, GOAL_PREVIEW)) + (goal.length > GOAL_PREVIEW ? "..." : ""),
    reason: verdict.reason,
  };
}

const WRAP = 76;
function wrap(text) {
  const out = [];
  for (let i = 0; i < text.length; i += WRAP) out.push(text.slice(i, i + WRAP));
  return out.length ? out : [""];
}

/**
 * The detailed view of one bot routine: every field the approval digest covers, in full, and the
 * digest. The only place a digest is printed.
 * @returns {{ok: true, id, verified, digest, lines: string[]} | {ok: false, message: string}}
 */
export function showScheduleDetail({ dbFile, id } = {}) {
  const sid = Number(id);
  if (!Number.isSafeInteger(sid) || sid < 1) return { ok: false, message: "give a schedule id (see --show)" };
  const db = new Database(dbFile, { readonly: true, fileMustExist: true });
  try {
    const row = db.prepare(`${SELECT} WHERE id = ?`).get(sid) || null;
    if (!row || typeof row.task !== "string" || !row.task.startsWith(BOTCRON_PREFIX)) return { ok: false, message: "no bot routine has that id (see --show)" };
    const v = verifyBotSchedule(row);
    const d = describe(db, row, v);
    const f = botScheduleFields(row);
    const goal = f.goal ?? "";
    let deliver;
    try { deliver = f.deliver_to === null ? "null" : JSON.stringify(f.deliver_to); } catch { deliver = "(unprintable)"; }
    const lines = [
      `schedule #${sid}  ${v.ok ? "already approved" : `held (${v.reason})`}${d.enabled ? "" : ", paused"}`,
      `| bot id:     ${d.bot}${d.botName ? `  (${d.botName})` : ""}`,
      `| cron:       ${d.cron}`,
      `| escalate:   ${f.escalate ? "yes" : "no"}`,
      `| enabled:    ${rowEnabled(row) ? "yes" : "no (approving keeps it paused)"}`,
      `| label:      ${f.label === null ? "(none)" : safeText(f.label)}`,
      "| deliver_to (full JSON):",
      ...wrap(safeText(deliver)).map((l) => `|   ${l}`),
      `| goal (full, ${goal.length} characters, sha256 ${createHash("sha256").update(goal).digest("hex")}):`,
      ...wrap(safeText(goal)).map((l) => `|   ${l}`),
      `digest ${botScheduleDigest(row)}`,
    ];
    return { ok: true, id: sid, verified: v.ok, digest: botScheduleDigest(row), lines };
  } finally {
    db.close();
  }
}

/**
 * Every bot routine that does not verify now, described for the owner (compact: no digest).
 * @returns {Array<{id, name, bot, botName, cron, enabled, deliverKind, goalPreview, reason}>}
 */
export function showHeldSchedules({ dbFile } = {}) {
  const db = new Database(dbFile, { readonly: true, fileMustExist: true });
  try {
    const rows = db.prepare(`${SELECT} WHERE task LIKE ? ORDER BY id`).all(BOTCRON_PREFIX + "%");
    const out = [];
    for (const row of rows) {
      const v = verifyBotSchedule(row);
      if (v.ok) continue;
      out.push(describe(db, row, v));
    }
    return out;
  } finally {
    db.close();
  }
}

/**
 * Approve one held routine: re-read it, check the digest, seal it ("owner-approved").
 * @returns {{ok: true} | {ok: false, message: string}}
 */
export function approveHeldSchedule({ dbFile, id, digest } = {}) {
  const sid = Number(id);
  if (!Number.isSafeInteger(sid) || sid < 1) return { ok: false, message: "not approved: give a schedule id (see --show)" };
  if (typeof digest !== "string" || !/^[0-9a-f]{32}$/.test(digest)) return { ok: false, message: "not approved: give the 32-hex digest that --show <id> printed" };
  const db = new Database(dbFile, { readonly: true, fileMustExist: true });
  let row;
  try { row = db.prepare(`${SELECT} WHERE id = ?`).get(sid) || null; } finally { db.close(); }
  if (!row || typeof row.task !== "string" || !row.task.startsWith(BOTCRON_PREFIX)) return { ok: false, message: "not approved: no bot routine has that id (see --show)" };
  const v = verifyBotSchedule(row);
  if (v.ok) return { ok: false, message: "not approved: that routine is already sealed" };
  if (v.hold) return { ok: false, message: `not approved: Crow cannot check routines right now (${v.reason}); see the gateway's log` };
  if (botScheduleDigest(row) !== digest) return { ok: false, message: "not approved: the digest does not match the routine as it stands now (run --show <id> again)" };
  const f = botScheduleFields(row);
  if (!f.bot_id || isVoiceBotId(f.bot_id)) return { ok: false, message: "not approved: the routine names no bot that can take background jobs" };
  if (f.goal === null || !f.cron) return { ok: false, message: "not approved: the routine has no goal or no cron expression" };
  try {
    sealBotSchedule(row, { creator: "owner-approved" });
  } catch (err) {
    return { ok: false, message: `not approved: the seal could not be written (${(err && err.code) || "error"})` };
  }
  return { ok: true };
}

function main(argv) {
  const args = argv.slice(2);
  const show = args[0] === "--show" && args.length === 1;
  const detail = args[0] === "--show" && args.length === 2;
  const approve = args[0] === "--approve" && args.length === 3;
  if (!show && !detail && !approve) return usage();
  let crowHome;
  try { crowHome = resolveCrowHome(); } catch (err) { process.stderr.write(`${err.message}\n`); return 2; }
  const path = dbPath();
  if (!existsSync(path)) { process.stderr.write("crow.db not found for this instance (set CROW_HOME / CROW_DB_PATH)\n"); return 2; }
  const mismatch = dbBelongsToHome(path, crowHome);
  if (mismatch) { process.stderr.write(`${mismatch}\n`); return 2; }
  process.stdout.write(`crow.db:    ${path}\nseals file: ${botScheduleSealsPath()}\n\n`);

  if (approve) {
    const r = approveHeldSchedule({ dbFile: path, id: args[1], digest: args[2] });
    if (!r.ok) { process.stderr.write(`${r.message}\n`); return 1; }
    process.stdout.write(`approved: bot routine #${Number(args[1])} runs on its schedule from the next tick\n`);
    return 0;
  }

  if (detail) {
    const r = showScheduleDetail({ dbFile: path, id: args[1] });
    if (!r.ok) { process.stderr.write(`${r.message}\n`); return 1; }
    process.stdout.write(r.lines.join("\n") + "\n");
    if (!r.verified) process.stdout.write(`\nIf all of this is yours: node scripts/cli/bot-schedules.mjs --approve ${r.id} ${r.digest}\n`);
    return 0;
  }

  const held = showHeldSchedules({ dbFile: path });
  if (!held.length) { process.stdout.write("no bot routines are waiting for approval\n"); return 0; }
  for (const h of held) {
    process.stdout.write(
      `schedule #${h.id}  (${h.reason}${h.enabled ? "" : ", paused"})\n`
      + `| name:    ${h.name}\n`
      + `| bot:     ${h.bot}${h.botName ? `  (${h.botName})` : ""}\n`
      + `| cron:    ${h.cron}\n`
      + `| deliver: ${h.deliverKind}\n`
      + `| goal:    ${h.goalPreview}  (preview)\n\n`,
    );
  }
  process.stdout.write("Review one IN FULL (and get its approval digest) with: node scripts/cli/bot-schedules.mjs --show <id>\n");
  return 0;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  process.exitCode = main(process.argv);
}
