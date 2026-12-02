/**
 * "Private reports only" for one project: the checks every enforcement point shares.
 *
 * The list is the owner's file `<CROW_HOME>/secrets/reports-private-projects.json`
 * (servers/shared/reports-private-scope.js), never crow.db. A report of a private project may be
 * delivered only as `email_link` (the dashboard link, tier `c`), `crow_only`, or `dashboard` (opened by
 * the owner, never mailed, no public link and no recipients); it never gets a
 * public `/r/<token>` link, its public tokens stop resolving at once, and its email carries titles and
 * severity only. A project that BECOMES private while a report is live is caught by the delivery
 * re-check on the next run and by the public door immediately.
 */

import { resolveCrowHome } from "../../shared/crow-home.js";
import { entryMatches, reportsPrivateState } from "../../shared/reports-private-scope.js";

/**
 * The delivery modes a private project's report may use. `dashboard` is one of them: it is opened inside
 * Crow, by the owner, and mints no public link and no mail at all (delivery-mode.js).
 */
export const PRIVATE_DELIVERY_MODES = Object.freeze(["email_link", "crow_only", "dashboard"]);
/** The only comment tier a private project's report may use (the dashboard link, no public page). */
export const PRIVATE_TIER = "c";

export const PRIVATE_FULL_EMAIL = "private_project_full_email";
export const PRIVATE_PUBLIC_TIER = "private_project_public_tier";

function text(value) {
  return value == null ? "" : String(value);
}

function homeOf() {
  return () => resolveCrowHome();
}

/**
 * Is this report's project private? FAILS CLOSED, on a list the owner wrote and data a bot can edit:
 *   - an unusable list file: private (every project);
 *   - an empty or missing list: not private (nothing to compare, no lookup made);
 *   - the report's `project_id` is a listed id: private, with no database read;
 *   - otherwise the project row is read, and ANY doubt is private: a report with no project id, a read
 *     that throws, or a row that is gone (while the list is non-empty);
 *   - a row whose uuid OR slug is a listed one: private (a renamed slug keeps its uuid).
 * What the seal adds: `projectId` and `deliveryMode` are inside the live seal (liveSetFor), so repointing a
 * LIVE report's project_id or delivery mode breaks the seal and the report stops running; the public door
 * then refuses its links too (links.js resolveLinkToken) whenever any project is listed.
 */
export async function reportIsPrivate(db, report, opts = {}) {
  const state = reportsPrivateState({ crowHome: opts.crowHome || homeOf(), warn: opts.warn });
  if (state.fault) return true;
  if (!state.entries.length) return false;
  const raw = report == null ? null : (report.project_id !== undefined ? report.project_id : report.projectId);
  if (raw == null || raw === "") return true;
  if (entryMatches(state.entries, { id: raw })) return true;
  try {
    const { rows } = await db.execute({ sql: "SELECT id, uuid, slug FROM project_spaces WHERE id = ?", args: [raw] });
    if (!rows[0]) return true;
    return entryMatches(state.entries, {
      id: rows[0].id, uuid: text(rows[0].uuid).trim(), slug: text(rows[0].slug).trim(),
    });
  } catch {
    return true;
  }
}

/**
 * The refusal code a private report's settings earn, or null when they are allowed.
 * @param {object} report the report row (snake_case or camelCase)
 * @param {object[]} [recipients] approved or proposed recipients (own tier, else the report default)
 */
export function privateViolation(report, recipients = []) {
  const mode = text(report.delivery_mode ?? report.deliveryMode);
  if (!PRIVATE_DELIVERY_MODES.includes(mode)) return PRIVATE_FULL_EMAIL;
  const fallback = text(report.comment_tier_default ?? report.commentTierDefault).trim() || PRIVATE_TIER;
  if (fallback !== PRIVATE_TIER) return PRIVATE_PUBLIC_TIER;
  for (const recipient of Array.isArray(recipients) ? recipients : []) {
    if (recipient == null) continue;
    const own = text(recipient.commentTier ?? recipient.comment_tier).trim();
    if (own && own !== PRIVATE_TIER) return PRIVATE_PUBLIC_TIER;
  }
  return null;
}

/** Is any project listed, or the list unusable? Then a link's report must still carry a verifying seal. */
export function privateListInUse(opts = {}) {
  const state = reportsPrivateState({ crowHome: opts.crowHome || homeOf(), warn: opts.warn });
  return Boolean(state.fault) || state.entries.length > 0;
}

/** Why the list is unusable (every project private), or null when it is fine or absent. */
export function privateListFault(opts = {}) {
  return reportsPrivateState({ crowHome: opts.crowHome || homeOf(), warn: opts.warn }).fault || null;
}

export const PRIVATE_LIST_UNUSABLE = "private_list_unusable";

/** The refusal code for a violation: the unusable-list code when the list is why the project is private. */
export function privateCodeFor(code, opts = {}) {
  return code && privateListFault(opts) ? PRIVATE_LIST_UNUSABLE : code;
}
