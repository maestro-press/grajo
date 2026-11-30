/**
 * The ntfy reminder buttons (#72 a): `POST /reminder-action/{done|stop|resume}` with the JSON body
 * `{ "token": "<43 chars>" }`.
 *
 *   done    dismiss that one fired reminder notification
 *   stop    pause that one recurring reminder's schedule, dismiss the notification, write a bell row,
 *           and answer with an `undo` token (10 minutes, only in this HTTP response)
 *   resume  the undo: turn that schedule back on, only while it is still paused and unchanged
 *
 * SESSION-LESS AND TAILNET-ONLY. No session is read and cookies are ignored: the single-use token
 * (servers/gateway/reminder-action-tokens.js) is the whole authority, and it can do exactly one of the
 * things above, once. Mounted in index.js after the Funnel middleware (this path is not in
 * PUBLIC_FUNNEL_PREFIXES, so a Funnel request is refused before it gets here), after the client
 * classification and the JSON parser, and BEFORE the dashboard router. The order of the checks:
 *
 *   1. method: anything but POST → 405, nothing changes
 *   2. a relayed (contained bot) socket → 410, before the claim, so it never burns a token
 *   3. isAllowedNetwork (Serve/tailnet/LAN; bare loopback refused) → 403
 *   4. `X-Crow-Action: 1` and a JSON content type → 400 (a cross-site page can send neither without a
 *      CORS preflight, which this route never answers)
 *   5. rate limit, 10 a minute per client address (unknown tokens count) → 429
 *   6. the token's shape, then the claim (marks it used BEFORE crow.db is read)
 *   7. the rows, re-judged from what they are NOW: the schedule exists, is a reminder, carries the
 *      digest the token was minted with; `stop` also needs it enabled, `resume` needs it paused; an
 *      action token's notification row still names that schedule
 *
 * Every refusal from step 6 on is the same `410 { ok:false, code:"expired" }`, with no detail.
 * Every answer carries `Cache-Control: no-store` and `Referrer-Policy: no-referrer`.
 */
import { Router } from "express";
import { createDbClient } from "../../db.js";
import { createNotification, dismissNotification } from "../../shared/notifications.js";
import { isRelayedSocket } from "../../shared/bot-doors.js";
import { ONCE, scheduleKind, reminderText } from "../../shared/schedule-core.js";
import { hasTzColumn } from "../../shared/schedule-store.js";
import { isAllowedNetwork } from "../dashboard/auth.js";
import { readSetting } from "../dashboard/settings/registry.js";
import { t, SUPPORTED_LANGS } from "../dashboard/shared/i18n.js";
import { fixedWindowLimit } from "../middleware/rate-limit.js";
import { pauseSchedule, resumeSchedule } from "../schedule-actions.js";
import { claimToken, mintUndoToken, scheduleDigest } from "../reminder-action-tokens.js";

export const REMINDER_ACTION_PREFIX = "/reminder-action/";
const VERBS = new Set(["done", "stop", "resume"]);
const PAUSED_KEY = "notif.reminderPausedFromButton";
const SCHEDULE_PAGE = "/dashboard/schedule";

async function pageLang(db) {
  let lang = null;
  try { lang = await readSetting(db, "language"); } catch { lang = null; }
  return SUPPORTED_LANGS.includes(lang) ? lang : "en";
}

async function scheduleOf(db, id) {
  const tz = (await hasTzColumn(db)) ? "tz" : "NULL AS tz";
  const { rows } = await db.execute({
    sql: `SELECT id, task, cron_expression, enabled, ${tz} FROM schedules WHERE id = ?`,
    args: [id],
  });
  return rows[0] || null;
}

async function notificationOf(db, id) {
  const { rows } = await db.execute({
    sql: "SELECT id, type, source, schedule_id, is_dismissed FROM notifications WHERE id = ?",
    args: [id],
  });
  return rows[0] || null;
}

