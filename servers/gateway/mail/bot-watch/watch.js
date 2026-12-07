/**
 * #61 PR 1: the bot mail watch. A bot whose VERIFIED definition carries a mail gateway
 * (gateway-def.js) has its Crow Mail account's synced inbox watched for mail addressed to the gateway's
 * address. Each such message is recorded once in mail_bot_inbound:
 *   - `held`     the sender is on the gateway's allowlist;
 *   - `refused`  anyone else (reason `sender_not_allowed`); an empty allowlist refuses everyone.
 *
 * THIS PR SENDS NOTHING AND RUNS NO BOT. Nothing consumes a `held` row yet (PR 2 adds the reply door).
 * `tests/mail-bot-watch.test.js` walks this module's imports and fails if a send path, a draft
 * module, the IMAP/SMTP adapter or a bot runner ever becomes reachable from here.
 *
 * Gates, in order:
 *   1. botWatchEnabled(env) — CROW_MAIL=1 and CROW_MAIL_BOT_WATCH=1 from the gateway's environment.
 *      With the flag off the scan returns before its first query: the switch is not in crow.db, which a
 *      contained bot can write.
 *   2. The bot is enabled and its definition verifies (bot-def MAC, servers/shared/bot-def-mac.js), so a
 *      definition a bot rewrote for itself (a new allowlist, a new address) is skipped.
 *   3. The gateway's account exists.
 *
 * What counts as inbound mail: a row in that account's INBOX (folderRole "inbox"; Sent, All Mail and
 * the rest are not inbound), with a Message-ID (the dedupe key, and what a threaded answer needs),
 * whose To or Cc names the gateway address, and which is not FROM the gateway address (a loop guard),
 * dated no earlier than the watch's start (minus a small clock-skew allowance) and no earlier than the
 * look-back window. On first sight of a gateway the cursor is armed at the account's current last row,
 * so mail that was already there is never picked up, and a resync that re-inserts old history under new
 * row ids is skipped by date and deduped by Message-ID.
 *
 * Everything this module reads and writes is in crow.db, which a contained bot can write, so a held row is
 * a HINT, never evidence (see MAIL_BOT_WATCH_DDL): whatever answers one must confirm the message against
 * the mail server first. A bot can at most make the watch miss, re-see or invent a held row; this module
 * sends nothing either way.
 *
 * Every insert re-checks, in the same statement, that the account still exists, so a scan that overlaps
 * deleteAccount() cannot bring back rows naming a removed account's correspondents.
 */
import { registerSchedulerHook, unregisterSchedulerHook } from "../../scheduler-hooks.js";
import { verifyBotDef } from "../../../shared/bot-def-mac.js";
import { botWatchEnabled } from "../flag.js";
import { folderRole } from "../store/messages.js";
import { mailGatewaysOf, normalAddress } from "./gateway-def.js";

export const MAIL_BOT_WATCH_HOOK_ID = "mail-bot-watch";
/** Mail dated earlier than this before "now" is never inbound (the old gateway's newer_than:2d). */
export const WATCH_LOOKBACK_MS = 2 * 24 * 3600 * 1000;
/** Allowance for a sender's clock running behind the watch's start. */
export const WATCH_SKEW_MS = 15 * 60 * 1000;
/** Rows read per gateway per tick; the cursor carries on from there next tick. */
export const WATCH_BATCH = 200;

const addressesIn = (json) => {
  try {
    const list = JSON.parse(json || "[]");
    return Array.isArray(list) ? list.map((x) => normalAddress(x && x.address)).filter(Boolean) : [];
  } catch {
    return [];
  }
};

/**
 * One scan over every enabled bot with a mail gateway.
 * @param {{execute: Function}} db
 * @param {{env?: object, now?: () => number, verify?: (row: object) => Promise<{ok: boolean}>,
 *          verifyOpts?: object, log?: (line: object) => void}} [deps]
 * @returns {Promise<{status: "flag_off"} | {status: "ok", bots: number, held: number, refused: number,
 *          skipped: Array<{botId: string, reason: string}>}>}
 */
export async function scanBotMail(db, deps = {}) {
  const env = deps.env ?? process.env;
  if (!botWatchEnabled(env)) return { status: "flag_off" };
  const now = deps.now ?? Date.now;
  const log = deps.log ?? (() => {});
  const verify = deps.verify ?? ((row) => verifyBotDef(row, { db, ...(deps.verifyOpts || {}) }));
  const out = { status: "ok", bots: 0, held: 0, refused: 0, skipped: [] };

  const rows = (await db.execute(
    "SELECT bot_id, definition, enabled, project_id, def_mac, def_generation FROM pi_bot_defs WHERE enabled = 1 ORDER BY bot_id",
  )).rows;
  for (const row of rows) {
    let definition;
    try { definition = JSON.parse(row.definition); } catch { continue; }
    const { gateways, invalid } = mailGatewaysOf(definition);
    if (gateways.length === 0 && invalid.length === 0) continue;
    const botId = String(row.bot_id);
    let verdict;
    try { verdict = await verify(row); } catch { verdict = { ok: false }; }
    if (!verdict || verdict.ok !== true) {
      out.skipped.push({ botId, reason: "def_unverified" });
      log({ event: "skip", botId, code: "def_unverified" });
      continue;
    }
    for (const bad of invalid) {
      out.skipped.push({ botId, reason: "bad_gateway" });
      log({ event: "skip", botId, code: `bad_gateway:${bad.reason}` });
    }
    out.bots += 1;
    for (const gw of gateways) {
      const r = await scanGateway(db, botId, gw, now(), log);
      if (r.skipped) out.skipped.push({ botId, reason: r.skipped });
      out.held += r.held || 0;
      out.refused += r.refused || 0;
    }
  }
  return out;
}

