/**
 * Pre-listen boot for the `bot:schedule` family (S26 round 5, F11): record the era and tell the
 * owner which bot-cron schedules are waiting for approval.
 *
 * NOTHING IS SEALED HERE. A `pipeline:botcron:` row that exists before this release could have been
 * written by a contained bot (crow.db is bot-writable), and nothing about the row can tell. So the
 * first run only:
 *   - lists every bot-cron schedule that does not verify (all of them, on a first upgrade);
 *   - sets the host era record to "converted" (an unsealed row is refused from then on: the cron
 *     scheduler skips it, "Run now" refuses it);
 *   - writes the token-mac family marker and its DB mirror (`token_hmac_era:bot:schedule`);
 *   - rings ONE bell naming each held schedule (its label and target bot, never the goal), at most
 *     50 by name and then "and N more", pointing at `node scripts/cli/bot-schedules.mjs --show`.
 * The owner approves each schedule with `--approve <id> <digest>` (creator "owner-approved").
 *
 * IDEMPOTENT: once the record says "converted" (or "pre-era", tests), nothing happens. NEVER TAKES
 * THE GATEWAY DOWN: a failure logs one line; unsealed schedules then stay HELD (neither run nor
 * advanced) until a boot succeeds.
 */
import {
  BOTCRON_PREFIX, BOT_SCHEDULE_FAMILY, botScheduleFields, readBotScheduleEraState, verifyBotSchedule,
  writeBotScheduleEraState,
} from "../../shared/bot-schedule-seal.js";
import { ensureSigningKeyFor } from "../../shared/bot-def-mac.js";
import { markConverted } from "../../shared/token-mac.js";
import { createNotification } from "../../shared/notifications.js";
import { fill, t } from "../dashboard/shared/i18n.js";
import { writeSetting } from "../dashboard/settings/registry.js";

export const HELD_BELL_SOURCE = "bot-schedules";
export const HELD_BELL_CAP = 50;

/** Owner-visible text only from safe shapes: the rows are bot-writable. */
const CTRL = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]+/g;
export function displayText(v, max = 60) {
  const s = String(v ?? "").replace(CTRL, " ").replace(/\s+/g, " ").trim();
  return s.length > max ? s.slice(0, max - 1) + "…" : s;
}

async function readLanguage(db) {
  try {
    const { rows } = await db.execute({ sql: "SELECT value FROM dashboard_settings WHERE key = 'language'", args: [] });
    return rows?.[0]?.value === "es" ? "es" : "en";
  } catch {
    return "en";
  }
}

/**
 * The held-schedules bell for `held` (`[{id, name, bot}]`, already display-safe).
 * @returns {object} a createNotification payload
 */
export function heldScheduleBell(held, lang = "en") {
  const items = held.slice(0, HELD_BELL_CAP).map((h) => fill(t("notif.botSchedulesHeld.item", lang), {
    id: String(h.id), name: h.name || "", bot: h.bot,
  }).replace(/ +,/, ","));
  if (held.length > HELD_BELL_CAP) items.push(fill(t("notif.botSchedulesHeld.more", lang), { n: held.length - HELD_BELL_CAP }));
  return {
    title: t("notif.botSchedulesHeld.title", lang),
    body: `${t("notif.botSchedulesHeld.body", lang)}\n${items.map((i) => `• ${i}`).join("\n")}`,
    type: "attention",
    source: HELD_BELL_SOURCE,
    priority: "high",
    action_url: "/dashboard/schedule",
    metadata: { kind: "bot-schedules-held", count: held.length, schedule_ids: held.slice(0, HELD_BELL_CAP).map((h) => h.id) },
  };
}

/** `[{id, name, bot}]` for the bot-cron rows that do not verify, display-safe. */
export async function listHeldSchedules(db) {
  const { rows } = await db.execute({
    sql: "SELECT id, task, cron_expression, description FROM schedules WHERE task LIKE ? ORDER BY id",
    args: [BOTCRON_PREFIX + "%"],
  });
  const names = new Map();
  const held = [];
  for (const row of rows || []) {
    if (verifyBotSchedule(row).ok) continue;
    const f = botScheduleFields(row);
    let bot = names.get(f.bot_id);
    if (bot === undefined) {
      bot = null;
      try {
        const r = await db.execute({ sql: "SELECT display_name FROM pi_bot_defs WHERE bot_id = ?", args: [String(f.bot_id ?? "")] });
        bot = r.rows?.[0]?.display_name ? displayText(r.rows[0].display_name, 40) : null;
      } catch { bot = null; }
      if (!bot) bot = typeof f.bot_id === "string" && /^[A-Za-z0-9._@:-]{1,64}$/.test(f.bot_id) ? f.bot_id : "?";
      names.set(f.bot_id, bot);
    }
    const name = f.label ? displayText(f.label) : "";
    held.push({ id: Number(row.id), name, bot });
  }
  return held;
}

/**
 * @param {{db: object, notify?: Function, lang?: string}} o  `notify` is createNotification-shaped.
 * @returns {Promise<{state: string, held?: number, reason?: string}>} never throws for an expected failure
 */
export async function runBotScheduleMacBoot({ db, notify = createNotification, lang = null } = {}) {
  if (!db) throw new TypeError("runBotScheduleMacBoot needs a crow.db client");
  const era = readBotScheduleEraState().state;
  if (era === "converted" || era === "pre-era") return { state: era };
  let held;
  try {
    ensureSigningKeyFor();
    held = await listHeldSchedules(db);
    writeBotScheduleEraState("converted", { reason: `${held.length} schedule(s) held for approval` });
  } catch (err) {
    console.error(`[bot-schedule] the boot could not complete (${err?.code || err?.message || err}); unsealed bot schedules stay HELD.`);
    try { writeBotScheduleEraState("failed", { reason: String(err?.code || err?.message || err) }); } catch { /* logged above */ }
    return { state: "failed", reason: String(err?.code || err?.message || err) };
  }
  await markConverted(BOT_SCHEDULE_FAMILY, {
    count: 0,
    writeSetting: (k, v, o) => writeSetting(db, k, v, o),
  }).catch((err) => {
    console.warn(`[bot-schedule] the token-mac family marker could not be written (${err?.message || err}).`);
  });
  console.log(`[bot-schedule] converted: ${held.length} bot schedule(s) held until the owner approves them (scripts/cli/bot-schedules.mjs --show)`);
  if (held.length) {
    try {
      await notify(db, heldScheduleBell(held, lang || (await readLanguage(db))));
    } catch (err) {
      console.warn(`[bot-schedule] the held-schedules bell could not be sent (${err?.message || err}).`);
    }
  }
  return { state: "converted", held: held.length };
}
