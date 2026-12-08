/**
 * boot/reports-public-links-bell.js — snapshot the old public-origin row ONCE, and tell the owner ONCE, at
 * the first boot after the update, that public report links are off until they save an address (Reports
 * Task 6d, the bell after the update).
 *
 * TWO JOBS, ONE BOOT HOOK, ONE FILE:
 *
 *   1. THE SNAPSHOT (`snapshotReportOriginLegacy`). Before 6d the public origin lived in a
 *      `dashboard_settings` row a contained bot could write. 6d reads the origin from an owner file
 *      instead (`servers/shared/reports-link-files.js`), and the old row is never read live again: this
 *      first boot after the update records what it holds into
 *      `<CROW_HOME>/secrets/reports-public-origin-legacy.json` — `{seenAt, value}` — and that file is the
 *      only thing the settings page offers the owner ("address from before") and the only thing this bell
 *      looks at. ONCE PER INSTALL: the write is create-only (`link`), so every later boot — and a second
 *      gateway on this install — leaves it exactly as it is. A bot that inserts that row afterwards
 *      changes nothing: there is no second snapshot, so it is never offered and never announced.
 *
 *   2. THE BELL (`ringReportsPublicLinksBell`). It rings exactly when ALL THREE hold —
 *        - the snapshot holds an ADDRESS (a row existed at that first boot),
 *        - no owner origin file exists (`reports-public-origin.json` absent; a file that is present but
 *          unusable still counts as present, because Save is how the owner fixes that, not this notice),
 *        - the snapshot's `bellAt` is unset.
 *      A fresh instance (snapshot value null) gets nothing, and so does an install that already saved an
 *      address.
 *
 * ONCE PER INSTALL, CLAIMED IN THAT SAME FILE: `bellAt` is written (under the cross-process secrets-file
 * lock, so two boots cannot both read an unset field and both send) BEFORE the notification is created,
 * and given back when the send fails so the next boot tries again. There is no `dashboard_settings` claim
 * any more: the row-keyed marker that kept this to one bell could be cleared by a bot, and it split the
 * "address from before" story across two stores.
 *
 * THE WORDS ARE THE APPROVED ONES: the body is `bell` from the frozen strings table, in the owner's own
 * language (`dashboard_settings.language`, read the way the other boot notices read it). The title is the
 * settings block's own title, so the notice and the page it sends the owner to say the same thing. The
 * action link is that block (Settings → Remote tool exposure → Public report links).
 *
 * Runs from boot/post-listen.js after the database is ready, skipped on a --no-auth gateway (never the
 * operator's dashboard), fire-and-forget, and never throws out of the caller.
 */
import { createDbClient } from "../../db.js";
import { createNotification } from "../../shared/notifications.js";
import { resolveCrowHome } from "../../shared/crow-home.js";
import {
  claimReportOriginLegacyBell, readReportsPublicOrigin, readReportsPublicOriginLegacy,
  releaseReportOriginLegacyBell, writeReportsPublicOriginLegacy,
} from "../../shared/reports-link-files.js";
import { publicReportLinksStrings } from "../../shared/reports-public-links-strings.js";

/** The notification's source. */
export const REPORTS_PUBLIC_LINKS_BELL_SOURCE = "reports-public-links";
/** The LEGACY key whose value the one-time snapshot records. Nothing reads it live any more. */
const LEGACY_ORIGIN_KEY = "reports.public_origin";
/** Where the notice sends the owner: the settings block that saves the address. */
export const REPORTS_PUBLIC_LINKS_ACTION_URL = "/dashboard/settings?section=remote-exposure";

/** One `dashboard_settings` value, or null. */
async function readSetting(db, key) {
  const { rows } = await db.execute({ sql: "SELECT value FROM dashboard_settings WHERE key = ?", args: [key] });
  return rows[0]?.value ?? null;
}

/** The owner's dashboard language, read straight from dashboard_settings; `en` when unreadable. */
async function readLanguage(db) {
  try {
    const value = await readSetting(db, "language");
    return value === "es" ? "es" : "en";
  } catch {
    return "en";
  }
}

/** Does an owner origin file exist at all (a present-but-unusable one included)? */
function ownerFileExists(crowHome, warn) {
  try {
    const state = readReportsPublicOrigin({ crowHome, warn });
    return Boolean(state && (state.value || state.fault));
  } catch {
    // A home that cannot be resolved reads as "no file": the bell is the safe answer (the owner is
    // told links are off, which is exactly what an unreadable home means for links).
    return false;
  }
}

/**
 * Take the one-time snapshot of the old `dashboard_settings` `reports.public_origin` row.
 *
 * Writes the file only when it does not exist yet; an install that already has one keeps it byte for byte
 * (and the row is not even read). Exported for tests and for the boot entry point below.
 *
 * @param {object} o
 * @param {object} o.db                 libsql-shaped client
 * @param {string|Function} [o.crowHome] this instance's home (resolved when omitted)
 * @param {Function} [o.now]            () => Date, for the recorded `seenAt`
 * @param {object} [o.log]              console-shaped logger
 * @returns {Promise<{written: boolean, value: string|null, reason: string}>}
 */
