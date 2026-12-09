/**
 * Pre-listen boot for the blog publish ERA (116 R4): write `converted` ONCE and tell the owner which
 * public posts are on hold — the same shape as `boot/bot-schedule-mac.js`.
 *
 * NOTHING IS SEALED HERE. A published+public row that exists before this release could have been
 * written by a contained bot (crow.db is bot-writable), and nothing about the row can tell. So the
 * first run only:
 *   - records `converted` in `<CROW_HOME>/secrets/blog-publish-era.json` (the era writer refuses any
 *     other state over a `converted` record, so this happens once);
 *   - rings ONE in-app owner notice pointing at the confirm page, while at least one post is held and
 *     at most once per 24 h (deduped on the newest notice of this source, like the other boot notices).
 * From then on a held post is simply not served (the seal's converted rule); the owner confirms the ones
 * that are theirs from the Blog panel's confirm page, which seals them through the publish seal.
 *
 * IDEMPOTENT: once the record says `converted` (or `pre-era`, the tests' explicit opt-out) no era write
 * happens; the reminder still rings at most daily while posts stay held. NEVER TAKES THE GATEWAY DOWN: a
 * failure logs one line, and the era is converted by the next boot (until then unsealed rows are decided
 * by the era record as it stands).
 */
import { createNotification } from "../../shared/notifications.js";
import {
  heldPublicPosts, readBlogPublishEraState, writeBlogPublishEraState,
} from "../../shared/blog-publish-seal.js";
import { PUBLIC_VIEW_COLUMNS } from "../../blog/public-view.js";
import { t } from "../dashboard/shared/i18n.js";
import { HELD_POSTS_PATH } from "../blog/held-posts.js";

/** The `notifications.source` of the held-posts reminder (queried for the dedupe row). */
export const HELD_NOTICE_SOURCE = "blog-publish";
/** At most one reminder per this window while posts stay held. */
export const HELD_NOTICE_COOLDOWN_MS = 24 * 60 * 60 * 1000;

/** A SQLite timestamp (`datetime('now')`: "YYYY-MM-DD HH:MM:SS", UTC) as ms, or null. */
function parseSqlTime(s) {
  if (!s) return null;
  const raw = String(s);
  const iso = /[zZ]|[+-]\d\d:?\d\d$/.test(raw) ? raw.replace(" ", "T") : raw.replace(" ", "T") + "Z";
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

async function readLanguage(db) {
  try {
    const { rows } = await db.execute({ sql: "SELECT value FROM dashboard_settings WHERE key = 'language'", args: [] });
    return rows?.[0]?.value === "es" ? "es" : "en";
  } catch {
    return "en";
  }
}

/** When this module last rang, in ms, or null (a row that cannot be read counts as "never"). */
async function lastNoticeAt(db) {
  const { rows } = await db.execute({
    sql: "SELECT created_at FROM notifications WHERE source = ? ORDER BY id DESC LIMIT 1",
    args: [HELD_NOTICE_SOURCE],
  });
  return rows?.[0] ? parseSqlTime(rows[0].created_at) : null;
}

/**
 * The held-posts notice. Its body is the one fixed owner-facing line (EN/ES); the title reuses the Blog
 * panel's own name, so this reminder introduces no new owner-facing words of its own.
 * @param {number} held how many posts are held
 * @param {number} [lang]
 */
export function heldPostsNotice(held, lang = "en") {
  return {
    title: t("blog.pageTitle", lang),
    body: t("blog.held.notice", lang),
    type: "attention",
    source: HELD_NOTICE_SOURCE,
    priority: "high",
    action_url: HELD_POSTS_PATH,
    metadata: { kind: "blog-posts-held", count: held },
  };
}

/** Every published+public post that is HELD right now (era-independent — see `heldPublicPosts`). */
export async function listHeldPosts(db) {
  const { rows } = await db.execute({
    sql: `SELECT ${PUBLIC_VIEW_COLUMNS} FROM blog_posts WHERE status = 'published' AND visibility = 'public' ORDER BY id`,
    args: [],
  });
  return heldPublicPosts(rows || []);
}

/**
 * @param {{db: object, notify?: Function, lang?: string, now?: () => number}} o  `notify` is
 *   createNotification-shaped; `now` is the clock seam.
 * @returns {Promise<{state: string, held?: number, noticed?: boolean, reason?: string}>} never throws
 *   for an expected failure
 */
export async function runBlogPublishEraBoot({ db, notify = createNotification, lang = null, now = () => Date.now() } = {}) {
  if (!db) throw new TypeError("runBlogPublishEraBoot needs a crow.db client");
  const era = readBlogPublishEraState().state;
  if (era !== "converted" && era !== "pre-era") {
    try {
      writeBlogPublishEraState("converted", { reason: "boot: unsealed published posts are held until the owner confirms them" });
    } catch (err) {
      console.error(`[blog-publish] the boot could not record the era (${err?.code || err?.message || err}); unsealed posts stay decided by the era as it stands.`);
      return { state: "failed", reason: String(err?.code || err?.message || err) };
    }
  }

  let held;
  try {
    held = await listHeldPosts(db);
  } catch (err) {
    console.warn(`[blog-publish] the held posts could not be listed (${err?.message || err}); no reminder was sent.`);
    return { state: "converted", reason: "list-failed" };
  }
  if (held.length === 0) return { state: "converted", held: 0, noticed: false };

  // At most one reminder per window while posts stay held (the owner may dismiss it and be reminded
  // tomorrow, not on every restart).
  let last = null;
  try { last = await lastNoticeAt(db); } catch (err) {
    console.warn(`[blog-publish] the last reminder could not be read (${err?.message || err}); one is sent.`);
  }
  if (last !== null && now() - last < HELD_NOTICE_COOLDOWN_MS) {
    return { state: "converted", held: held.length, noticed: false, reason: "already" };
  }
  try {
    await notify(db, heldPostsNotice(held.length, lang || (await readLanguage(db))));
  } catch (err) {
    console.warn(`[blog-publish] the held-posts reminder could not be sent (${err?.message || err}).`);
    return { state: "converted", held: held.length, noticed: false, reason: "error" };
  }
  return { state: "converted", held: held.length, noticed: true };
}