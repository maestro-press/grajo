/**
 * The words a report puts in front of a reader, in one place: every string Crow writes into a report
 * email, into an owner notice about a run, and onto the run view page a dashboard link opens.
 *
 * Every string is a named constant here (or a small pure function of one value), so a person can read all
 * of them at once and no route, layout or delivery path invents its own wording. Plain words only: no
 * dash, no emoji, no markup. The one string this module does not own is the empty run's line, which
 * document.js already writes into the document; it is re-exported rather than copied, so the two cannot
 * drift apart.
 *
 * What is NOT here: the report's own title (the email's subject, read from the report row) and the
 * link (made by Crow for this recipient, never neutralised).
 */

/** The body of a run that found nothing: document.js's own line, re-exported, never re-typed. */
export { DEFAULT_EMPTY_TEXT as EMPTY_LINE } from "../document.js";

/** The footer's first words, immediately followed by the report's link and nothing else. */
export const OPEN_REPORT_PREFIX = "Open this report: ";

/** Tier a: the report's own page takes comments, so the reader is told where. */
export const COMMENT_THERE_LINE = "You can comment there.";

/** Tier b: the reader has no page to comment on, so answering the email is how they comment. */
export const REPLY_TO_COMMENT_LINE = "Reply to this email to comment.";

/** An email_link run that finished: the email carries this line and the link, no report content. */
export const LINK_MODE_OK_LINE = "A new run of this report is ready.";

/** A failed run whose recorded error text is empty: the email still says the run did not finish. */
export const RUN_FAILED_FALLBACK_LINE = "This run did not finish.";

/** The subject of a report whose title is empty after trimming. */
export const FALLBACK_SUBJECT = "This report";

/**
 * What a web address a report may not carry becomes in an outgoing report email: the whole address, host
 * and all, is replaced by these words. No host is named, and the words are the one replacement both halves
 * of the mail use (sanitize-outgoing.js owns the rule).
 */
export const EMAIL_LINK_REMOVED = "[link removed]";

/**
 * The words that stand in for the report's map picture in a mail that cannot show it: the plain-text half
 * carries this line where the html half carries the picture, and nothing else. Both columns ship complete
 * (`MAP_IMAGE_COPY`), the shape `recipient-copy.js` and the layered map block's own table use; the mail
 * writes the `en` column today, because no report mail carries a language field yet.
 */
export const MAP_IMAGE_COPY = Object.freeze({
  en: Object.freeze({ map_line: "Map: open the report to see it." }),
  es: Object.freeze({ map_line: "Mapa: abre el informe para verlo." }),
});

/** The one line the plain-text half of a mail with the map picture carries. */
export const MAP_IMAGE_LINE = MAP_IMAGE_COPY.en.map_line;

/* ------------------------------------------------------------------- owner notices */

/**
 * The owner's notices for one run, one function per thing that happened. Each takes the report's title
 * as delivery.js has already cleaned it (whitespace collapsed, control characters gone, 80 characters at
 * most), so the sentence reads as the report's own. Nothing here is a sentence about a person: a notice
 * says what this run did.
 */

/** A run that failed: the owner hears about it whatever their notification type settings say. */
export function runFailedNotice(title) {
  return `${title}: this run failed`;
}

/** A run that found nothing: still an honest run, and still the owner's to hear. */
export function runEmptyNotice(title) {
  return `${title}: nothing new this time`;
}

/** A run that finished: written only when the report's notify-every-run switch is on. */
export function runReadyNotice(title) {
  return `${title} is ready`;
}

/** A run some of whose emails did not go out: the body carries the counts. */
export function emailsNotSentNotice(title) {
  return `${title}: some emails were not sent`;
}

/**
 * A recipient this run could not mail because there was no link to put in it (no link kind yet, or a
 * relative path because the instance does not know its own address): the owner has to hear this,
 * because nothing was attempted and no send row was written. The words are the counts notice's own
 * ("were not sent"), said differently, because the two notices are told apart by their titles.
 */
export function emailsSkippedNotice(title) {
  return `${title}: some emails could not be sent, no link`;
}

/** The body of that notice: the one thing about it the owner can act on. */
export const EMAILS_SKIPPED_BODY =
  "A recipient has no way to open the report. Check the gateway address setting.";

/** The notice when a report link mailed before the link binding existed is opened (once per run). */
export const PRE_UPDATE_LINK_TITLE = "An older report link no longer opens";

/** Its body: fixed words, nothing from the stored rows. */
export const PRE_UPDATE_LINK_BODY =
  "A link mailed before a security update was opened, and it no longer works. Run the report again to "
  + "send its recipients new links.";

/** The notice when a run's mail seal could not be written, so its emails did not go. */
export const SEAL_FAILED_TITLE = "Report emails were not sent";

/** Its body. */
export const SEAL_FAILED_BODY =
  "This run's copy could not be sealed, so no email was sent for it. Run the report again to send it.";

/**
 * The body of the one notice for a run whose sealed record says it had no project while the report has
 * one now: the seal and the report disagree, so the private-only gate has no project it can trust and
 * nothing is mailed.
 */
/** The one notice (per tick) for owner Run now / Preview requests Crow could not run. */
export const OWNER_REQUEST_DROPPED_TITLE = "A report run you asked for did not start";
export const OWNER_REQUEST_DROPPED_BODY =
  "Crow could not record your Run now or Preview request safely, so it did not run. Ask again from the Reports page.";

/** The one notice for a report version whose stored file does not match its content address. */
export const BLOB_MISMATCH_TITLE = "A report page could not be shown";
export const BLOB_MISMATCH_BODY =
  "A file of a report version no longer matches what was published, so the page was not shown to its reader. The stored file may have been changed.";