/**
 * @param {object} [opts]
 * @param {Function} [opts.openDb]
 * @param {Function} [opts.now]                 clock seam (ms)
 * @param {{max:number, windowMs:number}} [opts.rateLimit]
 * @param {object} [opts.env]                   where the token store lives (CROW_HOME)
 */
export function reminderActionsRouter({ openDb = () => createDbClient(), now = Date.now, rateLimit = { max: 10, windowMs: 60_000 }, env = process.env } = {}) {
  const router = Router();
  const limiter = fixedWindowLimit({ ...rateLimit, pruneIntervalMs: 5 * 60 * 1000 });

  router.all("/reminder-action/:verb", async (req, res, next) => {
    const verb = String(req.params.verb || "");
    if (!VERBS.has(verb)) return next();
    res.set("Cache-Control", "no-store");
    res.set("Referrer-Policy", "no-referrer");
    const expired = () => res.status(410).json({ ok: false, code: "expired" });

    if (req.method !== "POST") {
      res.set("Allow", "POST");
      return res.status(405).json({ ok: false, code: "method" });
    }
    if (isRelayedSocket(req.socket)) return expired();
    if (!isAllowedNetwork(req)) return res.status(403).json({ ok: false, code: "network" });
    if (req.get("x-crow-action") !== "1" || !req.is("application/json")) {
      return res.status(400).json({ ok: false, code: "bad-request" });
    }
    if (!limiter.check(req.ip || "unknown")) return res.status(429).json({ ok: false, code: "rate-limited" });

    const token = req.body && typeof req.body === "object" ? req.body.token : undefined;
    const at = now();
    const entry = await claimToken({ token, verb, now: at, env });
    if (!entry) return expired();

    const db = openDb();
    try {
      const scheduleId = Number(entry.schedule_id);
      const schedule = await scheduleOf(db, scheduleId);
      if (!schedule || scheduleKind(schedule.task) !== "reminder") return expired();
      if (scheduleDigest(schedule) !== entry.digest) return expired();
      const enabled = Number(schedule.enabled) === 1;

      if (verb === "resume") {
        if (entry.kind !== "undo" || enabled) return expired();
        const r = await resumeSchedule(db, scheduleId, { now: at });
        if (!r.ok) return expired();
        return res.json({ ok: true, verb });
      }

      if (entry.kind !== "action") return expired();
      const notificationId = Number(entry.notification_id);
      const row = await notificationOf(db, notificationId);
      if (!row || row.type !== "reminder" || row.source !== "scheduler" || Number(row.schedule_id) !== scheduleId) return expired();

      if (verb === "done") {
        await dismissNotification(db, notificationId);
        return res.json({ ok: true, verb });
      }

      // stop: recurring and still on.
      if (!enabled || schedule.cron_expression === ONCE) return expired();
      const paused = await pauseSchedule(db, scheduleId);
      if (!paused.ok) return expired();
      await dismissNotification(db, notificationId);
      const lang = await pageLang(db);
      const text = reminderText(schedule.task) || "";
      try {
        // The owner's signal that a button paused this reminder. The text is stored as text (masked
        // by createNotification) and rendered as text, like every bell row; bell only, no push.
        await createNotification(db, {
          title: t(PAUSED_KEY, lang).split("{text}").join(text),
          type: "reminder",
          source: "reminder-action",
          priority: "normal",
          action_url: `${SCHEDULE_PAGE}?id=crow:${scheduleId}`,
          deliver: false,
        });
      } catch (err) {
        console.warn(`[reminder-action] bell row failed: ${String(err?.message || err).slice(0, 120)}`);
      }
      const undo = await mintUndoToken({ scheduleId, digest: entry.digest, now: at, env });
      return res.json({ ok: true, verb, ...(undo ? { undo } : {}) });
    } catch (err) {
      console.warn(`[reminder-action] ${verb}: ${String(err?.message || err).slice(0, 120)}`);
      return expired();
    } finally {
      try { db.close(); } catch { /* already closed */ }
    }
  });

  return router;
}

export default reminderActionsRouter;