export async function snapshotReportOriginLegacy({
  db,
  crowHome = () => resolveCrowHome(),
  now = () => new Date(),
  log = console,
} = {}) {
  let existing = null;
  try {
    existing = readReportsPublicOriginLegacy({ crowHome, warn: () => {} });
  } catch {
    existing = null;
  }
  if (existing && existing.present) {
    return { written: false, value: existing.value, reason: existing.fault ? "unusable" : "already" };
  }

  let value = null;
  try {
    const row = await readSetting(db, LEGACY_ORIGIN_KEY);
    value = row == null ? null : String(row).trim() || null;
  } catch (err) {
    // A row we could not read is recorded as "no address": the snapshot is one-shot, and guessing later
    // would mean reading the bot-writable row again.
    log.warn(`[reports] could not read the old public-origin row: ${err?.message ?? err}`);
    value = null;
  }

  const at = now();
  const seenAt = (at instanceof Date ? at : new Date(at)).toISOString();
  try {
    const { written, record } = writeReportsPublicOriginLegacy({ crowHome }, { value, seenAt });
    if (written) log.log("[reports] recorded the old public report origin once, for the owner's review");
    return { written, value: record?.value ?? null, reason: written ? "written" : "already" };
  } catch (err) {
    log.warn(`[reports] could not record the old public report origin: ${err?.message ?? err}`);
    return { written: false, value: null, reason: "error" };
  }
}

/**
 * Decide, claim and ring, from the snapshot alone (no live read of the bot-writable row). Exported for
 * tests.
 *
 * @param {object} o
 * @param {object} o.db                 libsql-shaped client (the language setting only)
 * @param {Function} [o.notify]         createNotification-shaped seam
 * @param {string|Function} [o.crowHome] this instance's home (resolved when omitted)
 * @param {string|null} [o.lang]        force a language (else dashboard_settings)
 * @param {Function} [o.now]            () => Date, for the recorded claim
 * @param {object} [o.log]              console-shaped logger
 * @param {boolean} [o.fileExists]      test seam: does the owner origin file exist?
 * @returns {Promise<{sent:boolean, reason:string}>}
 */
export async function ringReportsPublicLinksBell({
  db,
  notify = createNotification,
  crowHome = () => resolveCrowHome(),
  lang = null,
  now = () => new Date(),
  log = console,
  fileExists = null,
} = {}) {
  let there = false;
  try {
    there = fileExists == null ? ownerFileExists(crowHome, () => {}) : Boolean(fileExists);
  } catch {
    there = false;
  }
  if (there) return { sent: false, reason: "file" };

  let legacy = null;
  try {
    legacy = readReportsPublicOriginLegacy({ crowHome, warn: () => {} });
  } catch (err) {
    log.warn(`[reports] could not read the public-links snapshot: ${err?.message ?? err}`);
    return { sent: false, reason: "error" };
  }
  // Never prompted, never announced: no snapshot yet, an unusable one, no address in it, or already
  // answered (the owner has seen the prompt, so the notice would only repeat it).
  if (!legacy || !legacy.present) return { sent: false, reason: "no-marker" };
  if (legacy.fault) return { sent: false, reason: "unusable" };
  if (!legacy.value) return { sent: false, reason: "no-legacy-row" };
  if (legacy.resolution) return { sent: false, reason: "resolved" };
  if (legacy.bellAt) return { sent: false, reason: "already" };

  const at = now();
  const stamp = (at instanceof Date ? at : new Date(at)).toISOString();

  // Claim the one bell BEFORE sending, so a second boot (or a second gateway on this install) cannot ring
  // it again. A createNotification the owner's own type filter dropped still counts as delivered: the
  // claim is what keeps this from turning into a nag on every boot.
  let claimed = false;
  try {
    const result = await claimReportOriginLegacyBell({ crowHome, warn: () => {} }, { at: stamp });
    claimed = result.claimed;
    if (!claimed) return { sent: false, reason: "already" };
  } catch (err) {
    log.warn(`[reports] could not record the public-links bell: ${err?.message ?? err}`);
    return { sent: false, reason: "error" };
  }

  try {
    const language = lang ?? await readLanguage(db);
    const S = publicReportLinksStrings(language);
    await notify(db, {
      title: S.title,
      body: S.bell,
      type: "system",
      source: REPORTS_PUBLIC_LINKS_BELL_SOURCE,
      priority: "normal",
      action_url: REPORTS_PUBLIC_LINKS_ACTION_URL,
      metadata: { kind: "reports-public-links" },
    });
    return { sent: true, reason: "sent" };
  } catch (err) {
    // Give the claim back: the owner was never told, so the next boot must try again.
    if (claimed) {
      try {
        await releaseReportOriginLegacyBell({ crowHome, warn: () => {} });
      } catch { /* the send failed and so did the rollback — a stale claim is harmless */ }
    }
    log.warn(`[reports] public-links bell could not be sent: ${err?.message ?? err}`);
    return { sent: false, reason: "error" };
  }
}

/**
 * The boot entry point: snapshot once, then ring once. Own database client, opened and closed here, and
 * never a throw into the caller.
 * @param {{dbFactory?:Function, log?:object}} [o]
 * @returns {Promise<{sent:boolean, reason:string}>}
 */
export async function runReportsPublicLinksBell({ dbFactory = createDbClient, log = console, ...rest } = {}) {
  let db = null;
  try {
    db = dbFactory();
    await snapshotReportOriginLegacy({ db, log, ...rest });
    const result = await ringReportsPublicLinksBell({ db, log, ...rest });
    if (result.sent) {
      log.log("[reports] told the owner once that public report links are off after this update");
    }
    return result;
  } catch (err) {
    log.warn(`[reports] public-links bell skipped: ${err?.message ?? err}`);
    return { sent: false, reason: "error" };
  } finally {
    try { db?.close?.(); } catch { /* already closed */ }
  }
}