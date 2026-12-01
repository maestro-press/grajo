/**
 * bot-classifier-bell — the owner notice for a contained bot whose bash `auto`
 * safety classifier could not be put on a door.
 *
 * A contained bot reaches exactly one host port (its own gateway's) and there
 * only the door paths, so a classifier endpoint that rides no provider door is
 * dropped by scripts/pi-bots/pi_contain_agent.mjs (containedClassifierBlock) and
 * pi-lab fails closed: in a Perch chat every command asks, in a channel every
 * command is refused. Until this module existed the only trace was one
 * `[pi-bots] bash=auto: …` console line an operator never reads, so the state
 * was silent for days (diagnosed live, 2026-12-01).
 *
 * ONE bell per instance per 24 h, never one per spawn — the same shape as the
 * auto-update failure bell (servers/gateway/auto-update.js): the last ring is
 * stamped in `dashboard_settings`, which is per install and never synced
 * (the key matches no SYNC_ALLOWLIST entry, so it cannot leave the box).
 *
 * The words are the owner's dashboard i18n keys — the same `dashboard_settings`
 * `language` row every server-side bell reads (bundle-pull-alert.js,
 * gateway/staged/recorder.js, reports/recipient-comments.js ownerLanguage) —
 * and the row is written through `createNotification`, the one helper every
 * bell uses (servers/shared/notifications.js). There is no Bot Builder URL
 * constant in this codebase, so the notice carries no action_url.
 *
 * HOST SIDE ONLY: imported by the bridge's spawn path (scripts/pi-bots/bridge.mjs),
 * which is the process that spawns pi, never by a bot.
 */
import { t } from "../gateway/dashboard/shared/i18n.js";

/** The `notifications.source` every one of these bells carries. */
export const CLASSIFIER_UNREACHABLE_SOURCE = "bot-classifier";
/** The cooldown stamp (a per-install `dashboard_settings` key: never synced). */
export const CLASSIFIER_UNREACHABLE_NOTIFIED_AT_KEY = "bot_classifier_unreachable_notified_at";
/** At most one bell per instance per 24 h. */
export const CLASSIFIER_UNREACHABLE_COOLDOWN_MS = 24 * 60 * 60 * 1000;
/** How far ahead of this process's clock a stamp may sit and still count as a real
 *  "last rang": a small skew allowance, so a stamp written a moment ago by a peer
 *  clock is not re-rung. */
export const CLASSIFIER_UNREACHABLE_SKEW_MS = 5 * 60 * 1000;
/** The approved EN + ES wording, carried as dashboard i18n keys. */
export const CLASSIFIER_UNREACHABLE_TITLE_KEY = "botbuilder.classifierContainedUnreachableTitle";
export const CLASSIFIER_UNREACHABLE_BODY_KEY = "botbuilder.classifierContainedUnreachableBody";
/** One fixed code for the row's metadata (a bell reader's only structured detail). */
export const CLASSIFIER_UNREACHABLE_CODE = "classifier-unreachable";
/** The one line a failed write logs (the bridge's own fallback prints the same text). */
export const CLASSIFIER_UNREACHABLE_WRITE_FAILED =
  "[pi-bots] bash=auto: the safety-classifier notice could not be written: ";

/** The owner's dashboard language, read straight from dashboard_settings; "en" when
 *  it cannot be read (the rule the other server-side bells use). */
async function ownerLanguage(db) {
  try {
    const { rows } = await db.execute({ sql: "SELECT value FROM dashboard_settings WHERE key = 'language'", args: [] });
    const value = rows && rows[0] ? String(rows[0].value) : "";
    return value === "es" ? "es" : "en";
  } catch { return "en"; }
}

async function settingValue(db, key) {
  try {
    const { rows } = await db.execute({ sql: "SELECT value FROM dashboard_settings WHERE key = ?", args: [key] });
    return rows && rows[0] ? rows[0].value : null;
  } catch { return null; }
}

async function setSettingValue(db, key, value) {
  await db.execute({
    sql: "INSERT INTO dashboard_settings (key, value, updated_at) VALUES (?, ?, datetime('now')) " +
      "ON CONFLICT(key) DO UPDATE SET value = ?, updated_at = datetime('now')",
    args: [key, value, value],
  });
}

/** The real seam: the one notification helper (its own lazy import, as auto-update does). */
async function createBell(db, payload) {
  const { createNotification } = await import("./notifications.js");
  return createNotification(db, payload);
}

/**
 * Ring the owner's bell about a contained spawn that got no classifier, at most
 * once per instance per 24 h. Never throws and never waits on anything a spawn
 * needs: the caller (containedClassifierBlock's onUnreachable seam) does not
 * await it.
 *
 * @param {object} [opts]
 * @param {object|null} [opts.db] an async client (`{execute({sql,args})}`) — the
 *   bridge opens its own better-sqlite3 connection (betterSqliteDb) for the one
 *   call and closes it again
 * @param {number} [opts.nowMs] clock seam
 * @param {Function|null} [opts.notify] the notification seam (tests); defaults to createNotification
 * @param {"en"|"es"|null} [opts.lang] language seam; default is the owner's setting
 * @param {Function} [opts.log] where a failure is reported
 * @returns {Promise<"rang"|"already"|"no-db"|"failed">}
 */
export async function notifyClassifierUnreachable({
  db = null, nowMs = Date.now(), notify = null, lang = null, log = null,
} = {}) {
  const warn = typeof log === "function" ? log : (m) => console.warn(m);
  try {
    const handle = db;
    if (!handle) return "no-db";

    const last = Date.parse(String((await settingValue(handle, CLASSIFIER_UNREACHABLE_NOTIFIED_AT_KEY)) || ""));
    // A stamp that is not a date, or one in the FUTURE beyond a small skew allowance, is no
    // evidence of a recent ring: any writer (dashboard_settings is bot-writable) could leave a
    // `9999-01-01` behind and silence the bell for good. Both are treated as MISSING, so the bell
    // rings and the stamp is rewritten with the true time.
    const stamped = Number.isFinite(last) && last - nowMs <= CLASSIFIER_UNREACHABLE_SKEW_MS;
    if (stamped && nowMs - last < CLASSIFIER_UNREACHABLE_COOLDOWN_MS) return "already";

    const language = lang === "es" || lang === "en" ? lang : await ownerLanguage(handle);
    const write = typeof notify === "function" ? notify : createBell;
    await write(handle, {
      type: "system",
      priority: "high",
      source: CLASSIFIER_UNREACHABLE_SOURCE,
      title: t(CLASSIFIER_UNREACHABLE_TITLE_KEY, language),
      body: t(CLASSIFIER_UNREACHABLE_BODY_KEY, language),
      metadata: { code: CLASSIFIER_UNREACHABLE_CODE },
    });
    // Stamped even when the notification type is switched off (createNotification
    // answers null): that is the operator's choice, and re-attempting every spawn
    // would not deliver it either. A WRITE FAILURE is not stamped, so the next
    // spawn offers it again instead of staying silent for a day.
    await setSettingValue(handle, CLASSIFIER_UNREACHABLE_NOTIFIED_AT_KEY, new Date(nowMs).toISOString());
    return "rang";
  } catch (err) {
    warn(CLASSIFIER_UNREACHABLE_WRITE_FAILED + String((err && err.message) || err));
    return "failed";
  }
}