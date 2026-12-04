/**
 * The dashboard delivery mode, in one place that imports nothing.
 *
 * A dashboard is a report the owner opens and refreshes by hand: it is never scheduled, never mailed and
 * has no recipients, so `"dashboard"` is a value of `reports.delivery_mode` and not a new column
 * (the enum itself is `REPORT_DELIVERY_MODES` below: `approvals.js` exports it as `DELIVERY_MODES`, and
 * `store.js` validates a create's mode against it).
 *
 * WHY A MODULE OF ITS OWN, and not a constant in `approvals.js`: two modules must agree about this word
 * and cannot import each other. `approvals.js` imports the block registry (`blocks/index.js`), which
 * imports the present blocks, which import `document.js`; a `document.js` that imported `approvals.js`
 * would close that cycle. This file has no imports, so both take the word from here: the approvals
 * module for the enum and every refusal that names it, the document assembly for the chart limit a
 * dashboard gets (DASHBOARD_SPECS_PER_VERSION).
 *
 * THE CHART LIMIT LIVES HERE TOO, for the same reason: `document.js` imports `artifact-bridge.js`
 * (`normalizeAllowedLinks`), so the bridge cannot import `document.js` back to read
 * DASHBOARD_SPECS_PER_VERSION — and the bridge is the ONE place that must name it, because the version
 * write is where the artifact renderer's own cap is applied a second time (`bundles/artifacts/server/`
 * `render.js`, `specsLimit`). `document.js` re-exports it, so every reader still imports it from there.
 *
 * The comparison is the WORD, never a coerced lookalike: `"Dashboard"`, a padded string or any other
 * value is simply another delivery mode that is not this one.
 */

/** The delivery rule a dashboard carries. */
export const DASHBOARD_DELIVERY_MODE = "dashboard";

/**
 * Every delivery rule a report row may carry, in the order the owner's page lists them. This is the ONE
 * list: `approvals.js` exports it as `DELIVERY_MODES` (the enum its settings save validates against) and
 * `store.js` validates the mode a caller hands `createReport` against the same array, because neither of
 * those two modules may import the other (`store.js` is imported BY `approvals.js`). Before this list
 * lived here, the store had no way to name a mode at all, which is why a create could only be born in
 * the schema's default and had to be moved into `dashboard` by a second write.
 */
export const REPORT_DELIVERY_MODES = Object.freeze([
  "email_full", "email_link", "both", "crow_only", DASHBOARD_DELIVERY_MODE,
]);

/**
 * How many chart/diagram fences a DASHBOARD's document may carry: a dashboard is one page the owner
 * scrolls, not a mail, so it may hold more pictures than the twelve a delivered report gets. The
 * artifact renderer's own per-document cap is 12 (`bundles/artifacts/server/limits.js`
 * `LIMITS.specsPerVersion`) and its ceiling for a named limit is 40 (`MAX_SPECS_PER_VERSION`); this
 * number is passed to both the document CHECK (`document.js` `documentLimitsFor`) and the renderer at the
 * version write (`artifact-bridge.js`, `specsLimit`), so the two can never disagree. The copies are
 * pinned to each other by tests/reports-dashboard-mode.test.js.
 */
export const DASHBOARD_SPECS_PER_VERSION = 40;

/**
 * Is this `delivery_mode` value the dashboard word?
 *
 * @param {*} value
 * @returns {boolean}
 */
export function isDashboardMode(value) {
  return value === DASHBOARD_DELIVERY_MODE;
}

/**
 * The delivery-mode value of a subject that names one: a report row (`delivery_mode`) or a VERIFIED live
 * set (`deliveryMode`), in the one place that knows both spellings. A caller that has a live set must
 * pass it (the mode the owner approved), and only otherwise the row; `documentLimitsFor` and the version
 * write (`artifact-bridge.js`) both read it from here, so they cannot take a different mode out of the
 * same subject.
 *
 * @param {*} subject a report row, a live set, or nothing
 * @returns {*}
 */
export function deliveryModeOf(subject) {
  if (subject == null || typeof subject !== "object") return "";
  return subject.deliveryMode !== undefined ? subject.deliveryMode : subject.delivery_mode;
}