async function scanGateway(db, botId, gw, at, log) {
  const account = (await db.execute({ sql: "SELECT id FROM mail_accounts WHERE id = ?", args: [gw.accountId] })).rows[0];
  if (!account) {
    log({ event: "skip", botId, code: "no_account" });
    return { skipped: "no_account" };
  }
  const key = [botId, gw.accountId, gw.address];
  const cursor = (await db.execute({
    sql: "SELECT last_id, started_at FROM mail_bot_watch_cursor WHERE bot_id = ? AND account_id = ? AND address = ?", args: key,
  })).rows[0];
  if (!cursor) {
    const tail = (await db.execute({ sql: "SELECT COALESCE(MAX(id), 0) AS m FROM mail_messages WHERE account_id = ?", args: [gw.accountId] })).rows[0];
    await db.execute({
      sql: `INSERT INTO mail_bot_watch_cursor (bot_id, account_id, address, last_id, started_at, scanned_at)
            SELECT ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM mail_accounts WHERE id = ?)
            ON CONFLICT(bot_id, account_id, address) DO NOTHING`,
      args: [...key, Number(tail.m) || 0, at, at, gw.accountId],
    });
    log({ event: "armed", botId });
    return {};
  }

  const inbox = new Set((await db.execute({
    sql: "SELECT id, path, name, special_use, delimiter FROM mail_folders WHERE account_id = ?", args: [gw.accountId],
  })).rows.filter((f) => folderRole(f) === "inbox").map((f) => Number(f.id)));
  const floor = Math.max(Number(cursor.started_at) || 0, at - WATCH_LOOKBACK_MS) - WATCH_SKEW_MS;
  const allow = new Set(gw.allowlist);
  const last = Number(cursor.last_id) || 0;
  let held = 0;
  let refused = 0;

  // The batch is filtered in SQL (inbox folders, date floor), so rows in other folders never use up a
  // batch. The snapshot is taken FIRST: a row inserted while the query runs has an id above it and is
  // seen next tick; a short batch moves the cursor to the snapshot, past every row it filtered out.
  const snapshot = Number((await db.execute({
    sql: "SELECT COALESCE(MAX(id), 0) AS m FROM mail_messages WHERE account_id = ?", args: [gw.accountId],
  })).rows[0].m) || 0;
  const folders = [...inbox];
  let batch = [];
  if (folders.length > 0 && snapshot > last) {
    batch = (await db.execute({
      sql: `SELECT id, folder_id, message_id, from_addr, to_json, cc_json, date FROM mail_messages
            WHERE account_id = ? AND id > ? AND id <= ? AND folder_id IN (${folders.map(() => "?").join(", ")})
              AND date >= ?
            ORDER BY id LIMIT ?`,
      args: [gw.accountId, last, snapshot, ...folders, floor, WATCH_BATCH],
    })).rows;
  }
  const nextLast = batch.length < WATCH_BATCH ? Math.max(last, snapshot) : Number(batch[batch.length - 1].id);
  for (const m of batch) {
    const to = [...addressesIn(m.to_json), ...addressesIn(m.cc_json)];
    if (!to.includes(gw.address)) continue;
    const from = normalAddress(m.from_addr);
    if (!from || from === gw.address) continue;
    const messageId = typeof m.message_id === "string" ? m.message_id.trim() : "";
    if (!messageId) continue;
    const ok = allow.has(from);
    const r = await db.execute({
      sql: `INSERT INTO mail_bot_inbound (bot_id, account_id, address, message_id, mail_row_id, from_addr, status, reason, seen_at)
            SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM mail_accounts WHERE id = ?)
            ON CONFLICT(bot_id, account_id, address, message_id) DO NOTHING`,
      args: [botId, gw.accountId, gw.address, messageId, Number(m.id), from, ok ? "held" : "refused", ok ? null : "sender_not_allowed", at, gw.accountId],
    });
    if (Number(r.rowsAffected) > 0) {
      if (ok) held += 1; else refused += 1;
      log({ event: ok ? "held" : "refused", botId });
    }
  }
  await db.execute({
    sql: "UPDATE mail_bot_watch_cursor SET last_id = ?, scanned_at = ? WHERE bot_id = ? AND account_id = ? AND address = ?",
    args: [nextLast, at, ...key],
  });
  return { held, refused };
}

/**
 * Register the watch on the gateway's scheduler (one tick a minute). The tick answers the scan's result,
 * or null when it failed; a failure is logged as a code and never thrown.
 */
export function registerBotWatchHook(db, deps = {}) {
  if (db == null || typeof db.execute !== "function") throw new TypeError("registerBotWatchHook needs a db client");
  registerSchedulerHook(MAIL_BOT_WATCH_HOOK_ID, {
    async tick() {
      try {
        return await scanBotMail(db, deps);
      } catch (err) {
        console.warn(`[mail-bot-watch] scan_failed ${err && err.code ? err.code : "error"}`);
        return null;
      }
    },
  });
  return { unregister() { unregisterSchedulerHook(MAIL_BOT_WATCH_HOOK_ID); } };
}