export const SEAL_INCONSISTENT_BODY =
  "This run's sealed copy names no project, but the report belongs to one, so no email was sent for it. Run the report again to send it.";

/**
 * The title of the ONE owner notice for a run whose private map layers are not allowed where its mail would
 * take them (the approved warning title, which reads as a notice title too). The SENTENCE is the approved
 * owner notice (string 5), rendered by `reports/private-layer-notices.js` with the destination names of plan
 * list A; no part of it is written here.
 */
export const PRIVATE_LAYERS_NOTICE_TITLE = "This report shows private map layers";

/**
 * The footer line a tier `c` recipient's mail carries in place of a dashboard link when this instance has
 * no dashboard address set (no `CROW_DASHBOARD_URL`, no `reports-dashboard-base.json` owner file). Fixed
 * words and no URL: report mail never guesses at an address (links.js `reportsDashboardBase`).
 */
export const OPEN_IN_DASHBOARD_LINE = "Open the report in your Crow dashboard.";

/** The title of the one notice that says report mail is going out without a dashboard link. */
export const DASHBOARD_BASE_UNSET_TITLE = "Report emails have no dashboard link";

/**
 * Its body, one per fault, each naming the exact command (no placeholder: the owner types their own
 * dashboard address after `set`).
 */
export const DASHBOARD_BASE_UNSET_BODIES = Object.freeze({
  missing: "No dashboard address is set, so report emails ask readers to open the report in their Crow "
    + "dashboard instead of linking to it. To add the link, run "
    + "node scripts/cli/reports-dashboard-base.mjs set followed by your dashboard address, "
    + "or set CROW_DASHBOARD_URL.",
  env_invalid: "CROW_DASHBOARD_URL is set but is not a usable http or https address, so report emails "
    + "go out without a dashboard link. Fix CROW_DASHBOARD_URL, or unset it and run "
    + "node scripts/cli/reports-dashboard-base.mjs set followed by your dashboard address.",
  file_unusable: "The dashboard address file in the Crow secrets folder cannot be used (its permissions, "
    + "owner or contents are wrong), so report emails go out without a dashboard link. Run "
    + "node scripts/cli/reports-dashboard-base.mjs show to see why, then set it again.",
});

/** The body for a fault (an unknown fault reads as `missing`). */
export function dashboardBaseUnsetBody(fault) {
  return DASHBOARD_BASE_UNSET_BODIES[fault] ?? DASHBOARD_BASE_UNSET_BODIES.missing;
}

/** Kept for callers that ring the plain "not set" case. */
export const DASHBOARD_BASE_UNSET_BODY = DASHBOARD_BASE_UNSET_BODIES.missing;

/**
 * The body of the notice a "Send to the rest" rings when the run's stored copy no longer matches the
 * mail seal the run wrote (mail-seal.js), or the run has no seal at all (it ran before the seal
 * existed). Fixed words: nothing from the stored rows is quoted, because those rows are what failed.
 */
export const RESEND_UNVERIFIED_BODY =
  "This run's stored copy could not be verified, so nothing was sent. Run the report again to send it.";

/* ------------------------------------------------------------------ the run view */

/**
 * The run view page (`/dashboard/project/<slug>/reports/<id>/runs/<runId>`): the page a dashboard link
 * in a report email opens. Plain lines only, because every value shown beside them is the report's own.
 */

/** The page title when the slug, the report or the run on the path is not this instance's. */
export const RUN_VIEW_MISSING_TITLE = "Run not found";

/** The sentence that page shows instead of the run. */
export const RUN_VIEW_MISSING_LINE = "This report run is not here.";

/** The heading above the list of the run's own links. */
export const LINKS_IN_RUN_HEADING = "Links in this run";

/** The heading above the run's items that carry an id (the run page, and the email's item links). */
// ES (approved 12-04, for later): "Elementos de este informe"
export const ITEMS_IN_RUN_HEADING = "Items in this report";

/** The line a mail's item list ends with when more items had an id than it lists. */
// ES (approved 12-04, for later): "y {n} más en el informe completo"
export function moreItemsLine(count) {
  return `and ${count} more in the full report`;
}

/** Shown in place of the document when the run's version cannot be read. */
export const VERSION_NOT_AVAILABLE_LINE = "This version is not available.";

/** The frame's own title, for a reader who cannot see it. */
export const RUN_FRAME_TITLE = "Report version";

/** The way back to the project the report belongs to. */
export const BACK_TO_PROJECT_LINE = "Back to the project";

/** The line above the document: which version of the report this page shows. */
export function versionLine(n) {
  return `Version ${n}`;
}

/** The line that closes a link list that was cut at the frame's own cap. */
export function moreLinksLine(n) {
  return `and ${n} more`;
}

/** One plain line per run status the run engine writes. */
export const RUN_STATUS_LINES = Object.freeze({
  ok: "This run is ok",
  empty: "This run is empty",
  failed: "This run failed",
  running: "This run is running",
  queued: "This run is queued",
});

/** A status word this module does not know: the page still says what it can. */
export const RUN_STATUS_OTHER_LINE = "This run has no recorded status";

/** The status line for one run: the plain sentence for a known status, else the fallback line. */
export function runStatusLine(status) {
  const word = typeof status === "string" ? status.trim() : "";
  return Object.prototype.hasOwnProperty.call(RUN_STATUS_LINES, word)
    ? RUN_STATUS_LINES[word]
    : RUN_STATUS_OTHER_LINE;
}